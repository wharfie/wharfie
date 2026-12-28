import { createHash } from 'node:crypto';

import { settleWithin, startBudget } from './budget.js';
import { BatchError } from './errors.js';
import { isIdentity, readOptions } from './options.js';

/**
 * @typedef {import('./types.js').BatchCheckpoint} Checkpoint
 * @typedef {import('./types.js').BatchItem} Item
 * @typedef {import('./types.js').BatchItemContext} ItemContext
 * @typedef {import('./types.js').BatchLease} Lease
 * @typedef {import('./types.js').BatchProgress} Progress
 * @typedef {import('./types.js').BatchVerification} Verification
 * @typedef {ReturnType<typeof startBudget>} Budget
 */

/**
 * One pass. `running` is set once a callback outlives its grace; nothing else
 * may start after that.
 * @typedef Pass
 * @property {ReturnType<typeof readOptions>} options - Validated options.
 * @property {Lease} lease - Exclusive queue access.
 * @property {Budget} total - Whole pass budget.
 * @property {Record<keyof import('./types.js').BatchCounts, number>} counts - Per-pass counters.
 * @property {Promise<unknown> | null} running - Settles with the callback that may still be running.
 */

/**
 * `performed` and `recovered` are confirmed. `deferred` never started an
 * effect. `blocked` and `uncertain` may have, in an earlier or in this pass.
 * @typedef {'performed' | 'recovered' | 'deferred' | 'blocked' | 'uncertain'} Outcome
 */

const CHECKPOINT_STATES = new Set(['unstarted', 'started', 'completed']);

/**
 * Leases whose callback may still be running. The strong reference matters: a
 * collected lease could close its store and drop the lock while work continues.
 * @type {Set<Lease>}
 */
const heldLeases = new Set();

/**
 * Run a store operation. Its failure has an unknown outcome, so it always ends
 * the pass.
 * @template T
 * @param {() => T | Promise<T>} operation - Store call.
 * @returns {Promise<T>} - Store result.
 */
async function useStore(operation) {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof BatchError) throw error;
    throw new BatchError('batch-store-failed', error);
  }
}

/**
 * Copy the fields inside the store call: a stored object may be backed by the
 * store, so reading it can fail like any other store operation.
 * @param {Pass} pass - Current pass.
 * @param {string} key - Selected key.
 * @returns {Promise<Checkpoint | null>} - Checkpoint that belongs to this queue and key.
 */
function readCheckpoint({ options, lease }, key) {
  return useStore(async () => {
    const stored = await lease.read(key);
    if (stored === null) return null;
    const { queue, workId, revision, state } = stored ?? {};
    if (
      queue !== options.queue ||
      stored.key !== key ||
      !isIdentity(workId) ||
      !Number.isSafeInteger(revision) ||
      revision < 1 ||
      !CHECKPOINT_STATES.has(state)
    ) {
      throw new BatchError('batch-store-corrupt');
    }
    return { queue, key, workId, revision, state };
  });
}

/**
 * @param {Pass} pass - Current pass.
 * @param {number | null} expected - Revision this pass last saw.
 * @param {Omit<Checkpoint, 'revision'>} next - Replacement.
 * @returns {Promise<Checkpoint | null>} - Written checkpoint, or null when refused.
 */
async function writeCheckpoint({ lease }, expected, next) {
  const checkpoint = Object.freeze({ ...next, revision: (expected ?? 0) + 1 });
  const written = await useStore(() =>
    lease.compareAndSet(expected, checkpoint),
  );
  if (typeof written !== 'boolean') throw new BatchError('batch-store-failed');
  return written ? checkpoint : null;
}

/**
 * Ask the destination about one exact effect. Errors and unexpected values are
 * no evidence either way.
 * @param {Pass} pass - Current pass.
 * @param {ItemContext} context - Item identity and signal.
 * @param {'initial' | 'recovery' | 'result'} phase - Why it is asked.
 * @returns {Promise<Verification>} - Destination's answer.
 */
async function observe(pass, context, phase) {
  const { verify, settleGraceMs } = pass.options;
  if (!verify) return 'unknown';
  const answer = await settleWithin(
    () => verify(Object.freeze({ ...context, phase })),
    context.signal,
    settleGraceMs,
  );
  if (answer.status === 'running') pass.running = answer.settled;
  return answer.status === 'returned' ? answer.value : 'unknown';
}

/**
 * Settle one item whose intent is already durable, with at most one effect.
 * @param {Pass} pass - Current pass.
 * @param {Item} item - Selected work.
 * @param {boolean} fresh - No effect was started for this key before.
 * @param {Budget} budget - This visit's budget.
 * @returns {Promise<Outcome>} - What is known about the effect.
 */
async function settleItem(pass, item, fresh, budget) {
  const { queue, verify, perform, settleGraceMs } = pass.options;
  const context = Object.freeze({
    ...item,
    queue,
    operationId: createHash('sha256')
      .update(
        JSON.stringify(['wharfie.batch.v1', queue, item.key, item.workId]),
      )
      .digest('hex'),
    signal: budget.signal,
  });

  /** @type {Verification} */
  let known = fresh && !verify ? 'safe-to-run' : 'unknown';
  if (verify && !budget.stopped()) {
    known = await observe(pass, context, fresh ? 'initial' : 'recovery');
  }
  if (known === 'committed') return 'recovered';
  if (known !== 'safe-to-run' || budget.stopped()) {
    return fresh ? 'deferred' : 'blocked';
  }

  pass.counts.attempted++;
  const effect = await settleWithin(
    () => perform(context),
    budget.signal,
    settleGraceMs,
  );
  if (effect.status === 'running') pass.running = effect.settled;
  // A callback that returns after its signal aborted may have given up quietly.
  if (effect.status !== 'returned' || budget.stopped()) return 'uncertain';
  if (verify && (await observe(pass, context, 'result')) !== 'committed') {
    return 'uncertain';
  }
  return 'performed';
}

/**
 * Visit one item. The first write records the intent and moves the cursor, so a
 * slow or fatal item is not first in line for the next pass.
 * @param {Pass} pass - Current pass.
 * @param {Item} item - Selected work.
 * @returns {Promise<Progress['reason'] | null>} - Why the pass must end, if it must.
 */
async function visit(pass, item) {
  const { options, total, counts } = pass;
  const stored = await readCheckpoint(pass, item.key);
  if (total.stopped()) return null;
  // No effect ever ran for an unstarted checkpoint, so it may take new work.
  const fresh = stored === null || stored.state === 'unstarted';
  const intent = await writeCheckpoint(pass, stored?.revision ?? null, {
    queue: options.queue,
    key: item.key,
    workId: fresh ? item.workId : stored.workId,
    state: fresh ? 'started' : stored.state,
  });
  if (intent === null) return 'store-conflict';
  counts.visited++;
  if (intent.workId !== item.workId) {
    counts.changed++;
    return null;
  }
  if (intent.state === 'completed') {
    counts.skipped++;
    return null;
  }

  // Start the clock here: a slow store must not use up the callbacks' time.
  const budget = startBudget(options.itemBudgetMs, total);
  const outcome = await settleItem(pass, item, fresh, budget);
  const timedOut = budget.stopped() && !options.signal?.aborted;
  budget.close();
  const confirmed = outcome === 'performed' || outcome === 'recovered';
  if (confirmed || outcome === 'deferred') {
    const { revision, ...checkpoint } = intent;
    const state = confirmed ? 'completed' : 'unstarted';
    if (!(await writeCheckpoint(pass, revision, { ...checkpoint, state }))) {
      counts.uncertain++;
      return 'store-conflict';
    }
  }
  if (confirmed) {
    counts.completed++;
    if (outcome === 'recovered') counts.recovered++;
  } else {
    counts[outcome]++;
    if (timedOut) counts.timedOut++;
  }
  return pass.running ? 'unsettled' : null;
}

/**
 * Visit each key at most once, starting after the last one visited by any
 * earlier pass and wrapping around at the end of the queue.
 * @param {Pass} pass - Current pass.
 * @returns {Promise<Progress['reason']>} - Why the pass ended.
 */
async function iterate(pass) {
  const { options, lease, total, counts } = pass;
  const start = await useStore(() => lease.after);
  if (start !== null && !isIdentity(start)) {
    throw new BatchError('batch-store-corrupt');
  }
  let after = start;
  let wrapped = start === null;
  while (!total.stopped()) {
    if (counts.visited === options.maxItems) return 'item-limit';
    const cursor = Object.freeze({ after, signal: total.signal });
    const selection = await settleWithin(
      async () => {
        const item = await options.next(cursor);
        // A getter on the application's item can fail like `next` itself.
        return item === null ? null : { key: item?.key, workId: item?.workId };
      },
      total.signal,
      options.settleGraceMs,
    );
    if (selection.status === 'running') {
      pass.running = selection.settled;
      return 'unsettled';
    }
    if (total.stopped()) break;
    if (selection.status === 'failed') {
      throw new BatchError('batch-selection-failed', selection.error);
    }
    if (selection.value === null) {
      if (wrapped) return 'exhausted';
      wrapped = true;
      after = null;
      continue;
    }
    const { key, workId } = selection.value;
    if (!isIdentity(key) || !isIdentity(workId) || !isAfter(key, after)) {
      throw new BatchError('batch-selection-invalid');
    }
    if (wrapped && start !== null && isAfter(key, start)) return 'exhausted';
    const end = await visit(pass, { key, workId });
    if (end) return end;
    after = key;
  }
  return options.signal?.aborted ? 'aborted' : 'total-budget';
}

/**
 * @param {string} key - Candidate key.
 * @param {string | null} other - Earlier key, or null for the queue's start.
 * @returns {boolean} - Whether key sorts strictly after other in UTF-8.
 */
function isAfter(key, other) {
  return (
    other === null || Buffer.compare(Buffer.from(key), Buffer.from(other)) > 0
  );
}

/**
 * Release the queue once nothing from this pass can still be running.
 * @param {Pass} pass - Finished pass.
 * @returns {Promise<void>} - Resolves after release, or at once if a callback is still running.
 */
async function finish({ lease, running }) {
  if (!running) {
    await useStore(() => lease.release());
    return;
  }
  heldLeases.add(lease);
  running
    .then(() => lease.release())
    .catch(() => {
      // The pass has already returned. Later passes see a busy queue.
    })
    .finally(() => heldLeases.delete(lease));
}

/**
 * Run one bounded serial pass over an application-owned queue.
 * @param {import('./types.js').ResumableBatchOptions} input - Queue, store, limits and callbacks.
 * @returns {Promise<Progress>} - Redacted counts for this pass.
 */
export async function runResumableBatch(input) {
  const options = readOptions(input);
  const counts = {
    visited: 0,
    attempted: 0,
    completed: 0,
    recovered: 0,
    skipped: 0,
    changed: 0,
    deferred: 0,
    blocked: 0,
    uncertain: 0,
    timedOut: 0,
  };
  if (options.signal?.aborted) return { reason: 'aborted', ...counts };
  const total = startBudget(options.totalBudgetMs, options.signal);
  try {
    const lease = await useStore(() => options.store.acquire(options.queue));
    if (lease === null) return { reason: 'busy', ...counts };
    /** @type {Pass} */
    const pass = { options, lease, total, counts, running: null };
    let reason;
    try {
      reason = await iterate(pass);
    } catch (error) {
      // Report the first failure, not a second one from cleaning up after it.
      await finish(pass).catch(() => {});
      throw error;
    }
    await finish(pass);
    return { reason, ...counts };
  } catch (error) {
    if (error instanceof BatchError) error.details = { ...counts };
    throw error;
  } finally {
    total.close();
  }
}

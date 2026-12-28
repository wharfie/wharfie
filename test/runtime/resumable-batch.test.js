/* eslint-env jest */

import { afterAll, describe, expect, it } from '@jest/globals';
import { execFile } from 'node:child_process';
import { getEventListeners } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { createFileBatchStore, runResumableBatch } from '../../src/app.js';
import {
  createBatchDirectory,
  createDestination,
  progress,
  removeBatchDirectories,
  selectFrom,
} from '../helpers/batch.js';

/** @typedef {import('../../src/app.js').ResumableBatchOptions} Options */

const UNREFERENCED_CALLBACK = fileURLToPath(
  new URL('../fixtures/batch-unreferenced-callback.js', import.meta.url),
);

/**
 * @param {Pick<Options, 'next' | 'perform'> & Partial<Options>} options
 * @returns {Options}
 */
function batch(options) {
  return {
    store: createFileBatchStore(createBatchDirectory()),
    queue: 'reports',
    maxItems: 100,
    totalBudgetMs: 10_000,
    itemBudgetMs: 5_000,
    ...options,
  };
}

/** @returns {import('../../src/app.js').BatchStore} - In-memory store for tight timing checks. */
function createMemoryStore() {
  /** @type {Map<string, import('../../src/app.js').BatchCheckpoint>} */
  const records = new Map();
  let after = /** @type {string | null} */ (null);
  let held = false;
  return {
    acquire() {
      if (held) return null;
      held = true;
      return {
        after,
        read: (key) => records.get(key) ?? null,
        compareAndSet(expected, next) {
          if ((records.get(next.key)?.revision ?? null) !== expected) {
            return false;
          }
          records.set(next.key, next);
          after = next.key;
          return true;
        },
        release() {
          held = false;
        },
      };
    },
  };
}

/**
 * @param {AbortSignal} signal
 * @returns {Promise<void>} - Rejects on abort, like a cooperative client.
 */
const waitForAbort = (signal) => delay(60_000, undefined, { signal });

afterAll(removeBatchDirectories);

describe('runResumableBatch', () => {
  it('completes each item once and skips it on replay', async () => {
    const destination = createDestination();
    const options = batch({
      next: selectFrom({ a: '1', b: '1', c: '1' }),
      perform: destination.perform,
      verify: destination.verify,
    });

    await expect(runResumableBatch(options)).resolves.toEqual(
      progress('exhausted', { visited: 3, attempted: 3, completed: 3 }),
    );
    await expect(runResumableBatch(options)).resolves.toEqual(
      progress('exhausted', { visited: 3, skipped: 3 }),
    );
    expect(destination.keys).toEqual(['a', 'b', 'c']);
    expect(new Set(destination.commits).size).toBe(3);
  });

  it('accepts a resolved effect as its own proof when there is no check', async () => {
    const destination = createDestination();
    const options = batch({
      next: selectFrom({ a: '1' }),
      perform: destination.perform,
    });

    await expect(runResumableBatch(options)).resolves.toEqual(
      progress('exhausted', { visited: 1, attempted: 1, completed: 1 }),
    );
  });

  it.each(['inherited', 'non-enumerable'])(
    'checks the %s verifier before starting an effect',
    async (kind) => {
      const destination = createDestination();
      const options = batch({
        next: selectFrom({ a: '1' }),
        perform: destination.perform,
      });
      const verify = () => 'committed';
      if (kind === 'inherited') Object.setPrototypeOf(options, { verify });
      else Object.defineProperty(options, 'verify', { value: verify });

      await expect(runResumableBatch(options)).resolves.toEqual(
        progress('exhausted', { visited: 1, completed: 1, recovered: 1 }),
      );
      expect(destination.keys).toEqual([]);
    },
  );

  it('continues after the last visited key and wraps around once', async () => {
    const visits = /** @type {string[]} */ ([]);
    const options = batch({
      maxItems: 2,
      next: selectFrom({ a: '1', b: '1', c: '1' }),
      perform: ({ key }) => {
        visits.push(key);
        throw new Error('not committed');
      },
      verify: () => 'safe-to-run',
    });

    for (let pass = 0; pass < 3; pass++) {
      await expect(runResumableBatch(options)).resolves.toEqual(
        progress('item-limit', { visited: 2, attempted: 2, uncertain: 2 }),
      );
    }
    expect(visits).toEqual(['a', 'b', 'c', 'a', 'b', 'c']);

    // A larger pass from the middle of the queue still visits each key once.
    await runResumableBatch({ ...options, maxItems: 1 });
    visits.length = 0;
    await expect(
      runResumableBatch({ ...options, maxItems: 100 }),
    ).resolves.toEqual(
      progress('exhausted', { visited: 3, attempted: 3, uncertain: 3 }),
    );
    expect(visits).toEqual(['b', 'c', 'a']);
  });

  it('does not let a slow item starve the others across passes', async () => {
    const destination = createDestination();
    const options = batch({
      totalBudgetMs: 1_500,
      next: selectFrom({ a: '1', b: '1', c: '1' }),
      perform: async (item) => {
        if (item.key === 'a') await waitForAbort(item.signal);
        destination.perform(item);
      },
      verify: destination.verify,
    });

    await expect(runResumableBatch(options)).resolves.toEqual(
      progress('total-budget', {
        visited: 1,
        attempted: 1,
        uncertain: 1,
        timedOut: 1,
      }),
    );
    // The slow item used the whole first pass. The next one starts after it.
    await runResumableBatch({
      ...options,
      totalBudgetMs: 10_000,
      itemBudgetMs: 50,
    });
    expect(destination.keys).toEqual(['b', 'c']);
  });

  it('moves on within a pass when one item exceeds its own budget', async () => {
    const destination = createDestination();
    const options = batch({
      itemBudgetMs: 60,
      next: selectFrom({ a: '1', b: '1' }),
      perform: async (item) => {
        if (item.key === 'a') await waitForAbort(item.signal);
        destination.perform(item);
      },
      verify: destination.verify,
    });

    await expect(runResumableBatch(options)).resolves.toEqual(
      progress('exhausted', {
        visited: 2,
        attempted: 2,
        completed: 1,
        uncertain: 1,
        timedOut: 1,
      }),
    );
    expect(destination.keys).toEqual(['b']);
  });

  it('does not trust an effect that returns after its signal aborted', async () => {
    const options = batch({
      itemBudgetMs: 40,
      next: selectFrom({ a: '1' }),
      // Gives up quietly instead of rejecting.
      perform: ({ signal }) => waitForAbort(signal).catch(() => {}),
    });

    await expect(runResumableBatch(options)).resolves.toMatchObject({
      completed: 0,
      uncertain: 1,
      timedOut: 1,
    });
  });

  it('notices a synchronous effect that ran through its budget', async () => {
    const options = batch({
      itemBudgetMs: 20,
      next: selectFrom({ a: '1' }),
      perform: () => {
        const end = performance.now() + 40;
        while (performance.now() < end);
      },
    });

    await expect(runResumableBatch(options)).resolves.toMatchObject({
      completed: 0,
      uncertain: 1,
      timedOut: 1,
    });
  });

  it('notices synchronous work that runs through the total budget', async () => {
    const spin = (/** @type {number} */ ms) => {
      const end = performance.now() + ms;
      while (performance.now() < end);
    };

    await expect(
      runResumableBatch(
        batch({
          store: createMemoryStore(),
          totalBudgetMs: 30,
          itemBudgetMs: 5_000,
          next: selectFrom({ a: '1' }),
          perform: () => spin(60),
        }),
      ),
    ).resolves.toEqual(
      progress('total-budget', {
        visited: 1,
        attempted: 1,
        uncertain: 1,
        timedOut: 1,
      }),
    );

    let performCalls = 0;
    await expect(
      runResumableBatch(
        batch({
          store: createMemoryStore(),
          totalBudgetMs: 30,
          itemBudgetMs: 5_000,
          next: selectFrom({ a: '1' }),
          verify: () => {
            spin(60);
            return 'safe-to-run';
          },
          perform: () => {
            performCalls++;
          },
        }),
      ),
    ).resolves.toEqual(
      progress('total-budget', {
        visited: 1,
        deferred: 1,
        timedOut: 1,
      }),
    );
    expect(performCalls).toBe(0);

    const backing = createMemoryStore();
    await expect(
      runResumableBatch(
        batch({
          store: {
            async acquire(queue) {
              const lease = await backing.acquire(queue);
              if (!lease) return null;
              return {
                ...lease,
                compareAndSet(expected, next) {
                  if (next.state === 'started') spin(60);
                  return lease.compareAndSet(expected, next);
                },
              };
            },
          },
          totalBudgetMs: 30,
          itemBudgetMs: 5_000,
          next: selectFrom({ a: '1' }),
          perform: () => {
            performCalls++;
          },
        }),
      ),
    ).resolves.toEqual(
      progress('total-budget', {
        visited: 1,
        deferred: 1,
        timedOut: 1,
      }),
    );
    expect(performCalls).toBe(0);
  });

  it('holds the queue while a callback that ignored its signal may still run', async () => {
    const destination = createDestination();
    let finish = () => {};
    let running = 0;
    let overlapped = false;
    const options = batch({
      itemBudgetMs: 100,
      settleGraceMs: 20,
      next: selectFrom({ a: '1', b: '1' }),
      perform: async (item) => {
        overlapped ||= running > 0;
        running++;
        if (item.key === 'a') {
          await new Promise((resolve) => {
            finish = () => resolve(undefined);
          });
        }
        destination.perform(item);
        running--;
      },
      verify: destination.verify,
    });

    await expect(runResumableBatch(options)).resolves.toEqual(
      progress('unsettled', {
        visited: 1,
        attempted: 1,
        uncertain: 1,
        timedOut: 1,
      }),
    );
    await expect(runResumableBatch(options)).resolves.toEqual(progress('busy'));
    expect(destination.keys).toEqual([]);

    finish();
    await delay(10);
    // The late commit is found by the check, not run again.
    await expect(runResumableBatch(options)).resolves.toEqual(
      progress('exhausted', {
        visited: 2,
        attempted: 1,
        completed: 2,
        recovered: 1,
      }),
    );
    expect(destination.keys).toEqual(['a', 'b']);
    expect(overlapped).toBe(false);
  });

  it('keeps the queue held when nothing else refers to the stuck callback', async () => {
    // Collect garbage in a fresh process. Here it would also scan every module
    // graph this Jest worker has retained, which exceeded the limit in CI.
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ['--expose-gc', UNREFERENCED_CALLBACK, createBatchDirectory()],
      { timeout: 60_000 },
    );
    expect(JSON.parse(stdout)).toEqual(['unsettled', 'busy']);
  }, 70_000);

  it('also stops for a selection or a check that never settles', async () => {
    /** @type {() => Promise<never>} */
    const never = () => new Promise(() => {});
    const perform = () => {
      throw new Error('must not run');
    };

    await expect(
      runResumableBatch(batch({ totalBudgetMs: 1_500, next: never, perform })),
    ).resolves.toEqual(progress('unsettled'));
    await expect(
      runResumableBatch(
        batch({
          itemBudgetMs: 30,
          next: selectFrom({ a: '1' }),
          perform,
          verify: never,
        }),
      ),
    ).resolves.toEqual(
      progress('unsettled', { visited: 1, deferred: 1, timedOut: 1 }),
    );
  });

  it('starts grace even if the effect stops abort propagation', async () => {
    let finish = () => {};
    const options = batch({
      store: createMemoryStore(),
      itemBudgetMs: 50,
      settleGraceMs: 10,
      next: selectFrom({ a: '1' }),
      perform: ({ signal }) => {
        signal.addEventListener('abort', (event) => {
          event.stopImmediatePropagation();
        });
        return new Promise((resolve) => {
          finish = () => resolve(undefined);
        });
      },
    });
    const result = await runResumableBatch(options);
    finish();
    expect(result).toEqual(
      progress('unsettled', {
        visited: 1,
        attempted: 1,
        uncertain: 1,
        timedOut: 1,
      }),
    );
  });

  it('propagates cancellation through both parent signals despite other listeners', async () => {
    const controller = new AbortController();
    /** @param {Event} event */
    const stopPropagation = (event) => event.stopImmediatePropagation();
    controller.signal.addEventListener('abort', stopPropagation);
    let cancelled = false;
    const options = batch({
      signal: controller.signal,
      next: ({ signal }) => {
        signal.addEventListener('abort', stopPropagation);
        return { key: 'a', workId: '1' };
      },
      perform: ({ signal }) => {
        controller.abort();
        cancelled = signal.aborted;
      },
    });
    await expect(runResumableBatch(options)).resolves.toEqual(
      progress('aborted', { visited: 1, attempted: 1, uncertain: 1 }),
    );
    expect(cancelled).toBe(true);
  });

  it('stops on cancellation without starting more work', async () => {
    const controller = new AbortController();
    const started = /** @type {string[]} */ ([]);
    const options = batch({
      signal: controller.signal,
      next: selectFrom({ a: '1', b: '1' }),
      perform: async ({ key, signal }) => {
        started.push(key);
        setTimeout(() => controller.abort(), 10);
        await waitForAbort(signal);
      },
    });

    await expect(runResumableBatch(options)).resolves.toEqual(
      progress('aborted', { visited: 1, attempted: 1, uncertain: 1 }),
    );
    await expect(runResumableBatch(options)).resolves.toEqual(
      progress('aborted'),
    );
    expect(started).toEqual(['a']);
  });

  it('stops without writing checkpoints when cancelled during read', async () => {
    const controller = new AbortController();
    const backing = createMemoryStore();
    let writes = 0;
    let effects = 0;
    await expect(
      runResumableBatch(
        batch({
          signal: controller.signal,
          store: {
            async acquire(queue) {
              const lease = await backing.acquire(queue);
              if (!lease) return null;
              return {
                ...lease,
                async read(key) {
                  controller.abort();
                  return lease.read(key);
                },
                compareAndSet(expected, next) {
                  writes++;
                  return lease.compareAndSet(expected, next);
                },
              };
            },
          },
          next: selectFrom({ a: '1' }),
          perform: () => {
            effects++;
          },
        }),
      ),
    ).resolves.toEqual(progress('aborted'));
    expect(writes).toBe(0);
    expect(effects).toBe(0);
  });

  it('keeps an item startable when it was stopped before its effect', async () => {
    const controller = new AbortController();
    const destination = createDestination();
    const options = batch({
      next: selectFrom({ a: '1' }),
      perform: destination.perform,
    });

    await expect(
      runResumableBatch({
        ...options,
        signal: controller.signal,
        verify: () => {
          controller.abort();
          return 'safe-to-run';
        },
      }),
    ).resolves.toEqual(progress('aborted', { visited: 1, deferred: 1 }));

    // No effect started, so it needs no recovery, and even new work may run.
    await expect(
      runResumableBatch({ ...options, next: selectFrom({ a: '2' }) }),
    ).resolves.toEqual(
      progress('exhausted', { visited: 1, attempted: 1, completed: 1 }),
    );
  });

  it('blocks an ambiguous item until a check proves its outcome', async () => {
    const destination = createDestination();
    const phases = /** @type {string[]} */ ([]);
    const options = batch({
      next: selectFrom({ a: '1' }),
      perform: (item) => {
        destination.perform(item);
        throw new Error('connection lost after commit');
      },
    });
    await expect(runResumableBatch(options)).resolves.toEqual(
      progress('exhausted', { visited: 1, attempted: 1, uncertain: 1 }),
    );

    const blocked = progress('exhausted', { visited: 1, blocked: 1 });
    // No check at all, an undecided one, a failing one and a malformed one.
    for (const verify of [
      undefined,
      () => /** @type {const} */ ('unknown'),
      () => Promise.reject(new Error('destination unavailable')),
      () => /** @type {any} */ (true),
    ]) {
      await expect(
        runResumableBatch({ ...options, ...(verify && { verify }) }),
      ).resolves.toEqual(blocked);
    }
    expect(destination.commits).toHaveLength(1);

    await expect(
      runResumableBatch({
        ...options,
        verify: (item) => {
          phases.push(item.phase);
          return destination.verify(item);
        },
      }),
    ).resolves.toEqual(
      progress('exhausted', { visited: 1, completed: 1, recovered: 1 }),
    );
    expect(phases).toEqual(['recovery']);
    expect(destination.commits).toHaveLength(1);
  });

  it('retries an ambiguous item with the same operation once it is proven absent', async () => {
    const destination = createDestination();
    const operations = /** @type {string[]} */ ([]);
    let fail = true;
    const options = batch({
      next: selectFrom({ a: '1' }),
      perform: (item) => {
        operations.push(item.operationId);
        if (fail) throw new Error('refused before commit');
        destination.perform(item);
      },
      verify: destination.verify,
    });

    await runResumableBatch(options);
    fail = false;
    await expect(runResumableBatch(options)).resolves.toEqual(
      progress('exhausted', { visited: 1, attempted: 1, completed: 1 }),
    );
    expect(operations).toEqual([operations[0], operations[0]]);
    expect(operations[0]).toMatch(/^[0-9a-f]{64}$/);
  });

  it('does not complete an effect that its check cannot find', async () => {
    const options = batch({
      next: selectFrom({ a: '1' }),
      perform: () => {},
      verify: () => 'safe-to-run',
    });

    await expect(runResumableBatch(options)).resolves.toEqual(
      progress('exhausted', { visited: 1, attempted: 1, uncertain: 1 }),
    );
  });

  it('reports changed work without running it or holding up the queue', async () => {
    const destination = createDestination();
    const options = batch({
      next: selectFrom({ a: '1', b: '1' }),
      perform: (item) => {
        destination.perform(item);
        if (item.key === 'b') throw new Error('ambiguous');
      },
    });
    await runResumableBatch(options);

    const changed = {
      ...options,
      next: selectFrom({ a: '2', b: '2', c: '1' }),
      // Proof about the new content says nothing about the old effect.
      verify: destination.verify,
    };
    await expect(runResumableBatch(changed)).resolves.toEqual(
      progress('exhausted', {
        visited: 3,
        attempted: 1,
        completed: 1,
        changed: 2,
      }),
    );
    expect(destination.keys).toEqual(['a', 'b', 'c']);
    // The original identities are still what the store remembers.
    await expect(
      runResumableBatch({ ...options, verify: destination.verify }),
    ).resolves.toMatchObject({ skipped: 1, recovered: 1, changed: 0 });
  });

  it('keeps queues in one store independent', async () => {
    const destination = createDestination();
    const options = batch({
      next: selectFrom({ a: '1' }),
      perform: destination.perform,
      verify: destination.verify,
    });

    await runResumableBatch(options);
    await expect(
      runResumableBatch({ ...options, queue: 'invoices' }),
    ).resolves.toMatchObject({ attempted: 1, completed: 1 });
    expect(new Set(destination.commits).size).toBe(2);
  });

  it('refuses a selection that is malformed, repeated or out of order', async () => {
    const selections = /** @type {any[]} */ ([
      undefined,
      { key: 'a' },
      { key: '', workId: '1' },
      { key: 'x'.repeat(513), workId: '1' },
      { key: 'a\0b', workId: '1' },
      { key: '\ud800', workId: '1' },
    ]);
    for (const selection of selections) {
      await expect(
        runResumableBatch(batch({ next: () => selection, perform: () => {} })),
      ).rejects.toMatchObject({ code: 'batch-selection-invalid' });
    }
    await expect(
      runResumableBatch(
        batch({ next: () => ({ key: 'a', workId: '1' }), perform: () => {} }),
      ),
    ).rejects.toMatchObject({
      code: 'batch-selection-invalid',
      details: { visited: 1, completed: 1 },
    });
  });

  it('keeps private values out of results and recorded errors', async () => {
    const secret = 'private-sentinel';
    const options = batch({
      queue: secret,
      next: selectFrom({ [secret]: secret }),
      perform: () => {
        throw new Error(secret);
      },
    });
    const result = await runResumableBatch(options);
    expect(JSON.stringify(result)).not.toContain(secret);

    const cause = new Error(secret);
    const error = await runResumableBatch({
      ...options,
      next: () => Promise.reject(cause),
    }).catch((rejection) => rejection);
    expect(error).toMatchObject({
      name: 'BatchError',
      code: 'batch-selection-failed',
      details: { visited: 0 },
    });
    expect(error.cause).toBe(cause);
    const { name, message, code, details } = error;
    expect(JSON.stringify({ name, message, code, details })).not.toContain(
      secret,
    );
  });

  it('keeps an error thrown while reading application values private', async () => {
    const secret = 'private-sentinel';
    const cause = Object.assign(new Error(secret), {
      code: secret,
      details: { secret },
    });
    /** @type {() => never} */
    const fail = () => {
      throw cause;
    };
    const lease = {
      after: null,
      read: () => null,
      compareAndSet: () => true,
      release: () => {},
    };
    const item = { key: 'a', workId: '1' };
    /** @param {object} value */
    const acquire = (value) => ({
      store: { acquire: () => /** @type {any} */ (value) },
    });
    /** @type {Array<[string, Partial<Options>]>} */
    const failures = [
      [
        'batch-store-failed',
        acquire(Object.defineProperty({ ...lease }, 'after', { get: fail })),
      ],
      [
        'batch-store-failed',
        acquire({
          ...lease,
          read: () => Object.defineProperty({}, 'queue', { get: fail }),
        }),
      ],
      [
        'batch-selection-failed',
        {
          next: () => Object.defineProperty({ ...item }, 'key', { get: fail }),
        },
      ],
    ];
    for (const [code, options] of failures) {
      const error = await runResumableBatch(
        batch({ next: () => item, perform: () => {}, ...options }),
      ).catch((rejection) => rejection);
      expect(error).toMatchObject({ name: 'BatchError', code, cause });
      expect(JSON.stringify([error.message, error.details])).not.toContain(
        secret,
      );
    }
  });

  it('reports a store that returns undefined instead of a lease', async () => {
    const store = /** @type {any} */ ({ acquire: () => undefined });
    await expect(
      runResumableBatch(batch({ store, next: () => null, perform: () => {} })),
    ).rejects.toMatchObject({ code: 'batch-store-failed' });
  });

  it('rejects when the queue cannot be released, after counting its work', async () => {
    const store = createFileBatchStore(createBatchDirectory());
    const error = await runResumableBatch(
      batch({
        store: {
          async acquire(queue) {
            const lease = await store.acquire(queue);
            return (
              lease && {
                ...lease,
                async release() {
                  await lease.release();
                  throw new Error('private-sentinel');
                },
              }
            );
          },
        },
        next: selectFrom({ a: '1' }),
        perform: () => {},
      }),
    ).catch((rejection) => rejection);
    expect(error).toMatchObject({
      code: 'batch-store-failed',
      details: { visited: 1, completed: 1 },
    });
    expect(error.message).not.toContain('private-sentinel');
  });

  it('clears its timers and abort listeners after a finished pass', async () => {
    const timers = () =>
      process.getActiveResourcesInfo().filter((name) => name === 'Timeout')
        .length;
    const before = timers();
    const signals = [new AbortController().signal];
    const next = selectFrom({ a: '1' });
    await runResumableBatch(
      batch({
        signal: signals[0],
        next(cursor) {
          signals.push(cursor.signal);
          return next(cursor);
        },
        perform: ({ signal }) => {
          signals.push(signal);
        },
      }),
    );
    expect(timers()).toBe(before);
    for (const signal of signals) {
      expect(getEventListeners(signal, 'abort')).toHaveLength(0);
    }
  });

  it('uses the default grace when it is undefined, as the types allow', async () => {
    await expect(
      runResumableBatch(
        batch({
          settleGraceMs: undefined,
          next: () => null,
          perform: () => {},
        }),
      ),
    ).resolves.toEqual(progress('exhausted'));
  });

  it('rejects invalid options, including a misspelled check', async () => {
    const valid = batch({ next: () => null, perform: () => {} });
    const invalid = /** @type {any[]} */ ([
      { verfy: () => 'unknown' },
      { verify: undefined },
      { queue: '' },
      { store: {} },
      { next: null },
      { perform: null },
      { maxItems: 0 },
      { totalBudgetMs: 1.5 },
      { itemBudgetMs: 2 ** 31 },
      { settleGraceMs: -1 },
      { signal: {} },
    ]);
    for (const option of invalid) {
      await expect(runResumableBatch({ ...valid, ...option })).rejects.toThrow(
        `runResumableBatch.${Object.keys(option)[0]}`,
      );
    }
  });
});

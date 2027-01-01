import { expect, jest, test } from '@jest/globals';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import createVanillaDB from '../../src/storage/adapters/vanilla.js';
import { CONDITION_TYPE } from '../../src/storage/base.js';
import {
  CoordinatorAuthorityStaleError,
  createCoordinatorAuthority,
  createCoordinatorAuthorityFence,
  createCoordinatorAuthorityToken,
} from '../../src/ledger/coordinator-authority.js';
import { createCoordinatorQuiescenceAdmissionFence } from '../../src/ledger/coordinator-quiescence-barrier.js';
import {
  ExecutionLedgerConflictError,
  ExecutionLedgerTransitionConflictError,
  assertExecutionLedgerPayloadStoreScope as assertScope,
  createExecutionLedger,
  extendExecutionLedgerTransactionFences,
  prepareExecutionLedgerCoordinatorAuthorityBinding,
} from '../../src/ledger/execution-ledger.js';
import { getLocalApplicationRunCreationFence } from '../../src/ledger/local-application-activation.js';
import { createExecutionLedgerReadyWorkRecord } from '../../src/ledger/records/ready-work.js';
import {
  getAttemptProjectionSortKey,
  getRunHeadSortKey,
} from '../../src/ledger/records/record-key.js';
import { createLocalExecutionPayloadStore } from '../../src/storage/payloads/local.js';
import {
  APPLICATION_STATE_EFFECT_EVIDENCE_VERIFIERS,
  APPLICATION_STATE_RECONCILIATION_VERIFIER_DESCRIPTOR,
} from '../../src/ledger/destinations/application-state-effect.js';
import {
  createBuiltinManagedEffectCatalog,
  createBuiltinManagedEffectReconciliationCatalog,
} from '../../src/execution/builtin-catalog.js';
import {
  createMutableDBTestFacade,
  getAdapterMatrix,
} from '../helpers/db-adapters.js';

/** @typedef {import('../../src/storage/base.js').DBClient} DB */
/** @typedef {import('../../src/storage/base.js').TransactionWriteParams} Transaction */
/** @typedef {import('../../src/storage/base.js').TransactionConditionCheck} Check */
/** @typedef {ReturnType<typeof createExecutionLedger>} Ledger */

// Each case runs serially on all three stores, including the real native adapter.
jest.setTimeout(90_000);

const tableName = 'ledger-fences';
const appId = 'fence-test';
const revisionId = `wrv1_${'A'.repeat(43)}`;
const runId = 'source';
const invocationId = 'manual';
const activityId = 'save';
const fencingToken = 'attempt-one';
const now = 1_700_000_000_000;
const scope = { appId, revisionId };
const keys = { keyName: 'run_id', sortKeyName: 'sort_key' };
const absent = [
  { conditionType: CONDITION_TYPE.NOT_EXISTS, propertyName: 'sort_key' },
];
const extras = ['revoked', 'draining'].map((sortKeyValue) => ({
  ...keys,
  keyValue: 'dispatch',
  sortKeyValue,
  conditions: absent,
}));

/** @param {Record<string, unknown>} fields */
function equals(fields) {
  return Object.entries(fields).map(([propertyName, propertyValue]) => ({
    conditionType: CONDITION_TYPE.EQUALS,
    propertyName,
    propertyValue,
  }));
}

/** @param {number} version */
function head(version) {
  return equals({ version, sequence: version, revision_id: revisionId });
}

/** @param {DB} base @param {string} root */
async function setup(base, root) {
  const db = createMutableDBTestFacade(base);
  /** @type {Transaction[]} */
  const writes = [];
  /** @type {((tx: Transaction) => Promise<void>) | undefined} */
  let before;
  db.transactionWrite = async (tx) => {
    writes.push(structuredClone(tx));
    const inject = before;
    before = undefined;
    if (inject) await inject(tx);
    await base.transactionWrite(tx);
  };
  const payloadStore = createLocalExecutionPayloadStore({
    path: join(root, 'payloads'),
    storeId: 'fence-payloads',
  });
  const stores = { db, tableName, payloadStore };
  const unbound = createExecutionLedger({
    ...stores,
    now: () => now,
    effectEvidenceVerifiers: [...APPLICATION_STATE_EFFECT_EVIDENCE_VERIFIERS],
  });
  const authorities = createCoordinatorAuthority({ db: base, tableName });
  let { authority } = await authorities.acquire({
    appId,
    coordinatorId: 'first',
    requestId: 'acquire',
    observedAt: 1,
  });
  const ledger = unbound.bindCoordinatorAuthority(authority);

  async function takeover() {
    const epoch = authority.epoch + 1;
    ({ authority } = await authorities.takeover({
      appId,
      coordinatorId: `owner-${epoch}`,
      requestId: `take-${epoch}`,
      observedAuthority: authority,
      confirmAuthorityReplacement: true,
      observedAt: epoch,
    }));
  }

  /** @param {Ledger} bound */
  function guarded(bound) {
    return extras.reduce(
      (view, fence) =>
        extendExecutionLedgerTransactionFences(view, {
          ...stores,
          transactionFences: [fence],
        }),
      bound,
    );
  }

  // Inspect the actual mutation targets, including auxiliary partitions and
  // both sides of a handoff. A failed write may have published immutable bytes.
  /** @param {Transaction} tx */
  async function rows({ putRequests = [], deleteRequests = [] }) {
    const targets = putRequests.map(({ record }) => ({
      keyValue: record.run_id,
      sortKeyValue: record.sort_key,
    }));
    return Promise.all(
      [...targets, ...deleteRequests].map(({ keyValue, sortKeyValue }) =>
        base.get({
          tableName,
          ...keys,
          keyValue,
          sortKeyValue,
          consistentRead: true,
        }),
      ),
    );
  }

  /**
   * @param {(view: Ledger) => Promise<Record<string, any>>} write
   * @param {Check[]} [checks]
   * @param {{repair?: boolean, deletes?: number}} [options]
   */
  async function probe(
    write,
    checks = [],
    { repair = false, deletes = 0 } = {},
  ) {
    const first = guarded(ledger);
    const start = writes.length;

    // Change exactly one condition *after* all planning reads. No receipt
    // exists yet, so only a lost authority should be classified as stale.
    const firstChecks = [
      ...checks,
      ...extras,
      createCoordinatorAuthorityFence(authority),
    ];
    for (const fence of [...extras, null]) {
      const index = writes.length;
      let prior;
      before = async (tx) => {
        prior = await rows(tx);
        if (!fence) return takeover();
        await base.put({
          tableName,
          ...keys,
          record: { run_id: fence.keyValue, sort_key: fence.sortKeyValue },
        });
      };
      await expect(write(first)).rejects.toBeInstanceOf(
        fence ? ExecutionLedgerConflictError : CoordinatorAuthorityStaleError,
      );
      expect(writes).toHaveLength(index + 1);
      expect(writes[index]).toEqual(writes[start]);
      expect(await rows(writes[index])).toEqual(prior);
      if (fence) {
        const { keyValue, sortKeyValue } = fence;
        await base.remove({ tableName, ...keys, keyValue, sortKeyValue });
      }
    }
    expect(writes[start].conditionChecks).toEqual(firstChecks);

    // Race an identical winner, then replace its coordinator before letting
    // the delayed transaction fail. Receipt lookup must beat stale detection.
    const current = guarded(unbound.bindCoordinatorAuthority(authority));
    const token = createCoordinatorAuthorityToken(authority);
    const race = writes.length;
    /** @type {Record<string, any>} */
    let winner = {};
    before = async () => {
      winner = await write(current);
      await takeover();
    };
    const delayed = write(current);
    if (repair) {
      // Repair has no receipt. A later retry observes an exact locator.
      await expect(delayed).rejects.toBeInstanceOf(
        CoordinatorAuthorityStaleError,
      );
    } else {
      const replay = await delayed;
      expect(replay).toEqual({ ...winner, applied: false });
    }
    expect(winner).toMatchObject({ applied: true });
    await expect(write(current)).resolves.toEqual({
      ...winner,
      applied: false,
    });
    const tx = writes[race];
    expect(writes.slice(race)).toEqual([tx, tx]);
    expect(tx.tableName).toBe(tableName);
    expect(tx.updateRequests).toBeUndefined();
    expect(tx.deleteRequests ?? []).toHaveLength(deletes);
    expect(tx.conditionChecks).toEqual([
      ...checks,
      ...extras,
      createCoordinatorAuthorityFence(token),
    ]);
    const puts = tx.putRequests ?? [];
    expect(await rows(tx)).toEqual([
      ...puts.map(({ record }) => record),
      ...(tx.deleteRequests ?? []).map(() => undefined),
    ]);
    return { current, token, winner, puts };
  }

  return {
    root,
    ...stores,
    base,
    unbound,
    authority,
    ledger,
    guarded,
    probe,
    writes,
  };
}

/** @typedef {Awaited<ReturnType<typeof setup>>} Harness */

// Compare complete requests and results, without normalizing away clocks,
// content IDs, authority provenance, payload references or conditions.
/** @param {(h: Harness) => Promise<unknown>} run */
async function acrossAdapters(run) {
  const adapters = getAdapterMatrix();
  expect(adapters.map(({ name }) => name)).toEqual(
    expect.arrayContaining(['dynamodb', 'lmdb', 'vanilla']),
  );
  let reference;
  for (const adapter of adapters) {
    const root = mkdtempSync(join(tmpdir(), 'wharfie-ledger-fences-'));
    try {
      const { db, cleanup } = await adapter.create();
      try {
        const h = await setup(db, root);
        await h.ledger.createManualRun({
          ...scope,
          runId,
          invocationId,
          activityId,
          transitionId: 'create',
          observedAt: now - 1,
        });
        const result = { outcome: await run(h), requests: h.writes };
        if (adapter === adapters[0]) reference = result;
        else expect(result).toEqual(reference);
      } finally {
        await cleanup();
      }
    } catch (cause) {
      throw new Error(`Ledger contract failed on ${adapter.name}`, { cause });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
}

/** @param {Ledger} ledger */
function claim(ledger, fence = fencingToken) {
  return ledger.claimInvocation({
    runId,
    invocationId,
    fencingToken: fence,
    coordinatorEpoch: ledger.getCoordinatorEpoch(),
    expectedGeneration: 0,
    expectedVersion: 1,
    transitionId: 'claim',
  });
}

/** @param {Ledger} ledger */
async function start(ledger) {
  const { attempt } = await claim(ledger);
  const coordinates = {
    runId,
    invocationId,
    attemptId: attempt.attemptId,
    generation: 1,
    fencingToken,
    coordinatorEpoch: 1,
  };
  await ledger.markAttemptStarted({
    ...coordinates,
    expectedVersion: 2,
    transitionId: 'start',
  });
  return coordinates;
}

const runRecords = [
  'head',
  'event',
  'transition',
  'run_projection',
  'run_directory',
  'invocation_projection',
];

test('ordinary claim atomically advances the head, receipt, projections and ready locator', () =>
  acrossAdapters(async ({ probe, ledger }) => {
    const { current, winner, puts } = await probe(claim, [], {
      deletes: 1,
    });
    expect(puts.map(({ record }) => record.record_type)).toEqual(
      [...runRecords, 'attempt_projection', 'ready_work_projection'].map(
        (kind) => `execution_ledger_${kind}`,
      ),
    );
    expect(puts[0].conditions).toEqual(head(1));
    expect(puts[1]).toMatchObject({
      conditions: absent,
      record: {
        type: 'attempt-claimed',
        observed_at: now,
        fence: { coordinatorEpoch: 2, invocationGeneration: 1 },
      },
    });
    expect(puts[2]).toMatchObject({
      conditions: absent,
      record: winner.receipt,
    });
    await expect(ledger.listReadyWork(scope)).resolves.toMatchObject({
      items: [
        {
          runId,
          kind: 'RECOVERY',
          attemptId: winner.attempt.attemptId,
          runVersion: 2,
        },
      ],
    });
    await expect(claim(current, 'changed')).rejects.toBeInstanceOf(
      ExecutionLedgerTransitionConflictError,
    );
    return winner;
  }));

test('a claim with inherited fences commits at 100 items and never splits at 101', () =>
  acrossAdapters(async ({ db, ledger, payloadStore, writes }) => {
    // The claim puts eight records, deletes the runnable locator and checks
    // coordinator authority. Only 90 additional checks fit alongside them.
    const fences = Array.from({ length: 91 }, (_, index) => ({
      ...keys,
      keyValue: 'dispatch',
      sortKeyValue: `guard-${index}`,
      conditions: absent,
    }));
    const atLimit = extendExecutionLedgerTransactionFences(ledger, {
      db,
      tableName,
      payloadStore,
      transactionFences: fences.slice(0, 90),
    });
    const overflow = extendExecutionLedgerTransactionFences(atLimit, {
      db,
      tableName,
      payloadStore,
      transactionFences: fences.slice(90),
    });
    const before = await ledger.listReadyWork(scope);
    const index = writes.length;
    await expect(claim(overflow)).rejects.toThrow(
      'transactionWrite requires between 1 and 100 items',
    );
    expect(writes).toHaveLength(index + 1);
    expect(writes[index].conditionChecks).toHaveLength(92);
    await expect(ledger.getEvents(runId)).resolves.toHaveLength(1);
    await expect(ledger.listReadyWork(scope)).resolves.toEqual(before);

    const winner = await claim(atLimit);
    expect(winner.applied).toBe(true);
    expect(writes[index + 1].conditionChecks).toHaveLength(91);
    await expect(claim(overflow)).resolves.toEqual({
      ...winner,
      applied: false,
    });
    expect(writes).toHaveLength(index + 2);
    return winner;
  }));

test('repair restores only the missing locator under the exact folded head', () =>
  acrossAdapters(async ({ db, ledger, probe }) => {
    const page = await ledger.listReadyWork(scope);
    const record = createExecutionLedgerReadyWorkRecord(page.items[0]);
    await db.remove({
      tableName,
      ...keys,
      keyValue: record.run_id,
      sortKeyValue: record.sort_key,
    });
    const { winner, puts } = await probe(
      (view) => view.repairReadyWork({ ...scope, runId }),
      [
        {
          ...keys,
          keyValue: runId,
          sortKeyValue: getRunHeadSortKey(),
          conditions: head(1),
        },
      ],
      { repair: true },
    );
    expect(puts).toEqual([{ ...keys, record }]);
    expect(winner).toEqual({ applied: true, runId, expected: page.items[0] });
    await expect(ledger.listReadyWork(scope)).resolves.toEqual(page);
    await expect(ledger.getEvents(runId)).resolves.toHaveLength(1);
    return winner;
  }));

test('log append fences the original STARTED assignment independently of the new coordinator', () =>
  acrossAdapters(async ({ ledger, probe }) => {
    const attempt = await start(ledger);
    const { attemptId } = attempt;
    const frame = {
      protocol: 'wharfie.activity',
      protocolVersion: 1,
      type: 'log',
      attemptId,
      sequence: 1,
      level: 'info',
      message: 'hello',
      fields: {},
    };
    const input = { ...scope, ...attempt, activityId, frame };
    const { current, winner, puts } = await probe(
      (view) => view.appendActivityAttemptLog(input),
      [
        {
          ...keys,
          keyValue: runId,
          sortKeyValue: getAttemptProjectionSortKey(attemptId),
          conditions: equals({
            record_type: 'execution_ledger_attempt_projection',
            schema_version: 10,
            invocation_id: invocationId,
            attempt_id: attemptId,
            status: 'STARTED',
            generation: 1,
            version: 2,
            fencing_token: fencingToken,
            coordinator_epoch: 1,
            revision_id: revisionId,
          }),
        },
      ],
    );
    expect(puts).toMatchObject([
      {
        conditions: absent,
        record: {
          record_type: 'execution_ledger_attempt_log_entry',
          entry_id: winner.entryId,
          accepted_at: now,
        },
      },
      {
        conditions: absent,
        record: {
          record_type: 'execution_ledger_attempt_log_head',
          last_entry_id: winner.entryId,
          entry_count: 1,
        },
      },
    ]);
    expect(winner).toMatchObject({
      attemptId,
      acknowledgedComponentSequence: 1,
    });
    await expect(
      current.appendActivityAttemptLog({
        ...input,
        frame: { ...frame, message: 'changed' },
      }),
    ).rejects.toBeInstanceOf(ExecutionLedgerConflictError);
    await expect(
      ledger.readActivityAttemptLogPage({ appId, runId, attemptId }),
    ).resolves.toMatchObject({
      items: [{ sequence: 1, acceptedAt: now, message: 'hello' }],
    });
    await expect(ledger.getEvents(runId)).resolves.toHaveLength(3);
    return winner;
  }));

/** @param {Harness} h */
async function reconcileSource({ ledger, root }) {
  const attempt = await start(ledger);
  const effectId = 'write';
  const request = {
    protocol: 'wharfie.activity',
    protocolVersion: 1,
    type: 'effect-request',
    attemptId: attempt.attemptId,
    sequence: 1,
    effectId,
    capability: 'application-state',
    operation: 'put-if-absent',
    input: { key: 'theme', value: 'dark' },
    requestedReplayProperties: ['idempotent', 'transactional'],
  };
  // Use the same real, independent destination for every control-store adapter.
  const db = createVanillaDB({ path: join(root, 'destination') });
  try {
    const options = {
      db,
      appId,
      adapterName: /** @type {const} */ ('vanilla'),
      allowTestAdapter: true,
    };
    const catalog = await createBuiltinManagedEffectCatalog({
      ...options,
      createStoreId: () => `was_${'A'.repeat(43)}`,
    });
    const adapter = catalog.resolve(request);
    const requested = await ledger.recordManagedEffectRequest({
      ...attempt,
      expectedVersion: 3,
      transitionId: 'request',
      request,
      adapter: adapter.descriptor,
      destination: adapter.destination,
      verifier: adapter.verifier,
      substantiatedReplayProperties: adapter.substantiatedReplayProperties,
    });
    const effect = { ...attempt, effectId };
    const started = await ledger.markManagedEffectStarted({
      ...effect,
      expectedVersion: requested.run.version,
      expectedEffectVersion: requested.effect.version,
      transitionId: 'deliver',
    });
    const uncertain = await ledger.markManagedEffectUncertain({
      ...effect,
      expectedVersion: started.run.version,
      expectedEffectVersion: started.effect.version,
      transitionId: 'interrupt',
      reason: { kind: 'interrupted' },
    });
    const resolver =
      await createBuiltinManagedEffectReconciliationCatalog(options);
    const resolution = await resolver.reconcileEffect({
      destinationEffectId: uncertain.effect.destinationEffectId,
      destination: adapter.destination,
      identity: { runId, invocationId, effectId },
      request,
    });
    expect(resolution.kind).toBe('not-applied');
    await ledger.reconcileUncertainManagedEffect({
      ...effect,
      expectedVersion: uncertain.run.version,
      expectedEffectVersion: uncertain.effect.version,
      uncertaintyEventId: uncertain.receipt.event_id,
      uncertaintySequence: uncertain.receipt.sequence,
      transitionId: 'resolve',
      reconciliationId: 'resolution',
      reason: { kind: 'absent' },
      resolution: {
        ...resolution,
        verifier: APPLICATION_STATE_RECONCILIATION_VERIFIER_DESCRIPTOR,
      },
    });
    return {
      sourceRunId: runId,
      sourceEffectId: effectId,
      successorId: 'retry',
      reason: { kind: 'operator' },
    };
  } finally {
    await db.close();
  }
}

test('successor authorization and creation share admission, authority and a single transaction', () =>
  acrossAdapters(async (h) => {
    const input = await reconcileSource(h);
    const { winner, token, current, puts } = await h.probe(
      (view) => view.authorizeManagedEffectSuccessorRetry(input),
      [
        await getLocalApplicationRunCreationFence({
          db: h.db,
          tableName,
          ...scope,
        }),
        createCoordinatorQuiescenceAdmissionFence({ appId, barrier: null }),
      ],
    );
    const target = winner.authorization.target.runId;
    expect(winner.coordinatorAuthority).toEqual(token);
    expect(puts.map(({ record }) => record.record_type)).toEqual(
      [...runRecords, ...runRecords, 'successor_identity'].map(
        (kind) => `execution_ledger_${kind}`,
      ),
    );
    expect(puts[0].conditions).toEqual(head(7));
    for (const put of puts.slice(6)) expect(put.conditions).toEqual(absent);
    expect(puts[12].record).toMatchObject({
      source_run_id: runId,
      target_run_id: target,
      successor_id: 'retry',
    });
    for (const [id, type, sequence] of [
      [runId, 'effect-successor-authorized', 8],
      [target, 'effect-successor-run-created', 1],
    ]) {
      const events = await current.getEvents(id);
      expect(events).toHaveLength(sequence);
      expect(events.at(-1)).toMatchObject({
        type,
        observed_at: now,
        fence: { coordinatorEpoch: 0 },
        payload: {
          coordinatorAuthority: token,
          authorization: winner.authorization,
        },
      });
    }
    await expect(
      current.authorizeManagedEffectSuccessorRetry({
        ...input,
        reason: { kind: 'changed' },
      }),
    ).rejects.toBeInstanceOf(ExecutionLedgerTransitionConflictError);
    return winner;
  }));

test('all 51 methods stay on exact store-scoped unbound, bound and extended views', async () => {
  const methods = `
    abandonUnstartedAttempt abandonUnstartedWorkflowActivityAttempt appendActivityAttemptLog
    assertCurrentCoordinatorAuthority authorizeManagedEffectSuccessorRetry bindCoordinatorAuthority
    claimInvocation claimWorkflowActivity commitManagedEffectOutcome commitManagedEffectSuccessorOutcome
    commitVerifiedAttemptTerminal commitVerifiedWorkflowActivityTerminal createManualRun createWorkflowRun
    deliverWorkflowSignal fireWorkflowTimer getAttempt getCoordinatorAuthority getCoordinatorEpoch
    getEffect getEvents getInvocation getRun getWorkflowSignalDelivery getWorkflowSignalWait getWorkflowTimer
    interruptManagedEffectSuccessor listReadyWork listRuns markAttemptStarted markAttemptUncertain
    markManagedEffectStarted markManagedEffectUncertain markWorkflowActivityAttemptUncertain
    markWorkflowActivityStarted readActivityAttemptLogPage readManagedEffectDelivery readManualRunRequest
    readRunOutput rebuildRun reconcileManagedEffectSuccessor reconcileUncertainManagedEffect
    reconcileUncertainManualAttempt reconcileUncertainWorkflowActivityAttempt recordManagedEffectRequest
    repairReadyWork requestManualRunCancellation requestWorkflowRunCancellation retireUnknownWorkflowActivity
    settleStoppedAttemptManagedEffects startManagedEffectSuccessor
  `
    .trim()
    .split(/\s+/);
  await acrossAdapters(
    async ({ base, db, payloadStore, unbound, authority, guarded }) => {
      const bind = prepareExecutionLedgerCoordinatorAuthorityBinding(
        unbound,
        db,
        tableName,
      );
      const bound = bind(authority);
      const extended = guarded(bound);
      for (const view of [unbound, bound, extended]) {
        expect(Object.keys(view).sort()).toEqual(methods);
        expect(
          Object.values(view).every((method) => typeof method === 'function'),
        ).toBe(true);
        assertScope(view, db, tableName, payloadStore);
      }
      expect(unbound.getCoordinatorEpoch()).toBe(0);
      expect(extended.getCoordinatorAuthority()).toEqual(
        createCoordinatorAuthorityToken(authority),
      );
      expect(() => bind(authority)).toThrow(TypeError);
      expect(() => extended.bindCoordinatorAuthority(authority)).toThrow(
        TypeError,
      );
      expect(() => guarded({ ...extended })).toThrow(TypeError);
      expect(() =>
        assertScope(extended, base, tableName, payloadStore),
      ).toThrow(TypeError);
      expect(() => assertScope(extended, db, 'other', payloadStore)).toThrow(
        TypeError,
      );
      expect(() =>
        assertScope(extended, db, tableName, { ...payloadStore }),
      ).toThrow(TypeError);
      return extended.getCoordinatorAuthority();
    },
  );
});

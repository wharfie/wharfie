/* eslint-env jest */
/* eslint-disable jsdoc/require-jsdoc */

import { afterEach, describe, expect, test } from '@jest/globals';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import createVanillaDB from '../../src/core/lib/db/adapters/vanilla.js';
import {
  createCoordinatorAuthority,
  createCoordinatorAuthorityToken,
} from '../../src/core/lib/db/tables/coordinator-authority.js';
import {
  CoordinatorQuiescenceBarrierClosedError,
  createCoordinatorQuiescenceBarrier,
} from '../../src/core/lib/db/tables/coordinator-quiescence-barrier.js';
import {
  ExecutionLedgerProjectionError,
  createExecutionLedger,
} from '../../src/core/lib/db/tables/execution-ledger.js';
import {
  LocalApplicationActivationAction,
  LocalApplicationActivationDestination,
  LocalApplicationAdmissionClosedError,
  createLocalApplicationActivation,
} from '../../src/core/lib/db/tables/local-application-activation.js';
import {
  getEventSortKey,
  getInvocationProjectionSortKey,
  getTransitionSortKey,
} from '../../src/core/lib/ledger/record-key.js';
import { createManagedEffectDestinationId } from '../../src/core/lib/ledger/execution-ledger-contract.js';
import { createLocalExecutionPayloadStore } from '../../src/core/lib/payload-store/local.js';
import { createCanonicalJsonSha256Id } from '../../src/core/runtime/content-id.js';
import {
  APPLICATION_STATE_EFFECT_EVIDENCE_VERIFIERS,
  APPLICATION_STATE_RECONCILIATION_VERIFIER_DESCRIPTOR,
} from '../../src/core/runtime/effects/application-state.js';
import {
  createBuiltinManagedEffectCatalog,
  createBuiltinManagedEffectReconciliationCatalog,
} from '../../src/core/runtime/effects/builtin-catalog.js';
import { createLocalWriterFence } from '../../src/core/runtime/local-writer-fence.js';
import { executeManagedEffectSuccessorRun } from '../../src/core/runtime/managed-effect-successor.js';
import { MANUAL_LEDGER_INVOCATION_ID } from '../../src/core/runtime/manual-ledger-run.js';
import { createExecutionLedgerOperatorView } from '../../src/core/runtime/operator/execution-ledger-view.js';
import { summarizeOperatorWork } from '../../src/core/runtime/operator/operator-status-work.js';

const APP_ID = 'successor-lifecycle';
const REVISION_ID = `wrv1_${'A'.repeat(43)}`;
const RELEASE = Object.freeze({
  artifactId: `waf1_${'A'.repeat(43)}`,
  revisionId: REVISION_ID,
});
const NEXT_RELEASE = Object.freeze({
  artifactId: `waf1_${'B'.repeat(42)}A`,
  revisionId: `wrv1_${'B'.repeat(42)}A`,
});
const ACTOR = Object.freeze({ kind: 'test', id: 'successor-lifecycle' });
const SOURCE_EFFECT_ID = 'write-settings';
const SOURCE_FENCE = 'source-fence';

/** @type {Array<() => Promise<void>>} */
const cleanups = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map(async (cleanup) => await cleanup()));
});

/** @param {string} attemptId @param {string} [effectId] */
function effectRequest(attemptId, effectId = SOURCE_EFFECT_ID) {
  return {
    protocol: 'wharfie.activity',
    protocolVersion: 1,
    type: 'effect-request',
    attemptId,
    sequence: 1,
    effectId,
    capability: 'application-state',
    operation: 'put-if-absent',
    input: {
      key: 'settings/theme',
      value: { dark: true, source: 'successor-lifecycle' },
    },
    requestedReplayProperties: ['idempotent', 'transactional'],
  };
}

/** @param {string} kind */
function reason(kind) {
  return {
    kind,
    phase: 'test',
    message: `managed-effect successor test: ${kind}`,
  };
}

/** @param {string} label */
async function createHarness(label) {
  const root = mkdtempSync(join(tmpdir(), `wharfie-successor-${label}-`));
  const db = createVanillaDB({ path: root });
  const tableName = `successor-${label}`;
  const catalog = await createBuiltinManagedEffectCatalog({
    db,
    appId: APP_ID,
    adapterName: 'vanilla',
    allowTestAdapter: true,
  });
  const reconciliationCatalog =
    await createBuiltinManagedEffectReconciliationCatalog({
      db,
      appId: APP_ID,
      adapterName: 'vanilla',
      allowTestAdapter: true,
    });
  const payloadStore = createLocalExecutionPayloadStore({
    path: join(root, 'payloads'),
    storeId: `successor-${label}`,
  });
  const ledger = createExecutionLedger({
    db,
    tableName,
    payloadStore,
    effectEvidenceVerifiers: [...APPLICATION_STATE_EFFECT_EVIDENCE_VERIFIERS],
  });
  cleanups.push(async () => {
    await db.close();
    rmSync(root, { recursive: true, force: true });
  });
  return {
    catalog,
    db,
    ledger,
    payloadStore,
    reconciliationCatalog,
    tableName,
  };
}

/** @param {Record<string, any>} event */
function successorEventId(event) {
  return createCanonicalJsonSha256Id({
    domain: 'wharfie:execution-ledger-event:v10',
    prefix: 'wle',
    value: {
      schemaVersion: event.schema_version,
      runId: event.run_id,
      sequence: event.sequence,
      transitionId: event.transition_id,
      requestDigest: event.request_digest,
      type: event.type,
      observedAt: event.observed_at,
      actor: event.actor,
      fence: event.fence,
      payload: event.payload,
    },
    valuePath: 'managed-effect successor event identity',
  });
}

/** @param {any} harness @param {string} suffix */
async function seedNotAppliedSource(harness, suffix) {
  const runId = `source-${suffix}`;
  const created = await harness.ledger.createManualRun({
    runId,
    appId: APP_ID,
    revisionId: REVISION_ID,
    invocationId: MANUAL_LEDGER_INVOCATION_ID,
    activityId: 'never-replay-source',
    input: { source: suffix },
    callerMetadata: {},
    transitionId: 'create',
    actor: ACTOR,
  });
  const claimed = await harness.ledger.claimInvocation({
    runId,
    invocationId: MANUAL_LEDGER_INVOCATION_ID,
    fencingToken: SOURCE_FENCE,
    expectedGeneration: 0,
    expectedVersion: created.run.version,
    transitionId: 'claim',
    actor: ACTOR,
  });
  const started = await harness.ledger.markAttemptStarted({
    runId,
    invocationId: MANUAL_LEDGER_INVOCATION_ID,
    attemptId: claimed.attempt.attemptId,
    fencingToken: claimed.attempt.fencingToken,
    generation: claimed.attempt.generation,
    expectedVersion: claimed.run.version,
    transitionId: 'start',
    actor: ACTOR,
  });
  const request = effectRequest(started.attempt.attemptId);
  const adapter = harness.catalog.resolve(request);
  const requested = await harness.ledger.recordManagedEffectRequest({
    runId,
    invocationId: MANUAL_LEDGER_INVOCATION_ID,
    attemptId: started.attempt.attemptId,
    fencingToken: started.attempt.fencingToken,
    generation: started.attempt.generation,
    expectedVersion: started.run.version,
    transitionId: 'request',
    request,
    adapter: adapter.descriptor,
    destination: adapter.destination,
    verifier: adapter.verifier,
    substantiatedReplayProperties: adapter.substantiatedReplayProperties,
    actor: ACTOR,
  });
  const effectStarted = await harness.ledger.markManagedEffectStarted({
    runId,
    invocationId: MANUAL_LEDGER_INVOCATION_ID,
    attemptId: started.attempt.attemptId,
    effectId: SOURCE_EFFECT_ID,
    fencingToken: started.attempt.fencingToken,
    generation: started.attempt.generation,
    expectedVersion: requested.run.version,
    expectedEffectVersion: requested.effect.version,
    transitionId: 'effect-start',
    actor: ACTOR,
  });
  const interrupted = await harness.ledger.markManagedEffectUncertain({
    runId,
    invocationId: MANUAL_LEDGER_INVOCATION_ID,
    attemptId: started.attempt.attemptId,
    effectId: SOURCE_EFFECT_ID,
    fencingToken: started.attempt.fencingToken,
    generation: started.attempt.generation,
    expectedVersion: effectStarted.run.version,
    expectedEffectVersion: effectStarted.effect.version,
    transitionId: 'effect-uncertain',
    reason: reason('source-effect-unknown'),
    actor: ACTOR,
  });
  const destination = await harness.reconciliationCatalog.reconcileEffect({
    destinationEffectId: interrupted.effect.destinationEffectId,
    destination: interrupted.effect.destination,
    identity: {
      runId,
      invocationId: MANUAL_LEDGER_INVOCATION_ID,
      effectId: SOURCE_EFFECT_ID,
    },
    request,
  });
  expect(destination.kind).toBe('not-applied');
  const reconciled = await harness.ledger.reconcileUncertainManagedEffect({
    runId,
    invocationId: MANUAL_LEDGER_INVOCATION_ID,
    attemptId: interrupted.attempt.attemptId,
    effectId: SOURCE_EFFECT_ID,
    fencingToken: interrupted.attempt.fencingToken,
    generation: interrupted.attempt.generation,
    coordinatorEpoch: interrupted.attempt.coordinatorEpoch,
    expectedVersion: interrupted.run.version,
    expectedEffectVersion: interrupted.effect.version,
    uncertaintyEventId: interrupted.receipt.event_id,
    uncertaintySequence: interrupted.receipt.sequence,
    transitionId: 'source-not-applied',
    reconciliationId: `source-not-applied-${suffix}`,
    reason: reason('source-not-applied'),
    resolution: {
      kind: 'not-applied',
      verifier: APPLICATION_STATE_RECONCILIATION_VERIFIER_DESCRIPTOR,
      evidence: destination.evidence,
    },
    actor: ACTOR,
  });
  expect(reconciled.effect.status).toBe('NOT_APPLIED');
  return { request, runId };
}

/** @param {any} harness @param {string} sourceRunId @param {string} sourceEffectId @param {string} successorId */
async function authorizeSuccessor(
  harness,
  sourceRunId,
  sourceEffectId,
  successorId,
) {
  return await harness.ledger.authorizeManagedEffectSuccessorRetry({
    sourceRunId,
    sourceEffectId,
    successorId,
    reason: reason('operator-retry'),
    actor: ACTOR,
  });
}

/** @param {ReturnType<typeof createLocalApplicationActivation>} activation */
async function activateApplication(activation) {
  const begun = await activation.beginInstall({
    appId: APP_ID,
    target: RELEASE,
  });
  const transitionId = begun.activation.transition.transitionId;
  await activation.markQuiescent({ appId: APP_ID, transitionId });
  await activation.markSelected({
    appId: APP_ID,
    transitionId,
    destination: LocalApplicationActivationDestination.TARGET,
  });
  await activation.markActivating({ appId: APP_ID, transitionId });
  await activation.completeActivation({ appId: APP_ID, transitionId });
}

/** @param {ReturnType<typeof createLocalApplicationActivation>} activation */
async function closeApplicationAdmission(activation) {
  await activation.beginChange({
    appId: APP_ID,
    action: LocalApplicationActivationAction.UPDATE,
    source: RELEASE,
    target: NEXT_RELEASE,
  });
}

/** @param {import('../../src/core/lib/db/base.js').DBClient} db @param {() => Promise<void>} beforeConditionedWrite */
function interceptFirstConditionedWrite(db, beforeConditionedWrite) {
  let intercepted = false;
  return /** @type {import('../../src/core/lib/db/base.js').DBClient} */ (
    new Proxy(db, {
      get(target, property, receiver) {
        if (property === 'transactionWrite') {
          /** @param {import('../../src/core/lib/db/base.js').TransactionWriteParams} params */
          return async (params) => {
            if (!intercepted && params.conditionChecks?.length) {
              intercepted = true;
              await beforeConditionedWrite();
            }
            return await target.transactionWrite(params);
          };
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    })
  );
}

describe('managed-effect successor dedicated lifecycle', () => {
  test('retains one admission authority across both successor events and later-authority replay', async () => {
    const harness = await createHarness('admission-provenance');
    const source = await seedNotAppliedSource(harness, 'admission-provenance');
    const authorities = createCoordinatorAuthority({
      db: harness.db,
      tableName: harness.tableName,
    });
    const first = await authorities.acquire({
      appId: APP_ID,
      coordinatorId: 'successor-coordinator-a',
      requestId: 'acquire-successor-coordinator-a',
      observedAt: 10,
    });
    const token = createCoordinatorAuthorityToken(first.authority);
    harness.ledger = harness.ledger.bindCoordinatorAuthority(first.authority);
    const accepted = await authorizeSuccessor(
      harness,
      source.runId,
      SOURCE_EFFECT_ID,
      'admission-provenance-successor',
    );
    expect(accepted).toMatchObject({
      applied: true,
      coordinatorAuthority: token,
    });
    const sourceEvents = await harness.ledger.getEvents(source.runId);
    const sourceEvent = sourceEvents.find(
      ({ type }) => type === 'effect-successor-authorized',
    );
    const targetEvents = await harness.ledger.getEvents(
      accepted.authorization.target.runId,
    );
    expect(sourceEvent).toMatchObject({
      fence: expect.objectContaining({ coordinatorEpoch: 0 }),
      payload: expect.objectContaining({ coordinatorAuthority: token }),
    });
    expect(targetEvents).toEqual([
      expect.objectContaining({
        type: 'effect-successor-run-created',
        fence: { coordinatorEpoch: 0, invocationGeneration: 0 },
        payload: expect.objectContaining({ coordinatorAuthority: token }),
      }),
    ]);

    const successor = await authorities.takeover({
      appId: APP_ID,
      coordinatorId: 'successor-coordinator-b',
      requestId: 'replace-successor-coordinator-a',
      observedAuthority: first.authority,
      confirmAuthorityReplacement: true,
      observedAt: 20,
    });
    const successorLedger = createExecutionLedger({
      db: harness.db,
      tableName: harness.tableName,
      payloadStore: harness.payloadStore,
      coordinatorAuthority: successor.authority,
      effectEvidenceVerifiers: [...APPLICATION_STATE_EFFECT_EVIDENCE_VERIFIERS],
    });
    await expect(
      successorLedger.authorizeManagedEffectSuccessorRetry({
        sourceRunId: source.runId,
        sourceEffectId: SOURCE_EFFECT_ID,
        successorId: 'admission-provenance-successor',
        reason: reason('operator-retry'),
        actor: ACTOR,
      }),
    ).resolves.toMatchObject({
      applied: false,
      coordinatorAuthority: token,
    });
    for (const runId of [source.runId, accepted.authorization.target.runId]) {
      // eslint-disable-next-line no-await-in-loop
      const rebuilt = await successorLedger.rebuildRun(runId);
      if (!rebuilt) throw new Error('Expected retained successor-linked run.');
      const operatorView = createExecutionLedgerOperatorView(rebuilt);
      const serializedOperatorView = JSON.stringify(operatorView);
      for (const privateValue of [
        'coordinatorAuthority',
        'authorityId',
        'coordinatorId',
        token.authorityId,
        token.coordinatorId,
      ]) {
        expect(serializedOperatorView).not.toContain(privateValue);
      }
    }

    const targetEvent = targetEvents[0];
    if (!targetEvent) throw new Error('Expected target creation event.');
    const forgedPayload = JSON.parse(JSON.stringify(targetEvent.payload));
    forgedPayload.coordinatorAuthority = createCoordinatorAuthorityToken(
      successor.authority,
    );
    const forgedEventId = successorEventId({
      ...targetEvent,
      payload: forgedPayload,
    });
    await harness.db.update({
      tableName: harness.tableName,
      keyName: 'run_id',
      keyValue: accepted.authorization.target.runId,
      sortKeyName: 'sort_key',
      sortKeyValue: getEventSortKey(1),
      updates: [
        { property: ['payload'], propertyValue: forgedPayload },
        { property: ['event_id'], propertyValue: forgedEventId },
      ],
    });
    await harness.db.update({
      tableName: harness.tableName,
      keyName: 'run_id',
      keyValue: accepted.authorization.target.runId,
      sortKeyName: 'sort_key',
      sortKeyValue: getTransitionSortKey('create'),
      updates: [{ property: ['event_id'], propertyValue: forgedEventId }],
    });
    await expect(
      successorLedger.rebuildRun(accepted.authorization.target.runId),
    ).rejects.toMatchObject({
      name: ExecutionLedgerProjectionError.name,
      reason: 'successor atomic source-target link is unavailable',
    });
  });

  test('fences new successors while preserving an exact authorized replay', async () => {
    const harness = await createHarness('admission');
    const replaySource = await seedNotAppliedSource(
      harness,
      'admission-replay',
    );
    const closedSource = await seedNotAppliedSource(
      harness,
      'admission-closed',
    );
    const accepted = await authorizeSuccessor(
      harness,
      replaySource.runId,
      SOURCE_EFFECT_ID,
      'admission-replay-successor',
    );
    const activation = createLocalApplicationActivation({
      db: harness.db,
      tableName: harness.tableName,
    });
    await activation.beginInstall({ appId: APP_ID, target: RELEASE });

    await expect(
      authorizeSuccessor(
        harness,
        replaySource.runId,
        SOURCE_EFFECT_ID,
        'admission-replay-successor',
      ),
    ).resolves.toMatchObject({
      applied: false,
      authorization: { target: accepted.authorization.target },
    });
    await expect(
      authorizeSuccessor(
        harness,
        closedSource.runId,
        SOURCE_EFFECT_ID,
        'admission-closed-successor',
      ),
    ).rejects.toBeInstanceOf(LocalApplicationAdmissionClosedError);
  });

  test('keeps an exact successor replay available while coordinator admission is closed', async () => {
    const harness = await createHarness('coordinator-admission');
    const replaySource = await seedNotAppliedSource(
      harness,
      'coordinator-admission-replay',
    );
    const closedSource = await seedNotAppliedSource(
      harness,
      'coordinator-admission-closed',
    );
    const authorities = createCoordinatorAuthority({
      db: harness.db,
      tableName: harness.tableName,
    });
    const acquired = await authorities.acquire({
      appId: APP_ID,
      coordinatorId: 'successor-coordinator-barrier',
      requestId: 'acquire-successor-coordinator-barrier',
      observedAt: 30,
    });
    harness.ledger = harness.ledger.bindCoordinatorAuthority(
      acquired.authority,
    );
    const accepted = await authorizeSuccessor(
      harness,
      replaySource.runId,
      SOURCE_EFFECT_ID,
      'coordinator-admission-replay-successor',
    );
    const barrier = createCoordinatorQuiescenceBarrier({
      db: harness.db,
      tableName: harness.tableName,
    });
    await barrier.close({
      authority: acquired.authority,
      requestId: 'close-successor-admission',
      predecessor: null,
      observedAt: 31,
    });

    await expect(
      authorizeSuccessor(
        harness,
        replaySource.runId,
        SOURCE_EFFECT_ID,
        'coordinator-admission-replay-successor',
      ),
    ).resolves.toMatchObject({
      applied: false,
      authorization: { target: accepted.authorization.target },
    });
    await expect(
      authorizeSuccessor(
        harness,
        closedSource.runId,
        SOURCE_EFFECT_ID,
        'coordinator-admission-closed-successor',
      ),
    ).rejects.toBeInstanceOf(CoordinatorQuiescenceBarrierClosedError);
  });

  test('rejects a successor when activation changes after preflight', async () => {
    const harness = await createHarness('admission-race');
    const activation = createLocalApplicationActivation({
      db: harness.db,
      tableName: harness.tableName,
    });
    await activateApplication(activation);
    const source = await seedNotAppliedSource(harness, 'admission-race');
    const racingDb = interceptFirstConditionedWrite(harness.db, async () => {
      await closeApplicationAdmission(activation);
    });
    const racingLedger = createExecutionLedger({
      db: racingDb,
      tableName: harness.tableName,
      payloadStore: harness.payloadStore,
      effectEvidenceVerifiers: [...APPLICATION_STATE_EFFECT_EVIDENCE_VERIFIERS],
    });

    await expect(
      racingLedger.authorizeManagedEffectSuccessorRetry({
        sourceRunId: source.runId,
        sourceEffectId: SOURCE_EFFECT_ID,
        successorId: 'admission-race-successor',
        reason: reason('operator-retry'),
        actor: ACTOR,
      }),
    ).rejects.toBeInstanceOf(LocalApplicationAdmissionClosedError);
    await expect(harness.ledger.getEvents(source.runId)).resolves.not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'effect-successor-authorized' }),
      ]),
    );
  });

  test('returns an exact raced successor before reclassifying admission', async () => {
    const harness = await createHarness('admission-winner');
    const activation = createLocalApplicationActivation({
      db: harness.db,
      tableName: harness.tableName,
    });
    await activateApplication(activation);
    const source = await seedNotAppliedSource(harness, 'admission-winner');
    const successorId = 'admission-raced-winner';
    const racingDb = interceptFirstConditionedWrite(harness.db, async () => {
      await authorizeSuccessor(
        harness,
        source.runId,
        SOURCE_EFFECT_ID,
        successorId,
      );
      await closeApplicationAdmission(activation);
    });
    const racingLedger = createExecutionLedger({
      db: racingDb,
      tableName: harness.tableName,
      payloadStore: harness.payloadStore,
      effectEvidenceVerifiers: [...APPLICATION_STATE_EFFECT_EVIDENCE_VERIFIERS],
    });

    await expect(
      racingLedger.authorizeManagedEffectSuccessorRetry({
        sourceRunId: source.runId,
        sourceEffectId: SOURCE_EFFECT_ID,
        successorId,
        reason: reason('operator-retry'),
        actor: ACTOR,
      }),
    ).resolves.toMatchObject({
      applied: false,
      authorization: { successorId },
    });
  });

  test('uses atomic start/interruption/reconciliation transitions and permits an exact S1 -> S2 chain', async () => {
    const harness = await createHarness('chain');
    const source = await seedNotAppliedSource(harness, 'chain');
    const handoff1 = await authorizeSuccessor(
      harness,
      source.runId,
      SOURCE_EFFECT_ID,
      'successor-one',
    );

    await expect(
      harness.ledger.claimInvocation({
        runId: handoff1.authorization.target.runId,
        invocationId: handoff1.authorization.target.invocationId,
        fencingToken: 'illegal-generic-claim',
        expectedGeneration: 0,
        expectedVersion: handoff1.targetRun.version,
        transitionId: 'illegal-claim',
        actor: ACTOR,
      }),
    ).rejects.toThrow(/authorized only for a manual activity run/);
    await expect(
      harness.ledger.markAttemptStarted({
        runId: handoff1.authorization.target.runId,
        invocationId: handoff1.authorization.target.invocationId,
        attemptId: 'illegal-generic-attempt',
        fencingToken: 'illegal-generic-fence',
        generation: 1,
        coordinatorEpoch: 0,
        expectedVersion: handoff1.targetRun.version,
        transitionId: 'illegal-attempt-start',
        actor: ACTOR,
      }),
    ).rejects.toThrow(/authorized only for a manual activity run/);

    const started1 = await harness.ledger.startManagedEffectSuccessor({
      runId: handoff1.authorization.target.runId,
      fencingToken: 'successor-one-fence',
      expectedVersion: handoff1.targetRun.version,
      transitionId: 'successor-start',
      actor: ACTOR,
    });
    expect(started1).toMatchObject({
      applied: true,
      dispatchAuthorized: true,
      run: { status: 'RUNNING' },
      invocation: { status: 'RUNNING', generation: 1 },
      attempt: { status: 'STARTED' },
      effect: { status: 'STARTED' },
    });
    await expect(
      harness.ledger.markManagedEffectStarted({
        runId: handoff1.authorization.target.runId,
        invocationId: handoff1.authorization.target.invocationId,
        attemptId: started1.attempt.attemptId,
        effectId: started1.effect.effectId,
        fencingToken: started1.attempt.fencingToken,
        generation: started1.attempt.generation,
        coordinatorEpoch: started1.attempt.coordinatorEpoch,
        expectedVersion: started1.run.version,
        expectedEffectVersion: started1.effect.version,
        transitionId: 'illegal-effect-start',
        actor: ACTOR,
      }),
    ).rejects.toThrow(/authorized only for a manual activity run/);
    await expect(
      harness.ledger.commitManagedEffectOutcome({
        runId: handoff1.authorization.target.runId,
        invocationId: handoff1.authorization.target.invocationId,
        attemptId: started1.attempt.attemptId,
        effectId: started1.effect.effectId,
        fencingToken: started1.attempt.fencingToken,
        generation: started1.attempt.generation,
        coordinatorEpoch: started1.attempt.coordinatorEpoch,
        expectedVersion: started1.run.version,
        expectedEffectVersion: started1.effect.version,
        transitionId: 'illegal-effect-outcome',
        outcome: { ok: true },
        actor: ACTOR,
      }),
    ).rejects.toThrow(/authorized only for a manual activity run/);
    const replayedStart = await harness.ledger.startManagedEffectSuccessor({
      runId: handoff1.authorization.target.runId,
      fencingToken: 'successor-one-fence',
      expectedVersion: handoff1.targetRun.version,
      transitionId: 'successor-start',
      actor: ACTOR,
    });
    expect(replayedStart).toMatchObject({
      applied: false,
      dispatchAuthorized: false,
      attempt: { status: 'STARTED' },
      effect: { status: 'STARTED' },
    });
    const targetOneEvents = await harness.ledger.getEvents(
      handoff1.authorization.target.runId,
    );
    expect(targetOneEvents.map((event) => event.type)).toEqual([
      'effect-successor-run-created',
      'effect-successor-started',
    ]);

    const interrupted1 = await harness.ledger.interruptManagedEffectSuccessor({
      runId: handoff1.authorization.target.runId,
      fencingToken: started1.attempt.fencingToken,
      generation: started1.attempt.generation,
      expectedVersion: started1.run.version,
      expectedEffectVersion: started1.effect.version,
      transitionId: 'successor-interrupted',
      reason: reason('test-stop-after-start'),
      actor: ACTOR,
      coordinatorEpoch: started1.attempt.coordinatorEpoch,
    });
    expect(interrupted1).toMatchObject({
      run: { status: 'BLOCKED' },
      invocation: { status: 'UNCERTAIN' },
      attempt: { status: 'ABANDONED' },
      effect: { status: 'UNCERTAIN' },
    });
    const firstDestination =
      await harness.reconciliationCatalog.reconcileEffect({
        destinationEffectId: interrupted1.effect.destinationEffectId,
        destination: interrupted1.effect.destination,
        identity: {
          runId: interrupted1.run.runId,
          invocationId: interrupted1.invocation.invocationId,
          effectId: interrupted1.effect.effectId,
        },
        request: effectRequest(
          interrupted1.attempt.attemptId,
          interrupted1.effect.effectId,
        ),
      });
    expect(firstDestination.kind).toBe('not-applied');
    if (firstDestination.kind !== 'not-applied') {
      throw new Error(
        'Expected a permanent not-applied successor disposition.',
      );
    }
    const reconciled1 = await harness.ledger.reconcileManagedEffectSuccessor({
      runId: handoff1.authorization.target.runId,
      fencingToken: interrupted1.attempt.fencingToken,
      generation: interrupted1.attempt.generation,
      expectedVersion: interrupted1.run.version,
      expectedEffectVersion: interrupted1.effect.version,
      uncertaintyEventId: interrupted1.receipt.event_id,
      uncertaintySequence: interrupted1.receipt.sequence,
      transitionId: 'successor-reconciled',
      reconciliationId: 'successor-one-not-applied',
      reason: reason('successor-not-applied'),
      resolution: {
        kind: 'not-applied',
        verifier: APPLICATION_STATE_RECONCILIATION_VERIFIER_DESCRIPTOR,
        evidence: firstDestination.evidence,
      },
      actor: ACTOR,
      coordinatorEpoch: interrupted1.attempt.coordinatorEpoch,
    });
    expect(reconciled1).toMatchObject({
      run: { status: 'FAILED' },
      invocation: { status: 'FAILED', terminal: { type: 'failed' } },
      attempt: { status: 'ABANDONED' },
      effect: { status: 'NOT_APPLIED' },
    });
    await expect(
      harness.ledger.readRunOutput({
        appId: APP_ID,
        runId: handoff1.authorization.target.runId,
      }),
    ).resolves.toEqual({
      scope: {
        appId: APP_ID,
        revisionId: REVISION_ID,
        runId: handoff1.authorization.target.runId,
      },
      snapshot: {
        runKind: 'effect-successor',
        status: 'FAILED',
        version: reconciled1.run.version,
        lastSequence: reconciled1.run.lastSequence,
      },
      outputs: [],
      terminal: {
        type: 'failed',
        error: {
          code: 'managed-effect-not-applied',
          name: 'ManagedEffectNotAppliedError',
          message: 'The managed effect was verified as not applied.',
          details: {},
        },
      },
    });
    const beforeSecondAuthorization = await harness.ledger.rebuildRun(
      handoff1.authorization.target.runId,
    );
    const handoff2 = await authorizeSuccessor(
      harness,
      handoff1.authorization.target.runId,
      handoff1.authorization.target.effectId,
      'successor-two',
    );
    const afterSecondAuthorization = await harness.ledger.rebuildRun(
      handoff1.authorization.target.runId,
    );
    if (!beforeSecondAuthorization || !afterSecondAuthorization) {
      throw new Error(
        'Expected retained S1 source views before and after authorization.',
      );
    }
    expect(afterSecondAuthorization.run).toMatchObject({ status: 'FAILED' });
    expect(afterSecondAuthorization.invocations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          status: 'FAILED',
          terminal: {
            type: 'failed',
            attemptId: reconciled1.attempt.attemptId,
          },
        }),
      ]),
    );
    expect(afterSecondAuthorization.attempts).toEqual(
      beforeSecondAuthorization.attempts,
    );
    expect(afterSecondAuthorization.effects).toEqual(
      beforeSecondAuthorization.effects,
    );
    expect(handoff2.authorization.source).toMatchObject({
      runId: handoff1.authorization.target.runId,
      invocationId: handoff1.authorization.target.invocationId,
      attemptId: reconciled1.attempt.attemptId,
      effectId: handoff1.authorization.target.effectId,
      reconciliationId: 'successor-one-not-applied',
      disposition: 'NOT_APPLIED',
    });

    const started2 = await harness.ledger.startManagedEffectSuccessor({
      runId: handoff2.authorization.target.runId,
      fencingToken: 'successor-two-fence',
      expectedVersion: handoff2.targetRun.version,
      transitionId: 'successor-start',
      actor: ACTOR,
    });
    const request2 = effectRequest(
      started2.attempt.attemptId,
      started2.effect.effectId,
    );
    const adapter2 = harness.catalog.resolve(request2);
    const outcome2 = await adapter2.execute({
      destinationEffectId: started2.effect.destinationEffectId,
      destination: adapter2.destination,
      identity: {
        runId: started2.run.runId,
        invocationId: started2.invocation.invocationId,
        attemptId: started2.attempt.attemptId,
        effectId: started2.effect.effectId,
      },
      request: request2,
    });
    const terminal2 = await harness.ledger.commitManagedEffectSuccessorOutcome({
      runId: handoff2.authorization.target.runId,
      fencingToken: started2.attempt.fencingToken,
      generation: started2.attempt.generation,
      expectedVersion: started2.run.version,
      expectedEffectVersion: started2.effect.version,
      transitionId: 'successor-terminal',
      outcome: outcome2,
      actor: ACTOR,
      coordinatorEpoch: started2.attempt.coordinatorEpoch,
    });
    expect(terminal2).toMatchObject({
      run: { status: 'COMPLETED' },
      invocation: { status: 'COMPLETED', terminal: { type: 'completed' } },
      attempt: { status: 'COMPLETED' },
      effect: { status: 'COMPLETED' },
    });
    await expect(
      harness.ledger.readRunOutput({
        appId: APP_ID,
        runId: handoff2.authorization.target.runId,
      }),
    ).resolves.toEqual({
      scope: {
        appId: APP_ID,
        revisionId: REVISION_ID,
        runId: handoff2.authorization.target.runId,
      },
      snapshot: {
        runKind: 'effect-successor',
        status: 'COMPLETED',
        version: terminal2.run.version,
        lastSequence: terminal2.run.lastSequence,
      },
      outputs: [],
      terminal: { type: 'completed', result: outcome2.result },
    });
    expect(
      (await harness.ledger.getEvents(handoff2.authorization.target.runId)).map(
        (event) => event.type,
      ),
    ).toEqual([
      'effect-successor-run-created',
      'effect-successor-started',
      'effect-successor-terminal',
    ]);
    // Success of the chain never settles its source, so operators still see
    // that uncertain run as blocked work.
    await expect(
      summarizeOperatorWork(harness.ledger, APP_ID),
    ).resolves.toMatchObject({
      scanned: 3,
      nonterminal: 1,
      blocked: 1,
      blockers: [{ runId: source.runId, kind: 'manual', state: 'blocked' }],
    });
  });

  test('rejects a rehashed interruption that rewrites invocation generation', async () => {
    const harness = await createHarness('interruption-generation-forgery');
    const source = await seedNotAppliedSource(
      harness,
      'interruption-generation-forgery',
    );
    const handoff = await authorizeSuccessor(
      harness,
      source.runId,
      SOURCE_EFFECT_ID,
      'interruption-generation-forgery-successor',
    );
    const started = await harness.ledger.startManagedEffectSuccessor({
      runId: handoff.authorization.target.runId,
      fencingToken: 'interruption-generation-forgery-fence',
      expectedVersion: handoff.targetRun.version,
      transitionId: 'successor-start',
      actor: ACTOR,
    });
    const interrupted = await harness.ledger.interruptManagedEffectSuccessor({
      runId: handoff.authorization.target.runId,
      fencingToken: started.attempt.fencingToken,
      generation: started.attempt.generation,
      coordinatorEpoch: started.attempt.coordinatorEpoch,
      expectedVersion: started.run.version,
      expectedEffectVersion: started.effect.version,
      transitionId: 'successor-interrupted',
      reason: reason('interruption-generation-forgery'),
      actor: ACTOR,
    });
    const runId = handoff.authorization.target.runId;
    const invocationId = handoff.authorization.target.invocationId;
    const event = await harness.db.get({
      tableName: harness.tableName,
      keyName: 'run_id',
      keyValue: runId,
      sortKeyName: 'sort_key',
      sortKeyValue: getEventSortKey(interrupted.receipt.sequence),
      consistentRead: true,
    });
    if (!event) throw new Error('Expected successor interruption event.');
    const forgedPayload = JSON.parse(JSON.stringify(event.payload));
    forgedPayload.invocation.generation = 99;
    const forgedEventId = successorEventId({
      ...event,
      payload: forgedPayload,
    });
    /** @param {string} sortKeyValue @param {any[]} updates */
    const update = async (sortKeyValue, updates) =>
      await harness.db.update({
        tableName: harness.tableName,
        keyName: 'run_id',
        keyValue: runId,
        sortKeyName: 'sort_key',
        sortKeyValue,
        updates,
      });
    await update(getEventSortKey(interrupted.receipt.sequence), [
      { property: ['payload'], propertyValue: forgedPayload },
      { property: ['event_id'], propertyValue: forgedEventId },
    ]);
    await update(getTransitionSortKey('successor-interrupted'), [
      { property: ['event_id'], propertyValue: forgedEventId },
    ]);
    await update(getInvocationProjectionSortKey(invocationId), [
      { property: ['generation'], propertyValue: 99 },
      { property: ['data', 'generation'], propertyValue: 99 },
    ]);

    await expect(harness.ledger.rebuildRun(runId)).rejects.toBeInstanceOf(
      ExecutionLedgerProjectionError,
    );
  });

  test('rejects every pinned catalog drift before creating an attempt or effect', async () => {
    const harness = await createHarness('catalog-drift');
    const source = await seedNotAppliedSource(harness, 'catalog-drift');
    const handoff = await authorizeSuccessor(
      harness,
      source.runId,
      SOURCE_EFFECT_ID,
      'catalog-drift-successor',
    );
    const before = await harness.ledger.rebuildRun(
      handoff.authorization.target.runId,
    );
    if (!before) throw new Error('Catalog-drift successor target disappeared.');
    const baseAdapter = harness.catalog.resolve(
      effectRequest(
        'catalog-drift-preflight',
        handoff.authorization.target.effectId,
      ),
    );
    const changedDestination = {
      ...baseAdapter.destination,
      bindingId: 'drifted-binding',
    };
    const cases = [
      {
        label: 'adapter descriptor',
        catalog: {
          ...harness.catalog,
          resolve: () =>
            Object.freeze({
              ...baseAdapter,
              descriptor: { ...baseAdapter.descriptor, version: 99 },
            }),
        },
      },
      {
        label: 'adapter destination',
        catalog: {
          ...harness.catalog,
          resolve: () =>
            Object.freeze({ ...baseAdapter, destination: changedDestination }),
        },
      },
      {
        label: 'adapter verifier',
        catalog: {
          ...harness.catalog,
          resolve: () =>
            Object.freeze({
              ...baseAdapter,
              verifier: { ...baseAdapter.verifier, version: 99 },
            }),
        },
      },
      {
        label: 'substantiated replay properties',
        catalog: {
          ...harness.catalog,
          resolve: () =>
            Object.freeze({
              ...baseAdapter,
              substantiatedReplayProperties: [],
            }),
        },
      },
      {
        label: 'catalog destination',
        catalog: {
          ...harness.catalog,
          destination: changedDestination,
          resolve: () => baseAdapter,
        },
      },
    ];

    for (const drift of cases) {
      await expect(
        executeManagedEffectSuccessorRun({
          ledger: harness.ledger,
          authorization: handoff.authorization,
          request: handoff.request,
          catalog: drift.catalog,
          actor: ACTOR,
          createFencingToken: () => `catalog-drift-${drift.label}`,
        }),
      ).rejects.toThrow(/catalog does not match the successor authorization/);
      expect(
        await harness.ledger.rebuildRun(handoff.authorization.target.runId),
      ).toEqual(before);
    }
    expect(before).toMatchObject({
      run: { status: 'RUNNING' },
      invocations: [expect.objectContaining({ status: 'RUNNABLE' })],
      attempts: [],
      effects: [],
    });
  });

  test('a newly authorized successor fences unrelated writers even before its first attempt', async () => {
    const harness = await createHarness('successor-fence');
    const source = await seedNotAppliedSource(harness, 'successor-fence');
    const { authority } = await createCoordinatorAuthority(harness).acquire({
      appId: APP_ID,
      coordinatorId: 'writer-test',
      requestId: 'acquire-writer',
    });
    harness.ledger = harness.ledger.bindCoordinatorAuthority(authority);
    const identity = {
      appId: APP_ID,
      revisionId: REVISION_ID,
      manifest: {
        activities: {
          'never-replay-source': { uncertainty: { writerGroup: 'settings' } },
          independent: { uncertainty: { writerGroup: 'pages' } },
          audit: { uncertainty: 'read-only' },
        },
      },
    };
    const fence = await createLocalWriterFence(harness.ledger, identity);
    if (!fence) throw new Error('Expected writer exclusion.');
    expect(fence.allows('never-replay-source')).toBe(false);
    expect(fence.allows('independent')).toBe(true);
    const handoff = await authorizeSuccessor(
      harness,
      source.runId,
      SOURCE_EFFECT_ID,
      'pending-successor',
    );
    const runId = handoff.authorization.target.runId;
    expect(await harness.ledger.rebuildRun(runId)).toMatchObject({
      run: { status: 'RUNNING', trigger: { kind: 'effect-successor' } },
      attempts: [],
    });
    await fence.refresh(runId);
    expect(fence.allows('audit')).toBe(true);
    expect(fence.allows('independent')).toBe(false);
    const startup = await createLocalWriterFence(harness.ledger, identity);
    expect(startup?.allows('independent')).toBe(false);
    expect(startup?.allows('audit')).toBe(true);
    const executed = await executeManagedEffectSuccessorRun({
      ledger: harness.ledger,
      authorization: handoff.authorization,
      request: handoff.request,
      catalog: harness.catalog,
      actor: ACTOR,
      createFencingToken: () => 'successor-fence',
    });
    expect(executed.outcome.disposition).toBe('completed');
    await fence.refresh(runId);
    expect(fence.allows('independent')).toBe(true);
    expect(fence.allows('never-replay-source')).toBe(false);
  });

  test('target-only runtime dispatches exactly once and never re-enters generic lifecycle events', async () => {
    const harness = await createHarness('runtime');
    const source = await seedNotAppliedSource(harness, 'runtime');
    const handoff = await authorizeSuccessor(
      harness,
      source.runId,
      SOURCE_EFFECT_ID,
      'runtime-successor',
    );

    const first = await executeManagedEffectSuccessorRun({
      ledger: harness.ledger,
      authorization: handoff.authorization,
      request: handoff.request,
      catalog: harness.catalog,
      actor: ACTOR,
      createFencingToken: () => 'runtime-successor-fence',
    });
    expect(first.outcome).toMatchObject({
      disposition: 'completed',
      reused: false,
    });
    const eventsAfterFirst = await harness.ledger.getEvents(
      handoff.authorization.target.runId,
    );
    expect(eventsAfterFirst.map((event) => event.type)).toEqual([
      'effect-successor-run-created',
      'effect-successor-started',
      'effect-successor-terminal',
    ]);

    const replay = await executeManagedEffectSuccessorRun({
      ledger: harness.ledger,
      authorization: handoff.authorization,
      request: handoff.request,
      actor: ACTOR,
    });
    expect(replay.outcome).toMatchObject({
      disposition: 'completed',
      reused: true,
    });
    expect(
      await harness.ledger.getEvents(handoff.authorization.target.runId),
    ).toEqual(eventsAfterFirst);
  });

  test('stamps successor dispatch with the bound coordinator epoch', async () => {
    const harness = await createHarness('runtime-coordinator-epoch');
    const source = await seedNotAppliedSource(
      harness,
      'runtime-coordinator-epoch',
    );
    const handoff = await authorizeSuccessor(
      harness,
      source.runId,
      SOURCE_EFFECT_ID,
      'runtime-coordinator-epoch-successor',
    );
    const ledger = {
      ...harness.ledger,
      getCoordinatorEpoch: () => 7,
    };

    await expect(
      executeManagedEffectSuccessorRun({
        ledger,
        authorization: handoff.authorization,
        request: handoff.request,
        catalog: harness.catalog,
        actor: ACTOR,
        createFencingToken: () => 'runtime-coordinator-epoch-fence',
      }),
    ).resolves.toMatchObject({
      outcome: { disposition: 'completed', reused: false },
    });
    await expect(
      harness.ledger.rebuildRun(handoff.authorization.target.runId),
    ).resolves.toMatchObject({
      attempts: [expect.objectContaining({ coordinatorEpoch: 7 })],
    });
  });

  test('concurrent target executors grant one atomic dispatch authority', async () => {
    const harness = await createHarness('concurrent-runtime');
    const source = await seedNotAppliedSource(harness, 'concurrent-runtime');
    const handoff = await authorizeSuccessor(
      harness,
      source.runId,
      SOURCE_EFFECT_ID,
      'concurrent-runtime-successor',
    );

    let startArrivals = 0;
    /** @type {() => void} */
    let releaseStarts = () => {};
    /** @type {Promise<void>} */
    const bothStartsArrived = new Promise((resolve) => {
      releaseStarts = () => resolve();
    });
    const racingLedger = {
      ...harness.ledger,
      async startManagedEffectSuccessor(
        /** @type {Record<string, any>} */ input,
      ) {
        startArrivals += 1;
        if (startArrivals === 2) releaseStarts();
        await bothStartsArrived;
        return await harness.ledger.startManagedEffectSuccessor(input);
      },
    };

    let adapterCalls = 0;
    /** @type {() => void} */
    let releaseAdapter = () => {};
    /** @type {Promise<void>} */
    const adapterReleased = new Promise((resolve) => {
      releaseAdapter = () => resolve();
    });
    /** @type {() => void} */
    let observeAdapterEntry = () => {};
    /** @type {Promise<void>} */
    const adapterEntered = new Promise((resolve) => {
      observeAdapterEntry = () => resolve();
    });
    const gatedCatalog = {
      ...harness.catalog,
      /** @param {Record<string, any>} frame */
      resolve(frame) {
        const adapter = harness.catalog.resolve(frame);
        return Object.freeze({
          ...adapter,
          async execute(/** @type {Record<string, any>} */ input) {
            adapterCalls += 1;
            observeAdapterEntry();
            await adapterReleased;
            return await adapter.execute(input);
          },
        });
      },
    };

    const executions = [
      executeManagedEffectSuccessorRun({
        ledger: racingLedger,
        authorization: handoff.authorization,
        request: handoff.request,
        catalog: gatedCatalog,
        actor: ACTOR,
        createFencingToken: () => 'concurrent-runtime-fence-a',
      }),
      executeManagedEffectSuccessorRun({
        ledger: racingLedger,
        authorization: handoff.authorization,
        request: handoff.request,
        catalog: gatedCatalog,
        actor: ACTOR,
        createFencingToken: () => 'concurrent-runtime-fence-b',
      }),
    ];
    await adapterEntered;
    expect(adapterCalls).toBe(1);
    releaseAdapter();

    const results = await Promise.all(executions);
    expect(
      results.filter((result) => result.outcome.reused === false),
    ).toHaveLength(1);
    expect(
      results.filter((result) => result.outcome.reused === true),
    ).toHaveLength(1);
    expect(adapterCalls).toBe(1);
    const target = await harness.ledger.rebuildRun(
      handoff.authorization.target.runId,
    );
    if (!target) throw new Error('Concurrent successor target disappeared.');
    expect(target).toMatchObject({
      run: { status: 'COMPLETED' },
      invocations: [expect.objectContaining({ status: 'COMPLETED' })],
      attempts: [expect.objectContaining({ status: 'COMPLETED' })],
      effects: [expect.objectContaining({ status: 'COMPLETED' })],
    });
    expect(
      target.events.map(
        (/** @type {Record<string, any>} */ event) => event.type,
      ),
    ).toEqual([
      'effect-successor-run-created',
      'effect-successor-started',
      'effect-successor-terminal',
    ]);
  });

  test('retains a fresh already-present receipt as a completed successor outcome', async () => {
    const harness = await createHarness('already-present');
    const priorRequest = effectRequest(
      'already-present-prior-attempt',
      'already-present-prior-effect',
    );
    const priorAdapter = harness.catalog.resolve(priorRequest);
    const priorIdentity = {
      runId: 'already-present-prior-run',
      invocationId: 'already-present-prior-invocation',
      attemptId: 'already-present-prior-attempt',
      effectId: 'already-present-prior-effect',
    };
    const priorOutcome = await priorAdapter.execute({
      destinationEffectId: createManagedEffectDestinationId({
        appId: APP_ID,
        runId: priorIdentity.runId,
        invocationId: priorIdentity.invocationId,
        effectId: priorIdentity.effectId,
      }),
      destination: priorAdapter.destination,
      identity: priorIdentity,
      request: priorRequest,
    });
    expect(priorOutcome).toMatchObject({ result: { inserted: true } });

    const source = await seedNotAppliedSource(harness, 'already-present');
    const sourceBefore = await harness.ledger.rebuildRun(source.runId);
    if (!sourceBefore) throw new Error('Already-present source disappeared.');
    const handoff = await authorizeSuccessor(
      harness,
      source.runId,
      SOURCE_EFFECT_ID,
      'already-present-successor',
    );
    const executed = await executeManagedEffectSuccessorRun({
      ledger: harness.ledger,
      authorization: handoff.authorization,
      request: handoff.request,
      catalog: harness.catalog,
      actor: ACTOR,
      createFencingToken: () => 'already-present-successor-fence',
    });
    expect(executed.outcome).toMatchObject({
      disposition: 'completed',
      reused: false,
      effect: { status: 'COMPLETED' },
    });
    const delivery = await harness.ledger.readManagedEffectDelivery(
      handoff.authorization.target.runId,
      handoff.authorization.target.invocationId,
      handoff.authorization.target.effectId,
    );
    expect(delivery).toMatchObject({
      outcome: { ok: true, result: { inserted: false } },
      resultFrame: { type: 'effect-result', result: { inserted: false } },
    });
    await expect(
      harness.catalog.readReceipt(
        handoff.authorization.target.destinationEffectId,
      ),
    ).resolves.toMatchObject({ inserted: false });

    const sourceAfter = await harness.ledger.rebuildRun(source.runId);
    if (!sourceAfter) throw new Error('Already-present source disappeared.');
    expect(sourceAfter.attempts).toEqual(sourceBefore.attempts);
    expect(sourceAfter.effects).toEqual(sourceBefore.effects);
    expect(sourceAfter.events).toHaveLength(sourceBefore.events.length + 1);
    expect(sourceAfter.events.at(-1)).toMatchObject({
      type: 'effect-successor-authorized',
    });
  });

  test('turns an adapter failure after atomic start into one reconciled uncertain successor without redispatch', async () => {
    const harness = await createHarness('adapter-failure');
    const source = await seedNotAppliedSource(harness, 'adapter-failure');
    const handoff = await authorizeSuccessor(
      harness,
      source.runId,
      SOURCE_EFFECT_ID,
      'adapter-failure-successor',
    );
    let adapterCalls = 0;
    const failingCatalog = {
      ...harness.catalog,
      /** @param {Record<string, any>} frame */
      resolve(frame) {
        const adapter = harness.catalog.resolve(frame);
        return Object.freeze({
          ...adapter,
          async execute() {
            adapterCalls += 1;
            throw new Error('simulated successor adapter failure');
          },
        });
      },
    };

    const first = await executeManagedEffectSuccessorRun({
      ledger: harness.ledger,
      authorization: handoff.authorization,
      request: handoff.request,
      catalog: failingCatalog,
      actor: ACTOR,
      createFencingToken: () => 'adapter-failure-successor-fence',
    });
    expect(first.outcome).toMatchObject({
      disposition: 'blocked',
      reused: false,
    });
    expect(adapterCalls).toBe(1);

    const blocked = await harness.ledger.rebuildRun(
      handoff.authorization.target.runId,
    );
    if (!blocked) throw new Error('Blocked successor target disappeared.');
    expect(blocked).toMatchObject({
      run: { status: 'BLOCKED' },
      invocations: [expect.objectContaining({ status: 'UNCERTAIN' })],
      attempts: [expect.objectContaining({ status: 'ABANDONED' })],
      effects: [expect.objectContaining({ status: 'UNCERTAIN' })],
    });
    expect(
      blocked.events.map(
        (/** @type {Record<string, any>} */ event) => event.type,
      ),
    ).toEqual([
      'effect-successor-run-created',
      'effect-successor-started',
      'effect-successor-interrupted',
    ]);

    const replay = await executeManagedEffectSuccessorRun({
      ledger: harness.ledger,
      authorization: handoff.authorization,
      request: handoff.request,
      actor: ACTOR,
    });
    expect(replay.outcome).toMatchObject({
      disposition: 'blocked',
      reused: true,
    });
    expect(adapterCalls).toBe(1);
    expect(
      await harness.ledger.rebuildRun(handoff.authorization.target.runId),
    ).toEqual(blocked);

    const attempt = blocked.attempts[0];
    const effect = blocked.effects[0];
    const destination = await harness.reconciliationCatalog.reconcileEffect({
      destinationEffectId: effect.destinationEffectId,
      destination: effect.destination,
      identity: {
        runId: blocked.run.runId,
        invocationId: effect.invocationId,
        effectId: effect.effectId,
      },
      request: effectRequest(attempt.attemptId, effect.effectId),
    });
    expect(destination.kind).toBe('not-applied');
    if (destination.kind !== 'not-applied') {
      throw new Error(
        'Expected a permanent not-applied successor disposition.',
      );
    }
    const reconciled = await harness.ledger.reconcileManagedEffectSuccessor({
      runId: blocked.run.runId,
      fencingToken: attempt.fencingToken,
      generation: attempt.generation,
      coordinatorEpoch: attempt.coordinatorEpoch,
      expectedVersion: blocked.run.version,
      expectedEffectVersion: effect.version,
      uncertaintyEventId: blocked.events.at(-1).event_id,
      uncertaintySequence: blocked.events.at(-1).sequence,
      transitionId: 'adapter-failure-successor-reconciled',
      reconciliationId: 'adapter-failure-successor-not-applied',
      reason: reason('adapter-failure-successor-not-applied'),
      resolution: {
        kind: 'not-applied',
        verifier: APPLICATION_STATE_RECONCILIATION_VERIFIER_DESCRIPTOR,
        evidence: destination.evidence,
      },
      actor: ACTOR,
    });
    expect(reconciled).toMatchObject({
      run: { status: 'FAILED' },
      invocation: { status: 'FAILED' },
      attempt: { status: 'ABANDONED' },
      effect: { status: 'NOT_APPLIED' },
    });
    expect(adapterCalls).toBe(1);
  });
});

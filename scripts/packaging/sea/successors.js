import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  attachSeaInspector,
  spawnInspectorPausedProcess,
} from '../../sea-inspector.js';
import {
  SEA_ACTIVITY_DISPATCH_BREAKPOINT,
  SEA_APP_CLI_DISPATCH_BREAKPOINT,
  SEA_CRASH_ADAPTER_BREAKPOINT,
  SEA_CRASH_DESTINATION_TRANSACTION_BREAKPOINT,
  SEA_SUCCESSOR_CRASH_CASES,
} from './breakpoints.js';
import {
  CRASH_RECOVERY_TIMEOUT_MS,
  seaCoordinatorHandoff,
  signalResidentService,
  stopResidentServiceForCleanup,
} from './children.js';
import {
  SEA_STOPPED_ATTEMPT_DIAGNOSTIC,
  assertManagedEffectBatchRecoveryView,
} from './effect-evidence.js';
import {
  createVerifierPackagedStorageLayout,
  createInstalledLedgerLifecycleObserver,
} from './installed-store.js';
import { createInstalledExecutionLedgerFixture } from './installed-ledger.js';
import {
  assertUncertainManagedEffectReconciliationRun,
  assertManagedEffectReconciliationView,
  assertManagedEffectReconciliationPayload,
} from './reconciliation-evidence.js';
import {
  readPayloadStorageSnapshotForRuns,
  readSeaPhysicalPayload,
} from './payloads.js';
import {
  bindInstalledBreakpointSource,
  resumeToSeaSuccessorCrashBoundary,
  runInspectorGuardedSeaJson,
  assertCompletedCases,
} from './inspector.js';

const SEA_SUCCESSOR_SOURCE_EFFECT_ID = 'successor-source-effect';

/**
 * Reproduce the stable schema-v8 projection used by the packaged operator so
 * successor responses can be compared as complete JSON values, not partial
 * shapes.
 * @param {Record<string, any>} raw - Verified rebuilt ledger run.
 * @param {string} [kind] - Public response kind.
 * @returns {Record<string, any>} - Exact redacted operator run view.
 */
function createExpectedSeaOperatorRunView(
  raw,
  kind = 'wharfie.execution-ledger.run',
) {
  return {
    schemaVersion: 8,
    kind,
    integrity: { verified: true },
    run: {
      runId: raw.run.runId,
      appId: raw.run.appId,
      revisionId: raw.run.revisionId,
      trigger:
        raw.run.trigger.kind === 'workflow'
          ? {
              kind: raw.run.trigger.kind,
              workflowId: raw.run.trigger.workflowId,
              planId: raw.run.trigger.planId,
            }
          : { kind: raw.run.trigger.kind },
      status: raw.run.status,
      version: raw.run.version,
      lastSequence: raw.run.lastSequence,
      createdAt: raw.run.createdAt,
      updatedAt: raw.run.updatedAt,
      ...(raw.run.cancellationRequest
        ? {
            cancellationRequest: {
              requestId: raw.run.cancellationRequest.requestId,
              requestedAt: raw.run.cancellationRequest.requestedAt,
            },
          }
        : {}),
    },
    invocations: raw.invocations.map((invocation) => ({
      invocationId: invocation.invocationId,
      activityId: invocation.activityId,
      status: invocation.status,
      generation: invocation.generation,
      version: invocation.version,
      lastSequence: invocation.lastSequence,
      createdAt: invocation.createdAt,
      updatedAt: invocation.updatedAt,
      ...(invocation.workflow
        ? {
            workflow: {
              workflowId: invocation.workflow.workflowId,
              planId: invocation.workflow.planId,
              continuationId: invocation.workflow.continuationId,
              stepId: invocation.workflow.stepId,
              stepIndex: invocation.workflow.stepIndex,
            },
          }
        : {}),
    })),
    attempts: raw.attempts.map((attempt) => ({
      invocationId: attempt.invocationId,
      attemptId: attempt.attemptId,
      status: attempt.status,
      generation: attempt.generation,
      version: attempt.version,
      claimedAt: attempt.claimedAt,
      ...(attempt.startedAt === undefined
        ? {}
        : { startedAt: attempt.startedAt }),
      updatedAt: attempt.updatedAt,
      lastSequence: attempt.lastSequence,
      ...(attempt.abandonment?.kind === 'operator-recovery-after-start'
        ? { diagnostic: SEA_STOPPED_ATTEMPT_DIAGNOSTIC }
        : {}),
    })),
    effects: raw.effects.map((effect) => ({
      invocationId: effect.invocationId,
      effectId: effect.effectId,
      status: effect.status,
      adapter: {
        id: effect.adapter.id,
        version: effect.adapter.version,
      },
      version: effect.version,
      lastSequence: effect.lastSequence,
      createdAt: effect.createdAt,
      updatedAt: effect.updatedAt,
    })),
    timers: (raw.timers || []).map((timer) => ({
      timerId: timer.timerId,
      workflowId: timer.workflowId,
      planId: timer.planId,
      continuationId: timer.continuationId,
      stepId: timer.stepId,
      stepIndex: timer.stepIndex,
      status: timer.status,
      scheduledAt: timer.scheduledAt,
      dueAt: timer.dueAt,
      ...(timer.firedAt === undefined ? {} : { firedAt: timer.firedAt }),
      version: timer.version,
      lastSequence: timer.lastSequence,
      createdAt: timer.createdAt,
      updatedAt: timer.updatedAt,
      ...(timer.cancellationRequest
        ? {
            cancellationRequest: {
              requestId: timer.cancellationRequest.requestId,
              requestedAt: timer.cancellationRequest.requestedAt,
            },
          }
        : {}),
    })),
    signalWaits: (raw.signalWaits || []).map((wait) => ({
      signalWaitId: wait.signalWaitId,
      workflowId: wait.workflowId,
      planId: wait.planId,
      continuationId: wait.continuationId,
      stepId: wait.stepId,
      stepIndex: wait.stepIndex,
      signalId: wait.signalId,
      status: wait.status,
      ...(wait.deliveryId === undefined ? {} : { deliveryId: wait.deliveryId }),
      ...(wait.acceptedAt === undefined ? {} : { acceptedAt: wait.acceptedAt }),
      version: wait.version,
      lastSequence: wait.lastSequence,
      createdAt: wait.createdAt,
      updatedAt: wait.updatedAt,
      ...(wait.cancellationRequest
        ? {
            cancellationRequest: {
              requestId: wait.cancellationRequest.requestId,
              requestedAt: wait.cancellationRequest.requestedAt,
            },
          }
        : {}),
    })),
    signalDeliveries: (raw.signalDeliveries || []).map((delivery) => ({
      deliveryId: delivery.deliveryId,
      signalId: delivery.signalId,
      status: delivery.status,
      ...(delivery.rejectionReason === undefined
        ? {}
        : { rejectionReason: delivery.rejectionReason }),
      ...(delivery.signalWaitId === undefined
        ? {}
        : { signalWaitId: delivery.signalWaitId }),
      version: delivery.version,
      lastSequence: delivery.lastSequence,
      observedAt: delivery.observedAt,
    })),
    history: raw.events.map((event) => ({
      sequence: event.sequence,
      type: event.type,
      observedAt: event.observed_at,
      actor: event.actor,
    })),
    ...(raw.workflowCursor
      ? {
          workflowCursor: {
            runId: raw.workflowCursor.runId,
            appId: raw.workflowCursor.appId,
            revisionId: raw.workflowCursor.revisionId,
            workflowId: raw.workflowCursor.workflowId,
            planId: raw.workflowCursor.planId,
            stepId: raw.workflowCursor.stepId,
            stepIndex: raw.workflowCursor.stepIndex,
            continuationId: raw.workflowCursor.continuationId,
            ...(Object.prototype.hasOwnProperty.call(
              raw.workflowCursor,
              'invocationId',
            )
              ? { invocationId: raw.workflowCursor.invocationId }
              : Object.prototype.hasOwnProperty.call(
                    raw.workflowCursor,
                    'timerId',
                  )
                ? { timerId: raw.workflowCursor.timerId }
                : { signalWaitId: raw.workflowCursor.signalWaitId }),
            disposition: raw.workflowCursor.disposition,
            outputs: raw.workflowCursor.outputs.map((output) => ({
              stepId: output.stepId,
              stepIndex: output.stepIndex,
            })),
            version: raw.workflowCursor.version,
            lastSequence: raw.workflowCursor.lastSequence,
            createdAt: raw.workflowCursor.createdAt,
            updatedAt: raw.workflowCursor.updatedAt,
          },
        }
      : {}),
  };
}

/**
 * Assert a complete causal retry response and both independently redacted run
 * projections.
 * @param {string} serialized - Exact one-line SEA JSON response.
 * @param {Record<string, any>} source - Verified source aggregate.
 * @param {Record<string, any>} target - Verified target aggregate.
 * @param {{successorId: string, sourceEffectId: string, targetEffectId: string, authorizationApplied: boolean, disposition: string, secrets: string[], label: string}} expected - Safe response truth and private values.
 * @returns {Record<string, any>} - Parsed response.
 */
function assertSeaSuccessorOperatorView(serialized, source, target, expected) {
  const value = JSON.parse(serialized);
  assert.deepEqual(value, {
    schemaVersion: 8,
    kind: 'wharfie.execution-ledger.effect-successor',
    integrity: { verified: true },
    effectSuccessor: {
      successorId: expected.successorId,
      intent: 'retry',
      authorizationApplied: expected.authorizationApplied,
      source: {
        runId: source.run.runId,
        effectId: expected.sourceEffectId,
        status: source.run.status,
      },
      target: {
        runId: target.run.runId,
        effectId: expected.targetEffectId,
        status: target.run.status,
        disposition: expected.disposition,
      },
    },
    source: createExpectedSeaOperatorRunView(source),
    target: createExpectedSeaOperatorRunView(target),
  });
  for (const secret of [
    ...expected.secrets,
    'destinationEffectId',
    'requestDigest',
    'fencingToken',
    'coordinatorEpoch',
    'outcomeRef',
    'evidenceRef',
    'businessObservation',
    'contractDigest',
    'receiptDigest',
    '"planRef"',
    '"requestRef"',
    '"startRef"',
    '"payload"',
  ]) {
    assert.equal(
      serialized.includes(secret),
      false,
      `${expected.label} successor response disclosed ${secret}`,
    );
  }
  return value;
}

/**
 * Find one exact source-side successor authorization.
 * @param {Record<string, any>} source - Verified source aggregate.
 * @param {string} successorId - Stable public identity.
 * @param {number} expectedCount - Required matching event count.
 * @returns {Record<string, any> | null} - Retained authorization.
 */
function findSeaSuccessorAuthorization(source, successorId, expectedCount) {
  const events = source.events.filter(
    (event) =>
      event.type === 'effect-successor-authorized' &&
      event.payload?.authorization?.successorId === successorId,
  );
  assert.equal(events.length, expectedCount);
  return events[0]?.payload?.authorization || null;
}

/**
 * Derive the only target identity and authorization an exact retained source
 * can publish. This deliberately uses the installed package's derivation so a
 * crash before the cross-run transaction can prove every target-side record is
 * absent rather than merely waiting for a source event to reveal its ID.
 * @param {{createManagedEffectSuccessorAuthorization: (options: Record<string, any>) => Record<string, any>}} fixture - Installed successor-contract helper.
 * @param {Record<string, any>} source - Verified source aggregate after reconciliation.
 * @param {Record<string, any>} sourceRequest - Exact logical source request.
 * @param {{successorId: string, reason: string}} expected - Operator retry input.
 * @returns {Record<string, any>} - Deterministically derived authorization.
 */
function createExpectedSeaSuccessorAuthorization(
  fixture,
  source,
  sourceRequest,
  expected,
) {
  const sourceEffect = source.effects.find(
    (effect) => effect.effectId === SEA_SUCCESSOR_SOURCE_EFFECT_ID,
  );
  assert.ok(sourceEffect?.reconciliation);
  const sourceAttempt = source.attempts.find(
    (attempt) => attempt.attemptId === sourceEffect.requestedBy.attemptId,
  );
  assert.ok(sourceAttempt);
  const reconciliationEvents = source.events.filter(
    (event) =>
      event.type === 'uncertain-effect-reconciled' &&
      event.payload?.effect?.effectId === sourceEffect.effectId &&
      event.payload?.reconciliation?.reconciliationId ===
        sourceEffect.reconciliation.reconciliationId,
  );
  assert.equal(reconciliationEvents.length, 1);
  const reconciliationEvent = reconciliationEvents[0];
  return fixture.createManagedEffectSuccessorAuthorization({
    appId: source.run.appId,
    revisionId: source.run.revisionId,
    successorId: expected.successorId,
    reason: {
      kind: 'operator-managed-effect-successor-retry',
      successorId: expected.successorId,
      message: expected.reason,
    },
    source: {
      runId: source.run.runId,
      invocationId: sourceEffect.invocationId,
      attemptId: sourceAttempt.attemptId,
      effectId: sourceEffect.effectId,
      uncertaintyEventId: sourceEffect.reconciliation.uncertaintyEventId,
      uncertaintySequence: sourceEffect.reconciliation.uncertaintySequence,
      reconciliationEventId: reconciliationEvent.event_id,
      reconciliationSequence: reconciliationEvent.sequence,
      reconciliationId: sourceEffect.reconciliation.reconciliationId,
      disposition: 'NOT_APPLIED',
    },
    contract: {
      adapter: sourceEffect.adapter,
      destination: sourceEffect.destination,
      verifier: sourceEffect.verifier,
      substantiatedReplayProperties: sourceEffect.substantiatedReplayProperties,
    },
    request: sourceRequest,
  });
}

/**
 * Prove authorization advances only the source aggregate envelope while its
 * abandoned attempt and permanently decided effect remain byte-identical.
 * @param {Record<string, any>} before - Source before authorization.
 * @param {Record<string, any>} after - Source after authorization.
 * @param {{successorId: string, sourceEffectId: string, actor: Record<string, any>, coordinatorAuthority: Record<string, any>, reason: string, revisionId: string}} expected - Exact causal authority.
 * @returns {Record<string, any>} - Verified immutable authorization.
 */
function assertSeaSuccessorSourceAuthorization(before, after, expected) {
  assert.deepEqual(Object.keys(after).sort(), Object.keys(before).sort());
  assert.equal(before.run.status, 'BLOCKED');
  assert.equal(after.run.status, 'BLOCKED');
  assert.equal(before.invocations[0].status, 'UNCERTAIN');
  assert.equal(after.invocations[0].status, 'UNCERTAIN');
  assert.deepEqual(after.attempts, before.attempts);
  assert.deepEqual(after.effects, before.effects);
  assert.deepEqual(after.events.slice(0, before.events.length), before.events);
  assert.equal(after.events.length, before.events.length + 1);
  const event = after.events.at(-1);
  assert.equal(event.type, 'effect-successor-authorized');
  assert.deepEqual(event.actor, expected.actor);
  assert.equal(event.sequence, before.head.sequence + 1);
  assert.deepEqual(after.head, {
    ...before.head,
    version: before.head.version + 1,
    sequence: event.sequence,
  });
  assert.deepEqual(after.run, {
    ...before.run,
    version: before.run.version + 1,
    lastSequence: event.sequence,
    updatedAt: event.observed_at,
  });
  assert.deepEqual(after.invocations[0], {
    ...before.invocations[0],
    version: before.invocations[0].version + 1,
    lastSequence: event.sequence,
    updatedAt: event.observed_at,
  });
  const authorization = event.payload.authorization;
  assert.deepEqual(Object.keys(authorization).sort(), [
    'contract',
    'intent',
    'kind',
    'policy',
    'reason',
    'slotId',
    'source',
    'successorId',
    'target',
  ]);
  assert.equal(authorization.kind, 'effect-successor');
  assert.equal(authorization.intent, 'retry');
  assert.equal(authorization.successorId, expected.successorId);
  assert.deepEqual(authorization.policy, {
    kind: 'application-state-put-if-absent-not-applied-retry',
    version: 1,
  });
  assert.deepEqual(authorization.reason, {
    kind: 'operator-managed-effect-successor-retry',
    successorId: expected.successorId,
    message: expected.reason,
  });
  const sourceEffect = before.effects.find(
    (effect) => effect.effectId === expected.sourceEffectId,
  );
  assert.ok(sourceEffect?.reconciliation);
  assert.deepEqual(authorization.source, {
    runId: before.run.runId,
    invocationId: sourceEffect.invocationId,
    attemptId: before.attempts[0].attemptId,
    effectId: sourceEffect.effectId,
    uncertaintyEventId: sourceEffect.reconciliation.uncertaintyEventId,
    uncertaintySequence: sourceEffect.reconciliation.uncertaintySequence,
    reconciliationEventId: before.events.at(-1).event_id,
    reconciliationSequence: before.events.at(-1).sequence,
    reconciliationId: sourceEffect.reconciliation.reconciliationId,
    disposition: 'NOT_APPLIED',
  });
  assert.deepEqual(authorization.contract, {
    adapter: sourceEffect.adapter,
    destination: sourceEffect.destination,
    verifier: sourceEffect.verifier,
    substantiatedReplayProperties: sourceEffect.substantiatedReplayProperties,
  });
  assert.equal(authorization.target.revisionId, expected.revisionId);
  assert.notEqual(authorization.target.runId, before.run.runId);
  assert.notEqual(authorization.target.invocationId, sourceEffect.invocationId);
  assert.notEqual(authorization.target.effectId, sourceEffect.effectId);
  assert.notEqual(
    authorization.target.destinationEffectId,
    sourceEffect.destinationEffectId,
  );
  const coordinatorAuthority = {
    schemaVersion: expected.coordinatorAuthority.schemaVersion,
    appId: expected.coordinatorAuthority.appId,
    coordinatorId: expected.coordinatorAuthority.coordinatorId,
    authorityId: expected.coordinatorAuthority.authorityId,
    epoch: expected.coordinatorAuthority.epoch,
  };
  assert.deepEqual(event.payload.coordinatorAuthority, coordinatorAuthority);
  assert.deepEqual(event.payload, {
    run: after.run,
    invocation: after.invocations[0],
    authorization,
    coordinatorAuthority,
  });
  return authorization;
}

/**
 * Assert the exact finite target state retained at one successor boundary.
 * @param {Record<string, any>} target - Verified target aggregate.
 * @param {Record<string, any>} authorization - Immutable target trigger.
 * @param {{run: string, invocation: string, attempt: string | null, effect: string | null, events: string[]}} expected - Required lifecycle state.
 * @param {Record<string, any>} actor - Packaged operator authority.
 * @param {string} label - Assertion context.
 * @returns {void}
 */
function assertSeaSuccessorTargetState(
  target,
  authorization,
  expected,
  actor,
  label,
) {
  assert.equal(target.run.runId, authorization.target.runId);
  assert.deepEqual(target.run.trigger, authorization);
  assert.equal(target.run.status, expected.run);
  assert.equal(target.invocations.length, 1);
  assert.equal(
    target.invocations[0].invocationId,
    authorization.target.invocationId,
  );
  assert.equal(target.invocations[0].activityId, 'wharfie-effect-successor');
  assert.equal(target.invocations[0].status, expected.invocation);
  assert.equal(target.attempts.length, expected.attempt === null ? 0 : 1);
  assert.equal(target.attempts[0]?.status || null, expected.attempt);
  assert.equal(target.effects.length, expected.effect === null ? 0 : 1);
  assert.equal(target.effects[0]?.status || null, expected.effect);
  if (target.effects[0]) {
    assert.equal(target.effects[0].effectId, authorization.target.effectId);
    assert.equal(
      target.effects[0].destinationEffectId,
      authorization.target.destinationEffectId,
    );
  }
  assert.deepEqual(
    target.events.map((event) => event.type),
    expected.events,
    `${label} retained the wrong successor event vocabulary`,
  );
  assert.deepEqual(
    target.events.map((event) => event.actor),
    Array.from({ length: expected.events.length }, () => actor),
  );
}

/**
 * Assert that a target copies only the verified logical request into fresh,
 * target-owned durable authority. The source's old physical attempt must never
 * become the new run's fence, request envelope, or effect identity.
 * @param {{readExecutionPayload: (reference: Record<string, any>) => Promise<any>}} fixture - Installed payload reader.
 * @param {Record<string, any>} source - Verified source aggregate.
 * @param {Record<string, any>} target - Verified successor target aggregate.
 * @param {Record<string, any>} authorization - Immutable target trigger.
 * @param {Record<string, any>} sourceRequest - Exact logical source request.
 * @param {number} coordinatorEpoch - Exact coordinator epoch that started the target.
 * @param {string} label - Assertion context.
 * @returns {Promise<void>} - Resolves after every retained authority verifies.
 */
async function assertSeaSuccessorTargetAuthority(
  fixture,
  source,
  target,
  authorization,
  sourceRequest,
  coordinatorEpoch,
  label,
) {
  const [invocation] = target.invocations;
  assert.ok(invocation, `${label} has no successor invocation`);
  assert.deepEqual(target.run.requestRef, invocation.requestRef);
  assert.deepEqual(
    JSON.parse(
      JSON.stringify(await fixture.readExecutionPayload(target.run.requestRef)),
    ),
    JSON.parse(
      JSON.stringify({
        input: {
          effectRequest: {
            effectId: authorization.target.effectId,
            ...sourceRequest,
          },
        },
        callerMetadata: {},
      }),
    ),
  );
  const [effect] = target.effects;
  if (!effect) return;
  const attempt = target.attempts.find(
    (candidate) => candidate.attemptId === effect.requestedBy.attemptId,
  );
  assert.ok(attempt, `${label} effect has no matching target attempt`);
  const sourceAttempt = source.attempts.find(
    (candidate) => candidate.attemptId === authorization.source.attemptId,
  );
  assert.ok(sourceAttempt, `${label} source attempt disappeared`);
  assert.deepEqual(effect.adapter, authorization.contract.adapter);
  assert.deepEqual(effect.destination, authorization.contract.destination);
  assert.deepEqual(effect.verifier, authorization.contract.verifier);
  assert.deepEqual(
    effect.requestedReplayProperties,
    sourceRequest.requestedReplayProperties,
  );
  assert.deepEqual(
    effect.substantiatedReplayProperties,
    authorization.contract.substantiatedReplayProperties,
  );
  assert.deepEqual(
    await fixture.readExecutionPayload(effect.requestRef),
    sourceRequest,
  );
  assert.notEqual(attempt.attemptId, sourceAttempt.attemptId);
  assert.equal(attempt.generation, 1);
  assert.equal(invocation.generation, 1);
  assert.ok(Number.isSafeInteger(coordinatorEpoch) && coordinatorEpoch > 0);
  assert.equal(attempt.coordinatorEpoch, coordinatorEpoch);
  assert.notEqual(attempt.fencingToken, sourceAttempt.fencingToken);
  assert.deepEqual(effect.requestedBy, {
    attemptId: attempt.attemptId,
    generation: attempt.generation,
    coordinatorEpoch: attempt.coordinatorEpoch,
    fencingToken: attempt.fencingToken,
    protocolSequence: 1,
  });
  assert.deepEqual(effect.startedBy, {
    attemptId: attempt.attemptId,
    generation: attempt.generation,
    coordinatorEpoch: attempt.coordinatorEpoch,
    fencingToken: attempt.fencingToken,
  });
}

/**
 * Bind the direct terminal outcome and complete target-owned transcript to
 * the actual destination receipt. Reconciled terminal outcomes intentionally
 * use their separate reconciliation-evidence assertion instead.
 * @param {{payloadStoreId: string, readExecutionPayload: (reference: Record<string, any>) => Promise<any>}} fixture - Installed payload reader.
 * @param {Record<string, any>} target - Verified terminal successor target.
 * @param {Record<string, any>} authorization - Immutable target trigger.
 * @param {Record<string, any>} sourceRequest - Exact logical source request.
 * @param {{receipt: Record<string, any> | null}} destination - Physical destination truth.
 * @param {{files: {key: string, size: number, sha256: string}[]}} payloadStorage - Physical payload snapshot.
 * @param {string} label - Assertion context.
 * @returns {Promise<void>} - Resolves after terminal evidence verifies.
 */
async function assertSeaSuccessorTerminalOutcomeEvidence(
  fixture,
  target,
  authorization,
  sourceRequest,
  destination,
  payloadStorage,
  label,
) {
  if (
    !target.events.some((event) => event.type === 'effect-successor-terminal')
  ) {
    return;
  }
  assert.ok(destination.receipt, `${label} direct terminal has no receipt`);
  const [invocation] = target.invocations;
  const [attempt] = target.attempts;
  const [effect] = target.effects;
  assert.ok(invocation);
  assert.ok(attempt);
  assert.ok(effect);
  assert.equal(invocation.status, 'COMPLETED');
  assert.equal(attempt.status, 'COMPLETED');
  assert.equal(effect.status, 'COMPLETED');
  assert.ok(effect.outcomeRef, `${label} terminal has no outcome reference`);
  assert.ok(attempt.evidenceRef, `${label} terminal has no evidence reference`);
  const normalizedSourceRequest = JSON.parse(JSON.stringify(sourceRequest));
  const expectedOutcome = JSON.parse(
    JSON.stringify({
      destinationEffectId: authorization.target.destinationEffectId,
      adapter: authorization.contract.adapter,
      destination: authorization.contract.destination,
      verifier: authorization.contract.verifier,
      ok: true,
      result: { inserted: destination.receipt.inserted },
      substantiatedReplayProperties:
        authorization.contract.substantiatedReplayProperties,
      evidence: {
        kind: 'application-state-put-if-absent-receipt',
        version: 2,
        destinationEffectId: destination.receipt.destination_effect_id,
        contractDigest: destination.receipt.contract_digest,
        receiptDigest: destination.receipt.receipt_digest,
        businessRecordDigest: destination.receipt.business_record_digest,
        disposition: destination.receipt.outcome_code,
      },
    }),
  );
  const outcome = await readSeaPhysicalPayload(
    fixture,
    effect.outcomeRef,
    payloadStorage,
    'wharfie.execution.managed-effect-outcome.v2',
    `${label} outcome`,
  );
  assert.deepEqual(outcome, expectedOutcome);
  const evidence = await readSeaPhysicalPayload(
    fixture,
    attempt.evidenceRef,
    payloadStorage,
    'wharfie.execution.activity-evidence.v1',
    `${label} evidence`,
  );
  const expectedStart = {
    protocol: 'wharfie.activity',
    protocolVersion: 1,
    type: 'start',
    revisionId: authorization.target.revisionId,
    activityId: 'wharfie-effect-successor',
    runId: authorization.target.runId,
    invocationId: authorization.target.invocationId,
    attemptId: attempt.attemptId,
    fencingToken: attempt.fencingToken,
    input: {
      effectRequest: {
        effectId: authorization.target.effectId,
        ...normalizedSourceRequest,
      },
    },
    caller: { metadata: {} },
  };
  const expectedRequestFrame = {
    protocol: 'wharfie.activity',
    protocolVersion: 1,
    type: 'effect-request',
    attemptId: attempt.attemptId,
    sequence: 1,
    effectId: authorization.target.effectId,
    ...normalizedSourceRequest,
  };
  const expectedResultFrame = {
    protocol: 'wharfie.activity',
    protocolVersion: 1,
    type: 'effect-result',
    attemptId: attempt.attemptId,
    effectId: authorization.target.effectId,
    ok: true,
    result: expectedOutcome.result,
    substantiatedReplayProperties:
      authorization.contract.substantiatedReplayProperties,
    evidence: expectedOutcome.evidence,
  };
  const expectedTerminal = {
    protocol: 'wharfie.activity',
    protocolVersion: 1,
    type: 'completed',
    attemptId: attempt.attemptId,
    sequence: 2,
    result: expectedOutcome.result,
  };
  assert.equal(evidence.status, 'completed');
  assert.deepEqual(evidence.start, expectedStart);
  assert.deepEqual(evidence.frames, [
    expectedStart,
    expectedRequestFrame,
    expectedResultFrame,
    expectedTerminal,
  ]);
  assert.deepEqual(evidence.terminal, expectedTerminal);
  assert.deepEqual(invocation.terminal, {
    type: 'completed',
    attemptId: attempt.attemptId,
  });
}

/**
 * Assert destination truth for the successor's fresh physical identity.
 * @param {{receipt: Record<string, any> | null, resolution: Record<string, any> | null, business: Record<string, any> | null}} destination - Physical application-state truth.
 * @param {Record<string, any>} authorization - Immutable target identity.
 * @param {Record<string, any>} sourceRequest - Exact logical source request.
 * @param {string} appId - Application namespace.
 * @param {true | false | 'not-applied'} expectedOutcome - Expected destination state.
 * @param {{destinationEffectId: string, value: Record<string, any>} | null} [preexistingBusiness] - Independent writer that owns an already-present value.
 * @returns {void}
 */
function assertSeaSuccessorDestination(
  destination,
  authorization,
  sourceRequest,
  appId,
  expectedOutcome,
  preexistingBusiness = null,
) {
  if (expectedOutcome === false) {
    assert.deepEqual(destination, {
      receipt: null,
      resolution: null,
      business: null,
    });
    return;
  }
  if (expectedOutcome === 'not-applied') {
    assert.equal(destination.receipt, null);
    assert.equal(destination.business, null);
    assert.ok(destination.resolution);
    assert.equal(
      destination.resolution.destination_effect_id,
      authorization.target.destinationEffectId,
    );
    assert.equal(destination.resolution.operation, 'put-if-absent');
    assert.equal(destination.resolution.disposition, 'not-applied');
    assert.deepEqual(destination.resolution.business_observation, {
      kind: 'absent',
    });
    return;
  }
  const inserted = preexistingBusiness === null;
  assert.ok(destination.receipt);
  assert.ok(destination.business);
  assert.equal(destination.resolution, null);
  assert.deepEqual(
    {
      destinationEffectId: destination.receipt.destination_effect_id,
      outcomeCode: destination.receipt.outcome_code,
      inserted: destination.receipt.inserted,
      namespace: destination.business.namespace,
      logicalKey: destination.business.logical_key,
      createdBy: destination.business.created_by_destination_effect_id,
    },
    {
      destinationEffectId: authorization.target.destinationEffectId,
      outcomeCode: inserted ? 'inserted' : 'already-present',
      inserted,
      namespace: appId,
      logicalKey: sourceRequest.input.key,
      createdBy: inserted
        ? authorization.target.destinationEffectId
        : preexistingBusiness.destinationEffectId,
    },
  );
  assert.deepEqual(
    destination.business.value,
    inserted
      ? JSON.parse(JSON.stringify(sourceRequest.input.value))
      : preexistingBusiness.value,
  );
  if (inserted) {
    assert.equal(
      destination.business.contract_digest,
      destination.receipt.contract_digest,
    );
  } else {
    assert.notEqual(
      destination.business.contract_digest,
      destination.receipt.contract_digest,
    );
  }
  assert.equal(
    destination.business.record_digest,
    destination.receipt.business_record_digest,
  );
}

/**
 * Prove the public packaged successor command preserves its dedicated
 * lifecycle across every durable publication and transaction boundary. Every
 * execution is the relocated SEA with Node absent from PATH; host-side imports
 * only seed and independently read durable truth.
 * @param {{artifactPath: string, appId: string, cleanEnvironment: Record<string, string>, installedPackageRoot: string, revisionId: string, root: string}} options - Matrix inputs.
 * @returns {Promise<void>} - Resolves after all six crash/recovery cases pass.
 */
export async function verifyRelocatedSeaManagedEffectSuccessorCrashMatrix(
  options,
) {
  mkdirSync(options.root, { recursive: true, mode: 0o700 });
  try {
    const completed = [];
    for (const [
      scenarioIndex,
      scenario,
    ] of SEA_SUCCESSOR_CRASH_CASES.entries()) {
      const caseId = `case-${scenarioIndex + 1}`;
      const caseRoot = path.join(options.root, scenario.boundary);
      const {
        dataRoot,
        controlPath,
        payloadPath,
        sessionPath,
        applicationStatePath,
        tableName,
      } = createVerifierPackagedStorageLayout({
        appId: options.appId,
        root: caseRoot,
      });
      const markerPath = path.join(
        caseRoot,
        'authored-activity-must-not-run.json',
      );
      const packagedActor = {
        kind: 'packaged-operator',
        id: options.revisionId,
      };
      const successorId = `sea-${caseId}`;
      const sourceReconciliationId = `source-${caseId}`;
      const targetReconciliationId = `target-${caseId}`;
      const sourceReason = `sea-private-source-${randomUUID()}`;
      const retryReason = `sea-private-successor-${randomUUID()}`;
      const targetReason = `sea-private-target-${randomUUID()}`;
      const staleEndpoints = new Set();
      mkdirSync(caseRoot, { recursive: true, mode: 0o700 });
      const environment = {
        ...options.cleanEnvironment,
        WHARFIE_DATA_ROOT: dataRoot,
      };
      const fixture = await createInstalledExecutionLedgerFixture({
        installedPackageRoot: options.installedPackageRoot,
        controlPath,
        tableName,
        payloadPath,
        applicationStatePath,
        revisionId: options.revisionId,
      });
      const lifecycle = await createInstalledLedgerLifecycleObserver({
        installedPackageRoot: options.installedPackageRoot,
        controlPath,
        applicationStatePath,
        tableName,
        appId: options.appId,
      });
      // The packaged operator is source-free, so setup, execution, recovery,
      // and reconciliation must never enter authored app CLI or activity
      // dispatch.
      const operatorForbiddenTargets = [
        {
          name: 'authored-activity-dispatch',
          target: SEA_ACTIVITY_DISPATCH_BREAKPOINT,
        },
        {
          name: 'authored-app-cli-dispatch',
          target: SEA_APP_CLI_DISPATCH_BREAKPOINT,
        },
      ];
      /** @type {ReturnType<typeof spawnInspectorPausedProcess> | undefined} */
      let service;
      /** @type {Record<string, any> | undefined} */
      let inspector;
      try {
        const unavailableNode = spawnSync('node', ['--version'], {
          encoding: 'utf8',
          env: environment,
        });
        assert.equal(
          /** @type {NodeJS.ErrnoException | undefined} */ (
            unavailableNode.error
          )?.code,
          'ENOENT',
          `${scenario.label} unexpectedly exposes Node on PATH`,
        );

        const batch = await fixture.createApplicationStateRecoveryBatchRun(
          options.appId,
          `sea-source-${caseId}`,
          [
            {
              effectId: SEA_SUCCESSOR_SOURCE_EFFECT_ID,
              state: 'STARTED_ABSENT',
            },
          ],
        );
        const sourceEffectFixture = batch.effects[0];
        const sourceRecoveryArgs = [
          'wharfie',
          'recover',
          '--run-id',
          batch.runId,
          '--confirm-runner-stopped',
          '--json',
        ];
        const sourceRecovery = await runInspectorGuardedSeaJson(
          options.artifactPath,
          sourceRecoveryArgs,
          {
            cwd: caseRoot,
            env: environment,
            installedPackageRoot: options.installedPackageRoot,
            label: `${scenario.label} source recovery setup`,
            forbiddenTargets: operatorForbiddenTargets,
          },
        );
        assertManagedEffectBatchRecoveryView(sourceRecovery.serialized, batch, {
          adapter: fixture.ApplicationStateAdapterDescriptor,
          actor: packagedActor,
        });
        const sourceReconciliationArgs = [
          'wharfie',
          'reconcile-effect',
          '--run-id',
          batch.runId,
          '--effect-id',
          SEA_SUCCESSOR_SOURCE_EFFECT_ID,
          '--reconciliation-id',
          sourceReconciliationId,
          '--confirm-runner-stopped',
          '--reason',
          sourceReason,
          '--json',
        ];
        const sourceBeforeReconciliation = await fixture.readRun(batch.runId);
        assert.ok(sourceBeforeReconciliation);
        const sourceReconciliation = await runInspectorGuardedSeaJson(
          options.artifactPath,
          sourceReconciliationArgs,
          {
            cwd: caseRoot,
            env: environment,
            installedPackageRoot: options.installedPackageRoot,
            label: `${scenario.label} source not-applied setup`,
            forbiddenTargets: operatorForbiddenTargets,
          },
        );
        const sourceBeforeRetry = await fixture.readRun(batch.runId);
        assert.ok(sourceBeforeRetry);
        const sourceAuthority = assertUncertainManagedEffectReconciliationRun(
          sourceBeforeReconciliation,
          sourceBeforeRetry,
          batch,
          {
            effectId: SEA_SUCCESSOR_SOURCE_EFFECT_ID,
            reconciliationId: sourceReconciliationId,
            status: 'NOT_APPLIED',
            actor: packagedActor,
            reason: sourceReason,
            verifier: fixture.ApplicationStateReconciliationVerifierDescriptor,
          },
        );
        assertManagedEffectReconciliationView(
          sourceReconciliation.serialized,
          batch,
          sourceBeforeRetry,
          {
            effectId: SEA_SUCCESSOR_SOURCE_EFFECT_ID,
            reconciliationId: sourceReconciliationId,
            status: 'NOT_APPLIED',
            changed: true,
            privateReason: sourceReason,
            adapter: fixture.ApplicationStateAdapterDescriptor,
            extraSecrets: [applicationStatePath, controlPath],
          },
        );
        const sourceDestination = await fixture.readApplicationStateDestination(
          options.appId,
          sourceEffectFixture.destinationEffectId,
          sourceEffectFixture.requestKey,
        );
        const sourcePayload = readPayloadStorageSnapshotForRuns(payloadPath, [
          sourceBeforeRetry,
        ]);
        assert.deepEqual(sourcePayload.orphans, []);
        await assertManagedEffectReconciliationPayload(
          fixture,
          sourceAuthority.effect,
          sourceDestination,
          sourcePayload,
        );
        const sourceEffect = sourceBeforeRetry.effects.find(
          (effect) => effect.effectId === SEA_SUCCESSOR_SOURCE_EFFECT_ID,
        );
        assert.ok(sourceEffect);
        const sourceRequest = await fixture.readExecutionPayload(
          sourceEffect.requestRef,
        );
        assert.equal(sourceRequest.input.key, sourceEffectFixture.requestKey);
        const expectedAuthorization = createExpectedSeaSuccessorAuthorization(
          fixture,
          sourceBeforeRetry,
          sourceRequest,
          { successorId, reason: retryReason },
        );
        const expectedTargetRequest = {
          input: {
            effectRequest: {
              effectId: expectedAuthorization.target.effectId,
              ...sourceRequest,
            },
          },
          callerMetadata: {},
        };
        const expectedTargetRequestRef =
          fixture.createExecutionPayloadReference({
            bytes: fixture.encodeCanonicalJsonPayload(expectedTargetRequest),
            payloadSchema: 'wharfie.execution.activity-request.v1',
            storeId: fixture.payloadStoreId,
          });
        const directoryBeforeRetry = await fixture.listRunDirectory(
          options.appId,
        );
        const preexistingBusiness = scenario.preexistingBusiness
          ? await fixture.writeApplicationStateExternalValue(
              options.appId,
              sourceEffectFixture.requestKey,
              {
                writer: 'sea-external-writer',
                credential: `sea-external-state-secret-${caseId}`,
              },
              caseId,
              batch.storeId,
            )
          : null;
        if (preexistingBusiness) {
          assert.deepEqual(preexistingBusiness.outcome.result, {
            inserted: true,
          });
        }
        assert.equal(await lifecycle.readOwnership(), null);
        assert.equal(existsSync(markerPath), false);

        const retryArgs = [
          'wharfie',
          'retry-effect',
          '--run-id',
          batch.runId,
          '--effect-id',
          SEA_SUCCESSOR_SOURCE_EFFECT_ID,
          '--successor-id',
          successorId,
          '--confirm-runner-stopped',
          '--reason',
          retryReason,
          '--json',
        ];
        service = spawnInspectorPausedProcess(options.artifactPath, retryArgs, {
          cwd: caseRoot,
          env: environment,
          timeoutMs: CRASH_RECOVERY_TIMEOUT_MS,
        });
        inspector = await attachSeaInspector(service, {
          timeoutMs: CRASH_RECOVERY_TIMEOUT_MS,
        });
        const adapterBreakpoint = await inspector.setSourceBreakpoint(
          'successor-adapter-entry',
          bindInstalledBreakpointSource(
            options.installedPackageRoot,
            SEA_CRASH_ADAPTER_BREAKPOINT,
          ),
        );
        const writeBreakpoint = await inspector.setSourceBreakpoint(
          'successor-application-state-write',
          bindInstalledBreakpointSource(
            options.installedPackageRoot,
            SEA_CRASH_DESTINATION_TRANSACTION_BREAKPOINT,
          ),
        );
        const targetBreakpoint = await inspector.setSourceBreakpoint(
          scenario.boundary,
          bindInstalledBreakpointSource(
            options.installedPackageRoot,
            scenario.breakpoint,
          ),
        );
        const forbiddenBreakpoints = await Promise.all(
          operatorForbiddenTargets.map(
            async ({ name, target }) =>
              await inspector.setSourceBreakpoint(
                name,
                bindInstalledBreakpointSource(
                  options.installedPackageRoot,
                  target,
                ),
              ),
          ),
        );
        assert.deepEqual(
          await resumeToSeaSuccessorCrashBoundary(
            inspector,
            service,
            scenario,
            adapterBreakpoint,
            writeBreakpoint,
            targetBreakpoint,
            forbiddenBreakpoints,
          ),
          {
            adapterEntries: scenario.adapterEntries,
            applicationStateWrites: scenario.applicationStateWrites,
          },
        );
        assert.equal(
          service.getOutput().stdout,
          '',
          `${scenario.label} returned a response before its crash boundary`,
        );
        assert.equal(existsSync(markerPath), false);

        const ownershipAtBoundary = await lifecycle.readOwnership();
        assert.ok(ownershipAtBoundary, `${scenario.label} has no owner`);
        assert.equal(ownershipAtBoundary.appId, options.appId);
        assert.equal(ownershipAtBoundary.ownerKind, 'manual');
        // The paused retry holds the store, so the public inspect runs only
        // after its SIGKILL (afterSigkill, below) and must match this read.
        const coordinatorAtBoundary = await fixture.readCoordinatorAuthority(
          options.appId,
        );
        assert.equal(coordinatorAtBoundary?.status, 'ACTIVE');
        assert.equal(
          coordinatorAtBoundary.coordinatorId,
          ownershipAtBoundary.sessionId,
        );
        let targetCoordinatorEpoch = coordinatorAtBoundary.epoch;
        const sourceAtBoundary = await fixture.readRun(batch.runId);
        assert.ok(sourceAtBoundary);
        let authorization;
        let targetAtBoundary = null;
        if (!scenario.authorizationCommitted) {
          assert.deepEqual(sourceAtBoundary, sourceBeforeRetry);
          assert.equal(
            findSeaSuccessorAuthorization(sourceAtBoundary, successorId, 0),
            null,
          );
          assert.equal(
            await fixture.readRun(expectedAuthorization.target.runId),
            null,
          );
          assert.deepEqual(
            await fixture.readRawLedgerRunRows(
              expectedAuthorization.target.runId,
            ),
            [],
          );
          assert.deepEqual(
            await fixture.listRunDirectory(options.appId),
            directoryBeforeRetry,
          );
          assert.equal(
            await fixture.readSuccessorIdentity(options.appId, successorId),
            null,
          );
        } else {
          authorization = assertSeaSuccessorSourceAuthorization(
            sourceBeforeRetry,
            sourceAtBoundary,
            {
              successorId,
              sourceEffectId: SEA_SUCCESSOR_SOURCE_EFFECT_ID,
              actor: packagedActor,
              coordinatorAuthority: coordinatorAtBoundary,
              reason: retryReason,
              revisionId: options.revisionId,
            },
          );
          assert.deepEqual(authorization, expectedAuthorization);
          targetAtBoundary = await fixture.readRun(authorization.target.runId);
          assert.ok(targetAtBoundary);
          assertSeaSuccessorTargetState(
            targetAtBoundary,
            authorization,
            scenario.target,
            packagedActor,
            scenario.label,
          );
          await assertSeaSuccessorTargetAuthority(
            fixture,
            sourceBeforeRetry,
            targetAtBoundary,
            authorization,
            sourceRequest,
            targetCoordinatorEpoch,
            scenario.label,
          );
        }
        const destinationAtBoundary = authorization
          ? await fixture.readApplicationStateDestination(
              options.appId,
              authorization.target.destinationEffectId,
              sourceEffectFixture.requestKey,
            )
          : null;
        if (destinationAtBoundary) {
          assertSeaSuccessorDestination(
            destinationAtBoundary,
            authorization,
            sourceRequest,
            options.appId,
            scenario.destinationApplied,
            preexistingBusiness,
          );
        }
        const payloadAtBoundary = readPayloadStorageSnapshotForRuns(
          payloadPath,
          [sourceAtBoundary, ...(targetAtBoundary ? [targetAtBoundary] : [])],
        );
        assert.equal(payloadAtBoundary.orphans.length, scenario.orphanPayloads);
        assert.equal(
          payloadAtBoundary.physical.length,
          payloadAtBoundary.reachable.length + scenario.orphanPayloads,
        );
        assert.deepEqual(
          payloadAtBoundary.files.filter((file) =>
            sourcePayload.physical.includes(file.key),
          ),
          sourcePayload.files,
          `${scenario.label} rewrote preexisting immutable payloads`,
        );
        let preauthorizationRequestKey;
        if (!scenario.authorizationCommitted) {
          const added = payloadAtBoundary.physical.filter(
            (key) => !sourcePayload.physical.includes(key),
          );
          assert.deepEqual(
            payloadAtBoundary.reachable,
            sourcePayload.reachable,
          );
          assert.deepEqual(added, [expectedTargetRequestRef.storage.key]);
          assert.deepEqual(payloadAtBoundary.orphans, [
            expectedTargetRequestRef.storage.key,
          ]);
          assert.deepEqual(
            JSON.parse(
              JSON.stringify(
                await fixture.readExecutionPayload(expectedTargetRequestRef),
              ),
            ),
            JSON.parse(JSON.stringify(expectedTargetRequest)),
          );
          preauthorizationRequestKey = expectedTargetRequestRef.storage.key;
        }
        const terminalPayloadKeys =
          scenario.boundary === 'successor-terminal-payloads-published'
            ? [...payloadAtBoundary.orphans]
            : [];

        const staleEndpoint = lifecycle.getSessionEndpoint(
          ownershipAtBoundary.sessionId,
          sessionPath,
        );
        staleEndpoints.add(staleEndpoint);
        assert.equal(existsSync(staleEndpoint), true);
        const killed = await signalResidentService(service, 'SIGKILL');
        assert.deepEqual(killed, { code: null, signal: 'SIGKILL' });
        inspector.close();
        inspector = undefined;
        service = undefined;
        assert.deepEqual(await lifecycle.readOwnership(), ownershipAtBoundary);
        assert.deepEqual(await fixture.readRun(batch.runId), sourceAtBoundary);
        if (!scenario.authorizationCommitted) {
          assert.equal(
            await fixture.readRun(expectedAuthorization.target.runId),
            null,
          );
          assert.deepEqual(
            await fixture.readRawLedgerRunRows(
              expectedAuthorization.target.runId,
            ),
            [],
          );
          assert.deepEqual(
            await fixture.listRunDirectory(options.appId),
            directoryBeforeRetry,
          );
          assert.equal(
            await fixture.readSuccessorIdentity(options.appId, successorId),
            null,
          );
        } else if (authorization) {
          assert.deepEqual(
            await fixture.readRun(authorization.target.runId),
            targetAtBoundary,
          );
        }
        assert.deepEqual(
          readPayloadStorageSnapshotForRuns(payloadPath, [
            sourceAtBoundary,
            ...(targetAtBoundary ? [targetAtBoundary] : []),
          ]),
          payloadAtBoundary,
        );
        if (authorization) {
          assert.deepEqual(
            await fixture.readApplicationStateDestination(
              options.appId,
              authorization.target.destinationEffectId,
              sourceEffectFixture.requestKey,
            ),
            destinationAtBoundary,
          );
        }

        const coordinatorHandoff = seaCoordinatorHandoff.afterSigkill({
          artifactPath: options.artifactPath,
          appId: options.appId,
          cwd: caseRoot,
          env: environment,
          label: `${scenario.label} killed-owner handoff`,
          exit: killed,
          ownership: ownershipAtBoundary,
        });
        assert.deepEqual(
          coordinatorHandoff.observedAuthority,
          coordinatorAtBoundary,
          `${scenario.label} changed coordinator authority across SIGKILL`,
        );

        const commonSecrets = [
          ...batch.secrets,
          sourceEffectFixture.destinationEffectId,
          sourceEffectFixture.requestKey,
          batch.storeId,
          sourceReason,
          retryReason,
          targetReason,
          applicationStatePath,
          controlPath,
          ...(preexistingBusiness
            ? [
                preexistingBusiness.destinationEffectId,
                preexistingBusiness.value.credential,
              ]
            : []),
        ];
        let finalSource;
        let finalTarget;
        let finalDestination;
        let finalPayload;
        let finalDisposition;

        if (
          scenario.boundary === 'successor-target-request-published' ||
          scenario.boundary === 'successor-authorization-committed'
        ) {
          targetCoordinatorEpoch = coordinatorHandoff.resultAuthority.epoch + 1;
          const continuation = await runInspectorGuardedSeaJson(
            options.artifactPath,
            retryArgs,
            {
              cwd: caseRoot,
              env: environment,
              installedPackageRoot: options.installedPackageRoot,
              label: `${scenario.label} restart completion`,
              forbiddenTargets: operatorForbiddenTargets,
              allowedAdapterEntries: 1,
              allowedApplicationStateWrites: 1,
              writeBreakpointTarget:
                SEA_CRASH_DESTINATION_TRANSACTION_BREAKPOINT,
            },
          );
          const completedCoordinator = seaCoordinatorHandoff.assertReleased({
            artifactPath: options.artifactPath,
            appId: options.appId,
            cwd: caseRoot,
            env: environment,
            label: `${scenario.label} completed coordinator`,
          });
          assert.equal(completedCoordinator.epoch, targetCoordinatorEpoch);
          finalSource = await fixture.readRun(batch.runId);
          assert.ok(finalSource);
          if (!scenario.authorizationCommitted) {
            authorization = assertSeaSuccessorSourceAuthorization(
              sourceBeforeRetry,
              finalSource,
              {
                successorId,
                sourceEffectId: SEA_SUCCESSOR_SOURCE_EFFECT_ID,
                actor: packagedActor,
                coordinatorAuthority: completedCoordinator,
                reason: retryReason,
                revisionId: options.revisionId,
              },
            );
            assert.deepEqual(authorization, expectedAuthorization);
          } else {
            assert.deepEqual(finalSource, sourceAtBoundary);
          }
          finalTarget = await fixture.readRun(authorization.target.runId);
          assert.ok(finalTarget);
          assertSeaSuccessorTargetState(
            finalTarget,
            authorization,
            {
              run: 'COMPLETED',
              invocation: 'COMPLETED',
              attempt: 'COMPLETED',
              effect: 'COMPLETED',
              events: [
                'effect-successor-run-created',
                'effect-successor-started',
                'effect-successor-terminal',
              ],
            },
            packagedActor,
            `${scenario.label} completed target`,
          );
          await assertSeaSuccessorTargetAuthority(
            fixture,
            sourceBeforeRetry,
            finalTarget,
            authorization,
            sourceRequest,
            targetCoordinatorEpoch,
            `${scenario.label} completed target`,
          );
          finalDestination = await fixture.readApplicationStateDestination(
            options.appId,
            authorization.target.destinationEffectId,
            sourceEffectFixture.requestKey,
          );
          assertSeaSuccessorDestination(
            finalDestination,
            authorization,
            sourceRequest,
            options.appId,
            true,
            preexistingBusiness,
          );
          finalPayload = readPayloadStorageSnapshotForRuns(payloadPath, [
            finalSource,
            finalTarget,
          ]);
          assert.deepEqual(finalPayload.orphans, []);
          if (preauthorizationRequestKey) {
            assert.deepEqual(
              finalTarget.run.requestRef,
              expectedTargetRequestRef,
              'restart did not reuse the pre-authorization request payload',
            );
            assert.ok(
              finalPayload.reachable.includes(preauthorizationRequestKey),
            );
            assert.deepEqual(
              finalPayload.files.find(
                (file) => file.key === preauthorizationRequestKey,
              ),
              payloadAtBoundary.files.find(
                (file) => file.key === preauthorizationRequestKey,
              ),
            );
          }
          assertSeaSuccessorOperatorView(
            continuation.serialized,
            finalSource,
            finalTarget,
            {
              successorId,
              sourceEffectId: SEA_SUCCESSOR_SOURCE_EFFECT_ID,
              targetEffectId: authorization.target.effectId,
              authorizationApplied: !scenario.authorizationCommitted,
              disposition: 'completed',
              secrets: [
                ...commonSecrets,
                authorization.target.destinationEffectId,
              ],
              label: `${scenario.label} continuation`,
            },
          );
          for (const secret of commonSecrets) {
            assert.equal(continuation.stderr.includes(secret), false);
          }
          finalDisposition = 'completed';
        } else {
          if (scenario.boundary !== 'successor-atomic-terminal-committed') {
            const retained = await runInspectorGuardedSeaJson(
              options.artifactPath,
              retryArgs,
              {
                cwd: caseRoot,
                env: environment,
                installedPackageRoot: options.installedPackageRoot,
                label: `${scenario.label} retained pre-recovery replay`,
                forbiddenTargets: operatorForbiddenTargets,
                expectedExitCode: 1,
                writeBreakpointTarget:
                  SEA_CRASH_DESTINATION_TRANSACTION_BREAKPOINT,
              },
            );
            assertSeaSuccessorOperatorView(
              retained.serialized,
              sourceAtBoundary,
              targetAtBoundary,
              {
                successorId,
                sourceEffectId: SEA_SUCCESSOR_SOURCE_EFFECT_ID,
                targetEffectId: authorization.target.effectId,
                authorizationApplied: false,
                disposition: 'in-progress',
                secrets: [
                  ...commonSecrets,
                  authorization.target.destinationEffectId,
                ],
                label: `${scenario.label} retained replay`,
              },
            );
            assert.match(retained.stderr, /already in progress/i);
            for (const secret of commonSecrets) {
              assert.equal(retained.stderr.includes(secret), false);
            }
            assert.deepEqual(
              await fixture.readRun(batch.runId),
              sourceAtBoundary,
            );
            assert.deepEqual(
              await fixture.readRun(authorization.target.runId),
              targetAtBoundary,
            );
          }

          const recoveryArgs = [
            'wharfie',
            'recover',
            '--run-id',
            authorization.target.runId,
            '--confirm-runner-stopped',
            '--json',
          ];
          const recovery = await runInspectorGuardedSeaJson(
            options.artifactPath,
            recoveryArgs,
            {
              cwd: caseRoot,
              env: environment,
              installedPackageRoot: options.installedPackageRoot,
              label: `${scenario.label} target recovery`,
              forbiddenTargets: operatorForbiddenTargets,
            },
          );
          const recoveredTarget = await fixture.readRun(
            authorization.target.runId,
          );
          assert.ok(recoveredTarget);
          if (scenario.boundary === 'successor-atomic-terminal-committed') {
            assert.deepEqual(recoveredTarget, targetAtBoundary);
            assert.deepEqual(JSON.parse(recovery.serialized), {
              ...createExpectedSeaOperatorRunView(
                recoveredTarget,
                'wharfie.execution-ledger.recovery',
              ),
              recovery: { action: 'none', changed: false },
            });
            finalSource = sourceAtBoundary;
            finalTarget = recoveredTarget;
            finalDestination = destinationAtBoundary;
            finalPayload = payloadAtBoundary;
            finalDisposition = 'completed';
          } else {
            assertSeaSuccessorTargetState(
              recoveredTarget,
              authorization,
              {
                run: 'BLOCKED',
                invocation: 'UNCERTAIN',
                attempt: 'ABANDONED',
                effect: 'UNCERTAIN',
                events: [
                  'effect-successor-run-created',
                  'effect-successor-started',
                  'effect-successor-interrupted',
                ],
              },
              packagedActor,
              `${scenario.label} recovered target`,
            );
            await assertSeaSuccessorTargetAuthority(
              fixture,
              sourceBeforeRetry,
              recoveredTarget,
              authorization,
              sourceRequest,
              targetCoordinatorEpoch,
              `${scenario.label} recovered target`,
            );
            assert.deepEqual(JSON.parse(recovery.serialized), {
              ...createExpectedSeaOperatorRunView(
                recoveredTarget,
                'wharfie.execution-ledger.recovery',
              ),
              recovery: {
                action: 'marked-successor-uncertain',
                changed: true,
              },
            });
            assert.deepEqual(
              readPayloadStorageSnapshotForRuns(payloadPath, [
                sourceAtBoundary,
                recoveredTarget,
              ]),
              payloadAtBoundary,
              `${scenario.label} recovery published payloads`,
            );
            assert.deepEqual(
              await fixture.readApplicationStateDestination(
                options.appId,
                authorization.target.destinationEffectId,
                sourceEffectFixture.requestKey,
              ),
              destinationAtBoundary,
            );

            const reconciliationArgs = [
              'wharfie',
              'reconcile-effect',
              '--run-id',
              authorization.target.runId,
              '--effect-id',
              authorization.target.effectId,
              '--reconciliation-id',
              targetReconciliationId,
              '--confirm-runner-stopped',
              '--reason',
              targetReason,
              '--json',
            ];
            const reconciliation = await runInspectorGuardedSeaJson(
              options.artifactPath,
              reconciliationArgs,
              {
                cwd: caseRoot,
                env: environment,
                installedPackageRoot: options.installedPackageRoot,
                label: `${scenario.label} target reconciliation`,
                forbiddenTargets: operatorForbiddenTargets,
              },
            );
            finalSource = await fixture.readRun(batch.runId);
            finalTarget = await fixture.readRun(authorization.target.runId);
            assert.ok(finalSource);
            assert.ok(finalTarget);
            assert.deepEqual(finalSource, sourceAtBoundary);
            const completed = scenario.destinationApplied;
            assertSeaSuccessorTargetState(
              finalTarget,
              authorization,
              {
                run: completed ? 'COMPLETED' : 'FAILED',
                invocation: completed ? 'COMPLETED' : 'FAILED',
                attempt: 'ABANDONED',
                effect: completed ? 'COMPLETED' : 'NOT_APPLIED',
                events: [
                  'effect-successor-run-created',
                  'effect-successor-started',
                  'effect-successor-interrupted',
                  'effect-successor-reconciled',
                ],
              },
              packagedActor,
              `${scenario.label} reconciled target`,
            );
            await assertSeaSuccessorTargetAuthority(
              fixture,
              sourceBeforeRetry,
              finalTarget,
              authorization,
              sourceRequest,
              targetCoordinatorEpoch,
              `${scenario.label} reconciled target`,
            );
            assert.deepEqual(finalTarget.attempts, recoveredTarget.attempts);
            assert.deepEqual(JSON.parse(reconciliation.serialized), {
              ...createExpectedSeaOperatorRunView(
                finalTarget,
                'wharfie.execution-ledger.effect-reconciliation',
              ),
              effectReconciliation: {
                reconciliationId: targetReconciliationId,
                effectId: authorization.target.effectId,
                status: completed ? 'COMPLETED' : 'NOT_APPLIED',
                changed: true,
              },
            });
            finalDestination = await fixture.readApplicationStateDestination(
              options.appId,
              authorization.target.destinationEffectId,
              sourceEffectFixture.requestKey,
            );
            assertSeaSuccessorDestination(
              finalDestination,
              authorization,
              sourceRequest,
              options.appId,
              completed ? true : 'not-applied',
              preexistingBusiness,
            );
            finalPayload = readPayloadStorageSnapshotForRuns(payloadPath, [
              finalSource,
              finalTarget,
            ]);
            await assertManagedEffectReconciliationPayload(
              fixture,
              finalTarget.effects[0],
              finalDestination,
              finalPayload,
            );
            if (scenario.boundary === 'successor-terminal-payloads-published') {
              assert.deepEqual(
                finalPayload.physical,
                payloadAtBoundary.physical,
              );
              assert.deepEqual(finalPayload.files, payloadAtBoundary.files);
              assert.equal(finalPayload.orphans.length, 1);
              const reusedOutcomeKey =
                finalTarget.effects[0].reconciliation.evidenceRef.storage.key;
              assert.equal(
                finalTarget.effects[0].outcomeRef.storage.key,
                reusedOutcomeKey,
              );
              assert.ok(terminalPayloadKeys.includes(reusedOutcomeKey));
              assert.deepEqual(
                finalPayload.orphans,
                terminalPayloadKeys.filter((key) => key !== reusedOutcomeKey),
              );
            } else {
              assert.deepEqual(finalPayload.orphans, []);
            }
            finalDisposition = completed ? 'completed' : 'failed';
          }
        }

        assert.ok(authorization);
        assert.ok(finalSource);
        assert.ok(finalTarget);
        assert.ok(finalDestination);
        assert.ok(finalPayload);
        assert.deepEqual(authorization, expectedAuthorization);
        await assertSeaSuccessorTargetAuthority(
          fixture,
          sourceBeforeRetry,
          finalTarget,
          authorization,
          sourceRequest,
          targetCoordinatorEpoch,
          `${scenario.label} final target`,
        );
        await assertSeaSuccessorTerminalOutcomeEvidence(
          fixture,
          finalTarget,
          authorization,
          sourceRequest,
          finalDestination,
          finalPayload,
          `${scenario.label} final terminal`,
        );
        assert.deepEqual(
          findSeaSuccessorAuthorization(finalSource, successorId, 1),
          authorization,
        );
        const beforeFinalReplay = {
          source: finalSource,
          target: finalTarget,
          destination: finalDestination,
          payload: finalPayload,
        };
        const finalReplay = await runInspectorGuardedSeaJson(
          options.artifactPath,
          retryArgs,
          {
            cwd: caseRoot,
            env: environment,
            installedPackageRoot: options.installedPackageRoot,
            label: `${scenario.label} terminal replay`,
            forbiddenTargets: operatorForbiddenTargets,
            expectedExitCode: finalDisposition === 'failed' ? 1 : 0,
            writeBreakpointTarget: SEA_CRASH_DESTINATION_TRANSACTION_BREAKPOINT,
          },
        );
        assertSeaSuccessorOperatorView(
          finalReplay.serialized,
          finalSource,
          finalTarget,
          {
            successorId,
            sourceEffectId: SEA_SUCCESSOR_SOURCE_EFFECT_ID,
            targetEffectId: authorization.target.effectId,
            authorizationApplied: false,
            disposition: finalDisposition,
            secrets: [
              ...commonSecrets,
              authorization.target.destinationEffectId,
            ],
            label: `${scenario.label} terminal replay`,
          },
        );
        if (finalDisposition === 'failed') {
          assert.match(finalReplay.stderr, /finished FAILED/i);
        }
        for (const secret of commonSecrets) {
          assert.equal(finalReplay.stderr.includes(secret), false);
        }
        assert.deepEqual(
          await fixture.readRun(batch.runId),
          beforeFinalReplay.source,
        );
        assert.deepEqual(
          await fixture.readRun(authorization.target.runId),
          beforeFinalReplay.target,
        );
        assert.deepEqual(
          await fixture.readApplicationStateDestination(
            options.appId,
            authorization.target.destinationEffectId,
            sourceEffectFixture.requestKey,
          ),
          beforeFinalReplay.destination,
        );
        assert.deepEqual(
          readPayloadStorageSnapshotForRuns(payloadPath, [
            beforeFinalReplay.source,
            beforeFinalReplay.target,
          ]),
          beforeFinalReplay.payload,
        );
        const finalSourceDestination =
          await fixture.readApplicationStateDestination(
            options.appId,
            sourceEffectFixture.destinationEffectId,
            sourceEffectFixture.requestKey,
          );
        assert.deepEqual(
          {
            receipt: finalSourceDestination.receipt,
            resolution: finalSourceDestination.resolution,
          },
          {
            receipt: sourceDestination.receipt,
            resolution: sourceDestination.resolution,
          },
          `${scenario.label} rewrote the source effect disposition`,
        );
        assert.deepEqual(
          finalSourceDestination.business,
          finalDestination.business,
          `${scenario.label} did not retain one shared successor business row`,
        );
        assert.equal(await lifecycle.readOwnership(), null);
        assert.equal(existsSync(staleEndpoint), true);
        assert.equal(existsSync(markerPath), false);
      } finally {
        inspector?.close();
        await stopResidentServiceForCleanup(service);
        for (const endpoint of staleEndpoints)
          rmSync(endpoint, { force: true });
        rmSync(caseRoot, { recursive: true, force: true });
      }
      completed.push(scenario.label);
    }
    assertCompletedCases(SEA_SUCCESSOR_CRASH_CASES, completed);
  } finally {
    rmSync(options.root, { recursive: true, force: true });
  }
}

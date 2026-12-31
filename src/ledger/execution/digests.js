import { createCanonicalJsonSha256Id } from '../../contracts/content-id.js';
import {
  EXECUTION_LEDGER_SCHEMA_VERSION,
  EffectStatus,
  ExecutionLedgerProjectionError,
} from '../records/execution-ledger-contract.js';
import { normalizeManagedEffectSuccessorAuthorization } from '../records/managed-effect-successor-contract.js';
import { workflowCursorGuard } from './cursors.js';

/**
 * @param {{nextInvocation?: Record<string, any>, nextTimer?: Record<string, any>, nextSignalWait?: Record<string, any>} | undefined} context - Optional successor snapshots.
 * @returns {Record<string, any> | null} - Canonical successor digest view.
 */
export function workflowSuccessorDigestView(context) {
  const count = [
    context?.nextInvocation,
    context?.nextTimer,
    context?.nextSignalWait,
  ].filter(Boolean).length;
  if (count > 1) {
    throw new TypeError('workflow transition has multiple successors.');
  }
  if (context?.nextInvocation) {
    const next = context.nextInvocation;
    return {
      kind: 'activity',
      continuationId: next.workflow?.continuationId,
      stepId: next.workflow?.stepId,
      stepIndex: next.workflow?.stepIndex,
      invocationId: next.invocationId,
      activityId: next.activityId,
      requestRef: next.requestRef,
    };
  }
  if (context?.nextTimer) {
    const next = context.nextTimer;
    return {
      kind: 'timer',
      continuationId: next.continuationId,
      stepId: next.stepId,
      stepIndex: next.stepIndex,
      timerId: next.timerId,
      scheduledAt: next.scheduledAt,
      dueAt: next.dueAt,
    };
  }
  if (context?.nextSignalWait) {
    const next = context.nextSignalWait;
    return {
      kind: 'signal',
      continuationId: next.continuationId,
      stepId: next.stepId,
      stepIndex: next.stepIndex,
      signalWaitId: next.signalWaitId,
      signalId: next.signalId,
    };
  }
  return null;
}

/**
 * Recompute the semantic idempotency digest from the immutable event and the
 * prior folded state. Event IDs bind a stored digest, but this check binds the
 * digest itself to the transition it claims to represent.
 * @param {Record<string, any>} event - Event being folded.
 * @param {Record<string, any> | undefined} currentRun - Prior run snapshot.
 * @param {Record<string, any> | undefined} currentInvocation - Prior invocation snapshot.
 * @param {Record<string, any> | undefined} currentAttempt - Prior attempt snapshot.
 * @param {Record<string, any> | undefined} currentEffect - Prior effect snapshot.
 * @param {Map<string, Record<string, any>>} currentEffectsForAttempt - Prior compound effect snapshots by logical ID.
 * @param {Record<string, any>} run - Next run snapshot.
 * @param {Record<string, any>} invocation - Next invocation snapshot. Wait-only events pass no value at runtime and take a branch that never dereferences it.
 * @param {Record<string, any> | undefined} attempt - Next attempt snapshot.
 * @param {Record<string, any> | undefined} effect - Next effect snapshot.
 * @param {Record<string, any>[] | undefined} effects - Next compound effect snapshots.
 * @param {Record<string, any> | undefined} reconciliation - Reconciliation payload for an event that deliberately retains its attempt unchanged.
 * @param {{currentCursor?: Record<string, any>, nextCursor?: Record<string, any>, nextInvocation?: Record<string, any>, currentTimer?: Record<string, any>, nextTimer?: Record<string, any>, currentSignalWait?: Record<string, any>, nextSignalWait?: Record<string, any>, signalDelivery?: Record<string, any>} | undefined} workflowContext - Exact workflow transition context.
 * @param {string} runId - Durable run identity.
 * @returns {void}
 */
export function assertEventRequestDigest(
  event,
  currentRun,
  currentInvocation,
  currentAttempt,
  currentEffect,
  currentEffectsForAttempt,
  run,
  invocation,
  attempt,
  effect,
  effects,
  reconciliation,
  workflowContext,
  runId,
) {
  /** @type {Record<string, any>} */
  let value;
  let digestType = event.type;
  const currentWorkflowCursor = workflowContext?.currentCursor;
  const nextWorkflowCursor = workflowContext?.nextCursor;
  if (
    (event.type.startsWith('workflow-activity-') ||
      event.type === 'workflow-cancellation-requested' ||
      event.type === 'workflow-timer-fired' ||
      event.type === 'workflow-signal-accepted') &&
    (!currentWorkflowCursor || !nextWorkflowCursor)
  ) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'workflow event request digest lacks cursor context',
    );
  }
  if (event.type === 'manual-run-created') {
    value = {
      runId,
      invocationId: invocation.invocationId,
      transitionId: event.transition_id,
      actor: event.actor,
      coordinatorEpoch: event.fence.coordinatorEpoch,
      appId: run.appId,
      revisionId: run.revisionId,
      activityId: invocation.activityId,
      requestRef: run.requestRef,
      trigger: run.trigger,
    };
  } else if (event.type === 'workflow-run-created') {
    const activation = invocation
      ? {
          kind: 'activity',
          invocationId: invocation.invocationId,
          activityRequestRef: invocation.requestRef,
        }
      : workflowContext?.nextTimer
        ? {
            kind: 'timer',
            timerId: workflowContext.nextTimer.timerId,
            scheduledAt: workflowContext.nextTimer.scheduledAt,
            dueAt: workflowContext.nextTimer.dueAt,
          }
        : workflowContext?.nextSignalWait
          ? {
              kind: 'signal',
              signalWaitId: workflowContext.nextSignalWait.signalWaitId,
              signalId: workflowContext.nextSignalWait.signalId,
            }
          : null;
    value = {
      runId,
      activation,
      transitionId: event.transition_id,
      actor: event.actor,
      coordinatorEpoch: event.fence.coordinatorEpoch,
      appId: run.appId,
      revisionId: run.revisionId,
      workflowId: run.trigger.workflowId,
      planId: run.trigger.planId,
      planRef: run.trigger.planRef,
      startRef: run.requestRef,
      trigger: run.trigger,
    };
  } else if (event.type === 'workflow-activity-claimed') {
    value = {
      runId,
      invocationId: invocation.invocationId,
      cursor: workflowCursorGuard(
        /** @type {Record<string, any>} */ (currentWorkflowCursor),
      ),
      attemptId: attempt?.attemptId,
      fencingToken: attempt?.fencingToken,
      expectedGeneration: currentInvocation?.generation,
      expectedVersion: currentRun?.version,
      transitionId: event.transition_id,
      actor: event.actor,
      coordinatorEpoch: attempt?.coordinatorEpoch,
    };
  } else if (event.type === 'workflow-activity-started') {
    value = {
      runId,
      invocationId: invocation.invocationId,
      cursor: workflowCursorGuard(
        /** @type {Record<string, any>} */ (currentWorkflowCursor),
      ),
      attemptId: attempt?.attemptId,
      fencingToken: attempt?.fencingToken,
      generation: attempt?.generation,
      expectedVersion: currentRun?.version,
      transitionId: event.transition_id,
      actor: event.actor,
      coordinatorEpoch: attempt?.coordinatorEpoch,
    };
  } else if (
    event.type === 'workflow-activity-abandoned-before-start' ||
    event.type === 'workflow-activity-became-uncertain'
  ) {
    value = {
      runId,
      invocationId: invocation.invocationId,
      cursor: workflowCursorGuard(
        /** @type {Record<string, any>} */ (currentWorkflowCursor),
      ),
      attemptId: attempt?.attemptId,
      fencingToken: attempt?.fencingToken,
      generation: attempt?.generation,
      expectedVersion: currentRun?.version,
      transitionId: event.transition_id,
      reason: attempt?.abandonment,
      actor: event.actor,
      coordinatorEpoch: attempt?.coordinatorEpoch,
    };
  } else if (event.type === 'workflow-cancellation-requested') {
    const cancellationRequest = run.cancellationRequest;
    value = {
      runId,
      activation: invocation
        ? {
            kind: 'activity',
            invocationId: invocation.invocationId,
            expectedGeneration: currentInvocation?.generation,
          }
        : workflowContext?.currentTimer
          ? {
              kind: 'timer',
              timerId: workflowContext.currentTimer.timerId,
              expectedTimerVersion: workflowContext.currentTimer.version,
            }
          : workflowContext?.currentSignalWait
            ? {
                kind: 'signal',
                signalWaitId: workflowContext.currentSignalWait.signalWaitId,
                expectedSignalWaitVersion:
                  workflowContext.currentSignalWait.version,
              }
            : null,
      cursor: workflowCursorGuard(
        /** @type {Record<string, any>} */ (currentWorkflowCursor),
      ),
      expectedVersion: currentRun?.version,
      transitionId: event.transition_id,
      requestId: cancellationRequest?.requestId,
      reason: cancellationRequest?.reason,
      actor: event.actor,
      coordinatorEpoch: currentAttempt?.coordinatorEpoch ?? 0,
      ...(currentAttempt
        ? {
            attemptId: currentAttempt.attemptId,
            fencingToken: currentAttempt.fencingToken,
          }
        : {}),
    };
  } else if (event.type === 'workflow-activity-succeeded') {
    const output = /** @type {Record<string, any>} */ (nextWorkflowCursor)
      .outputs[
      /** @type {Record<string, any>} */ (currentWorkflowCursor).stepIndex
    ];
    value = {
      runId,
      invocationId: invocation.invocationId,
      cursor: workflowCursorGuard(
        /** @type {Record<string, any>} */ (currentWorkflowCursor),
      ),
      attemptId: attempt?.attemptId,
      fencingToken: attempt?.fencingToken,
      generation: attempt?.generation,
      expectedVersion: currentRun?.version,
      transitionId: event.transition_id,
      terminal: attempt?.terminal,
      evidenceRef: attempt?.evidenceRef,
      outputRef: output?.outputRef ?? null,
      successor: workflowSuccessorDigestView(workflowContext),
      actor: event.actor,
      coordinatorEpoch: attempt?.coordinatorEpoch,
    };
  } else if (
    event.type === 'workflow-activity-failed' ||
    event.type === 'workflow-activity-cancelled'
  ) {
    value = {
      runId,
      invocationId: invocation.invocationId,
      cursor: workflowCursorGuard(
        /** @type {Record<string, any>} */ (currentWorkflowCursor),
      ),
      attemptId: attempt?.attemptId,
      fencingToken: attempt?.fencingToken,
      generation: attempt?.generation,
      expectedVersion: currentRun?.version,
      transitionId: event.transition_id,
      terminal: attempt?.terminal,
      evidenceRef: attempt?.evidenceRef,
      actor: event.actor,
      coordinatorEpoch: attempt?.coordinatorEpoch,
    };
  } else if (event.type === 'workflow-activity-uncertainty-reconciled') {
    const completed = reconciliation?.terminal?.type === 'completed';
    const output = completed
      ? /** @type {Record<string, any>} */ (nextWorkflowCursor).outputs[
          /** @type {Record<string, any>} */ (currentWorkflowCursor).stepIndex
        ]
      : undefined;
    value = {
      runId,
      invocationId: reconciliation?.invocationId,
      cursor: workflowCursorGuard(
        /** @type {Record<string, any>} */ (currentWorkflowCursor),
      ),
      attemptId: reconciliation?.attemptId,
      fencingToken: reconciliation?.fencingToken,
      generation: reconciliation?.generation,
      expectedVersion: currentRun?.version,
      transitionId: event.transition_id,
      reconciliationId: reconciliation?.reconciliationId,
      uncertaintyEventId: reconciliation?.uncertaintyEventId,
      uncertaintySequence: reconciliation?.uncertaintySequence,
      verifier: reconciliation?.verifier,
      evidenceRef: reconciliation?.evidenceRef,
      terminal: reconciliation?.terminal,
      outputRef: completed ? (output?.outputRef ?? null) : null,
      successor: completed
        ? workflowSuccessorDigestView(workflowContext)
        : null,
      reason: reconciliation?.reason,
      actor: event.actor,
      coordinatorEpoch: reconciliation?.coordinatorEpoch,
    };
  } else if (event.type === 'workflow-timer-fired') {
    const currentTimer = workflowContext?.currentTimer;
    value = {
      runId,
      timerId: currentTimer?.timerId,
      cursor: workflowCursorGuard(
        /** @type {Record<string, any>} */ (currentWorkflowCursor),
      ),
      expectedVersion: currentRun?.version,
      expectedTimerVersion: currentTimer?.version,
      transitionId: event.transition_id,
      actor: event.actor,
      coordinatorEpoch: event.fence.coordinatorEpoch,
    };
  } else if (
    event.type === 'workflow-signal-accepted' ||
    event.type === 'workflow-signal-rejected'
  ) {
    const delivery = workflowContext?.signalDelivery;
    digestType = 'workflow-signal-delivery';
    value = {
      appId: delivery?.appId,
      runId,
      deliveryId: delivery?.deliveryId,
      signalId: delivery?.signalId,
      payloadId: delivery?.payloadRef?.payloadId,
      actor: delivery?.actor,
      transitionId: event.transition_id,
    };
  } else if (event.type === 'effect-successor-run-created') {
    value = {
      runId,
      invocationId: invocation.invocationId,
      transitionId: event.transition_id,
      actor: event.actor,
      coordinatorEpoch: event.fence.coordinatorEpoch,
      appId: run.appId,
      revisionId: run.revisionId,
      activityId: invocation.activityId,
      requestRef: run.requestRef,
      trigger: run.trigger,
      authorization: normalizeManagedEffectSuccessorAuthorization(
        event.payload.authorization,
      ),
    };
  } else if (event.type === 'effect-successor-authorized') {
    value = {
      runId,
      invocationId: invocation.invocationId,
      expectedVersion: currentRun?.version,
      transitionId: event.transition_id,
      authorization: normalizeManagedEffectSuccessorAuthorization(
        event.payload.authorization,
      ),
      actor: event.actor,
      coordinatorEpoch: event.fence.coordinatorEpoch,
    };
  } else if (event.type === 'effect-successor-started') {
    value = {
      runId,
      invocationId: invocation.invocationId,
      attemptId: attempt?.attemptId,
      fencingToken: attempt?.fencingToken,
      generation: attempt?.generation,
      expectedVersion: currentRun?.version,
      transitionId: event.transition_id,
      effectId: effect?.effectId,
      destinationEffectId: effect?.destinationEffectId,
      requestRef: effect?.requestRef,
      adapter: effect?.adapter,
      destination: effect?.destination,
      verifier: effect?.verifier,
      requestedReplayProperties: effect?.requestedReplayProperties,
      substantiatedReplayProperties: effect?.substantiatedReplayProperties,
      actor: event.actor,
      coordinatorEpoch: attempt?.coordinatorEpoch,
    };
  } else if (event.type === 'effect-successor-terminal') {
    value = {
      runId,
      invocationId: invocation.invocationId,
      attemptId: attempt?.attemptId,
      fencingToken: attempt?.fencingToken,
      generation: attempt?.generation,
      expectedVersion: currentRun?.version,
      expectedEffectVersion: currentEffect?.version,
      transitionId: event.transition_id,
      effectId: effect?.effectId,
      outcomeRef: effect?.outcomeRef,
      evidenceRef: attempt?.evidenceRef,
      terminal: attempt?.terminal,
      actor: event.actor,
      coordinatorEpoch: attempt?.coordinatorEpoch,
    };
  } else if (event.type === 'effect-successor-interrupted') {
    value = {
      runId,
      invocationId: invocation.invocationId,
      attemptId: attempt?.attemptId,
      fencingToken: attempt?.fencingToken,
      generation: attempt?.generation,
      expectedVersion: currentRun?.version,
      expectedEffectVersion: currentEffect?.version,
      transitionId: event.transition_id,
      effectId: effect?.effectId,
      reason: effect?.uncertainty,
      actor: event.actor,
      coordinatorEpoch: attempt?.coordinatorEpoch,
    };
  } else if (event.type === 'effect-successor-reconciled') {
    value = {
      runId,
      invocationId: reconciliation?.invocationId,
      attemptId: reconciliation?.attemptId,
      effectId: reconciliation?.effectId,
      fencingToken: reconciliation?.fencingToken,
      generation: reconciliation?.generation,
      expectedVersion: currentRun?.version,
      expectedEffectVersion: currentEffect?.version,
      transitionId: event.transition_id,
      reconciliationId: reconciliation?.reconciliationId,
      uncertaintyEventId: reconciliation?.uncertaintyEventId,
      uncertaintySequence: reconciliation?.uncertaintySequence,
      verifier: reconciliation?.verifier,
      evidenceRef: reconciliation?.evidenceRef,
      resolutionStatus: reconciliation?.resolutionStatus,
      terminal: invocation.terminal,
      reason: reconciliation?.reason,
      actor: event.actor,
      coordinatorEpoch: reconciliation?.coordinatorEpoch,
    };
  } else if (event.type === 'manual-cancellation-requested') {
    value = {
      runId,
      invocationId: invocation.invocationId,
      expectedGeneration: currentInvocation?.generation,
      expectedVersion: currentRun?.version,
      transitionId: event.transition_id,
      requestId: run.cancellationRequest?.requestId,
      reason: run.cancellationRequest?.reason,
      actor: event.actor,
      coordinatorEpoch: event.fence.coordinatorEpoch,
      ...(attempt
        ? {
            attemptId: attempt.attemptId,
            fencingToken: attempt.fencingToken,
          }
        : {}),
    };
  } else if (event.type === 'attempt-claimed') {
    value = {
      runId,
      invocationId: invocation.invocationId,
      attemptId: attempt?.attemptId,
      fencingToken: attempt?.fencingToken,
      expectedGeneration: currentInvocation?.generation,
      expectedVersion: currentRun?.version,
      transitionId: event.transition_id,
      actor: event.actor,
      coordinatorEpoch: attempt?.coordinatorEpoch,
    };
  } else if (event.type === 'attempt-started') {
    value = {
      runId,
      invocationId: invocation.invocationId,
      attemptId: attempt?.attemptId,
      fencingToken: attempt?.fencingToken,
      generation: attempt?.generation,
      expectedVersion: currentRun?.version,
      transitionId: event.transition_id,
      actor: event.actor,
      coordinatorEpoch: attempt?.coordinatorEpoch,
    };
  } else if (event.type === 'attempt-terminal') {
    value = {
      runId,
      invocationId: invocation.invocationId,
      attemptId: attempt?.attemptId,
      fencingToken: attempt?.fencingToken,
      generation: attempt?.generation,
      expectedVersion: currentRun?.version,
      transitionId: event.transition_id,
      terminal: attempt?.terminal,
      evidenceRef: attempt?.evidenceRef,
      actor: event.actor,
      coordinatorEpoch: attempt?.coordinatorEpoch,
    };
  } else if (event.type === 'attempt-abandoned-before-start') {
    value = {
      runId,
      invocationId: invocation.invocationId,
      attemptId: attempt?.attemptId,
      fencingToken: attempt?.fencingToken,
      generation: attempt?.generation,
      expectedVersion: currentRun?.version,
      transitionId: event.transition_id,
      reason: attempt?.abandonment,
      actor: event.actor,
      coordinatorEpoch: attempt?.coordinatorEpoch,
    };
  } else if (event.type === 'attempt-became-uncertain') {
    const decisions = (effects || []).map((nextEffect) => {
      const priorEffect = currentEffectsForAttempt.get(nextEffect.effectId);
      /** @type {Record<string, any>} */
      const decision = {
        effectId: nextEffect.effectId,
        expectedEffectVersion: priorEffect?.version,
      };
      if (
        priorEffect?.status === EffectStatus.PENDING &&
        nextEffect.status === EffectStatus.CANCELLED
      ) {
        decision.disposition = 'cancelled-before-start';
        decision.reason = nextEffect.cancellation;
      } else if (
        priorEffect?.status === EffectStatus.STARTED &&
        [EffectStatus.COMPLETED, EffectStatus.FAILED].includes(
          nextEffect.status,
        )
      ) {
        decision.disposition = 'outcome-recovered';
        decision.outcomeRef = nextEffect.outcomeRef;
      } else if (
        priorEffect?.status === EffectStatus.STARTED &&
        nextEffect.status === EffectStatus.UNCERTAIN
      ) {
        decision.disposition = 'outcome-uncertain';
        decision.reason = nextEffect.uncertainty;
      }
      return decision;
    });
    value = {
      runId,
      invocationId: invocation.invocationId,
      attemptId: attempt?.attemptId,
      fencingToken: attempt?.fencingToken,
      generation: attempt?.generation,
      expectedVersion: currentRun?.version,
      transitionId: event.transition_id,
      decisions,
      reason: attempt?.abandonment,
      actor: event.actor,
      coordinatorEpoch: attempt?.coordinatorEpoch,
    };
  } else if (event.type === 'effect-requested') {
    value = {
      runId,
      invocationId: invocation.invocationId,
      attemptId: attempt?.attemptId,
      fencingToken: attempt?.fencingToken,
      generation: attempt?.generation,
      expectedVersion: currentRun?.version,
      transitionId: event.transition_id,
      effectId: effect?.effectId,
      protocolSequence: effect?.requestedBy.protocolSequence,
      requestRef: effect?.requestRef,
      adapter: effect?.adapter,
      destination: effect?.destination,
      verifier: effect?.verifier,
      substantiatedReplayProperties: effect?.substantiatedReplayProperties,
      actor: event.actor,
      coordinatorEpoch: attempt?.coordinatorEpoch,
    };
  } else if (event.type === 'effect-started') {
    value = {
      runId,
      invocationId: invocation.invocationId,
      attemptId: attempt?.attemptId,
      fencingToken: attempt?.fencingToken,
      generation: attempt?.generation,
      expectedVersion: currentRun?.version,
      transitionId: event.transition_id,
      effectId: effect?.effectId,
      expectedEffectVersion: currentEffect?.version,
      actor: event.actor,
      coordinatorEpoch: attempt?.coordinatorEpoch,
    };
  } else if (
    event.type === 'effect-completed' ||
    event.type === 'effect-failed'
  ) {
    value = {
      runId,
      invocationId: invocation.invocationId,
      attemptId: attempt?.attemptId,
      fencingToken: attempt?.fencingToken,
      generation: attempt?.generation,
      expectedVersion: currentRun?.version,
      transitionId: event.transition_id,
      effectId: effect?.effectId,
      expectedEffectVersion: currentEffect?.version,
      outcomeRef: effect?.outcomeRef,
      actor: event.actor,
      coordinatorEpoch: attempt?.coordinatorEpoch,
    };
  } else if (event.type === 'effect-became-uncertain') {
    value = {
      runId,
      invocationId: invocation.invocationId,
      attemptId: attempt?.attemptId,
      fencingToken: attempt?.fencingToken,
      generation: attempt?.generation,
      expectedVersion: currentRun?.version,
      transitionId: event.transition_id,
      effectId: effect?.effectId,
      expectedEffectVersion: currentEffect?.version,
      reason: effect?.uncertainty,
      actor: event.actor,
      coordinatorEpoch: attempt?.coordinatorEpoch,
    };
  } else if (event.type === 'uncertain-attempt-reconciled') {
    value = {
      runId,
      invocationId: reconciliation?.invocationId,
      attemptId: reconciliation?.attemptId,
      fencingToken: reconciliation?.fencingToken,
      generation: reconciliation?.generation,
      expectedVersion: currentRun?.version,
      transitionId: event.transition_id,
      reconciliationId: reconciliation?.reconciliationId,
      uncertaintyEventId: reconciliation?.uncertaintyEventId,
      uncertaintySequence: reconciliation?.uncertaintySequence,
      verifier: reconciliation?.verifier,
      evidenceRef: reconciliation?.evidenceRef,
      terminal: reconciliation?.terminal,
      reason: reconciliation?.reason,
      actor: event.actor,
      coordinatorEpoch: reconciliation?.coordinatorEpoch,
    };
  } else if (event.type === 'uncertain-effect-reconciled') {
    value = {
      runId,
      invocationId: reconciliation?.invocationId,
      attemptId: reconciliation?.attemptId,
      effectId: reconciliation?.effectId,
      fencingToken: reconciliation?.fencingToken,
      generation: reconciliation?.generation,
      expectedVersion: currentRun?.version,
      expectedEffectVersion: currentEffect?.version,
      transitionId: event.transition_id,
      reconciliationId: reconciliation?.reconciliationId,
      uncertaintyEventId: reconciliation?.uncertaintyEventId,
      uncertaintySequence: reconciliation?.uncertaintySequence,
      verifier: reconciliation?.verifier,
      evidenceRef: reconciliation?.evidenceRef,
      resolutionStatus: reconciliation?.resolutionStatus,
      reason: reconciliation?.reason,
      actor: event.actor,
      coordinatorEpoch: reconciliation?.coordinatorEpoch,
    };
  } else {
    value = {
      runId,
      invocationId: invocation.invocationId,
      attemptId: attempt?.attemptId,
      fencingToken: attempt?.fencingToken,
      generation: attempt?.generation,
      expectedVersion: currentRun?.version,
      transitionId: event.transition_id,
      reason: attempt?.abandonment,
      actor: event.actor,
      coordinatorEpoch: attempt?.coordinatorEpoch,
    };
  }
  const expectedDigest = createTransitionRequestDigest(digestType, value);
  if (event.request_digest !== expectedDigest) {
    throw new ExecutionLedgerProjectionError(runId, 'event request digest');
  }
}

/**
 * @param {string} type - Stable transition type.
 * @param {Record<string, any>} value - Semantic transition request.
 * @returns {string} - Canonical request digest.
 */
export function createTransitionRequestDigest(type, value) {
  return createCanonicalJsonSha256Id({
    domain: 'wharfie:execution-ledger-transition:v10',
    prefix: 'wlt',
    value: {
      schemaVersion: EXECUTION_LEDGER_SCHEMA_VERSION,
      type,
      ...value,
    },
    valuePath: 'execution ledger transition',
  });
}

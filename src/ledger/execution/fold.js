import {
  EffectStatus,
  ExecutionLedgerProjectionError,
  RunStatus,
} from '../records/execution-ledger-contract.js';
import { assertEventRequestDigest } from './digests.js';
import {
  assertInvocationAdvance,
  assertRunAdvance,
  getCurrentGenerationAttempt,
  hasSameCancellationRequest,
} from './events.js';
import {
  applyActivityRunCreation,
  applyWorkflowCreation,
} from './fold-creation.js';
import {
  verifyEffectReconciliation,
  verifyEffectTransition,
} from './fold-effects.js';
import {
  verifyAttemptReconciliation,
  verifyAttemptTransition,
  verifyManualCancellation,
} from './fold-manual.js';
import {
  applySuccessorAuthorization,
  verifySuccessorInterruption,
  verifySuccessorReconciliation,
  verifySuccessorStart,
  verifySuccessorTerminal,
} from './fold-successors.js';
import {
  applySignalAcceptance,
  applySignalRejection,
  applyTimerFire,
  applyWaitCancellation,
} from './fold-waits.js';
import {
  applyWorkflowActivity,
  applyWorkflowRetirement,
} from './fold-workflow-activities.js';
import { attemptMapKey, effectMapKey } from './snapshots.js';

/**
 * @param {Record<string, any>} run - Run snapshot.
 * @param {Record<string, any>} invocation - Invocation snapshot when the event affects one; wait-only events pass undefined at runtime and return before activity/manual branches.
 * @param {Record<string, any> | undefined} workflowCursor - Workflow cursor snapshot.
 * @param {Record<string, any> | undefined} nextInvocation - Newly materialized workflow successor invocation.
 * @param {Record<string, any> | undefined} timer - Affected workflow timer.
 * @param {Record<string, any> | undefined} nextTimer - Newly materialized workflow timer.
 * @param {Record<string, any> | undefined} signalWait - Affected workflow signal wait.
 * @param {Record<string, any> | undefined} nextSignalWait - Newly materialized workflow signal wait.
 * @param {Record<string, any> | undefined} signalDelivery - Signal delivery decision.
 * @param {Record<string, any> | undefined} attempt - Attempt snapshot.
 * @param {Record<string, any> | undefined} effect - Effect snapshot.
 * @param {Record<string, any>[] | undefined} effects - Compound effect snapshots.
 * @param {Record<string, any> | undefined} reconciliation - Reconciliation payload when the retained attempt is deliberately unchanged.
 * @param {Record<string, any>} event - Event being folded.
 * @param {import('./events.js').FoldState} state - Mutable fold state.
 * @param {string} runId - Run identity.
 * @param {ReturnType<typeof import('./payloads.js').createLedgerPayloadReader>} payloadReader - Per-fold verified immutable payload reader.
 * @param {Map<string, {descriptor: {kind: string, version: number}, verify: (input: Record<string, any>) => boolean}>} effectVerifierRegistry - Versioned deterministic effect verifiers.
 * @returns {Promise<void>}
 */
export async function applyEvent(
  run,
  invocation,
  workflowCursor,
  nextInvocation,
  timer,
  nextTimer,
  signalWait,
  nextSignalWait,
  signalDelivery,
  attempt,
  effect,
  effects,
  reconciliation,
  event,
  state,
  runId,
  payloadReader,
  effectVerifierRegistry,
) {
  const currentRun = state.run;
  const currentInvocation = invocation
    ? state.invocations.get(invocation.invocationId)
    : undefined;
  const currentTimer = timer ? state.timers.get(timer.timerId) : undefined;
  const currentSignalWait = signalWait
    ? state.signalWaits.get(signalWait.signalWaitId)
    : undefined;
  const currentAttempt = attempt
    ? state.attempts.get(attemptMapKey(attempt.invocationId, attempt.attemptId))
    : reconciliation
      ? state.attempts.get(
          attemptMapKey(reconciliation.invocationId, reconciliation.attemptId),
        )
      : event.type === 'workflow-cancellation-requested' && currentInvocation
        ? getCurrentGenerationAttempt(state, currentInvocation, runId)
        : undefined;
  const currentEffect = effect
    ? state.effects.get(effectMapKey(effect.invocationId, effect.effectId))
    : undefined;
  const currentEffectsForAttempt = new Map(
    attempt
      ? [...state.effects.values()]
          .filter(
            (item) =>
              item.invocationId === attempt.invocationId &&
              item.requestedBy.attemptId === attempt.attemptId,
          )
          .map((item) => [item.effectId, item])
      : [],
  );
  const unresolvedCurrentEffects = [...currentEffectsForAttempt.values()]
    .filter((item) =>
      [EffectStatus.PENDING, EffectStatus.STARTED].includes(item.status),
    )
    .sort((left, right) =>
      left.effectId < right.effectId
        ? -1
        : left.effectId > right.effectId
          ? 1
          : 0,
    );

  if (event.type === 'workflow-activity-uncertainty-retired') {
    return applyWorkflowRetirement({
      run,
      invocation,
      workflowCursor,
      attempt,
      event,
      state,
      runId,
    });
  }
  if (
    currentRun?.status === RunStatus.RETIRED_UNKNOWN &&
    event.type !== 'workflow-signal-rejected'
  ) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'retired workflow cannot advance',
    );
  }
  if (event.type === 'workflow-run-created') {
    return applyWorkflowCreation({
      run,
      invocation,
      workflowCursor,
      nextInvocation,
      timer,
      nextTimer,
      signalWait,
      nextSignalWait,
      signalDelivery,
      attempt,
      effect,
      effects,
      reconciliation,
      event,
      state,
      runId,
      payloadReader,
      currentRun,
      currentInvocation,
      currentTimer,
      currentSignalWait,
    });
  }

  if (
    event.type === 'manual-run-created' ||
    event.type === 'effect-successor-run-created'
  ) {
    return applyActivityRunCreation({
      run,
      invocation,
      workflowCursor,
      nextInvocation,
      attempt,
      event,
      state,
      runId,
      payloadReader,
      currentRun,
      currentInvocation,
    });
  }

  if (event.type === 'workflow-signal-rejected') {
    return applySignalRejection({
      run,
      invocation,
      workflowCursor,
      nextInvocation,
      timer,
      nextTimer,
      signalWait,
      nextSignalWait,
      signalDelivery,
      attempt,
      effect,
      effects,
      reconciliation,
      event,
      state,
      runId,
      payloadReader,
      currentRun,
    });
  }

  if (event.type === 'workflow-timer-fired') {
    return applyTimerFire({
      run,
      invocation,
      workflowCursor,
      nextInvocation,
      timer,
      nextTimer,
      signalWait,
      nextSignalWait,
      signalDelivery,
      attempt,
      effect,
      effects,
      reconciliation,
      event,
      state,
      runId,
      payloadReader,
      currentRun,
      currentTimer,
    });
  }

  if (event.type === 'workflow-signal-accepted') {
    return applySignalAcceptance({
      run,
      invocation,
      workflowCursor,
      nextInvocation,
      timer,
      nextTimer,
      signalWait,
      nextSignalWait,
      signalDelivery,
      attempt,
      effect,
      effects,
      reconciliation,
      event,
      state,
      runId,
      payloadReader,
      currentRun,
      currentSignalWait,
    });
  }

  if (
    event.type === 'workflow-cancellation-requested' &&
    !invocation &&
    (timer || signalWait)
  ) {
    return applyWaitCancellation({
      run,
      workflowCursor,
      nextInvocation,
      timer,
      nextTimer,
      signalWait,
      nextSignalWait,
      signalDelivery,
      attempt,
      effect,
      effects,
      reconciliation,
      event,
      state,
      runId,
      currentRun,
      currentTimer,
      currentSignalWait,
    });
  }

  if (
    !currentRun ||
    !currentInvocation ||
    (!attempt &&
      !reconciliation &&
      ![
        'manual-cancellation-requested',
        'workflow-cancellation-requested',
        'effect-successor-authorized',
      ].includes(event.type))
  ) {
    throw new ExecutionLedgerProjectionError(runId, 'event lacks prior state');
  }
  if (
    [
      'workflow-activity-claimed',
      'workflow-activity-started',
      'workflow-activity-succeeded',
      'workflow-activity-failed',
      'workflow-activity-cancelled',
      'workflow-activity-abandoned-before-start',
      'workflow-activity-became-uncertain',
      'workflow-activity-uncertainty-reconciled',
      'workflow-cancellation-requested',
    ].includes(event.type)
  ) {
    return applyWorkflowActivity({
      run,
      invocation,
      workflowCursor,
      nextInvocation,
      timer,
      nextTimer,
      signalWait,
      nextSignalWait,
      signalDelivery,
      attempt,
      effect,
      effects,
      reconciliation,
      event,
      state,
      runId,
      payloadReader,
      effectVerifierRegistry,
      currentRun,
      currentInvocation,
      currentAttempt,
    });
  }
  if (currentRun.trigger?.kind === 'workflow') {
    throw new ExecutionLedgerProjectionError(
      runId,
      'workflow event type is not implemented',
    );
  }
  assertRunAdvance(currentRun, run, event.sequence, runId);
  assertInvocationAdvance(currentInvocation, invocation, event.sequence, runId);
  if (
    run.updatedAt !== event.observed_at ||
    invocation.updatedAt !== event.observed_at
  ) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'event observation mismatch',
    );
  }

  if (event.type !== 'manual-cancellation-requested') {
    if (
      !hasSameCancellationRequest(currentRun, run) ||
      !hasSameCancellationRequest(currentInvocation, invocation) ||
      (currentAttempt &&
        attempt &&
        !hasSameCancellationRequest(currentAttempt, attempt))
    ) {
      throw new ExecutionLedgerProjectionError(
        runId,
        'cancellation request changed outside its decision event',
      );
    }
  }

  if (event.type === 'effect-successor-authorized') {
    return applySuccessorAuthorization({
      run,
      invocation,
      event,
      state,
      runId,
      payloadReader,
      currentRun,
      currentInvocation,
    });
  }

  if (event.type === 'manual-cancellation-requested') {
    verifyManualCancellation({
      run,
      invocation,
      attempt,
      event,
      runId,
      currentRun,
      currentInvocation,
      currentAttempt,
      currentEffectsForAttempt,
    });
  } else if (event.type === 'effect-successor-started') {
    await verifySuccessorStart({
      run,
      invocation,
      attempt,
      effect,
      event,
      state,
      runId,
      payloadReader,
      currentRun,
      currentInvocation,
      currentAttempt,
      currentEffect,
      currentEffectsForAttempt,
    });
  } else if (event.type === 'effect-successor-terminal') {
    await verifySuccessorTerminal({
      run,
      invocation,
      attempt,
      effect,
      event,
      state,
      runId,
      payloadReader,
      effectVerifierRegistry,
      currentRun,
      currentInvocation,
      currentAttempt,
      currentEffect,
    });
  } else if (event.type === 'effect-successor-interrupted') {
    verifySuccessorInterruption({
      run,
      invocation,
      attempt,
      effect,
      event,
      runId,
      currentRun,
      currentInvocation,
      currentAttempt,
      currentEffect,
      unresolvedCurrentEffects,
    });
  } else if (event.type === 'effect-successor-reconciled') {
    await verifySuccessorReconciliation({
      run,
      invocation,
      effect,
      reconciliation,
      event,
      state,
      runId,
      payloadReader,
      effectVerifierRegistry,
      currentRun,
      currentInvocation,
      currentAttempt,
      currentEffect,
    });
  } else if (event.type.startsWith('effect-')) {
    await verifyEffectTransition({
      run,
      invocation,
      attempt,
      effect,
      event,
      state,
      runId,
      payloadReader,
      effectVerifierRegistry,
      currentRun,
      currentInvocation,
      currentAttempt,
      currentEffect,
      currentEffectsForAttempt,
      unresolvedCurrentEffects,
    });
  } else if (event.type === 'uncertain-effect-reconciled') {
    await verifyEffectReconciliation({
      run,
      invocation,
      effect,
      reconciliation,
      event,
      state,
      runId,
      payloadReader,
      effectVerifierRegistry,
      currentRun,
      currentInvocation,
      currentAttempt,
      currentEffect,
    });
  } else if (event.type === 'uncertain-attempt-reconciled') {
    await verifyAttemptReconciliation({
      run,
      invocation,
      reconciliation,
      event,
      state,
      runId,
      payloadReader,
      effectVerifierRegistry,
      currentRun,
      currentInvocation,
      currentAttempt,
    });
  } else {
    await verifyAttemptTransition({
      run,
      invocation,
      attempt,
      effects,
      event,
      state,
      runId,
      payloadReader,
      effectVerifierRegistry,
      currentRun,
      currentInvocation,
      currentAttempt,
      currentEffectsForAttempt,
      unresolvedCurrentEffects,
    });
  }

  assertEventRequestDigest(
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
    undefined,
    runId,
  );

  state.run = run;
  state.invocations.set(invocation.invocationId, invocation);
  if (attempt) {
    state.attempts.set(
      attemptMapKey(attempt.invocationId, attempt.attemptId),
      attempt,
    );
  }
  if (effect) {
    state.effects.set(
      effectMapKey(effect.invocationId, effect.effectId),
      effect,
    );
  }
  for (const nextEffect of effects || []) {
    state.effects.set(
      effectMapKey(nextEffect.invocationId, nextEffect.effectId),
      nextEffect,
    );
  }
}

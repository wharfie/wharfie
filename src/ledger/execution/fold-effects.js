import {
  AttemptStatus,
  EXECUTION_LEDGER_MAX_UNRESOLVED_MANAGED_EFFECTS,
  EffectStatus,
  ExecutionLedgerProjectionError,
  InvocationStatus,
  RunStatus,
  effectVerifierKey,
  hasSameCanonicalJson,
  verifyManagedEffectOutcome,
  verifyManagedEffectReconciliationEvidence,
} from '../records/execution-ledger-contract.js';
import {
  assertAttemptAdvance,
  assertAttemptBelongsToInvocation,
  assertEffectAdvance,
  assertEffectBelongsToInvocation,
  hasExactEffectUncertaintyEventLink,
  hasSameOptionalFields,
} from './events.js';
import { assertManagedEffectSuccessorPlannedRequest } from './evidence.js';
import { assertStoppedAttemptClosureFits } from './snapshots.js';

/**
 * @param {{
 *   run: Record<string, any>,
 *   invocation: Record<string, any>,
 *   attempt: Record<string, any> | undefined,
 *   effect: Record<string, any> | undefined,
 *   event: Record<string, any>,
 *   state: import('./events.js').FoldState,
 *   runId: string,
 *   payloadReader: ReturnType<typeof import('./payloads.js').createLedgerPayloadReader>,
 *   effectVerifierRegistry: ReturnType<typeof import('../records/execution-ledger-contract.js').normalizeEffectEvidenceVerifiers>,
 *   currentRun: Record<string, any>,
 *   currentInvocation: Record<string, any>,
 *   currentAttempt: Record<string, any> | undefined,
 *   currentEffect: Record<string, any> | undefined,
 *   currentEffectsForAttempt: Map<string,Record<string, any>>,
 *   unresolvedCurrentEffects: Record<string, any>[],
 * }} input - Event and prior fold coordinates.
 * @returns {Promise<void>}
 */
export async function verifyEffectTransition({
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
}) {
  if (currentRun.trigger?.kind === 'effect-successor') {
    throw new ExecutionLedgerProjectionError(
      runId,
      'ordinary managed-effect lifecycle is not authorized for a successor',
    );
  }
  if (!attempt || !effect || !currentAttempt) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'managed-effect event lacks current attempt state',
    );
  }
  assertAttemptBelongsToInvocation(attempt, run, invocation, runId);
  assertEffectBelongsToInvocation(effect, run, invocation, runId);
  if (!effectVerifierRegistry.has(effectVerifierKey(effect.verifier))) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'managed-effect verifier is unavailable',
    );
  }
  const exactFence =
    attempt.attemptId === effect.requestedBy.attemptId &&
    attempt.generation === effect.requestedBy.generation &&
    attempt.coordinatorEpoch === effect.requestedBy.coordinatorEpoch &&
    attempt.fencingToken === effect.requestedBy.fencingToken &&
    event.fence.coordinatorEpoch === attempt.coordinatorEpoch &&
    event.fence.invocationGeneration === attempt.generation;
  const request = await payloadReader.readManagedEffectRequest(
    effect.requestRef,
  );
  if (
    !exactFence ||
    currentInvocation.generation !== currentAttempt.generation ||
    invocation.generation !== attempt.generation ||
    !hasSameCanonicalJson(
      request.requestedReplayProperties,
      effect.requestedReplayProperties,
    )
  ) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'managed-effect request or fence mismatch',
    );
  }

  if (event.type === 'effect-requested') {
    try {
      assertManagedEffectSuccessorPlannedRequest({
        run: currentRun,
        invocation: currentInvocation,
        effect,
        request,
        priorEffects: [...state.effects.values()],
      });
    } catch {
      throw new ExecutionLedgerProjectionError(
        runId,
        'effect successor requested an unauthorized effect',
      );
    }
    if (
      currentEffect ||
      unresolvedCurrentEffects.length >=
        EXECUTION_LEDGER_MAX_UNRESOLVED_MANAGED_EFFECTS ||
      currentRun.status !== RunStatus.RUNNING ||
      run.status !== RunStatus.RUNNING ||
      currentInvocation.status !== InvocationStatus.RUNNING ||
      invocation.status !== InvocationStatus.RUNNING ||
      currentAttempt.status !== AttemptStatus.STARTED ||
      attempt.status !== AttemptStatus.STARTED ||
      effect.status !== EffectStatus.PENDING ||
      effect.version !== 1 ||
      effect.lastSequence !== event.sequence ||
      effect.createdAt !== event.observed_at ||
      effect.updatedAt !== event.observed_at ||
      Object.prototype.hasOwnProperty.call(effect, 'startedBy') ||
      Object.prototype.hasOwnProperty.call(effect, 'terminal') ||
      Object.prototype.hasOwnProperty.call(effect, 'outcomeRef') ||
      Object.prototype.hasOwnProperty.call(effect, 'cancellation') ||
      Object.prototype.hasOwnProperty.call(effect, 'uncertainty') ||
      Object.prototype.hasOwnProperty.call(effect, 'reconciliation') ||
      !hasSameOptionalFields(currentInvocation, invocation, [
        'terminal',
        'uncertainty',
        'cancellationRequest',
      ]) ||
      !hasSameOptionalFields(currentAttempt, attempt, [
        'startedAt',
        'terminal',
        'evidenceRef',
        'abandonment',
        'cancellationRequest',
      ])
    ) {
      throw new ExecutionLedgerProjectionError(
        runId,
        'invalid managed-effect request',
      );
    }
    assertAttemptAdvance(currentAttempt, attempt, event, runId);
    try {
      assertStoppedAttemptClosureFits({
        run,
        invocation,
        attempt,
        effects: [...currentEffectsForAttempt.values(), effect],
        label: 'folded managed-effect request',
      });
    } catch {
      throw new ExecutionLedgerProjectionError(
        runId,
        'managed-effect request exceeds stopped-attempt closure budget',
      );
    }
  } else {
    if (!currentEffect) {
      throw new ExecutionLedgerProjectionError(
        runId,
        'managed-effect event lacks prior effect state',
      );
    }
    assertEffectAdvance(currentEffect, effect, event, runId);
    const exactStartedFence =
      effect.startedBy &&
      effect.startedBy.attemptId === attempt.attemptId &&
      effect.startedBy.generation === attempt.generation &&
      effect.startedBy.coordinatorEpoch === attempt.coordinatorEpoch &&
      effect.startedBy.fencingToken === attempt.fencingToken;

    if (event.type === 'effect-started') {
      if (
        currentRun.status !== RunStatus.RUNNING ||
        run.status !== RunStatus.RUNNING ||
        currentInvocation.status !== InvocationStatus.RUNNING ||
        invocation.status !== InvocationStatus.RUNNING ||
        currentAttempt.status !== AttemptStatus.STARTED ||
        attempt.status !== AttemptStatus.STARTED ||
        currentEffect.status !== EffectStatus.PENDING ||
        effect.status !== EffectStatus.STARTED ||
        !exactStartedFence ||
        Object.prototype.hasOwnProperty.call(effect, 'terminal') ||
        Object.prototype.hasOwnProperty.call(effect, 'outcomeRef') ||
        Object.prototype.hasOwnProperty.call(effect, 'cancellation') ||
        Object.prototype.hasOwnProperty.call(effect, 'uncertainty') ||
        Object.prototype.hasOwnProperty.call(effect, 'reconciliation') ||
        !hasSameOptionalFields(currentInvocation, invocation, [
          'terminal',
          'uncertainty',
          'cancellationRequest',
        ]) ||
        !hasSameOptionalFields(currentAttempt, attempt, [
          'startedAt',
          'terminal',
          'evidenceRef',
          'abandonment',
          'cancellationRequest',
        ])
      ) {
        throw new ExecutionLedgerProjectionError(
          runId,
          'invalid managed-effect start',
        );
      }
      assertAttemptAdvance(currentAttempt, attempt, event, runId);
      try {
        assertStoppedAttemptClosureFits({
          run,
          invocation,
          attempt,
          effects: [...currentEffectsForAttempt.values()].map((item) =>
            item.effectId === effect.effectId ? effect : item,
          ),
          label: 'folded managed-effect start',
        });
      } catch {
        throw new ExecutionLedgerProjectionError(
          runId,
          'managed-effect start exceeds stopped-attempt closure budget',
        );
      }
    } else if (
      event.type === 'effect-completed' ||
      event.type === 'effect-failed'
    ) {
      const expectedStatus =
        event.type === 'effect-completed'
          ? EffectStatus.COMPLETED
          : EffectStatus.FAILED;
      const expectedOk = event.type === 'effect-completed';
      if (
        currentRun.status !== RunStatus.RUNNING ||
        run.status !== RunStatus.RUNNING ||
        currentInvocation.status !== InvocationStatus.RUNNING ||
        invocation.status !== InvocationStatus.RUNNING ||
        currentAttempt.status !== AttemptStatus.STARTED ||
        attempt.status !== AttemptStatus.STARTED ||
        currentEffect.status !== EffectStatus.STARTED ||
        effect.status !== expectedStatus ||
        !exactStartedFence ||
        effect.terminal?.ok !== expectedOk ||
        Object.prototype.hasOwnProperty.call(effect, 'reconciliation') ||
        !hasSameOptionalFields(currentInvocation, invocation, [
          'terminal',
          'uncertainty',
          'cancellationRequest',
        ]) ||
        !hasSameOptionalFields(currentAttempt, attempt, [
          'startedAt',
          'terminal',
          'evidenceRef',
          'abandonment',
          'cancellationRequest',
        ])
      ) {
        throw new ExecutionLedgerProjectionError(
          runId,
          'invalid managed-effect outcome',
        );
      }
      const outcome = await payloadReader.readManagedEffectOutcome(
        effect.outcomeRef,
      );
      try {
        verifyManagedEffectOutcome(
          effectVerifierRegistry,
          effect,
          request,
          outcome,
          'persisted managed-effect outcome',
        );
      } catch {
        throw new ExecutionLedgerProjectionError(
          runId,
          'managed-effect outcome evidence is invalid',
        );
      }
      if (outcome.ok !== expectedOk) {
        throw new ExecutionLedgerProjectionError(
          runId,
          'managed-effect outcome status mismatch',
        );
      }
      assertAttemptAdvance(currentAttempt, attempt, event, runId);
    } else if (event.type === 'effect-became-uncertain') {
      if (
        currentRun.status !== RunStatus.RUNNING ||
        run.status !== RunStatus.BLOCKED ||
        currentInvocation.status !== InvocationStatus.RUNNING ||
        invocation.status !== InvocationStatus.UNCERTAIN ||
        currentAttempt.status !== AttemptStatus.STARTED ||
        attempt.status !== AttemptStatus.ABANDONED ||
        attempt.startedAt !== currentAttempt.startedAt ||
        currentEffect.status !== EffectStatus.STARTED ||
        effect.status !== EffectStatus.UNCERTAIN ||
        !exactStartedFence ||
        !hasSameCanonicalJson(effect.uncertainty, attempt.abandonment) ||
        !hasSameCanonicalJson(effect.uncertainty, invocation.uncertainty) ||
        Object.prototype.hasOwnProperty.call(effect, 'terminal') ||
        Object.prototype.hasOwnProperty.call(effect, 'outcomeRef') ||
        Object.prototype.hasOwnProperty.call(effect, 'cancellation') ||
        Object.prototype.hasOwnProperty.call(effect, 'reconciliation') ||
        unresolvedCurrentEffects.length !== 1 ||
        unresolvedCurrentEffects[0].effectId !== currentEffect.effectId
      ) {
        throw new ExecutionLedgerProjectionError(
          runId,
          'invalid uncertain managed effect',
        );
      }
      assertAttemptAdvance(currentAttempt, attempt, event, runId);
    }
  }
}

/**
 * @param {{
 *   run: Record<string, any>,
 *   invocation: Record<string, any>,
 *   effect: Record<string, any> | undefined,
 *   reconciliation: Record<string, any> | undefined,
 *   event: Record<string, any>,
 *   state: import('./events.js').FoldState,
 *   runId: string,
 *   payloadReader: ReturnType<typeof import('./payloads.js').createLedgerPayloadReader>,
 *   effectVerifierRegistry: ReturnType<typeof import('../records/execution-ledger-contract.js').normalizeEffectEvidenceVerifiers>,
 *   currentRun: Record<string, any>,
 *   currentInvocation: Record<string, any>,
 *   currentAttempt: Record<string, any> | undefined,
 *   currentEffect: Record<string, any> | undefined,
 * }} input - Event and prior fold coordinates.
 * @returns {Promise<void>}
 */
export async function verifyEffectReconciliation({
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
}) {
  if (currentRun.trigger?.kind === 'effect-successor') {
    throw new ExecutionLedgerProjectionError(
      runId,
      'ordinary managed-effect reconciliation is not authorized for a successor',
    );
  }
  if (!reconciliation || !currentAttempt || !currentEffect || !effect) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'effect reconciliation lacks retained state',
    );
  }
  const uncertaintyBySequence = state.eventsBySequence.get(
    reconciliation.uncertaintySequence,
  );
  const uncertaintyById = state.eventsById.get(
    reconciliation.uncertaintyEventId,
  );
  assertEffectBelongsToInvocation(effect, run, invocation, runId);
  assertEffectAdvance(currentEffect, effect, event, runId);
  const request = await payloadReader.readManagedEffectRequest(
    effect.requestRef,
  );
  if (
    !uncertaintyBySequence ||
    uncertaintyBySequence !== uncertaintyById ||
    currentRun.status !== RunStatus.BLOCKED ||
    run.status !== RunStatus.BLOCKED ||
    currentInvocation.status !== InvocationStatus.UNCERTAIN ||
    invocation.status !== InvocationStatus.UNCERTAIN ||
    invocation.generation !== currentInvocation.generation ||
    currentAttempt.status !== AttemptStatus.ABANDONED ||
    currentEffect.status !== EffectStatus.UNCERTAIN ||
    effect.status !== reconciliation.resolutionStatus ||
    reconciliation.invocationId !== invocation.invocationId ||
    reconciliation.attemptId !== currentAttempt.attemptId ||
    reconciliation.effectId !== effect.effectId ||
    reconciliation.generation !== currentAttempt.generation ||
    reconciliation.coordinatorEpoch !== currentAttempt.coordinatorEpoch ||
    reconciliation.fencingToken !== currentAttempt.fencingToken ||
    event.fence.coordinatorEpoch !== reconciliation.coordinatorEpoch ||
    event.fence.invocationGeneration !== reconciliation.generation ||
    !hasExactEffectUncertaintyEventLink({
      run: currentRun,
      invocation: currentInvocation,
      attempt: currentAttempt,
      effect: currentEffect,
      reconciliation,
      uncertaintyEvent: uncertaintyBySequence,
      runId,
    }) ||
    !hasSameCanonicalJson(effect.reconciliation, reconciliation) ||
    !hasSameOptionalFields(currentInvocation, invocation, [
      'terminal',
      'uncertainty',
      'cancellationRequest',
    ]) ||
    !hasSameOptionalFields(currentEffect, effect, ['startedBy'])
  ) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'invalid uncertain managed-effect reconciliation',
    );
  }
  if (reconciliation.resolutionStatus === EffectStatus.NOT_APPLIED) {
    const evidence =
      await payloadReader.readManagedEffectReconciliationEvidence(
        reconciliation.evidenceRef,
      );
    try {
      verifyManagedEffectReconciliationEvidence(
        effectVerifierRegistry,
        effect,
        request,
        reconciliation.verifier,
        evidence,
        'persisted managed-effect reconciliation evidence',
      );
    } catch {
      throw new ExecutionLedgerProjectionError(
        runId,
        'managed-effect reconciliation evidence is invalid',
      );
    }
  } else {
    if (
      !hasSameCanonicalJson(reconciliation.verifier, effect.verifier) ||
      !hasSameCanonicalJson(reconciliation.evidenceRef, effect.outcomeRef)
    ) {
      throw new ExecutionLedgerProjectionError(
        runId,
        'managed-effect reconciled outcome authority mismatch',
      );
    }
    const outcome = await payloadReader.readManagedEffectOutcome(
      reconciliation.evidenceRef,
    );
    try {
      verifyManagedEffectOutcome(
        effectVerifierRegistry,
        effect,
        request,
        outcome,
        'persisted reconciled managed-effect outcome',
      );
    } catch {
      throw new ExecutionLedgerProjectionError(
        runId,
        'reconciled managed-effect outcome evidence is invalid',
      );
    }
    if (
      (reconciliation.resolutionStatus === EffectStatus.COMPLETED) !==
      (outcome.ok === true)
    ) {
      throw new ExecutionLedgerProjectionError(
        runId,
        'reconciled managed-effect outcome status mismatch',
      );
    }
  }
}

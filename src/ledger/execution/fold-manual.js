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
} from '../records/execution-ledger-contract.js';
import {
  assertAttemptAdvance,
  assertAttemptBelongsToInvocation,
  assertEffectAdvance,
  assertEffectBelongsToInvocation,
  hasExactUncertaintyEventLink,
  hasSameOptionalFields,
} from './events.js';
import {
  assertAttemptEvidenceMatchesManagedEffects,
  assertManagedEffectSuccessorTerminal,
  assertSupportedManualTerminal,
  createAttemptId,
  createLedgerAttemptStart,
  pendingEffectCancellation,
  statusesForTerminal,
  validateLedgerAttemptEvidence,
} from './evidence.js';
import {
  SUPPORTED_MANUAL_TERMINAL_TYPES,
  assertStoppedAttemptClosureFits,
  attemptMapKey,
  createTerminalSummary,
} from './snapshots.js';

/**
 * @param {{
 *   run: Record<string, any>,
 *   invocation: Record<string, any>,
 *   attempt: Record<string, any> | undefined,
 *   event: Record<string, any>,
 *   runId: string,
 *   currentRun: Record<string, any>,
 *   currentInvocation: Record<string, any>,
 *   currentAttempt: Record<string, any> | undefined,
 *   currentEffectsForAttempt: Map<string,Record<string, any>>,
 * }} input - Event and prior fold coordinates.
 * @returns {void}
 */
export function verifyManualCancellation({
  run,
  invocation,
  attempt,
  event,
  runId,
  currentRun,
  currentInvocation,
  currentAttempt,
  currentEffectsForAttempt,
}) {
  if (currentRun.trigger?.kind === 'effect-successor') {
    throw new ExecutionLedgerProjectionError(
      runId,
      'effect successor cancellation is not authorized',
    );
  }
  const cancellationRequest = run.cancellationRequest;
  const matchingRequest =
    cancellationRequest &&
    cancellationRequest.transitionId === event.transition_id &&
    cancellationRequest.requestedAt === event.observed_at &&
    hasSameCanonicalJson(cancellationRequest.actor, event.actor) &&
    hasSameCanonicalJson(invocation.cancellationRequest, cancellationRequest) &&
    (!attempt ||
      hasSameCanonicalJson(attempt.cancellationRequest, cancellationRequest));
  const hadRequest =
    Object.prototype.hasOwnProperty.call(currentRun, 'cancellationRequest') ||
    Object.prototype.hasOwnProperty.call(
      currentInvocation,
      'cancellationRequest',
    ) ||
    Boolean(
      currentAttempt &&
      Object.prototype.hasOwnProperty.call(
        currentAttempt,
        'cancellationRequest',
      ),
    );
  const cancelsRunnable =
    currentRun.status === RunStatus.RUNNING &&
    currentInvocation.status === InvocationStatus.RUNNABLE &&
    run.status === RunStatus.CANCELLED &&
    invocation.status === InvocationStatus.CANCELLED &&
    (currentInvocation.generation === 0
      ? !attempt
      : currentAttempt?.status === AttemptStatus.ABANDONED &&
        attempt?.status === AttemptStatus.ABANDONED);
  const cancelsClaimed =
    currentRun.status === RunStatus.RUNNING &&
    currentInvocation.status === InvocationStatus.RUNNING &&
    currentAttempt?.status === AttemptStatus.CLAIMED &&
    run.status === RunStatus.CANCELLED &&
    invocation.status === InvocationStatus.CANCELLED &&
    attempt?.status === AttemptStatus.CANCELLED;
  const requestsStarted =
    currentRun.status === RunStatus.RUNNING &&
    currentInvocation.status === InvocationStatus.RUNNING &&
    currentAttempt?.status === AttemptStatus.STARTED &&
    run.status === RunStatus.RUNNING &&
    invocation.status === InvocationStatus.RUNNING &&
    attempt?.status === AttemptStatus.STARTED;
  if (
    !matchingRequest ||
    hadRequest ||
    !hasSameOptionalFields(currentInvocation, invocation, [
      'terminal',
      'uncertainty',
    ]) ||
    invocation.generation !== currentInvocation.generation ||
    event.fence.invocationGeneration !== currentInvocation.generation ||
    (!attempt && event.fence.coordinatorEpoch !== 0) ||
    (!cancelsRunnable && !cancelsClaimed && !requestsStarted)
  ) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'invalid manual cancellation request',
    );
  }
  if (attempt) {
    if (!currentAttempt) {
      throw new ExecutionLedgerProjectionError(
        runId,
        'cancellation attempt lacks prior state',
      );
    }
    if (
      !hasSameOptionalFields(currentAttempt, attempt, [
        'startedAt',
        'terminal',
        'evidenceRef',
        'abandonment',
      ])
    ) {
      throw new ExecutionLedgerProjectionError(
        runId,
        'cancellation rewrote attempt lifecycle evidence',
      );
    }
    assertAttemptBelongsToInvocation(attempt, run, invocation, runId);
    assertAttemptAdvance(currentAttempt, attempt, event, runId);
    if (requestsStarted) {
      try {
        assertStoppedAttemptClosureFits({
          run,
          invocation,
          attempt,
          effects: [...currentEffectsForAttempt.values()],
          label: 'folded manual cancellation',
        });
      } catch {
        throw new ExecutionLedgerProjectionError(
          runId,
          'manual cancellation exceeds stopped-attempt closure budget',
        );
      }
    }
  }
}

/**
 * @param {{
 *   run: Record<string, any>,
 *   invocation: Record<string, any>,
 *   reconciliation: Record<string, any> | undefined,
 *   event: Record<string, any>,
 *   state: import('./events.js').FoldState,
 *   runId: string,
 *   payloadReader: ReturnType<typeof import('./payloads.js').createLedgerPayloadReader>,
 *   effectVerifierRegistry: ReturnType<typeof import('../records/execution-ledger-contract.js').normalizeEffectEvidenceVerifiers>,
 *   currentRun: Record<string, any>,
 *   currentInvocation: Record<string, any>,
 *   currentAttempt: Record<string, any> | undefined,
 * }} input - Event and prior fold coordinates.
 * @returns {Promise<void>}
 */
export async function verifyAttemptReconciliation({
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
}) {
  if (currentRun.trigger?.kind === 'effect-successor') {
    throw new ExecutionLedgerProjectionError(
      runId,
      'ordinary attempt reconciliation is not authorized for a successor',
    );
  }
  if (!reconciliation || !currentAttempt) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'reconciliation lacks retained attempt state',
    );
  }
  const uncertaintyBySequence = state.eventsBySequence.get(
    reconciliation.uncertaintySequence,
  );
  const uncertaintyById = state.eventsById.get(
    reconciliation.uncertaintyEventId,
  );
  const terminal = reconciliation.terminal;
  const statuses = statusesForTerminal(terminal);
  const verifiedEvidence = validateLedgerAttemptEvidence(
    await payloadReader.readEvidence(reconciliation.evidenceRef),
    await createLedgerAttemptStart(
      currentRun,
      currentInvocation,
      currentAttempt,
      payloadReader,
    ),
    'persisted uncertain-attempt reconciliation evidence',
  );
  await assertAttemptEvidenceMatchesManagedEffects(
    verifiedEvidence.evidence,
    currentAttempt,
    state,
    payloadReader,
    effectVerifierRegistry,
    runId,
  );
  try {
    await assertManagedEffectSuccessorTerminal({
      run: currentRun,
      invocation: currentInvocation,
      terminal: verifiedEvidence.terminal,
      effects: state.effects,
      payloadReader,
    });
  } catch {
    throw new ExecutionLedgerProjectionError(
      runId,
      'invalid reconciled effect successor terminal',
    );
  }
  try {
    assertSupportedManualTerminal(
      verifiedEvidence.terminal,
      verifiedEvidence.evidence,
      currentRun.cancellationRequest,
      'persisted uncertain-attempt reconciliation',
    );
  } catch {
    throw new ExecutionLedgerProjectionError(
      runId,
      'unsupported or unauthorized uncertain-attempt reconciliation terminal',
    );
  }
  if (
    !uncertaintyBySequence ||
    uncertaintyBySequence !== uncertaintyById ||
    currentRun.status !== RunStatus.BLOCKED ||
    currentInvocation.status !== InvocationStatus.UNCERTAIN ||
    currentInvocation.invocationId !== reconciliation.invocationId ||
    currentInvocation.generation !== reconciliation.generation ||
    currentAttempt.status !== AttemptStatus.ABANDONED ||
    currentAttempt.invocationId !== reconciliation.invocationId ||
    currentAttempt.attemptId !== reconciliation.attemptId ||
    currentAttempt.generation !== reconciliation.generation ||
    currentAttempt.coordinatorEpoch !== reconciliation.coordinatorEpoch ||
    currentAttempt.fencingToken !== reconciliation.fencingToken ||
    event.fence.coordinatorEpoch !== reconciliation.coordinatorEpoch ||
    event.fence.invocationGeneration !== reconciliation.generation ||
    !hasExactUncertaintyEventLink({
      run: currentRun,
      invocation: currentInvocation,
      attempt: currentAttempt,
      reconciliation,
      uncertaintyEvent: uncertaintyBySequence,
      runId,
    }) ||
    run.status !== statuses.run ||
    invocation.status !== statuses.invocation ||
    invocation.generation !== currentInvocation.generation ||
    terminal.attemptId !== currentAttempt.attemptId ||
    !hasSameCanonicalJson(
      createTerminalSummary(verifiedEvidence.terminal),
      terminal,
    ) ||
    !hasSameCanonicalJson(invocation.terminal, terminal) ||
    Object.prototype.hasOwnProperty.call(invocation, 'uncertainty') ||
    !hasSameOptionalFields(currentInvocation, invocation, [
      'cancellationRequest',
    ])
  ) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'invalid uncertain-attempt reconciliation',
    );
  }
}

/**
 * @param {{
 *   run: Record<string, any>,
 *   invocation: Record<string, any>,
 *   attempt: Record<string, any> | undefined,
 *   effects: Record<string, any>[] | undefined,
 *   event: Record<string, any>,
 *   state: import('./events.js').FoldState,
 *   runId: string,
 *   payloadReader: ReturnType<typeof import('./payloads.js').createLedgerPayloadReader>,
 *   effectVerifierRegistry: ReturnType<typeof import('../records/execution-ledger-contract.js').normalizeEffectEvidenceVerifiers>,
 *   currentRun: Record<string, any>,
 *   currentInvocation: Record<string, any>,
 *   currentAttempt: Record<string, any> | undefined,
 *   currentEffectsForAttempt: Map<string,Record<string, any>>,
 *   unresolvedCurrentEffects: Record<string, any>[],
 * }} input - Event and prior fold coordinates.
 * @returns {Promise<void>}
 */
export async function verifyAttemptTransition({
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
}) {
  if (currentRun.trigger?.kind === 'effect-successor') {
    throw new ExecutionLedgerProjectionError(
      runId,
      'ordinary attempt lifecycle is not authorized for a successor',
    );
  }
  if (!attempt) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'attempt event lacks an attempt snapshot',
    );
  }
  if (event.type === 'attempt-claimed') {
    assertAttemptBelongsToInvocation(attempt, run, invocation, runId);
    if (
      currentRun.status !== RunStatus.RUNNING ||
      run.status !== RunStatus.RUNNING ||
      currentInvocation.status !== InvocationStatus.RUNNABLE ||
      state.attempts.has(
        attemptMapKey(attempt.invocationId, attempt.attemptId),
      ) ||
      attempt.status !== AttemptStatus.CLAIMED ||
      attempt.generation !== currentInvocation.generation + 1 ||
      invocation.status !== InvocationStatus.RUNNING ||
      invocation.generation !== attempt.generation ||
      attempt.version !== 1 ||
      attempt.lastSequence !== event.sequence ||
      attempt.attemptId !==
        createAttemptId(runId, invocation.invocationId, attempt.generation) ||
      attempt.claimedAt !== event.observed_at ||
      attempt.updatedAt !== event.observed_at ||
      Object.prototype.hasOwnProperty.call(attempt, 'startedAt') ||
      Object.prototype.hasOwnProperty.call(attempt, 'terminal') ||
      Object.prototype.hasOwnProperty.call(attempt, 'evidenceRef') ||
      Object.prototype.hasOwnProperty.call(attempt, 'abandonment') ||
      event.fence.coordinatorEpoch !== attempt.coordinatorEpoch ||
      event.fence.invocationGeneration !== attempt.generation
    ) {
      throw new ExecutionLedgerProjectionError(runId, 'invalid attempt claim');
    }
  } else if (event.type === 'attempt-started') {
    if (
      currentRun.status !== RunStatus.RUNNING ||
      run.status !== RunStatus.RUNNING ||
      currentInvocation.status !== InvocationStatus.RUNNING ||
      !currentAttempt ||
      currentAttempt.status !== AttemptStatus.CLAIMED ||
      attempt.status !== AttemptStatus.STARTED ||
      attempt.generation !== currentInvocation.generation ||
      Object.prototype.hasOwnProperty.call(currentAttempt, 'startedAt') ||
      attempt.startedAt !== event.observed_at ||
      Object.prototype.hasOwnProperty.call(attempt, 'terminal') ||
      Object.prototype.hasOwnProperty.call(attempt, 'evidenceRef') ||
      Object.prototype.hasOwnProperty.call(attempt, 'abandonment') ||
      invocation.status !== InvocationStatus.RUNNING ||
      invocation.generation !== currentInvocation.generation
    ) {
      throw new ExecutionLedgerProjectionError(runId, 'invalid attempt start');
    }
    assertAttemptAdvance(currentAttempt, attempt, event, runId);
  } else if (event.type === 'attempt-terminal') {
    const terminal = attempt.terminal;
    if (!SUPPORTED_MANUAL_TERMINAL_TYPES.has(terminal.type)) {
      throw new ExecutionLedgerProjectionError(
        runId,
        'unsupported manual terminal type',
      );
    }
    const statuses = statusesForTerminal(terminal);
    const verifiedEvidence = validateLedgerAttemptEvidence(
      await payloadReader.readEvidence(attempt.evidenceRef),
      await createLedgerAttemptStart(run, invocation, attempt, payloadReader),
      'persisted attempt evidence',
    );
    try {
      assertSupportedManualTerminal(
        verifiedEvidence.terminal,
        verifiedEvidence.evidence,
        run.cancellationRequest,
        'persisted attempt terminal',
      );
    } catch {
      throw new ExecutionLedgerProjectionError(
        runId,
        'unsupported or unauthorized manual terminal type',
      );
    }
    const settlement = pendingEffectCancellation(
      state.effects,
      attempt,
      verifiedEvidence.terminal,
      event.sequence,
      event.observed_at,
    );
    await assertAttemptEvidenceMatchesManagedEffects(
      verifiedEvidence.evidence,
      attempt,
      settlement,
      payloadReader,
      effectVerifierRegistry,
      runId,
    );
    try {
      await assertManagedEffectSuccessorTerminal({
        run: currentRun,
        invocation: currentInvocation,
        terminal: verifiedEvidence.terminal,
        effects: settlement.effects,
        payloadReader,
      });
    } catch {
      throw new ExecutionLedgerProjectionError(
        runId,
        'invalid effect successor terminal',
      );
    }
    if (
      currentRun.status !== RunStatus.RUNNING ||
      currentInvocation.status !== InvocationStatus.RUNNING ||
      !currentAttempt ||
      currentAttempt.status !== AttemptStatus.STARTED ||
      attempt.status !== statuses.attempt ||
      attempt.generation !== currentInvocation.generation ||
      invocation.status !== statuses.invocation ||
      invocation.generation !== currentInvocation.generation ||
      run.status !== statuses.run ||
      attempt.startedAt !== currentAttempt.startedAt ||
      terminal.attemptId !== attempt.attemptId ||
      !hasSameCanonicalJson(
        createTerminalSummary(verifiedEvidence.terminal),
        terminal,
      ) ||
      !hasSameCanonicalJson(invocation.terminal, terminal)
    ) {
      throw new ExecutionLedgerProjectionError(
        runId,
        'invalid attempt terminal',
      );
    }
    assertAttemptAdvance(currentAttempt, attempt, event, runId);
    state.effects = settlement.effects;
  } else if (event.type === 'attempt-abandoned-before-start') {
    if (
      currentRun.status !== RunStatus.RUNNING ||
      currentInvocation.status !== InvocationStatus.RUNNING ||
      !currentAttempt ||
      currentAttempt.status !== AttemptStatus.CLAIMED ||
      attempt.status !== AttemptStatus.ABANDONED ||
      attempt.generation !== currentInvocation.generation ||
      Object.prototype.hasOwnProperty.call(currentAttempt, 'startedAt') ||
      Object.prototype.hasOwnProperty.call(attempt, 'startedAt') ||
      Object.prototype.hasOwnProperty.call(attempt, 'terminal') ||
      Object.prototype.hasOwnProperty.call(attempt, 'evidenceRef') ||
      !Object.prototype.hasOwnProperty.call(attempt, 'abandonment') ||
      invocation.status !== InvocationStatus.RUNNABLE ||
      invocation.generation !== currentInvocation.generation ||
      run.status !== RunStatus.RUNNING
    ) {
      throw new ExecutionLedgerProjectionError(
        runId,
        'invalid pre-start abandonment',
      );
    }
    assertAttemptAdvance(currentAttempt, attempt, event, runId);
  } else if (event.type === 'attempt-became-uncertain') {
    const nextEffects = effects || [];
    const activeEffectIds = unresolvedCurrentEffects.map(
      (item) => item.effectId,
    );
    const nextEffectIds = nextEffects.map((item) => item.effectId);
    if (
      currentRun.status !== RunStatus.RUNNING ||
      currentInvocation.status !== InvocationStatus.RUNNING ||
      !currentAttempt ||
      currentAttempt.status !== AttemptStatus.STARTED ||
      attempt.status !== AttemptStatus.ABANDONED ||
      attempt.generation !== currentInvocation.generation ||
      attempt.startedAt !== currentAttempt.startedAt ||
      Object.prototype.hasOwnProperty.call(attempt, 'terminal') ||
      Object.prototype.hasOwnProperty.call(attempt, 'evidenceRef') ||
      !Object.prototype.hasOwnProperty.call(attempt, 'abandonment') ||
      invocation.status !== InvocationStatus.UNCERTAIN ||
      invocation.generation !== currentInvocation.generation ||
      !hasSameCanonicalJson(invocation.uncertainty, attempt.abandonment) ||
      run.status !== RunStatus.BLOCKED ||
      unresolvedCurrentEffects.length >
        EXECUTION_LEDGER_MAX_UNRESOLVED_MANAGED_EFFECTS ||
      !hasSameCanonicalJson(activeEffectIds, nextEffectIds)
    ) {
      throw new ExecutionLedgerProjectionError(
        runId,
        'invalid uncertain abandonment',
      );
    }
    assertAttemptAdvance(currentAttempt, attempt, event, runId);
    for (const nextEffect of nextEffects) {
      const priorEffect = currentEffectsForAttempt.get(nextEffect.effectId);
      if (!priorEffect) {
        throw new ExecutionLedgerProjectionError(
          runId,
          'attempt uncertainty effect lacks prior state',
        );
      }
      assertEffectBelongsToInvocation(nextEffect, run, invocation, runId);
      assertEffectAdvance(priorEffect, nextEffect, event, runId);
      if (Object.prototype.hasOwnProperty.call(nextEffect, 'reconciliation')) {
        throw new ExecutionLedgerProjectionError(
          runId,
          'stopped managed-effect settlement manufactured reconciliation',
        );
      }
      if (!effectVerifierRegistry.has(effectVerifierKey(nextEffect.verifier))) {
        throw new ExecutionLedgerProjectionError(
          runId,
          'managed-effect verifier is unavailable',
        );
      }
      const exactRequestedFence =
        nextEffect.requestedBy.attemptId === attempt.attemptId &&
        nextEffect.requestedBy.generation === attempt.generation &&
        nextEffect.requestedBy.coordinatorEpoch === attempt.coordinatorEpoch &&
        nextEffect.requestedBy.fencingToken === attempt.fencingToken;
      const request = await payloadReader.readManagedEffectRequest(
        nextEffect.requestRef,
      );
      if (
        !exactRequestedFence ||
        !hasSameCanonicalJson(
          request.requestedReplayProperties,
          nextEffect.requestedReplayProperties,
        )
      ) {
        throw new ExecutionLedgerProjectionError(
          runId,
          'managed-effect request or fence mismatch',
        );
      }
      if (priorEffect.status === EffectStatus.PENDING) {
        if (
          nextEffect.status !== EffectStatus.CANCELLED ||
          !Object.prototype.hasOwnProperty.call(nextEffect, 'cancellation')
        ) {
          throw new ExecutionLedgerProjectionError(
            runId,
            'invalid pre-start managed-effect cancellation',
          );
        }
        continue;
      }
      const exactStartedFence =
        nextEffect.startedBy?.attemptId === attempt.attemptId &&
        nextEffect.startedBy?.generation === attempt.generation &&
        nextEffect.startedBy?.coordinatorEpoch === attempt.coordinatorEpoch &&
        nextEffect.startedBy?.fencingToken === attempt.fencingToken;
      if (priorEffect.status !== EffectStatus.STARTED || !exactStartedFence) {
        throw new ExecutionLedgerProjectionError(
          runId,
          'invalid stopped managed-effect settlement source',
        );
      }
      if (
        [EffectStatus.COMPLETED, EffectStatus.FAILED].includes(
          nextEffect.status,
        )
      ) {
        const outcome = await payloadReader.readManagedEffectOutcome(
          nextEffect.outcomeRef,
        );
        try {
          verifyManagedEffectOutcome(
            effectVerifierRegistry,
            nextEffect,
            request,
            outcome,
            'persisted recovered managed-effect outcome',
          );
        } catch {
          throw new ExecutionLedgerProjectionError(
            runId,
            'recovered managed-effect outcome evidence is invalid',
          );
        }
        if (
          (nextEffect.status === EffectStatus.COMPLETED) !==
          (outcome.ok === true)
        ) {
          throw new ExecutionLedgerProjectionError(
            runId,
            'recovered managed-effect outcome status mismatch',
          );
        }
      } else if (nextEffect.status !== EffectStatus.UNCERTAIN) {
        throw new ExecutionLedgerProjectionError(
          runId,
          'invalid stopped managed-effect disposition',
        );
      }
    }
  }
}

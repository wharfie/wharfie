import { cloneJsonObject } from '../../contracts/json-value.js';
import {
  AttemptStatus,
  EffectStatus,
  ExecutionLedgerProjectionError,
  InvocationStatus,
  RunStatus,
  hasSameCanonicalJson,
  verifyManagedEffectOutcome,
  verifyManagedEffectReconciliationEvidence,
} from '../records/execution-ledger-contract.js';
import {
  assertInitialManagedEffectSuccessorRetryEligible,
  assertManagedEffectSuccessorAuthorizationDerived,
  createManagedEffectSuccessorRequestDigest,
  normalizeManagedEffectSuccessorAuthorization,
} from '../records/managed-effect-successor-contract.js';
import { assertEventRequestDigest } from './digests.js';
import {
  assertAttemptAdvance,
  assertAttemptBelongsToInvocation,
  assertEffectAdvance,
  assertEffectBelongsToInvocation,
  classifyNotAppliedManagedEffectSuccessorSource,
  eventSnapshots,
  hasExactEffectUncertaintyEventLink,
  hasSameOptionalFields,
} from './events.js';
import {
  assertAttemptEvidenceMatchesManagedEffects,
  assertManagedEffectSuccessorPlannedRequest,
  assertManagedEffectSuccessorTerminal,
  createAttemptId,
  createLedgerAttemptStart,
  statusesForTerminal,
  validateLedgerAttemptEvidence,
} from './evidence.js';
import {
  assertStoppedAttemptClosureFits,
  attemptMapKey,
  createTerminalSummary,
  effectMapKey,
} from './snapshots.js';

/**
 * @param {{
 *   run: Record<string, any>,
 *   invocation: Record<string, any>,
 *   event: Record<string, any>,
 *   state: import('./events.js').FoldState,
 *   runId: string,
 *   payloadReader: ReturnType<typeof import('./payloads.js').createLedgerPayloadReader>,
 *   currentRun: Record<string, any>,
 *   currentInvocation: Record<string, any>,
 * }} input - Event and prior fold coordinates.
 * @returns {Promise<void>}
 */
export async function applySuccessorAuthorization({
  run,
  invocation,
  event,
  state,
  runId,
  payloadReader,
  currentRun,
  currentInvocation,
}) {
  const authorization = normalizeManagedEffectSuccessorAuthorization(
    event.payload.authorization,
  );
  const sourceEffect = state.effects.get(
    effectMapKey(
      authorization.source.invocationId,
      authorization.source.effectId,
    ),
  );
  const sourceAttempt = state.attempts.get(
    attemptMapKey(
      authorization.source.invocationId,
      authorization.source.attemptId,
    ),
  );
  const uncertaintyEvent = state.eventsById.get(
    authorization.source.uncertaintyEventId,
  );
  const reconciliationEvent = state.eventsById.get(
    authorization.source.reconciliationEventId,
  );
  const priorSlot = [...state.eventsBySequence.values()].find(
    (candidate) =>
      candidate.type === 'effect-successor-authorized' &&
      normalizeManagedEffectSuccessorAuthorization(
        candidate.payload.authorization,
      ).slotId === authorization.slotId,
  );
  const sourceRequest = sourceEffect
    ? await payloadReader.readManagedEffectRequest(sourceEffect.requestRef)
    : undefined;
  let derivedAuthorization;
  try {
    if (sourceEffect && sourceRequest) {
      assertInitialManagedEffectSuccessorRetryEligible({
        effect: sourceEffect,
        request: sourceRequest,
      });
      derivedAuthorization = assertManagedEffectSuccessorAuthorizationDerived({
        appId: currentRun.appId,
        revisionId: currentRun.revisionId,
        request: sourceRequest,
        authorization,
      });
    }
  } catch {
    throw new ExecutionLedgerProjectionError(
      runId,
      'effect successor policy or derivation mismatch',
    );
  }
  const expectedRun = {
    ...cloneJsonObject(currentRun, 'current successor source run'),
    version: currentRun.version + 1,
    lastSequence: event.sequence,
    updatedAt: event.observed_at,
  };
  const expectedInvocation = {
    ...cloneJsonObject(
      currentInvocation,
      'current successor source invocation',
    ),
    version: currentInvocation.version + 1,
    lastSequence: event.sequence,
    updatedAt: event.observed_at,
  };
  const reconciliationSnapshots = reconciliationEvent
    ? eventSnapshots(reconciliationEvent, runId)
    : undefined;
  const sourceFamily = classifyNotAppliedManagedEffectSuccessorSource({
    run: currentRun,
    invocation: currentInvocation,
    attempt: sourceAttempt,
    effect: sourceEffect,
    uncertaintyEvent,
    reconciliationEvent,
    runId,
  });
  if (
    priorSlot ||
    !sourceFamily ||
    authorization.source.runId !== runId ||
    authorization.source.invocationId !== currentInvocation.invocationId ||
    authorization.target.runId === runId ||
    authorization.target.revisionId !== currentRun.revisionId ||
    !sourceEffect ||
    sourceEffect.status !== EffectStatus.NOT_APPLIED ||
    !sourceEffect.reconciliation ||
    sourceEffect.reconciliation.resolutionStatus !== EffectStatus.NOT_APPLIED ||
    sourceEffect.reconciliation.reconciliationId !==
      authorization.source.reconciliationId ||
    sourceEffect.reconciliation.uncertaintyEventId !==
      authorization.source.uncertaintyEventId ||
    sourceEffect.reconciliation.uncertaintySequence !==
      authorization.source.uncertaintySequence ||
    sourceEffect.requestedBy.attemptId !== authorization.source.attemptId ||
    !sourceAttempt ||
    sourceAttempt.status !== AttemptStatus.ABANDONED ||
    !uncertaintyEvent ||
    uncertaintyEvent.sequence !== authorization.source.uncertaintySequence ||
    !reconciliationEvent ||
    !['uncertain-effect-reconciled', 'effect-successor-reconciled'].includes(
      reconciliationEvent.type,
    ) ||
    reconciliationEvent.sequence !==
      authorization.source.reconciliationSequence ||
    reconciliationSnapshots?.effect?.effectId !== sourceEffect.effectId ||
    reconciliationSnapshots?.reconciliation?.reconciliationId !==
      authorization.source.reconciliationId ||
    !hasSameCanonicalJson(
      sourceEffect.adapter,
      authorization.contract.adapter,
    ) ||
    !hasSameCanonicalJson(
      sourceEffect.destination,
      authorization.contract.destination,
    ) ||
    !hasSameCanonicalJson(
      sourceEffect.verifier,
      authorization.contract.verifier,
    ) ||
    !hasSameCanonicalJson(
      sourceEffect.substantiatedReplayProperties,
      authorization.contract.substantiatedReplayProperties,
    ) ||
    !sourceRequest ||
    !derivedAuthorization ||
    !hasSameCanonicalJson(derivedAuthorization, authorization) ||
    createManagedEffectSuccessorRequestDigest(sourceRequest) !==
      authorization.target.requestDigest ||
    !hasSameCanonicalJson(run, expectedRun) ||
    !hasSameCanonicalJson(invocation, expectedInvocation) ||
    event.fence.coordinatorEpoch !== 0 ||
    event.fence.invocationGeneration !== currentInvocation.generation
  ) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'invalid effect successor authorization',
    );
  }
  assertEventRequestDigest(
    event,
    currentRun,
    currentInvocation,
    undefined,
    undefined,
    new Map(),
    run,
    invocation,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    runId,
  );
  state.run = run;
  state.invocations.set(invocation.invocationId, invocation);
}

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
 *   currentRun: Record<string, any>,
 *   currentInvocation: Record<string, any>,
 *   currentAttempt: Record<string, any> | undefined,
 *   currentEffect: Record<string, any> | undefined,
 *   currentEffectsForAttempt: Map<string,Record<string, any>>,
 * }} input - Event and prior fold coordinates.
 * @returns {Promise<void>}
 */
export async function verifySuccessorStart({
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
}) {
  if (!attempt || !effect) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'effect successor start lacks attempt or effect state',
    );
  }
  const authorization = normalizeManagedEffectSuccessorAuthorization(
    currentRun.trigger,
  );
  const request = await payloadReader.readManagedEffectRequest(
    effect.requestRef,
  );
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
      'effect successor start does not match its retained authority',
    );
  }
  const exactFence =
    attempt.attemptId === effect.requestedBy.attemptId &&
    attempt.generation === effect.requestedBy.generation &&
    attempt.coordinatorEpoch === effect.requestedBy.coordinatorEpoch &&
    attempt.fencingToken === effect.requestedBy.fencingToken &&
    effect.startedBy?.attemptId === attempt.attemptId &&
    effect.startedBy?.generation === attempt.generation &&
    effect.startedBy?.coordinatorEpoch === attempt.coordinatorEpoch &&
    effect.startedBy?.fencingToken === attempt.fencingToken &&
    event.fence.coordinatorEpoch === attempt.coordinatorEpoch &&
    event.fence.invocationGeneration === attempt.generation;
  if (
    currentRun.trigger?.kind !== 'effect-successor' ||
    currentRun.status !== RunStatus.RUNNING ||
    run.status !== RunStatus.RUNNING ||
    currentInvocation.status !== InvocationStatus.RUNNABLE ||
    currentInvocation.generation !== 0 ||
    invocation.status !== InvocationStatus.RUNNING ||
    invocation.generation !== 1 ||
    currentAttempt ||
    currentEffect ||
    currentEffectsForAttempt.size !== 0 ||
    attempt.status !== AttemptStatus.STARTED ||
    attempt.generation !== 1 ||
    attempt.version !== 1 ||
    attempt.lastSequence !== event.sequence ||
    attempt.attemptId !==
      createAttemptId(runId, invocation.invocationId, attempt.generation) ||
    attempt.claimedAt !== event.observed_at ||
    attempt.startedAt !== event.observed_at ||
    attempt.updatedAt !== event.observed_at ||
    Object.prototype.hasOwnProperty.call(attempt, 'terminal') ||
    Object.prototype.hasOwnProperty.call(attempt, 'evidenceRef') ||
    Object.prototype.hasOwnProperty.call(attempt, 'abandonment') ||
    effect.status !== EffectStatus.STARTED ||
    effect.version !== 1 ||
    effect.lastSequence !== event.sequence ||
    effect.createdAt !== event.observed_at ||
    effect.updatedAt !== event.observed_at ||
    effect.effectId !== authorization.target.effectId ||
    effect.destinationEffectId !== authorization.target.destinationEffectId ||
    effect.requestedBy.protocolSequence !== 1 ||
    !exactFence ||
    Object.prototype.hasOwnProperty.call(effect, 'terminal') ||
    Object.prototype.hasOwnProperty.call(effect, 'outcomeRef') ||
    Object.prototype.hasOwnProperty.call(effect, 'cancellation') ||
    Object.prototype.hasOwnProperty.call(effect, 'uncertainty') ||
    Object.prototype.hasOwnProperty.call(effect, 'reconciliation') ||
    !hasSameOptionalFields(currentInvocation, invocation, [
      'terminal',
      'uncertainty',
      'cancellationRequest',
    ])
  ) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'invalid atomic effect successor start',
    );
  }
  assertAttemptBelongsToInvocation(attempt, run, invocation, runId);
  assertEffectBelongsToInvocation(effect, run, invocation, runId);
  try {
    assertStoppedAttemptClosureFits({
      run,
      invocation,
      attempt,
      effects: [effect],
      label: 'folded effect successor start',
    });
  } catch {
    throw new ExecutionLedgerProjectionError(
      runId,
      'effect successor start exceeds stopped-attempt closure budget',
    );
  }
}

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
 * }} input - Event and prior fold coordinates.
 * @returns {Promise<void>}
 */
export async function verifySuccessorTerminal({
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
}) {
  if (!attempt || !effect || !currentAttempt || !currentEffect) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'effect successor terminal lacks retained effect state',
    );
  }
  const expectedStart = await createLedgerAttemptStart(
    run,
    invocation,
    attempt,
    payloadReader,
  );
  const verifiedEvidence = validateLedgerAttemptEvidence(
    await payloadReader.readEvidence(attempt.evidenceRef),
    expectedStart,
    'persisted effect successor terminal evidence',
  );
  const terminal = verifiedEvidence.terminal;
  const statuses = statusesForTerminal(terminal);
  const request = await payloadReader.readManagedEffectRequest(
    effect.requestRef,
  );
  const outcome = await payloadReader.readManagedEffectOutcome(
    effect.outcomeRef,
  );
  const terminalEffects = new Map(state.effects);
  terminalEffects.set(
    effectMapKey(effect.invocationId, effect.effectId),
    effect,
  );
  try {
    verifyManagedEffectOutcome(
      effectVerifierRegistry,
      effect,
      request,
      outcome,
      'persisted effect successor outcome',
    );
    await assertAttemptEvidenceMatchesManagedEffects(
      verifiedEvidence.evidence,
      attempt,
      { effects: terminalEffects },
      payloadReader,
      effectVerifierRegistry,
      runId,
    );
    await assertManagedEffectSuccessorTerminal({
      run: currentRun,
      invocation: currentInvocation,
      terminal,
      effects: terminalEffects,
      payloadReader,
    });
  } catch {
    throw new ExecutionLedgerProjectionError(
      runId,
      'effect successor terminal evidence is invalid',
    );
  }
  const expectedStatus = outcome.ok
    ? EffectStatus.COMPLETED
    : EffectStatus.FAILED;
  if (
    currentRun.trigger?.kind !== 'effect-successor' ||
    !['completed', 'failed'].includes(terminal.type) ||
    currentRun.status !== RunStatus.RUNNING ||
    run.status !== statuses.run ||
    currentInvocation.status !== InvocationStatus.RUNNING ||
    invocation.status !== statuses.invocation ||
    currentInvocation.generation !== currentAttempt.generation ||
    invocation.generation !== currentInvocation.generation ||
    currentAttempt.status !== AttemptStatus.STARTED ||
    attempt.status !== statuses.attempt ||
    attempt.startedAt !== currentAttempt.startedAt ||
    terminal.attemptId !== attempt.attemptId ||
    !hasSameCanonicalJson(createTerminalSummary(terminal), attempt.terminal) ||
    !hasSameCanonicalJson(invocation.terminal, attempt.terminal) ||
    currentEffect.status !== EffectStatus.STARTED ||
    effect.status !== expectedStatus ||
    effect.terminal?.ok !== outcome.ok ||
    outcome.ok !== (terminal.type === 'completed') ||
    (outcome.ok === false &&
      !hasSameCanonicalJson(terminal.error, outcome.error)) ||
    Object.prototype.hasOwnProperty.call(effect, 'reconciliation') ||
    !hasSameOptionalFields(currentInvocation, invocation, [
      'cancellationRequest',
    ]) ||
    !hasSameOptionalFields(currentEffect, effect, ['startedBy'])
  ) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'invalid atomic effect successor terminal',
    );
  }
  assertAttemptBelongsToInvocation(attempt, run, invocation, runId);
  assertEffectBelongsToInvocation(effect, run, invocation, runId);
  assertAttemptAdvance(currentAttempt, attempt, event, runId);
  assertEffectAdvance(currentEffect, effect, event, runId);
}

/**
 * @param {{
 *   run: Record<string, any>,
 *   invocation: Record<string, any>,
 *   attempt: Record<string, any> | undefined,
 *   effect: Record<string, any> | undefined,
 *   event: Record<string, any>,
 *   runId: string,
 *   currentRun: Record<string, any>,
 *   currentInvocation: Record<string, any>,
 *   currentAttempt: Record<string, any> | undefined,
 *   currentEffect: Record<string, any> | undefined,
 *   unresolvedCurrentEffects: Record<string, any>[],
 * }} input - Event and prior fold coordinates.
 * @returns {void}
 */
export function verifySuccessorInterruption({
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
}) {
  if (!attempt || !effect || !currentAttempt || !currentEffect) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'effect successor interruption lacks retained effect state',
    );
  }
  const exactStartedFence =
    effect.startedBy?.attemptId === attempt.attemptId &&
    effect.startedBy?.generation === attempt.generation &&
    effect.startedBy?.coordinatorEpoch === attempt.coordinatorEpoch &&
    effect.startedBy?.fencingToken === attempt.fencingToken;
  if (
    currentRun.trigger?.kind !== 'effect-successor' ||
    currentRun.status !== RunStatus.RUNNING ||
    run.status !== RunStatus.BLOCKED ||
    currentInvocation.status !== InvocationStatus.RUNNING ||
    invocation.status !== InvocationStatus.UNCERTAIN ||
    currentInvocation.generation !== currentAttempt.generation ||
    invocation.generation !== currentInvocation.generation ||
    invocation.generation !== attempt.generation ||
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
      'invalid effect successor interruption',
    );
  }
  assertAttemptBelongsToInvocation(attempt, run, invocation, runId);
  assertEffectBelongsToInvocation(effect, run, invocation, runId);
  assertAttemptAdvance(currentAttempt, attempt, event, runId);
  assertEffectAdvance(currentEffect, effect, event, runId);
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
export async function verifySuccessorReconciliation({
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
  if (!reconciliation || !currentAttempt || !currentEffect || !effect) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'effect successor reconciliation lacks retained state',
    );
  }
  const uncertaintyBySequence = state.eventsBySequence.get(
    reconciliation.uncertaintySequence,
  );
  const uncertaintyById = state.eventsById.get(
    reconciliation.uncertaintyEventId,
  );
  const request = await payloadReader.readManagedEffectRequest(
    effect.requestRef,
  );
  let outcome;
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
        'persisted effect successor reconciliation evidence',
      );
    } catch {
      throw new ExecutionLedgerProjectionError(
        runId,
        'effect successor not-applied evidence is invalid',
      );
    }
  } else {
    if (
      !hasSameCanonicalJson(reconciliation.verifier, effect.verifier) ||
      !hasSameCanonicalJson(reconciliation.evidenceRef, effect.outcomeRef)
    ) {
      throw new ExecutionLedgerProjectionError(
        runId,
        'effect successor reconciled outcome authority mismatch',
      );
    }
    outcome = await payloadReader.readManagedEffectOutcome(
      reconciliation.evidenceRef,
    );
    try {
      verifyManagedEffectOutcome(
        effectVerifierRegistry,
        effect,
        request,
        outcome,
        'persisted effect successor reconciled outcome',
      );
    } catch {
      throw new ExecutionLedgerProjectionError(
        runId,
        'effect successor reconciled outcome evidence is invalid',
      );
    }
  }
  const terminalType =
    reconciliation.resolutionStatus === EffectStatus.COMPLETED
      ? 'completed'
      : 'failed';
  const expectedTerminal = {
    type: terminalType,
    attemptId: currentAttempt.attemptId,
  };
  if (
    !uncertaintyBySequence ||
    uncertaintyBySequence !== uncertaintyById ||
    currentRun.trigger?.kind !== 'effect-successor' ||
    currentRun.status !== RunStatus.BLOCKED ||
    run.status !==
      (terminalType === 'completed' ? RunStatus.COMPLETED : RunStatus.FAILED) ||
    currentInvocation.status !== InvocationStatus.UNCERTAIN ||
    invocation.status !==
      (terminalType === 'completed'
        ? InvocationStatus.COMPLETED
        : InvocationStatus.FAILED) ||
    invocation.generation !== currentInvocation.generation ||
    !hasSameCanonicalJson(invocation.terminal, expectedTerminal) ||
    Object.prototype.hasOwnProperty.call(invocation, 'uncertainty') ||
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
      'cancellationRequest',
    ]) ||
    !hasSameOptionalFields(currentEffect, effect, ['startedBy']) ||
    (outcome &&
      (reconciliation.resolutionStatus === EffectStatus.COMPLETED) !==
        (outcome.ok === true))
  ) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'invalid effect successor reconciliation',
    );
  }
  assertEffectBelongsToInvocation(effect, run, invocation, runId);
  assertEffectAdvance(currentEffect, effect, event, runId);
}

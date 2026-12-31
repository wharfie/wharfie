import { cloneJsonObject } from '../../contracts/json-value.js';
import {
  ExecutionLedgerProjectionError,
  RunStatus,
  hasSameCanonicalJson,
} from '../records/execution-ledger-contract.js';
import {
  WorkflowCursorDisposition,
  materializeWorkflowActivityCancellation,
  materializeWorkflowSignalAcceptance,
  materializeWorkflowTimerFire,
} from '../records/workflow-execution-contract.js';
import { assertEventRequestDigest } from './digests.js';
import {
  assertRunAdvance,
  assertWorkflowCursorAdvance,
  hasSameCancellationRequest,
} from './events.js';
import { readWorkflowCursorOutputs } from './payloads.js';
import { classifyWorkflowSignalDelivery } from './signal-rules.js';
import {
  WorkflowSignalDeliveryStatus,
  WorkflowSignalWaitStatus,
  WorkflowTimerStatus,
} from './snapshots.js';
import {
  assertWorkflowSuccessorProjection,
  selectWorkflowStepOutput,
  workflowStepCompletionStatus,
} from './workflow-projection.js';

/**
 * @param {{
 *   run: Record<string, any>,
 *   invocation: Record<string, any>,
 *   workflowCursor: Record<string, any> | undefined,
 *   nextInvocation: Record<string, any> | undefined,
 *   timer: Record<string, any> | undefined,
 *   nextTimer: Record<string, any> | undefined,
 *   signalWait: Record<string, any> | undefined,
 *   nextSignalWait: Record<string, any> | undefined,
 *   signalDelivery: Record<string, any> | undefined,
 *   attempt: Record<string, any> | undefined,
 *   effect: Record<string, any> | undefined,
 *   effects: Record<string, any>[] | undefined,
 *   reconciliation: Record<string, any> | undefined,
 *   event: Record<string, any>,
 *   state: import('./events.js').FoldState,
 *   runId: string,
 *   payloadReader: ReturnType<typeof import('./payloads.js').createLedgerPayloadReader>,
 *   currentRun: Record<string, any> | undefined,
 * }} input - Event and prior fold coordinates.
 * @returns {Promise<void>}
 */
export async function applySignalRejection({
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
}) {
  const currentCursor = state.workflowCursor;
  if (
    !currentRun ||
    currentRun.trigger?.kind !== 'workflow' ||
    !currentCursor ||
    invocation ||
    workflowCursor ||
    nextInvocation ||
    timer ||
    nextTimer ||
    signalWait ||
    nextSignalWait ||
    !signalDelivery ||
    attempt ||
    effect ||
    effects ||
    reconciliation ||
    signalDelivery.status !== WorkflowSignalDeliveryStatus.REJECTED ||
    signalDelivery.runId !== runId ||
    signalDelivery.appId !== currentRun.appId ||
    signalDelivery.lastSequence !== event.sequence ||
    signalDelivery.version !== 1 ||
    signalDelivery.observedAt !== event.observed_at ||
    !hasSameCanonicalJson(signalDelivery.actor, event.actor) ||
    state.signalDeliveries.has(signalDelivery.deliveryId) ||
    event.fence.coordinatorEpoch !== 0 ||
    event.fence.invocationGeneration !== 0
  ) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'invalid rejected workflow signal',
    );
  }
  assertRunAdvance(currentRun, run, event.sequence, runId);
  if (
    run.status !== currentRun.status ||
    !hasSameCancellationRequest(currentRun, run) ||
    run.updatedAt !== event.observed_at
  ) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'rejected workflow signal changed run semantics',
    );
  }
  const planPayload = await payloadReader.readWorkflowPlan(
    currentCursor.planRef,
  );
  const currentWait = currentCursor.signalWaitId
    ? state.signalWaits.get(currentCursor.signalWaitId)
    : undefined;
  const decision = classifyWorkflowSignalDelivery(
    currentRun,
    currentCursor,
    currentWait,
    planPayload,
    signalDelivery.signalId,
  );
  if (
    decision.accepts ||
    decision.rejectionReason !== signalDelivery.rejectionReason
  ) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'rejected workflow signal contradicts durable state',
    );
  }
  await payloadReader.readWorkflowOutput(signalDelivery.payloadRef, 'signal');
  assertEventRequestDigest(
    event,
    currentRun,
    undefined,
    undefined,
    undefined,
    new Map(),
    run,
    /** @type {any} */ (undefined),
    undefined,
    undefined,
    undefined,
    undefined,
    { signalDelivery },
    runId,
  );
  state.run = run;
  state.signalDeliveries.set(signalDelivery.deliveryId, signalDelivery);
}

/**
 * @param {{
 *   run: Record<string, any>,
 *   invocation: Record<string, any>,
 *   workflowCursor: Record<string, any> | undefined,
 *   nextInvocation: Record<string, any> | undefined,
 *   timer: Record<string, any> | undefined,
 *   nextTimer: Record<string, any> | undefined,
 *   signalWait: Record<string, any> | undefined,
 *   nextSignalWait: Record<string, any> | undefined,
 *   signalDelivery: Record<string, any> | undefined,
 *   attempt: Record<string, any> | undefined,
 *   effect: Record<string, any> | undefined,
 *   effects: Record<string, any>[] | undefined,
 *   reconciliation: Record<string, any> | undefined,
 *   event: Record<string, any>,
 *   state: import('./events.js').FoldState,
 *   runId: string,
 *   payloadReader: ReturnType<typeof import('./payloads.js').createLedgerPayloadReader>,
 *   currentRun: Record<string, any> | undefined,
 *   currentTimer: Record<string, any> | undefined,
 * }} input - Event and prior fold coordinates.
 * @returns {Promise<void>}
 */
export async function applyTimerFire({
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
}) {
  const currentCursor = state.workflowCursor;
  if (
    !currentRun ||
    currentRun.trigger?.kind !== 'workflow' ||
    !currentCursor ||
    !workflowCursor ||
    invocation ||
    !timer ||
    !currentTimer ||
    signalWait ||
    signalDelivery ||
    attempt ||
    effect ||
    effects ||
    reconciliation ||
    currentRun.status !== RunStatus.RUNNING ||
    currentCursor.disposition !== WorkflowCursorDisposition.TIMER_WAITING ||
    currentCursor.timerId !== currentTimer.timerId ||
    currentTimer.status !== WorkflowTimerStatus.WAITING ||
    timer.status !== WorkflowTimerStatus.FIRED ||
    timer.timerId !== currentTimer.timerId ||
    event.observed_at < currentTimer.dueAt ||
    event.fence.coordinatorEpoch !== 0 ||
    event.fence.invocationGeneration !== 0
  ) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'invalid workflow timer fire scope',
    );
  }
  assertRunAdvance(currentRun, run, event.sequence, runId);
  assertWorkflowCursorAdvance(currentCursor, workflowCursor, event, runId);
  const planPayload = await payloadReader.readWorkflowPlan(
    currentCursor.planRef,
  );
  const startPayload = await payloadReader.readWorkflowStart(
    currentCursor.startRef,
  );
  const resolvedOutputs = await readWorkflowCursorOutputs(
    currentCursor,
    payloadReader,
  );
  const outputBinding = workflowCursor.outputs[currentCursor.stepIndex];
  if (!outputBinding) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'workflow timer fire lacks output binding',
    );
  }
  const outputPayload = await payloadReader.readWorkflowOutput(
    outputBinding.outputRef,
  );
  const nextStep = planPayload.definition.steps[currentCursor.stepIndex + 1];
  const nextSelectedOutput = nextStep
    ? selectWorkflowStepOutput(
        nextStep,
        [
          ...resolvedOutputs,
          { binding: outputBinding, payload: outputPayload },
        ],
        'persisted workflow timer successor',
      )
    : undefined;
  let materialized;
  try {
    materialized = materializeWorkflowTimerFire({
      currentCursor,
      planPayload,
      planRef: currentCursor.planRef,
      startPayload,
      startRef: currentCursor.startRef,
      outputPayload,
      outputRef: outputBinding.outputRef,
      ...(nextSelectedOutput ? { selectedOutput: nextSelectedOutput } : {}),
      sequence: event.sequence,
      observedAt: event.observed_at,
    });
  } catch {
    throw new ExecutionLedgerProjectionError(
      runId,
      'workflow timer successor derivation mismatch',
    );
  }
  const expectedTimer = {
    ...cloneJsonObject(currentTimer, 'prior workflow timer'),
    status: WorkflowTimerStatus.FIRED,
    firedAt: event.observed_at,
    outputRef: outputBinding.outputRef,
    version: currentTimer.version + 1,
    lastSequence: event.sequence,
    updatedAt: event.observed_at,
  };
  if (
    !hasSameCanonicalJson(outputPayload.value, {
      scheduledAt: currentTimer.scheduledAt,
      dueAt: currentTimer.dueAt,
      firedAt: event.observed_at,
    }) ||
    !hasSameCanonicalJson(timer, expectedTimer) ||
    !hasSameCanonicalJson(workflowCursor, materialized.cursor) ||
    !hasSameCanonicalJson(run, {
      ...cloneJsonObject(currentRun, 'prior workflow run'),
      status: workflowStepCompletionStatus(materialized),
      version: currentRun.version + 1,
      lastSequence: event.sequence,
      updatedAt: event.observed_at,
    })
  ) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'invalid workflow timer fire',
    );
  }
  await assertWorkflowSuccessorProjection({
    materialized,
    nextInvocation,
    nextTimer,
    nextSignalWait,
    run,
    cursor: workflowCursor,
    sequence: event.sequence,
    observedAt: event.observed_at,
    state,
    payloadReader,
    label: 'workflow timer',
  });
  assertEventRequestDigest(
    event,
    currentRun,
    undefined,
    undefined,
    undefined,
    new Map(),
    run,
    /** @type {any} */ (undefined),
    undefined,
    undefined,
    undefined,
    undefined,
    {
      currentCursor,
      nextCursor: workflowCursor,
      currentTimer,
      ...(nextInvocation ? { nextInvocation } : {}),
      ...(nextTimer ? { nextTimer } : {}),
      ...(nextSignalWait ? { nextSignalWait } : {}),
    },
    runId,
  );
  state.run = run;
  state.workflowCursor = workflowCursor;
  state.timers.set(timer.timerId, timer);
  if (nextInvocation) {
    state.invocations.set(nextInvocation.invocationId, nextInvocation);
  }
  if (nextTimer) state.timers.set(nextTimer.timerId, nextTimer);
  if (nextSignalWait) {
    state.signalWaits.set(nextSignalWait.signalWaitId, nextSignalWait);
  }
}

/**
 * @param {{
 *   run: Record<string, any>,
 *   invocation: Record<string, any>,
 *   workflowCursor: Record<string, any> | undefined,
 *   nextInvocation: Record<string, any> | undefined,
 *   timer: Record<string, any> | undefined,
 *   nextTimer: Record<string, any> | undefined,
 *   signalWait: Record<string, any> | undefined,
 *   nextSignalWait: Record<string, any> | undefined,
 *   signalDelivery: Record<string, any> | undefined,
 *   attempt: Record<string, any> | undefined,
 *   effect: Record<string, any> | undefined,
 *   effects: Record<string, any>[] | undefined,
 *   reconciliation: Record<string, any> | undefined,
 *   event: Record<string, any>,
 *   state: import('./events.js').FoldState,
 *   runId: string,
 *   payloadReader: ReturnType<typeof import('./payloads.js').createLedgerPayloadReader>,
 *   currentRun: Record<string, any> | undefined,
 *   currentSignalWait: Record<string, any> | undefined,
 * }} input - Event and prior fold coordinates.
 * @returns {Promise<void>}
 */
export async function applySignalAcceptance({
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
}) {
  const currentCursor = state.workflowCursor;
  if (
    !currentRun ||
    currentRun.trigger?.kind !== 'workflow' ||
    !currentCursor ||
    !workflowCursor ||
    invocation ||
    timer ||
    !signalWait ||
    !currentSignalWait ||
    !signalDelivery ||
    attempt ||
    effect ||
    effects ||
    reconciliation ||
    currentRun.status !== RunStatus.RUNNING ||
    currentCursor.disposition !== WorkflowCursorDisposition.SIGNAL_WAITING ||
    currentCursor.signalWaitId !== currentSignalWait.signalWaitId ||
    currentSignalWait.status !== WorkflowSignalWaitStatus.WAITING ||
    signalWait.status !== WorkflowSignalWaitStatus.CONSUMED ||
    signalWait.signalWaitId !== currentSignalWait.signalWaitId ||
    signalDelivery.status !== WorkflowSignalDeliveryStatus.ACCEPTED ||
    signalDelivery.signalWaitId !== currentSignalWait.signalWaitId ||
    signalDelivery.deliveryId !== signalWait.deliveryId ||
    signalDelivery.signalId !== currentSignalWait.signalId ||
    !hasSameCanonicalJson(signalDelivery.payloadRef, signalWait.payloadRef) ||
    !hasSameCanonicalJson(signalDelivery.actor, event.actor) ||
    signalDelivery.lastSequence !== event.sequence ||
    signalDelivery.version !== 1 ||
    signalDelivery.observedAt !== event.observed_at ||
    state.signalDeliveries.has(signalDelivery.deliveryId) ||
    event.fence.coordinatorEpoch !== 0 ||
    event.fence.invocationGeneration !== 0
  ) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'invalid accepted workflow signal scope',
    );
  }
  assertRunAdvance(currentRun, run, event.sequence, runId);
  assertWorkflowCursorAdvance(currentCursor, workflowCursor, event, runId);
  const planPayload = await payloadReader.readWorkflowPlan(
    currentCursor.planRef,
  );
  const startPayload = await payloadReader.readWorkflowStart(
    currentCursor.startRef,
  );
  const resolvedOutputs = await readWorkflowCursorOutputs(
    currentCursor,
    payloadReader,
  );
  const outputBinding = workflowCursor.outputs[currentCursor.stepIndex];
  if (!outputBinding) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'workflow signal acceptance lacks output binding',
    );
  }
  const outputPayload = await payloadReader.readWorkflowOutput(
    outputBinding.outputRef,
  );
  const nextStep = planPayload.definition.steps[currentCursor.stepIndex + 1];
  const nextSelectedOutput = nextStep
    ? selectWorkflowStepOutput(
        nextStep,
        [
          ...resolvedOutputs,
          { binding: outputBinding, payload: outputPayload },
        ],
        'persisted workflow signal successor',
      )
    : undefined;
  let materialized;
  try {
    materialized = materializeWorkflowSignalAcceptance({
      currentCursor,
      planPayload,
      planRef: currentCursor.planRef,
      startPayload,
      startRef: currentCursor.startRef,
      outputPayload,
      outputRef: outputBinding.outputRef,
      ...(nextSelectedOutput ? { selectedOutput: nextSelectedOutput } : {}),
      sequence: event.sequence,
      observedAt: event.observed_at,
    });
  } catch {
    throw new ExecutionLedgerProjectionError(
      runId,
      'workflow signal successor derivation mismatch',
    );
  }
  const expectedWait = {
    ...cloneJsonObject(currentSignalWait, 'prior workflow signal wait'),
    status: WorkflowSignalWaitStatus.CONSUMED,
    deliveryId: signalDelivery.deliveryId,
    payloadRef: signalDelivery.payloadRef,
    acceptedAt: event.observed_at,
    version: currentSignalWait.version + 1,
    lastSequence: event.sequence,
    updatedAt: event.observed_at,
  };
  if (
    !hasSameCanonicalJson(signalWait, expectedWait) ||
    !hasSameCanonicalJson(workflowCursor, materialized.cursor) ||
    !hasSameCanonicalJson(run, {
      ...cloneJsonObject(currentRun, 'prior workflow run'),
      status: workflowStepCompletionStatus(materialized),
      version: currentRun.version + 1,
      lastSequence: event.sequence,
      updatedAt: event.observed_at,
    })
  ) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'invalid accepted workflow signal',
    );
  }
  // Reading through the delivery reference independently proves that the
  // accepted output binding and delivery identity name the same bytes.
  const deliveryPayload = await payloadReader.readWorkflowOutput(
    signalDelivery.payloadRef,
    'signal',
  );
  if (!hasSameCanonicalJson(deliveryPayload, outputPayload)) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'workflow signal delivery output mismatch',
    );
  }
  await assertWorkflowSuccessorProjection({
    materialized,
    nextInvocation,
    nextTimer,
    nextSignalWait,
    run,
    cursor: workflowCursor,
    sequence: event.sequence,
    observedAt: event.observed_at,
    state,
    payloadReader,
    label: 'workflow signal',
  });
  assertEventRequestDigest(
    event,
    currentRun,
    undefined,
    undefined,
    undefined,
    new Map(),
    run,
    /** @type {any} */ (undefined),
    undefined,
    undefined,
    undefined,
    undefined,
    {
      currentCursor,
      nextCursor: workflowCursor,
      currentSignalWait,
      signalDelivery,
      ...(nextInvocation ? { nextInvocation } : {}),
      ...(nextTimer ? { nextTimer } : {}),
      ...(nextSignalWait ? { nextSignalWait } : {}),
    },
    runId,
  );
  state.run = run;
  state.workflowCursor = workflowCursor;
  state.signalWaits.set(signalWait.signalWaitId, signalWait);
  state.signalDeliveries.set(signalDelivery.deliveryId, signalDelivery);
  if (nextInvocation) {
    state.invocations.set(nextInvocation.invocationId, nextInvocation);
  }
  if (nextTimer) state.timers.set(nextTimer.timerId, nextTimer);
  if (nextSignalWait) {
    state.signalWaits.set(nextSignalWait.signalWaitId, nextSignalWait);
  }
}

/**
 * @param {{
 *   run: Record<string, any>,
 *   workflowCursor: Record<string, any> | undefined,
 *   nextInvocation: Record<string, any> | undefined,
 *   timer: Record<string, any> | undefined,
 *   nextTimer: Record<string, any> | undefined,
 *   signalWait: Record<string, any> | undefined,
 *   nextSignalWait: Record<string, any> | undefined,
 *   signalDelivery: Record<string, any> | undefined,
 *   attempt: Record<string, any> | undefined,
 *   effect: Record<string, any> | undefined,
 *   effects: Record<string, any>[] | undefined,
 *   reconciliation: Record<string, any> | undefined,
 *   event: Record<string, any>,
 *   state: import('./events.js').FoldState,
 *   runId: string,
 *   currentRun: Record<string, any> | undefined,
 *   currentTimer: Record<string, any> | undefined,
 *   currentSignalWait: Record<string, any> | undefined,
 * }} input - Event and prior fold coordinates.
 * @returns {void}
 */
export function applyWaitCancellation({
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
}) {
  const currentCursor = state.workflowCursor;
  const currentActivation = timer ? currentTimer : currentSignalWait;
  if (
    !currentRun ||
    currentRun.trigger?.kind !== 'workflow' ||
    !currentCursor ||
    !workflowCursor ||
    !currentActivation ||
    nextInvocation ||
    nextTimer ||
    nextSignalWait ||
    signalDelivery ||
    attempt ||
    effect ||
    effects ||
    reconciliation ||
    currentRun.status !== RunStatus.RUNNING ||
    (timer
      ? currentCursor.disposition !== WorkflowCursorDisposition.TIMER_WAITING ||
        currentCursor.timerId !== currentActivation.timerId ||
        currentActivation.status !== WorkflowTimerStatus.WAITING
      : currentCursor.disposition !==
          WorkflowCursorDisposition.SIGNAL_WAITING ||
        currentCursor.signalWaitId !== currentActivation.signalWaitId ||
        currentActivation.status !== WorkflowSignalWaitStatus.WAITING) ||
    event.fence.coordinatorEpoch !== 0 ||
    event.fence.invocationGeneration !== 0
  ) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'invalid waiting workflow cancellation scope',
    );
  }
  assertRunAdvance(currentRun, run, event.sequence, runId);
  assertWorkflowCursorAdvance(currentCursor, workflowCursor, event, runId);
  const cancellationRequest = run.cancellationRequest;
  const expectedCursor = materializeWorkflowActivityCancellation({
    currentCursor,
    sequence: event.sequence,
    observedAt: event.observed_at,
  });
  const expectedRun = {
    ...cloneJsonObject(currentRun, 'prior waiting workflow run'),
    status: RunStatus.CANCELLED,
    cancellationRequest,
    version: currentRun.version + 1,
    lastSequence: event.sequence,
    updatedAt: event.observed_at,
  };
  const expectedActivation = {
    ...cloneJsonObject(currentActivation, 'prior waiting workflow activation'),
    status: timer
      ? WorkflowTimerStatus.CANCELLED
      : WorkflowSignalWaitStatus.CANCELLED,
    cancellationRequest,
    version: currentActivation.version + 1,
    lastSequence: event.sequence,
    updatedAt: event.observed_at,
  };
  if (
    !cancellationRequest ||
    cancellationRequest.transitionId !== event.transition_id ||
    cancellationRequest.requestedAt !== event.observed_at ||
    !hasSameCanonicalJson(cancellationRequest.actor, event.actor) ||
    !hasSameCanonicalJson(run, expectedRun) ||
    !hasSameCanonicalJson(workflowCursor, expectedCursor) ||
    !hasSameCanonicalJson(timer || signalWait, expectedActivation)
  ) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'invalid waiting workflow cancellation',
    );
  }
  assertEventRequestDigest(
    event,
    currentRun,
    undefined,
    undefined,
    undefined,
    new Map(),
    run,
    /** @type {any} */ (undefined),
    undefined,
    undefined,
    undefined,
    undefined,
    {
      currentCursor,
      nextCursor: workflowCursor,
      ...(timer ? { currentTimer } : { currentSignalWait }),
    },
    runId,
  );
  state.run = run;
  state.workflowCursor = workflowCursor;
  if (timer) state.timers.set(timer.timerId, timer);
  if (signalWait) {
    state.signalWaits.set(signalWait.signalWaitId, signalWait);
  }
}

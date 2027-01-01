import { cloneJsonObject } from '../../contracts/json-value.js';
import {
  AttemptStatus,
  EXECUTION_LEDGER_SCHEMA_VERSION,
  ExecutionLedgerProjectionError,
  InvocationStatus,
  RunStatus,
  hasSameCanonicalJson,
} from '../records/execution-ledger-contract.js';
import {
  WorkflowCursorDisposition,
  isWorkflowActivityDispatchSupported,
  materializeUncertainWorkflowActivityFailure,
  materializeUncertainWorkflowActivitySuccess,
  materializeWorkflowActivityCancellation,
  materializeWorkflowActivityClaimRelease,
  materializeWorkflowActivityFailure,
  materializeWorkflowActivitySuccess,
  materializeWorkflowActivityUncertainty,
  materializeWorkflowCancellationIntent,
  materializeWorkflowCursorActivity,
  normalizeWorkflowActivityRequest,
} from '../records/workflow-execution-contract.js';
import {
  assertEventRequestDigest,
  createTransitionRequestDigest,
} from './digests.js';
import {
  assertAttemptAdvance,
  assertAttemptBelongsToInvocation,
  assertInvocationAdvance,
  assertRunAdvance,
  assertWorkflowCursorAdvance,
  deriveWorkflowRetirement,
  hasExactWorkflowActivityUncertaintyEventLink,
  hasSameCancellationRequest,
  normalizeWorkflowRetirement,
} from './events.js';
import {
  assertAttemptEvidenceMatchesManagedEffects,
  assertSupportedWorkflowActivityTerminal,
  createAttemptId,
  createLedgerAttemptStart,
  statusesForTerminal,
  validateLedgerAttemptEvidence,
} from './evidence.js';
import { readWorkflowCursorOutputs } from './payloads.js';
import {
  SUPPORTED_WORKFLOW_ACTIVITY_TERMINAL_TYPES,
  assertWorkflowStoppedAttemptClosureFits,
  attemptMapKey,
  cloneWorkflowAttemptUncertaintyReason,
  createTerminalSummary,
  sameSnapshot,
  workflowStartDeadline,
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
 *   attempt: Record<string, any> | undefined,
 *   event: Record<string, any>,
 *   state: import('./events.js').FoldState,
 *   runId: string,
 * }} input - Event and prior fold coordinates.
 * @returns {void}
 */
export function applyWorkflowRetirement({
  run,
  invocation,
  workflowCursor,
  attempt,
  event,
  state,
  runId,
}) {
  try {
    const retirement = normalizeWorkflowRetirement(event.payload.retirement);
    const expected = deriveWorkflowRetirement(
      state,
      retirement,
      event.sequence,
      event.observed_at,
    );
    const digest = createTransitionRequestDigest(event.type, {
      actor: event.actor,
      retirement,
    });
    if (
      !workflowCursor ||
      !attempt ||
      event.transition_id !== `retire:${retirement.requestId}` ||
      event.request_digest !== digest ||
      event.fence.coordinatorEpoch !==
        event.payload.coordinatorAuthority.epoch ||
      event.fence.invocationGeneration !== expected.attempt.generation ||
      !sameSnapshot(expected.run, run) ||
      !sameSnapshot(expected.invocation, invocation) ||
      !sameSnapshot(expected.workflowCursor, workflowCursor) ||
      !sameSnapshot(expected.attempt, attempt)
    ) {
      throw new Error('Retirement snapshot mismatch.');
    }
  } catch {
    throw new ExecutionLedgerProjectionError(
      runId,
      'invalid workflow retirement',
    );
  }
  state.run = run;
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
 *   effectVerifierRegistry: ReturnType<typeof import('../records/execution-ledger-contract.js').normalizeEffectEvidenceVerifiers>,
 *   currentRun: Record<string, any>,
 *   currentInvocation: Record<string, any>,
 *   currentAttempt: Record<string, any> | undefined,
 * }} input - Event and prior fold coordinates.
 * @returns {Promise<void>}
 */
export async function applyWorkflowActivity({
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
}) {
  const currentCursor = state.workflowCursor;
  const isReconciliation =
    event.type === 'workflow-activity-uncertainty-reconciled';
  const isCancellationRequest =
    event.type === 'workflow-cancellation-requested';
  if (
    currentRun.trigger?.kind !== 'workflow' ||
    !currentCursor ||
    !workflowCursor ||
    (isReconciliation
      ? Boolean(attempt) || !reconciliation || !currentAttempt
      : isCancellationRequest
        ? Boolean(reconciliation)
        : !attempt || Boolean(reconciliation)) ||
    timer ||
    signalWait ||
    signalDelivery ||
    effect ||
    effects ||
    (![
      'workflow-activity-succeeded',
      'workflow-activity-uncertainty-reconciled',
    ].includes(event.type) &&
      Boolean(nextInvocation || nextTimer || nextSignalWait)) ||
    currentCursor.invocationId !== currentInvocation.invocationId ||
    run.updatedAt !== event.observed_at ||
    invocation.updatedAt !== event.observed_at ||
    event.observed_at < currentRun.updatedAt ||
    event.observed_at < currentCursor.updatedAt
  ) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'invalid workflow activity transition scope',
    );
  }
  assertRunAdvance(currentRun, run, event.sequence, runId);
  assertInvocationAdvance(currentInvocation, invocation, event.sequence, runId);
  assertWorkflowCursorAdvance(currentCursor, workflowCursor, event, runId);
  if (attempt || currentAttempt) {
    assertAttemptBelongsToInvocation(
      /** @type {Record<string, any>} */ (attempt || currentAttempt),
      run,
      invocation,
      runId,
    );
  }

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
  const currentStep = planPayload.definition.steps[currentCursor.stepIndex];
  let currentSelectedOutput;
  let materializedCurrent;
  try {
    currentSelectedOutput = selectWorkflowStepOutput(
      currentStep,
      resolvedOutputs,
      'persisted workflow activity',
    );
    materializedCurrent = materializeWorkflowCursorActivity({
      cursor: currentCursor,
      planPayload,
      planRef: currentCursor.planRef,
      startPayload,
      startRef: currentCursor.startRef,
      ...(currentSelectedOutput
        ? { selectedOutput: currentSelectedOutput }
        : {}),
    });
  } catch {
    throw new ExecutionLedgerProjectionError(
      runId,
      'workflow activity derivation mismatch',
    );
  }
  const currentRequest = normalizeWorkflowActivityRequest(
    await payloadReader.readActivityRequest(currentInvocation.requestRef),
    'persisted workflow activity request',
  );
  if (
    materializedCurrent.runId !== runId ||
    materializedCurrent.planPayload.appId !== currentRun.appId ||
    materializedCurrent.planPayload.revisionId !== currentRun.revisionId ||
    materializedCurrent.planPayload.workflowId !==
      currentRun.trigger.workflowId ||
    materializedCurrent.planId !== currentRun.trigger.planId ||
    materializedCurrent.invocationId !== currentInvocation.invocationId ||
    materializedCurrent.activityId !== currentInvocation.activityId ||
    (event.type !== 'workflow-cancellation-requested' &&
      !isWorkflowActivityDispatchSupported(currentCursor, planPayload)) ||
    !hasSameCanonicalJson(materializedCurrent.activityRequest, currentRequest)
  ) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'workflow activity request mismatch',
    );
  }

  const sequence = event.sequence;
  const expectedRunBase = {
    ...cloneJsonObject(currentRun, 'prior workflow run'),
    version: currentRun.version + 1,
    lastSequence: sequence,
    updatedAt: event.observed_at,
  };
  const expectedInvocationBase = {
    ...cloneJsonObject(currentInvocation, 'prior workflow invocation'),
    version: currentInvocation.version + 1,
    lastSequence: sequence,
    updatedAt: event.observed_at,
  };
  const expectedCursorBase = {
    ...cloneJsonObject(currentCursor, 'prior workflow cursor'),
    version: currentCursor.version + 1,
    lastSequence: sequence,
    updatedAt: event.observed_at,
  };

  if (event.type !== 'workflow-cancellation-requested') {
    if (
      !hasSameCancellationRequest(currentRun, run) ||
      !hasSameCancellationRequest(currentInvocation, invocation) ||
      (attempt &&
        currentAttempt &&
        !hasSameCancellationRequest(currentAttempt, attempt))
    ) {
      throw new ExecutionLedgerProjectionError(
        runId,
        'workflow cancellation request changed outside its decision event',
      );
    }
  }

  if (event.type === 'workflow-cancellation-requested') {
    const cancellationRequest = run.cancellationRequest;
    const matchingRequest =
      cancellationRequest &&
      cancellationRequest.transitionId === event.transition_id &&
      cancellationRequest.requestedAt === event.observed_at &&
      hasSameCanonicalJson(cancellationRequest.actor, event.actor) &&
      hasSameCanonicalJson(
        invocation.cancellationRequest,
        cancellationRequest,
      ) &&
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
      currentCursor.disposition ===
        WorkflowCursorDisposition.ACTIVITY_RUNNABLE &&
      currentInvocation.status === InvocationStatus.RUNNABLE &&
      (!currentAttempt || currentAttempt.status === AttemptStatus.ABANDONED);
    const cancelsClaimed =
      currentRun.status === RunStatus.RUNNING &&
      currentCursor.disposition ===
        WorkflowCursorDisposition.ACTIVITY_RUNNING &&
      currentInvocation.status === InvocationStatus.RUNNING &&
      currentAttempt?.status === AttemptStatus.CLAIMED;
    const requestsStarted =
      currentRun.status === RunStatus.RUNNING &&
      currentCursor.disposition ===
        WorkflowCursorDisposition.ACTIVITY_RUNNING &&
      currentInvocation.status === InvocationStatus.RUNNING &&
      currentAttempt?.status === AttemptStatus.STARTED;
    const requestsUncertain =
      currentRun.status === RunStatus.BLOCKED &&
      currentCursor.disposition ===
        WorkflowCursorDisposition.ACTIVITY_UNCERTAIN &&
      currentInvocation.status === InvocationStatus.UNCERTAIN &&
      currentAttempt?.status === AttemptStatus.ABANDONED;
    let materializedCancellation;
    try {
      materializedCancellation =
        cancelsRunnable || cancelsClaimed
          ? materializeWorkflowActivityCancellation({
              currentCursor,
              sequence,
              observedAt: event.observed_at,
            })
          : materializeWorkflowCancellationIntent({
              currentCursor,
              sequence,
              observedAt: event.observed_at,
            });
    } catch {
      throw new ExecutionLedgerProjectionError(
        runId,
        'workflow cancellation cursor mismatch',
      );
    }
    const expectsAttempt = cancelsClaimed || requestsStarted;
    if (
      !matchingRequest ||
      hadRequest ||
      (!cancelsRunnable &&
        !cancelsClaimed &&
        !requestsStarted &&
        !requestsUncertain) ||
      Boolean(attempt) !== expectsAttempt ||
      event.fence.invocationGeneration !== currentInvocation.generation ||
      event.fence.coordinatorEpoch !==
        (currentAttempt?.coordinatorEpoch ?? 0) ||
      !hasSameCanonicalJson(run, {
        ...expectedRunBase,
        status:
          cancelsRunnable || cancelsClaimed
            ? RunStatus.CANCELLED
            : currentRun.status,
        cancellationRequest,
      }) ||
      !hasSameCanonicalJson(invocation, {
        ...expectedInvocationBase,
        status:
          cancelsRunnable || cancelsClaimed
            ? InvocationStatus.CANCELLED
            : currentInvocation.status,
        cancellationRequest,
      }) ||
      !hasSameCanonicalJson(workflowCursor, materializedCancellation)
    ) {
      throw new ExecutionLedgerProjectionError(
        runId,
        'invalid workflow cancellation request',
      );
    }
    if (attempt) {
      if (!currentAttempt) {
        throw new ExecutionLedgerProjectionError(
          runId,
          'workflow cancellation attempt lacks prior state',
        );
      }
      assertAttemptAdvance(currentAttempt, attempt, event, runId);
      if (
        !hasSameCanonicalJson(attempt, {
          ...cloneJsonObject(
            currentAttempt,
            'prior workflow cancellation attempt',
          ),
          status: cancelsClaimed
            ? AttemptStatus.CANCELLED
            : AttemptStatus.STARTED,
          version: currentAttempt.version + 1,
          lastSequence: sequence,
          updatedAt: event.observed_at,
          cancellationRequest,
        })
      ) {
        throw new ExecutionLedgerProjectionError(
          runId,
          'workflow cancellation rewrote attempt lifecycle evidence',
        );
      }
      if (requestsStarted) {
        try {
          assertWorkflowStoppedAttemptClosureFits({
            run,
            invocation,
            workflowCursor,
            attempt,
            label: 'persisted workflow cancellation',
          });
        } catch {
          throw new ExecutionLedgerProjectionError(
            runId,
            'workflow cancellation cannot retain recovery closure',
          );
        }
      }
    }
  } else if (event.type === 'workflow-activity-claimed') {
    if (!attempt) {
      throw new ExecutionLedgerProjectionError(
        runId,
        'workflow activity claim lacks its attempt',
      );
    }
    const expectedAttempt = {
      schemaVersion: EXECUTION_LEDGER_SCHEMA_VERSION,
      runId,
      invocationId: currentInvocation.invocationId,
      attemptId: createAttemptId(
        runId,
        currentInvocation.invocationId,
        currentInvocation.generation + 1,
      ),
      appId: currentRun.appId,
      revisionId: currentRun.revisionId,
      activityId: currentInvocation.activityId,
      status: AttemptStatus.CLAIMED,
      generation: currentInvocation.generation + 1,
      version: 1,
      coordinatorEpoch: event.fence.coordinatorEpoch,
      fencingToken: attempt.fencingToken,
      claimedAt: event.observed_at,
      updatedAt: event.observed_at,
      lastSequence: sequence,
    };
    if (
      currentCursor.disposition !==
        WorkflowCursorDisposition.ACTIVITY_RUNNABLE ||
      currentInvocation.status !== InvocationStatus.RUNNABLE ||
      currentAttempt ||
      event.fence.invocationGeneration !== expectedAttempt.generation ||
      !hasSameCanonicalJson(run, expectedRunBase) ||
      !hasSameCanonicalJson(invocation, {
        ...expectedInvocationBase,
        status: InvocationStatus.RUNNING,
        generation: currentInvocation.generation + 1,
      }) ||
      !hasSameCanonicalJson(workflowCursor, {
        ...expectedCursorBase,
        disposition: WorkflowCursorDisposition.ACTIVITY_RUNNING,
      }) ||
      !hasSameCanonicalJson(attempt, expectedAttempt)
    ) {
      throw new ExecutionLedgerProjectionError(
        runId,
        'invalid workflow activity claim',
      );
    }
  } else if (event.type === 'workflow-activity-started') {
    if (!currentAttempt || !attempt) {
      throw new ExecutionLedgerProjectionError(
        runId,
        'workflow activity start lacks its claimed attempt',
      );
    }
    assertAttemptAdvance(currentAttempt, attempt, event, runId);
    if (
      currentCursor.disposition !==
        WorkflowCursorDisposition.ACTIVITY_RUNNING ||
      currentInvocation.status !== InvocationStatus.RUNNING ||
      currentAttempt.status !== AttemptStatus.CLAIMED ||
      !hasSameCanonicalJson(run, expectedRunBase) ||
      !hasSameCanonicalJson(invocation, expectedInvocationBase) ||
      !hasSameCanonicalJson(workflowCursor, expectedCursorBase) ||
      !hasSameCanonicalJson(attempt, {
        ...cloneJsonObject(currentAttempt, 'prior workflow attempt'),
        status: AttemptStatus.STARTED,
        version: currentAttempt.version + 1,
        startedAt: event.observed_at,
        ...workflowStartDeadline(currentStep, event.observed_at),
        updatedAt: event.observed_at,
        lastSequence: sequence,
      })
    ) {
      throw new ExecutionLedgerProjectionError(
        runId,
        'invalid workflow activity start',
      );
    }
  } else if (event.type === 'workflow-activity-abandoned-before-start') {
    if (!currentAttempt || !attempt) {
      throw new ExecutionLedgerProjectionError(
        runId,
        'workflow claim release lacks its claimed attempt',
      );
    }
    assertAttemptAdvance(currentAttempt, attempt, event, runId);
    let materializedRelease;
    try {
      materializedRelease = materializeWorkflowActivityClaimRelease({
        currentCursor,
        sequence,
        observedAt: event.observed_at,
      });
    } catch {
      throw new ExecutionLedgerProjectionError(
        runId,
        'workflow claim release cursor mismatch',
      );
    }
    const attemptEffects = [...state.effects.values()].filter(
      (candidate) =>
        candidate.invocationId === currentAttempt.invocationId &&
        candidate.requestedBy.attemptId === currentAttempt.attemptId,
    );
    if (
      currentRun.status !== RunStatus.RUNNING ||
      currentCursor.disposition !==
        WorkflowCursorDisposition.ACTIVITY_RUNNING ||
      currentInvocation.status !== InvocationStatus.RUNNING ||
      currentAttempt.status !== AttemptStatus.CLAIMED ||
      attemptEffects.length !== 0 ||
      !hasSameCanonicalJson(run, expectedRunBase) ||
      !hasSameCanonicalJson(invocation, {
        ...expectedInvocationBase,
        status: InvocationStatus.RUNNABLE,
      }) ||
      !hasSameCanonicalJson(workflowCursor, materializedRelease) ||
      !hasSameCanonicalJson(attempt, {
        ...cloneJsonObject(currentAttempt, 'prior workflow attempt'),
        status: AttemptStatus.ABANDONED,
        version: currentAttempt.version + 1,
        lastSequence: sequence,
        updatedAt: event.observed_at,
        abandonment: attempt.abandonment,
      })
    ) {
      throw new ExecutionLedgerProjectionError(
        runId,
        'invalid workflow claim release',
      );
    }
  } else if (event.type === 'workflow-activity-became-uncertain') {
    if (!currentAttempt || !attempt) {
      throw new ExecutionLedgerProjectionError(
        runId,
        'workflow uncertainty lacks its started attempt',
      );
    }
    assertAttemptAdvance(currentAttempt, attempt, event, runId);
    let materializedUncertainty;
    try {
      materializedUncertainty = materializeWorkflowActivityUncertainty({
        currentCursor,
        sequence,
        observedAt: event.observed_at,
      });
    } catch {
      throw new ExecutionLedgerProjectionError(
        runId,
        'workflow uncertainty cursor mismatch',
      );
    }
    const attemptEffects = [...state.effects.values()].filter(
      (candidate) =>
        candidate.invocationId === currentAttempt.invocationId &&
        candidate.requestedBy.attemptId === currentAttempt.attemptId,
    );
    let uncertaintyReason;
    try {
      uncertaintyReason = cloneWorkflowAttemptUncertaintyReason(
        attempt.abandonment,
        'persisted workflow uncertainty reason',
      );
    } catch {
      throw new ExecutionLedgerProjectionError(
        runId,
        'workflow uncertainty reason exceeds its recovery bound',
      );
    }
    if (
      currentRun.status !== RunStatus.RUNNING ||
      currentCursor.disposition !==
        WorkflowCursorDisposition.ACTIVITY_RUNNING ||
      currentInvocation.status !== InvocationStatus.RUNNING ||
      currentAttempt.status !== AttemptStatus.STARTED ||
      attemptEffects.length !== 0 ||
      !hasSameCanonicalJson(run, {
        ...expectedRunBase,
        status: RunStatus.BLOCKED,
      }) ||
      !hasSameCanonicalJson(invocation, {
        ...expectedInvocationBase,
        status: InvocationStatus.UNCERTAIN,
        uncertainty: uncertaintyReason,
      }) ||
      !hasSameCanonicalJson(workflowCursor, materializedUncertainty) ||
      !hasSameCanonicalJson(attempt, {
        ...cloneJsonObject(currentAttempt, 'prior workflow attempt'),
        status: AttemptStatus.ABANDONED,
        version: currentAttempt.version + 1,
        lastSequence: sequence,
        updatedAt: event.observed_at,
        abandonment: uncertaintyReason,
      })
    ) {
      throw new ExecutionLedgerProjectionError(
        runId,
        'invalid workflow activity uncertainty',
      );
    }
  } else if (event.type === 'workflow-activity-succeeded') {
    if (!currentAttempt || !attempt) {
      throw new ExecutionLedgerProjectionError(
        runId,
        'workflow activity success lacks its started attempt',
      );
    }
    assertAttemptAdvance(currentAttempt, attempt, event, runId);
    const verifiedEvidence = validateLedgerAttemptEvidence(
      await payloadReader.readEvidence(attempt.evidenceRef),
      await createLedgerAttemptStart(
        currentRun,
        currentInvocation,
        currentAttempt,
        payloadReader,
      ),
      'persisted workflow activity evidence',
    );
    try {
      assertSupportedWorkflowActivityTerminal(
        verifiedEvidence.terminal,
        verifiedEvidence.evidence,
        currentAttempt.cancellationRequest,
        event.observed_at,
        'persisted workflow activity evidence',
      );
    } catch {
      throw new ExecutionLedgerProjectionError(
        runId,
        'workflow activity evidence lacks durable cancellation authority',
      );
    }
    await assertAttemptEvidenceMatchesManagedEffects(
      verifiedEvidence.evidence,
      currentAttempt,
      state,
      payloadReader,
      effectVerifierRegistry,
      runId,
    );
    const terminal = verifiedEvidence.terminal;
    const terminalSummary = createTerminalSummary(terminal);
    const attemptEffects = [...state.effects.values()].filter(
      (candidate) =>
        candidate.invocationId === currentAttempt.invocationId &&
        candidate.requestedBy.attemptId === currentAttempt.attemptId,
    );
    const nextStep = planPayload.definition.steps[currentCursor.stepIndex + 1];
    const suppressesContinuation = Boolean(
      currentRun.cancellationRequest && nextStep,
    );
    const outputBinding = workflowCursor.outputs[currentCursor.stepIndex];
    let outputPayload;
    let nextSelectedOutput;
    let materializedSuccess;
    try {
      if (suppressesContinuation) {
        if (outputBinding) {
          throw new TypeError(
            'cancelled workflow continuation retained a current-step output.',
          );
        }
        materializedSuccess = {
          completed: false,
          cursor: materializeWorkflowActivityCancellation({
            currentCursor,
            sequence,
            observedAt: event.observed_at,
          }),
        };
      } else {
        if (!outputBinding) {
          throw new TypeError(
            'workflow activity success lacks its output binding.',
          );
        }
        outputPayload = await payloadReader.readWorkflowOutput(
          outputBinding.outputRef,
        );
        nextSelectedOutput = nextStep
          ? selectWorkflowStepOutput(
              nextStep,
              [
                ...resolvedOutputs,
                { binding: outputBinding, payload: outputPayload },
              ],
              'persisted workflow successor',
            )
          : undefined;
        materializedSuccess = materializeWorkflowActivitySuccess({
          currentCursor,
          planPayload,
          planRef: currentCursor.planRef,
          startPayload,
          startRef: currentCursor.startRef,
          outputPayload,
          outputRef: outputBinding.outputRef,
          ...(nextSelectedOutput ? { selectedOutput: nextSelectedOutput } : {}),
          sequence,
          observedAt: event.observed_at,
        });
      }
    } catch {
      throw new ExecutionLedgerProjectionError(
        runId,
        'workflow activity successor derivation mismatch',
      );
    }
    if (
      currentCursor.disposition !==
        WorkflowCursorDisposition.ACTIVITY_RUNNING ||
      currentInvocation.status !== InvocationStatus.RUNNING ||
      currentAttempt.status !== AttemptStatus.STARTED ||
      attemptEffects.length !== 0 ||
      terminal.type !== 'completed' ||
      terminal.attemptId !== currentAttempt.attemptId ||
      (!suppressesContinuation &&
        !hasSameCanonicalJson(outputPayload?.value, terminal.result)) ||
      !hasSameCanonicalJson(workflowCursor, materializedSuccess.cursor) ||
      !hasSameCanonicalJson(attempt, {
        ...cloneJsonObject(currentAttempt, 'prior workflow attempt'),
        status: AttemptStatus.COMPLETED,
        version: currentAttempt.version + 1,
        lastSequence: sequence,
        updatedAt: event.observed_at,
        terminal: terminalSummary,
        evidenceRef: attempt.evidenceRef,
      }) ||
      !hasSameCanonicalJson(invocation, {
        ...expectedInvocationBase,
        status: InvocationStatus.COMPLETED,
        terminal: terminalSummary,
      }) ||
      !hasSameCanonicalJson(run, {
        ...expectedRunBase,
        status: suppressesContinuation
          ? RunStatus.CANCELLED
          : workflowStepCompletionStatus(materializedSuccess),
      })
    ) {
      throw new ExecutionLedgerProjectionError(
        runId,
        'invalid workflow activity success',
      );
    }
    if (suppressesContinuation) {
      if (nextInvocation || nextTimer || nextSignalWait) {
        throw new ExecutionLedgerProjectionError(
          runId,
          'cancelled workflow retains a successor',
        );
      }
    } else {
      await assertWorkflowSuccessorProjection({
        materialized: materializedSuccess,
        nextInvocation,
        nextTimer,
        nextSignalWait,
        run,
        cursor: workflowCursor,
        sequence,
        observedAt: event.observed_at,
        state,
        payloadReader,
        label: 'workflow activity',
      });
    }
  } else if (
    event.type === 'workflow-activity-failed' ||
    event.type === 'workflow-activity-cancelled'
  ) {
    if (!currentAttempt || !attempt) {
      throw new ExecutionLedgerProjectionError(
        runId,
        'workflow activity failure lacks its started attempt',
      );
    }
    assertAttemptAdvance(currentAttempt, attempt, event, runId);
    const verifiedEvidence = validateLedgerAttemptEvidence(
      await payloadReader.readEvidence(attempt.evidenceRef),
      await createLedgerAttemptStart(
        currentRun,
        currentInvocation,
        currentAttempt,
        payloadReader,
      ),
      'persisted failed workflow activity evidence',
    );
    try {
      assertSupportedWorkflowActivityTerminal(
        verifiedEvidence.terminal,
        verifiedEvidence.evidence,
        currentAttempt.cancellationRequest,
        event.observed_at,
        'persisted failed workflow activity evidence',
      );
    } catch {
      throw new ExecutionLedgerProjectionError(
        runId,
        'failed workflow activity evidence is unsupported',
      );
    }
    await assertAttemptEvidenceMatchesManagedEffects(
      verifiedEvidence.evidence,
      currentAttempt,
      state,
      payloadReader,
      effectVerifierRegistry,
      runId,
    );
    const terminal = verifiedEvidence.terminal;
    const terminalSummary = createTerminalSummary(terminal);
    let materializedTerminal;
    try {
      materializedTerminal =
        terminal.type === 'cancelled'
          ? {
              cursor: materializeWorkflowActivityCancellation({
                currentCursor,
                sequence,
                observedAt: event.observed_at,
              }),
            }
          : materializeWorkflowActivityFailure({
              currentCursor,
              planPayload,
              planRef: currentCursor.planRef,
              startPayload,
              startRef: currentCursor.startRef,
              outcome: terminal.type,
              sequence,
              observedAt: event.observed_at,
            });
    } catch {
      throw new ExecutionLedgerProjectionError(
        runId,
        'workflow activity failure cursor derivation mismatch',
      );
    }
    const attemptEffects = [...state.effects.values()].filter(
      (candidate) =>
        candidate.invocationId === currentAttempt.invocationId &&
        candidate.requestedBy.attemptId === currentAttempt.attemptId,
    );
    const terminalStatuses = statusesForTerminal(terminal);
    if (
      currentRun.status !== RunStatus.RUNNING ||
      currentCursor.disposition !==
        WorkflowCursorDisposition.ACTIVITY_RUNNING ||
      currentInvocation.status !== InvocationStatus.RUNNING ||
      currentAttempt.status !== AttemptStatus.STARTED ||
      terminal.type === 'completed' ||
      event.type !==
        (terminal.type === 'cancelled'
          ? 'workflow-activity-cancelled'
          : 'workflow-activity-failed') ||
      terminal.attemptId !== currentAttempt.attemptId ||
      attemptEffects.length !== 0 ||
      !hasSameCanonicalJson(workflowCursor, materializedTerminal.cursor) ||
      !hasSameCanonicalJson(attempt, {
        ...cloneJsonObject(currentAttempt, 'prior workflow attempt'),
        status: terminalStatuses.attempt,
        version: currentAttempt.version + 1,
        lastSequence: sequence,
        updatedAt: event.observed_at,
        terminal: terminalSummary,
        evidenceRef: attempt.evidenceRef,
      }) ||
      !hasSameCanonicalJson(invocation, {
        ...expectedInvocationBase,
        status: terminalStatuses.invocation,
        terminal: terminalSummary,
      }) ||
      !hasSameCanonicalJson(run, {
        ...expectedRunBase,
        status: terminalStatuses.run,
      })
    ) {
      throw new ExecutionLedgerProjectionError(
        runId,
        'invalid workflow activity failure',
      );
    }
  } else {
    if (!reconciliation || !currentAttempt) {
      throw new ExecutionLedgerProjectionError(
        runId,
        'workflow reconciliation lacks its retained uncertain attempt',
      );
    }
    const uncertaintyBySequence = state.eventsBySequence.get(
      reconciliation.uncertaintySequence,
    );
    const uncertaintyById = state.eventsById.get(
      reconciliation.uncertaintyEventId,
    );
    const verifiedEvidence = validateLedgerAttemptEvidence(
      await payloadReader.readEvidence(reconciliation.evidenceRef),
      await createLedgerAttemptStart(
        currentRun,
        currentInvocation,
        currentAttempt,
        payloadReader,
      ),
      'persisted uncertain workflow activity evidence',
    );
    try {
      assertSupportedWorkflowActivityTerminal(
        verifiedEvidence.terminal,
        verifiedEvidence.evidence,
        currentAttempt.cancellationRequest,
        currentAttempt.updatedAt,
        'persisted uncertain workflow activity evidence',
      );
    } catch {
      throw new ExecutionLedgerProjectionError(
        runId,
        'uncertain workflow evidence lacks durable interruption authority',
      );
    }
    await assertAttemptEvidenceMatchesManagedEffects(
      verifiedEvidence.evidence,
      currentAttempt,
      state,
      payloadReader,
      effectVerifierRegistry,
      runId,
    );
    const terminal = verifiedEvidence.terminal;
    const terminalSummary = createTerminalSummary(terminal);
    const completed = terminal.type === 'completed';
    const cancelled = terminal.type === 'cancelled';
    const nextStep = planPayload.definition.steps[currentCursor.stepIndex + 1];
    const suppressesContinuation = Boolean(
      completed && currentRun.cancellationRequest && nextStep,
    );
    let outputPayload;
    /** @type {Record<string, any>} */
    let materializedTerminal;
    if (completed && !suppressesContinuation) {
      const outputBinding = workflowCursor.outputs[currentCursor.stepIndex];
      if (
        !outputBinding ||
        outputBinding.stepId !== currentCursor.stepId ||
        outputBinding.stepIndex !== currentCursor.stepIndex
      ) {
        throw new ExecutionLedgerProjectionError(
          runId,
          'workflow reconciliation lacks its current-step output binding',
        );
      }
      outputPayload = await payloadReader.readWorkflowOutput(
        outputBinding.outputRef,
      );
      try {
        const nextSelectedOutput = nextStep
          ? selectWorkflowStepOutput(
              nextStep,
              [
                ...resolvedOutputs,
                { binding: outputBinding, payload: outputPayload },
              ],
              'persisted uncertain workflow successor',
            )
          : undefined;
        materializedTerminal = materializeUncertainWorkflowActivitySuccess({
          currentCursor,
          planPayload,
          planRef: currentCursor.planRef,
          startPayload,
          startRef: currentCursor.startRef,
          outputPayload,
          outputRef: outputBinding.outputRef,
          ...(nextSelectedOutput ? { selectedOutput: nextSelectedOutput } : {}),
          sequence,
          observedAt: event.observed_at,
        });
      } catch {
        throw new ExecutionLedgerProjectionError(
          runId,
          'uncertain workflow activity successor derivation mismatch',
        );
      }
    } else if (completed || cancelled) {
      if (workflowCursor.outputs[currentCursor.stepIndex]) {
        throw new ExecutionLedgerProjectionError(
          runId,
          'cancelled workflow reconciliation retained a current-step output',
        );
      }
      try {
        materializedTerminal = {
          completed: false,
          cursor: materializeWorkflowActivityCancellation({
            currentCursor,
            sequence,
            observedAt: event.observed_at,
          }),
        };
      } catch {
        throw new ExecutionLedgerProjectionError(
          runId,
          'uncertain workflow activity cancellation derivation mismatch',
        );
      }
    } else {
      try {
        materializedTerminal = materializeUncertainWorkflowActivityFailure({
          currentCursor,
          planPayload,
          planRef: currentCursor.planRef,
          startPayload,
          startRef: currentCursor.startRef,
          outcome: terminal.type,
          sequence,
          observedAt: event.observed_at,
        });
      } catch {
        throw new ExecutionLedgerProjectionError(
          runId,
          'uncertain workflow activity failure derivation mismatch',
        );
      }
    }
    const attemptEffects = [...state.effects.values()].filter(
      (candidate) =>
        candidate.invocationId === currentAttempt.invocationId &&
        candidate.requestedBy.attemptId === currentAttempt.attemptId,
    );
    const expectedReconciledInvocation = cloneJsonObject(
      expectedInvocationBase,
      'expected reconciled workflow invocation',
    );
    delete expectedReconciledInvocation.uncertainty;
    const terminalStatuses = statusesForTerminal(terminal);
    expectedReconciledInvocation.status = terminalStatuses.invocation;
    expectedReconciledInvocation.terminal = terminalSummary;
    if (
      !uncertaintyBySequence ||
      uncertaintyBySequence !== uncertaintyById ||
      currentRun.status !== RunStatus.BLOCKED ||
      currentCursor.disposition !==
        WorkflowCursorDisposition.ACTIVITY_UNCERTAIN ||
      currentInvocation.status !== InvocationStatus.UNCERTAIN ||
      currentAttempt.status !== AttemptStatus.ABANDONED ||
      attemptEffects.length !== 0 ||
      reconciliation.invocationId !== currentInvocation.invocationId ||
      reconciliation.attemptId !== currentAttempt.attemptId ||
      reconciliation.generation !== currentAttempt.generation ||
      reconciliation.coordinatorEpoch !== currentAttempt.coordinatorEpoch ||
      reconciliation.fencingToken !== currentAttempt.fencingToken ||
      event.fence.coordinatorEpoch !== reconciliation.coordinatorEpoch ||
      event.fence.invocationGeneration !== reconciliation.generation ||
      !SUPPORTED_WORKFLOW_ACTIVITY_TERMINAL_TYPES.has(terminal.type) ||
      terminal.attemptId !== currentAttempt.attemptId ||
      !hasSameCanonicalJson(reconciliation.terminal, terminalSummary) ||
      (completed &&
        !suppressesContinuation &&
        !hasSameCanonicalJson(outputPayload?.value, terminal.result)) ||
      !hasExactWorkflowActivityUncertaintyEventLink({
        run: currentRun,
        invocation: currentInvocation,
        workflowCursor: currentCursor,
        attempt: currentAttempt,
        reconciliation,
        uncertaintyEvent: uncertaintyBySequence,
        events: state.eventsBySequence,
        runId,
      }) ||
      !hasSameCanonicalJson(workflowCursor, materializedTerminal.cursor) ||
      !hasSameCanonicalJson(invocation, expectedReconciledInvocation) ||
      !hasSameCanonicalJson(run, {
        ...expectedRunBase,
        status: suppressesContinuation
          ? RunStatus.CANCELLED
          : completed
            ? workflowStepCompletionStatus(materializedTerminal)
            : terminalStatuses.run,
      })
    ) {
      throw new ExecutionLedgerProjectionError(
        runId,
        'invalid uncertain workflow activity reconciliation',
      );
    }
    if (!completed || suppressesContinuation) {
      if (nextInvocation || nextTimer || nextSignalWait) {
        throw new ExecutionLedgerProjectionError(
          runId,
          'terminal reconciled workflow retains a successor',
        );
      }
    } else {
      await assertWorkflowSuccessorProjection({
        materialized: materializedTerminal,
        nextInvocation,
        nextTimer,
        nextSignalWait,
        run,
        cursor: workflowCursor,
        sequence,
        observedAt: event.observed_at,
        state,
        payloadReader,
        label: 'reconciled workflow activity',
      });
    }
  }

  assertEventRequestDigest(
    event,
    currentRun,
    currentInvocation,
    currentAttempt,
    undefined,
    new Map(),
    run,
    invocation,
    attempt,
    undefined,
    undefined,
    reconciliation,
    {
      currentCursor,
      nextCursor: workflowCursor,
      ...(nextInvocation ? { nextInvocation } : {}),
      ...(nextTimer ? { nextTimer } : {}),
      ...(nextSignalWait ? { nextSignalWait } : {}),
    },
    runId,
  );
  state.run = run;
  state.workflowCursor = workflowCursor;
  state.invocations.set(invocation.invocationId, invocation);
  if (attempt) {
    state.attempts.set(
      attemptMapKey(attempt.invocationId, attempt.attemptId),
      attempt,
    );
  }
  if (nextInvocation) {
    state.invocations.set(nextInvocation.invocationId, nextInvocation);
  }
  if (nextTimer) state.timers.set(nextTimer.timerId, nextTimer);
  if (nextSignalWait) {
    state.signalWaits.set(nextSignalWait.signalWaitId, nextSignalWait);
  }
}

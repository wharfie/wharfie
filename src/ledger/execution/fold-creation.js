import {
  EXECUTION_LEDGER_SCHEMA_VERSION,
  ExecutionLedgerProjectionError,
  InvocationStatus,
  RunStatus,
  createManagedEffectDestinationId,
  hasSameCanonicalJson,
} from '../records/execution-ledger-contract.js';
import {
  MANAGED_EFFECT_SUCCESSOR_ACTIVITY_ID,
  assertManagedEffectSuccessorAuthorizationDerived,
  createManagedEffectSuccessorRequestDigest,
  normalizeManagedEffectSuccessorAuthorization,
} from '../records/managed-effect-successor-contract.js';
import {
  materializeFirstWorkflowStep,
  normalizeWorkflowActivityRequest,
} from '../records/workflow-execution-contract.js';
import { assertEventRequestDigest } from './digests.js';
import {
  WorkflowSignalWaitStatus,
  WorkflowTimerStatus,
  normalizeManagedEffectSuccessorRunInput,
} from './snapshots.js';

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
 *   currentInvocation: Record<string, any> | undefined,
 *   currentTimer: Record<string, any> | undefined,
 *   currentSignalWait: Record<string, any> | undefined,
 * }} input - Event and prior fold coordinates.
 * @returns {Promise<void>}
 */
export async function applyWorkflowCreation({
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
}) {
  const activationCount = [invocation, timer, signalWait].filter(
    Boolean,
  ).length;
  if (
    currentRun ||
    currentInvocation ||
    currentTimer ||
    currentSignalWait ||
    state.workflowCursor ||
    !workflowCursor ||
    activationCount !== 1 ||
    nextInvocation ||
    nextTimer ||
    nextSignalWait ||
    signalDelivery ||
    attempt ||
    effect ||
    effects ||
    reconciliation ||
    event.sequence !== 1 ||
    run.status !== RunStatus.RUNNING ||
    run.version !== 1 ||
    run.lastSequence !== 1 ||
    workflowCursor.version !== 1 ||
    workflowCursor.lastSequence !== 1 ||
    run.createdAt !== event.observed_at ||
    run.updatedAt !== event.observed_at ||
    workflowCursor.createdAt !== event.observed_at ||
    workflowCursor.updatedAt !== event.observed_at ||
    run.appId !== workflowCursor.appId ||
    run.revisionId !== workflowCursor.revisionId ||
    run.runId !== workflowCursor.runId ||
    run.trigger.kind !== 'workflow' ||
    run.trigger.workflowId !== workflowCursor.workflowId ||
    run.trigger.planId !== workflowCursor.planId ||
    !hasSameCanonicalJson(run.trigger.planRef, workflowCursor.planRef) ||
    !hasSameCanonicalJson(run.requestRef, workflowCursor.startRef) ||
    event.fence.coordinatorEpoch !== 0 ||
    event.fence.invocationGeneration !== 0
  ) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'invalid workflow run creation',
    );
  }

  const planPayload = await payloadReader.readWorkflowPlan(run.trigger.planRef);
  const startPayload = await payloadReader.readWorkflowStart(run.requestRef);
  let materialized;
  try {
    materialized = materializeFirstWorkflowStep({
      runId,
      planPayload,
      planRef: run.trigger.planRef,
      startPayload,
      startRef: run.requestRef,
      observedAt: event.observed_at,
    });
  } catch {
    throw new ExecutionLedgerProjectionError(
      runId,
      'workflow start materialization mismatch',
    );
  }
  if (
    materialized.planPayload.appId !== run.appId ||
    materialized.planPayload.revisionId !== run.revisionId ||
    materialized.planPayload.workflowId !== run.trigger.workflowId ||
    materialized.planId !== run.trigger.planId ||
    !hasSameCanonicalJson(materialized.cursor, workflowCursor)
  ) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'workflow start derivation mismatch',
    );
  }
  if (materialized.nextActivity) {
    const activity = materialized.nextActivity;
    const activityRequest = normalizeWorkflowActivityRequest(
      await payloadReader.readActivityRequest(invocation?.requestRef),
      'persisted workflow activity request',
    );
    if (
      !invocation ||
      timer ||
      signalWait ||
      invocation.status !== InvocationStatus.RUNNABLE ||
      invocation.generation !== 0 ||
      invocation.version !== 1 ||
      invocation.lastSequence !== 1 ||
      invocation.createdAt !== event.observed_at ||
      invocation.updatedAt !== event.observed_at ||
      run.appId !== invocation.appId ||
      run.revisionId !== invocation.revisionId ||
      activity.invocationId !== invocation.invocationId ||
      activity.activityId !== invocation.activityId ||
      activity.activityId === MANAGED_EFFECT_SUCCESSOR_ACTIVITY_ID ||
      !hasSameCanonicalJson(activity.activityRequest, activityRequest) ||
      !invocation.workflow ||
      !hasSameCanonicalJson(invocation.workflow, {
        workflowId: workflowCursor.workflowId,
        planId: workflowCursor.planId,
        continuationId: workflowCursor.continuationId,
        stepId: workflowCursor.stepId,
        stepIndex: workflowCursor.stepIndex,
      })
    ) {
      throw new ExecutionLedgerProjectionError(
        runId,
        'workflow start activity mismatch',
      );
    }
  } else if (materialized.nextTimer) {
    const expectedTimer = {
      schemaVersion: EXECUTION_LEDGER_SCHEMA_VERSION,
      runId,
      timerId: materialized.nextTimer.timerId,
      appId: run.appId,
      revisionId: run.revisionId,
      workflowId: workflowCursor.workflowId,
      planId: workflowCursor.planId,
      continuationId: materialized.nextTimer.continuationId,
      stepId: materialized.nextTimer.stepId,
      stepIndex: materialized.nextTimer.stepIndex,
      status: WorkflowTimerStatus.WAITING,
      scheduledAt: materialized.nextTimer.scheduledAt,
      dueAt: materialized.nextTimer.dueAt,
      version: 1,
      lastSequence: 1,
      createdAt: event.observed_at,
      updatedAt: event.observed_at,
    };
    if (
      invocation ||
      signalWait ||
      !timer ||
      !hasSameCanonicalJson(timer, expectedTimer)
    ) {
      throw new ExecutionLedgerProjectionError(
        runId,
        'workflow start timer mismatch',
      );
    }
  } else {
    const wait = materialized.nextSignalWait;
    const expectedWait = wait
      ? {
          schemaVersion: EXECUTION_LEDGER_SCHEMA_VERSION,
          runId,
          signalWaitId: wait.signalWaitId,
          appId: run.appId,
          revisionId: run.revisionId,
          workflowId: workflowCursor.workflowId,
          planId: workflowCursor.planId,
          continuationId: wait.continuationId,
          stepId: wait.stepId,
          stepIndex: wait.stepIndex,
          signalId: wait.signalId,
          status: WorkflowSignalWaitStatus.WAITING,
          version: 1,
          lastSequence: 1,
          createdAt: event.observed_at,
          updatedAt: event.observed_at,
        }
      : undefined;
    if (
      invocation ||
      timer ||
      !signalWait ||
      !expectedWait ||
      !hasSameCanonicalJson(signalWait, expectedWait)
    ) {
      throw new ExecutionLedgerProjectionError(
        runId,
        'workflow start signal-wait mismatch',
      );
    }
  }
  assertEventRequestDigest(
    event,
    undefined,
    undefined,
    undefined,
    undefined,
    new Map(),
    run,
    invocation,
    undefined,
    undefined,
    undefined,
    undefined,
    {
      nextCursor: workflowCursor,
      ...(timer ? { nextTimer: timer } : {}),
      ...(signalWait ? { nextSignalWait: signalWait } : {}),
    },
    runId,
  );
  state.run = run;
  state.workflowCursor = workflowCursor;
  if (invocation) state.invocations.set(invocation.invocationId, invocation);
  if (timer) state.timers.set(timer.timerId, timer);
  if (signalWait) {
    state.signalWaits.set(signalWait.signalWaitId, signalWait);
  }
}

/**
 * @param {{
 *   run: Record<string, any>,
 *   invocation: Record<string, any>,
 *   workflowCursor: Record<string, any> | undefined,
 *   nextInvocation: Record<string, any> | undefined,
 *   attempt: Record<string, any> | undefined,
 *   event: Record<string, any>,
 *   state: import('./events.js').FoldState,
 *   runId: string,
 *   payloadReader: ReturnType<typeof import('./payloads.js').createLedgerPayloadReader>,
 *   currentRun: Record<string, any> | undefined,
 *   currentInvocation: Record<string, any> | undefined,
 * }} input - Event and prior fold coordinates.
 * @returns {Promise<void>}
 */
export async function applyActivityRunCreation({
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
}) {
  const isSuccessor = event.type === 'effect-successor-run-created';
  const authorization = isSuccessor
    ? normalizeManagedEffectSuccessorAuthorization(event.payload.authorization)
    : undefined;
  if (
    currentRun ||
    currentInvocation ||
    state.workflowCursor ||
    workflowCursor ||
    nextInvocation ||
    attempt ||
    event.sequence !== 1 ||
    run.status !== RunStatus.RUNNING ||
    run.version !== 1 ||
    run.lastSequence !== 1 ||
    invocation.status !== InvocationStatus.RUNNABLE ||
    invocation.generation !== 0 ||
    invocation.version !== 1 ||
    invocation.lastSequence !== 1 ||
    run.createdAt !== event.observed_at ||
    run.updatedAt !== event.observed_at ||
    invocation.createdAt !== event.observed_at ||
    invocation.updatedAt !== event.observed_at ||
    run.appId !== invocation.appId ||
    run.revisionId !== invocation.revisionId ||
    !hasSameCanonicalJson(run.requestRef, invocation.requestRef) ||
    event.fence.coordinatorEpoch !== 0 ||
    event.fence.invocationGeneration !== 0 ||
    invocation.workflow ||
    (isSuccessor
      ? !authorization ||
        run.runId !== authorization.target.runId ||
        invocation.invocationId !== authorization.target.invocationId ||
        run.revisionId !== authorization.target.revisionId ||
        invocation.activityId !== MANAGED_EFFECT_SUCCESSOR_ACTIVITY_ID ||
        !hasSameCanonicalJson(run.trigger, authorization) ||
        authorization.source.runId === authorization.target.runId ||
        authorization.source.effectId === authorization.target.effectId ||
        authorization.target.destinationEffectId !==
          createManagedEffectDestinationId({
            appId: run.appId,
            runId: run.runId,
            invocationId: invocation.invocationId,
            effectId: authorization.target.effectId,
          })
      : run.trigger.kind !== 'manual' ||
        invocation.activityId === MANAGED_EFFECT_SUCCESSOR_ACTIVITY_ID)
  ) {
    throw new ExecutionLedgerProjectionError(runId, 'invalid run creation');
  }
  const requestEnvelope = await payloadReader.readActivityRequest(
    run.requestRef,
  );
  if (authorization) {
    const target = normalizeManagedEffectSuccessorRunInput(
      requestEnvelope.input,
      'effect successor run input',
    );
    let derivedAuthorization;
    try {
      derivedAuthorization = assertManagedEffectSuccessorAuthorizationDerived({
        appId: run.appId,
        revisionId: run.revisionId,
        request: target.request,
        authorization,
      });
    } catch {
      throw new ExecutionLedgerProjectionError(
        runId,
        'effect successor authorization derivation mismatch',
      );
    }
    if (
      Object.keys(requestEnvelope.callerMetadata).length !== 0 ||
      target.effectId !== authorization.target.effectId ||
      !hasSameCanonicalJson(derivedAuthorization, authorization) ||
      createManagedEffectSuccessorRequestDigest(target.request) !==
        authorization.target.requestDigest
    ) {
      throw new ExecutionLedgerProjectionError(
        runId,
        'effect successor target request mismatch',
      );
    }
  }
  assertEventRequestDigest(
    event,
    undefined,
    undefined,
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

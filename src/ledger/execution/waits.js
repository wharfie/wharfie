import {
  createExecutionPayloadId,
  encodeCanonicalJsonPayload,
} from '../../contracts/execution-payload.js';
import {
  cloneBoundedJsonObject,
  cloneJsonObject,
} from '../../contracts/json-value.js';
import { assertLogicalId } from '../../contracts/logical-id.js';
import {
  AttemptStatus,
  EXECUTION_LEDGER_MAX_EVENT_PAYLOAD_BYTES,
  EXECUTION_LEDGER_MAX_INLINE_PAYLOAD_BYTES,
  EXECUTION_LEDGER_MAX_REFERENCED_PAYLOAD_BYTES,
  EXECUTION_LEDGER_SCHEMA_VERSION,
  ExecutionLedgerConflictError,
  ExecutionLedgerNotFoundError,
  ExecutionLedgerProjectionError,
  ExecutionLedgerTransitionConflictError,
  InvocationStatus,
  RunStatus,
  assertNonnegativeSafeInteger,
  assertOpaqueId,
  assertPositiveSafeInteger,
  hasSameCanonicalJson,
} from '../records/execution-ledger-contract.js';
import {
  WORKFLOW_ACTIVITY_REQUEST_PAYLOAD_SCHEMA as ACTIVITY_REQUEST_PAYLOAD_SCHEMA,
  WORKFLOW_EXECUTION_PAYLOAD_SCHEMA_VERSION,
  WORKFLOW_OUTPUT_PAYLOAD_KIND,
  WORKFLOW_OUTPUT_PAYLOAD_SCHEMA,
  WorkflowCursorDisposition,
  assertWorkflowRunId,
  assertWorkflowTimerId,
  materializeWorkflowActivityCancellation,
  materializeWorkflowCancellationIntent,
  materializeWorkflowSignalAcceptance,
  materializeWorkflowTimerFire,
  normalizeWorkflowOutputPayload,
} from '../records/workflow-execution-contract.js';
import { assertMatchingReceipt, normalizeTransitionOptions } from './commit.js';
import {
  normalizeWorkflowCursorGuard,
  workflowCursorGuard,
} from './cursors.js';
import { createTransitionRequestDigest } from './digests.js';
import {
  createEventRecord,
  eventSnapshots,
  getCurrentGenerationAttempt,
} from './events.js';
import { assertCurrentAttemptFence } from './evidence.js';
import {
  createLedgerPayloadReader,
  putVerifiedPayload,
  readWorkflowCursorOutputs,
} from './payloads.js';
import { classifyWorkflowSignalDelivery } from './signal-rules.js';
import {
  TERMINAL_RUN_STATUSES,
  WorkflowSignalDeliveryStatus,
  WorkflowSignalWaitStatus,
  WorkflowTimerStatus,
  assertSupportedKeys,
  assertWorkflowStoppedAttemptClosureFits,
  createSignalDeliveryIdentityRecord,
  createSignalDeliveryTransitionId,
  createWaitingWorkflowSignalSnapshot,
  createWaitingWorkflowTimerSnapshot,
  createWorkflowTimerFireTransitionId,
  normalizeActor,
  normalizeCancellationReason,
  normalizeObservedAt,
  normalizeWorkflowSignalDeliverySnapshot,
  normalizeWorkflowSignalWaitSnapshot,
  normalizeWorkflowTimerSnapshot,
} from './snapshots.js';
import {
  selectWorkflowStepOutput,
  workflowStepCompletionStatus,
} from './workflow-projection.js';

/** @typedef {{applied: boolean, outcome: 'cancellation-requested'|'terminal-authoritative'|'outcome-uncertain', cancellationDeliveryRequired: boolean, receipt?: Record<string, any>, run: Record<string, any>, workflowCursor: Record<string, any>, invocation?: Record<string, any>, timer?: Record<string, any>, signalWait?: Record<string, any>, attempt?: Record<string, any>}} WorkflowCancellationResult */

/**
 * Return a cursor-aware no-mutation cancellation result for an aggregate
 * whose terminal or retired-unknown state already won the run-head race.
 * Always project the current cursor's activation rather than a caller's
 * possibly stale pre-transition guard.
 * @param {Record<string, any>} state - Verified folded workflow state.
 * @returns {WorkflowCancellationResult} - Current terminal or unknown authority.
 */
function workflowCancellationNoMutationResult(state) {
  const cursor = state.workflowCursor;
  if (!cursor) {
    throw new ExecutionLedgerProjectionError(
      state.run.runId,
      'workflow cancellation result cursor is unavailable',
    );
  }
  /** @type {WorkflowCancellationResult} */
  const result = {
    applied: false,
    outcome:
      state.run.status === RunStatus.RETIRED_UNKNOWN
        ? 'outcome-uncertain'
        : 'terminal-authoritative',
    cancellationDeliveryRequired: false,
    run: cloneJsonObject(state.run, 'run result'),
    workflowCursor: cloneJsonObject(cursor, 'workflow cursor result'),
  };
  if (Object.prototype.hasOwnProperty.call(cursor, 'invocationId')) {
    const invocation = state.invocations.get(cursor.invocationId);
    if (!invocation) {
      throw new ExecutionLedgerProjectionError(
        state.run.runId,
        'workflow cancellation result invocation is unavailable',
      );
    }
    result.invocation = cloneJsonObject(invocation, 'invocation result');
    const attempt = getCurrentGenerationAttempt(
      state,
      invocation,
      state.run.runId,
    );
    if (attempt) {
      result.attempt = cloneJsonObject(attempt, 'attempt result');
    }
    return result;
  }
  if (Object.prototype.hasOwnProperty.call(cursor, 'timerId')) {
    const timer = state.timers.get(cursor.timerId);
    if (!timer) {
      throw new ExecutionLedgerProjectionError(
        state.run.runId,
        'workflow cancellation result timer is unavailable',
      );
    }
    result.timer = cloneJsonObject(timer, 'workflow cancellation timer result');
    return result;
  }
  if (Object.prototype.hasOwnProperty.call(cursor, 'signalWaitId')) {
    const signalWait = state.signalWaits.get(cursor.signalWaitId);
    if (!signalWait) {
      throw new ExecutionLedgerProjectionError(
        state.run.runId,
        'workflow cancellation result signal wait is unavailable',
      );
    }
    result.signalWait = cloneJsonObject(
      signalWait,
      'workflow cancellation signal wait result',
    );
    return result;
  }
  throw new ExecutionLedgerProjectionError(
    state.run.runId,
    'workflow cancellation result activation is unavailable',
  );
}

/**
 * @typedef {{
 *   payloadStore: Parameters<typeof import('./payloads.js').putVerifiedPayload>[0],
 *   now: () => number,
 * } &
 * Pick<ReturnType<typeof import('./history.js').bindHistory>, 'readVerifiedRun' | 'readSignalDeliveryIdentityRecord'> &
 * Pick<ReturnType<typeof import('./commit.js').bindCommit>, 'getTransitionReceipt' | 'existingTransitionResult' | 'appendOrReplay'> &
 * Pick<ReturnType<typeof import('./workflow-activities.js').bindWorkflowActivities>, 'verifyWorkflowCursorActivity'>} WaitsCapabilities
 */

// Plan timer, signal and workflow cancellation transitions.
export const bindWaits = (
  /** @type {WaitsCapabilities} */ {
    getTransitionReceipt,
    existingTransitionResult,
    readVerifiedRun,
    appendOrReplay,
    payloadStore,
    now,
    readSignalDeliveryIdentityRecord,
    verifyWorkflowCursorActivity,
  },
) => {
  /**
   * Classify a durable workflow state that already settles run-level
   * cancellation without a new append: an already-retained first-wins request,
   * or a terminal or retired-unknown run. Always checks and returns the
   * current cursor's activation rather than a caller's possibly stale
   * pre-transition activation identity.
   * @param {Record<string, any>} durableState - Fresh verified workflow fold.
   * @param {{common: {runId: string, transitionId: string, expectedVersion: number, actor: {kind: string, id: string}, observedAt: number, coordinatorEpoch: number}, requestId: string, reason: Record<string, any>, requestDigest: string}} request - Normalized caller cancellation request.
   * @returns {Promise<WorkflowCancellationResult | undefined>} - Authoritative no-append result, if settled.
   */
  async function classifyDurableWorkflowCancellation(durableState, request) {
    if (
      durableState.run.trigger?.kind !== 'workflow' ||
      !durableState.workflowCursor
    ) {
      throw new ExecutionLedgerConflictError(
        request.common.runId,
        'requestWorkflowRunCancellation requires a workflow run',
      );
    }
    const cursor = durableState.workflowCursor;
    const retainedRequest = durableState.run.cancellationRequest;
    if (retainedRequest) {
      if (Object.prototype.hasOwnProperty.call(cursor, 'invocationId')) {
        const cursorInvocation = durableState.invocations.get(
          cursor.invocationId,
        );
        const cursorAttempt = cursorInvocation
          ? getCurrentGenerationAttempt(
              durableState,
              cursorInvocation,
              request.common.runId,
            )
          : undefined;
        const attemptHasRequest = Boolean(
          cursorAttempt &&
          Object.prototype.hasOwnProperty.call(
            cursorAttempt,
            'cancellationRequest',
          ),
        );
        if (
          !cursorInvocation ||
          !hasSameCanonicalJson(
            cursorInvocation.cancellationRequest,
            retainedRequest,
          ) ||
          (attemptHasRequest &&
            !hasSameCanonicalJson(
              cursorAttempt?.cancellationRequest,
              retainedRequest,
            )) ||
          (!attemptHasRequest &&
            cursorAttempt &&
            cursorAttempt.status !== AttemptStatus.ABANDONED)
        ) {
          throw new ExecutionLedgerProjectionError(
            request.common.runId,
            'retained workflow cancellation request projection mismatch',
          );
        }
      } else if (Object.prototype.hasOwnProperty.call(cursor, 'timerId')) {
        const cursorTimer = durableState.timers.get(cursor.timerId);
        if (
          !cursorTimer ||
          !hasSameCanonicalJson(
            cursorTimer.cancellationRequest,
            retainedRequest,
          )
        ) {
          throw new ExecutionLedgerProjectionError(
            request.common.runId,
            'retained workflow cancellation request projection mismatch',
          );
        }
      } else if (Object.prototype.hasOwnProperty.call(cursor, 'signalWaitId')) {
        const cursorSignalWait = durableState.signalWaits.get(
          cursor.signalWaitId,
        );
        if (
          !cursorSignalWait ||
          !hasSameCanonicalJson(
            cursorSignalWait.cancellationRequest,
            retainedRequest,
          )
        ) {
          throw new ExecutionLedgerProjectionError(
            request.common.runId,
            'retained workflow cancellation request projection mismatch',
          );
        }
      } else {
        throw new ExecutionLedgerProjectionError(
          request.common.runId,
          'retained workflow cancellation request projection mismatch',
        );
      }

      const retainedReceipt = await getTransitionReceipt(
        request.common.runId,
        retainedRequest.transitionId,
      );
      if (
        !retainedReceipt ||
        retainedReceipt.type !== 'workflow-cancellation-requested'
      ) {
        throw new ExecutionLedgerProjectionError(
          request.common.runId,
          'retained workflow cancellation request receipt missing',
        );
      }
      if (
        request.requestId === retainedRequest.requestId &&
        (!hasSameCanonicalJson(request.common.actor, retainedRequest.actor) ||
          !hasSameCanonicalJson(request.reason, retainedRequest.reason))
      ) {
        throw new ExecutionLedgerTransitionConflictError(
          request.common.runId,
          request.common.transitionId,
        );
      }
      if (request.common.transitionId === retainedRequest.transitionId) {
        assertMatchingReceipt(
          durableState,
          retainedReceipt,
          request.requestDigest,
        );
      }
      const replayed = await existingTransitionResult(
        durableState,
        /** @type {Record<string, any>} */ (retainedReceipt),
      );
      const replayedInvocation = replayed.invocation
        ? durableState.invocations.get(replayed.invocation.invocationId)
        : undefined;
      const replayedAttempt =
        !replayed.attempt && replayedInvocation
          ? getCurrentGenerationAttempt(
              durableState,
              replayedInvocation,
              request.common.runId,
            )
          : undefined;
      return /** @type {WorkflowCancellationResult} */ ({
        ...replayed,
        ...(replayedAttempt
          ? {
              attempt: cloneJsonObject(
                replayedAttempt,
                'workflow cancellation attempt result',
              ),
            }
          : {}),
        outcome: 'cancellation-requested',
        cancellationDeliveryRequired: false,
      });
    }
    if (
      TERMINAL_RUN_STATUSES.has(durableState.run.status) ||
      durableState.run.status === RunStatus.RETIRED_UNKNOWN
    ) {
      return workflowCancellationNoMutationResult(durableState);
    }
    return undefined;
  }

  /**
   * Cancel a timer or signal wait without inventing an activity invocation.
   * @param {Record<string, any>} value - Normalized public request.
   * @param {{runId: string, transitionId: string, expectedVersion: number, actor: {kind: string, id: string}, observedAt: number, coordinatorEpoch: number}} common - Normalized transition coordinates.
   * @returns {Promise<WorkflowCancellationResult>} - Durable cancellation result.
   */
  async function requestWorkflowWaitCancellation(value, common) {
    const hasTimer = Object.prototype.hasOwnProperty.call(value, 'timerId');
    const hasSignal = Object.prototype.hasOwnProperty.call(
      value,
      'signalWaitId',
    );
    if (hasTimer === hasSignal) {
      throw new TypeError(
        'requestWorkflowRunCancellation must name exactly one waiting activation.',
      );
    }
    const forbidden = [
      'invocationId',
      'expectedGeneration',
      'attemptId',
      'fencingToken',
    ];
    if (
      forbidden.some((field) =>
        Object.prototype.hasOwnProperty.call(value, field),
      )
    ) {
      throw new TypeError(
        'requestWorkflowRunCancellation waiting activation must not include activity fencing fields.',
      );
    }
    const mismatchedVersionField = hasTimer
      ? 'expectedSignalWaitVersion'
      : 'expectedTimerVersion';
    if (Object.prototype.hasOwnProperty.call(value, mismatchedVersionField)) {
      throw new TypeError(
        `requestWorkflowRunCancellation waiting activation must not include ${mismatchedVersionField}.`,
      );
    }
    if (common.coordinatorEpoch !== 0) {
      throw new TypeError(
        'requestWorkflowRunCancellation waiting activation coordinatorEpoch must be zero.',
      );
    }
    const activationId = hasTimer
      ? assertOpaqueId(value.timerId, 'requestWorkflowRunCancellation.timerId')
      : assertOpaqueId(
          value.signalWaitId,
          'requestWorkflowRunCancellation.signalWaitId',
        );
    const expectedActivationVersion = assertPositiveSafeInteger(
      hasTimer ? value.expectedTimerVersion : value.expectedSignalWaitVersion,
      hasTimer
        ? 'requestWorkflowRunCancellation.expectedTimerVersion'
        : 'requestWorkflowRunCancellation.expectedSignalWaitVersion',
    );
    const guard = normalizeWorkflowCursorGuard(
      value.cursor,
      'requestWorkflowRunCancellation.cursor',
    );
    const requestId = assertOpaqueId(
      value.requestId,
      'requestWorkflowRunCancellation.requestId',
    );
    const reason = normalizeCancellationReason(
      value.reason,
      'requestWorkflowRunCancellation.reason',
    );
    const digestValue = {
      runId: common.runId,
      activation: hasTimer
        ? {
            kind: 'timer',
            timerId: activationId,
            expectedTimerVersion: expectedActivationVersion,
          }
        : {
            kind: 'signal',
            signalWaitId: activationId,
            expectedSignalWaitVersion: expectedActivationVersion,
          },
      cursor: guard,
      expectedVersion: common.expectedVersion,
      transitionId: common.transitionId,
      requestId,
      reason,
      actor: common.actor,
      coordinatorEpoch: 0,
    };
    const requestDigest = createTransitionRequestDigest(
      'workflow-cancellation-requested',
      digestValue,
    );
    const classificationInput = {
      common,
      requestId,
      reason,
      requestDigest,
    };
    const state = await readVerifiedRun(common.runId);
    if (!state) throw new ExecutionLedgerNotFoundError(common.runId);
    const settled = await classifyDurableWorkflowCancellation(
      state,
      classificationInput,
    );
    if (settled) return settled;
    const cursor = state.workflowCursor;
    if (!cursor) {
      throw new ExecutionLedgerConflictError(
        common.runId,
        'requestWorkflowRunCancellation requires a workflow run',
      );
    }
    const activation = hasTimer
      ? state.timers.get(activationId)
      : state.signalWaits.get(activationId);
    const isWaiting = hasTimer
      ? cursor.disposition === WorkflowCursorDisposition.TIMER_WAITING &&
        cursor.timerId === activationId &&
        activation?.status === WorkflowTimerStatus.WAITING
      : cursor.disposition === WorkflowCursorDisposition.SIGNAL_WAITING &&
        cursor.signalWaitId === activationId &&
        activation?.status === WorkflowSignalWaitStatus.WAITING;
    if (
      state.run.status !== RunStatus.RUNNING ||
      !isWaiting ||
      !activation ||
      state.head.version !== common.expectedVersion ||
      activation.version !== expectedActivationVersion ||
      !hasSameCanonicalJson(workflowCursorGuard(cursor), guard)
    ) {
      throw new ExecutionLedgerConflictError(
        common.runId,
        'workflow waiting activation is not current',
      );
    }
    if (
      common.observedAt < state.run.updatedAt ||
      common.observedAt < cursor.updatedAt ||
      common.observedAt < activation.updatedAt
    ) {
      throw new ExecutionLedgerConflictError(
        common.runId,
        'workflow cancellation observation precedes durable state',
      );
    }
    const sequence = state.head.sequence + 1;
    const cancellationRequest = {
      requestId,
      transitionId: common.transitionId,
      requestedAt: common.observedAt,
      actor: common.actor,
      reason,
    };
    const nextRun = {
      ...cloneJsonObject(state.run, 'current workflow run'),
      status: RunStatus.CANCELLED,
      version: state.run.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
      cancellationRequest,
    };
    const nextWorkflowCursor = materializeWorkflowActivityCancellation({
      currentCursor: cursor,
      sequence,
      observedAt: common.observedAt,
    });
    const nextActivation = {
      ...cloneJsonObject(activation, 'current workflow wait'),
      status: hasTimer
        ? WorkflowTimerStatus.CANCELLED
        : WorkflowSignalWaitStatus.CANCELLED,
      version: activation.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
      cancellationRequest,
    };
    const event = createEventRecord(
      common.runId,
      sequence,
      common.transitionId,
      requestDigest,
      'workflow-cancellation-requested',
      common.observedAt,
      common.actor,
      { coordinatorEpoch: 0, invocationGeneration: 0 },
      {
        run: nextRun,
        workflowCursor: nextWorkflowCursor,
        [hasTimer ? 'timer' : 'signalWait']: nextActivation,
      },
    );
    let result;
    try {
      result = await appendOrReplay(
        /** @type {any} */ ({
          state,
          runId: common.runId,
          transitionId: common.transitionId,
          requestDigest,
          event,
          nextRun,
          nextInvocation: undefined,
          nextWorkflowCursor,
          ...(hasTimer
            ? { currentTimer: activation, nextTimer: nextActivation }
            : {
                currentSignalWait: activation,
                nextSignalWait: nextActivation,
              }),
        }),
      );
    } catch (error) {
      if (!(error instanceof ExecutionLedgerConflictError)) throw error;
      const racedState = await readVerifiedRun(common.runId);
      if (!racedState) throw error;
      const raced = await classifyDurableWorkflowCancellation(
        racedState,
        classificationInput,
      );
      if (raced) return raced;
      throw error;
    }
    return /** @type {WorkflowCancellationResult} */ ({
      ...result,
      outcome: 'cancellation-requested',
      cancellationDeliveryRequired: false,
    });
  }

  /**
   * Publish and project the single successor selected by a pure workflow wait
   * completion. A terminal materialization returns an empty object.
   * @param {Record<string, any>} materialized - Pure contract materialization.
   * @param {Record<string, any>} state - Current verified run state.
   * @param {number} sequence - Creating event sequence.
   * @param {number} observedAt - Creating event timestamp.
   * @param {string} label - Payload publication context.
   * @returns {Promise<{nextInvocation?: Record<string, any>, nextTimer?: Record<string, any>, nextSignalWait?: Record<string, any>}>} - Published successor snapshots.
   */
  async function createWorkflowSuccessorSnapshots(
    materialized,
    state,
    sequence,
    observedAt,
    label,
  ) {
    if (materialized.nextActivity) {
      const activity = materialized.nextActivity;
      const requestRef = await putVerifiedPayload(payloadStore, {
        value: activity.activityRequest,
        payloadSchema: ACTIVITY_REQUEST_PAYLOAD_SCHEMA,
        label: `${label}.requestRef`,
      });
      return {
        nextInvocation: {
          schemaVersion: EXECUTION_LEDGER_SCHEMA_VERSION,
          runId: state.run.runId,
          invocationId: activity.invocationId,
          appId: state.run.appId,
          revisionId: state.run.revisionId,
          activityId: activity.activityId,
          requestRef,
          status: InvocationStatus.RUNNABLE,
          generation: 0,
          version: 1,
          lastSequence: sequence,
          createdAt: observedAt,
          updatedAt: observedAt,
          workflow: {
            workflowId: materialized.cursor.workflowId,
            planId: materialized.cursor.planId,
            continuationId: activity.continuationId,
            stepId: activity.stepId,
            stepIndex: activity.stepIndex,
          },
        },
      };
    }
    if (materialized.nextTimer) {
      return {
        nextTimer: createWaitingWorkflowTimerSnapshot(
          state.run,
          materialized.cursor,
          materialized.nextTimer,
          sequence,
          observedAt,
        ),
      };
    }
    if (materialized.nextSignalWait) {
      return {
        nextSignalWait: createWaitingWorkflowSignalSnapshot(
          state.run,
          materialized.cursor,
          materialized.nextSignalWait,
          sequence,
          observedAt,
        ),
      };
    }
    return {};
  }

  /**
   * Fire one exact due workflow timer. The timer identity is also the stable
   * transition identity, so concurrent coordinators converge on one receipt.
   * @param {{runId: string, timerId: string, actor?: {kind: string, id: string}, observedAt?: number}} options - Exact timer fire request.
   * @param {number} [retry] - Bounded internal CAS retry count.
   * @returns {Promise<Record<string, any>>} - Applied, replayed, not-due, or no-longer-waiting result.
   */
  async function fireWorkflowTimer(options, retry = 0) {
    const value = cloneBoundedJsonObject(
      options,
      EXECUTION_LEDGER_MAX_INLINE_PAYLOAD_BYTES,
      'fireWorkflowTimer',
    );
    assertSupportedKeys(
      value,
      ['runId', 'timerId', 'actor', 'observedAt'],
      'fireWorkflowTimer',
    );
    assertWorkflowRunId(value.runId, 'fireWorkflowTimer.runId');
    assertWorkflowTimerId(value.timerId, 'fireWorkflowTimer.timerId');
    const runId = value.runId;
    const timerId = value.timerId;
    const actor = normalizeActor(value.actor);
    const observedAt = normalizeObservedAt(
      value.observedAt === undefined ? now() : value.observedAt,
      'fireWorkflowTimer.observedAt',
    );
    const transitionId = createWorkflowTimerFireTransitionId(runId, timerId);
    const state = await readVerifiedRun(runId);
    if (!state) throw new ExecutionLedgerConflictError(runId);

    const existing = await getTransitionReceipt(runId, transitionId);
    if (existing) {
      const event = state.events[existing.sequence - 1];
      const snapshots = event ? eventSnapshots(event, runId) : undefined;
      if (
        event?.type !== 'workflow-timer-fired' ||
        snapshots?.timer?.timerId !== timerId ||
        !hasSameCanonicalJson(event.actor, actor)
      ) {
        throw new ExecutionLedgerTransitionConflictError(runId, transitionId);
      }
      return {
        ...(await existingTransitionResult(state, existing)),
        outcome: 'fired',
      };
    }

    const cursor = state.workflowCursor;
    const currentTimer = state.timers.get(timerId);
    if (
      state.run.status !== RunStatus.RUNNING ||
      !cursor ||
      cursor.disposition !== WorkflowCursorDisposition.TIMER_WAITING ||
      cursor.timerId !== timerId ||
      !currentTimer ||
      currentTimer.status !== WorkflowTimerStatus.WAITING
    ) {
      return {
        applied: false,
        outcome: 'not-waiting',
        run: cloneJsonObject(state.run, 'timer fire run result'),
        ...(cursor
          ? {
              workflowCursor: cloneJsonObject(
                cursor,
                'timer fire cursor result',
              ),
            }
          : {}),
        ...(currentTimer
          ? { timer: cloneJsonObject(currentTimer, 'timer fire timer result') }
          : {}),
      };
    }
    if (observedAt < currentTimer.dueAt) {
      return {
        applied: false,
        outcome: 'not-due',
        run: cloneJsonObject(state.run, 'timer fire run result'),
        workflowCursor: cloneJsonObject(cursor, 'timer fire cursor result'),
        timer: cloneJsonObject(currentTimer, 'timer fire timer result'),
      };
    }
    if (
      observedAt < state.run.updatedAt ||
      observedAt < cursor.updatedAt ||
      observedAt < currentTimer.updatedAt
    ) {
      throw new ExecutionLedgerConflictError(
        runId,
        'workflow timer observation precedes durable state',
      );
    }

    const payloadReader = createLedgerPayloadReader(payloadStore, runId);
    const planPayload = await payloadReader.readWorkflowPlan(cursor.planRef);
    const startPayload = await payloadReader.readWorkflowStart(cursor.startRef);
    const resolvedOutputs = await readWorkflowCursorOutputs(
      cursor,
      payloadReader,
    );
    const outputPayload = normalizeWorkflowOutputPayload(
      {
        schemaVersion: WORKFLOW_EXECUTION_PAYLOAD_SCHEMA_VERSION,
        kind: WORKFLOW_OUTPUT_PAYLOAD_KIND,
        value: {
          scheduledAt: currentTimer.scheduledAt,
          dueAt: currentTimer.dueAt,
          firedAt: observedAt,
        },
      },
      'fireWorkflowTimer.output',
    );
    const outputRef = await putVerifiedPayload(payloadStore, {
      value: outputPayload,
      payloadSchema: WORKFLOW_OUTPUT_PAYLOAD_SCHEMA,
      label: 'fireWorkflowTimer.outputRef',
    });
    const nextStep = planPayload.definition.steps[cursor.stepIndex + 1];
    const selectedOutput =
      nextStep?.kind === 'activity' &&
      nextStep.input.kind === 'step-output' &&
      nextStep.input.step !== cursor.stepId
        ? selectWorkflowStepOutput(
            nextStep,
            resolvedOutputs,
            'fireWorkflowTimer successor',
          )
        : undefined;
    const sequence = state.head.sequence + 1;
    const materialized = materializeWorkflowTimerFire({
      currentCursor: cursor,
      planPayload,
      planRef: cursor.planRef,
      startPayload,
      startRef: cursor.startRef,
      outputPayload,
      outputRef,
      ...(selectedOutput ? { selectedOutput } : {}),
      sequence,
      observedAt,
    });
    const successors = await createWorkflowSuccessorSnapshots(
      materialized,
      state,
      sequence,
      observedAt,
      'fireWorkflowTimer.successor',
    );
    const timer = normalizeWorkflowTimerSnapshot(
      {
        ...cloneJsonObject(currentTimer, 'current workflow timer'),
        status: WorkflowTimerStatus.FIRED,
        firedAt: observedAt,
        outputRef,
        version: currentTimer.version + 1,
        lastSequence: sequence,
        updatedAt: observedAt,
      },
      runId,
    );
    const nextRun = {
      ...cloneJsonObject(state.run, 'current workflow run'),
      status: workflowStepCompletionStatus(materialized),
      version: state.run.version + 1,
      lastSequence: sequence,
      updatedAt: observedAt,
    };
    const requestDigest = createTransitionRequestDigest(
      'workflow-timer-fired',
      {
        runId,
        timerId,
        cursor: workflowCursorGuard(cursor),
        expectedVersion: state.run.version,
        expectedTimerVersion: currentTimer.version,
        transitionId,
        actor,
        coordinatorEpoch: 0,
      },
    );
    const event = createEventRecord(
      runId,
      sequence,
      transitionId,
      requestDigest,
      'workflow-timer-fired',
      observedAt,
      actor,
      { coordinatorEpoch: 0, invocationGeneration: 0 },
      {
        run: nextRun,
        workflowCursor: materialized.cursor,
        timer,
        ...(successors.nextInvocation
          ? { nextInvocation: successors.nextInvocation }
          : {}),
        ...(successors.nextTimer ? { nextTimer: successors.nextTimer } : {}),
        ...(successors.nextSignalWait
          ? { nextSignalWait: successors.nextSignalWait }
          : {}),
      },
    );
    let result;
    try {
      result = await appendOrReplay(
        /** @type {any} */ ({
          state,
          runId,
          transitionId,
          requestDigest,
          event,
          nextRun,
          nextInvocation: undefined,
          nextTimer: timer,
          currentTimer,
          nextAdditionalInvocation: successors.nextInvocation,
          nextAdditionalTimer: successors.nextTimer,
          nextAdditionalSignalWait: successors.nextSignalWait,
          nextWorkflowCursor: materialized.cursor,
        }),
      );
    } catch (error) {
      if (!(error instanceof ExecutionLedgerConflictError) || retry >= 2) {
        throw error;
      }
      return await fireWorkflowTimer(options, retry + 1);
    }
    return { ...result, outcome: 'fired' };
  }

  /**
   * Deliver one app-scoped signal identity. Accepted and rejected deliveries
   * are both durable decisions; an unknown run publishes no payload and writes
   * no identity.
   * @param {{appId: string, runId: string, signalId: string, deliveryId: string, payload: any, actor?: {kind: string, id: string}, observedAt?: number}} options - Stable signal delivery request.
   * @param {number} [retry] - Bounded internal CAS retry count.
   * @returns {Promise<Record<string, any>>} - Accepted, rejected, replayed, or unknown-run result.
   */
  async function deliverWorkflowSignal(options, retry = 0) {
    const value = cloneBoundedJsonObject(
      options,
      EXECUTION_LEDGER_MAX_REFERENCED_PAYLOAD_BYTES,
      'deliverWorkflowSignal',
    );
    assertSupportedKeys(
      value,
      [
        'appId',
        'runId',
        'signalId',
        'deliveryId',
        'payload',
        'actor',
        'observedAt',
      ],
      'deliverWorkflowSignal',
    );
    assertLogicalId(value.appId, 'deliverWorkflowSignal.appId');
    assertWorkflowRunId(value.runId, 'deliverWorkflowSignal.runId');
    assertLogicalId(value.signalId, 'deliverWorkflowSignal.signalId');
    const appId = value.appId;
    const runId = value.runId;
    const signalId = value.signalId;
    const deliveryId = assertOpaqueId(
      value.deliveryId,
      'deliverWorkflowSignal.deliveryId',
    );
    const actor = normalizeActor(value.actor);
    const observedAt = normalizeObservedAt(
      value.observedAt === undefined ? now() : value.observedAt,
      'deliverWorkflowSignal.observedAt',
    );
    const outputPayload = normalizeWorkflowOutputPayload(
      {
        schemaVersion: WORKFLOW_EXECUTION_PAYLOAD_SCHEMA_VERSION,
        kind: WORKFLOW_OUTPUT_PAYLOAD_KIND,
        value: value.payload,
      },
      'deliverWorkflowSignal.payload',
      'signal',
    );
    const payloadId = createExecutionPayloadId(
      encodeCanonicalJsonPayload(outputPayload),
    );
    const transitionId = createSignalDeliveryTransitionId(appId, deliveryId);
    const requestDigest = createTransitionRequestDigest(
      'workflow-signal-delivery',
      {
        appId,
        runId,
        deliveryId,
        signalId,
        payloadId,
        actor,
        transitionId,
      },
    );
    const identityInput = {
      appId,
      runId,
      deliveryId,
      signalId,
      payloadId,
      actor,
      transitionId,
      requestDigest,
    };
    const expectedIdentity = createSignalDeliveryIdentityRecord(identityInput);

    /**
     * Derive the public decision from the durable delivery snapshot. A losing
     * caller may have classified the signal against a different run head than
     * the exact-identity caller that committed the decision.
     * @param {Record<string, any>} result - Applied or replayed transition.
     * @returns {Record<string, any>} Durable public signal outcome.
     */
    function signalDecisionResult(result) {
      const delivery = result.signalDelivery;
      if (delivery?.status === WorkflowSignalDeliveryStatus.ACCEPTED) {
        /** @type {Record<string, any>} */
        const accepted = { ...result, outcome: 'accepted' };
        delete accepted.rejectionReason;
        return accepted;
      }
      if (
        delivery?.status === WorkflowSignalDeliveryStatus.REJECTED &&
        typeof delivery.rejectionReason === 'string'
      ) {
        return {
          ...result,
          outcome: 'rejected',
          rejectionReason: delivery.rejectionReason,
        };
      }
      throw new ExecutionLedgerProjectionError(
        runId,
        'signal delivery result lacks a durable decision',
      );
    }

    const existingIdentity = await readSignalDeliveryIdentityRecord(
      appId,
      deliveryId,
    );
    if (
      existingIdentity &&
      !hasSameCanonicalJson(existingIdentity, expectedIdentity)
    ) {
      throw new ExecutionLedgerTransitionConflictError(
        existingIdentity.target_run_id,
        transitionId,
      );
    }

    const state = await readVerifiedRun(runId);
    if (!state || state.run.appId !== appId) {
      return { applied: false, outcome: 'unknown-run' };
    }
    if (existingIdentity) {
      const receipt = await getTransitionReceipt(runId, transitionId);
      if (!receipt || receipt.request_digest !== requestDigest) {
        throw new ExecutionLedgerProjectionError(
          runId,
          'signal delivery identity lacks its run receipt',
        );
      }
      const result = await existingTransitionResult(state, receipt);
      return signalDecisionResult(result);
    }

    /**
     * Resolve a lost transaction race through the app-scoped identity row so
     * cross-run/content reuse reports the durable winner, while an exact race
     * replays that winner's receipt.
     * @param {Record<string, any>} input - Validated append input.
     * @returns {Promise<Record<string, any>>} - Applied or replayed durable decision.
     */
    async function appendSignalDecision(input) {
      try {
        return await appendOrReplay(/** @type {any} */ (input));
      } catch (error) {
        if (!(error instanceof ExecutionLedgerConflictError)) throw error;
        const identity = await readSignalDeliveryIdentityRecord(
          appId,
          deliveryId,
        );
        if (!identity) {
          if (retry >= 2) throw error;
          return await deliverWorkflowSignal(options, retry + 1);
        }
        if (!hasSameCanonicalJson(identity, expectedIdentity)) {
          throw new ExecutionLedgerTransitionConflictError(
            identity.target_run_id,
            transitionId,
          );
        }
        const raced = await readVerifiedRun(runId);
        const receipt = await getTransitionReceipt(runId, transitionId);
        if (!raced || !receipt || receipt.request_digest !== requestDigest) {
          throw new ExecutionLedgerProjectionError(
            runId,
            'signal delivery winner lacks its exact receipt',
          );
        }
        return await existingTransitionResult(raced, receipt);
      }
    }

    const cursor = state.workflowCursor;
    if (!cursor || state.run.trigger?.kind !== 'workflow') {
      return { applied: false, outcome: 'unknown-run' };
    }
    const payloadReader = createLedgerPayloadReader(payloadStore, runId);
    const planPayload = await payloadReader.readWorkflowPlan(cursor.planRef);
    const currentWait = cursor.signalWaitId
      ? state.signalWaits.get(cursor.signalWaitId)
      : undefined;
    if (
      observedAt < state.run.updatedAt ||
      observedAt < cursor.updatedAt ||
      (currentWait && observedAt < currentWait.updatedAt)
    ) {
      throw new ExecutionLedgerConflictError(
        runId,
        'workflow signal observation precedes durable state',
      );
    }
    const decision = classifyWorkflowSignalDelivery(
      state.run,
      cursor,
      currentWait,
      planPayload,
      signalId,
    );
    const accepts = decision.accepts;

    const payloadRef = await putVerifiedPayload(payloadStore, {
      value: outputPayload,
      payloadSchema: WORKFLOW_OUTPUT_PAYLOAD_SCHEMA,
      label: 'deliverWorkflowSignal.payloadRef',
    });
    if (payloadRef.payloadId !== payloadId) {
      throw new ExecutionLedgerProjectionError(
        runId,
        'signal delivery payload publication changed identity',
      );
    }
    const sequence = state.head.sequence + 1;
    const signalDelivery = normalizeWorkflowSignalDeliverySnapshot(
      {
        schemaVersion: EXECUTION_LEDGER_SCHEMA_VERSION,
        runId,
        deliveryId,
        appId,
        signalId,
        payloadRef,
        actor,
        status: accepts
          ? WorkflowSignalDeliveryStatus.ACCEPTED
          : WorkflowSignalDeliveryStatus.REJECTED,
        ...(accepts
          ? {
              signalWaitId: /** @type {Record<string, any>} */ (currentWait)
                .signalWaitId,
            }
          : { rejectionReason: decision.rejectionReason }),
        version: 1,
        lastSequence: sequence,
        observedAt,
      },
      runId,
    );

    if (!accepts) {
      const nextRun = {
        ...cloneJsonObject(state.run, 'current workflow run'),
        version: state.run.version + 1,
        lastSequence: sequence,
        updatedAt: observedAt,
      };
      const event = createEventRecord(
        runId,
        sequence,
        transitionId,
        requestDigest,
        'workflow-signal-rejected',
        observedAt,
        actor,
        { coordinatorEpoch: 0, invocationGeneration: 0 },
        { run: nextRun, signalDelivery },
      );
      const result = await appendSignalDecision({
        state,
        runId,
        transitionId,
        requestDigest,
        event,
        nextRun,
        nextInvocation: undefined,
        nextSignalDelivery: signalDelivery,
        signalDeliveryIdentityRecord: expectedIdentity,
      });
      return signalDecisionResult(result);
    }

    const wait = /** @type {Record<string, any>} */ (currentWait);
    const startPayload = await payloadReader.readWorkflowStart(cursor.startRef);
    const resolvedOutputs = await readWorkflowCursorOutputs(
      cursor,
      payloadReader,
    );
    const nextStep = planPayload.definition.steps[cursor.stepIndex + 1];
    const selectedOutput =
      nextStep?.kind === 'activity' &&
      nextStep.input.kind === 'step-output' &&
      nextStep.input.step !== cursor.stepId
        ? selectWorkflowStepOutput(
            nextStep,
            resolvedOutputs,
            'deliverWorkflowSignal successor',
          )
        : undefined;
    const materialized = materializeWorkflowSignalAcceptance({
      currentCursor: cursor,
      planPayload,
      planRef: cursor.planRef,
      startPayload,
      startRef: cursor.startRef,
      outputPayload,
      outputRef: payloadRef,
      ...(selectedOutput ? { selectedOutput } : {}),
      sequence,
      observedAt,
    });
    const successors = await createWorkflowSuccessorSnapshots(
      materialized,
      state,
      sequence,
      observedAt,
      'deliverWorkflowSignal.successor',
    );
    const consumedWait = normalizeWorkflowSignalWaitSnapshot(
      {
        ...cloneJsonObject(wait, 'current workflow signal wait'),
        status: WorkflowSignalWaitStatus.CONSUMED,
        deliveryId,
        payloadRef,
        acceptedAt: observedAt,
        version: wait.version + 1,
        lastSequence: sequence,
        updatedAt: observedAt,
      },
      runId,
    );
    const nextRun = {
      ...cloneJsonObject(state.run, 'current workflow run'),
      status: workflowStepCompletionStatus(materialized),
      version: state.run.version + 1,
      lastSequence: sequence,
      updatedAt: observedAt,
    };
    const event = createEventRecord(
      runId,
      sequence,
      transitionId,
      requestDigest,
      'workflow-signal-accepted',
      observedAt,
      actor,
      { coordinatorEpoch: 0, invocationGeneration: 0 },
      {
        run: nextRun,
        workflowCursor: materialized.cursor,
        signalWait: consumedWait,
        signalDelivery,
        ...(successors.nextInvocation
          ? { nextInvocation: successors.nextInvocation }
          : {}),
        ...(successors.nextTimer ? { nextTimer: successors.nextTimer } : {}),
        ...(successors.nextSignalWait
          ? { nextSignalWait: successors.nextSignalWait }
          : {}),
      },
    );
    const result = await appendSignalDecision({
      state,
      runId,
      transitionId,
      requestDigest,
      event,
      nextRun,
      nextInvocation: undefined,
      nextSignalWait: consumedWait,
      currentSignalWait: wait,
      nextAdditionalInvocation: successors.nextInvocation,
      nextAdditionalTimer: successors.nextTimer,
      nextAdditionalSignalWait: successors.nextSignalWait,
      nextSignalDelivery: signalDelivery,
      signalDeliveryIdentityRecord: expectedIdentity,
      nextWorkflowCursor: materialized.cursor,
    });
    return signalDecisionResult(result);
  }

  /**
   * Persist the one first-wins cancellation request for the current workflow
   * activity, timer, or signal-wait activation. Unstarted work terminalizes
   * immediately; begun activity work retains its physical state until exact
   * protocol evidence settles it; an uncertain activity retains ambiguity
   * while preventing any successor.
   * @param {{runId: string, invocationId?: string, timerId?: string, signalWaitId?: string, cursor: {version: number, continuationId: string, stepId: string, stepIndex: number}, expectedVersion: number, expectedGeneration?: number, expectedTimerVersion?: number, expectedSignalWaitVersion?: number, transitionId: string, requestId: string, reason: {code: string, name: string, message: string, details: Record<string, any>}, attemptId?: string, fencingToken?: string, actor?: {kind: string, id: string}, coordinatorEpoch?: number, observedAt?: number}} options - Cursor-guarded durable cancellation request with exactly one activation identity and matching version guard.
   * @returns {Promise<WorkflowCancellationResult>} - Accepted request, stable replay, or terminal authority.
   */
  async function requestWorkflowRunCancellation(options) {
    const value = cloneBoundedJsonObject(
      options,
      EXECUTION_LEDGER_MAX_EVENT_PAYLOAD_BYTES,
      'requestWorkflowRunCancellation',
    );
    const common = normalizeTransitionOptions(
      value,
      [
        'runId',
        'invocationId',
        'timerId',
        'signalWaitId',
        'cursor',
        'expectedVersion',
        'expectedGeneration',
        'expectedTimerVersion',
        'expectedSignalWaitVersion',
        'transitionId',
        'requestId',
        'reason',
        'attemptId',
        'fencingToken',
        'actor',
        'coordinatorEpoch',
        'observedAt',
      ],
      'requestWorkflowRunCancellation',
      now,
    );
    if (
      Object.prototype.hasOwnProperty.call(value, 'timerId') ||
      Object.prototype.hasOwnProperty.call(value, 'signalWaitId')
    ) {
      return await requestWorkflowWaitCancellation(value, common);
    }
    if (
      Object.prototype.hasOwnProperty.call(value, 'expectedTimerVersion') ||
      Object.prototype.hasOwnProperty.call(value, 'expectedSignalWaitVersion')
    ) {
      throw new TypeError(
        'requestWorkflowRunCancellation activity activation must not include wait version fields.',
      );
    }
    const invocationId = assertOpaqueId(
      value.invocationId,
      'requestWorkflowRunCancellation.invocationId',
    );
    const guard = normalizeWorkflowCursorGuard(
      value.cursor,
      'requestWorkflowRunCancellation.cursor',
    );
    const expectedGeneration = assertNonnegativeSafeInteger(
      value.expectedGeneration,
      'requestWorkflowRunCancellation.expectedGeneration',
    );
    const requestId = assertOpaqueId(
      value.requestId,
      'requestWorkflowRunCancellation.requestId',
    );
    const reason = normalizeCancellationReason(
      value.reason,
      'requestWorkflowRunCancellation.reason',
    );
    const hasAttemptId = Object.prototype.hasOwnProperty.call(
      value,
      'attemptId',
    );
    const hasFencingToken = Object.prototype.hasOwnProperty.call(
      value,
      'fencingToken',
    );
    if (hasAttemptId !== hasFencingToken) {
      throw new TypeError(
        'requestWorkflowRunCancellation.attemptId and fencingToken must be supplied together.',
      );
    }
    const requestedAttemptId = hasAttemptId
      ? assertOpaqueId(
          value.attemptId,
          'requestWorkflowRunCancellation.attemptId',
        )
      : undefined;
    const requestedFencingToken = hasFencingToken
      ? assertOpaqueId(
          value.fencingToken,
          'requestWorkflowRunCancellation.fencingToken',
        )
      : undefined;
    const requestDigest = createTransitionRequestDigest(
      'workflow-cancellation-requested',
      {
        runId: common.runId,
        activation: {
          kind: 'activity',
          invocationId,
          expectedGeneration,
        },
        cursor: guard,
        expectedVersion: common.expectedVersion,
        transitionId: common.transitionId,
        requestId,
        reason,
        actor: common.actor,
        coordinatorEpoch: common.coordinatorEpoch,
        ...(requestedAttemptId !== undefined &&
        requestedFencingToken !== undefined
          ? {
              attemptId: requestedAttemptId,
              fencingToken: requestedFencingToken,
            }
          : {}),
      },
    );
    const classificationInput = {
      common,
      requestId,
      reason,
      requestDigest,
    };

    const state = await readVerifiedRun(common.runId);
    if (!state) throw new ExecutionLedgerNotFoundError(common.runId);
    const settled = await classifyDurableWorkflowCancellation(
      state,
      classificationInput,
    );
    if (settled) return settled;
    const cursor = state.workflowCursor;
    if (!cursor) {
      throw new ExecutionLedgerConflictError(
        common.runId,
        'requestWorkflowRunCancellation requires a workflow run',
      );
    }
    const invocation = state.invocations.get(invocationId);
    if (!invocation) {
      throw new ExecutionLedgerConflictError(
        common.runId,
        'workflow invocation does not exist',
      );
    }
    const currentAttempt = getCurrentGenerationAttempt(
      state,
      invocation,
      common.runId,
    );
    if (state.head.version !== common.expectedVersion) {
      throw new ExecutionLedgerConflictError(common.runId, 'stale run version');
    }
    if (
      cursor.invocationId !== invocationId ||
      !hasSameCanonicalJson(workflowCursorGuard(cursor), guard) ||
      !invocation.workflow ||
      !hasSameCanonicalJson(invocation.workflow, {
        workflowId: cursor.workflowId,
        planId: cursor.planId,
        continuationId: cursor.continuationId,
        stepId: cursor.stepId,
        stepIndex: cursor.stepIndex,
      })
    ) {
      throw new ExecutionLedgerConflictError(
        common.runId,
        'requestWorkflowRunCancellation cursor is not current',
      );
    }
    if (invocation.generation !== expectedGeneration) {
      throw new ExecutionLedgerConflictError(
        common.runId,
        'stale invocation generation',
      );
    }
    if (currentAttempt) {
      if (
        requestedAttemptId === undefined ||
        requestedFencingToken === undefined ||
        requestedAttemptId !== currentAttempt.attemptId
      ) {
        throw new ExecutionLedgerConflictError(
          common.runId,
          'current workflow attempt identity is required',
        );
      }
      assertCurrentAttemptFence(
        currentAttempt,
        {
          coordinatorEpoch: common.coordinatorEpoch,
          fencingToken: requestedFencingToken,
          generation: expectedGeneration,
        },
        common.runId,
      );
    } else if (
      requestedAttemptId !== undefined ||
      requestedFencingToken !== undefined ||
      common.coordinatorEpoch !== 0
    ) {
      throw new ExecutionLedgerConflictError(
        common.runId,
        'workflow cancellation supplied a stale attempt fence',
      );
    }
    await verifyWorkflowCursorActivity(
      state,
      cursor,
      invocation,
      'requestWorkflowRunCancellation',
    );

    const isRunnable =
      state.run.status === RunStatus.RUNNING &&
      cursor.disposition === WorkflowCursorDisposition.ACTIVITY_RUNNABLE &&
      invocation.status === InvocationStatus.RUNNABLE &&
      (!currentAttempt || currentAttempt.status === AttemptStatus.ABANDONED);
    const isClaimed =
      state.run.status === RunStatus.RUNNING &&
      cursor.disposition === WorkflowCursorDisposition.ACTIVITY_RUNNING &&
      invocation.status === InvocationStatus.RUNNING &&
      currentAttempt?.status === AttemptStatus.CLAIMED;
    const isStarted =
      state.run.status === RunStatus.RUNNING &&
      cursor.disposition === WorkflowCursorDisposition.ACTIVITY_RUNNING &&
      invocation.status === InvocationStatus.RUNNING &&
      currentAttempt?.status === AttemptStatus.STARTED;
    const isUncertain =
      state.run.status === RunStatus.BLOCKED &&
      cursor.disposition === WorkflowCursorDisposition.ACTIVITY_UNCERTAIN &&
      invocation.status === InvocationStatus.UNCERTAIN &&
      currentAttempt?.status === AttemptStatus.ABANDONED;
    if (!isRunnable && !isClaimed && !isStarted && !isUncertain) {
      throw new ExecutionLedgerConflictError(
        common.runId,
        'workflow run cannot accept cancellation in its current state',
      );
    }
    if (
      common.observedAt < state.run.updatedAt ||
      common.observedAt < cursor.updatedAt ||
      (currentAttempt && common.observedAt < currentAttempt.updatedAt)
    ) {
      throw new ExecutionLedgerConflictError(
        common.runId,
        'workflow cancellation observation precedes durable state',
      );
    }

    const cancellationRequest = {
      requestId,
      transitionId: common.transitionId,
      requestedAt: common.observedAt,
      actor: common.actor,
      reason,
    };
    const sequence = state.head.sequence + 1;
    const terminalizes = isRunnable || isClaimed;
    const nextRun = {
      ...cloneJsonObject(state.run, 'current workflow run'),
      status: terminalizes ? RunStatus.CANCELLED : state.run.status,
      version: state.run.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
      cancellationRequest,
    };
    const nextInvocation = {
      ...cloneJsonObject(invocation, 'current workflow invocation'),
      status: terminalizes ? InvocationStatus.CANCELLED : invocation.status,
      version: invocation.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
      cancellationRequest,
    };
    const nextWorkflowCursor = terminalizes
      ? materializeWorkflowActivityCancellation({
          currentCursor: cursor,
          sequence,
          observedAt: common.observedAt,
        })
      : materializeWorkflowCancellationIntent({
          currentCursor: cursor,
          sequence,
          observedAt: common.observedAt,
        });
    const nextAttempt =
      currentAttempt && (isClaimed || isStarted)
        ? {
            ...cloneJsonObject(currentAttempt, 'current workflow attempt'),
            status: isClaimed ? AttemptStatus.CANCELLED : AttemptStatus.STARTED,
            version: currentAttempt.version + 1,
            lastSequence: sequence,
            updatedAt: common.observedAt,
            cancellationRequest,
          }
        : undefined;
    if (isStarted && nextAttempt) {
      assertWorkflowStoppedAttemptClosureFits({
        run: nextRun,
        invocation: nextInvocation,
        workflowCursor: nextWorkflowCursor,
        attempt: nextAttempt,
        label: 'requestWorkflowRunCancellation',
      });
    }
    const event = createEventRecord(
      common.runId,
      sequence,
      common.transitionId,
      requestDigest,
      'workflow-cancellation-requested',
      common.observedAt,
      common.actor,
      {
        coordinatorEpoch: currentAttempt?.coordinatorEpoch ?? 0,
        invocationGeneration: expectedGeneration,
      },
      {
        run: nextRun,
        invocation: nextInvocation,
        workflowCursor: nextWorkflowCursor,
        ...(nextAttempt ? { attempt: nextAttempt } : {}),
      },
    );
    let result;
    try {
      result = await appendOrReplay({
        state,
        runId: common.runId,
        transitionId: common.transitionId,
        requestDigest,
        event,
        nextRun,
        nextInvocation,
        nextWorkflowCursor,
        ...(nextAttempt ? { nextAttempt, currentAttempt } : {}),
      });
    } catch (error) {
      if (!(error instanceof ExecutionLedgerConflictError)) throw error;
      const racedState = await readVerifiedRun(common.runId);
      if (!racedState) throw error;
      const raced = await classifyDurableWorkflowCancellation(
        racedState,
        classificationInput,
      );
      if (raced) return raced;
      throw error;
    }
    const beforeDeadline =
      currentAttempt?.deadlineUnixMs === undefined ||
      cancellationRequest.requestedAt < currentAttempt.deadlineUnixMs;
    return /** @type {WorkflowCancellationResult} */ ({
      ...result,
      ...(result.attempt || !currentAttempt
        ? {}
        : {
            attempt: cloneJsonObject(
              currentAttempt,
              'workflow cancellation attempt result',
            ),
          }),
      outcome: 'cancellation-requested',
      cancellationDeliveryRequired: Boolean(
        result.applied && isStarted && beforeDeadline,
      ),
    });
  }

  return {
    fireWorkflowTimer,
    deliverWorkflowSignal,
    requestWorkflowRunCancellation,
  };
};

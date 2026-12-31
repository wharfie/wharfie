import {
  cloneBoundedJsonObject,
  cloneJsonObject,
} from '../../contracts/json-value.js';
import {
  AttemptStatus,
  EXECUTION_LEDGER_MAX_EVENT_PAYLOAD_BYTES,
  EXECUTION_LEDGER_MAX_REFERENCED_PAYLOAD_BYTES,
  EXECUTION_LEDGER_SCHEMA_VERSION,
  ExecutionLedgerConflictError,
  ExecutionLedgerNotFoundError,
  ExecutionLedgerProjectionError,
  ExecutionLedgerTransitionConflictError,
  InvocationStatus,
  RunStatus,
  assertExactKeys,
  assertNonnegativeSafeInteger,
  assertOpaqueId,
  assertPositiveSafeInteger,
  cloneInlinePayload,
  hasSameCanonicalJson,
} from '../records/execution-ledger-contract.js';
import {
  WORKFLOW_ACTIVITY_REQUEST_PAYLOAD_SCHEMA as ACTIVITY_REQUEST_PAYLOAD_SCHEMA,
  WORKFLOW_EXECUTION_PAYLOAD_SCHEMA_VERSION,
  WORKFLOW_OUTPUT_PAYLOAD_KIND,
  WORKFLOW_OUTPUT_PAYLOAD_SCHEMA,
  WorkflowCursorDisposition,
  isWorkflowActivityDispatchSupported,
  materializeUncertainWorkflowActivityFailure,
  materializeUncertainWorkflowActivitySuccess,
  materializeWorkflowActivityCancellation,
  materializeWorkflowActivityClaimRelease,
  materializeWorkflowActivityFailure,
  materializeWorkflowActivitySuccess,
  materializeWorkflowActivityUncertainty,
  materializeWorkflowCursorActivity,
  normalizeWorkflowActivityRequest,
  normalizeWorkflowCursor,
  normalizeWorkflowOutputPayload,
} from '../records/workflow-execution-contract.js';
import {
  assertMatchingReceipt,
  normalizeTransitionOptions,
  startedTransitionResult,
} from './commit.js';
import {
  normalizeWorkflowCursorGuard,
  workflowCursorAtOrBeforeSequence,
  workflowCursorGuard,
} from './cursors.js';
import {
  createTransitionRequestDigest,
  workflowSuccessorDigestView,
} from './digests.js';
import {
  createEventRecord,
  deriveWorkflowRetirement,
  eventSnapshots,
  hasExactWorkflowActivityUncertaintyEventLink,
  normalizeWorkflowRetirement,
} from './events.js';
import {
  assertAttemptEvidenceMatchesManagedEffects,
  assertCurrentAttemptFence,
  assertSupportedWorkflowActivityTerminal,
  createAttemptId,
  createLedgerAttemptStart,
  statusesForTerminal,
  validateLedgerAttemptEvidence,
} from './evidence.js';
import {
  createLedgerPayloadReader,
  putVerifiedPayload,
  readWorkflowCursorOutputs,
} from './payloads.js';
import {
  ACTIVITY_EVIDENCE_PAYLOAD_SCHEMA,
  SUPPORTED_WORKFLOW_ACTIVITY_TERMINAL_TYPES,
  UNCERTAIN_ATTEMPT_RECONCILIATION_VERIFIER,
  assertWorkflowStoppedAttemptClosureFits,
  attemptMapKey,
  cloneWorkflowAttemptUncertaintyReason,
  createTerminalSummary,
  createWaitingWorkflowSignalSnapshot,
  createWaitingWorkflowTimerSnapshot,
  normalizeActor,
  normalizeObservedAt,
  normalizeUncertainAttemptReconciliation,
  workflowSettlementTime,
  workflowStartDeadline,
} from './snapshots.js';
import {
  selectWorkflowStepOutput,
  workflowStepCompletionStatus,
} from './workflow-projection.js';

/**
 * @typedef {{
 *   payloadStore: Parameters<typeof import('./payloads.js').putVerifiedPayload>[0],
 *   now: () => number,
 *   effectVerifierRegistry: ReturnType<typeof import('../records/execution-ledger-contract.js').normalizeEffectEvidenceVerifiers>,
 *   resolvedCoordinatorAuthority: import('../coordinator-authority.js').CoordinatorAuthorityToken | undefined,
 * } &
 * Pick<ReturnType<typeof import('./history.js').bindHistory>, 'readVerifiedRun'> &
 * Pick<ReturnType<typeof import('./commit.js').bindCommit>, 'assertCurrentAssignmentEpoch' | 'getTransitionReceipt' | 'existingTransitionResult' | 'appendOrReplay' | 'stateContainingTransitionReceipt' | 'assertCurrentCoordinatorAuthority'>} WorkflowActivitiesCapabilities
 */

// Claim and settle cursor-bound workflow activity attempts.
export const bindWorkflowActivities = (
  /** @type {WorkflowActivitiesCapabilities} */ {
    payloadStore,
    now,
    assertCurrentAssignmentEpoch,
    readVerifiedRun,
    getTransitionReceipt,
    existingTransitionResult,
    appendOrReplay,
    stateContainingTransitionReceipt,
    effectVerifierRegistry,
    resolvedCoordinatorAuthority,
    assertCurrentCoordinatorAuthority,
  },
) => {
  /**
   * Resolve one exact workflow activity from both the persisted cursor and the
   * immutable invocation binding. Cursorless or stale callers cannot enter a
   * physical attempt transition even when they hold a current run version.
   * @param {Record<string, any>} state - Fresh verified durable state.
   * @param {string} invocationId - Expected active invocation.
   * @param {{version: number, continuationId: string, stepId: string, stepIndex: number}} guard - Exact caller-observed cursor.
   * @param {string} operation - Calling mutation name for diagnostics.
   * @returns {{cursor: Record<string, any>, invocation: Record<string, any>}} - Exact active workflow authority.
   */
  function getWorkflowActivityAuthority(state, invocationId, guard, operation) {
    if (state.run.trigger?.kind !== 'workflow' || !state.workflowCursor) {
      throw new ExecutionLedgerConflictError(
        state.run.runId,
        `${operation} requires a workflow activity run`,
      );
    }
    const cursor = state.workflowCursor;
    const invocation = state.invocations.get(invocationId);
    if (
      !invocation ||
      state.run.status !== RunStatus.RUNNING ||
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
        state.run.runId,
        `${operation} cursor is not the current workflow activity`,
      );
    }
    return { cursor, invocation };
  }

  /**
   * Resolve the exact blocked workflow activation that may be reconciled from
   * independent evidence. This authority is deliberately separate from the
   * runnable/running path so an uncertain cursor can never authorize another
   * physical dispatch.
   * @param {Record<string, any>} state - Fresh verified durable state.
   * @param {string} invocationId - Expected uncertain invocation.
   * @param {{version: number, continuationId: string, stepId: string, stepIndex: number}} guard - Exact caller-observed cursor.
   * @param {string} operation - Calling mutation name for diagnostics.
   * @returns {{cursor: Record<string, any>, invocation: Record<string, any>}} - Exact uncertain workflow authority.
   */
  function getUncertainWorkflowActivityAuthority(
    state,
    invocationId,
    guard,
    operation,
  ) {
    if (state.run.trigger?.kind !== 'workflow' || !state.workflowCursor) {
      throw new ExecutionLedgerConflictError(
        state.run.runId,
        `${operation} requires a workflow activity run`,
      );
    }
    const cursor = state.workflowCursor;
    const invocation = state.invocations.get(invocationId);
    if (
      !invocation ||
      state.run.status !== RunStatus.BLOCKED ||
      cursor.disposition !== WorkflowCursorDisposition.ACTIVITY_UNCERTAIN ||
      invocation.status !== InvocationStatus.UNCERTAIN ||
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
        state.run.runId,
        `${operation} cursor is not the retained uncertain workflow activity`,
      );
    }
    return { cursor, invocation };
  }

  /**
   * Workflow activity lifecycle currently supports only attempts with no
   * logical managed effects. Effect settlement has independent authority;
   * silently combining the two would make a terminal transcript ambiguous.
   * @param {Record<string, any>} state - Fresh verified durable state.
   * @param {Record<string, any>} attempt - Exact physical attempt.
   * @param {string} operation - Calling mutation name for diagnostics.
   * @returns {void}
   */
  function assertWorkflowActivityHasNoManagedEffects(
    state,
    attempt,
    operation,
  ) {
    if (
      [...state.effects.values()].some(
        (effect) =>
          effect.invocationId === attempt.invocationId &&
          effect.requestedBy.attemptId === attempt.attemptId,
      )
    ) {
      throw new ExecutionLedgerConflictError(
        state.run.runId,
        `${operation} does not support workflow activities with managed effects`,
      );
    }
  }

  /**
   * Rehash and rederive the exact activity request selected by a workflow
   * cursor. This runs before every physical lifecycle mutation, not only when
   * the invocation was first materialized.
   * @param {Record<string, any>} state - Fresh verified workflow state.
   * @param {Record<string, any>} cursor - Exact current workflow cursor.
   * @param {Record<string, any>} invocation - Cursor-bound invocation.
   * @param {string} operation - Calling mutation name.
   * @returns {Promise<{planPayload: Record<string, any>, startPayload: Record<string, any>, outputs: Array<{binding: Record<string, any>, payload: Record<string, any>}>, step: Record<string, any>, materialized: Record<string, any>, payloadReader: ReturnType<typeof createLedgerPayloadReader>}>} - Verified current activity materialization.
   */
  async function verifyWorkflowCursorActivity(
    state,
    cursor,
    invocation,
    operation,
  ) {
    const payloadReader = createLedgerPayloadReader(
      payloadStore,
      state.run.runId,
    );
    const planPayload = await payloadReader.readWorkflowPlan(cursor.planRef);
    const startPayload = await payloadReader.readWorkflowStart(cursor.startRef);
    const outputs = await readWorkflowCursorOutputs(cursor, payloadReader);
    const step = planPayload.definition.steps[cursor.stepIndex];
    if (!step || step.kind !== 'activity') {
      throw new ExecutionLedgerProjectionError(
        state.run.runId,
        `${operation} cursor does not select an activity`,
      );
    }
    let selectedOutput;
    try {
      selectedOutput = selectWorkflowStepOutput(step, outputs, operation);
    } catch {
      throw new ExecutionLedgerProjectionError(
        state.run.runId,
        `${operation} selected output is unavailable`,
      );
    }
    let materialized;
    try {
      materialized = materializeWorkflowCursorActivity({
        cursor,
        planPayload,
        planRef: cursor.planRef,
        startPayload,
        startRef: cursor.startRef,
        ...(selectedOutput ? { selectedOutput } : {}),
      });
    } catch {
      throw new ExecutionLedgerProjectionError(
        state.run.runId,
        `${operation} activity materialization mismatch`,
      );
    }
    const request = normalizeWorkflowActivityRequest(
      await payloadReader.readActivityRequest(invocation.requestRef),
      `${operation} persisted activity request`,
    );
    if (
      planPayload.appId !== state.run.appId ||
      planPayload.revisionId !== state.run.revisionId ||
      planPayload.workflowId !== state.run.trigger.workflowId ||
      materialized.activityId !== invocation.activityId ||
      materialized.invocationId !== invocation.invocationId ||
      materialized.continuationId !== cursor.continuationId ||
      !hasSameCanonicalJson(materialized.activityRequest, request)
    ) {
      throw new ExecutionLedgerProjectionError(
        state.run.runId,
        `${operation} invocation does not match its workflow cursor`,
      );
    }
    return {
      planPayload,
      startPayload,
      outputs,
      step,
      materialized,
      payloadReader,
    };
  }

  /**
   * Keep physical dispatch behind the finite workflow shapes the ledger can
   * commit atomically. The reserved framework activity remains non-dispatchable
   * through the authored workflow path.
   * @param {Record<string, any>} state - Verified workflow state.
   * @param {Record<string, any>} cursor - Current activity cursor.
   * @param {Record<string, any>} planPayload - Rehashed immutable plan.
   * @param {string} operation - Calling mutation name.
   * @returns {void}
   */
  function assertWorkflowActivityDispatchSupported(
    state,
    cursor,
    planPayload,
    operation,
  ) {
    if (!isWorkflowActivityDispatchSupported(cursor, planPayload)) {
      throw new ExecutionLedgerConflictError(
        state.run.runId,
        `${operation} cannot dispatch this reserved workflow activity`,
      );
    }
  }

  /**
   * Claim one exact runnable workflow activity under both the run head and
   * orchestration cursor CAS. The returned attempt remains undispatchable
   * until markWorkflowActivityStarted persists the irreversible boundary.
   * @param {{runId: string, invocationId: string, cursor: {version: number, continuationId: string, stepId: string, stepIndex: number}, fencingToken: string, expectedGeneration: number, expectedVersion: number, transitionId: string, actor?: {kind: string, id: string}, coordinatorEpoch?: number, observedAt?: number}} options - Cursor-guarded claim request.
   * @returns {Promise<{applied: boolean, receipt: Record<string, any>, run: Record<string, any>, workflowCursor: Record<string, any>, invocation: Record<string, any>, attempt: Record<string, any>}>} - Accepted or exactly replayed claim.
   */
  async function claimWorkflowActivity(options) {
    const value = cloneBoundedJsonObject(
      options,
      EXECUTION_LEDGER_MAX_REFERENCED_PAYLOAD_BYTES,
      'claimWorkflowActivity',
    );
    const common = normalizeTransitionOptions(
      value,
      [
        'runId',
        'invocationId',
        'cursor',
        'fencingToken',
        'expectedGeneration',
        'expectedVersion',
        'transitionId',
        'actor',
        'coordinatorEpoch',
        'observedAt',
      ],
      'claimWorkflowActivity',
      now,
    );
    assertCurrentAssignmentEpoch(
      common.coordinatorEpoch,
      'claimWorkflowActivity',
    );
    const invocationId = assertOpaqueId(
      value.invocationId,
      'claimWorkflowActivity.invocationId',
    );
    const guard = normalizeWorkflowCursorGuard(
      value.cursor,
      'claimWorkflowActivity.cursor',
    );
    const fencingToken = assertOpaqueId(
      value.fencingToken,
      'claimWorkflowActivity.fencingToken',
    );
    const expectedGeneration = assertNonnegativeSafeInteger(
      value.expectedGeneration,
      'claimWorkflowActivity.expectedGeneration',
    );
    const attemptId = createAttemptId(
      common.runId,
      invocationId,
      expectedGeneration + 1,
    );
    const requestDigest = createTransitionRequestDigest(
      'workflow-activity-claimed',
      {
        runId: common.runId,
        invocationId,
        cursor: guard,
        attemptId,
        fencingToken,
        expectedGeneration,
        expectedVersion: common.expectedVersion,
        transitionId: common.transitionId,
        actor: common.actor,
        coordinatorEpoch: common.coordinatorEpoch,
      },
    );
    const state = await readVerifiedRun(common.runId);
    if (!state) throw new ExecutionLedgerNotFoundError(common.runId);
    const existing = assertMatchingReceipt(
      state,
      await getTransitionReceipt(common.runId, common.transitionId),
      requestDigest,
    );
    if (existing) {
      if (
        existing.type !== 'workflow-activity-claimed' ||
        existing.invocation_id !== invocationId ||
        existing.attempt_id !== attemptId
      ) {
        throw new ExecutionLedgerTransitionConflictError(
          common.runId,
          common.transitionId,
        );
      }
      return /** @type {any} */ (
        await existingTransitionResult(state, existing)
      );
    }
    if (state.head.version !== common.expectedVersion) {
      throw new ExecutionLedgerConflictError(common.runId, 'stale run version');
    }
    const authority = getWorkflowActivityAuthority(
      state,
      invocationId,
      guard,
      'claimWorkflowActivity',
    );
    const verified = await verifyWorkflowCursorActivity(
      state,
      authority.cursor,
      authority.invocation,
      'claimWorkflowActivity',
    );
    assertWorkflowActivityDispatchSupported(
      state,
      authority.cursor,
      verified.planPayload,
      'claimWorkflowActivity',
    );
    if (
      authority.cursor.disposition !==
        WorkflowCursorDisposition.ACTIVITY_RUNNABLE ||
      authority.invocation.status !== InvocationStatus.RUNNABLE ||
      authority.invocation.generation !== expectedGeneration ||
      state.attempts.has(attemptMapKey(invocationId, attemptId))
    ) {
      throw new ExecutionLedgerConflictError(
        common.runId,
        'workflow activity is not currently runnable',
      );
    }
    if (
      common.observedAt < state.run.updatedAt ||
      common.observedAt < authority.cursor.updatedAt
    ) {
      throw new ExecutionLedgerConflictError(
        common.runId,
        'workflow claim observation precedes durable state',
      );
    }

    const sequence = state.head.sequence + 1;
    const nextRun = {
      ...cloneJsonObject(state.run, 'current workflow run'),
      version: state.run.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
    };
    const nextInvocation = {
      ...cloneJsonObject(authority.invocation, 'current workflow invocation'),
      status: InvocationStatus.RUNNING,
      generation: expectedGeneration + 1,
      version: authority.invocation.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
    };
    const nextWorkflowCursor = normalizeWorkflowCursor(
      {
        ...cloneJsonObject(authority.cursor, 'current workflow cursor'),
        disposition: WorkflowCursorDisposition.ACTIVITY_RUNNING,
        version: authority.cursor.version + 1,
        lastSequence: sequence,
        updatedAt: common.observedAt,
      },
      'claimWorkflowActivity.nextCursor',
    );
    const attempt = {
      schemaVersion: EXECUTION_LEDGER_SCHEMA_VERSION,
      runId: common.runId,
      invocationId,
      attemptId,
      appId: state.run.appId,
      revisionId: state.run.revisionId,
      activityId: authority.invocation.activityId,
      status: AttemptStatus.CLAIMED,
      generation: nextInvocation.generation,
      version: 1,
      coordinatorEpoch: common.coordinatorEpoch,
      fencingToken,
      claimedAt: common.observedAt,
      updatedAt: common.observedAt,
      lastSequence: sequence,
    };
    const event = createEventRecord(
      common.runId,
      sequence,
      common.transitionId,
      requestDigest,
      'workflow-activity-claimed',
      common.observedAt,
      common.actor,
      {
        coordinatorEpoch: common.coordinatorEpoch,
        invocationGeneration: attempt.generation,
      },
      {
        run: nextRun,
        invocation: nextInvocation,
        workflowCursor: nextWorkflowCursor,
        attempt,
      },
    );
    return /** @type {any} */ (
      await appendOrReplay({
        state,
        runId: common.runId,
        transitionId: common.transitionId,
        requestDigest,
        event,
        nextRun,
        nextInvocation,
        nextWorkflowCursor,
        nextAttempt: attempt,
      })
    );
  }

  /**
   * Persist the irreversible dispatch boundary for one exact claimed workflow
   * activity. Receipt replay deliberately never authorizes a second delivery.
   * @param {{runId: string, invocationId: string, cursor: {version: number, continuationId: string, stepId: string, stepIndex: number}, attemptId: string, fencingToken: string, generation: number, expectedVersion: number, transitionId: string, actor?: {kind: string, id: string}, coordinatorEpoch?: number, observedAt?: number}} options - Cursor-guarded start request.
   * @returns {Promise<{applied: boolean, dispatchAuthorized: boolean, receipt: Record<string, any>, run: Record<string, any>, workflowCursor: Record<string, any>, invocation: Record<string, any>, attempt: Record<string, any>, startFrame: Readonly<Record<string, any>>}>} - Durable start outcome.
   */
  async function markWorkflowActivityStarted(options) {
    const value = cloneBoundedJsonObject(
      options,
      EXECUTION_LEDGER_MAX_EVENT_PAYLOAD_BYTES,
      'markWorkflowActivityStarted',
    );
    const common = normalizeTransitionOptions(
      value,
      [
        'runId',
        'invocationId',
        'cursor',
        'attemptId',
        'fencingToken',
        'generation',
        'expectedVersion',
        'transitionId',
        'actor',
        'coordinatorEpoch',
        'observedAt',
      ],
      'markWorkflowActivityStarted',
      now,
    );
    const invocationId = assertOpaqueId(
      value.invocationId,
      'markWorkflowActivityStarted.invocationId',
    );
    const guard = normalizeWorkflowCursorGuard(
      value.cursor,
      'markWorkflowActivityStarted.cursor',
    );
    const attemptId = assertOpaqueId(
      value.attemptId,
      'markWorkflowActivityStarted.attemptId',
    );
    const fencingToken = assertOpaqueId(
      value.fencingToken,
      'markWorkflowActivityStarted.fencingToken',
    );
    const generation = assertPositiveSafeInteger(
      value.generation,
      'markWorkflowActivityStarted.generation',
    );
    const requestDigest = createTransitionRequestDigest(
      'workflow-activity-started',
      {
        runId: common.runId,
        invocationId,
        cursor: guard,
        attemptId,
        fencingToken,
        generation,
        expectedVersion: common.expectedVersion,
        transitionId: common.transitionId,
        actor: common.actor,
        coordinatorEpoch: common.coordinatorEpoch,
      },
    );
    const state = await readVerifiedRun(common.runId);
    if (!state) throw new ExecutionLedgerNotFoundError(common.runId);
    const existing = assertMatchingReceipt(
      state,
      await getTransitionReceipt(common.runId, common.transitionId),
      requestDigest,
    );
    if (existing) {
      if (
        existing.type !== 'workflow-activity-started' ||
        existing.invocation_id !== invocationId ||
        existing.attempt_id !== attemptId
      ) {
        throw new ExecutionLedgerTransitionConflictError(
          common.runId,
          common.transitionId,
        );
      }
      return /** @type {any} */ (
        await startedTransitionResult(
          await existingTransitionResult(state, existing),
          common.runId,
          payloadStore,
        )
      );
    }
    if (state.head.version !== common.expectedVersion) {
      throw new ExecutionLedgerConflictError(common.runId, 'stale run version');
    }
    const authority = getWorkflowActivityAuthority(
      state,
      invocationId,
      guard,
      'markWorkflowActivityStarted',
    );
    const verified = await verifyWorkflowCursorActivity(
      state,
      authority.cursor,
      authority.invocation,
      'markWorkflowActivityStarted',
    );
    assertWorkflowActivityDispatchSupported(
      state,
      authority.cursor,
      verified.planPayload,
      'markWorkflowActivityStarted',
    );
    const attempt = state.attempts.get(attemptMapKey(invocationId, attemptId));
    if (
      authority.cursor.disposition !==
        WorkflowCursorDisposition.ACTIVITY_RUNNING ||
      authority.invocation.status !== InvocationStatus.RUNNING ||
      !attempt ||
      attempt.status !== AttemptStatus.CLAIMED
    ) {
      throw new ExecutionLedgerConflictError(
        common.runId,
        'workflow attempt is not currently claimable for start',
      );
    }
    assertCurrentAttemptFence(
      attempt,
      { coordinatorEpoch: common.coordinatorEpoch, fencingToken, generation },
      common.runId,
    );
    if (
      common.observedAt < state.run.updatedAt ||
      common.observedAt < authority.cursor.updatedAt ||
      common.observedAt < attempt.updatedAt
    ) {
      throw new ExecutionLedgerConflictError(
        common.runId,
        'workflow start observation precedes durable state',
      );
    }

    const sequence = state.head.sequence + 1;
    const nextRun = {
      ...cloneJsonObject(state.run, 'current workflow run'),
      version: state.run.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
    };
    const nextInvocation = {
      ...cloneJsonObject(authority.invocation, 'current workflow invocation'),
      version: authority.invocation.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
    };
    const nextWorkflowCursor = normalizeWorkflowCursor(
      {
        ...cloneJsonObject(authority.cursor, 'current workflow cursor'),
        version: authority.cursor.version + 1,
        lastSequence: sequence,
        updatedAt: common.observedAt,
      },
      'markWorkflowActivityStarted.nextCursor',
    );
    const nextAttempt = {
      ...cloneJsonObject(attempt, 'current workflow attempt'),
      status: AttemptStatus.STARTED,
      version: attempt.version + 1,
      startedAt: common.observedAt,
      ...workflowStartDeadline(verified.step, common.observedAt),
      updatedAt: common.observedAt,
      lastSequence: sequence,
    };
    if (nextAttempt.deadlineUnixMs !== undefined) {
      assertWorkflowStoppedAttemptClosureFits({
        run: nextRun,
        invocation: nextInvocation,
        workflowCursor: nextWorkflowCursor,
        attempt: nextAttempt,
        label: 'markWorkflowActivityStarted',
      });
    }
    const event = createEventRecord(
      common.runId,
      sequence,
      common.transitionId,
      requestDigest,
      'workflow-activity-started',
      common.observedAt,
      common.actor,
      {
        coordinatorEpoch: common.coordinatorEpoch,
        invocationGeneration: generation,
      },
      {
        run: nextRun,
        invocation: nextInvocation,
        workflowCursor: nextWorkflowCursor,
        attempt: nextAttempt,
      },
    );
    return /** @type {any} */ (
      await startedTransitionResult(
        await appendOrReplay({
          state,
          runId: common.runId,
          transitionId: common.transitionId,
          requestDigest,
          event,
          nextRun,
          nextInvocation,
          nextWorkflowCursor,
          nextAttempt,
          currentAttempt: attempt,
        }),
        common.runId,
        payloadStore,
      )
    );
  }

  /**
   * Release one cursor-bound workflow claim which demonstrably never crossed
   * the durable STARTED boundary. The abandoned physical generation remains
   * retained while the same logical activation becomes runnable again.
   * @param {{runId: string, invocationId: string, cursor: {version: number, continuationId: string, stepId: string, stepIndex: number}, attemptId: string, fencingToken: string, generation: number, expectedVersion: number, transitionId: string, reason: Record<string, any>, actor?: {kind: string, id: string}, coordinatorEpoch?: number, observedAt?: number}} options - Cursor-guarded claim release.
   * @returns {Promise<{applied: boolean, receipt: Record<string, any>, run: Record<string, any>, workflowCursor: Record<string, any>, invocation: Record<string, any>, attempt: Record<string, any>}>} - Accepted or exactly replayed release.
   */
  async function abandonUnstartedWorkflowActivityAttempt(options) {
    const value = cloneBoundedJsonObject(
      options,
      EXECUTION_LEDGER_MAX_EVENT_PAYLOAD_BYTES,
      'abandonUnstartedWorkflowActivityAttempt',
    );
    const common = normalizeTransitionOptions(
      value,
      [
        'runId',
        'invocationId',
        'cursor',
        'attemptId',
        'fencingToken',
        'generation',
        'expectedVersion',
        'transitionId',
        'reason',
        'actor',
        'coordinatorEpoch',
        'observedAt',
      ],
      'abandonUnstartedWorkflowActivityAttempt',
      now,
    );
    const invocationId = assertOpaqueId(
      value.invocationId,
      'abandonUnstartedWorkflowActivityAttempt.invocationId',
    );
    const guard = normalizeWorkflowCursorGuard(
      value.cursor,
      'abandonUnstartedWorkflowActivityAttempt.cursor',
    );
    const attemptId = assertOpaqueId(
      value.attemptId,
      'abandonUnstartedWorkflowActivityAttempt.attemptId',
    );
    const fencingToken = assertOpaqueId(
      value.fencingToken,
      'abandonUnstartedWorkflowActivityAttempt.fencingToken',
    );
    const generation = assertPositiveSafeInteger(
      value.generation,
      'abandonUnstartedWorkflowActivityAttempt.generation',
    );
    const reason = cloneInlinePayload(
      value.reason,
      'abandonUnstartedWorkflowActivityAttempt.reason',
    );
    const requestDigest = createTransitionRequestDigest(
      'workflow-activity-abandoned-before-start',
      {
        runId: common.runId,
        invocationId,
        cursor: guard,
        attemptId,
        fencingToken,
        generation,
        expectedVersion: common.expectedVersion,
        transitionId: common.transitionId,
        reason,
        actor: common.actor,
        coordinatorEpoch: common.coordinatorEpoch,
      },
    );
    const state = await readVerifiedRun(common.runId);
    if (!state) throw new ExecutionLedgerNotFoundError(common.runId);
    const existing = assertMatchingReceipt(
      state,
      await getTransitionReceipt(common.runId, common.transitionId),
      requestDigest,
    );
    if (existing) {
      if (
        existing.type !== 'workflow-activity-abandoned-before-start' ||
        existing.invocation_id !== invocationId ||
        existing.attempt_id !== attemptId
      ) {
        throw new ExecutionLedgerTransitionConflictError(
          common.runId,
          common.transitionId,
        );
      }
      return /** @type {any} */ (
        await existingTransitionResult(state, existing)
      );
    }
    if (state.head.version !== common.expectedVersion) {
      throw new ExecutionLedgerConflictError(common.runId, 'stale run version');
    }
    const authority = getWorkflowActivityAuthority(
      state,
      invocationId,
      guard,
      'abandonUnstartedWorkflowActivityAttempt',
    );
    const verified = await verifyWorkflowCursorActivity(
      state,
      authority.cursor,
      authority.invocation,
      'abandonUnstartedWorkflowActivityAttempt',
    );
    assertWorkflowActivityDispatchSupported(
      state,
      authority.cursor,
      verified.planPayload,
      'abandonUnstartedWorkflowActivityAttempt',
    );
    const attempt = state.attempts.get(attemptMapKey(invocationId, attemptId));
    if (
      authority.cursor.disposition !==
        WorkflowCursorDisposition.ACTIVITY_RUNNING ||
      authority.invocation.status !== InvocationStatus.RUNNING ||
      authority.invocation.generation !== generation ||
      !attempt ||
      attempt.status !== AttemptStatus.CLAIMED
    ) {
      throw new ExecutionLedgerConflictError(
        common.runId,
        'workflow attempt cannot be safely released',
      );
    }
    assertCurrentAttemptFence(
      attempt,
      { coordinatorEpoch: common.coordinatorEpoch, fencingToken, generation },
      common.runId,
    );
    assertWorkflowActivityHasNoManagedEffects(
      state,
      attempt,
      'abandonUnstartedWorkflowActivityAttempt',
    );
    common.observedAt = workflowSettlementTime(
      value,
      common.observedAt,
      state.run,
      authority.cursor,
      attempt,
      'claim release',
    );
    const sequence = state.head.sequence + 1;
    const nextRun = {
      ...cloneJsonObject(state.run, 'current workflow run'),
      version: state.run.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
    };
    const nextInvocation = {
      ...cloneJsonObject(authority.invocation, 'current workflow invocation'),
      status: InvocationStatus.RUNNABLE,
      version: authority.invocation.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
    };
    const nextWorkflowCursor = materializeWorkflowActivityClaimRelease({
      currentCursor: authority.cursor,
      sequence,
      observedAt: common.observedAt,
    });
    const nextAttempt = {
      ...cloneJsonObject(attempt, 'current workflow attempt'),
      status: AttemptStatus.ABANDONED,
      version: attempt.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
      abandonment: reason,
    };
    const event = createEventRecord(
      common.runId,
      sequence,
      common.transitionId,
      requestDigest,
      'workflow-activity-abandoned-before-start',
      common.observedAt,
      common.actor,
      {
        coordinatorEpoch: common.coordinatorEpoch,
        invocationGeneration: generation,
      },
      {
        run: nextRun,
        invocation: nextInvocation,
        workflowCursor: nextWorkflowCursor,
        attempt: nextAttempt,
      },
    );
    return /** @type {any} */ (
      await appendOrReplay({
        state,
        runId: common.runId,
        transitionId: common.transitionId,
        requestDigest,
        event,
        nextRun,
        nextInvocation,
        nextWorkflowCursor,
        nextAttempt,
        currentAttempt: attempt,
      })
    );
  }

  /**
   * Conservatively block one cursor-bound workflow attempt which crossed the
   * durable STARTED boundary but no longer has a trusted live reporter. The
   * logical activation remains selected and no retry is made authoritative.
   * @param {{runId: string, invocationId: string, cursor: {version: number, continuationId: string, stepId: string, stepIndex: number}, attemptId: string, fencingToken: string, generation: number, expectedVersion: number, transitionId: string, reason: Record<string, any>, actor?: {kind: string, id: string}, coordinatorEpoch?: number, observedAt?: number}} options - Cursor-guarded uncertainty transition.
   * @returns {Promise<{applied: boolean, receipt: Record<string, any>, run: Record<string, any>, workflowCursor: Record<string, any>, invocation: Record<string, any>, attempt: Record<string, any>}>} - Accepted or exactly replayed uncertainty.
   */
  async function markWorkflowActivityAttemptUncertain(options) {
    const value = cloneBoundedJsonObject(
      options,
      EXECUTION_LEDGER_MAX_EVENT_PAYLOAD_BYTES,
      'markWorkflowActivityAttemptUncertain',
    );
    const common = normalizeTransitionOptions(
      value,
      [
        'runId',
        'invocationId',
        'cursor',
        'attemptId',
        'fencingToken',
        'generation',
        'expectedVersion',
        'transitionId',
        'reason',
        'actor',
        'coordinatorEpoch',
        'observedAt',
      ],
      'markWorkflowActivityAttemptUncertain',
      now,
    );
    const invocationId = assertOpaqueId(
      value.invocationId,
      'markWorkflowActivityAttemptUncertain.invocationId',
    );
    const guard = normalizeWorkflowCursorGuard(
      value.cursor,
      'markWorkflowActivityAttemptUncertain.cursor',
    );
    const attemptId = assertOpaqueId(
      value.attemptId,
      'markWorkflowActivityAttemptUncertain.attemptId',
    );
    const fencingToken = assertOpaqueId(
      value.fencingToken,
      'markWorkflowActivityAttemptUncertain.fencingToken',
    );
    const generation = assertPositiveSafeInteger(
      value.generation,
      'markWorkflowActivityAttemptUncertain.generation',
    );
    const reason = cloneWorkflowAttemptUncertaintyReason(
      value.reason,
      'markWorkflowActivityAttemptUncertain.reason',
    );
    const requestDigest = createTransitionRequestDigest(
      'workflow-activity-became-uncertain',
      {
        runId: common.runId,
        invocationId,
        cursor: guard,
        attemptId,
        fencingToken,
        generation,
        expectedVersion: common.expectedVersion,
        transitionId: common.transitionId,
        reason,
        actor: common.actor,
        coordinatorEpoch: common.coordinatorEpoch,
      },
    );
    const state = await readVerifiedRun(common.runId);
    if (!state) throw new ExecutionLedgerNotFoundError(common.runId);
    const existing = assertMatchingReceipt(
      state,
      await getTransitionReceipt(common.runId, common.transitionId),
      requestDigest,
    );
    if (existing) {
      if (
        existing.type !== 'workflow-activity-became-uncertain' ||
        existing.invocation_id !== invocationId ||
        existing.attempt_id !== attemptId
      ) {
        throw new ExecutionLedgerTransitionConflictError(
          common.runId,
          common.transitionId,
        );
      }
      return /** @type {any} */ (
        await existingTransitionResult(state, existing)
      );
    }
    if (state.head.version !== common.expectedVersion) {
      throw new ExecutionLedgerConflictError(common.runId, 'stale run version');
    }
    const authority = getWorkflowActivityAuthority(
      state,
      invocationId,
      guard,
      'markWorkflowActivityAttemptUncertain',
    );
    const verified = await verifyWorkflowCursorActivity(
      state,
      authority.cursor,
      authority.invocation,
      'markWorkflowActivityAttemptUncertain',
    );
    assertWorkflowActivityDispatchSupported(
      state,
      authority.cursor,
      verified.planPayload,
      'markWorkflowActivityAttemptUncertain',
    );
    const attempt = state.attempts.get(attemptMapKey(invocationId, attemptId));
    if (
      authority.cursor.disposition !==
        WorkflowCursorDisposition.ACTIVITY_RUNNING ||
      authority.invocation.status !== InvocationStatus.RUNNING ||
      authority.invocation.generation !== generation ||
      !attempt ||
      attempt.status !== AttemptStatus.STARTED
    ) {
      throw new ExecutionLedgerConflictError(
        common.runId,
        'workflow attempt cannot become uncertain',
      );
    }
    assertCurrentAttemptFence(
      attempt,
      { coordinatorEpoch: common.coordinatorEpoch, fencingToken, generation },
      common.runId,
    );
    assertWorkflowActivityHasNoManagedEffects(
      state,
      attempt,
      'markWorkflowActivityAttemptUncertain',
    );
    common.observedAt = workflowSettlementTime(
      value,
      common.observedAt,
      state.run,
      authority.cursor,
      attempt,
      'uncertainty',
    );
    const sequence = state.head.sequence + 1;
    const nextRun = {
      ...cloneJsonObject(state.run, 'current workflow run'),
      status: RunStatus.BLOCKED,
      version: state.run.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
    };
    const nextInvocation = {
      ...cloneJsonObject(authority.invocation, 'current workflow invocation'),
      status: InvocationStatus.UNCERTAIN,
      version: authority.invocation.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
      uncertainty: reason,
    };
    const nextWorkflowCursor = materializeWorkflowActivityUncertainty({
      currentCursor: authority.cursor,
      sequence,
      observedAt: common.observedAt,
    });
    const nextAttempt = {
      ...cloneJsonObject(attempt, 'current workflow attempt'),
      status: AttemptStatus.ABANDONED,
      version: attempt.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
      abandonment: reason,
    };
    const event = createEventRecord(
      common.runId,
      sequence,
      common.transitionId,
      requestDigest,
      'workflow-activity-became-uncertain',
      common.observedAt,
      common.actor,
      {
        coordinatorEpoch: common.coordinatorEpoch,
        invocationGeneration: generation,
      },
      {
        run: nextRun,
        invocation: nextInvocation,
        workflowCursor: nextWorkflowCursor,
        attempt: nextAttempt,
      },
    );
    return /** @type {any} */ (
      await appendOrReplay({
        state,
        runId: common.runId,
        transitionId: common.transitionId,
        requestDigest,
        event,
        nextRun,
        nextInvocation,
        nextWorkflowCursor,
        nextAttempt,
        currentAttempt: attempt,
      })
    );
  }

  /**
   * Commit one supported verified Activity Protocol terminal as the current
   * logical workflow step. Completed evidence atomically installs an output
   * and optional successor; verified failure or deadline evidence terminalizes
   * the workflow without either.
   * @param {{runId: string, invocationId: string, cursor: {version: number, continuationId: string, stepId: string, stepIndex: number}, attemptId: string, fencingToken: string, generation: number, expectedVersion: number, transitionId: string, evidence: Record<string, any>, actor?: {kind: string, id: string}, coordinatorEpoch?: number, observedAt?: number}} options - Cursor-guarded verified terminal.
   * @returns {Promise<{applied: boolean, receipt: Record<string, any>, run: Record<string, any>, workflowCursor: Record<string, any>, invocation: Record<string, any>, attempt: Record<string, any>, outputRef?: Record<string, any>, nextInvocation?: Record<string, any>}>} - Compound terminal outcome.
   */
  async function commitVerifiedWorkflowActivityTerminal(options) {
    const value = cloneBoundedJsonObject(
      options,
      EXECUTION_LEDGER_MAX_REFERENCED_PAYLOAD_BYTES,
      'commitVerifiedWorkflowActivityTerminal',
    );
    const common = normalizeTransitionOptions(
      value,
      [
        'runId',
        'invocationId',
        'cursor',
        'attemptId',
        'fencingToken',
        'generation',
        'expectedVersion',
        'transitionId',
        'evidence',
        'actor',
        'coordinatorEpoch',
        'observedAt',
      ],
      'commitVerifiedWorkflowActivityTerminal',
      now,
    );
    const invocationId = assertOpaqueId(
      value.invocationId,
      'commitVerifiedWorkflowActivityTerminal.invocationId',
    );
    const guard = normalizeWorkflowCursorGuard(
      value.cursor,
      'commitVerifiedWorkflowActivityTerminal.cursor',
    );
    const attemptId = assertOpaqueId(
      value.attemptId,
      'commitVerifiedWorkflowActivityTerminal.attemptId',
    );
    const fencingToken = assertOpaqueId(
      value.fencingToken,
      'commitVerifiedWorkflowActivityTerminal.fencingToken',
    );
    const generation = assertPositiveSafeInteger(
      value.generation,
      'commitVerifiedWorkflowActivityTerminal.generation',
    );
    const state = await readVerifiedRun(common.runId);
    if (!state) throw new ExecutionLedgerNotFoundError(common.runId);
    const existingReceipt = await getTransitionReceipt(
      common.runId,
      common.transitionId,
    );
    if (existingReceipt) {
      const receiptState = await stateContainingTransitionReceipt(
        state,
        existingReceipt,
      );
      if (
        ![
          'workflow-activity-succeeded',
          'workflow-activity-failed',
          'workflow-activity-cancelled',
        ].includes(existingReceipt.type) ||
        existingReceipt.invocation_id !== invocationId ||
        existingReceipt.attempt_id !== attemptId
      ) {
        throw new ExecutionLedgerTransitionConflictError(
          common.runId,
          common.transitionId,
        );
      }
      const existingEvent = receiptState.events[existingReceipt.sequence - 1];
      const snapshots = existingEvent
        ? eventSnapshots(existingEvent, common.runId)
        : undefined;
      const persistedAttempt = snapshots?.attempt;
      const persistedCursor = snapshots?.workflowCursor;
      const priorCursor = workflowCursorAtOrBeforeSequence(
        receiptState,
        existingReceipt.sequence - 1,
      );
      if (
        !existingEvent ||
        existingEvent.event_id !== existingReceipt.event_id ||
        !snapshots ||
        !persistedAttempt ||
        !persistedCursor ||
        !priorCursor ||
        !hasSameCanonicalJson(workflowCursorGuard(priorCursor), guard)
      ) {
        throw new ExecutionLedgerProjectionError(
          common.runId,
          'workflow terminal receipt snapshots are unavailable',
        );
      }
      const payloadReader = createLedgerPayloadReader(
        payloadStore,
        common.runId,
      );
      const verifiedEvidence = validateLedgerAttemptEvidence(
        value.evidence,
        await createLedgerAttemptStart(
          snapshots.run,
          snapshots.invocation,
          persistedAttempt,
          payloadReader,
        ),
        'commitVerifiedWorkflowActivityTerminal.evidence',
      );
      assertSupportedWorkflowActivityTerminal(
        verifiedEvidence.terminal,
        verifiedEvidence.evidence,
        persistedAttempt.cancellationRequest,
        existingEvent.observed_at,
        'commitVerifiedWorkflowActivityTerminal.evidence',
      );
      await assertAttemptEvidenceMatchesManagedEffects(
        verifiedEvidence.evidence,
        persistedAttempt,
        /** @type {{effects: Map<string, Record<string, any>>}} */ (
          receiptState
        ),
        payloadReader,
        effectVerifierRegistry,
        common.runId,
      );
      assertWorkflowActivityHasNoManagedEffects(
        receiptState,
        persistedAttempt,
        'commitVerifiedWorkflowActivityTerminal',
      );
      const terminal = verifiedEvidence.terminal;
      const eventType =
        terminal.type === 'completed'
          ? 'workflow-activity-succeeded'
          : terminal.type === 'cancelled'
            ? 'workflow-activity-cancelled'
            : 'workflow-activity-failed';
      if (
        existingReceipt.type !== eventType ||
        terminal.attemptId !== attemptId ||
        !hasSameCanonicalJson(
          await payloadReader.readEvidence(persistedAttempt.evidenceRef),
          verifiedEvidence.evidence,
        )
      ) {
        throw new ExecutionLedgerTransitionConflictError(
          common.runId,
          common.transitionId,
        );
      }
      let outputRef;
      let successor;
      if (terminal.type === 'completed') {
        const output = persistedCursor.outputs[priorCursor.stepIndex];
        if (output) {
          if (
            output.stepId !== priorCursor.stepId ||
            output.stepIndex !== priorCursor.stepIndex
          ) {
            throw new ExecutionLedgerProjectionError(
              common.runId,
              'workflow success receipt output is invalid',
            );
          }
          const outputPayload = await payloadReader.readWorkflowOutput(
            output.outputRef,
          );
          if (!hasSameCanonicalJson(outputPayload.value, terminal.result)) {
            throw new ExecutionLedgerTransitionConflictError(
              common.runId,
              common.transitionId,
            );
          }
          outputRef = output.outputRef;
        } else if (
          persistedCursor.disposition !== WorkflowCursorDisposition.CANCELLED
        ) {
          throw new ExecutionLedgerProjectionError(
            common.runId,
            'workflow success receipt output is unavailable',
          );
        }
        successor = workflowSuccessorDigestView(snapshots);
      } else {
        if (
          snapshots.nextInvocation ||
          snapshots.nextTimer ||
          snapshots.nextSignalWait
        ) {
          throw new ExecutionLedgerProjectionError(
            common.runId,
            'workflow failure receipt retains a successor invocation',
          );
        }
        successor = null;
      }
      const requestDigest = createTransitionRequestDigest(eventType, {
        runId: common.runId,
        invocationId,
        cursor: guard,
        attemptId,
        fencingToken,
        generation,
        expectedVersion: common.expectedVersion,
        transitionId: common.transitionId,
        terminal: createTerminalSummary(terminal),
        evidenceRef: persistedAttempt.evidenceRef,
        ...(terminal.type === 'completed'
          ? { outputRef: outputRef ?? null, successor }
          : {}),
        actor: common.actor,
        coordinatorEpoch: common.coordinatorEpoch,
      });
      const existing = assertMatchingReceipt(
        receiptState,
        existingReceipt,
        requestDigest,
      );
      return /** @type {any} */ (
        await existingTransitionResult(
          receiptState,
          /** @type {Record<string, any>} */ (existing),
        )
      );
    }

    if (state.head.version !== common.expectedVersion) {
      throw new ExecutionLedgerConflictError(common.runId, 'stale run version');
    }
    const authority = getWorkflowActivityAuthority(
      state,
      invocationId,
      guard,
      'commitVerifiedWorkflowActivityTerminal',
    );
    const verified = await verifyWorkflowCursorActivity(
      state,
      authority.cursor,
      authority.invocation,
      'commitVerifiedWorkflowActivityTerminal',
    );
    assertWorkflowActivityDispatchSupported(
      state,
      authority.cursor,
      verified.planPayload,
      'commitVerifiedWorkflowActivityTerminal',
    );
    const attempt = state.attempts.get(attemptMapKey(invocationId, attemptId));
    if (
      authority.cursor.disposition !==
        WorkflowCursorDisposition.ACTIVITY_RUNNING ||
      authority.invocation.status !== InvocationStatus.RUNNING ||
      !attempt ||
      attempt.status !== AttemptStatus.STARTED
    ) {
      throw new ExecutionLedgerConflictError(
        common.runId,
        'workflow attempt cannot commit a terminal in its current state',
      );
    }
    assertCurrentAttemptFence(
      attempt,
      { coordinatorEpoch: common.coordinatorEpoch, fencingToken, generation },
      common.runId,
    );
    // A later event time orders the append; it cannot prove deadline expiry.
    const reportedBy = common.observedAt;
    common.observedAt = workflowSettlementTime(
      value,
      reportedBy,
      state.run,
      authority.cursor,
      attempt,
      'terminal',
    );
    const payloadReader = createLedgerPayloadReader(payloadStore, common.runId);
    const verifiedEvidence = validateLedgerAttemptEvidence(
      value.evidence,
      await createLedgerAttemptStart(
        state.run,
        authority.invocation,
        attempt,
        payloadReader,
      ),
      'commitVerifiedWorkflowActivityTerminal.evidence',
    );
    assertSupportedWorkflowActivityTerminal(
      verifiedEvidence.terminal,
      verifiedEvidence.evidence,
      attempt.cancellationRequest,
      reportedBy,
      'commitVerifiedWorkflowActivityTerminal.evidence',
    );
    await assertAttemptEvidenceMatchesManagedEffects(
      verifiedEvidence.evidence,
      attempt,
      state,
      payloadReader,
      effectVerifierRegistry,
      common.runId,
    );
    assertWorkflowActivityHasNoManagedEffects(
      state,
      attempt,
      'commitVerifiedWorkflowActivityTerminal',
    );
    const terminal = verifiedEvidence.terminal;
    if (terminal.attemptId !== attemptId) {
      throw new TypeError(
        'commitVerifiedWorkflowActivityTerminal.evidence must end with a supported terminal for the exact persisted attempt.',
      );
    }
    const evidenceRef = await putVerifiedPayload(payloadStore, {
      value: verifiedEvidence.evidence,
      payloadSchema: ACTIVITY_EVIDENCE_PAYLOAD_SCHEMA,
      label: 'commitVerifiedWorkflowActivityTerminal.evidenceRef',
    });
    const sequence = state.head.sequence + 1;
    const nextStep =
      verified.planPayload.definition.steps[authority.cursor.stepIndex + 1];
    const suppressesContinuation = Boolean(
      terminal.type === 'completed' && attempt.cancellationRequest && nextStep,
    );
    let outputRef = null;
    /** @type {Record<string, any>} */
    let materialized;
    if (terminal.type === 'completed' && !suppressesContinuation) {
      const outputPayload = normalizeWorkflowOutputPayload(
        {
          schemaVersion: WORKFLOW_EXECUTION_PAYLOAD_SCHEMA_VERSION,
          kind: WORKFLOW_OUTPUT_PAYLOAD_KIND,
          value: terminal.result,
        },
        'commitVerifiedWorkflowActivityTerminal.output',
      );
      outputRef = await putVerifiedPayload(payloadStore, {
        value: outputPayload,
        payloadSchema: WORKFLOW_OUTPUT_PAYLOAD_SCHEMA,
        label: 'commitVerifiedWorkflowActivityTerminal.outputRef',
      });
      let selectedOutput;
      if (
        nextStep?.kind === 'activity' &&
        nextStep.input.kind === 'step-output' &&
        nextStep.input.step !== authority.cursor.stepId
      ) {
        selectedOutput = selectWorkflowStepOutput(
          nextStep,
          verified.outputs,
          'commitVerifiedWorkflowActivityTerminal successor',
        );
      }
      materialized = materializeWorkflowActivitySuccess({
        currentCursor: authority.cursor,
        planPayload: verified.planPayload,
        planRef: authority.cursor.planRef,
        startPayload: verified.startPayload,
        startRef: authority.cursor.startRef,
        outputPayload,
        outputRef,
        ...(selectedOutput ? { selectedOutput } : {}),
        sequence,
        observedAt: common.observedAt,
      });
    } else if (terminal.type === 'completed' || terminal.type === 'cancelled') {
      materialized = {
        completed: false,
        cursor: materializeWorkflowActivityCancellation({
          currentCursor: authority.cursor,
          sequence,
          observedAt: common.observedAt,
        }),
      };
    } else {
      materialized = materializeWorkflowActivityFailure({
        currentCursor: authority.cursor,
        planPayload: verified.planPayload,
        planRef: authority.cursor.planRef,
        startPayload: verified.startPayload,
        startRef: authority.cursor.startRef,
        outcome: terminal.type,
        sequence,
        observedAt: common.observedAt,
      });
    }
    let nextAdditionalInvocation;
    let nextAdditionalTimer;
    let nextAdditionalSignalWait;
    if (materialized.nextActivity) {
      const nextRequestRef = await putVerifiedPayload(payloadStore, {
        value: materialized.nextActivity.activityRequest,
        payloadSchema: ACTIVITY_REQUEST_PAYLOAD_SCHEMA,
        label: 'commitVerifiedWorkflowActivityTerminal.nextRequestRef',
      });
      nextAdditionalInvocation = {
        schemaVersion: EXECUTION_LEDGER_SCHEMA_VERSION,
        runId: common.runId,
        invocationId: materialized.nextActivity.invocationId,
        appId: state.run.appId,
        revisionId: state.run.revisionId,
        activityId: materialized.nextActivity.activityId,
        requestRef: nextRequestRef,
        status: InvocationStatus.RUNNABLE,
        generation: 0,
        version: 1,
        lastSequence: sequence,
        createdAt: common.observedAt,
        updatedAt: common.observedAt,
        workflow: {
          workflowId: authority.cursor.workflowId,
          planId: authority.cursor.planId,
          continuationId: materialized.nextActivity.continuationId,
          stepId: materialized.nextActivity.stepId,
          stepIndex: materialized.nextActivity.stepIndex,
        },
      };
    } else if (materialized.nextTimer) {
      nextAdditionalTimer = createWaitingWorkflowTimerSnapshot(
        state.run,
        materialized.cursor,
        materialized.nextTimer,
        sequence,
        common.observedAt,
      );
    } else if (materialized.nextSignalWait) {
      nextAdditionalSignalWait = createWaitingWorkflowSignalSnapshot(
        state.run,
        materialized.cursor,
        materialized.nextSignalWait,
        sequence,
        common.observedAt,
      );
    }
    const terminalSummary = createTerminalSummary(terminal);
    const eventType =
      terminal.type === 'completed'
        ? 'workflow-activity-succeeded'
        : terminal.type === 'cancelled'
          ? 'workflow-activity-cancelled'
          : 'workflow-activity-failed';
    const terminalStatuses = statusesForTerminal(terminal);
    const nextRun = {
      ...cloneJsonObject(state.run, 'current workflow run'),
      status: suppressesContinuation
        ? RunStatus.CANCELLED
        : terminal.type === 'completed'
          ? workflowStepCompletionStatus(materialized)
          : terminalStatuses.run,
      version: state.run.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
    };
    const nextInvocation = {
      ...cloneJsonObject(authority.invocation, 'current workflow invocation'),
      status: terminalStatuses.invocation,
      version: authority.invocation.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
      terminal: terminalSummary,
    };
    const nextAttempt = {
      ...cloneJsonObject(attempt, 'current workflow attempt'),
      status: terminalStatuses.attempt,
      version: attempt.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
      terminal: terminalSummary,
      evidenceRef,
    };
    const successor = workflowSuccessorDigestView({
      nextInvocation: nextAdditionalInvocation,
      nextTimer: nextAdditionalTimer,
      nextSignalWait: nextAdditionalSignalWait,
    });
    const requestDigest = createTransitionRequestDigest(eventType, {
      runId: common.runId,
      invocationId,
      cursor: guard,
      attemptId,
      fencingToken,
      generation,
      expectedVersion: common.expectedVersion,
      transitionId: common.transitionId,
      terminal: terminalSummary,
      evidenceRef,
      ...(terminal.type === 'completed' ? { outputRef, successor } : {}),
      actor: common.actor,
      coordinatorEpoch: common.coordinatorEpoch,
    });
    const event = createEventRecord(
      common.runId,
      sequence,
      common.transitionId,
      requestDigest,
      eventType,
      common.observedAt,
      common.actor,
      {
        coordinatorEpoch: common.coordinatorEpoch,
        invocationGeneration: generation,
      },
      {
        run: nextRun,
        invocation: nextInvocation,
        workflowCursor: materialized.cursor,
        attempt: nextAttempt,
        ...(nextAdditionalInvocation
          ? { nextInvocation: nextAdditionalInvocation }
          : {}),
        ...(nextAdditionalTimer ? { nextTimer: nextAdditionalTimer } : {}),
        ...(nextAdditionalSignalWait
          ? { nextSignalWait: nextAdditionalSignalWait }
          : {}),
      },
    );
    return /** @type {any} */ (
      await appendOrReplay({
        state,
        runId: common.runId,
        transitionId: common.transitionId,
        requestDigest,
        event,
        nextRun,
        nextInvocation,
        nextAdditionalInvocation,
        nextAdditionalTimer,
        nextAdditionalSignalWait,
        nextWorkflowCursor: materialized.cursor,
        nextAttempt,
        currentAttempt: attempt,
      })
    );
  }

  /**
   * Resolve one retained uncertain workflow activity from a supported complete
   * verified terminal transcript. The abandoned physical attempt is never
   * rewritten; completed evidence may advance output/successor state, while
   * failure evidence terminalizes only the logical invocation, cursor, and run.
   * @param {{runId: string, invocationId: string, cursor: {version: number, continuationId: string, stepId: string, stepIndex: number}, attemptId: string, fencingToken: string, generation: number, coordinatorEpoch?: number, expectedVersion: number, uncertaintyEventId: string, uncertaintySequence: number, transitionId: string, reconciliationId: string, reason: Record<string, any>, evidence: Record<string, any>, actor?: {kind: string, id: string}, observedAt?: number}} options - Evidence-backed uncertain workflow resolution.
   * @returns {Promise<{applied: boolean, receipt: Record<string, any>, run: Record<string, any>, workflowCursor: Record<string, any>, invocation: Record<string, any>, attempt: Record<string, any>, outputRef?: Record<string, any>, nextInvocation?: Record<string, any>}>} - Compound reconciliation outcome.
   */
  async function reconcileUncertainWorkflowActivityAttempt(options) {
    const value = cloneBoundedJsonObject(
      options,
      EXECUTION_LEDGER_MAX_REFERENCED_PAYLOAD_BYTES,
      'reconcileUncertainWorkflowActivityAttempt',
    );
    const common = normalizeTransitionOptions(
      value,
      [
        'runId',
        'invocationId',
        'cursor',
        'attemptId',
        'fencingToken',
        'generation',
        'coordinatorEpoch',
        'expectedVersion',
        'uncertaintyEventId',
        'uncertaintySequence',
        'transitionId',
        'reconciliationId',
        'reason',
        'evidence',
        'actor',
        'observedAt',
      ],
      'reconcileUncertainWorkflowActivityAttempt',
      now,
    );
    const invocationId = assertOpaqueId(
      value.invocationId,
      'reconcileUncertainWorkflowActivityAttempt.invocationId',
    );
    const guard = normalizeWorkflowCursorGuard(
      value.cursor,
      'reconcileUncertainWorkflowActivityAttempt.cursor',
    );
    const attemptId = assertOpaqueId(
      value.attemptId,
      'reconcileUncertainWorkflowActivityAttempt.attemptId',
    );
    const fencingToken = assertOpaqueId(
      value.fencingToken,
      'reconcileUncertainWorkflowActivityAttempt.fencingToken',
    );
    const generation = assertPositiveSafeInteger(
      value.generation,
      'reconcileUncertainWorkflowActivityAttempt.generation',
    );
    const reconciliationId = assertOpaqueId(
      value.reconciliationId,
      'reconcileUncertainWorkflowActivityAttempt.reconciliationId',
    );
    const uncertaintyEventId = assertOpaqueId(
      value.uncertaintyEventId,
      'reconcileUncertainWorkflowActivityAttempt.uncertaintyEventId',
    );
    const uncertaintySequence = assertPositiveSafeInteger(
      value.uncertaintySequence,
      'reconcileUncertainWorkflowActivityAttempt.uncertaintySequence',
    );
    const reason = cloneInlinePayload(
      value.reason,
      'reconcileUncertainWorkflowActivityAttempt.reason',
    );
    const state = await readVerifiedRun(common.runId);
    if (!state) throw new ExecutionLedgerNotFoundError(common.runId);
    const existingReceipt = await getTransitionReceipt(
      common.runId,
      common.transitionId,
    );
    if (existingReceipt) {
      const receiptState = await stateContainingTransitionReceipt(
        state,
        existingReceipt,
      );
      if (
        existingReceipt.type !== 'workflow-activity-uncertainty-reconciled' ||
        existingReceipt.invocation_id !== invocationId ||
        existingReceipt.attempt_id !== attemptId
      ) {
        throw new ExecutionLedgerTransitionConflictError(
          common.runId,
          common.transitionId,
        );
      }
      const existingEvent = receiptState.events[existingReceipt.sequence - 1];
      const snapshots = existingEvent
        ? eventSnapshots(existingEvent, common.runId)
        : undefined;
      const persistedReconciliation = snapshots?.reconciliation;
      const persistedCursor = snapshots?.workflowCursor;
      const persistedAttempt = receiptState.attempts.get(
        attemptMapKey(invocationId, attemptId),
      );
      const uncertaintyEvent = persistedReconciliation
        ? receiptState.events[persistedReconciliation.uncertaintySequence - 1]
        : undefined;
      const uncertaintySnapshots = uncertaintyEvent
        ? eventSnapshots(uncertaintyEvent, common.runId)
        : undefined;
      const priorCursor = workflowCursorAtOrBeforeSequence(
        receiptState,
        existingReceipt.sequence - 1,
      );
      if (
        !existingEvent ||
        existingEvent.event_id !== existingReceipt.event_id ||
        !snapshots ||
        !persistedReconciliation ||
        !persistedCursor ||
        !persistedAttempt ||
        !uncertaintyEvent ||
        uncertaintyEvent.type !== 'workflow-activity-became-uncertain' ||
        uncertaintyEvent.event_id !==
          persistedReconciliation.uncertaintyEventId ||
        !uncertaintySnapshots ||
        !priorCursor ||
        !hasSameCanonicalJson(workflowCursorGuard(priorCursor), guard)
      ) {
        throw new ExecutionLedgerProjectionError(
          common.runId,
          'workflow reconciliation receipt snapshots are unavailable',
        );
      }
      const payloadReader = createLedgerPayloadReader(
        payloadStore,
        common.runId,
      );
      const verifiedEvidence = validateLedgerAttemptEvidence(
        value.evidence,
        await createLedgerAttemptStart(
          uncertaintySnapshots.run,
          uncertaintySnapshots.invocation,
          persistedAttempt,
          payloadReader,
        ),
        'reconcileUncertainWorkflowActivityAttempt.evidence',
      );
      assertSupportedWorkflowActivityTerminal(
        verifiedEvidence.terminal,
        verifiedEvidence.evidence,
        persistedAttempt.cancellationRequest,
        persistedAttempt.updatedAt,
        'reconcileUncertainWorkflowActivityAttempt.evidence',
      );
      await assertAttemptEvidenceMatchesManagedEffects(
        verifiedEvidence.evidence,
        persistedAttempt,
        /** @type {{effects: Map<string, Record<string, any>>}} */ (
          receiptState
        ),
        payloadReader,
        effectVerifierRegistry,
        common.runId,
      );
      assertWorkflowActivityHasNoManagedEffects(
        receiptState,
        persistedAttempt,
        'reconcileUncertainWorkflowActivityAttempt',
      );
      const terminal = verifiedEvidence.terminal;
      if (
        terminal.attemptId !== attemptId ||
        !hasSameCanonicalJson(
          await payloadReader.readEvidence(persistedReconciliation.evidenceRef),
          verifiedEvidence.evidence,
        )
      ) {
        throw new ExecutionLedgerTransitionConflictError(
          common.runId,
          common.transitionId,
        );
      }
      let outputRef = null;
      let successor = null;
      if (terminal.type === 'completed') {
        const outputBinding = persistedCursor.outputs[priorCursor.stepIndex];
        if (outputBinding) {
          if (
            outputBinding.stepId !== priorCursor.stepId ||
            outputBinding.stepIndex !== priorCursor.stepIndex
          ) {
            throw new ExecutionLedgerProjectionError(
              common.runId,
              'workflow reconciliation receipt output is invalid',
            );
          }
          const outputPayload = await payloadReader.readWorkflowOutput(
            outputBinding.outputRef,
          );
          if (!hasSameCanonicalJson(outputPayload.value, terminal.result)) {
            throw new ExecutionLedgerTransitionConflictError(
              common.runId,
              common.transitionId,
            );
          }
          outputRef = outputBinding.outputRef;
        } else if (
          persistedCursor.disposition !== WorkflowCursorDisposition.CANCELLED
        ) {
          throw new ExecutionLedgerProjectionError(
            common.runId,
            'workflow reconciliation receipt output is unavailable',
          );
        }
        successor = workflowSuccessorDigestView(snapshots);
      } else if (
        snapshots.nextInvocation ||
        snapshots.nextTimer ||
        snapshots.nextSignalWait
      ) {
        throw new ExecutionLedgerProjectionError(
          common.runId,
          'failed workflow reconciliation retains a successor invocation',
        );
      }
      const requestDigest = createTransitionRequestDigest(
        'workflow-activity-uncertainty-reconciled',
        {
          runId: common.runId,
          invocationId,
          cursor: guard,
          attemptId,
          fencingToken,
          generation,
          expectedVersion: common.expectedVersion,
          transitionId: common.transitionId,
          reconciliationId,
          uncertaintyEventId,
          uncertaintySequence,
          verifier: persistedReconciliation.verifier,
          evidenceRef: persistedReconciliation.evidenceRef,
          terminal: createTerminalSummary(terminal),
          outputRef,
          successor,
          reason,
          actor: common.actor,
          coordinatorEpoch: common.coordinatorEpoch,
        },
      );
      const existing = assertMatchingReceipt(
        receiptState,
        existingReceipt,
        requestDigest,
      );
      return /** @type {any} */ (
        await existingTransitionResult(
          receiptState,
          /** @type {Record<string, any>} */ (existing),
        )
      );
    }
    if (state.head.version !== common.expectedVersion) {
      throw new ExecutionLedgerConflictError(common.runId, 'stale run version');
    }
    const authority = getUncertainWorkflowActivityAuthority(
      state,
      invocationId,
      guard,
      'reconcileUncertainWorkflowActivityAttempt',
    );
    const verified = await verifyWorkflowCursorActivity(
      state,
      authority.cursor,
      authority.invocation,
      'reconcileUncertainWorkflowActivityAttempt',
    );
    assertWorkflowActivityDispatchSupported(
      state,
      authority.cursor,
      verified.planPayload,
      'reconcileUncertainWorkflowActivityAttempt',
    );
    const attempt = state.attempts.get(attemptMapKey(invocationId, attemptId));
    const uncertaintyEvent = state.events[uncertaintySequence - 1];
    if (
      !attempt ||
      authority.invocation.generation !== generation ||
      attempt.status !== AttemptStatus.ABANDONED ||
      !hasExactWorkflowActivityUncertaintyEventLink({
        run: state.run,
        invocation: authority.invocation,
        workflowCursor: authority.cursor,
        attempt,
        reconciliation: {
          invocationId,
          attemptId,
          generation,
          coordinatorEpoch: common.coordinatorEpoch,
          fencingToken,
          uncertaintyEventId,
          uncertaintySequence,
        },
        uncertaintyEvent,
        events: state.events,
        runId: common.runId,
      })
    ) {
      throw new ExecutionLedgerConflictError(
        common.runId,
        'workflow attempt is not the retained uncertain activity attempt',
      );
    }
    assertCurrentAttemptFence(
      attempt,
      { coordinatorEpoch: common.coordinatorEpoch, fencingToken, generation },
      common.runId,
    );
    assertWorkflowActivityHasNoManagedEffects(
      state,
      attempt,
      'reconcileUncertainWorkflowActivityAttempt',
    );
    if (
      common.observedAt < state.run.updatedAt ||
      common.observedAt < authority.cursor.updatedAt ||
      common.observedAt < attempt.updatedAt
    ) {
      throw new ExecutionLedgerConflictError(
        common.runId,
        'workflow reconciliation observation precedes durable state',
      );
    }
    const payloadReader = createLedgerPayloadReader(payloadStore, common.runId);
    const verifiedEvidence = validateLedgerAttemptEvidence(
      value.evidence,
      await createLedgerAttemptStart(
        state.run,
        authority.invocation,
        attempt,
        payloadReader,
      ),
      'reconcileUncertainWorkflowActivityAttempt.evidence',
    );
    assertSupportedWorkflowActivityTerminal(
      verifiedEvidence.terminal,
      verifiedEvidence.evidence,
      attempt.cancellationRequest,
      attempt.updatedAt,
      'reconcileUncertainWorkflowActivityAttempt.evidence',
    );
    await assertAttemptEvidenceMatchesManagedEffects(
      verifiedEvidence.evidence,
      attempt,
      state,
      payloadReader,
      effectVerifierRegistry,
      common.runId,
    );
    const terminal = verifiedEvidence.terminal;
    if (terminal.attemptId !== attemptId) {
      throw new TypeError(
        'reconcileUncertainWorkflowActivityAttempt.evidence must end with a supported terminal for the exact retained attempt.',
      );
    }
    const evidenceRef = await putVerifiedPayload(payloadStore, {
      value: verifiedEvidence.evidence,
      payloadSchema: ACTIVITY_EVIDENCE_PAYLOAD_SCHEMA,
      label: 'reconcileUncertainWorkflowActivityAttempt.evidenceRef',
    });
    const sequence = state.head.sequence + 1;
    const nextStep =
      verified.planPayload.definition.steps[authority.cursor.stepIndex + 1];
    const suppressesContinuation = Boolean(
      terminal.type === 'completed' &&
      state.run.cancellationRequest &&
      nextStep,
    );
    let outputRef = null;
    /** @type {Record<string, any>} */
    let materialized;
    if (terminal.type === 'completed' && !suppressesContinuation) {
      const outputPayload = normalizeWorkflowOutputPayload(
        {
          schemaVersion: WORKFLOW_EXECUTION_PAYLOAD_SCHEMA_VERSION,
          kind: WORKFLOW_OUTPUT_PAYLOAD_KIND,
          value: terminal.result,
        },
        'reconcileUncertainWorkflowActivityAttempt.output',
      );
      outputRef = await putVerifiedPayload(payloadStore, {
        value: outputPayload,
        payloadSchema: WORKFLOW_OUTPUT_PAYLOAD_SCHEMA,
        label: 'reconcileUncertainWorkflowActivityAttempt.outputRef',
      });
      let selectedOutput;
      if (
        nextStep?.kind === 'activity' &&
        nextStep.input.kind === 'step-output' &&
        nextStep.input.step !== authority.cursor.stepId
      ) {
        selectedOutput = selectWorkflowStepOutput(
          nextStep,
          verified.outputs,
          'reconcileUncertainWorkflowActivityAttempt successor',
        );
      }
      materialized = materializeUncertainWorkflowActivitySuccess({
        currentCursor: authority.cursor,
        planPayload: verified.planPayload,
        planRef: authority.cursor.planRef,
        startPayload: verified.startPayload,
        startRef: authority.cursor.startRef,
        outputPayload,
        outputRef,
        ...(selectedOutput ? { selectedOutput } : {}),
        sequence,
        observedAt: common.observedAt,
      });
    } else if (terminal.type === 'completed' || terminal.type === 'cancelled') {
      materialized = {
        completed: false,
        cursor: materializeWorkflowActivityCancellation({
          currentCursor: authority.cursor,
          sequence,
          observedAt: common.observedAt,
        }),
      };
    } else {
      materialized = materializeUncertainWorkflowActivityFailure({
        currentCursor: authority.cursor,
        planPayload: verified.planPayload,
        planRef: authority.cursor.planRef,
        startPayload: verified.startPayload,
        startRef: authority.cursor.startRef,
        outcome: terminal.type,
        sequence,
        observedAt: common.observedAt,
      });
    }
    let nextAdditionalInvocation;
    let nextAdditionalTimer;
    let nextAdditionalSignalWait;
    if (materialized.nextActivity) {
      const nextRequestRef = await putVerifiedPayload(payloadStore, {
        value: materialized.nextActivity.activityRequest,
        payloadSchema: ACTIVITY_REQUEST_PAYLOAD_SCHEMA,
        label: 'reconcileUncertainWorkflowActivityAttempt.nextRequestRef',
      });
      nextAdditionalInvocation = {
        schemaVersion: EXECUTION_LEDGER_SCHEMA_VERSION,
        runId: common.runId,
        invocationId: materialized.nextActivity.invocationId,
        appId: state.run.appId,
        revisionId: state.run.revisionId,
        activityId: materialized.nextActivity.activityId,
        requestRef: nextRequestRef,
        status: InvocationStatus.RUNNABLE,
        generation: 0,
        version: 1,
        lastSequence: sequence,
        createdAt: common.observedAt,
        updatedAt: common.observedAt,
        workflow: {
          workflowId: authority.cursor.workflowId,
          planId: authority.cursor.planId,
          continuationId: materialized.nextActivity.continuationId,
          stepId: materialized.nextActivity.stepId,
          stepIndex: materialized.nextActivity.stepIndex,
        },
      };
    } else if (materialized.nextTimer) {
      nextAdditionalTimer = createWaitingWorkflowTimerSnapshot(
        state.run,
        materialized.cursor,
        materialized.nextTimer,
        sequence,
        common.observedAt,
      );
    } else if (materialized.nextSignalWait) {
      nextAdditionalSignalWait = createWaitingWorkflowSignalSnapshot(
        state.run,
        materialized.cursor,
        materialized.nextSignalWait,
        sequence,
        common.observedAt,
      );
    }
    const terminalSummary = createTerminalSummary(terminal);
    const terminalStatuses = statusesForTerminal(terminal);
    const nextRun = {
      ...cloneJsonObject(state.run, 'current workflow run'),
      status: suppressesContinuation
        ? RunStatus.CANCELLED
        : terminal.type === 'completed'
          ? workflowStepCompletionStatus(materialized)
          : terminalStatuses.run,
      version: state.run.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
    };
    const nextInvocation = cloneJsonObject(
      authority.invocation,
      'current uncertain workflow invocation',
    );
    delete nextInvocation.uncertainty;
    nextInvocation.status = terminalStatuses.invocation;
    nextInvocation.version = authority.invocation.version + 1;
    nextInvocation.lastSequence = sequence;
    nextInvocation.updatedAt = common.observedAt;
    nextInvocation.terminal = terminalSummary;
    const reconciliation = normalizeUncertainAttemptReconciliation(
      {
        reconciliationId,
        invocationId,
        attemptId,
        generation,
        coordinatorEpoch: common.coordinatorEpoch,
        fencingToken,
        uncertaintyEventId,
        uncertaintySequence,
        verifier: UNCERTAIN_ATTEMPT_RECONCILIATION_VERIFIER,
        evidenceRef,
        terminal: terminalSummary,
        reason,
      },
      'reconcileUncertainWorkflowActivityAttempt.reconciliation',
      SUPPORTED_WORKFLOW_ACTIVITY_TERMINAL_TYPES,
    );
    const successor = workflowSuccessorDigestView({
      nextInvocation: nextAdditionalInvocation,
      nextTimer: nextAdditionalTimer,
      nextSignalWait: nextAdditionalSignalWait,
    });
    const requestDigest = createTransitionRequestDigest(
      'workflow-activity-uncertainty-reconciled',
      {
        runId: common.runId,
        invocationId,
        cursor: guard,
        attemptId,
        fencingToken,
        generation,
        expectedVersion: common.expectedVersion,
        transitionId: common.transitionId,
        reconciliationId,
        uncertaintyEventId,
        uncertaintySequence,
        verifier: reconciliation.verifier,
        evidenceRef,
        terminal: terminalSummary,
        outputRef,
        successor,
        reason,
        actor: common.actor,
        coordinatorEpoch: common.coordinatorEpoch,
      },
    );
    const event = createEventRecord(
      common.runId,
      sequence,
      common.transitionId,
      requestDigest,
      'workflow-activity-uncertainty-reconciled',
      common.observedAt,
      common.actor,
      {
        coordinatorEpoch: common.coordinatorEpoch,
        invocationGeneration: generation,
      },
      {
        run: nextRun,
        invocation: nextInvocation,
        workflowCursor: materialized.cursor,
        reconciliation,
        ...(nextAdditionalInvocation
          ? { nextInvocation: nextAdditionalInvocation }
          : {}),
        ...(nextAdditionalTimer ? { nextTimer: nextAdditionalTimer } : {}),
        ...(nextAdditionalSignalWait
          ? { nextSignalWait: nextAdditionalSignalWait }
          : {}),
      },
    );
    return /** @type {any} */ (
      await appendOrReplay({
        state,
        runId: common.runId,
        transitionId: common.transitionId,
        requestDigest,
        event,
        nextRun,
        nextInvocation,
        nextAdditionalInvocation,
        nextAdditionalTimer,
        nextAdditionalSignalWait,
        nextWorkflowCursor: materialized.cursor,
      })
    );
  }

  /**
   * Permanently close scheduling for an abandoned, transcript-less workflow
   * without resolving the physical outcome. The operator's decision, not the
   * current coordinator session or clock, identifies an exact retry.
   * @param {{actor: {kind: string, id: string}, decision: Record<string, any>}} options - Confirmed private handoff.
   * @returns {Promise<ReturnType<typeof import('./commit.js').transitionResult>>} - Applied or retained receipt.
   */
  async function retireUnknownWorkflowActivity(options) {
    if (!resolvedCoordinatorAuthority) {
      throw new Error(
        'Workflow retirement requires exclusive coordinator authority.',
      );
    }
    assertExactKeys(
      options,
      ['actor', 'decision'],
      'workflow retirement request',
    );
    const actor = normalizeActor(options.actor);
    const retirement = normalizeWorkflowRetirement(options.decision);
    const { runId, requestId } = retirement;
    const type = 'workflow-activity-uncertainty-retired';
    const transitionId = `retire:${requestId}`;
    const requestDigest = createTransitionRequestDigest(type, {
      actor,
      retirement,
    });
    await assertCurrentCoordinatorAuthority();
    const state = await readVerifiedRun(runId);
    if (!state) throw new ExecutionLedgerNotFoundError(runId);
    if (state.run.appId !== resolvedCoordinatorAuthority.appId) {
      throw new ExecutionLedgerConflictError(
        runId,
        'retirement authority scope mismatch',
      );
    }
    const existing = assertMatchingReceipt(
      state,
      await getTransitionReceipt(runId, transitionId),
      requestDigest,
    );
    if (existing) return await existingTransitionResult(state, existing);
    const sequence = state.head.sequence + 1;
    const observedAt = normalizeObservedAt(now(), 'workflow retirement time');
    const snapshots = deriveWorkflowRetirement(
      state,
      retirement,
      sequence,
      observedAt,
    );
    const event = createEventRecord(
      runId,
      sequence,
      transitionId,
      requestDigest,
      type,
      observedAt,
      actor,
      {
        coordinatorEpoch: resolvedCoordinatorAuthority.epoch,
        invocationGeneration: snapshots.attempt.generation,
      },
      {
        ...snapshots,
        retirement,
        coordinatorAuthority: resolvedCoordinatorAuthority,
      },
    );
    return await appendOrReplay({
      state,
      runId,
      transitionId,
      requestDigest,
      event,
      nextRun: snapshots.run,
      nextInvocation: snapshots.invocation,
      nextWorkflowCursor: snapshots.workflowCursor,
    });
  }

  return {
    verifyWorkflowCursorActivity,
    claimWorkflowActivity,
    markWorkflowActivityStarted,
    abandonUnstartedWorkflowActivityAttempt,
    markWorkflowActivityAttemptUncertain,
    commitVerifiedWorkflowActivityTerminal,
    reconcileUncertainWorkflowActivityAttempt,
    retireUnknownWorkflowActivity,
  };
};

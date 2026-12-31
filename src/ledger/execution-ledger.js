import {
  ACTIVITY_PROTOCOL_NAME,
  ACTIVITY_PROTOCOL_VERSION,
  validateActivityProtocolComponentFrame,
  validateActivityProtocolHostFrame,
} from '../contracts/activity-protocol.js';
import { assertApplicationRevisionId } from '../contracts/application-revision.js';
import {
  createExecutionPayloadId,
  encodeCanonicalJsonPayload,
} from '../contracts/execution-payload.js';
import {
  cloneBoundedJsonObject,
  cloneJsonObject,
} from '../contracts/json-value.js';
import { assertLogicalId } from '../contracts/logical-id.js';
import {
  CONDITION_TYPE,
  KEY_TYPE,
  validateTransactionWrite,
} from '../storage/base.js';
import { comparePortablePageKeys } from '../storage/utils.js';
import {
  assertCoordinatorAuthorityCurrent,
  assertCoordinatorAuthorityToken,
  createCoordinatorAuthorityFence,
} from './coordinator-authority.js';
import {
  CoordinatorQuiescenceBarrierClosedError,
  createCoordinatorQuiescenceBarrier,
} from './coordinator-quiescence-barrier.js';
import {
  createReadyWorkCursor,
  createReadyWorkPageItem,
  createRunDirectoryCursor,
  createRunDirectoryPageItem,
  normalizeReadyWorkPageOptions,
  normalizeRunDirectoryPageOptions,
  normalizeWorkflowCursorGuard,
  parseReadyWorkCursor,
  parseRunDirectoryCursor,
  workflowCursorAtOrBeforeSequence,
  workflowCursorGuard,
} from './execution/cursors.js';
import {
  createTransitionRequestDigest,
  workflowSuccessorDigestView,
} from './execution/digests.js';
import {
  classifyNotAppliedManagedEffectSuccessorSource,
  createEventRecord,
  createTransitionRecord,
  deriveWorkflowRetirement,
  eventSnapshots,
  getCurrentGenerationAttempt,
  hasExactEffectUncertaintyEventLink,
  hasExactUncertaintyEventLink,
  hasExactWorkflowActivityUncertaintyEventLink,
  normalizeTransitionReceipt,
  normalizeWorkflowRetirement,
  projectWorkflowActivityUncertainty,
} from './execution/events.js';
import {
  assertAttemptEvidenceMatchesManagedEffects,
  assertCurrentAttemptFence,
  assertManagedEffectSuccessorPlannedRequest,
  assertManagedEffectSuccessorTerminal,
  assertNewManagedEffectText,
  assertSupportedManualTerminal,
  assertSupportedWorkflowActivityTerminal,
  createAttemptId,
  createLedgerAttemptStart,
  createManagedEffectSuccessorTerminalEvidence,
  pendingEffectCancellation,
  statusesForTerminal,
  validateLedgerAttemptEvidence,
} from './execution/evidence.js';
import { bindHistory, pkEq, skBegins } from './execution/history.js';
import {
  createLedgerPayloadReader,
  putVerifiedPayload,
  readWorkflowCursorOutputs,
} from './execution/payloads.js';
import { classifyWorkflowSignalDelivery } from './execution/signal-rules.js';
import {
  ACTIVITY_EVIDENCE_PAYLOAD_SCHEMA,
  DEFAULT_PRE_START_EFFECT_CANCELLATION,
  KEY_NAME,
  SORT_KEY_NAME,
  STOPPED_ATTEMPT_SETTLEMENT_REASON_MAX_BYTES,
  SUPPORTED_WORKFLOW_ACTIVITY_TERMINAL_TYPES,
  TERMINAL_TYPES,
  UNCERTAIN_ATTEMPT_RECONCILIATION_VERIFIER,
  WorkflowSignalDeliveryStatus,
  WorkflowSignalWaitStatus,
  WorkflowTimerStatus,
  assertRunDirectoryMatchesRun,
  assertStoppedAttemptClosureFits,
  assertSupportedKeys,
  assertWorkflowStoppedAttemptClosureFits,
  attemptMapKey,
  cloneWorkflowAttemptUncertaintyReason,
  createAttemptProjectionRecord,
  createEffectProjectionRecord,
  createHeadRecord,
  createInvocationProjectionRecord,
  createRunDirectoryRecord,
  createRunProjectionRecord,
  createSignalDeliveryIdentityRecord,
  createSignalDeliveryTransitionId,
  createSuccessorIdentityRecord,
  createTerminalSummary,
  createWaitingWorkflowSignalSnapshot,
  createWaitingWorkflowTimerSnapshot,
  createWorkflowCursorProjectionRecord,
  createWorkflowSignalDeliveryProjectionRecord,
  createWorkflowSignalWaitProjectionRecord,
  createWorkflowTimerFireTransitionId,
  createWorkflowTimerProjectionRecord,
  effectMapKey,
  normalizeActor,
  normalizeCancellationReason,
  normalizeManagedEffectSuccessorRunInput,
  normalizeObservedAt,
  normalizeRunDirectoryRecord,
  normalizeRunTrigger,
  normalizeUncertainAttemptReconciliation,
  normalizeWorkflowSignalDeliverySnapshot,
  normalizeWorkflowSignalWaitSnapshot,
  normalizeWorkflowTimerSnapshot,
  workflowSettlementTime,
  workflowStartDeadline,
} from './execution/snapshots.js';
import {
  selectWorkflowStepOutput,
  workflowStepCompletionStatus,
} from './execution/workflow-projection.js';
import { getLocalApplicationRunCreationFence } from './local-application-activation.js';
import {
  createExecutionLedgerAttemptLogPage,
  createExecutionLedgerAttemptLogPageCursor,
  normalizeExecutionLedgerAttemptLogPageOptions,
  normalizeExecutionLedgerAttemptLogPageScope,
  parseExecutionLedgerAttemptLogPageCursor,
} from './records/attempt-log-page.js';
import {
  EXECUTION_LEDGER_ATTEMPT_LOG_DISCLOSURE,
  EXECUTION_LEDGER_ATTEMPT_LOG_ENTRY_SORT_KEY_PREFIX,
  EXECUTION_LEDGER_ATTEMPT_LOG_MAX_CUMULATIVE_PAYLOAD_BYTES,
  EXECUTION_LEDGER_ATTEMPT_LOG_MAX_ENTRIES,
  EXECUTION_LEDGER_ATTEMPT_LOG_PAYLOAD_SCHEMA,
  advanceExecutionLedgerAttemptLogHeadRecord,
  createExecutionLedgerAttemptLogEntryRecord,
  createExecutionLedgerAttemptLogScope,
  createInitialExecutionLedgerAttemptLogHeadRecord,
  getExecutionLedgerAttemptLogEntrySortKey,
  getExecutionLedgerAttemptLogHeadSortKey,
  normalizeExecutionLedgerAttemptLogEntryRecord,
  normalizeExecutionLedgerAttemptLogHeadRecord,
} from './records/attempt-log.js';
import {
  AttemptStatus,
  EXECUTION_LEDGER_MAX_EVENT_PAYLOAD_BYTES,
  EXECUTION_LEDGER_MAX_EVIDENCE_FRAMES,
  EXECUTION_LEDGER_MAX_INLINE_PAYLOAD_BYTES,
  EXECUTION_LEDGER_MAX_OPAQUE_ID_BYTES,
  EXECUTION_LEDGER_MAX_REFERENCED_PAYLOAD_BYTES,
  EXECUTION_LEDGER_MAX_UNRESOLVED_MANAGED_EFFECTS,
  EXECUTION_LEDGER_SCHEMA_VERSION,
  EffectStatus,
  ExecutionLedgerConflictError,
  ExecutionLedgerNotFoundError,
  ExecutionLedgerProjectionError,
  ExecutionLedgerRunConflictError,
  ExecutionLedgerTransitionConflictError,
  InvocationStatus,
  MANAGED_EFFECT_OUTCOME_PAYLOAD_SCHEMA,
  MANAGED_EFFECT_RECONCILIATION_EVIDENCE_PAYLOAD_SCHEMA,
  MANAGED_EFFECT_REQUEST_PAYLOAD_SCHEMA,
  RunStatus,
  assertExactKeys,
  assertNonnegativeSafeInteger,
  assertOpaqueId,
  assertPositiveSafeInteger,
  assertSnapshotKeys,
  cloneInlinePayload,
  cloneReferencedPayload,
  cloneReferencedPayloadObject,
  createManagedEffectDestinationId,
  deepFreezeJson,
  effectVerifierKey,
  hasSameCanonicalJson,
  normalizeEffectAdapterDescriptor,
  normalizeEffectDestinationDescriptor,
  normalizeEffectEvidenceVerifiers,
  normalizeEffectVerifierDescriptor,
  normalizeManagedEffectOutcome,
  normalizeManagedEffectRequest,
  normalizeReplayProperties,
  verifyManagedEffectOutcome,
  verifyManagedEffectReconciliationEvidence,
  verifyPayloadBytes,
} from './records/execution-ledger-contract.js';
import { assertLocalAdmissionRevision } from './records/local-admission.js';
import {
  MANAGED_EFFECT_SUCCESSOR_ACTIVITY_ID,
  assertInitialManagedEffectSuccessorRetryEligible,
  assertManagedEffectSuccessorAuthorizationDerived,
  createManagedEffectSuccessorAuthorization,
  normalizeManagedEffectSuccessorAuthorization,
} from './records/managed-effect-successor-contract.js';
import {
  EXECUTION_LEDGER_READY_WORK_SORT_KEY_PREFIX,
  ExecutionLedgerReadyWorkKind,
  createExecutionLedgerReadyWorkRecord,
  createExecutionLedgerReadyWorkScope,
  normalizeExecutionLedgerReadyWorkRecord,
  parseExecutionLedgerReadyWorkSortKey,
} from './records/ready-work.js';
import {
  getAttemptProjectionSortKey,
  getRunHeadSortKey,
  getTransitionSortKey,
} from './records/record-key.js';
import {
  EXECUTION_LEDGER_RUN_DIRECTORY_SORT_KEY_PREFIX,
  createExecutionLedgerRunDirectoryScope,
} from './records/run-directory.js';
import { EXECUTION_LEDGER_RUN_OUTPUT_MAX_BYTES } from './records/run-output.js';
import { normalizeScheduleRunCause } from './records/schedule-occurrence.js';
import {
  WORKFLOW_ACTIVITY_REQUEST_MAX_BYTES as ACTIVITY_REQUEST_MAX_BYTES,
  WORKFLOW_ACTIVITY_REQUEST_PAYLOAD_SCHEMA as ACTIVITY_REQUEST_PAYLOAD_SCHEMA,
  WORKFLOW_EXECUTION_PAYLOAD_SCHEMA_VERSION,
  WORKFLOW_OUTPUT_PAYLOAD_KIND,
  WORKFLOW_OUTPUT_PAYLOAD_SCHEMA,
  WORKFLOW_PLAN_PAYLOAD_KIND,
  WORKFLOW_PLAN_PAYLOAD_SCHEMA,
  WORKFLOW_START_PAYLOAD_KIND,
  WORKFLOW_START_PAYLOAD_SCHEMA,
  WorkflowCursorDisposition,
  assertWorkflowRunId,
  assertWorkflowSignalWaitId,
  assertWorkflowTimerId,
  isWorkflowActivityDispatchSupported,
  materializeFirstWorkflowStep,
  materializeUncertainWorkflowActivityFailure,
  materializeUncertainWorkflowActivitySuccess,
  materializeWorkflowActivityCancellation,
  materializeWorkflowActivityClaimRelease,
  materializeWorkflowActivityFailure,
  materializeWorkflowActivitySuccess,
  materializeWorkflowActivityUncertainty,
  materializeWorkflowCancellationIntent,
  materializeWorkflowCursorActivity,
  materializeWorkflowSignalAcceptance,
  materializeWorkflowTimerFire,
  normalizeWorkflowActivityRequest,
  normalizeWorkflowCursor,
  normalizeWorkflowOutputPayload,
  normalizeWorkflowPlanPayload,
  normalizeWorkflowStartPayload,
} from './records/workflow-execution-contract.js';
import { observeWorkloadRun } from './records/workload-health.js';
import {
  reconcilePreparedScheduleWorkflowAdmission,
  resolvePreparedScheduleWorkflowAdmission,
} from './schedule-control.js';
import { prepareRunNowStart, readRunNowRequest } from './schedule-run-now.js';

/**
 * The V10 ledger carries forward the proven single-activity and managed-effect
 * state machines while adding a transactionally maintained ready-work
 * projection. The projection is only a locator: the append-only event stream,
 * rebuilt projections, and ordinary fenced transitions remain execution
 * authority. Its table write authority is a trusted control-plane boundary:
 * content IDs and request digests detect inconsistent records, but are not
 * signatures against a writer that can replace an entire semantically valid
 * history.
 */
// V10 intentionally does not read v1-v9 records. Older durable records remain
// isolated under their original sort-key and run-directory namespaces.

/**
 * Unforgeable construction provenance for execution-ledger views. Keeping this
 * outside the returned object prevents a copied method surface or caller-owned
 * brand from claiming the DB client/table transaction domain certified for a
 * resident coordinator.
 * @typedef {Parameters<typeof createExecutionLedger>[0]} LedgerOptions
 * @typedef {object} LedgerScope
 * @property {DBClient} db - Exact transaction domain.
 * @property {string} tableName - Resolved ledger table.
 * @property {LedgerOptions['payloadStore']} payloadStore - Bound immutable payload store.
 * @property {boolean} coordinatorAuthorityBound - Whether this view already has an authority.
 * @property {import('./coordinator-authority.js').CoordinatorAuthorityToken | undefined} coordinatorAuthority - Exact epoch token for bound views.
 * @property {import('../storage/base.js').TransactionConditionCheck[]} additionalFences - Inherited write conditions.
 * @property {LedgerOptions['effectEvidenceVerifiers']} effectEvidenceVerifiers - Effect verifiers for this binding.
 * @property {() => number} now - Ledger clock shared across derived views.
 * @property {ExecutionLedgerStore['bindCoordinatorAuthority']} bindCoordinatorAuthority - One-way authority binding.
 */
/** @type {WeakMap<object, Readonly<LedgerScope>>} */
const EXECUTION_LEDGER_STORE_SCOPES = new WeakMap();

/**
 * @typedef {import('../storage/base.js').DBClient} DBClient
 */
/**
 * @typedef {{appId: string, revisionId: string, activityId: string, runId: string, invocationId: string, attemptId: string, generation: number, coordinatorEpoch: number, fencingToken: string}} ActivityAttemptLogScope
 */
/**
 * @typedef {{applied: boolean, outcome: 'cancellation-requested'|'terminal-authoritative'|'outcome-uncertain', receipt?: Record<string, any>, run: Record<string, any>, invocation: Record<string, any>, attempt?: Record<string, any>}} ManualCancellationResult
 */
/**
 * @typedef {{applied: boolean, outcome: 'cancellation-requested'|'terminal-authoritative'|'outcome-uncertain', cancellationDeliveryRequired: boolean, receipt?: Record<string, any>, run: Record<string, any>, workflowCursor: Record<string, any>, invocation?: Record<string, any>, timer?: Record<string, any>, signalWait?: Record<string, any>, attempt?: Record<string, any>}} WorkflowCancellationResult
 */

export {
  AttemptStatus,
  EffectStatus,
  EXECUTION_LEDGER_MAX_EVENT_PAYLOAD_BYTES,
  EXECUTION_LEDGER_MAX_EVIDENCE_FRAMES,
  EXECUTION_LEDGER_MAX_INLINE_PAYLOAD_BYTES,
  EXECUTION_LEDGER_MAX_OPAQUE_ID_BYTES,
  EXECUTION_LEDGER_MAX_REFERENCED_PAYLOAD_BYTES,
  EXECUTION_LEDGER_MAX_UNRESOLVED_MANAGED_EFFECTS,
  EXECUTION_LEDGER_SCHEMA_VERSION,
  ExecutionLedgerConflictError,
  ExecutionLedgerNotFoundError,
  ExecutionLedgerProjectionError,
  ExecutionLedgerRunConflictError,
  ExecutionLedgerTransitionConflictError,
  InvocationStatus,
  RunStatus,
  createManagedEffectDestinationId,
};

const RUN_DIRECTORY_MAX_ROW_RETRIES = 10;

// A caller that misses its own commit can lose dispatch authority for good.
// Outlast every transition that parallel managed effects can append meanwhile.
const COMMITTED_RUN_READ_MAX_ATTEMPTS =
  EXECUTION_LEDGER_MAX_UNRESOLVED_MANAGED_EFFECTS * 4;

// Only these statuses have an output terminal. Retirement ends scheduling,
// but never invents an activity result.
const TERMINAL_RUN_STATUSES = new Set([
  RunStatus.COMPLETED,
  RunStatus.FAILED,
  RunStatus.CANCELLED,
]);

const WORKFLOW_SUCCESSOR_ERRORS = new Map([
  [
    WorkflowCursorDisposition.ACTIVITY_SUCCESSOR_FAILED,
    {
      code: 'workflow-activity-successor-failed',
      name: 'WorkflowActivitySuccessorError',
    },
  ],
  [
    WorkflowCursorDisposition.TIMER_SUCCESSOR_FAILED,
    {
      code: 'workflow-timer-successor-failed',
      name: 'WorkflowTimerSuccessorError',
    },
  ],
  [
    WorkflowCursorDisposition.SIGNAL_SUCCESSOR_FAILED,
    {
      code: 'workflow-signal-successor-failed',
      name: 'WorkflowSignalSuccessorError',
    },
  ],
]);

const EFFECT_NOT_APPLIED_RUN_OUTPUT_ERROR = Object.freeze({
  code: 'managed-effect-not-applied',
  name: 'ManagedEffectNotAppliedError',
  message: 'The managed effect was verified as not applied.',
  details: {},
});

/**
 * @param {string} propertyName - Property name.
 * @param {unknown} propertyValue - Required value.
 * @returns {import('../storage/base.js').KeyCondition} - Equality condition.
 */
function eq(propertyName, propertyValue) {
  return {
    conditionType: CONDITION_TYPE.EQUALS,
    propertyName,
    propertyValue,
  };
}

/**
 * @param {string} propertyName - Property name.
 * @returns {import('../storage/base.js').KeyCondition} - Nonexistence condition.
 */
function notExists(propertyName) {
  return {
    conditionType: CONDITION_TYPE.NOT_EXISTS,
    propertyName,
  };
}

/**
 * @param {unknown} error - Candidate conditional failure.
 * @returns {boolean} - Whether a conditional transaction lost its race.
 */
function isConditionalCheckFailed(error) {
  return (
    error instanceof Error && error.name === 'ConditionalCheckFailedException'
  );
}

/**
 * Strip Activity Protocol transport correlation from one already-reverified
 * terminal. The durable output surface retains only the logical type and
 * application value.
 * @param {unknown} value - Candidate persisted terminal frame.
 * @param {Record<string, any>} summary - Exact retained terminal summary.
 * @param {string} runId - Run identity for safe projection diagnostics.
 * @returns {{type: string, result?: any, error?: Record<string, any>}} - Sensitive logical terminal.
 */
function projectRunOutputActivityTerminal(value, summary, runId) {
  let terminal;
  try {
    terminal = validateActivityProtocolComponentFrame(
      value,
      'execution-ledger run output terminal',
    );
  } catch {
    throw new ExecutionLedgerProjectionError(
      runId,
      'terminal evidence is unavailable or invalid',
    );
  }
  if (
    !TERMINAL_TYPES.has(terminal.type) ||
    !hasSameCanonicalJson(createTerminalSummary(terminal), summary)
  ) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'terminal evidence does not match its retained summary',
    );
  }
  return terminal.type === 'completed'
    ? { type: terminal.type, result: terminal.result }
    : { type: terminal.type, error: terminal.error };
}

/**
 * Resolve the immutable Activity Protocol evidence behind one terminal
 * invocation. Normally the terminal attempt owns the reference; an uncertain
 * attempt reconciliation retains it only in the exact terminal event.
 * @param {Record<string, any>} state - Fully verified folded run.
 * @param {Record<string, any>} invocation - Exact terminal invocation.
 * @param {ReturnType<typeof createLedgerPayloadReader>} payloadReader - Fresh immutable reader.
 * @returns {Promise<{type: string, result?: any, error?: Record<string, any>}>} - Sensitive logical terminal.
 */
async function readRunOutputActivityTerminal(state, invocation, payloadReader) {
  const summary = invocation.terminal;
  if (!summary) {
    throw new ExecutionLedgerProjectionError(
      state.run.runId,
      'terminal invocation lacks a terminal summary',
    );
  }
  const attempt = state.attempts.get(
    attemptMapKey(invocation.invocationId, summary.attemptId),
  );
  if (!attempt) {
    throw new ExecutionLedgerProjectionError(
      state.run.runId,
      'terminal invocation attempt is unavailable',
    );
  }
  let evidenceRef = attempt.evidenceRef;
  if (!evidenceRef) {
    const matches = state.events.filter(
      (/** @type {Record<string, any>} */ event) => {
        if (
          event.type !== 'uncertain-attempt-reconciled' &&
          event.type !== 'workflow-activity-uncertainty-reconciled'
        ) {
          return false;
        }
        const reconciliation = event.payload?.reconciliation;
        return (
          reconciliation?.invocationId === invocation.invocationId &&
          reconciliation?.attemptId === summary.attemptId &&
          hasSameCanonicalJson(reconciliation.terminal, summary)
        );
      },
    );
    if (matches.length !== 1) {
      throw new ExecutionLedgerProjectionError(
        state.run.runId,
        'terminal reconciliation evidence is unavailable',
      );
    }
    evidenceRef = matches[0].payload.reconciliation.evidenceRef;
  }
  const evidence = await payloadReader.readEvidence(evidenceRef);
  return projectRunOutputActivityTerminal(
    evidence.terminal,
    summary,
    state.run.runId,
  );
}

/**
 * Resolve one effect-successor aggregate directly from the exact verified
 * destination outcome. Reconciled NOT_APPLIED is a framework failure without
 * an application result, so it receives one fixed structured error.
 * @param {Record<string, any>} state - Fully verified folded run.
 * @param {ReturnType<typeof createLedgerPayloadReader>} payloadReader - Fresh immutable reader.
 * @returns {Promise<{type: string, result?: any, error?: Record<string, any>}>} - Sensitive logical terminal.
 */
async function readRunOutputEffectTerminal(state, payloadReader) {
  const effects = [...state.effects.values()];
  if (effects.length !== 1) {
    throw new ExecutionLedgerProjectionError(
      state.run.runId,
      'effect-successor terminal does not retain one exact effect',
    );
  }
  const [effect] = effects;
  if (
    [EffectStatus.COMPLETED, EffectStatus.FAILED].includes(effect.status) &&
    effect.outcomeRef
  ) {
    const outcome = await payloadReader.readManagedEffectOutcome(
      effect.outcomeRef,
    );
    if (
      (state.run.status === RunStatus.COMPLETED &&
        (effect.status !== EffectStatus.COMPLETED || outcome.ok !== true)) ||
      (state.run.status === RunStatus.FAILED &&
        (effect.status !== EffectStatus.FAILED || outcome.ok !== false))
    ) {
      throw new ExecutionLedgerProjectionError(
        state.run.runId,
        'effect-successor outcome does not match aggregate status',
      );
    }
    return outcome.ok
      ? { type: 'completed', result: outcome.result }
      : { type: 'failed', error: outcome.error };
  }
  if (
    state.run.status === RunStatus.FAILED &&
    effect.status === EffectStatus.NOT_APPLIED &&
    !effect.outcomeRef
  ) {
    return {
      type: 'failed',
      error: EFFECT_NOT_APPLIED_RUN_OUTPUT_ERROR,
    };
  }
  throw new ExecutionLedgerProjectionError(
    state.run.runId,
    'effect-successor terminal outcome is unavailable',
  );
}

/**
 * Resolve one terminal aggregate without exposing evidence references or
 * internal reconciliation state.
 * @param {Record<string, any>} state - Fully verified folded run.
 * @param {Array<{binding: Record<string, any>, payload: Record<string, any>}>} outputs - Verified workflow output prefix.
 * @param {ReturnType<typeof createLedgerPayloadReader>} payloadReader - Fresh immutable reader.
 * @returns {Promise<{type: string, result?: any, error?: Record<string, any>} | null>} - Nullable aggregate terminal.
 */
async function readVerifiedRunOutputTerminal(state, outputs, payloadReader) {
  if (!TERMINAL_RUN_STATUSES.has(state.run.status)) return null;
  if (state.run.status === RunStatus.CANCELLED) {
    if (!state.run.cancellationRequest?.reason) {
      throw new ExecutionLedgerProjectionError(
        state.run.runId,
        'cancelled run lacks its structured cancellation reason',
      );
    }
    return {
      type: 'cancelled',
      error: state.run.cancellationRequest.reason,
    };
  }
  if (state.run.trigger.kind === 'workflow') {
    if (state.run.status === RunStatus.COMPLETED) {
      const finalOutput = outputs.at(-1);
      if (!finalOutput) {
        throw new ExecutionLedgerProjectionError(
          state.run.runId,
          'completed workflow lacks its final output',
        );
      }
      return { type: 'completed', result: finalOutput.payload.value };
    }
    const cursor = state.workflowCursor;
    const successorError = WORKFLOW_SUCCESSOR_ERRORS.get(cursor?.disposition);
    if (successorError) {
      // The fold re-derived this failure from the immutable plan and values.
      // The predecessor succeeded; no successor attempt ever existed.
      const plan = await payloadReader.readWorkflowPlan(cursor.planRef);
      const successor = plan.definition.steps[cursor.stepIndex + 1];
      return {
        type: 'failed',
        error: {
          ...successorError,
          message:
            successor.kind === 'activity'
              ? 'The activity input and caller metadata exceed the workflow request byte limit.'
              : 'The next timer due time exceeds the safe integer limit.',
          details: { stepId: successor.id },
        },
      };
    }
    const invocationId = state.workflowCursor?.invocationId;
    const invocation = invocationId
      ? state.invocations.get(invocationId)
      : undefined;
    if (
      !invocation ||
      invocation.status !== InvocationStatus.FAILED ||
      !invocation.terminal
    ) {
      throw new ExecutionLedgerProjectionError(
        state.run.runId,
        'failed workflow terminal invocation is unavailable',
      );
    }
    return await readRunOutputActivityTerminal(
      state,
      invocation,
      payloadReader,
    );
  }
  if (state.run.trigger.kind === 'effect-successor') {
    return await readRunOutputEffectTerminal(state, payloadReader);
  }
  const invocations = [...state.invocations.values()];
  if (invocations.length !== 1) {
    throw new ExecutionLedgerProjectionError(
      state.run.runId,
      'manual run does not retain one exact invocation',
    );
  }
  const [invocation] = invocations;
  const expectedStatus =
    state.run.status === RunStatus.COMPLETED
      ? InvocationStatus.COMPLETED
      : InvocationStatus.FAILED;
  if (invocation.status !== expectedStatus || !invocation.terminal) {
    throw new ExecutionLedgerProjectionError(
      state.run.runId,
      'manual terminal invocation does not match aggregate status',
    );
  }
  return await readRunOutputActivityTerminal(state, invocation, payloadReader);
}

/**
 * @param {Record<string, any>} state - Verified folded state.
 * @param {Record<string, any> | undefined} attempt - Current affected attempt.
 * @param {Record<string, any>} receipt - Transition receipt.
 * @param {boolean} applied - Whether this call appended the transition.
 * @param {Record<string, any> | undefined} effect - Current affected effect.
 * @param {Record<string, any>[] | undefined} effects - Current compound affected effects.
 * @returns {{applied: boolean, receipt: Record<string, any>, run: Record<string, any>, invocation: Record<string, any>, coordinatorAuthority?: import('./coordinator-authority.js').CoordinatorAuthorityToken, workflowCursor?: Record<string, any>, nextInvocation?: Record<string, any>, nextTimer?: Record<string, any>, nextSignalWait?: Record<string, any>, timer?: Record<string, any>, signalWait?: Record<string, any>, signalDelivery?: Record<string, any>, outputRef?: Record<string, any>, attempt?: Record<string, any>, effect?: Record<string, any>, effects?: Record<string, any>[]}} - Public transition view. Wait-only workflow transitions omit invocation at runtime.
 */
function transitionResult(
  state,
  attempt,
  receipt,
  applied,
  effect = undefined,
  effects = undefined,
) {
  const isWorkflowReceipt = receipt.type.startsWith('workflow-');
  const invocation =
    (typeof receipt.invocation_id === 'string'
      ? state.invocations.get(receipt.invocation_id)
      : state.workflowCursor?.invocationId
        ? state.invocations.get(state.workflowCursor.invocationId)
        : state.invocations.size === 1
          ? [...state.invocations.values()][0]
          : undefined) || undefined;
  if (!invocation && state.run.trigger?.kind !== 'workflow') {
    throw new ExecutionLedgerProjectionError(
      state.run.runId,
      'transition result invocation is unavailable',
    );
  }
  /** @type {Record<string, any>} */
  const result = {
    applied,
    receipt: cloneJsonObject(receipt, 'transition receipt'),
    run: cloneJsonObject(state.run, 'run result'),
    ...(invocation
      ? { invocation: cloneJsonObject(invocation, 'invocation result') }
      : {}),
  };
  if (receipt.type === 'manual-run-created') {
    const event = state.events[receipt.sequence - 1];
    if (!event || event.event_id !== receipt.event_id) {
      throw new ExecutionLedgerProjectionError(
        state.run.runId,
        'manual admission result event is unavailable',
      );
    }
    const authority = eventSnapshots(
      event,
      state.run.runId,
    ).coordinatorAuthority;
    if (authority) {
      result.coordinatorAuthority = cloneJsonObject(
        authority,
        'manual admission coordinator authority result',
      );
    }
  }
  if (receipt.type === 'workflow-signal-rejected') {
    const event = state.events[receipt.sequence - 1];
    if (!event || event.event_id !== receipt.event_id) {
      throw new ExecutionLedgerProjectionError(
        state.run.runId,
        'rejected workflow signal result event is unavailable',
      );
    }
    const snapshots = event
      ? eventSnapshots(event, state.run.runId)
      : undefined;
    const eventCursor = workflowCursorAtOrBeforeSequence(
      state,
      receipt.sequence - 1,
    );
    if (!snapshots?.signalDelivery || !eventCursor) {
      throw new ExecutionLedgerProjectionError(
        state.run.runId,
        'rejected workflow signal result is unavailable',
      );
    }
    result.run = cloneJsonObject(snapshots.run, 'workflow run result');
    delete result.invocation;
    result.workflowCursor = cloneJsonObject(
      eventCursor,
      'workflow cursor result',
    );
    result.signalDelivery = cloneJsonObject(
      snapshots.signalDelivery,
      'workflow signal delivery result',
    );
  }
  if (
    receipt.type.startsWith('workflow-activity-') ||
    receipt.type === 'workflow-cancellation-requested' ||
    receipt.type === 'workflow-timer-fired' ||
    receipt.type === 'workflow-signal-accepted'
  ) {
    const event = state.events[receipt.sequence - 1];
    if (!event || event.event_id !== receipt.event_id) {
      throw new ExecutionLedgerProjectionError(
        state.run.runId,
        'workflow transition result event is unavailable',
      );
    }
    const snapshots = eventSnapshots(event, state.run.runId);
    if (
      !snapshots.workflowCursor ||
      (receipt.type.startsWith('workflow-activity-') && !snapshots.invocation)
    ) {
      throw new ExecutionLedgerProjectionError(
        state.run.runId,
        'workflow transition result snapshots are unavailable',
      );
    }
    result.workflowCursor = cloneJsonObject(
      snapshots.workflowCursor,
      'workflow cursor result',
    );
    result.run = cloneJsonObject(snapshots.run, 'workflow run result');
    if (snapshots.invocation) {
      result.invocation = cloneJsonObject(
        snapshots.invocation,
        'workflow invocation result',
      );
    } else {
      delete result.invocation;
    }
    if (snapshots.nextInvocation) {
      result.nextInvocation = cloneJsonObject(
        snapshots.nextInvocation,
        'workflow successor invocation result',
      );
    }
    if (snapshots.timer) {
      result.timer = cloneJsonObject(snapshots.timer, 'workflow timer result');
    }
    if (snapshots.nextTimer) {
      result.nextTimer = cloneJsonObject(
        snapshots.nextTimer,
        'workflow successor timer result',
      );
    }
    if (snapshots.signalWait) {
      result.signalWait = cloneJsonObject(
        snapshots.signalWait,
        'workflow signal-wait result',
      );
    }
    if (snapshots.nextSignalWait) {
      result.nextSignalWait = cloneJsonObject(
        snapshots.nextSignalWait,
        'workflow successor signal-wait result',
      );
    }
    if (snapshots.signalDelivery) {
      result.signalDelivery = cloneJsonObject(
        snapshots.signalDelivery,
        'workflow signal delivery result',
      );
    }
    if (snapshots.attempt) {
      result.attempt = cloneJsonObject(
        snapshots.attempt,
        'workflow attempt result',
      );
    } else if (receipt.type === 'workflow-activity-uncertainty-reconciled') {
      const reconciliation = snapshots.reconciliation;
      const uncertaintyEvent = reconciliation
        ? state.events[reconciliation.uncertaintySequence - 1]
        : undefined;
      const uncertaintySnapshots = uncertaintyEvent
        ? eventSnapshots(uncertaintyEvent, state.run.runId)
        : undefined;
      const historicalAttempt = uncertaintySnapshots?.attempt;
      if (
        !reconciliation ||
        !uncertaintyEvent ||
        uncertaintyEvent.type !== 'workflow-activity-became-uncertain' ||
        uncertaintyEvent.event_id !== reconciliation.uncertaintyEventId ||
        !historicalAttempt ||
        historicalAttempt.invocationId !== receipt.invocation_id ||
        historicalAttempt.attemptId !== receipt.attempt_id
      ) {
        throw new ExecutionLedgerProjectionError(
          state.run.runId,
          'workflow reconciliation result attempt is unavailable',
        );
      }
      result.attempt = cloneJsonObject(
        historicalAttempt,
        'workflow reconciliation attempt result',
      );
    } else if (
      receipt.type.startsWith('workflow-activity-') ||
      (receipt.type === 'workflow-cancellation-requested' &&
        typeof receipt.attempt_id === 'string')
    ) {
      throw new ExecutionLedgerProjectionError(
        state.run.runId,
        'workflow transition result attempt is unavailable',
      );
    }
    const completedDecision =
      receipt.type === 'workflow-activity-succeeded' ||
      (receipt.type === 'workflow-activity-uncertainty-reconciled' &&
        snapshots.reconciliation?.terminal.type === 'completed');
    if (completedDecision) {
      const priorCursor = workflowCursorAtOrBeforeSequence(
        state,
        receipt.sequence - 1,
      );
      const output = priorCursor
        ? snapshots.workflowCursor.outputs[priorCursor.stepIndex]
        : undefined;
      if (output) {
        result.outputRef = cloneJsonObject(
          output.outputRef,
          'workflow output reference result',
        );
      } else if (
        snapshots.workflowCursor.disposition !==
        WorkflowCursorDisposition.CANCELLED
      ) {
        throw new ExecutionLedgerProjectionError(
          state.run.runId,
          'workflow success result output is unavailable',
        );
      }
    }
    const waitOutputRef =
      snapshots.timer?.outputRef || snapshots.signalWait?.payloadRef;
    if (waitOutputRef) {
      result.outputRef = cloneJsonObject(
        waitOutputRef,
        'workflow wait output reference result',
      );
    }
  }
  if (!isWorkflowReceipt && attempt) {
    result.attempt = cloneJsonObject(attempt, 'attempt result');
  }
  if (effect) result.effect = cloneJsonObject(effect, 'effect result');
  if (effects) {
    result.effects = effects.map((item) =>
      cloneJsonObject(item, 'compound effect result'),
    );
  }
  return /** @type {any} */ (result);
}

/**
 * @param {Record<string, any>} state - Verified folded ledger state.
 * @param {Record<string, any>} invocation - Current invocation projection.
 * @param {Record<string, any> | undefined} attempt - Current generation attempt.
 * @param {'terminal-authoritative'|'outcome-uncertain'} outcome - Explicit no-mutation result.
 * @returns {{applied: false, outcome: 'terminal-authoritative'|'outcome-uncertain', run: Record<string, any>, invocation: Record<string, any>, attempt?: Record<string, any>}} - Current no-mutation state.
 */
function cancellationNoMutationResult(state, invocation, attempt, outcome) {
  const result = {
    applied: /** @type {const} */ (false),
    outcome,
    run: cloneJsonObject(state.run, 'run result'),
    invocation: cloneJsonObject(invocation, 'invocation result'),
  };
  if (attempt) {
    /** @type {Record<string, any>} */ (result).attempt = cloneJsonObject(
      attempt,
      'attempt result',
    );
  }
  return result;
}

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
 * Attach the exact host start frame to a successfully persisted STARTED
 * transition. This deliberately happens only after the durable transition is
 * readable again, so callers cannot accidentally dispatch an attempt from a
 * merely claimed projection.
 * @param {{applied: boolean, receipt: Record<string, any>, run: Record<string, any>, invocation: Record<string, any>, attempt?: Record<string, any>}} result - Persisted transition result.
 * @param {string} runId - Durable run identity for diagnostics.
 * @param {{readBytes: (reference: unknown) => Promise<unknown>}} payloadStore - Immutable payload store.
 * @returns {Promise<{applied: boolean, dispatchAuthorized: boolean, receipt: Record<string, any>, run: Record<string, any>, invocation: Record<string, any>, attempt: Record<string, any>, startFrame: Readonly<Record<string, any>>}>} - Started transition result.
 */
async function startedTransitionResult(result, runId, payloadStore) {
  if (!result.attempt) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'started transition has no attempt',
    );
  }
  return {
    ...result,
    attempt: result.attempt,
    // A receipt replay proves only that a start was durably observed, not
    // whether another process already dispatched it. Never authorize a second
    // physical delivery from that ambiguous response. The post-write read can
    // also observe a newer recovery or terminal transition, so an accepted
    // write alone is not enough: dispatch remains authorized only while this
    // exact attempt is still the live STARTED attempt.
    dispatchAuthorized:
      result.applied &&
      result.run.status === RunStatus.RUNNING &&
      result.invocation.status === InvocationStatus.RUNNING &&
      result.attempt.status === AttemptStatus.STARTED,
    startFrame: await createLedgerAttemptStart(
      result.run,
      result.invocation,
      result.attempt,
      createLedgerPayloadReader(payloadStore, runId),
    ),
  };
}

/**
 * @param {Record<string, any>} options - Candidate transition options.
 * @param {string[]} allowed - Supported keys.
 * @param {string} label - Human-readable boundary label.
 * @param {() => number} now - Clock used when the caller omits observedAt.
 * @returns {{runId: string, transitionId: string, expectedVersion: number, actor: {kind: string, id: string}, observedAt: number, coordinatorEpoch: number}} - Common transition fields.
 */
function normalizeTransitionOptions(options, allowed, label, now) {
  const value = cloneBoundedJsonObject(
    options,
    EXECUTION_LEDGER_MAX_REFERENCED_PAYLOAD_BYTES,
    label,
  );
  assertSupportedKeys(value, allowed, label);
  return {
    runId: assertOpaqueId(value.runId, `${label}.runId`),
    transitionId: assertOpaqueId(value.transitionId, `${label}.transitionId`),
    expectedVersion: assertPositiveSafeInteger(
      value.expectedVersion,
      `${label}.expectedVersion`,
    ),
    actor: normalizeActor(value.actor),
    observedAt: normalizeObservedAt(
      Object.prototype.hasOwnProperty.call(value, 'observedAt')
        ? value.observedAt
        : now(),
      `${label}.observedAt`,
    ),
    coordinatorEpoch: assertNonnegativeSafeInteger(
      Object.prototype.hasOwnProperty.call(value, 'coordinatorEpoch')
        ? value.coordinatorEpoch
        : 0,
      `${label}.coordinatorEpoch`,
    ),
  };
}

/**
 * @param {DBClient} db - Backing database client.
 * @param {string} tableName - Ledger table name.
 * @param {string} runId - Run identity.
 * @param {string} transitionId - Transition identity.
 * @returns {Promise<Record<string, any> | null>} - Existing immutable receipt.
 */
async function getTransitionReceipt(db, tableName, runId, transitionId) {
  const sortKey = getTransitionSortKey(transitionId);
  const record = await db.get({
    tableName,
    keyName: KEY_NAME,
    keyValue: runId,
    sortKeyName: SORT_KEY_NAME,
    sortKeyValue: sortKey,
    consistentRead: true,
  });
  if (!record) return null;
  const receipt = normalizeTransitionReceipt(
    /** @type {Record<string, any>} */ (record),
    runId,
  );
  if (
    receipt.transition_id !== transitionId ||
    receipt[SORT_KEY_NAME] !== sortKey
  ) {
    throw new ExecutionLedgerProjectionError(runId, 'transition receipt shape');
  }
  return receipt;
}

/**
 * @param {Record<string, any>} record - Existing projection record.
 * @param {import('../storage/base.js').KeyCondition[]} extraConditions - Additional preconditions.
 * @returns {import('../storage/base.js').KeyCondition[]} - Full replacement conditions.
 */
function replacementConditions(record, extraConditions = []) {
  return [
    eq('version', record.version),
    eq('status', record.status),
    eq('revision_id', record.revision_id),
    ...extraConditions,
  ];
}

/**
 * @param {Record<string, any>} record - Existing workflow cursor projection.
 * @returns {import('../storage/base.js').KeyCondition[]} - Cursor stale-write fence.
 */
function workflowCursorReplacementConditions(record) {
  return [
    eq('record_type', record.record_type),
    eq('schema_version', record.schema_version),
    eq('disposition', record.disposition),
    eq('version', record.version),
    eq('sequence', record.sequence),
    eq('revision_id', record.revision_id),
  ];
}

/**
 * @param {Record<string, any>} record - Existing typed run-directory row.
 * @returns {import('../storage/base.js').KeyCondition[]} - Full stale-write fence.
 */
function runDirectoryReplacementConditions(record) {
  return [
    eq('record_type', record.record_type),
    eq('schema_version', record.schema_version),
    eq('service_id', record.service_id),
    eq('app_id', record.app_id),
    eq('ledger_run_id', record.ledger_run_id),
    eq('revision_id', record.revision_id),
    eq('run_kind', record.run_kind),
    eq('status', record.status),
    eq('version', record.version),
    eq('sequence', record.sequence),
    eq('created_at', record.created_at),
    eq('updated_at', record.updated_at),
  ];
}

export {
  WorkflowTimerStatus,
  WorkflowSignalWaitStatus,
  WorkflowSignalDeliveryStatus,
  projectWorkflowActivityUncertainty,
  normalizeWorkflowRetirement,
};

/**
 * Create a provider-neutral append-only execution ledger over one transactional
 * DB table. It intentionally does not provide leases or a general workflow
 * interpreter; it atomically advances a finite activity/timer/signal plan.
 * @param {{db: DBClient, tableName: string, payloadStore: {putJson: (input: {value: unknown, payloadSchema: string}) => Promise<unknown>, readBytes: (reference: unknown) => Promise<unknown>}, coordinatorAuthority?: import('./coordinator-authority.js').CoordinatorAuthorityToken | import('./coordinator-authority.js').CoordinatorAuthoritySnapshot, transactionFences?: import('../storage/base.js').TransactionConditionCheck[], effectEvidenceVerifiers?: {kind: string, version: number, verify: (input: Record<string, any>) => boolean}[], now?: () => number}} options - Store dependencies.
 * @returns {ExecutionLedgerStore} - Durable ledger API.
 */
export function createExecutionLedger({
  db,
  tableName,
  payloadStore,
  coordinatorAuthority,
  transactionFences,
  effectEvidenceVerifiers,
  now = () => Date.now(),
}) {
  if (!db || typeof db.transactionWrite !== 'function') {
    throw new TypeError(
      'createExecutionLedger requires a transactional DB client (transactionWrite).',
    );
  }
  if (typeof tableName !== 'string' || !tableName.trim()) {
    throw new TypeError('createExecutionLedger requires a tableName.');
  }
  if (
    !payloadStore ||
    typeof payloadStore.putJson !== 'function' ||
    typeof payloadStore.readBytes !== 'function'
  ) {
    throw new TypeError(
      'createExecutionLedger requires an immutable payloadStore with putJson and readBytes.',
    );
  }
  if (typeof now !== 'function') {
    throw new TypeError('createExecutionLedger now must be a function.');
  }
  const resolvedTableName = tableName.trim();
  const resolvedCoordinatorAuthority =
    coordinatorAuthority === undefined
      ? undefined
      : assertCoordinatorAuthorityToken(
          coordinatorAuthority,
          'createExecutionLedger.coordinatorAuthority',
        );
  // A dispatch-scoped view may only add conditions, never replace the
  // coordinator or attempt comparisons. Keep recovery on the original view.
  if (transactionFences !== undefined) {
    if (!resolvedCoordinatorAuthority) {
      throw new TypeError('Additional ledger fences require bound authority.');
    }
    if (!Array.isArray(transactionFences)) {
      throw new TypeError(
        'createExecutionLedger transactionFences must be an array when provided.',
      );
    }
  }
  const additionalFences =
    /** @type {import('../storage/base.js').TransactionConditionCheck[]} */ (
      deepFreezeJson(
        (transactionFences ?? []).map((fence, index) =>
          cloneBoundedJsonObject(
            fence,
            EXECUTION_LEDGER_MAX_INLINE_PAYLOAD_BYTES,
            `createExecutionLedger.transactionFences[${index}]`,
          ),
        ),
      )
    );
  if (additionalFences.length > 0 && resolvedCoordinatorAuthority) {
    validateTransactionWrite({
      tableName: resolvedTableName,
      conditionChecks: [
        ...additionalFences,
        createCoordinatorAuthorityFence(resolvedCoordinatorAuthority),
      ],
    });
  }
  const coordinatorAdmissionBarrier = createCoordinatorQuiescenceBarrier({
    db,
    tableName: resolvedTableName,
  });
  const scheduleAdmissionContext = Object.freeze({
    db,
    tableName: resolvedTableName,
    ...(resolvedCoordinatorAuthority === undefined
      ? {}
      : { coordinatorAuthority: resolvedCoordinatorAuthority }),
  });
  const effectVerifierRegistry = normalizeEffectEvidenceVerifiers(
    effectEvidenceVerifiers,
  );
  // A derived view must use the same verified registrations even if the
  // caller subsequently edits its original array or registration objects.
  const boundVerifiers = Array.from(
    effectVerifierRegistry.values(),
    ({ descriptor, verify }) => ({ ...descriptor, verify }),
  );

  const {
    readSuccessorIdentityRecord,
    readSignalDeliveryIdentityRecord,
    hasRunProjectionAppScope,
    readVerifiedRun,
  } = bindHistory({
    db,
    resolvedTableName,
    payloadStore,
    effectVerifierRegistry,
  });

  /**
   * Execute one coordinator-authoritative transaction. The stable active
   * authority tuple is condition-checked in the same table transaction as the
   * ledger mutation, so a takeover that advances the epoch fences a delayed
   * writer.
   * Attempt `coordinatorEpoch` remains a separate assignment coordinate: a
   * successor may need to close an older attempt while holding newer current
   * authority.
   * @param {import('../storage/base.js').TransactionWriteParams} params - Ledger transaction.
   * @param {string} appId - Application scope mutated by the transaction.
   * @returns {Promise<void>} - Resolves only after the guarded transaction commits.
   */
  async function transactionWrite(params, appId) {
    const conditionChecks = [
      ...(params.conditionChecks || []),
      ...additionalFences,
    ];
    if (resolvedCoordinatorAuthority) {
      if (resolvedCoordinatorAuthority.appId !== appId) {
        throw new TypeError(
          'Execution ledger coordinator authority must bind the mutated appId.',
        );
      }
      conditionChecks.push(
        createCoordinatorAuthorityFence(resolvedCoordinatorAuthority),
      );
    }
    await db.transactionWrite({
      ...params,
      ...(conditionChecks.length === 0 ? {} : { conditionChecks }),
    });
  }

  /**
   * Reclassify a failed guarded transaction only when takeover actually made
   * this ledger's token stale. Callers first preserve any exact immutable
   * receipt replay; this strong read is for a transaction that made no known
   * commit.
   * @returns {Promise<void>} - Resolves when the stable authority remains current.
   */
  async function assertCurrentCoordinatorAuthority() {
    if (!resolvedCoordinatorAuthority) return;
    await assertCoordinatorAuthorityCurrent({
      db,
      tableName: resolvedTableName,
      authority: resolvedCoordinatorAuthority,
    });
  }

  /**
   * Capture the exact retained coordinator-admission generation for one fresh
   * mutation. Missing barrier state is the compatibility OPEN generation, so
   * bound and unbound current writers both lose atomically to a first close.
   * @param {string} appId - Application scope being admitted.
   * @param {string} revisionId - Exact revision requesting fresh work.
   * @returns {Promise<import('../storage/base.js').TransactionConditionCheck>} - Exact OPEN/absent fence.
   */
  async function prepareCoordinatorAdmissionFence(appId, revisionId) {
    try {
      const admission = await coordinatorAdmissionBarrier.prepareFreshAdmission(
        { appId },
      );
      assertLocalAdmissionRevision(admission.barrier, revisionId);
      return admission.conditionCheck;
    } catch (error) {
      if (
        resolvedCoordinatorAuthority &&
        error instanceof CoordinatorQuiescenceBarrierClosedError
      ) {
        await assertCurrentCoordinatorAuthority();
      }
      throw error;
    }
  }

  /**
   * New physical assignments must be stamped by the authority that issues
   * them. Recovery and settlement deliberately do not use this assertion:
   * their attempt coordinates may belong to a predecessor epoch.
   * @param {number} coordinatorEpoch - Proposed assignment epoch.
   * @param {string} operation - Assignment operation.
   * @returns {void} - Returns when the assignment epoch is current.
   */
  function assertCurrentAssignmentEpoch(coordinatorEpoch, operation) {
    if (
      resolvedCoordinatorAuthority &&
      coordinatorEpoch !== resolvedCoordinatorAuthority.epoch
    ) {
      throw new TypeError(
        `${operation}.coordinatorEpoch must match the current coordinator authority epoch.`,
      );
    }
  }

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
        db,
        resolvedTableName,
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
   * Keep the established single-activity transitions fail-closed. Workflow and
   * successor runs have cursor-aware finite state machines; permitting an old
   * generic entry point would advance or terminalize them without consuming
   * their durable orchestration position.
   * @param {Record<string, any>} state - Fresh verified durable state.
   * @param {string} operation - Calling mutation name for diagnostics.
   * @returns {void}
   */
  function assertManualLifecycleRun(state, operation) {
    if (state.run.trigger?.kind !== 'manual') {
      throw new ExecutionLedgerConflictError(
        state.run.runId,
        `${operation} is authorized only for a manual activity run`,
      );
    }
  }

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
   * Resolve the only invocation a framework-owned successor may contain.
   * @param {Record<string, any>} state - Fresh verified durable state.
   * @returns {{authorization: Record<string, any>, invocation: Record<string, any>}} - Exact target authority and invocation.
   */
  function getManagedEffectSuccessorInvocation(state) {
    if (state.run.trigger?.kind !== 'effect-successor') {
      throw new ExecutionLedgerConflictError(
        state.run.runId,
        'run is not a managed-effect successor',
      );
    }
    const authorization = normalizeManagedEffectSuccessorAuthorization(
      state.run.trigger,
    );
    const invocation = state.invocations.get(authorization.target.invocationId);
    if (
      !invocation ||
      invocation.activityId !== MANAGED_EFFECT_SUCCESSOR_ACTIVITY_ID ||
      invocation.runId !== authorization.target.runId
    ) {
      throw new ExecutionLedgerProjectionError(
        state.run.runId,
        'managed-effect successor target invocation is unavailable',
      );
    }
    return { authorization, invocation };
  }

  /**
   * @param {Record<string, any>} state - Existing verified state.
   * @param {Record<string, any> | null} receipt - Existing receipt, if any.
   * @param {string} requestDigest - Expected semantic request digest.
   * @returns {Record<string, any> | null} - Matching receipt, if any.
   */
  function assertMatchingReceipt(state, receipt, requestDigest) {
    if (!receipt) return null;
    if (receipt.request_digest !== requestDigest) {
      throw new ExecutionLedgerTransitionConflictError(
        state.run.runId,
        receipt.transition_id,
      );
    }
    return receipt;
  }

  /**
   * Locate the one physical attempt that keeps a RUNNING invocation
   * discoverable after a coordinator process dies. The ready-work projection
   * never creates authority; it names this already-folded attempt so a new
   * resident can enter the ordinary conservative recovery transition.
   * @param {Record<string, any> | null} state - Verified current fold.
   * @param {Record<string, any>} invocation - Exact invocation projection.
   * @returns {Record<string, any> | undefined} - Current recoverable attempt.
   */
  function getReadyWorkAttempt(state, invocation) {
    if (!state || invocation.status !== InvocationStatus.RUNNING) {
      return undefined;
    }
    const candidates = [...state.attempts.values()].filter(
      (candidate) =>
        candidate.invocationId === invocation.invocationId &&
        candidate.generation === invocation.generation &&
        [AttemptStatus.CLAIMED, AttemptStatus.STARTED].includes(
          candidate.status,
        ),
    );
    if (candidates.length !== 1) {
      throw new ExecutionLedgerProjectionError(
        state.run.runId,
        'running invocation lacks one ready-work attempt',
      );
    }
    return candidates[0];
  }

  /**
   * Derive the locator row implied by one authoritative lifecycle snapshot.
   * Manual work has no cursor coordinates; workflow activity work is bound to
   * the exact persisted continuation that selected its logical request.
   * @param {Record<string, any>} run - Run snapshot.
   * @param {Record<string, any>} invocation - Current invocation snapshot.
   * @param {Record<string, any> | undefined} attempt - Current physical attempt.
   * @param {Record<string, any> | undefined} workflowCursor - Current workflow cursor.
   * @returns {Record<string, any> | undefined} - Canonical storage row.
   */
  function createLifecycleReadyWorkRecord(
    run,
    invocation,
    attempt,
    workflowCursor = undefined,
  ) {
    if (
      !['manual', 'workflow'].includes(run.trigger?.kind) ||
      run.status !== RunStatus.RUNNING
    ) {
      return undefined;
    }
    if (
      invocation.runId !== run.runId ||
      invocation.appId !== run.appId ||
      invocation.revisionId !== run.revisionId
    ) {
      throw new ExecutionLedgerProjectionError(
        run.runId,
        'ready-work invocation scope mismatch',
      );
    }
    const isWorkflow = run.trigger.kind === 'workflow';
    const expectedWorkflowDisposition =
      invocation.status === InvocationStatus.RUNNABLE
        ? WorkflowCursorDisposition.ACTIVITY_RUNNABLE
        : invocation.status === InvocationStatus.RUNNING
          ? WorkflowCursorDisposition.ACTIVITY_RUNNING
          : undefined;
    if (
      isWorkflow
        ? !workflowCursor ||
          workflowCursor.runId !== run.runId ||
          workflowCursor.appId !== run.appId ||
          workflowCursor.revisionId !== run.revisionId ||
          workflowCursor.workflowId !== run.trigger.workflowId ||
          workflowCursor.planId !== run.trigger.planId ||
          workflowCursor.invocationId !== invocation.invocationId ||
          !expectedWorkflowDisposition ||
          workflowCursor.disposition !== expectedWorkflowDisposition ||
          !invocation.workflow ||
          !hasSameCanonicalJson(invocation.workflow, {
            workflowId: workflowCursor.workflowId,
            planId: workflowCursor.planId,
            continuationId: workflowCursor.continuationId,
            stepId: workflowCursor.stepId,
            stepIndex: workflowCursor.stepIndex,
          })
        : workflowCursor || invocation.workflow
    ) {
      throw new ExecutionLedgerProjectionError(
        run.runId,
        'ready-work workflow cursor mismatch',
      );
    }
    const common = {
      appId: run.appId,
      revisionId: run.revisionId,
      runId: run.runId,
      runVersion: run.version,
      lastSequence: run.lastSequence,
    };
    if (invocation.status === InvocationStatus.RUNNABLE) {
      return createExecutionLedgerReadyWorkRecord({
        ...common,
        kind: ExecutionLedgerReadyWorkKind.ACTIVITY,
        availableAt: invocation.updatedAt,
        invocationId: invocation.invocationId,
        generation: invocation.generation,
        ...(workflowCursor
          ? {
              cursorVersion: workflowCursor.version,
              continuationId: workflowCursor.continuationId,
              stepId: workflowCursor.stepId,
              stepIndex: workflowCursor.stepIndex,
            }
          : {}),
      });
    }
    if (invocation.status !== InvocationStatus.RUNNING) return undefined;
    if (
      !attempt ||
      attempt.invocationId !== invocation.invocationId ||
      attempt.generation !== invocation.generation ||
      ![AttemptStatus.CLAIMED, AttemptStatus.STARTED].includes(attempt.status)
    ) {
      throw new ExecutionLedgerProjectionError(
        run.runId,
        'ready-work recovery attempt mismatch',
      );
    }
    return createExecutionLedgerReadyWorkRecord({
      ...common,
      kind: ExecutionLedgerReadyWorkKind.RECOVERY,
      availableAt: attempt.updatedAt,
      invocationId: invocation.invocationId,
      attemptId: attempt.attemptId,
      generation: attempt.generation,
      ...(workflowCursor
        ? {
            cursorVersion: workflowCursor.version,
            continuationId: workflowCursor.continuationId,
            stepId: workflowCursor.stepId,
            stepIndex: workflowCursor.stepIndex,
          }
        : {}),
    });
  }

  /**
   * Derive the current workflow locator from the cursor's strict activation
   * union. Signal waits and terminal cursors deliberately have no row.
   * @param {Record<string, any>} run - Workflow run projection.
   * @param {Record<string, any>} cursor - Current workflow cursor.
   * @param {Record<string, any> | undefined} invocation - Current activity invocation.
   * @param {Record<string, any> | undefined} attempt - Current physical attempt.
   * @param {Record<string, any> | undefined} timer - Current timer projection.
   * @returns {Record<string, any> | undefined} - Canonical ready-work row.
   */
  function createWorkflowReadyWorkRecord(
    run,
    cursor,
    invocation,
    attempt,
    timer,
  ) {
    if (Object.prototype.hasOwnProperty.call(cursor, 'invocationId')) {
      if (!invocation || invocation.invocationId !== cursor.invocationId) {
        if (run.status === RunStatus.RUNNING) {
          throw new ExecutionLedgerProjectionError(
            run.runId,
            'workflow ready activity projection is unavailable',
          );
        }
        return undefined;
      }
      return createLifecycleReadyWorkRecord(run, invocation, attempt, cursor);
    }
    if (Object.prototype.hasOwnProperty.call(cursor, 'timerId')) {
      if (
        run.status !== RunStatus.RUNNING ||
        cursor.disposition !== WorkflowCursorDisposition.TIMER_WAITING
      ) {
        return undefined;
      }
      if (
        !timer ||
        timer.timerId !== cursor.timerId ||
        timer.status !== WorkflowTimerStatus.WAITING ||
        timer.runId !== run.runId ||
        timer.appId !== run.appId ||
        timer.revisionId !== run.revisionId ||
        timer.continuationId !== cursor.continuationId ||
        timer.stepId !== cursor.stepId ||
        timer.stepIndex !== cursor.stepIndex
      ) {
        throw new ExecutionLedgerProjectionError(
          run.runId,
          'workflow ready timer projection mismatch',
        );
      }
      return createExecutionLedgerReadyWorkRecord({
        appId: run.appId,
        revisionId: run.revisionId,
        runId: run.runId,
        kind: ExecutionLedgerReadyWorkKind.TIMER,
        availableAt: timer.dueAt,
        runVersion: run.version,
        lastSequence: run.lastSequence,
        cursorVersion: cursor.version,
        continuationId: cursor.continuationId,
        stepId: cursor.stepId,
        stepIndex: cursor.stepIndex,
        timerId: timer.timerId,
      });
    }
    if (
      run.status === RunStatus.RUNNING &&
      cursor.disposition !== WorkflowCursorDisposition.SIGNAL_WAITING
    ) {
      throw new ExecutionLedgerProjectionError(
        run.runId,
        'workflow signal activation has invalid cursor disposition',
      );
    }
    return undefined;
  }

  /**
   * Match the exact prior locator before replacing or deleting it. Conditions
   * deliberately cover both lifecycle coordinates and storage scope so a
   * forged or stale row makes the authoritative transition fail closed.
   * @param {Record<string, any>} record - Prior canonical ready-work row.
   * @returns {import('../storage/base.js').KeyCondition[]} - Replacement conditions.
   */
  function readyWorkReplacementConditions(record) {
    return Object.entries(record)
      .filter(([property]) => ![KEY_NAME, SORT_KEY_NAME].includes(property))
      .map(([property, value]) => eq(property, value));
  }

  /**
   * Atomically append exactly one event, its receipt, the next run head, and
   * the affected projections, including the current ready-work locator. The
   * caller supplies already-folded snapshots so the event remains sufficient
   * to reconstruct every authoritative projection.
   * @param {{state: Record<string, any> | null, runId: string, transitionId: string, requestDigest: string, event: Record<string, any>, nextRun: Record<string, any>, conditionChecks?: import('../storage/base.js').TransactionConditionCheck[], scheduleMutation?: {conditionChecks: Array<import('../storage/base.js').TransactionConditionCheck>, putRequests: Array<import('../storage/base.js').TransactionPutRequest>}, nextInvocation?: Record<string, any>, nextAdditionalInvocation?: Record<string, any>, nextTimer?: Record<string, any>, currentTimer?: Record<string, any>, nextAdditionalTimer?: Record<string, any>, nextSignalWait?: Record<string, any>, currentSignalWait?: Record<string, any>, nextAdditionalSignalWait?: Record<string, any>, nextSignalDelivery?: Record<string, any>, signalDeliveryIdentityRecord?: Record<string, any>, nextWorkflowCursor?: Record<string, any>, nextAttempt?: Record<string, any>, currentAttempt?: Record<string, any>, nextEffect?: Record<string, any>, currentEffect?: Record<string, any>, effectTransitions?: Array<{currentEffect?: Record<string, any>, nextEffect: Record<string, any>}>}} input - Fully validated transition.
   * @returns {Promise<void>} - Resolves only after the durable transaction commits.
   */
  async function appendTransition(input) {
    const effectTransitions =
      input.effectTransitions ||
      (input.nextEffect
        ? [
            {
              currentEffect: input.currentEffect,
              nextEffect: input.nextEffect,
            },
          ]
        : []);
    if (
      effectTransitions.length >
        EXECUTION_LEDGER_MAX_UNRESOLVED_MANAGED_EFFECTS ||
      new Set(effectTransitions.map(({ nextEffect }) => nextEffect.effectId))
        .size !== effectTransitions.length
    ) {
      throw new TypeError(
        'execution ledger transition effects must be unique and within the managed-effect limit.',
      );
    }
    const eventRecord = input.event;
    const headRecord = createHeadRecord(
      input.runId,
      input.nextRun.version,
      input.nextRun.lastSequence,
      input.nextRun.appId,
      input.nextRun.revisionId,
    );
    const runRecord = createRunProjectionRecord(input.runId, input.nextRun);
    const directoryRecord = createRunDirectoryRecord(
      input.runId,
      input.nextRun,
    );
    const receiptRecord = createTransitionRecord(
      input.runId,
      input.transitionId,
      input.requestDigest,
      eventRecord,
    );
    const currentWorkflowCursor = input.state?.workflowCursor;
    const nextWorkflowCursor =
      input.nextWorkflowCursor || currentWorkflowCursor;
    if (
      input.nextRun.trigger?.kind === 'workflow'
        ? !nextWorkflowCursor
        : Boolean(currentWorkflowCursor || nextWorkflowCursor)
    ) {
      throw new ExecutionLedgerProjectionError(
        input.runId,
        'transition workflow cursor presence mismatch',
      );
    }
    const currentInvocation =
      input.state && input.nextInvocation
        ? input.state.invocations.get(input.nextInvocation.invocationId)
        : undefined;
    if (input.state && input.nextInvocation && !currentInvocation) {
      throw new ExecutionLedgerProjectionError(
        input.runId,
        'transition invocation missing',
      );
    }
    const nextAdditionalInvocation = input.nextAdditionalInvocation;
    if (
      nextAdditionalInvocation &&
      (!input.state ||
        nextAdditionalInvocation.invocationId ===
          input.nextInvocation?.invocationId ||
        input.state.invocations.has(nextAdditionalInvocation.invocationId))
    ) {
      throw new ExecutionLedgerProjectionError(
        input.runId,
        'additional transition invocation conflicts with retained state',
      );
    }
    const persistedInvocation = currentInvocation;
    const currentReadyWork = input.state
      ? currentWorkflowCursor
        ? createWorkflowReadyWorkRecord(
            input.state.run,
            currentWorkflowCursor,
            Object.prototype.hasOwnProperty.call(
              currentWorkflowCursor,
              'invocationId',
            )
              ? input.state.invocations.get(currentWorkflowCursor.invocationId)
              : undefined,
            Object.prototype.hasOwnProperty.call(
              currentWorkflowCursor,
              'invocationId',
            )
              ? getReadyWorkAttempt(
                  input.state,
                  input.state.invocations.get(
                    currentWorkflowCursor.invocationId,
                  ),
                )
              : undefined,
            Object.prototype.hasOwnProperty.call(
              currentWorkflowCursor,
              'timerId',
            )
              ? input.state.timers.get(currentWorkflowCursor.timerId)
              : undefined,
          )
        : persistedInvocation
          ? createLifecycleReadyWorkRecord(
              input.state.run,
              persistedInvocation,
              getReadyWorkAttempt(input.state, persistedInvocation),
            )
          : undefined
      : undefined;
    const nextReadyInvocation =
      nextWorkflowCursor &&
      Object.prototype.hasOwnProperty.call(nextWorkflowCursor, 'invocationId')
        ? [nextAdditionalInvocation, input.nextInvocation]
            .filter((candidate) => candidate !== undefined)
            .find(
              (candidate) =>
                candidate.invocationId === nextWorkflowCursor.invocationId,
            ) || input.state?.invocations.get(nextWorkflowCursor.invocationId)
        : nextAdditionalInvocation || input.nextInvocation;
    const nextReadyAttempt =
      nextReadyInvocation?.status === InvocationStatus.RUNNING
        ? input.nextInvocation &&
          nextReadyInvocation.invocationId === input.nextInvocation.invocationId
          ? input.nextAttempt ||
            (input.state && persistedInvocation
              ? getReadyWorkAttempt(input.state, persistedInvocation)
              : undefined)
          : input.state
            ? getReadyWorkAttempt(input.state, nextReadyInvocation)
            : undefined
        : undefined;
    const nextReadyTimer =
      nextWorkflowCursor &&
      Object.prototype.hasOwnProperty.call(nextWorkflowCursor, 'timerId')
        ? [input.nextAdditionalTimer, input.nextTimer]
            .filter((candidate) => candidate !== undefined)
            .find(
              (candidate) => candidate.timerId === nextWorkflowCursor.timerId,
            ) || input.state?.timers.get(nextWorkflowCursor.timerId)
        : undefined;
    const nextReadyWork = nextWorkflowCursor
      ? createWorkflowReadyWorkRecord(
          input.nextRun,
          nextWorkflowCursor,
          nextReadyInvocation,
          nextReadyAttempt,
          nextReadyTimer,
        )
      : nextReadyInvocation
        ? createLifecycleReadyWorkRecord(
            input.nextRun,
            nextReadyInvocation,
            nextReadyAttempt,
          )
        : undefined;

    /** @type {import('../storage/base.js').TransactionPutRequest[]} */
    const putRequests = [
      {
        keyName: KEY_NAME,
        sortKeyName: SORT_KEY_NAME,
        record: headRecord,
        conditions: input.state
          ? [
              eq('version', input.state.head.version),
              eq('sequence', input.state.head.sequence),
              eq('revision_id', input.state.head.revision_id),
            ]
          : [notExists(SORT_KEY_NAME)],
      },
      {
        keyName: KEY_NAME,
        sortKeyName: SORT_KEY_NAME,
        record: eventRecord,
        conditions: [notExists(SORT_KEY_NAME)],
      },
      {
        keyName: KEY_NAME,
        sortKeyName: SORT_KEY_NAME,
        record: receiptRecord,
        conditions: [notExists(SORT_KEY_NAME)],
      },
      {
        keyName: KEY_NAME,
        sortKeyName: SORT_KEY_NAME,
        record: runRecord,
        conditions: input.state
          ? replacementConditions(
              createRunProjectionRecord(input.runId, input.state.run),
            )
          : [notExists(SORT_KEY_NAME)],
      },
      {
        keyName: KEY_NAME,
        sortKeyName: SORT_KEY_NAME,
        record: directoryRecord,
        conditions: input.state
          ? runDirectoryReplacementConditions(
              createRunDirectoryRecord(input.runId, input.state.run),
            )
          : [notExists(SORT_KEY_NAME)],
      },
    ];
    if (input.scheduleMutation) {
      putRequests.push(...input.scheduleMutation.putRequests);
    }
    if (input.nextInvocation) {
      const invocationRecord = createInvocationProjectionRecord(
        input.runId,
        input.nextInvocation,
      );
      putRequests.push({
        keyName: KEY_NAME,
        sortKeyName: SORT_KEY_NAME,
        record: invocationRecord,
        conditions: persistedInvocation
          ? replacementConditions(
              createInvocationProjectionRecord(
                input.runId,
                persistedInvocation,
              ),
              [eq('generation', persistedInvocation.generation)],
            )
          : [notExists(SORT_KEY_NAME)],
      });
    }
    if (nextAdditionalInvocation) {
      putRequests.push({
        keyName: KEY_NAME,
        sortKeyName: SORT_KEY_NAME,
        record: createInvocationProjectionRecord(
          input.runId,
          nextAdditionalInvocation,
        ),
        conditions: [notExists(SORT_KEY_NAME)],
      });
    }
    for (const [current, next, additional] of [
      [input.currentTimer, input.nextTimer, input.nextAdditionalTimer],
      [
        input.currentSignalWait,
        input.nextSignalWait,
        input.nextAdditionalSignalWait,
      ],
    ]) {
      if (next) {
        const isTimer = Object.prototype.hasOwnProperty.call(next, 'timerId');
        const record = isTimer
          ? createWorkflowTimerProjectionRecord(input.runId, next)
          : createWorkflowSignalWaitProjectionRecord(input.runId, next);
        const priorRecord = current
          ? isTimer
            ? createWorkflowTimerProjectionRecord(input.runId, current)
            : createWorkflowSignalWaitProjectionRecord(input.runId, current)
          : undefined;
        putRequests.push({
          keyName: KEY_NAME,
          sortKeyName: SORT_KEY_NAME,
          record,
          conditions: priorRecord
            ? replacementConditions(priorRecord)
            : [notExists(SORT_KEY_NAME)],
        });
      }
      if (additional) {
        const record = Object.prototype.hasOwnProperty.call(
          additional,
          'timerId',
        )
          ? createWorkflowTimerProjectionRecord(input.runId, additional)
          : createWorkflowSignalWaitProjectionRecord(input.runId, additional);
        putRequests.push({
          keyName: KEY_NAME,
          sortKeyName: SORT_KEY_NAME,
          record,
          conditions: [notExists(SORT_KEY_NAME)],
        });
      }
    }
    if (input.nextSignalDelivery) {
      putRequests.push({
        keyName: KEY_NAME,
        sortKeyName: SORT_KEY_NAME,
        record: createWorkflowSignalDeliveryProjectionRecord(
          input.runId,
          input.nextSignalDelivery,
        ),
        conditions: [notExists(SORT_KEY_NAME)],
      });
    }
    if (input.signalDeliveryIdentityRecord) {
      putRequests.push({
        keyName: KEY_NAME,
        sortKeyName: SORT_KEY_NAME,
        record: input.signalDeliveryIdentityRecord,
        conditions: [notExists(SORT_KEY_NAME)],
      });
    }
    if (input.nextAttempt) {
      const attemptRecord = createAttemptProjectionRecord(
        input.runId,
        input.nextAttempt,
      );
      putRequests.push({
        keyName: KEY_NAME,
        sortKeyName: SORT_KEY_NAME,
        record: attemptRecord,
        conditions: input.currentAttempt
          ? replacementConditions(
              createAttemptProjectionRecord(input.runId, input.currentAttempt),
              [eq('generation', input.currentAttempt.generation)],
            )
          : [notExists(SORT_KEY_NAME)],
      });
    }
    for (const { currentEffect, nextEffect } of effectTransitions) {
      const effectRecord = createEffectProjectionRecord(
        input.runId,
        nextEffect,
      );
      putRequests.push({
        keyName: KEY_NAME,
        sortKeyName: SORT_KEY_NAME,
        record: effectRecord,
        conditions: currentEffect
          ? replacementConditions(
              createEffectProjectionRecord(input.runId, currentEffect),
            )
          : [notExists(SORT_KEY_NAME)],
      });
    }

    /** @type {import('../storage/base.js').TransactionDeleteRequest[]} */
    const deleteRequests = [];
    if (input.nextWorkflowCursor) {
      const cursorRecord = createWorkflowCursorProjectionRecord(
        input.runId,
        input.nextWorkflowCursor,
      );
      putRequests.push({
        keyName: KEY_NAME,
        sortKeyName: SORT_KEY_NAME,
        record: cursorRecord,
        conditions: currentWorkflowCursor
          ? workflowCursorReplacementConditions(
              createWorkflowCursorProjectionRecord(
                input.runId,
                currentWorkflowCursor,
              ),
            )
          : [notExists(SORT_KEY_NAME)],
      });
    }
    if (currentReadyWork && nextReadyWork) {
      const sameReadyWorkKey =
        currentReadyWork[KEY_NAME] === nextReadyWork[KEY_NAME] &&
        currentReadyWork[SORT_KEY_NAME] === nextReadyWork[SORT_KEY_NAME];
      if (sameReadyWorkKey) {
        putRequests.push({
          keyName: KEY_NAME,
          sortKeyName: SORT_KEY_NAME,
          record: nextReadyWork,
          conditions: readyWorkReplacementConditions(currentReadyWork),
        });
      } else {
        deleteRequests.push({
          keyName: KEY_NAME,
          keyValue: currentReadyWork[KEY_NAME],
          sortKeyName: SORT_KEY_NAME,
          sortKeyValue: currentReadyWork[SORT_KEY_NAME],
          conditions: readyWorkReplacementConditions(currentReadyWork),
        });
        putRequests.push({
          keyName: KEY_NAME,
          sortKeyName: SORT_KEY_NAME,
          record: nextReadyWork,
          conditions: [notExists(SORT_KEY_NAME)],
        });
      }
    } else if (nextReadyWork) {
      putRequests.push({
        keyName: KEY_NAME,
        sortKeyName: SORT_KEY_NAME,
        record: nextReadyWork,
        conditions: [notExists(SORT_KEY_NAME)],
      });
    } else if (currentReadyWork) {
      deleteRequests.push({
        keyName: KEY_NAME,
        keyValue: currentReadyWork[KEY_NAME],
        sortKeyName: SORT_KEY_NAME,
        sortKeyValue: currentReadyWork[SORT_KEY_NAME],
        conditions: readyWorkReplacementConditions(currentReadyWork),
      });
    }

    await transactionWrite(
      {
        tableName: resolvedTableName,
        ...(input.conditionChecks?.length ||
        input.scheduleMutation?.conditionChecks.length
          ? {
              conditionChecks: [
                ...(input.conditionChecks || []),
                ...(input.scheduleMutation?.conditionChecks || []),
              ],
            }
          : {}),
        putRequests,
        ...(deleteRequests.length === 0 ? {} : { deleteRequests }),
      },
      input.nextRun.appId,
    );
  }

  /**
   * @param {Record<string, any>} state - Verified folded state.
   * @param {Record<string, any>} receipt - Immutable transition receipt.
   * @returns {boolean} - Whether the fold contains the receipt's exact event.
   */
  function stateContainsTransitionReceipt(state, receipt) {
    const event = state.events[receipt.sequence - 1];
    return (
      event?.event_id === receipt.event_id &&
      event.transition_id === receipt.transition_id &&
      event.request_digest === receipt.request_digest &&
      event.type === receipt.type
    );
  }

  /**
   * Refresh a fold when a receipt appeared after the caller's state read.
   * @param {Record<string, any>} state - Possibly stale verified state.
   * @param {Record<string, any>} receipt - Newly observed receipt.
   * @returns {Promise<Record<string, any>>} - Verified state containing the receipt event.
   */
  async function stateContainingTransitionReceipt(state, receipt) {
    if (stateContainsTransitionReceipt(state, receipt)) return state;
    const refreshed = await readVerifiedRun(state.run.runId);
    if (!refreshed || !stateContainsTransitionReceipt(refreshed, receipt)) {
      throw new ExecutionLedgerProjectionError(
        state.run.runId,
        'transition receipt is not represented by folded state',
      );
    }
    return refreshed;
  }

  /**
   * @param {Record<string, any>} state - Current verified state.
   * @param {Record<string, any>} receipt - Existing transition receipt.
   * @param {string[]} [effectIds] - Compound effect IDs to return.
   * @returns {Promise<{applied: boolean, receipt: Record<string, any>, run: Record<string, any>, invocation: Record<string, any>, attempt?: Record<string, any>}>} - Idempotent receipt result from a fold that contains the receipt event.
   */
  async function existingTransitionResult(
    state,
    receipt,
    effectIds = undefined,
  ) {
    const durableState = await stateContainingTransitionReceipt(state, receipt);
    const attempt =
      typeof receipt.invocation_id === 'string' &&
      typeof receipt.attempt_id === 'string'
        ? durableState.attempts.get(
            attemptMapKey(receipt.invocation_id, receipt.attempt_id),
          )
        : undefined;
    const effect =
      typeof receipt.invocation_id === 'string' &&
      typeof receipt.effect_id === 'string'
        ? durableState.effects.get(
            effectMapKey(receipt.invocation_id, receipt.effect_id),
          )
        : undefined;
    const effects = effectIds
      ? effectIds.map((effectId) => {
          const item = durableState.effects.get(
            effectMapKey(receipt.invocation_id, effectId),
          );
          if (!item) {
            throw new ExecutionLedgerProjectionError(
              durableState.run.runId,
              'compound transition effect is unavailable',
            );
          }
          return item;
        })
      : undefined;
    return transitionResult(
      durableState,
      attempt,
      receipt,
      false,
      effect,
      effects,
    );
  }

  /**
   * @param {Record<string, any>} current - Existing run projection.
   * @param {Record<string, any>} invocation - Existing root invocation projection.
   * @param {{appId: string, revisionId: string, activityId: string, input: any, callerMetadata: Record<string, any>, trigger: {kind: 'manual'}}} requested - Caller-requested manual work.
   * @param {{readActivityRequest: (reference: unknown) => Promise<Record<string, any>>}} payloadReader - Verified immutable payload reader.
   * @returns {Promise<boolean>} - Whether the run is an exact idempotent duplicate.
   */
  async function isSameManualRun(
    current,
    invocation,
    requested,
    payloadReader,
  ) {
    if (
      current.appId === requested.appId &&
      current.revisionId === requested.revisionId &&
      invocation.appId === requested.appId &&
      invocation.revisionId === requested.revisionId &&
      invocation.activityId === requested.activityId &&
      hasSameCanonicalJson(current.trigger, requested.trigger) &&
      hasSameCanonicalJson(current.requestRef, invocation.requestRef)
    ) {
      const persisted = await payloadReader.readActivityRequest(
        current.requestRef,
      );
      return (
        hasSameCanonicalJson(persisted.input, requested.input) &&
        hasSameCanonicalJson(persisted.callerMetadata, requested.callerMetadata)
      );
    }
    return false;
  }

  /**
   * Create one manual run and its one initial runnable invocation. The run ID
   * is its idempotency identity: identical requests return the retained run;
   * different work fails visibly rather than being silently deduplicated.
   * For new runs, the encoded `{input, callerMetadata}` envelope must leave
   * 64 KiB of the 1 MiB Activity Protocol frame for IDs and framing.
   * @param {{runId: string, appId: string, revisionId: string, invocationId: string, activityId: string, input?: any, callerMetadata?: Record<string, any>, trigger?: {kind: 'manual'}, transitionId: string, actor?: {kind: string, id: string}, coordinatorEpoch?: number, observedAt?: number}} options - Immutable run definition.
   * @returns {Promise<{applied: boolean, receipt?: Record<string, any>, coordinatorAuthority?: Record<string, any>, run: Record<string, any>, invocation: Record<string, any>}>} - Created or deduplicated run.
   */
  async function createManualRun(options) {
    const value = cloneBoundedJsonObject(
      options,
      EXECUTION_LEDGER_MAX_REFERENCED_PAYLOAD_BYTES,
      'createManualRun',
    );
    assertSupportedKeys(
      value,
      [
        'runId',
        'appId',
        'revisionId',
        'invocationId',
        'timerId',
        'signalWaitId',
        'activityId',
        'input',
        'callerMetadata',
        'trigger',
        'transitionId',
        'actor',
        'coordinatorEpoch',
        'observedAt',
      ],
      'createManualRun',
    );
    const runId = assertOpaqueId(value.runId, 'createManualRun.runId');
    const appId = value.appId;
    assertLogicalId(appId, 'createManualRun.appId');
    const revisionId = value.revisionId;
    assertApplicationRevisionId(revisionId, 'createManualRun.revisionId');
    const invocationId = assertOpaqueId(
      value.invocationId,
      'createManualRun.invocationId',
    );
    const activityId = value.activityId;
    assertLogicalId(activityId, 'createManualRun.activityId');
    if (activityId === MANAGED_EFFECT_SUCCESSOR_ACTIVITY_ID) {
      throw new TypeError(
        'createManualRun cannot use the reserved managed-effect successor activity ID.',
      );
    }
    const input = cloneReferencedPayload(
      Object.prototype.hasOwnProperty.call(value, 'input') ? value.input : {},
      'createManualRun.input',
    );
    const callerMetadata = cloneReferencedPayloadObject(
      Object.prototype.hasOwnProperty.call(value, 'callerMetadata')
        ? value.callerMetadata
        : {},
      'createManualRun.callerMetadata',
    );
    const trigger = normalizeRunTrigger(value.trigger, appId);
    if (trigger.kind !== 'manual') {
      throw new TypeError(
        'createManualRun accepts only a manual trigger; effect successors require atomic authorization.',
      );
    }
    const transitionId = assertOpaqueId(
      value.transitionId,
      'createManualRun.transitionId',
    );
    const actor = normalizeActor(value.actor);
    const coordinatorEpoch = assertNonnegativeSafeInteger(
      Object.prototype.hasOwnProperty.call(value, 'coordinatorEpoch')
        ? value.coordinatorEpoch
        : 0,
      'createManualRun.coordinatorEpoch',
    );
    if (coordinatorEpoch !== 0) {
      throw new TypeError(
        'createManualRun.coordinatorEpoch must be 0 in the V10 admission event; bound coordinator authority is enforced by the transaction fence.',
      );
    }
    const observedAt = normalizeObservedAt(
      Object.prototype.hasOwnProperty.call(value, 'observedAt')
        ? value.observedAt
        : now(),
      'createManualRun.observedAt',
    );
    const manualTrigger = /** @type {{kind: 'manual'}} */ (trigger);
    const requested = {
      appId,
      revisionId,
      activityId,
      input,
      callerMetadata,
      trigger: manualTrigger,
    };

    const existing = await readVerifiedRun(runId);
    if (existing) {
      const persistedInvocation = existing.invocations.get(invocationId);
      if (
        !persistedInvocation ||
        !(await isSameManualRun(
          existing.run,
          persistedInvocation,
          requested,
          createLedgerPayloadReader(payloadStore, runId),
        ))
      ) {
        throw new ExecutionLedgerRunConflictError(runId);
      }
      const requestDigest = createTransitionRequestDigest(
        'manual-run-created',
        {
          runId,
          invocationId,
          transitionId,
          actor,
          coordinatorEpoch,
          appId,
          revisionId,
          activityId,
          requestRef: existing.run.requestRef,
          trigger,
        },
      );
      const receipt = await getTransitionReceipt(
        db,
        resolvedTableName,
        runId,
        transitionId,
      );
      if (receipt && receipt.request_digest !== requestDigest) {
        throw new ExecutionLedgerTransitionConflictError(runId, transitionId);
      }
      if (!resolvedCoordinatorAuthority) {
        try {
          await repairReadyWork({ appId, revisionId, runId });
        } catch (error) {
          if (!(error instanceof ExecutionLedgerConflictError)) throw error;
        }
      }
      const retainedCoordinatorAuthority = eventSnapshots(
        existing.events[0],
        runId,
      ).coordinatorAuthority;
      return {
        applied: false,
        ...(receipt ? { receipt: cloneJsonObject(receipt, 'receipt') } : {}),
        run: cloneJsonObject(existing.run, 'run result'),
        invocation: cloneJsonObject(persistedInvocation, 'invocation result'),
        ...(retainedCoordinatorAuthority
          ? {
              coordinatorAuthority: cloneJsonObject(
                retainedCoordinatorAuthority,
                'manual admission coordinator authority result',
              ),
            }
          : {}),
      };
    }

    // New manual and workflow requests need the same start-frame headroom.
    // Retained requests above this budget can still replay and may fit their
    // exact frame, so keep the admission limit out of the history reader.
    const request = cloneBoundedJsonObject(
      { input, callerMetadata },
      ACTIVITY_REQUEST_MAX_BYTES,
      'createManualRun activity request (input and callerMetadata)',
    );
    const coordinatorAdmissionFence = await prepareCoordinatorAdmissionFence(
      appId,
      revisionId,
    );
    const admissionFence = await getLocalApplicationRunCreationFence({
      db,
      tableName: resolvedTableName,
      appId,
      revisionId,
    });

    const requestRef = await putVerifiedPayload(payloadStore, {
      value: request,
      payloadSchema: ACTIVITY_REQUEST_PAYLOAD_SCHEMA,
      label: 'createManualRun.requestRef',
    });
    const requestDigest = createTransitionRequestDigest('manual-run-created', {
      runId,
      invocationId,
      transitionId,
      actor,
      coordinatorEpoch,
      appId,
      revisionId,
      activityId,
      requestRef,
      trigger,
    });

    const run = {
      schemaVersion: EXECUTION_LEDGER_SCHEMA_VERSION,
      runId,
      appId,
      revisionId,
      trigger,
      requestRef,
      status: RunStatus.RUNNING,
      version: 1,
      lastSequence: 1,
      createdAt: observedAt,
      updatedAt: observedAt,
    };
    const invocation = {
      schemaVersion: EXECUTION_LEDGER_SCHEMA_VERSION,
      runId,
      invocationId,
      appId,
      revisionId,
      activityId,
      requestRef,
      status: InvocationStatus.RUNNABLE,
      generation: 0,
      version: 1,
      lastSequence: 1,
      createdAt: observedAt,
      updatedAt: observedAt,
    };
    const event = createEventRecord(
      runId,
      1,
      transitionId,
      requestDigest,
      'manual-run-created',
      observedAt,
      actor,
      { coordinatorEpoch, invocationGeneration: 0 },
      {
        run,
        invocation,
        ...(resolvedCoordinatorAuthority === undefined
          ? {}
          : { coordinatorAuthority: resolvedCoordinatorAuthority }),
      },
    );

    try {
      await appendTransition({
        state: null,
        runId,
        transitionId,
        requestDigest,
        event,
        nextRun: run,
        nextInvocation: invocation,
        conditionChecks: [admissionFence, coordinatorAdmissionFence],
      });
    } catch (error) {
      if (!isConditionalCheckFailed(error)) throw error;
      const raced = await readVerifiedRun(runId);
      if (raced) {
        const persistedInvocation = raced.invocations.get(invocationId);
        if (
          persistedInvocation &&
          (await isSameManualRun(
            raced.run,
            persistedInvocation,
            requested,
            createLedgerPayloadReader(payloadStore, runId),
          ))
        ) {
          const racedRequestDigest = createTransitionRequestDigest(
            'manual-run-created',
            {
              runId,
              invocationId,
              transitionId,
              actor,
              coordinatorEpoch,
              appId,
              revisionId,
              activityId,
              requestRef: raced.run.requestRef,
              trigger,
            },
          );
          const receipt = await getTransitionReceipt(
            db,
            resolvedTableName,
            runId,
            transitionId,
          );
          if (receipt && receipt.request_digest !== racedRequestDigest) {
            throw new ExecutionLedgerTransitionConflictError(
              runId,
              transitionId,
            );
          }
          if (!resolvedCoordinatorAuthority) {
            try {
              await repairReadyWork({ appId, revisionId, runId });
            } catch (repairError) {
              if (!(repairError instanceof ExecutionLedgerConflictError)) {
                throw repairError;
              }
            }
          }
          const retainedCoordinatorAuthority = eventSnapshots(
            raced.events[0],
            runId,
          ).coordinatorAuthority;
          return {
            applied: false,
            ...(receipt
              ? { receipt: cloneJsonObject(receipt, 'receipt') }
              : {}),
            run: cloneJsonObject(raced.run, 'run result'),
            invocation: cloneJsonObject(
              persistedInvocation,
              'invocation result',
            ),
            ...(retainedCoordinatorAuthority
              ? {
                  coordinatorAuthority: cloneJsonObject(
                    retainedCoordinatorAuthority,
                    'manual admission coordinator authority result',
                  ),
                }
              : {}),
          };
        }
      }
      await assertCurrentCoordinatorAuthority();
      if (raced) throw new ExecutionLedgerRunConflictError(runId);
      await prepareCoordinatorAdmissionFence(appId, revisionId);
      await getLocalApplicationRunCreationFence({
        db,
        tableName: resolvedTableName,
        appId,
        revisionId,
      });
      throw new ExecutionLedgerConflictError(runId);
    }

    const next = await readVerifiedRun(runId);
    if (!next)
      throw new ExecutionLedgerProjectionError(runId, 'created run missing');
    const receipt = await getTransitionReceipt(
      db,
      resolvedTableName,
      runId,
      transitionId,
    );
    if (!receipt) {
      throw new ExecutionLedgerProjectionError(
        runId,
        'created transition missing',
      );
    }
    return transitionResult(next, undefined, receipt, true, undefined);
  }

  /**
   * @param {Record<string, any>} state - Verified workflow state.
   * @param {{planPayload: Record<string, any>, startPayload: Record<string, any>, actor: {kind: string, id: string}, cause?: Record<string, any>}} requested - Exact requested immutable work.
   * @returns {Promise<Record<string, any> | undefined>} - Immutable creation snapshots, if the run is an exact duplicate.
   */
  async function getMatchingWorkflowCreation(state, requested) {
    const creationEvent = state.events[0];
    if (
      state.run.trigger?.kind !== 'workflow' ||
      creationEvent?.type !== 'workflow-run-created' ||
      !hasSameCanonicalJson(creationEvent.actor, requested.actor) ||
      (requested.cause === undefined
        ? Object.prototype.hasOwnProperty.call(state.run.trigger, 'cause')
        : !hasSameCanonicalJson(state.run.trigger.cause, requested.cause))
    ) {
      return undefined;
    }
    const creation = eventSnapshots(creationEvent, state.run.runId);
    if (!creation.workflowCursor) return undefined;
    const payloadReader = createLedgerPayloadReader(
      payloadStore,
      state.run.runId,
    );
    const persistedPlan = await payloadReader.readWorkflowPlan(
      creation.run.trigger.planRef,
    );
    const persistedStart = await payloadReader.readWorkflowStart(
      creation.run.requestRef,
    );
    return hasSameCanonicalJson(persistedPlan, requested.planPayload) &&
      hasSameCanonicalJson(persistedStart, requested.startPayload)
      ? {
          run: creation.run,
          workflowCursor: creation.workflowCursor,
          ...(creation.invocation ? { invocation: creation.invocation } : {}),
          ...(creation.timer ? { timer: creation.timer } : {}),
          ...(creation.signalWait ? { signalWait: creation.signalWait } : {}),
          ...(creation.coordinatorAuthority
            ? { coordinatorAuthority: creation.coordinatorAuthority }
            : {}),
        }
      : undefined;
  }

  /**
   * A scheduled occurrence and its workflow creation share one transaction and
   * therefore one historical authority token. Legacy pairs omit both. A token
   * on only one side is corrupt rather than evidence to be synthesized.
   * @param {string} runId - Scheduled workflow run identity.
   * @param {Record<string, any>} creation - Verified creation snapshots.
   * @param {Record<string, any> | undefined} occurrence - Verified schedule occurrence.
   * @returns {void}
   */
  function assertScheduledAdmissionAuthority(runId, creation, occurrence) {
    if (
      !occurrence ||
      !hasSameCanonicalJson(
        creation.coordinatorAuthority ?? null,
        occurrence?.coordinatorAuthority ?? null,
      )
    ) {
      throw new ExecutionLedgerProjectionError(
        runId,
        'scheduled workflow admission coordinator authority mismatch',
      );
    }
  }

  /**
   * @param {{invocation?: Record<string, any>, timer?: Record<string, any>, signalWait?: Record<string, any>}} creation - One exact initial activation.
   * @returns {Record<string, any>} - Canonical workflow-creation digest view.
   */
  function workflowCreationActivationDigest(creation) {
    if (creation.invocation) {
      return {
        kind: 'activity',
        invocationId: creation.invocation.invocationId,
        activityRequestRef: creation.invocation.requestRef,
      };
    }
    if (creation.timer) {
      return {
        kind: 'timer',
        timerId: creation.timer.timerId,
        scheduledAt: creation.timer.scheduledAt,
        dueAt: creation.timer.dueAt,
      };
    }
    if (creation.signalWait) {
      return {
        kind: 'signal',
        signalWaitId: creation.signalWait.signalWaitId,
        signalId: creation.signalWait.signalId,
      };
    }
    throw new TypeError('workflow creation activation is unavailable.');
  }

  /**
   * @param {{runId: string, activation: Record<string, any>, transitionId: string, actor: {kind: string, id: string}, appId: string, revisionId: string, workflowId: string, planId: string, planRef: Record<string, any>, startRef: Record<string, any>, trigger: Record<string, any>}} input - Exact workflow creation authority.
   * @returns {string} - Canonical transition request digest.
   */
  function createWorkflowRunRequestDigest(input) {
    return createTransitionRequestDigest('workflow-run-created', {
      runId: input.runId,
      activation: input.activation,
      transitionId: input.transitionId,
      actor: input.actor,
      coordinatorEpoch: 0,
      appId: input.appId,
      revisionId: input.revisionId,
      workflowId: input.workflowId,
      planId: input.planId,
      planRef: input.planRef,
      startRef: input.startRef,
      trigger: input.trigger,
    });
  }

  /**
   * @param {Record<string, any>} state - Verified workflow state.
   * @param {Record<string, any> | null} receipt - Optional creation receipt.
   * @param {boolean} applied - Whether this call won creation.
   * @returns {Record<string, any>} - Public workflow creation result.
   */
  function workflowCreationResult(state, receipt, applied) {
    const cursor = state.workflowCursor;
    const invocation = cursor?.invocationId
      ? state.invocations.get(cursor.invocationId)
      : undefined;
    const timer = cursor?.timerId
      ? state.timers.get(cursor.timerId)
      : undefined;
    const signalWait = cursor?.signalWaitId
      ? state.signalWaits.get(cursor.signalWaitId)
      : undefined;
    if (
      !cursor ||
      [invocation, timer, signalWait].filter(Boolean).length !== 1
    ) {
      throw new ExecutionLedgerProjectionError(
        state.run.runId,
        'workflow creation state is incomplete',
      );
    }
    const coordinatorAuthority = eventSnapshots(
      state.events[0],
      state.run.runId,
    ).coordinatorAuthority;
    return {
      applied,
      ...(receipt
        ? { receipt: cloneJsonObject(receipt, 'workflow creation receipt') }
        : {}),
      run: cloneJsonObject(state.run, 'workflow run result'),
      workflowCursor: cloneJsonObject(cursor, 'workflow cursor result'),
      ...(coordinatorAuthority
        ? {
            coordinatorAuthority: cloneJsonObject(
              coordinatorAuthority,
              'workflow admission coordinator authority result',
            ),
          }
        : {}),
      ...(invocation
        ? {
            invocation: cloneJsonObject(
              invocation,
              'workflow invocation result',
            ),
          }
        : {}),
      ...(timer
        ? { timer: cloneJsonObject(timer, 'workflow timer result') }
        : {}),
      ...(signalWait
        ? {
            signalWait: cloneJsonObject(
              signalWait,
              'workflow signal-wait result',
            ),
          }
        : {}),
    };
  }

  /**
   * Create the first persisted continuation of one static workflow, headed by
   * an activity, timer, or signal wait.
   * @param {{runId: string, appId: string, revisionId: string, workflowId: string, definition: Record<string, any>, input?: any, callerMetadata?: Record<string, any>, cause?: Record<string, any>, scheduleAdmission?: unknown, runNow?: Record<string, any>, transitionId: string, actor?: {kind: string, id: string}, observedAt?: number}} options - Immutable workflow start.
   * @returns {Promise<Record<string, any>>} - Created or exactly deduplicated workflow.
   */
  async function createWorkflowRun(options) {
    const hasScheduleAdmission =
      options !== null &&
      typeof options === 'object' &&
      Object.prototype.hasOwnProperty.call(options, 'scheduleAdmission');
    const scheduleAdmission = hasScheduleAdmission
      ? options.scheduleAdmission
      : undefined;
    const serializableOptions = hasScheduleAdmission ? { ...options } : options;
    if (hasScheduleAdmission) delete serializableOptions.scheduleAdmission;
    const value = cloneBoundedJsonObject(
      serializableOptions,
      EXECUTION_LEDGER_MAX_REFERENCED_PAYLOAD_BYTES,
      'createWorkflowRun',
    );
    assertSupportedKeys(
      value,
      [
        'runId',
        'appId',
        'revisionId',
        'workflowId',
        'definition',
        'input',
        'callerMetadata',
        'cause',
        'runNow',
        'transitionId',
        'actor',
        'observedAt',
      ],
      'createWorkflowRun',
    );
    const runId = value.runId;
    assertWorkflowRunId(runId, 'createWorkflowRun.runId');
    const appId = value.appId;
    assertLogicalId(appId, 'createWorkflowRun.appId');
    const revisionId = value.revisionId;
    assertApplicationRevisionId(revisionId, 'createWorkflowRun.revisionId');
    const workflowId = value.workflowId;
    assertLogicalId(workflowId, 'createWorkflowRun.workflowId');
    const planPayload = normalizeWorkflowPlanPayload(
      {
        schemaVersion: WORKFLOW_EXECUTION_PAYLOAD_SCHEMA_VERSION,
        kind: WORKFLOW_PLAN_PAYLOAD_KIND,
        appId,
        revisionId,
        workflowId,
        definition: value.definition,
      },
      'createWorkflowRun.plan',
    );
    const startPayload = normalizeWorkflowStartPayload(
      {
        schemaVersion: WORKFLOW_EXECUTION_PAYLOAD_SCHEMA_VERSION,
        kind: WORKFLOW_START_PAYLOAD_KIND,
        input: Object.prototype.hasOwnProperty.call(value, 'input')
          ? value.input
          : {},
        callerMetadata: Object.prototype.hasOwnProperty.call(
          value,
          'callerMetadata',
        )
          ? value.callerMetadata
          : {},
      },
      'createWorkflowRun.start',
    );
    const firstStep = planPayload.definition.steps[0];
    if (
      firstStep.kind === 'activity' &&
      firstStep.activity === MANAGED_EFFECT_SUCCESSOR_ACTIVITY_ID
    ) {
      throw new TypeError(
        'createWorkflowRun cannot use the reserved managed-effect successor activity ID.',
      );
    }
    let preflightActivityRequest;
    if (firstStep.kind === 'activity') {
      let preflightInput;
      if (firstStep.input.kind === 'workflow-input') {
        preflightInput = startPayload.input;
      } else if (firstStep.input.kind === 'literal') {
        preflightInput = firstStep.input.value;
      } else {
        throw new TypeError(
          'createWorkflowRun first activity cannot select a prior step output.',
        );
      }
      preflightActivityRequest = normalizeWorkflowActivityRequest(
        {
          input: preflightInput,
          callerMetadata: startPayload.callerMetadata,
        },
        'createWorkflowRun.activityRequest',
      );
    }
    const transitionId = assertOpaqueId(
      value.transitionId,
      'createWorkflowRun.transitionId',
    );
    const actor = normalizeActor(value.actor);
    const cause = Object.prototype.hasOwnProperty.call(value, 'cause')
      ? normalizeScheduleRunCause(value.cause, {
          appId,
          label: 'createWorkflowRun.cause',
        })
      : undefined;
    if ((cause !== undefined) !== hasScheduleAdmission) {
      throw new TypeError(
        'createWorkflowRun cause and scheduleAdmission must be provided together.',
      );
    }
    // This creation actor identifies off-calendar work in verified history.
    // Ordinary workflow starts must never be able to claim schedule credit.
    if (
      actor.kind === 'resident-run-now' &&
      (cause || !Object.hasOwn(value, 'runNow'))
    ) {
      throw new TypeError(
        'The resident-run-now actor requires a manual schedule admission.',
      );
    }
    const observedAt = normalizeObservedAt(
      Object.prototype.hasOwnProperty.call(value, 'observedAt')
        ? value.observedAt
        : now(),
      'createWorkflowRun.observedAt',
    );
    const requested = {
      planPayload,
      startPayload,
      actor,
      ...(cause === undefined ? {} : { cause }),
    };
    const verifyManualRunNowRequest = async () => {
      if (!Object.hasOwn(value, 'runNow') || cause) return;
      const requestId = value.runNow?.requestId;
      const scheduleId = value.runNow?.cursor?.scheduleId;
      const retained =
        typeof requestId === 'string'
          ? await readRunNowRequest(
              { db, tableName: resolvedTableName },
              appId,
              requestId,
            )
          : null;
      if (
        !retained ||
        retained.decision !== 'created' ||
        retained.originId !== requestId ||
        retained.runId !== runId ||
        retained.scheduleId !== scheduleId ||
        retained.revisionId !== revisionId ||
        retained.definitionId !== actor.id ||
        retained.workflowId !== workflowId
      ) {
        throw new ExecutionLedgerProjectionError(
          runId,
          'run-now workflow run exists without its request record',
        );
      }
    };

    const existing = await readVerifiedRun(runId);
    if (existing) {
      const creation = await getMatchingWorkflowCreation(existing, requested);
      if (!creation || !existing.workflowCursor) {
        throw new ExecutionLedgerRunConflictError(runId);
      }
      await verifyManualRunNowRequest();
      if (cause) {
        const scheduleReconciliation =
          await reconcilePreparedScheduleWorkflowAdmission(
            scheduleAdmission,
            {
              appId,
              revisionId,
              scheduleId: cause.scheduleId,
              definitionId: cause.definitionId,
              workflowId,
              planId: existing.workflowCursor.planId,
              runId,
              cause,
            },
            scheduleAdmissionContext,
          );
        if (scheduleReconciliation.status === 'absent') {
          throw new ExecutionLedgerProjectionError(
            runId,
            'scheduled workflow run exists without its occurrence projection',
          );
        }
        if (scheduleReconciliation.status !== 'exact') {
          throw new ExecutionLedgerRunConflictError(runId);
        }
        assertScheduledAdmissionAuthority(
          runId,
          creation,
          scheduleReconciliation.occurrence,
        );
      }
      const requestDigest = createWorkflowRunRequestDigest({
        runId,
        activation: workflowCreationActivationDigest(creation),
        transitionId,
        actor,
        appId,
        revisionId,
        workflowId,
        planId: creation.workflowCursor.planId,
        planRef: creation.workflowCursor.planRef,
        startRef: creation.workflowCursor.startRef,
        trigger: creation.run.trigger,
      });
      const receipt = await getTransitionReceipt(
        db,
        resolvedTableName,
        runId,
        transitionId,
      );
      if (receipt && receipt.request_digest !== requestDigest) {
        throw new ExecutionLedgerTransitionConflictError(runId, transitionId);
      }
      if (!resolvedCoordinatorAuthority) {
        try {
          await repairReadyWork({ appId, revisionId, runId });
        } catch (error) {
          if (!(error instanceof ExecutionLedgerConflictError)) throw error;
        }
      }
      return workflowCreationResult(existing, receipt, false);
    }

    const coordinatorAdmissionFence =
      cause === undefined
        ? await prepareCoordinatorAdmissionFence(appId, revisionId)
        : undefined;
    const admissionFence = await getLocalApplicationRunCreationFence({
      db,
      tableName: resolvedTableName,
      appId,
      revisionId,
    });

    const planRef = await putVerifiedPayload(payloadStore, {
      value: planPayload,
      payloadSchema: WORKFLOW_PLAN_PAYLOAD_SCHEMA,
      label: 'createWorkflowRun.planRef',
    });
    const startRef = await putVerifiedPayload(payloadStore, {
      value: startPayload,
      payloadSchema: WORKFLOW_START_PAYLOAD_SCHEMA,
      label: 'createWorkflowRun.startRef',
    });
    const materialized = materializeFirstWorkflowStep({
      runId,
      planPayload,
      planRef,
      startPayload,
      startRef,
      observedAt,
    });
    let activityRequestRef;
    if (materialized.nextActivity) {
      if (
        !hasSameCanonicalJson(
          materialized.nextActivity.activityRequest,
          preflightActivityRequest,
        )
      ) {
        throw new TypeError(
          'createWorkflowRun activity materialization changed its preflight request.',
        );
      }
      activityRequestRef = await putVerifiedPayload(payloadStore, {
        value: materialized.nextActivity.activityRequest,
        payloadSchema: ACTIVITY_REQUEST_PAYLOAD_SCHEMA,
        label: 'createWorkflowRun.activityRequestRef',
      });
    }
    const trigger = normalizeRunTrigger(
      {
        kind: 'workflow',
        workflowId,
        planId: materialized.planId,
        planRef,
        ...(cause === undefined ? {} : { cause }),
      },
      appId,
    );
    const run = {
      schemaVersion: EXECUTION_LEDGER_SCHEMA_VERSION,
      runId,
      appId,
      revisionId,
      trigger,
      requestRef: startRef,
      status: RunStatus.RUNNING,
      version: 1,
      lastSequence: 1,
      createdAt: observedAt,
      updatedAt: observedAt,
    };
    const workflowCursor = materialized.cursor;
    const invocation = materialized.nextActivity
      ? {
          schemaVersion: EXECUTION_LEDGER_SCHEMA_VERSION,
          runId,
          invocationId: materialized.nextActivity.invocationId,
          appId,
          revisionId,
          activityId: materialized.nextActivity.activityId,
          requestRef: activityRequestRef,
          status: InvocationStatus.RUNNABLE,
          generation: 0,
          version: 1,
          lastSequence: 1,
          createdAt: observedAt,
          updatedAt: observedAt,
          workflow: {
            workflowId,
            planId: materialized.planId,
            continuationId: materialized.nextActivity.continuationId,
            stepId: workflowCursor.stepId,
            stepIndex: workflowCursor.stepIndex,
          },
        }
      : undefined;
    const timer = materialized.nextTimer
      ? createWaitingWorkflowTimerSnapshot(
          run,
          workflowCursor,
          materialized.nextTimer,
          1,
          observedAt,
        )
      : undefined;
    const signalWait = materialized.nextSignalWait
      ? createWaitingWorkflowSignalSnapshot(
          run,
          workflowCursor,
          materialized.nextSignalWait,
          1,
          observedAt,
        )
      : undefined;
    const activation = workflowCreationActivationDigest({
      ...(invocation ? { invocation } : {}),
      ...(timer ? { timer } : {}),
      ...(signalWait ? { signalWait } : {}),
    });
    const requestDigest = createWorkflowRunRequestDigest({
      runId,
      activation,
      transitionId,
      actor,
      appId,
      revisionId,
      workflowId,
      planId: materialized.planId,
      planRef,
      startRef,
      trigger,
    });
    const scheduleExpected = cause
      ? {
          appId,
          revisionId,
          scheduleId: cause.scheduleId,
          definitionId: cause.definitionId,
          workflowId,
          planId: materialized.planId,
          runId,
          cause,
        }
      : undefined;
    const resolvedScheduleMutation = cause
      ? resolvePreparedScheduleWorkflowAdmission(
          scheduleAdmission,
          scheduleExpected,
          scheduleAdmissionContext,
        )
      : undefined;
    if (resolvedScheduleMutation?.mode === 'replay') {
      throw new ExecutionLedgerProjectionError(
        runId,
        'scheduled workflow occurrence exists without its workflow run',
      );
    }
    // The request that asked for this run commits with it or not at all.
    const runNowStart = Object.hasOwn(value, 'runNow')
      ? prepareRunNowStart(value.runNow, {
          appId,
          revisionId,
          workflowId,
          planId: materialized.planId,
          runId,
          actor,
          cause,
          startPayload,
          observedAt,
          coordinatorAuthority: resolvedCoordinatorAuthority,
        })
      : undefined;
    const scheduleMutation =
      resolvedScheduleMutation?.mode === 'create' || runNowStart
        ? {
            conditionChecks: [
              ...(resolvedScheduleMutation?.conditionChecks ?? []),
              ...(runNowStart?.conditionChecks ?? []),
            ],
            putRequests: [
              ...(resolvedScheduleMutation?.putRequests ?? []),
              ...(runNowStart?.putRequests ?? []),
            ],
          }
        : undefined;
    const admissionCoordinatorAuthority = cause
      ? resolvedScheduleMutation?.coordinatorAuthority
      : resolvedCoordinatorAuthority;
    const event = createEventRecord(
      runId,
      1,
      transitionId,
      requestDigest,
      'workflow-run-created',
      observedAt,
      actor,
      { coordinatorEpoch: 0, invocationGeneration: 0 },
      {
        run,
        workflowCursor,
        ...(invocation ? { invocation } : {}),
        ...(timer ? { timer } : {}),
        ...(signalWait ? { signalWait } : {}),
        ...(admissionCoordinatorAuthority === undefined
          ? {}
          : { coordinatorAuthority: admissionCoordinatorAuthority }),
      },
    );

    try {
      await appendTransition({
        state: null,
        runId,
        transitionId,
        requestDigest,
        event,
        nextRun: run,
        ...(invocation ? { nextInvocation: invocation } : {}),
        ...(timer ? { nextTimer: timer } : {}),
        ...(signalWait ? { nextSignalWait: signalWait } : {}),
        nextWorkflowCursor: workflowCursor,
        conditionChecks: [
          admissionFence,
          ...(coordinatorAdmissionFence ? [coordinatorAdmissionFence] : []),
        ],
        ...(scheduleMutation ? { scheduleMutation } : {}),
      });
    } catch (error) {
      if (!scheduleExpected && !isConditionalCheckFailed(error)) throw error;
      let raced = await readVerifiedRun(runId);
      let scheduleReconciliation = scheduleExpected
        ? await reconcilePreparedScheduleWorkflowAdmission(
            scheduleAdmission,
            scheduleExpected,
            scheduleAdmissionContext,
          )
        : undefined;
      if (!raced && scheduleReconciliation?.status === 'exact') {
        raced = await readVerifiedRun(runId);
      } else if (
        raced &&
        scheduleExpected &&
        scheduleReconciliation?.status === 'absent'
      ) {
        scheduleReconciliation =
          await reconcilePreparedScheduleWorkflowAdmission(
            scheduleAdmission,
            scheduleExpected,
            scheduleAdmissionContext,
          );
      }
      if (raced) {
        const racedCreation = await getMatchingWorkflowCreation(
          raced,
          requested,
        );
        if (
          racedCreation &&
          raced.workflowCursor &&
          (!scheduleReconciliation || scheduleReconciliation.status === 'exact')
        ) {
          if (scheduleReconciliation) {
            assertScheduledAdmissionAuthority(
              runId,
              racedCreation,
              scheduleReconciliation.occurrence,
            );
          }
          await verifyManualRunNowRequest();
          const racedRequestDigest = createWorkflowRunRequestDigest({
            runId,
            activation: workflowCreationActivationDigest(racedCreation),
            transitionId,
            actor,
            appId,
            revisionId,
            workflowId,
            planId: racedCreation.workflowCursor.planId,
            planRef: racedCreation.workflowCursor.planRef,
            startRef: racedCreation.workflowCursor.startRef,
            trigger: racedCreation.run.trigger,
          });
          const receipt = await getTransitionReceipt(
            db,
            resolvedTableName,
            runId,
            transitionId,
          );
          if (receipt && receipt.request_digest !== racedRequestDigest) {
            throw new ExecutionLedgerTransitionConflictError(
              runId,
              transitionId,
            );
          }
          if (!resolvedCoordinatorAuthority) {
            try {
              await repairReadyWork({ appId, revisionId, runId });
            } catch (repairError) {
              if (!(repairError instanceof ExecutionLedgerConflictError)) {
                throw repairError;
              }
            }
          }
          return workflowCreationResult(raced, receipt, false);
        }
        if (
          racedCreation &&
          raced.workflowCursor &&
          scheduleReconciliation?.status === 'absent'
        ) {
          throw new ExecutionLedgerProjectionError(
            runId,
            'scheduled workflow run exists without its occurrence projection',
          );
        }
      }
      if (!raced && scheduleReconciliation?.status === 'exact') {
        throw new ExecutionLedgerProjectionError(
          runId,
          'scheduled workflow occurrence exists without its workflow run',
        );
      }
      if (isConditionalCheckFailed(error)) {
        await assertCurrentCoordinatorAuthority();
      }
      if (raced) throw new ExecutionLedgerRunConflictError(runId);
      if (scheduleReconciliation?.status === 'conflict') {
        throw new ExecutionLedgerRunConflictError(runId);
      }
      if (!isConditionalCheckFailed(error)) throw error;
      await prepareCoordinatorAdmissionFence(appId, revisionId);
      await getLocalApplicationRunCreationFence({
        db,
        tableName: resolvedTableName,
        appId,
        revisionId,
      });
      throw new ExecutionLedgerConflictError(runId);
    }

    const next = await readVerifiedRun(runId);
    if (!next) {
      throw new ExecutionLedgerProjectionError(
        runId,
        'created workflow run missing',
      );
    }
    const receipt = await getTransitionReceipt(
      db,
      resolvedTableName,
      runId,
      transitionId,
    );
    if (!receipt) {
      throw new ExecutionLedgerProjectionError(
        runId,
        'created workflow transition missing',
      );
    }
    if (scheduleExpected) {
      const scheduleReconciliation =
        await reconcilePreparedScheduleWorkflowAdmission(
          scheduleAdmission,
          scheduleExpected,
          scheduleAdmissionContext,
        );
      if (scheduleReconciliation.status === 'absent') {
        throw new ExecutionLedgerProjectionError(
          runId,
          'created scheduled workflow occurrence missing',
        );
      }
      if (scheduleReconciliation.status !== 'exact') {
        throw new ExecutionLedgerRunConflictError(runId);
      }
      const creation = await getMatchingWorkflowCreation(next, requested);
      if (!creation) {
        throw new ExecutionLedgerProjectionError(
          runId,
          'created scheduled workflow admission is unavailable',
        );
      }
      assertScheduledAdmissionAuthority(
        runId,
        creation,
        scheduleReconciliation.occurrence,
      );
    }
    return workflowCreationResult(next, receipt, true);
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

    const existing = await getTransitionReceipt(
      db,
      resolvedTableName,
      runId,
      transitionId,
    );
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
      const receipt = await getTransitionReceipt(
        db,
        resolvedTableName,
        runId,
        transitionId,
      );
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
        const receipt = await getTransitionReceipt(
          db,
          resolvedTableName,
          runId,
          transitionId,
        );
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
   * Atomically authorize one exact destination-finalized managed-effect retry
   * on its blocked source run and create the fresh effect-only target run. The
   * source effect and abandoned attempt are never rewritten. One app-scoped
   * public successor ID and one source reconciliation policy slot are both
   * first-wins identities.
   * @param {{sourceRunId: string, sourceEffectId: string, successorId: string, reason: Record<string, any>, actor?: {kind: string, id: string}, observedAt?: number}} options - Stable successor request.
   * @returns {Promise<{applied: boolean, authorization: Record<string, any>, coordinatorAuthority?: import('./coordinator-authority.js').CoordinatorAuthorityToken, sourceRun: Record<string, any>, sourceInvocation: Record<string, any>, targetRun: Record<string, any>, targetInvocation: Record<string, any>, request: Record<string, any>}>} - Atomic authorization and target state.
   */
  async function authorizeManagedEffectSuccessorRetry(options) {
    const value = cloneBoundedJsonObject(
      options,
      EXECUTION_LEDGER_MAX_REFERENCED_PAYLOAD_BYTES,
      'authorizeManagedEffectSuccessorRetry',
    );
    assertSupportedKeys(
      value,
      [
        'sourceRunId',
        'sourceEffectId',
        'successorId',
        'reason',
        'actor',
        'observedAt',
      ],
      'authorizeManagedEffectSuccessorRetry',
    );
    const sourceRunId = assertOpaqueId(
      value.sourceRunId,
      'authorizeManagedEffectSuccessorRetry.sourceRunId',
    );
    const sourceEffectId = assertOpaqueId(
      value.sourceEffectId,
      'authorizeManagedEffectSuccessorRetry.sourceEffectId',
    );
    const successorId = assertOpaqueId(
      value.successorId,
      'authorizeManagedEffectSuccessorRetry.successorId',
    );
    const reason = cloneInlinePayload(
      value.reason,
      'authorizeManagedEffectSuccessorRetry.reason',
    );
    const actor = normalizeActor(value.actor);
    const observedAt = normalizeObservedAt(
      Object.prototype.hasOwnProperty.call(value, 'observedAt')
        ? value.observedAt
        : now(),
      'authorizeManagedEffectSuccessorRetry.observedAt',
    );
    const state = await readVerifiedRun(sourceRunId);
    if (!state) throw new ExecutionLedgerNotFoundError(sourceRunId);
    const sourceEffects = [...state.effects.values()].filter(
      (candidate) => candidate.effectId === sourceEffectId,
    );
    if (sourceEffects.length !== 1) {
      throw new ExecutionLedgerConflictError(
        sourceRunId,
        'reconciled source effect is unavailable or ambiguous',
      );
    }
    const sourceEffect = sourceEffects[0];
    const sourceInvocation = state.invocations.get(sourceEffect.invocationId);
    const sourceAttempt = state.attempts.get(
      attemptMapKey(
        sourceEffect.invocationId,
        sourceEffect.requestedBy.attemptId,
      ),
    );
    const reconciliation = sourceEffect.reconciliation;
    const reconciliationEvent = state.events.find((event) => {
      if (
        ![
          'uncertain-effect-reconciled',
          'effect-successor-reconciled',
        ].includes(event.type)
      ) {
        return false;
      }
      const snapshots = eventSnapshots(event, sourceRunId);
      return (
        snapshots.effect?.effectId === sourceEffect.effectId &&
        snapshots.reconciliation?.reconciliationId ===
          reconciliation?.reconciliationId
      );
    });
    const uncertaintyEvent = reconciliation
      ? state.events[reconciliation.uncertaintySequence - 1]
      : undefined;
    const sourceFamily = classifyNotAppliedManagedEffectSuccessorSource({
      run: state.run,
      invocation: sourceInvocation,
      attempt: sourceAttempt,
      effect: sourceEffect,
      uncertaintyEvent,
      reconciliationEvent,
      runId: sourceRunId,
    });
    if (
      !sourceFamily ||
      !reconciliation ||
      !reconciliationEvent ||
      !uncertaintyEvent ||
      reconciliationEvent.event_id === uncertaintyEvent.event_id ||
      uncertaintyEvent.event_id !== reconciliation.uncertaintyEventId ||
      reconciliationEvent.sequence <= reconciliation.uncertaintySequence
    ) {
      throw new ExecutionLedgerConflictError(
        sourceRunId,
        'effect lacks an exact retained not-applied reconciliation',
      );
    }
    const verifiedSourceInvocation = /** @type {Record<string, any>} */ (
      sourceInvocation
    );
    const verifiedSourceAttempt = /** @type {Record<string, any>} */ (
      sourceAttempt
    );
    const verifiedUncertaintyEvent = /** @type {Record<string, any>} */ (
      uncertaintyEvent
    );
    const payloadReader = createLedgerPayloadReader(payloadStore, sourceRunId);
    const request = await payloadReader.readManagedEffectRequest(
      sourceEffect.requestRef,
    );
    assertInitialManagedEffectSuccessorRetryEligible({
      effect: sourceEffect,
      request,
    });
    const authorization = createManagedEffectSuccessorAuthorization({
      appId: state.run.appId,
      revisionId: state.run.revisionId,
      successorId,
      reason,
      source: {
        runId: sourceRunId,
        invocationId: verifiedSourceInvocation.invocationId,
        attemptId: verifiedSourceAttempt.attemptId,
        effectId: sourceEffect.effectId,
        uncertaintyEventId: verifiedUncertaintyEvent.event_id,
        uncertaintySequence: verifiedUncertaintyEvent.sequence,
        reconciliationEventId: reconciliationEvent.event_id,
        reconciliationSequence: reconciliationEvent.sequence,
        reconciliationId: reconciliation.reconciliationId,
        disposition: EffectStatus.NOT_APPLIED,
      },
      contract: {
        adapter: sourceEffect.adapter,
        destination: sourceEffect.destination,
        verifier: sourceEffect.verifier,
        substantiatedReplayProperties:
          sourceEffect.substantiatedReplayProperties,
      },
      request,
    });
    const sourceTransitionId = `successor:${authorization.slotId}`;
    const targetTransitionId = 'create';
    assertOpaqueId(sourceTransitionId, 'successor source transitionId');

    /**
     * Return an exact existing atomic handoff, or fail when either the public
     * identity or causal slot already belongs to different work.
     * @param {Record<string, any>} current - Fresh verified source state.
     * @returns {Promise<null | {applied: false, authorization: Record<string, any>, coordinatorAuthority?: import('./coordinator-authority.js').CoordinatorAuthorityToken, sourceRun: Record<string, any>, sourceInvocation: Record<string, any>, targetRun: Record<string, any>, targetInvocation: Record<string, any>, request: Record<string, any>} >} - Existing handoff when exact.
     */
    const readExisting = async (current) => {
      const identity = await readSuccessorIdentityRecord(
        current.run.appId,
        successorId,
      );
      const slotEvent = current.events.find(
        (/** @type {Record<string, any>} */ event) =>
          event.type === 'effect-successor-authorized' &&
          normalizeManagedEffectSuccessorAuthorization(
            event.payload.authorization,
          ).slotId === authorization.slotId,
      );
      if (!slotEvent) {
        if (!identity) return null;
        if (
          identity.source_run_id !== sourceRunId ||
          identity.slot_id !== authorization.slotId
        ) {
          throw new ExecutionLedgerTransitionConflictError(
            sourceRunId,
            sourceTransitionId,
          );
        }
        throw new ExecutionLedgerProjectionError(
          sourceRunId,
          'successor identity is missing its atomic source authorization',
        );
      }
      const retained = normalizeManagedEffectSuccessorAuthorization(
        slotEvent.payload.authorization,
      );
      if (retained.successorId !== successorId) {
        throw new ExecutionLedgerTransitionConflictError(
          sourceRunId,
          sourceTransitionId,
        );
      }
      if (!identity) {
        throw new ExecutionLedgerProjectionError(
          sourceRunId,
          'source authorization is missing its atomic successor identity',
        );
      }
      const expectedIdentity = createSuccessorIdentityRecord(
        current.run.appId,
        retained,
      );
      if (
        !hasSameCanonicalJson(retained, authorization) ||
        !hasSameCanonicalJson(identity, expectedIdentity) ||
        !hasSameCanonicalJson(slotEvent.actor, actor)
      ) {
        throw new ExecutionLedgerTransitionConflictError(
          sourceRunId,
          sourceTransitionId,
        );
      }
      const target = await readVerifiedRun(retained.target.runId);
      const targetInvocation = target?.invocations.get(
        retained.target.invocationId,
      );
      if (
        !target ||
        !targetInvocation ||
        !hasSameCanonicalJson(target.run.trigger, retained)
      ) {
        throw new ExecutionLedgerProjectionError(
          retained.target.runId,
          'authorized successor target is unavailable',
        );
      }
      const durableSourceInvocation = current.invocations.get(
        retained.source.invocationId,
      );
      if (!durableSourceInvocation) {
        throw new ExecutionLedgerProjectionError(
          sourceRunId,
          'authorized successor source invocation is unavailable',
        );
      }
      const coordinatorAuthority = eventSnapshots(
        slotEvent,
        sourceRunId,
      ).coordinatorAuthority;
      return {
        applied: false,
        authorization: retained,
        ...(coordinatorAuthority
          ? {
              coordinatorAuthority,
            }
          : {}),
        sourceRun: cloneJsonObject(current.run, 'successor source run'),
        sourceInvocation: cloneJsonObject(
          durableSourceInvocation,
          'successor source invocation',
        ),
        targetRun: cloneJsonObject(target.run, 'successor target run'),
        targetInvocation: cloneJsonObject(
          targetInvocation,
          'successor target invocation',
        ),
        request: cloneJsonObject(request, 'successor request'),
      };
    };

    const existing = await readExisting(state);
    if (existing) return existing;
    assertNewManagedEffectText(request);
    const publicIdentity = await readSuccessorIdentityRecord(
      state.run.appId,
      successorId,
    );
    if (publicIdentity) {
      throw new ExecutionLedgerTransitionConflictError(
        sourceRunId,
        sourceTransitionId,
      );
    }
    const coordinatorAdmissionFence = await prepareCoordinatorAdmissionFence(
      state.run.appId,
      state.run.revisionId,
    );
    const admissionFence = await getLocalApplicationRunCreationFence({
      db,
      tableName: resolvedTableName,
      appId: state.run.appId,
      revisionId: state.run.revisionId,
    });

    const targetRequestRef = await putVerifiedPayload(payloadStore, {
      value: {
        input: {
          effectRequest: {
            effectId: authorization.target.effectId,
            ...cloneJsonObject(request, 'successor logical request'),
          },
        },
        callerMetadata: {},
      },
      payloadSchema: ACTIVITY_REQUEST_PAYLOAD_SCHEMA,
      label: 'authorizeManagedEffectSuccessorRetry.targetRequestRef',
    });
    const sourceSequence = state.head.sequence + 1;
    const nextSourceRun = /** @type {Record<string, any>} */ ({
      ...cloneJsonObject(state.run, 'current successor source run'),
      version: state.run.version + 1,
      lastSequence: sourceSequence,
      updatedAt: observedAt,
    });
    const nextSourceInvocation = {
      ...cloneJsonObject(
        verifiedSourceInvocation,
        'current successor source invocation',
      ),
      version: verifiedSourceInvocation.version + 1,
      lastSequence: sourceSequence,
      updatedAt: observedAt,
    };
    const sourceRequestDigest = createTransitionRequestDigest(
      'effect-successor-authorized',
      {
        runId: sourceRunId,
        invocationId: verifiedSourceInvocation.invocationId,
        expectedVersion: state.run.version,
        transitionId: sourceTransitionId,
        authorization,
        actor,
        coordinatorEpoch: 0,
      },
    );
    const sourceEvent = createEventRecord(
      sourceRunId,
      sourceSequence,
      sourceTransitionId,
      sourceRequestDigest,
      'effect-successor-authorized',
      observedAt,
      actor,
      {
        coordinatorEpoch: 0,
        invocationGeneration: verifiedSourceInvocation.generation,
      },
      {
        run: nextSourceRun,
        invocation: nextSourceInvocation,
        authorization,
        ...(resolvedCoordinatorAuthority === undefined
          ? {}
          : { coordinatorAuthority: resolvedCoordinatorAuthority }),
      },
    );
    const targetRun = {
      schemaVersion: EXECUTION_LEDGER_SCHEMA_VERSION,
      runId: authorization.target.runId,
      appId: state.run.appId,
      revisionId: state.run.revisionId,
      trigger: authorization,
      requestRef: targetRequestRef,
      status: RunStatus.RUNNING,
      version: 1,
      lastSequence: 1,
      createdAt: observedAt,
      updatedAt: observedAt,
    };
    const targetInvocation = {
      schemaVersion: EXECUTION_LEDGER_SCHEMA_VERSION,
      runId: authorization.target.runId,
      invocationId: authorization.target.invocationId,
      appId: state.run.appId,
      revisionId: state.run.revisionId,
      activityId: MANAGED_EFFECT_SUCCESSOR_ACTIVITY_ID,
      requestRef: targetRequestRef,
      status: InvocationStatus.RUNNABLE,
      generation: 0,
      version: 1,
      lastSequence: 1,
      createdAt: observedAt,
      updatedAt: observedAt,
    };
    const targetRequestDigest = createTransitionRequestDigest(
      'effect-successor-run-created',
      {
        runId: targetRun.runId,
        invocationId: targetInvocation.invocationId,
        transitionId: targetTransitionId,
        actor,
        coordinatorEpoch: 0,
        appId: targetRun.appId,
        revisionId: targetRun.revisionId,
        activityId: targetInvocation.activityId,
        requestRef: targetRequestRef,
        trigger: authorization,
        authorization,
      },
    );
    const targetEvent = createEventRecord(
      targetRun.runId,
      1,
      targetTransitionId,
      targetRequestDigest,
      'effect-successor-run-created',
      observedAt,
      actor,
      { coordinatorEpoch: 0, invocationGeneration: 0 },
      {
        run: targetRun,
        invocation: targetInvocation,
        authorization,
        ...(resolvedCoordinatorAuthority === undefined
          ? {}
          : { coordinatorAuthority: resolvedCoordinatorAuthority }),
      },
    );
    const sourceHead = createHeadRecord(
      sourceRunId,
      nextSourceRun.version,
      nextSourceRun.lastSequence,
      nextSourceRun.appId,
      nextSourceRun.revisionId,
    );
    const targetHead = createHeadRecord(
      targetRun.runId,
      targetRun.version,
      targetRun.lastSequence,
      targetRun.appId,
      targetRun.revisionId,
    );
    const putRequests = [
      {
        keyName: KEY_NAME,
        sortKeyName: SORT_KEY_NAME,
        record: sourceHead,
        conditions: [
          eq('version', state.head.version),
          eq('sequence', state.head.sequence),
          eq('revision_id', state.head.revision_id),
        ],
      },
      {
        keyName: KEY_NAME,
        sortKeyName: SORT_KEY_NAME,
        record: sourceEvent,
        conditions: [notExists(SORT_KEY_NAME)],
      },
      {
        keyName: KEY_NAME,
        sortKeyName: SORT_KEY_NAME,
        record: createTransitionRecord(
          sourceRunId,
          sourceTransitionId,
          sourceRequestDigest,
          sourceEvent,
        ),
        conditions: [notExists(SORT_KEY_NAME)],
      },
      {
        keyName: KEY_NAME,
        sortKeyName: SORT_KEY_NAME,
        record: createRunProjectionRecord(sourceRunId, nextSourceRun),
        conditions: replacementConditions(
          createRunProjectionRecord(sourceRunId, state.run),
        ),
      },
      {
        keyName: KEY_NAME,
        sortKeyName: SORT_KEY_NAME,
        record: createRunDirectoryRecord(sourceRunId, nextSourceRun),
        conditions: runDirectoryReplacementConditions(
          createRunDirectoryRecord(sourceRunId, state.run),
        ),
      },
      {
        keyName: KEY_NAME,
        sortKeyName: SORT_KEY_NAME,
        record: createInvocationProjectionRecord(
          sourceRunId,
          nextSourceInvocation,
        ),
        conditions: replacementConditions(
          createInvocationProjectionRecord(
            sourceRunId,
            verifiedSourceInvocation,
          ),
          [eq('generation', verifiedSourceInvocation.generation)],
        ),
      },
      ...[
        targetHead,
        targetEvent,
        createTransitionRecord(
          targetRun.runId,
          targetTransitionId,
          targetRequestDigest,
          targetEvent,
        ),
        createRunProjectionRecord(targetRun.runId, targetRun),
        createRunDirectoryRecord(targetRun.runId, targetRun),
        createInvocationProjectionRecord(targetRun.runId, targetInvocation),
        createSuccessorIdentityRecord(targetRun.appId, authorization),
      ].map((record) => ({
        keyName: KEY_NAME,
        sortKeyName: SORT_KEY_NAME,
        record,
        conditions: [notExists(SORT_KEY_NAME)],
      })),
    ];

    try {
      await transactionWrite(
        {
          tableName: resolvedTableName,
          conditionChecks: [admissionFence, coordinatorAdmissionFence],
          putRequests,
        },
        state.run.appId,
      );
    } catch (error) {
      if (!isConditionalCheckFailed(error)) throw error;
      const raced = await readVerifiedRun(sourceRunId);
      if (raced) {
        const winner = await readExisting(raced);
        if (winner) return winner;
      }
      await assertCurrentCoordinatorAuthority();
      await prepareCoordinatorAdmissionFence(
        state.run.appId,
        state.run.revisionId,
      );
      await getLocalApplicationRunCreationFence({
        db,
        tableName: resolvedTableName,
        appId: state.run.appId,
        revisionId: state.run.revisionId,
      });
      if (!raced) throw new ExecutionLedgerConflictError(sourceRunId);
      throw new ExecutionLedgerConflictError(
        sourceRunId,
        'successor authorization lost its atomic first-wins race',
      );
    }

    const [acceptedSource, acceptedTarget] = await Promise.all([
      readVerifiedRun(sourceRunId),
      readVerifiedRun(targetRun.runId),
    ]);
    const acceptedSourceInvocation = acceptedSource?.invocations.get(
      verifiedSourceInvocation.invocationId,
    );
    const acceptedTargetInvocation = acceptedTarget?.invocations.get(
      targetInvocation.invocationId,
    );
    if (
      !acceptedSource ||
      !acceptedTarget ||
      !acceptedSourceInvocation ||
      !acceptedTargetInvocation
    ) {
      throw new ExecutionLedgerProjectionError(
        targetRun.runId,
        'accepted atomic successor handoff is unavailable',
      );
    }
    const acceptedSourceEvent = acceptedSource.events.find(
      (candidate) => candidate.event_id === sourceEvent.event_id,
    );
    if (!acceptedSourceEvent) {
      throw new ExecutionLedgerProjectionError(
        sourceRunId,
        'accepted successor admission event is unavailable',
      );
    }
    const coordinatorAuthority = eventSnapshots(
      acceptedSourceEvent,
      sourceRunId,
    ).coordinatorAuthority;
    return {
      applied: true,
      authorization,
      ...(coordinatorAuthority
        ? {
            coordinatorAuthority,
          }
        : {}),
      sourceRun: cloneJsonObject(
        acceptedSource.run,
        'accepted successor source run',
      ),
      sourceInvocation: cloneJsonObject(
        acceptedSourceInvocation,
        'accepted successor source invocation',
      ),
      targetRun: cloneJsonObject(
        acceptedTarget.run,
        'accepted successor target run',
      ),
      targetInvocation: cloneJsonObject(
        acceptedTargetInvocation,
        'accepted successor target invocation',
      ),
      request: cloneJsonObject(request, 'accepted successor request'),
    };
  }

  /**
   * Atomically cross the sole successor dispatch boundary. The new physical
   * attempt and its one exact effect are born STARTED in one ledger event, so
   * no crash can leave an apparently begun successor without durable effect
   * authority. Only the writer of that event may enter the destination.
   * @param {{runId: string, fencingToken: string, expectedVersion: number, transitionId: string, actor?: {kind: string, id: string}, coordinatorEpoch?: number, observedAt?: number}} options - Exact successor start request.
   * @returns {Promise<{applied: boolean, dispatchAuthorized: boolean, receipt: Record<string, any>, run: Record<string, any>, invocation: Record<string, any>, attempt?: Record<string, any>, effect?: Record<string, any>}>} - Durable atomic start result.
   */
  async function startManagedEffectSuccessor(options) {
    const value = cloneBoundedJsonObject(
      options,
      EXECUTION_LEDGER_MAX_REFERENCED_PAYLOAD_BYTES,
      'startManagedEffectSuccessor',
    );
    const common = normalizeTransitionOptions(
      value,
      [
        'runId',
        'fencingToken',
        'expectedVersion',
        'transitionId',
        'actor',
        'coordinatorEpoch',
        'observedAt',
      ],
      'startManagedEffectSuccessor',
      now,
    );
    assertCurrentAssignmentEpoch(
      common.coordinatorEpoch,
      'startManagedEffectSuccessor',
    );
    const fencingToken = assertOpaqueId(
      value.fencingToken,
      'startManagedEffectSuccessor.fencingToken',
    );
    const state = await readVerifiedRun(common.runId);
    if (!state) throw new ExecutionLedgerNotFoundError(common.runId);
    const { authorization, invocation } =
      getManagedEffectSuccessorInvocation(state);
    const payloadReader = createLedgerPayloadReader(payloadStore, common.runId);
    const requestEnvelope = await payloadReader.readActivityRequest(
      invocation.requestRef,
    );
    const targetInput = normalizeManagedEffectSuccessorRunInput(
      requestEnvelope.input,
      'startManagedEffectSuccessor target input',
    );
    let derivedAuthorization;
    try {
      derivedAuthorization = assertManagedEffectSuccessorAuthorizationDerived({
        appId: state.run.appId,
        revisionId: state.run.revisionId,
        request: targetInput.request,
        authorization,
      });
    } catch {
      throw new ExecutionLedgerProjectionError(
        common.runId,
        'managed-effect successor authorization derivation mismatch',
      );
    }
    if (
      targetInput.effectId !== authorization.target.effectId ||
      !hasSameCanonicalJson(derivedAuthorization, authorization) ||
      Object.keys(requestEnvelope.callerMetadata).length !== 0
    ) {
      throw new ExecutionLedgerProjectionError(
        common.runId,
        'managed-effect successor target request is unavailable',
      );
    }
    if (
      !effectVerifierRegistry.has(
        effectVerifierKey(authorization.contract.verifier),
      )
    ) {
      throw new ExecutionLedgerProjectionError(
        common.runId,
        'managed-effect successor verifier is unavailable',
      );
    }
    if (invocation.status === InvocationStatus.RUNNABLE) {
      assertNewManagedEffectText(targetInput.request);
    }
    const requestRef = await putVerifiedPayload(payloadStore, {
      value: targetInput.request,
      payloadSchema: MANAGED_EFFECT_REQUEST_PAYLOAD_SCHEMA,
      label: 'startManagedEffectSuccessor.requestRef',
    });
    const generation = 1;
    const attemptId = createAttemptId(
      common.runId,
      invocation.invocationId,
      generation,
    );
    const requestDigest = createTransitionRequestDigest(
      'effect-successor-started',
      {
        runId: common.runId,
        invocationId: invocation.invocationId,
        attemptId,
        fencingToken,
        generation,
        expectedVersion: common.expectedVersion,
        transitionId: common.transitionId,
        effectId: authorization.target.effectId,
        destinationEffectId: authorization.target.destinationEffectId,
        requestRef,
        adapter: authorization.contract.adapter,
        destination: authorization.contract.destination,
        verifier: authorization.contract.verifier,
        requestedReplayProperties:
          targetInput.request.requestedReplayProperties,
        substantiatedReplayProperties:
          authorization.contract.substantiatedReplayProperties,
        actor: common.actor,
        coordinatorEpoch: common.coordinatorEpoch,
      },
    );
    const existing = assertMatchingReceipt(
      state,
      await getTransitionReceipt(
        db,
        resolvedTableName,
        common.runId,
        common.transitionId,
      ),
      requestDigest,
    );
    if (existing) {
      if (
        existing.type !== 'effect-successor-started' ||
        existing.invocation_id !== invocation.invocationId ||
        existing.attempt_id !== attemptId ||
        existing.effect_id !== authorization.target.effectId
      ) {
        throw new ExecutionLedgerTransitionConflictError(
          common.runId,
          common.transitionId,
        );
      }
      return {
        ...(await existingTransitionResult(state, existing)),
        dispatchAuthorized: false,
      };
    }
    if (state.head.version !== common.expectedVersion) {
      throw new ExecutionLedgerConflictError(common.runId, 'stale run version');
    }
    if (
      state.run.status !== RunStatus.RUNNING ||
      invocation.status !== InvocationStatus.RUNNABLE ||
      invocation.generation !== 0 ||
      [...state.attempts.values()].some(
        (attempt) => attempt.invocationId === invocation.invocationId,
      ) ||
      [...state.effects.values()].some(
        (effect) => effect.invocationId === invocation.invocationId,
      )
    ) {
      throw new ExecutionLedgerConflictError(
        common.runId,
        'managed-effect successor is not runnable for atomic start',
      );
    }
    const sequence = state.head.sequence + 1;
    const nextRun = {
      ...cloneJsonObject(state.run, 'current successor run'),
      version: state.run.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
    };
    const nextInvocation = /** @type {Record<string, any>} */ ({
      ...cloneJsonObject(invocation, 'current successor invocation'),
      status: InvocationStatus.RUNNING,
      generation,
      version: invocation.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
    });
    const nextAttempt = {
      schemaVersion: EXECUTION_LEDGER_SCHEMA_VERSION,
      runId: common.runId,
      invocationId: invocation.invocationId,
      attemptId,
      appId: state.run.appId,
      revisionId: state.run.revisionId,
      activityId: invocation.activityId,
      status: AttemptStatus.STARTED,
      generation,
      version: 1,
      coordinatorEpoch: common.coordinatorEpoch,
      fencingToken,
      claimedAt: common.observedAt,
      startedAt: common.observedAt,
      updatedAt: common.observedAt,
      lastSequence: sequence,
    };
    const nextEffect = {
      schemaVersion: EXECUTION_LEDGER_SCHEMA_VERSION,
      runId: common.runId,
      invocationId: invocation.invocationId,
      effectId: authorization.target.effectId,
      appId: state.run.appId,
      revisionId: state.run.revisionId,
      activityId: invocation.activityId,
      destinationEffectId: authorization.target.destinationEffectId,
      adapter: authorization.contract.adapter,
      destination: authorization.contract.destination,
      verifier: authorization.contract.verifier,
      requestRef,
      requestedReplayProperties: targetInput.request.requestedReplayProperties,
      substantiatedReplayProperties:
        authorization.contract.substantiatedReplayProperties,
      requestedBy: {
        attemptId,
        generation,
        coordinatorEpoch: common.coordinatorEpoch,
        fencingToken,
        protocolSequence: 1,
      },
      status: EffectStatus.STARTED,
      version: 1,
      lastSequence: sequence,
      createdAt: common.observedAt,
      updatedAt: common.observedAt,
      startedBy: {
        attemptId,
        generation,
        coordinatorEpoch: common.coordinatorEpoch,
        fencingToken,
      },
    };
    try {
      assertManagedEffectSuccessorPlannedRequest({
        run: state.run,
        invocation,
        effect: nextEffect,
        request: targetInput.request,
        priorEffects: [...state.effects.values()],
      });
      assertStoppedAttemptClosureFits({
        run: nextRun,
        invocation: nextInvocation,
        attempt: nextAttempt,
        effects: [nextEffect],
        label: 'startManagedEffectSuccessor',
      });
    } catch {
      throw new ExecutionLedgerConflictError(
        common.runId,
        'managed-effect successor start violates its finite effect plan',
      );
    }
    const event = createEventRecord(
      common.runId,
      sequence,
      common.transitionId,
      requestDigest,
      'effect-successor-started',
      common.observedAt,
      common.actor,
      {
        coordinatorEpoch: common.coordinatorEpoch,
        invocationGeneration: generation,
      },
      {
        run: nextRun,
        invocation: nextInvocation,
        attempt: nextAttempt,
        effect: nextEffect,
      },
    );
    const result = await appendOrReplay({
      state,
      runId: common.runId,
      transitionId: common.transitionId,
      requestDigest,
      event,
      nextRun,
      nextInvocation,
      nextAttempt,
      nextEffect,
    });
    return {
      ...result,
      dispatchAuthorized:
        result.applied === true &&
        result.run.status === RunStatus.RUNNING &&
        result.invocation.status === InvocationStatus.RUNNING &&
        result.attempt?.status === AttemptStatus.STARTED &&
        result.effect?.status === EffectStatus.STARTED &&
        result.attempt.attemptId === attemptId &&
        result.effect.effectId === authorization.target.effectId,
    };
  }

  /**
   * Atomically close a started successor effect and its enclosing effect-only
   * attempt. The destination outcome, framework transcript, effect terminal,
   * attempt terminal, invocation terminal, and run terminal become visible in
   * one transaction; no post-effect gap remains for a crash to strand.
   * @param {{runId: string, fencingToken: string, generation: number, expectedVersion: number, expectedEffectVersion: number, transitionId: string, outcome: Record<string, any>, actor?: {kind: string, id: string}, coordinatorEpoch?: number, observedAt?: number}} options - Verified successor outcome request.
   * @returns {Promise<{applied: boolean, receipt: Record<string, any>, run: Record<string, any>, invocation: Record<string, any>, attempt?: Record<string, any>, effect?: Record<string, any>}>} - Durable aggregate terminal result.
   */
  async function commitManagedEffectSuccessorOutcome(options) {
    const value = cloneBoundedJsonObject(
      options,
      EXECUTION_LEDGER_MAX_REFERENCED_PAYLOAD_BYTES,
      'commitManagedEffectSuccessorOutcome',
    );
    const common = normalizeTransitionOptions(
      value,
      [
        'runId',
        'fencingToken',
        'generation',
        'expectedVersion',
        'expectedEffectVersion',
        'transitionId',
        'outcome',
        'actor',
        'coordinatorEpoch',
        'observedAt',
      ],
      'commitManagedEffectSuccessorOutcome',
      now,
    );
    const fencingToken = assertOpaqueId(
      value.fencingToken,
      'commitManagedEffectSuccessorOutcome.fencingToken',
    );
    const generation = assertPositiveSafeInteger(
      value.generation,
      'commitManagedEffectSuccessorOutcome.generation',
    );
    const expectedEffectVersion = assertPositiveSafeInteger(
      value.expectedEffectVersion,
      'commitManagedEffectSuccessorOutcome.expectedEffectVersion',
    );
    const rawOutcome = cloneBoundedJsonObject(
      value.outcome,
      EXECUTION_LEDGER_MAX_REFERENCED_PAYLOAD_BYTES,
      'commitManagedEffectSuccessorOutcome.outcome',
    );
    const state = await readVerifiedRun(common.runId);
    if (!state) throw new ExecutionLedgerNotFoundError(common.runId);
    const { authorization, invocation } =
      getManagedEffectSuccessorInvocation(state);
    const effect = state.effects.get(
      effectMapKey(invocation.invocationId, authorization.target.effectId),
    );
    const attempt = effect
      ? state.attempts.get(
          attemptMapKey(invocation.invocationId, effect.requestedBy.attemptId),
        )
      : undefined;
    if (!effect || !attempt) {
      throw new ExecutionLedgerConflictError(
        common.runId,
        'managed-effect successor has no started effect to close',
      );
    }
    const payloadReader = createLedgerPayloadReader(payloadStore, common.runId);
    const request = await payloadReader.readManagedEffectRequest(
      effect.requestRef,
    );
    const outcome = normalizeManagedEffectOutcome(
      {
        destinationEffectId: effect.destinationEffectId,
        adapter: effect.adapter,
        destination: effect.destination,
        verifier: effect.verifier,
        ok: rawOutcome.ok,
        ...(rawOutcome.ok === true
          ? { result: rawOutcome.result }
          : { error: rawOutcome.error }),
        substantiatedReplayProperties: effect.substantiatedReplayProperties,
        evidence: rawOutcome.evidence,
      },
      'commitManagedEffectSuccessorOutcome.outcome',
    );
    verifyManagedEffectOutcome(
      effectVerifierRegistry,
      effect,
      request,
      outcome,
      'commitManagedEffectSuccessorOutcome.outcome',
    );
    const outcomeRef = await putVerifiedPayload(payloadStore, {
      value: outcome,
      payloadSchema: MANAGED_EFFECT_OUTCOME_PAYLOAD_SCHEMA,
      label: 'commitManagedEffectSuccessorOutcome.outcomeRef',
    });
    const start = await createLedgerAttemptStart(
      state.run,
      invocation,
      attempt,
      payloadReader,
    );
    const terminalEvidence = createManagedEffectSuccessorTerminalEvidence({
      start,
      attempt,
      effect,
      request,
      outcome,
    });
    const evidenceRef = await putVerifiedPayload(payloadStore, {
      value: terminalEvidence.evidence,
      payloadSchema: ACTIVITY_EVIDENCE_PAYLOAD_SCHEMA,
      label: 'commitManagedEffectSuccessorOutcome.evidenceRef',
    });
    const successorTerminalRequestDigest = createTransitionRequestDigest(
      'effect-successor-terminal',
      {
        runId: common.runId,
        invocationId: invocation.invocationId,
        attemptId: attempt.attemptId,
        fencingToken,
        generation,
        expectedVersion: common.expectedVersion,
        expectedEffectVersion,
        transitionId: common.transitionId,
        effectId: effect.effectId,
        outcomeRef,
        evidenceRef,
        terminal: createTerminalSummary(terminalEvidence.terminal),
        actor: common.actor,
        coordinatorEpoch: common.coordinatorEpoch,
      },
    );
    const existing = assertMatchingReceipt(
      state,
      await getTransitionReceipt(
        db,
        resolvedTableName,
        common.runId,
        common.transitionId,
      ),
      successorTerminalRequestDigest,
    );
    if (existing) {
      if (
        existing.type !== 'effect-successor-terminal' ||
        existing.invocation_id !== invocation.invocationId ||
        existing.attempt_id !== attempt.attemptId ||
        existing.effect_id !== effect.effectId
      ) {
        throw new ExecutionLedgerTransitionConflictError(
          common.runId,
          common.transitionId,
        );
      }
      return await existingTransitionResult(state, existing);
    }
    if (state.head.version !== common.expectedVersion) {
      throw new ExecutionLedgerConflictError(common.runId, 'stale run version');
    }
    if (
      state.run.status !== RunStatus.RUNNING ||
      invocation.status !== InvocationStatus.RUNNING ||
      invocation.generation !== generation ||
      attempt.status !== AttemptStatus.STARTED ||
      effect.status !== EffectStatus.STARTED ||
      effect.version !== expectedEffectVersion ||
      effect.effectId !== authorization.target.effectId ||
      effect.destinationEffectId !== authorization.target.destinationEffectId
    ) {
      throw new ExecutionLedgerConflictError(
        common.runId,
        'managed-effect successor is not started for terminal closure',
      );
    }
    assertCurrentAttemptFence(
      attempt,
      { coordinatorEpoch: common.coordinatorEpoch, fencingToken, generation },
      common.runId,
    );
    const sequence = state.head.sequence + 1;
    const terminal = createTerminalSummary(terminalEvidence.terminal);
    const statuses = statusesForTerminal(terminalEvidence.terminal);
    const nextRun = {
      ...cloneJsonObject(state.run, 'current successor run'),
      status: statuses.run,
      version: state.run.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
    };
    const nextInvocation = {
      ...cloneJsonObject(invocation, 'current successor invocation'),
      status: statuses.invocation,
      terminal,
      version: invocation.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
    };
    const nextAttempt = {
      ...cloneJsonObject(attempt, 'current successor attempt'),
      status: statuses.attempt,
      terminal,
      evidenceRef,
      version: attempt.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
    };
    const nextEffect = /** @type {Record<string, any>} */ ({
      ...cloneJsonObject(effect, 'current successor effect'),
      status: outcome.ok ? EffectStatus.COMPLETED : EffectStatus.FAILED,
      terminal: { ok: outcome.ok },
      outcomeRef,
      version: effect.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
    });
    const event = createEventRecord(
      common.runId,
      sequence,
      common.transitionId,
      successorTerminalRequestDigest,
      'effect-successor-terminal',
      common.observedAt,
      common.actor,
      {
        coordinatorEpoch: common.coordinatorEpoch,
        invocationGeneration: generation,
      },
      {
        run: nextRun,
        invocation: nextInvocation,
        attempt: nextAttempt,
        effect: nextEffect,
      },
    );
    return await appendOrReplay({
      state,
      runId: common.runId,
      transitionId: common.transitionId,
      requestDigest: successorTerminalRequestDigest,
      event,
      nextRun,
      nextInvocation,
      nextAttempt,
      currentAttempt: attempt,
      nextEffect,
      currentEffect: effect,
    });
  }

  /**
   * Conservatively stop a successor after its atomic STARTED boundary. This
   * never retries or replays the adapter: it records the exact physical
   * attempt and its one effect as uncertain so destination truth can decide
   * the target's later terminal state.
   * @param {{runId: string, fencingToken: string, generation: number, expectedVersion: number, expectedEffectVersion: number, transitionId: string, reason: Record<string, any>, actor?: {kind: string, id: string}, coordinatorEpoch?: number, observedAt?: number}} options - Exact successor interruption request.
   * @returns {Promise<{applied: boolean, receipt: Record<string, any>, run: Record<string, any>, invocation: Record<string, any>, attempt?: Record<string, any>, effect?: Record<string, any>}>} - Durable blocked target state.
   */
  async function interruptManagedEffectSuccessor(options) {
    const value = cloneBoundedJsonObject(
      options,
      EXECUTION_LEDGER_MAX_EVENT_PAYLOAD_BYTES,
      'interruptManagedEffectSuccessor',
    );
    const common = normalizeTransitionOptions(
      value,
      [
        'runId',
        'fencingToken',
        'generation',
        'expectedVersion',
        'expectedEffectVersion',
        'transitionId',
        'reason',
        'actor',
        'coordinatorEpoch',
        'observedAt',
      ],
      'interruptManagedEffectSuccessor',
      now,
    );
    const fencingToken = assertOpaqueId(
      value.fencingToken,
      'interruptManagedEffectSuccessor.fencingToken',
    );
    const generation = assertPositiveSafeInteger(
      value.generation,
      'interruptManagedEffectSuccessor.generation',
    );
    const expectedEffectVersion = assertPositiveSafeInteger(
      value.expectedEffectVersion,
      'interruptManagedEffectSuccessor.expectedEffectVersion',
    );
    const reason = cloneInlinePayload(
      value.reason,
      'interruptManagedEffectSuccessor.reason',
    );
    const state = await readVerifiedRun(common.runId);
    if (!state) throw new ExecutionLedgerNotFoundError(common.runId);
    const { authorization, invocation } =
      getManagedEffectSuccessorInvocation(state);
    const effect = state.effects.get(
      effectMapKey(invocation.invocationId, authorization.target.effectId),
    );
    const attempt = effect
      ? state.attempts.get(
          attemptMapKey(invocation.invocationId, effect.requestedBy.attemptId),
        )
      : undefined;
    if (!effect || !attempt) {
      throw new ExecutionLedgerConflictError(
        common.runId,
        'managed-effect successor has no started effect to interrupt',
      );
    }
    const requestDigest = createTransitionRequestDigest(
      'effect-successor-interrupted',
      {
        runId: common.runId,
        invocationId: invocation.invocationId,
        attemptId: attempt.attemptId,
        fencingToken,
        generation,
        expectedVersion: common.expectedVersion,
        expectedEffectVersion,
        transitionId: common.transitionId,
        effectId: effect.effectId,
        reason,
        actor: common.actor,
        coordinatorEpoch: common.coordinatorEpoch,
      },
    );
    const existing = assertMatchingReceipt(
      state,
      await getTransitionReceipt(
        db,
        resolvedTableName,
        common.runId,
        common.transitionId,
      ),
      requestDigest,
    );
    if (existing) {
      if (
        existing.type !== 'effect-successor-interrupted' ||
        existing.invocation_id !== invocation.invocationId ||
        existing.attempt_id !== attempt.attemptId ||
        existing.effect_id !== effect.effectId
      ) {
        throw new ExecutionLedgerTransitionConflictError(
          common.runId,
          common.transitionId,
        );
      }
      return await existingTransitionResult(state, existing);
    }
    if (state.head.version !== common.expectedVersion) {
      throw new ExecutionLedgerConflictError(common.runId, 'stale run version');
    }
    if (
      state.run.status !== RunStatus.RUNNING ||
      invocation.status !== InvocationStatus.RUNNING ||
      invocation.generation !== generation ||
      attempt.status !== AttemptStatus.STARTED ||
      effect.status !== EffectStatus.STARTED ||
      effect.version !== expectedEffectVersion ||
      effect.effectId !== authorization.target.effectId ||
      effect.destinationEffectId !== authorization.target.destinationEffectId
    ) {
      throw new ExecutionLedgerConflictError(
        common.runId,
        'managed-effect successor is not started for interruption',
      );
    }
    assertCurrentAttemptFence(
      attempt,
      { coordinatorEpoch: common.coordinatorEpoch, fencingToken, generation },
      common.runId,
    );
    const sequence = state.head.sequence + 1;
    const nextRun = {
      ...cloneJsonObject(state.run, 'current successor run'),
      status: RunStatus.BLOCKED,
      version: state.run.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
    };
    const nextInvocation = {
      ...cloneJsonObject(invocation, 'current successor invocation'),
      status: InvocationStatus.UNCERTAIN,
      uncertainty: reason,
      version: invocation.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
    };
    const nextAttempt = {
      ...cloneJsonObject(attempt, 'current successor attempt'),
      status: AttemptStatus.ABANDONED,
      abandonment: reason,
      version: attempt.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
    };
    const nextEffect = {
      ...cloneJsonObject(effect, 'current successor effect'),
      status: EffectStatus.UNCERTAIN,
      uncertainty: reason,
      version: effect.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
    };
    const event = createEventRecord(
      common.runId,
      sequence,
      common.transitionId,
      requestDigest,
      'effect-successor-interrupted',
      common.observedAt,
      common.actor,
      {
        coordinatorEpoch: common.coordinatorEpoch,
        invocationGeneration: generation,
      },
      {
        run: nextRun,
        invocation: nextInvocation,
        attempt: nextAttempt,
        effect: nextEffect,
      },
    );
    return await appendOrReplay({
      state,
      runId: common.runId,
      transitionId: common.transitionId,
      requestDigest,
      event,
      nextRun,
      nextInvocation,
      nextAttempt,
      currentAttempt: attempt,
      nextEffect,
      currentEffect: effect,
    });
  }

  /**
   * Resolve one interrupted successor from immutable destination evidence.
   * Positive evidence closes the target successfully or failed; a permanent
   * negative proof closes it FAILED with NOT_APPLIED preserved on the effect.
   * The original abandoned physical attempt remains byte-identical.
   * @param {{runId: string, fencingToken: string, generation: number, expectedVersion: number, expectedEffectVersion: number, uncertaintyEventId: string, uncertaintySequence: number, transitionId: string, reconciliationId: string, reason: Record<string, any>, resolution: {kind: 'outcome', outcome: Record<string, any>} | {kind: 'not-applied', verifier: {kind: string, version: number}, evidence: Record<string, any>}, actor?: {kind: string, id: string}, coordinatorEpoch?: number, observedAt?: number}} options - Exact successor reconciliation request.
   * @returns {Promise<{applied: boolean, receipt: Record<string, any>, run: Record<string, any>, invocation: Record<string, any>, attempt?: Record<string, any>, effect?: Record<string, any>}>} - Durable target terminal state.
   */
  async function reconcileManagedEffectSuccessor(options) {
    const value = cloneBoundedJsonObject(
      options,
      EXECUTION_LEDGER_MAX_REFERENCED_PAYLOAD_BYTES,
      'reconcileManagedEffectSuccessor',
    );
    const common = normalizeTransitionOptions(
      value,
      [
        'runId',
        'fencingToken',
        'generation',
        'expectedVersion',
        'expectedEffectVersion',
        'uncertaintyEventId',
        'uncertaintySequence',
        'transitionId',
        'reconciliationId',
        'reason',
        'resolution',
        'actor',
        'coordinatorEpoch',
        'observedAt',
      ],
      'reconcileManagedEffectSuccessor',
      now,
    );
    const fencingToken = assertOpaqueId(
      value.fencingToken,
      'reconcileManagedEffectSuccessor.fencingToken',
    );
    const generation = assertPositiveSafeInteger(
      value.generation,
      'reconcileManagedEffectSuccessor.generation',
    );
    const expectedEffectVersion = assertPositiveSafeInteger(
      value.expectedEffectVersion,
      'reconcileManagedEffectSuccessor.expectedEffectVersion',
    );
    const uncertaintyEventId = assertOpaqueId(
      value.uncertaintyEventId,
      'reconcileManagedEffectSuccessor.uncertaintyEventId',
    );
    const uncertaintySequence = assertPositiveSafeInteger(
      value.uncertaintySequence,
      'reconcileManagedEffectSuccessor.uncertaintySequence',
    );
    const reconciliationId = assertOpaqueId(
      value.reconciliationId,
      'reconcileManagedEffectSuccessor.reconciliationId',
    );
    const reason = cloneInlinePayload(
      value.reason,
      'reconcileManagedEffectSuccessor.reason',
    );
    const resolution = cloneBoundedJsonObject(
      value.resolution,
      EXECUTION_LEDGER_MAX_REFERENCED_PAYLOAD_BYTES,
      'reconcileManagedEffectSuccessor.resolution',
    );
    if (resolution.kind === 'outcome') {
      assertExactKeys(
        resolution,
        ['kind', 'outcome'],
        'reconcileManagedEffectSuccessor.resolution',
      );
    } else if (resolution.kind === 'not-applied') {
      assertExactKeys(
        resolution,
        ['kind', 'verifier', 'evidence'],
        'reconcileManagedEffectSuccessor.resolution',
      );
    } else {
      throw new TypeError(
        'reconcileManagedEffectSuccessor.resolution.kind is not supported.',
      );
    }
    const state = await readVerifiedRun(common.runId);
    if (!state) throw new ExecutionLedgerNotFoundError(common.runId);
    const { authorization, invocation } =
      getManagedEffectSuccessorInvocation(state);
    const effect = state.effects.get(
      effectMapKey(invocation.invocationId, authorization.target.effectId),
    );
    const attempt = effect
      ? state.attempts.get(
          attemptMapKey(invocation.invocationId, effect.requestedBy.attemptId),
        )
      : undefined;
    if (!effect || !attempt) {
      throw new ExecutionLedgerConflictError(
        common.runId,
        'managed-effect successor has no interrupted effect to reconcile',
      );
    }
    const payloadReader = createLedgerPayloadReader(payloadStore, common.runId);
    const request = await payloadReader.readManagedEffectRequest(
      effect.requestRef,
    );
    /** @type {ReturnType<typeof normalizeManagedEffectOutcome> | undefined} */
    let outcome;
    /** @type {Record<string, any> | undefined} */
    let negativeEvidence;
    /** @type {{kind: string, version: number}} */
    let verifier;
    /** @type {string} */
    let resolutionStatus;
    if (resolution.kind === 'outcome') {
      if (resolution.outcome?.ok === true) {
        assertExactKeys(
          resolution.outcome,
          ['ok', 'result', 'evidence'],
          'reconcileManagedEffectSuccessor.resolution.outcome',
        );
      } else if (resolution.outcome?.ok === false) {
        assertExactKeys(
          resolution.outcome,
          ['ok', 'error', 'evidence'],
          'reconcileManagedEffectSuccessor.resolution.outcome',
        );
      } else {
        throw new TypeError(
          'reconcileManagedEffectSuccessor.resolution.outcome.ok must be a boolean.',
        );
      }
      outcome = normalizeManagedEffectOutcome(
        {
          destinationEffectId: effect.destinationEffectId,
          adapter: effect.adapter,
          destination: effect.destination,
          verifier: effect.verifier,
          ok: resolution.outcome.ok,
          ...(resolution.outcome.ok
            ? { result: resolution.outcome.result }
            : { error: resolution.outcome.error }),
          substantiatedReplayProperties: effect.substantiatedReplayProperties,
          evidence: resolution.outcome.evidence,
        },
        'reconcileManagedEffectSuccessor.resolution.outcome',
      );
      verifyManagedEffectOutcome(
        effectVerifierRegistry,
        effect,
        request,
        outcome,
        'reconcileManagedEffectSuccessor.resolution.outcome',
      );
      verifier = cloneInlinePayload(
        effect.verifier,
        'reconcileManagedEffectSuccessor outcome verifier',
      );
      resolutionStatus = outcome.ok
        ? EffectStatus.COMPLETED
        : EffectStatus.FAILED;
    } else {
      verifier = normalizeEffectVerifierDescriptor(
        resolution.verifier,
        'reconcileManagedEffectSuccessor.resolution.verifier',
      );
      negativeEvidence = cloneReferencedPayloadObject(
        resolution.evidence,
        'reconcileManagedEffectSuccessor.resolution.evidence',
      );
      verifyManagedEffectReconciliationEvidence(
        effectVerifierRegistry,
        effect,
        request,
        verifier,
        negativeEvidence,
        'reconcileManagedEffectSuccessor.resolution.evidence',
      );
      resolutionStatus = EffectStatus.NOT_APPLIED;
    }
    const evidenceRef = await putVerifiedPayload(payloadStore, {
      value: negativeEvidence || outcome,
      payloadSchema:
        resolutionStatus === EffectStatus.NOT_APPLIED
          ? MANAGED_EFFECT_RECONCILIATION_EVIDENCE_PAYLOAD_SCHEMA
          : MANAGED_EFFECT_OUTCOME_PAYLOAD_SCHEMA,
      label: 'reconcileManagedEffectSuccessor.evidenceRef',
    });
    const terminal = {
      type:
        resolutionStatus === EffectStatus.COMPLETED ? 'completed' : 'failed',
      attemptId: attempt.attemptId,
    };
    const requestDigest = createTransitionRequestDigest(
      'effect-successor-reconciled',
      {
        runId: common.runId,
        invocationId: invocation.invocationId,
        attemptId: attempt.attemptId,
        effectId: effect.effectId,
        fencingToken,
        generation,
        expectedVersion: common.expectedVersion,
        expectedEffectVersion,
        transitionId: common.transitionId,
        reconciliationId,
        uncertaintyEventId,
        uncertaintySequence,
        verifier,
        evidenceRef,
        resolutionStatus,
        terminal,
        reason,
        actor: common.actor,
        coordinatorEpoch: common.coordinatorEpoch,
      },
    );
    const existing = assertMatchingReceipt(
      state,
      await getTransitionReceipt(
        db,
        resolvedTableName,
        common.runId,
        common.transitionId,
      ),
      requestDigest,
    );
    if (existing) {
      if (
        existing.type !== 'effect-successor-reconciled' ||
        existing.invocation_id !== invocation.invocationId ||
        existing.attempt_id !== attempt.attemptId ||
        existing.effect_id !== effect.effectId
      ) {
        throw new ExecutionLedgerTransitionConflictError(
          common.runId,
          common.transitionId,
        );
      }
      return await existingTransitionResult(state, existing);
    }
    if (state.head.version !== common.expectedVersion) {
      throw new ExecutionLedgerConflictError(common.runId, 'stale run version');
    }
    const uncertaintyEvent = state.events[uncertaintySequence - 1];
    const reconciliationLink = {
      invocationId: invocation.invocationId,
      attemptId: attempt.attemptId,
      effectId: effect.effectId,
      generation,
      coordinatorEpoch: common.coordinatorEpoch,
      fencingToken,
      uncertaintyEventId,
      uncertaintySequence,
    };
    if (
      state.run.status !== RunStatus.BLOCKED ||
      invocation.status !== InvocationStatus.UNCERTAIN ||
      invocation.generation !== generation ||
      attempt.status !== AttemptStatus.ABANDONED ||
      effect.status !== EffectStatus.UNCERTAIN ||
      effect.version !== expectedEffectVersion ||
      effect.effectId !== authorization.target.effectId ||
      effect.destinationEffectId !== authorization.target.destinationEffectId ||
      !hasExactEffectUncertaintyEventLink({
        run: state.run,
        invocation,
        attempt,
        effect,
        reconciliation: reconciliationLink,
        uncertaintyEvent,
        runId: common.runId,
      })
    ) {
      throw new ExecutionLedgerConflictError(
        common.runId,
        'managed-effect successor is not the retained interrupted effect',
      );
    }
    assertCurrentAttemptFence(
      attempt,
      { coordinatorEpoch: common.coordinatorEpoch, fencingToken, generation },
      common.runId,
    );
    const reconciliation = {
      reconciliationId,
      ...reconciliationLink,
      verifier,
      evidenceRef,
      resolutionStatus,
      reason,
    };
    const sequence = state.head.sequence + 1;
    const nextRun = {
      ...cloneJsonObject(state.run, 'current successor run'),
      status:
        resolutionStatus === EffectStatus.COMPLETED
          ? RunStatus.COMPLETED
          : RunStatus.FAILED,
      version: state.run.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
    };
    const nextInvocation = /** @type {Record<string, any>} */ ({
      ...cloneJsonObject(invocation, 'current successor invocation'),
      status:
        resolutionStatus === EffectStatus.COMPLETED
          ? InvocationStatus.COMPLETED
          : InvocationStatus.FAILED,
      terminal,
      version: invocation.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
    });
    delete nextInvocation.uncertainty;
    const nextEffect = /** @type {Record<string, any>} */ ({
      ...cloneJsonObject(effect, 'current successor effect'),
      status: resolutionStatus,
      reconciliation,
      version: effect.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
    });
    delete nextEffect.uncertainty;
    if (outcome) {
      nextEffect.terminal = { ok: outcome.ok };
      nextEffect.outcomeRef = evidenceRef;
    }
    const event = createEventRecord(
      common.runId,
      sequence,
      common.transitionId,
      requestDigest,
      'effect-successor-reconciled',
      common.observedAt,
      common.actor,
      {
        coordinatorEpoch: common.coordinatorEpoch,
        invocationGeneration: generation,
      },
      {
        run: nextRun,
        invocation: nextInvocation,
        effect: nextEffect,
        reconciliation,
      },
    );
    return await appendOrReplay({
      state,
      runId: common.runId,
      transitionId: common.transitionId,
      requestDigest,
      event,
      nextRun,
      nextInvocation,
      nextEffect,
      currentEffect: effect,
    });
  }

  /**
   * @param {{state: Record<string, any>, runId: string, transitionId: string, requestDigest: string, event: Record<string, any>, nextRun: Record<string, any>, nextInvocation: Record<string, any>, nextAdditionalInvocation?: Record<string, any>, nextAdditionalTimer?: Record<string, any>, nextAdditionalSignalWait?: Record<string, any>, nextTimer?: Record<string, any>, currentTimer?: Record<string, any>, nextSignalWait?: Record<string, any>, currentSignalWait?: Record<string, any>, nextSignalDelivery?: Record<string, any>, signalDeliveryIdentityRecord?: Record<string, any>, nextWorkflowCursor?: Record<string, any>, nextAttempt?: Record<string, any>, currentAttempt?: Record<string, any>, nextEffect?: Record<string, any>, currentEffect?: Record<string, any>, effectTransitions?: Array<{currentEffect?: Record<string, any>, nextEffect: Record<string, any>}>, resultEffectIds?: string[]}} input - Fully validated existing-run transition.
   * @returns {Promise<{applied: boolean, receipt: Record<string, any>, run: Record<string, any>, invocation: Record<string, any>, attempt?: Record<string, any>, effect?: Record<string, any>}>} - Accepted or idempotently replayed transition.
   */
  async function appendOrReplay(input) {
    const existing = assertMatchingReceipt(
      input.state,
      await getTransitionReceipt(
        db,
        resolvedTableName,
        input.runId,
        input.transitionId,
      ),
      input.requestDigest,
    );
    if (existing) {
      return await existingTransitionResult(
        input.state,
        existing,
        input.resultEffectIds,
      );
    }

    try {
      await appendTransition(input);
    } catch (error) {
      if (!isConditionalCheckFailed(error)) throw error;
      const raced = await readVerifiedRun(input.runId);
      if (!raced) {
        await assertCurrentCoordinatorAuthority();
        throw new ExecutionLedgerConflictError(input.runId);
      }
      const receipt = await getTransitionReceipt(
        db,
        resolvedTableName,
        input.runId,
        input.transitionId,
      );
      if (receipt) {
        assertMatchingReceipt(raced, receipt, input.requestDigest);
        return await existingTransitionResult(
          raced,
          receipt,
          input.resultEffectIds,
        );
      }
      await assertCurrentCoordinatorAuthority();
      throw new ExecutionLedgerConflictError(
        input.runId,
        raced.head.version > input.state.head.version
          ? 'stale run version'
          : undefined,
      );
    }

    const next = await readVerifiedRun(
      input.runId,
      undefined,
      COMMITTED_RUN_READ_MAX_ATTEMPTS,
    );
    if (!next) {
      throw new ExecutionLedgerProjectionError(
        input.runId,
        'accepted run disappeared',
      );
    }
    const receipt = await getTransitionReceipt(
      db,
      resolvedTableName,
      input.runId,
      input.transitionId,
    );
    if (!receipt) {
      throw new ExecutionLedgerProjectionError(
        input.runId,
        'accepted transition receipt missing',
      );
    }
    const attempt =
      typeof receipt.invocation_id === 'string' &&
      typeof receipt.attempt_id === 'string'
        ? next.attempts.get(
            attemptMapKey(receipt.invocation_id, receipt.attempt_id),
          )
        : undefined;
    const effect =
      typeof receipt.invocation_id === 'string' &&
      typeof receipt.effect_id === 'string'
        ? next.effects.get(
            effectMapKey(receipt.invocation_id, receipt.effect_id),
          )
        : undefined;
    const effects = input.resultEffectIds
      ? input.resultEffectIds.map((effectId) => {
          const item = next.effects.get(
            effectMapKey(receipt.invocation_id, effectId),
          );
          if (!item) {
            throw new ExecutionLedgerProjectionError(
              input.runId,
              'compound transition effect is unavailable',
            );
          }
          return item;
        })
      : undefined;
    return transitionResult(
      next,
      attempt,
      /** @type {Record<string, any>} */ (receipt),
      true,
      effect,
      effects,
    );
  }

  /**
   * Persist the one first-wins cancellation request for a manual run. Work
   * that has not crossed STARTED becomes durably cancelled immediately. A
   * begun attempt retains RUNNING state until its full protocol evidence wins
   * a later terminal race; already uncertain work remains a reconciliation
   * concern and is never relabelled by this API.
   * @param {{runId: string, invocationId: string, expectedVersion: number, expectedGeneration: number, transitionId: string, requestId: string, reason: {code: string, name: string, message: string, details: Record<string, any>}, attemptId?: string, fencingToken?: string, actor?: {kind: string, id: string}, coordinatorEpoch?: number, observedAt?: number}} options - Durable cancellation request.
   * @returns {Promise<ManualCancellationResult>} - Accepted request or explicit authoritative no-mutation state.
   */
  async function requestManualRunCancellation(options) {
    const value = cloneBoundedJsonObject(
      options,
      EXECUTION_LEDGER_MAX_EVENT_PAYLOAD_BYTES,
      'requestManualRunCancellation',
    );
    const common = normalizeTransitionOptions(
      value,
      [
        'runId',
        'invocationId',
        'expectedVersion',
        'expectedGeneration',
        'transitionId',
        'requestId',
        'reason',
        'attemptId',
        'fencingToken',
        'actor',
        'coordinatorEpoch',
        'observedAt',
      ],
      'requestManualRunCancellation',
      now,
    );
    const invocationId = assertOpaqueId(
      value.invocationId,
      'requestManualRunCancellation.invocationId',
    );
    const expectedGeneration = assertNonnegativeSafeInteger(
      value.expectedGeneration,
      'requestManualRunCancellation.expectedGeneration',
    );
    // `transitionId` addresses the immutable receipt/event namespace, while
    // `requestId` is the stable caller-facing cancellation identity. Keeping
    // both explicit prevents an external retry key from colliding with a
    // lifecycle receipt such as `create`, while preserving that retry key in
    // the durable cancellation authority.
    const requestId = assertOpaqueId(
      value.requestId,
      'requestManualRunCancellation.requestId',
    );
    const reason = normalizeCancellationReason(
      value.reason,
      'requestManualRunCancellation.reason',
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
        'requestManualRunCancellation.attemptId and fencingToken must be supplied together.',
      );
    }
    const requestedAttemptId = hasAttemptId
      ? assertOpaqueId(
          value.attemptId,
          'requestManualRunCancellation.attemptId',
        )
      : undefined;
    const requestedFencingToken = hasFencingToken
      ? assertOpaqueId(
          value.fencingToken,
          'requestManualRunCancellation.fencingToken',
        )
      : undefined;

    /**
     * Classify durable states that make a new append unnecessary. This is
     * used both before the optimistic write and after a conditional loss so a
     * terminal or uncertainty transition that wins the race remains the
     * explicit authority instead of surfacing as an undifferentiated conflict.
     * @param {Record<string, any>} durableState - Fresh verified ledger state.
     * @returns {Promise<{invocation: Record<string, any>, currentAttempt?: Record<string, any>, result?: ManualCancellationResult}>} - Current invocation plus any authoritative cancellation result.
     */
    async function classifyDurableCancellation(durableState) {
      const durableInvocation = durableState.invocations.get(invocationId);
      if (!durableInvocation) {
        throw new ExecutionLedgerConflictError(
          common.runId,
          'manual invocation does not exist',
        );
      }
      const durableAttempt = getCurrentGenerationAttempt(
        durableState,
        durableInvocation,
        common.runId,
      );
      const retainedRequest = durableState.run.cancellationRequest;
      if (retainedRequest) {
        if (
          !hasSameCanonicalJson(
            durableInvocation.cancellationRequest,
            retainedRequest,
          ) ||
          (durableAttempt &&
            !hasSameCanonicalJson(
              durableAttempt.cancellationRequest,
              retainedRequest,
            ))
        ) {
          throw new ExecutionLedgerProjectionError(
            common.runId,
            'retained cancellation request projection mismatch',
          );
        }
        const retainedReceipt = await getTransitionReceipt(
          db,
          resolvedTableName,
          common.runId,
          retainedRequest.transitionId,
        );
        if (
          !retainedReceipt ||
          retainedReceipt.type !== 'manual-cancellation-requested'
        ) {
          throw new ExecutionLedgerProjectionError(
            common.runId,
            'retained cancellation request receipt missing',
          );
        }
        if (common.transitionId === retainedRequest.transitionId) {
          const replayedRequestDigest = createTransitionRequestDigest(
            'manual-cancellation-requested',
            {
              runId: common.runId,
              invocationId,
              expectedGeneration,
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
          if (retainedReceipt.request_digest !== replayedRequestDigest) {
            throw new ExecutionLedgerTransitionConflictError(
              common.runId,
              common.transitionId,
            );
          }
        }
        return {
          invocation: durableInvocation,
          ...(durableAttempt ? { currentAttempt: durableAttempt } : {}),
          result: {
            ...(await existingTransitionResult(
              durableState,
              /** @type {Record<string, any>} */ (retainedReceipt),
            )),
            outcome: /** @type {const} */ ('cancellation-requested'),
          },
        };
      }
      if (
        [RunStatus.COMPLETED, RunStatus.FAILED, RunStatus.CANCELLED].includes(
          durableState.run.status,
        )
      ) {
        return {
          invocation: durableInvocation,
          ...(durableAttempt ? { currentAttempt: durableAttempt } : {}),
          result: cancellationNoMutationResult(
            durableState,
            durableInvocation,
            durableAttempt,
            'terminal-authoritative',
          ),
        };
      }
      if (
        durableState.run.status === RunStatus.BLOCKED &&
        durableInvocation.status === InvocationStatus.UNCERTAIN &&
        durableAttempt?.status === AttemptStatus.ABANDONED
      ) {
        return {
          invocation: durableInvocation,
          currentAttempt: durableAttempt,
          result: cancellationNoMutationResult(
            durableState,
            durableInvocation,
            durableAttempt,
            'outcome-uncertain',
          ),
        };
      }
      return {
        invocation: durableInvocation,
        ...(durableAttempt ? { currentAttempt: durableAttempt } : {}),
      };
    }

    const state = await readVerifiedRun(common.runId);
    if (!state) throw new ExecutionLedgerNotFoundError(common.runId);
    assertManualLifecycleRun(state, 'requestManualRunCancellation');
    const classified = await classifyDurableCancellation(state);
    if (classified.result) return classified.result;
    const invocation = classified.invocation;
    const currentAttempt = classified.currentAttempt;
    if (state.head.version !== common.expectedVersion) {
      throw new ExecutionLedgerConflictError(common.runId, 'stale run version');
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
          'current attempt identity is required',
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
        'cancellation supplied a stale attempt fence',
      );
    }

    const isRunnable =
      state.run.status === RunStatus.RUNNING &&
      invocation.status === InvocationStatus.RUNNABLE &&
      (!currentAttempt || currentAttempt.status === AttemptStatus.ABANDONED);
    const isClaimed =
      state.run.status === RunStatus.RUNNING &&
      invocation.status === InvocationStatus.RUNNING &&
      currentAttempt?.status === AttemptStatus.CLAIMED;
    const isStarted =
      state.run.status === RunStatus.RUNNING &&
      invocation.status === InvocationStatus.RUNNING &&
      currentAttempt?.status === AttemptStatus.STARTED;
    if (!isRunnable && !isClaimed && !isStarted) {
      throw new ExecutionLedgerConflictError(
        common.runId,
        'manual invocation cannot accept cancellation in its current state',
      );
    }

    const cancellationRequest = {
      requestId,
      transitionId: common.transitionId,
      requestedAt: common.observedAt,
      actor: common.actor,
      reason,
    };
    const requestDigest = createTransitionRequestDigest(
      'manual-cancellation-requested',
      {
        runId: common.runId,
        invocationId,
        expectedGeneration,
        expectedVersion: common.expectedVersion,
        transitionId: common.transitionId,
        requestId,
        reason,
        actor: common.actor,
        coordinatorEpoch: common.coordinatorEpoch,
        ...(currentAttempt
          ? {
              attemptId: currentAttempt.attemptId,
              fencingToken: currentAttempt.fencingToken,
            }
          : {}),
      },
    );
    const sequence = state.head.sequence + 1;
    const nextRun = {
      ...cloneJsonObject(state.run, 'current run'),
      status: isRunnable || isClaimed ? RunStatus.CANCELLED : RunStatus.RUNNING,
      version: state.run.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
      cancellationRequest,
    };
    const nextInvocation = {
      ...cloneJsonObject(invocation, 'current invocation'),
      status:
        isRunnable || isClaimed
          ? InvocationStatus.CANCELLED
          : InvocationStatus.RUNNING,
      version: invocation.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
      cancellationRequest,
    };
    const nextAttempt = currentAttempt
      ? {
          ...cloneJsonObject(currentAttempt, 'current attempt'),
          status: isClaimed ? AttemptStatus.CANCELLED : currentAttempt.status,
          version: currentAttempt.version + 1,
          lastSequence: sequence,
          updatedAt: common.observedAt,
          cancellationRequest,
        }
      : undefined;
    if (isStarted && nextAttempt) {
      assertStoppedAttemptClosureFits({
        run: nextRun,
        invocation: nextInvocation,
        attempt: nextAttempt,
        effects: [...state.effects.values()].filter(
          (effect) =>
            effect.invocationId === invocationId &&
            effect.requestedBy.attemptId === currentAttempt.attemptId,
        ),
        label: 'requestManualRunCancellation',
      });
    }
    const event = createEventRecord(
      common.runId,
      sequence,
      common.transitionId,
      requestDigest,
      'manual-cancellation-requested',
      common.observedAt,
      common.actor,
      {
        coordinatorEpoch: common.coordinatorEpoch,
        invocationGeneration: expectedGeneration,
      },
      {
        run: nextRun,
        invocation: nextInvocation,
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
        ...(nextAttempt ? { nextAttempt, currentAttempt } : {}),
      });
    } catch (error) {
      if (!(error instanceof ExecutionLedgerConflictError)) throw error;
      const racedState = await readVerifiedRun(common.runId);
      if (!racedState) throw error;
      const raced = await classifyDurableCancellation(racedState);
      if (raced.result) return raced.result;
      throw error;
    }
    return {
      ...result,
      outcome: /** @type {const} */ ('cancellation-requested'),
    };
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
      await getTransitionReceipt(
        db,
        resolvedTableName,
        common.runId,
        common.transitionId,
      ),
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
      await getTransitionReceipt(
        db,
        resolvedTableName,
        common.runId,
        common.transitionId,
      ),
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
      await getTransitionReceipt(
        db,
        resolvedTableName,
        common.runId,
        common.transitionId,
      ),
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
      await getTransitionReceipt(
        db,
        resolvedTableName,
        common.runId,
        common.transitionId,
      ),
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
      db,
      resolvedTableName,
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
      db,
      resolvedTableName,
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
   * Claim the next physical generation of the manual invocation. The caller
   * supplies its assignment epoch; an authority-bound ledger requires that
   * epoch to match its current token.
   * @param {{runId: string, invocationId: string, fencingToken: string, expectedGeneration: number, expectedVersion: number, transitionId: string, actor?: {kind: string, id: string}, coordinatorEpoch?: number, observedAt?: number}} options - Claim request.
   * @returns {Promise<{applied: boolean, receipt: Record<string, any>, run: Record<string, any>, invocation: Record<string, any>, attempt?: Record<string, any>}>} - Claim outcome.
   */
  async function claimInvocation(options) {
    const value = cloneBoundedJsonObject(
      options,
      EXECUTION_LEDGER_MAX_REFERENCED_PAYLOAD_BYTES,
      'claimInvocation',
    );
    const common = normalizeTransitionOptions(
      value,
      [
        'runId',
        'invocationId',
        'fencingToken',
        'expectedGeneration',
        'expectedVersion',
        'transitionId',
        'actor',
        'coordinatorEpoch',
        'observedAt',
      ],
      'claimInvocation',
      now,
    );
    assertCurrentAssignmentEpoch(common.coordinatorEpoch, 'claimInvocation');
    const invocationId = assertOpaqueId(
      value.invocationId,
      'claimInvocation.invocationId',
    );
    const fencingToken = assertOpaqueId(
      value.fencingToken,
      'claimInvocation.fencingToken',
    );
    const expectedGeneration = assertNonnegativeSafeInteger(
      value.expectedGeneration,
      'claimInvocation.expectedGeneration',
    );
    const state = await readVerifiedRun(common.runId);
    if (!state) throw new ExecutionLedgerNotFoundError(common.runId);
    assertManualLifecycleRun(state, 'claimInvocation');
    const currentInvocation = state.invocations.get(invocationId);
    const attemptId = createAttemptId(
      common.runId,
      invocationId,
      expectedGeneration + 1,
    );
    const requestDigest = createTransitionRequestDigest('attempt-claimed', {
      runId: common.runId,
      invocationId,
      attemptId,
      fencingToken,
      expectedGeneration,
      expectedVersion: common.expectedVersion,
      transitionId: common.transitionId,
      actor: common.actor,
      coordinatorEpoch: common.coordinatorEpoch,
    });
    const existing = assertMatchingReceipt(
      state,
      await getTransitionReceipt(
        db,
        resolvedTableName,
        common.runId,
        common.transitionId,
      ),
      requestDigest,
    );
    if (existing) return await existingTransitionResult(state, existing);
    if (state.head.version !== common.expectedVersion) {
      throw new ExecutionLedgerConflictError(common.runId, 'stale run version');
    }
    if (
      !currentInvocation ||
      state.run.status !== RunStatus.RUNNING ||
      currentInvocation.status !== InvocationStatus.RUNNABLE ||
      currentInvocation.generation !== expectedGeneration
    ) {
      throw new ExecutionLedgerConflictError(
        common.runId,
        'invocation is not currently runnable',
      );
    }
    if (state.attempts.has(attemptMapKey(invocationId, attemptId))) {
      throw new ExecutionLedgerConflictError(common.runId, 'attempt ID reuse');
    }

    const sequence = state.head.sequence + 1;
    const nextRun = {
      ...cloneJsonObject(state.run, 'current run'),
      version: state.run.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
    };
    const nextInvocation = {
      ...cloneJsonObject(currentInvocation, 'current invocation'),
      status: InvocationStatus.RUNNING,
      generation: expectedGeneration + 1,
      version: currentInvocation.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
    };
    const attempt = {
      schemaVersion: EXECUTION_LEDGER_SCHEMA_VERSION,
      runId: common.runId,
      invocationId,
      attemptId,
      appId: state.run.appId,
      revisionId: state.run.revisionId,
      activityId: currentInvocation.activityId,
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
      'attempt-claimed',
      common.observedAt,
      common.actor,
      {
        coordinatorEpoch: common.coordinatorEpoch,
        invocationGeneration: attempt.generation,
      },
      { run: nextRun, invocation: nextInvocation, attempt },
    );
    return await appendOrReplay({
      state,
      runId: common.runId,
      transitionId: common.transitionId,
      requestDigest,
      event,
      nextRun,
      nextInvocation,
      nextAttempt: attempt,
    });
  }

  /**
   * Persist the irreversible handler-start boundary immediately before the
   * runtime adapter receives the attempt start frame. From this point a lost
   * response is ambiguous by default and must not be replayed automatically.
   * @param {{runId: string, invocationId: string, attemptId: string, fencingToken: string, generation: number, expectedVersion: number, transitionId: string, actor?: {kind: string, id: string}, coordinatorEpoch?: number, observedAt?: number}} options - Start request.
   * @returns {Promise<{applied: boolean, dispatchAuthorized: boolean, receipt: Record<string, any>, run: Record<string, any>, invocation: Record<string, any>, attempt: Record<string, any>, startFrame: Readonly<Record<string, any>>}>} - Start outcome and exact durable host frame. Only a `dispatchAuthorized: true` response may be dispatched.
   */
  async function markAttemptStarted(options) {
    const value = cloneBoundedJsonObject(
      options,
      EXECUTION_LEDGER_MAX_EVENT_PAYLOAD_BYTES,
      'markAttemptStarted',
    );
    const common = normalizeTransitionOptions(
      value,
      [
        'runId',
        'invocationId',
        'attemptId',
        'fencingToken',
        'generation',
        'expectedVersion',
        'transitionId',
        'actor',
        'coordinatorEpoch',
        'observedAt',
      ],
      'markAttemptStarted',
      now,
    );
    const invocationId = assertOpaqueId(
      value.invocationId,
      'markAttemptStarted.invocationId',
    );
    const attemptId = assertOpaqueId(
      value.attemptId,
      'markAttemptStarted.attemptId',
    );
    const fencingToken = assertOpaqueId(
      value.fencingToken,
      'markAttemptStarted.fencingToken',
    );
    const generation = assertPositiveSafeInteger(
      value.generation,
      'markAttemptStarted.generation',
    );
    const payloadReader = createLedgerPayloadReader(payloadStore, common.runId);
    const state = await readVerifiedRun(common.runId, payloadReader);
    if (!state) throw new ExecutionLedgerNotFoundError(common.runId);
    assertManualLifecycleRun(state, 'markAttemptStarted');
    const requestDigest = createTransitionRequestDigest('attempt-started', {
      runId: common.runId,
      invocationId,
      attemptId,
      fencingToken,
      generation,
      expectedVersion: common.expectedVersion,
      transitionId: common.transitionId,
      actor: common.actor,
      coordinatorEpoch: common.coordinatorEpoch,
    });
    const existing = assertMatchingReceipt(
      state,
      await getTransitionReceipt(
        db,
        resolvedTableName,
        common.runId,
        common.transitionId,
      ),
      requestDigest,
    );
    if (existing) {
      return await startedTransitionResult(
        await existingTransitionResult(state, existing),
        common.runId,
        payloadStore,
      );
    }
    if (state.head.version !== common.expectedVersion) {
      throw new ExecutionLedgerConflictError(common.runId, 'stale run version');
    }
    const invocation = state.invocations.get(invocationId);
    const attempt = state.attempts.get(attemptMapKey(invocationId, attemptId));
    if (
      !invocation ||
      !attempt ||
      state.run.status !== RunStatus.RUNNING ||
      invocation.status !== InvocationStatus.RUNNING ||
      attempt.status !== AttemptStatus.CLAIMED
    ) {
      throw new ExecutionLedgerConflictError(
        common.runId,
        'attempt is not currently claimable for start',
      );
    }
    assertCurrentAttemptFence(
      attempt,
      { coordinatorEpoch: common.coordinatorEpoch, fencingToken, generation },
      common.runId,
    );

    const sequence = state.head.sequence + 1;
    const nextRun = {
      ...cloneJsonObject(state.run, 'current run'),
      version: state.run.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
    };
    const nextInvocation = {
      ...cloneJsonObject(invocation, 'current invocation'),
      version: invocation.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
    };
    const nextAttempt = {
      ...cloneJsonObject(attempt, 'current attempt'),
      status: AttemptStatus.STARTED,
      version: attempt.version + 1,
      startedAt: common.observedAt,
      updatedAt: common.observedAt,
      lastSequence: sequence,
    };
    // Validate the actual retained request and fence while a failed start
    // can still release the claim. Only the post-commit read grants dispatch.
    await createLedgerAttemptStart(
      nextRun,
      nextInvocation,
      nextAttempt,
      payloadReader,
    );
    const event = createEventRecord(
      common.runId,
      sequence,
      common.transitionId,
      requestDigest,
      'attempt-started',
      common.observedAt,
      common.actor,
      {
        coordinatorEpoch: common.coordinatorEpoch,
        invocationGeneration: generation,
      },
      { run: nextRun, invocation: nextInvocation, attempt: nextAttempt },
    );
    return await startedTransitionResult(
      await appendOrReplay({
        state,
        runId: common.runId,
        transitionId: common.transitionId,
        requestDigest,
        event,
        nextRun,
        nextInvocation,
        nextAttempt,
        currentAttempt: attempt,
      }),
      common.runId,
      payloadStore,
    );
  }

  /**
   * Persist a logical managed-effect request before any adapter is permitted
   * to begin. Physical protocol sequence belongs to the requesting attempt;
   * the referenced request contains only fields stable across future retries.
   * @param {{runId: string, invocationId: string, attemptId: string, fencingToken: string, generation: number, expectedVersion: number, transitionId: string, request: Record<string, any>, adapter: {id: string, version: number}, destination: {kind: string, version: number, bindingId: string, configuration: Record<string, any>}, verifier: {kind: string, version: number}, substantiatedReplayProperties: string[], actor?: {kind: string, id: string}, coordinatorEpoch?: number, observedAt?: number}} options - Managed-effect request transition.
   * @returns {Promise<Record<string, any>>} - Persisted transition and effect projection.
   */
  async function recordManagedEffectRequest(options) {
    const value = cloneBoundedJsonObject(
      options,
      EXECUTION_LEDGER_MAX_REFERENCED_PAYLOAD_BYTES,
      'recordManagedEffectRequest',
    );
    const common = normalizeTransitionOptions(
      value,
      [
        'runId',
        'invocationId',
        'attemptId',
        'fencingToken',
        'generation',
        'expectedVersion',
        'transitionId',
        'request',
        'adapter',
        'destination',
        'verifier',
        'substantiatedReplayProperties',
        'actor',
        'coordinatorEpoch',
        'observedAt',
      ],
      'recordManagedEffectRequest',
      now,
    );
    const invocationId = assertOpaqueId(
      value.invocationId,
      'recordManagedEffectRequest.invocationId',
    );
    const attemptId = assertOpaqueId(
      value.attemptId,
      'recordManagedEffectRequest.attemptId',
    );
    const fencingToken = assertOpaqueId(
      value.fencingToken,
      'recordManagedEffectRequest.fencingToken',
    );
    const generation = assertPositiveSafeInteger(
      value.generation,
      'recordManagedEffectRequest.generation',
    );
    const requestFrame = validateActivityProtocolComponentFrame(
      value.request,
      'recordManagedEffectRequest.request',
    );
    if (
      requestFrame.type !== 'effect-request' ||
      requestFrame.attemptId !== attemptId
    ) {
      throw new TypeError(
        'recordManagedEffectRequest.request must be an effect-request frame for the exact attempt.',
      );
    }
    const effectId = assertOpaqueId(
      requestFrame.effectId,
      'recordManagedEffectRequest.request.effectId',
    );
    const adapter = normalizeEffectAdapterDescriptor(
      value.adapter,
      'recordManagedEffectRequest.adapter',
    );
    const destination = normalizeEffectDestinationDescriptor(
      value.destination,
      'recordManagedEffectRequest.destination',
    );
    const verifier = normalizeEffectVerifierDescriptor(
      value.verifier,
      'recordManagedEffectRequest.verifier',
    );
    if (!effectVerifierRegistry.has(effectVerifierKey(verifier))) {
      throw new TypeError(
        `recordManagedEffectRequest verifier ${verifier.kind}@${verifier.version} is unavailable.`,
      );
    }
    const substantiatedReplayProperties = normalizeReplayProperties(
      value.substantiatedReplayProperties,
      'recordManagedEffectRequest.substantiatedReplayProperties',
    );
    const logicalRequest = normalizeManagedEffectRequest(
      {
        capability: requestFrame.capability,
        operation: requestFrame.operation,
        input: requestFrame.input,
        requestedReplayProperties: requestFrame.requestedReplayProperties,
      },
      'recordManagedEffectRequest.logicalRequest',
    );
    if (
      !logicalRequest.requestedReplayProperties.includes('unsafe') &&
      logicalRequest.requestedReplayProperties.some(
        (property) => !substantiatedReplayProperties.includes(property),
      )
    ) {
      throw new TypeError(
        'recordManagedEffectRequest substantiated replay properties do not satisfy the request.',
      );
    }
    const state = await readVerifiedRun(common.runId);
    if (!state) throw new ExecutionLedgerNotFoundError(common.runId);
    assertManualLifecycleRun(state, 'recordManagedEffectRequest');
    const invocation = state.invocations.get(invocationId);
    const attempt = state.attempts.get(attemptMapKey(invocationId, attemptId));
    const key = effectMapKey(invocationId, effectId);
    const currentEffect = state.effects.get(key);
    const retainedReceipt = await getTransitionReceipt(
      db,
      resolvedTableName,
      common.runId,
      common.transitionId,
    );
    const payloadReader = createLedgerPayloadReader(payloadStore, common.runId);
    if (retainedReceipt) {
      const receiptState = await stateContainingTransitionReceipt(
        state,
        retainedReceipt,
      );
      const retainedEffect = receiptState.effects.get(key);
      if (
        retainedReceipt.type !== 'effect-requested' ||
        retainedReceipt.invocation_id !== invocationId ||
        retainedReceipt.attempt_id !== attemptId ||
        retainedReceipt.effect_id !== effectId ||
        !retainedEffect ||
        !hasSameCanonicalJson(retainedEffect.adapter, adapter) ||
        !hasSameCanonicalJson(retainedEffect.destination, destination) ||
        !hasSameCanonicalJson(retainedEffect.verifier, verifier) ||
        !hasSameCanonicalJson(
          retainedEffect.substantiatedReplayProperties,
          substantiatedReplayProperties,
        ) ||
        retainedEffect.requestedBy.attemptId !== attemptId ||
        retainedEffect.requestedBy.generation !== generation ||
        retainedEffect.requestedBy.coordinatorEpoch !==
          common.coordinatorEpoch ||
        retainedEffect.requestedBy.fencingToken !== fencingToken ||
        retainedEffect.requestedBy.protocolSequence !== requestFrame.sequence ||
        !hasSameCanonicalJson(
          await payloadReader.readManagedEffectRequest(
            retainedEffect.requestRef,
          ),
          logicalRequest,
        )
      ) {
        throw new ExecutionLedgerTransitionConflictError(
          common.runId,
          common.transitionId,
        );
      }
      const requestDigest = createTransitionRequestDigest('effect-requested', {
        runId: common.runId,
        invocationId,
        attemptId,
        fencingToken,
        generation,
        expectedVersion: common.expectedVersion,
        transitionId: common.transitionId,
        effectId,
        protocolSequence: requestFrame.sequence,
        requestRef: retainedEffect.requestRef,
        adapter,
        destination,
        verifier,
        substantiatedReplayProperties,
        actor: common.actor,
        coordinatorEpoch: common.coordinatorEpoch,
      });
      const existing = assertMatchingReceipt(
        receiptState,
        retainedReceipt,
        requestDigest,
      );
      return await existingTransitionResult(
        receiptState,
        /** @type {Record<string, any>} */ (existing),
      );
    }
    if (state.head.version !== common.expectedVersion) {
      throw new ExecutionLedgerConflictError(common.runId, 'stale run version');
    }
    const unresolvedEffectCount = [...state.effects.values()].filter(
      (item) =>
        item.invocationId === invocationId &&
        item.requestedBy.attemptId === attemptId &&
        [EffectStatus.PENDING, EffectStatus.STARTED].includes(item.status),
    ).length;
    if (
      unresolvedEffectCount >= EXECUTION_LEDGER_MAX_UNRESOLVED_MANAGED_EFFECTS
    ) {
      throw new ExecutionLedgerConflictError(
        common.runId,
        'attempt managed-effect limit reached',
      );
    }
    if (
      !invocation ||
      !attempt ||
      state.run.status !== RunStatus.RUNNING ||
      invocation.status !== InvocationStatus.RUNNING ||
      attempt.status !== AttemptStatus.STARTED ||
      currentEffect
    ) {
      throw new ExecutionLedgerConflictError(
        common.runId,
        currentEffect ? 'effect ID reuse' : 'attempt is not effect-capable',
      );
    }
    assertCurrentAttemptFence(
      attempt,
      { coordinatorEpoch: common.coordinatorEpoch, fencingToken, generation },
      common.runId,
    );
    const sequence = state.head.sequence + 1;
    const requestRefReserve = {
      ...cloneJsonObject(
        state.run.requestRef,
        'managed-effect request reserve',
      ),
      payloadSchema: MANAGED_EFFECT_REQUEST_PAYLOAD_SCHEMA,
      size: EXECUTION_LEDGER_MAX_REFERENCED_PAYLOAD_BYTES,
    };
    const prospectiveEffect = {
      schemaVersion: EXECUTION_LEDGER_SCHEMA_VERSION,
      runId: common.runId,
      invocationId,
      effectId,
      appId: state.run.appId,
      revisionId: state.run.revisionId,
      activityId: invocation.activityId,
      destinationEffectId: createManagedEffectDestinationId({
        appId: state.run.appId,
        runId: common.runId,
        invocationId,
        effectId,
      }),
      adapter,
      destination,
      verifier,
      requestRef: requestRefReserve,
      requestedReplayProperties: logicalRequest.requestedReplayProperties,
      substantiatedReplayProperties,
      requestedBy: {
        attemptId,
        generation,
        coordinatorEpoch: common.coordinatorEpoch,
        fencingToken,
        protocolSequence: requestFrame.sequence,
      },
      status: EffectStatus.PENDING,
      version: 1,
      lastSequence: sequence,
      createdAt: common.observedAt,
      updatedAt: common.observedAt,
    };
    assertManagedEffectSuccessorPlannedRequest({
      run: state.run,
      invocation,
      effect: prospectiveEffect,
      request: logicalRequest,
      priorEffects: [...state.effects.values()],
    });
    cloneInlinePayload(
      prospectiveEffect,
      'recordManagedEffectRequest prospective effect',
    );
    assertStoppedAttemptClosureFits({
      run: state.run,
      invocation,
      attempt,
      effects: [
        ...[...state.effects.values()].filter(
          (item) =>
            item.invocationId === invocationId &&
            item.requestedBy.attemptId === attemptId,
        ),
        prospectiveEffect,
      ],
      label: 'recordManagedEffectRequest',
    });
    assertNewManagedEffectText(logicalRequest);
    const requestRef = await putVerifiedPayload(payloadStore, {
      value: logicalRequest,
      payloadSchema: MANAGED_EFFECT_REQUEST_PAYLOAD_SCHEMA,
      label: 'recordManagedEffectRequest.requestRef',
    });
    const requestDigest = createTransitionRequestDigest('effect-requested', {
      runId: common.runId,
      invocationId,
      attemptId,
      fencingToken,
      generation,
      expectedVersion: common.expectedVersion,
      transitionId: common.transitionId,
      effectId,
      protocolSequence: requestFrame.sequence,
      requestRef,
      adapter,
      destination,
      verifier,
      substantiatedReplayProperties,
      actor: common.actor,
      coordinatorEpoch: common.coordinatorEpoch,
    });
    const nextRun = {
      ...cloneJsonObject(state.run, 'current run'),
      version: state.run.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
    };
    const nextInvocation = {
      ...cloneJsonObject(invocation, 'current invocation'),
      version: invocation.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
    };
    const nextAttempt = {
      ...cloneJsonObject(attempt, 'current attempt'),
      version: attempt.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
    };
    const effect = { ...prospectiveEffect, requestRef };
    assertStoppedAttemptClosureFits({
      run: state.run,
      invocation,
      attempt,
      effects: [
        ...[...state.effects.values()].filter(
          (item) =>
            item.invocationId === invocationId &&
            item.requestedBy.attemptId === attemptId,
        ),
        effect,
      ],
      label: 'recordManagedEffectRequest persisted reference',
    });
    const event = createEventRecord(
      common.runId,
      sequence,
      common.transitionId,
      requestDigest,
      'effect-requested',
      common.observedAt,
      common.actor,
      {
        coordinatorEpoch: common.coordinatorEpoch,
        invocationGeneration: generation,
      },
      {
        run: nextRun,
        invocation: nextInvocation,
        attempt: nextAttempt,
        effect,
      },
    );
    return await appendOrReplay({
      state,
      runId: common.runId,
      transitionId: common.transitionId,
      requestDigest,
      event,
      nextRun,
      nextInvocation,
      nextAttempt,
      currentAttempt: attempt,
      nextEffect: effect,
    });
  }

  /**
   * Persist that the adapter may begin immediately after this transition.
   * @param {{runId: string, invocationId: string, attemptId: string, effectId: string, fencingToken: string, generation: number, expectedVersion: number, expectedEffectVersion: number, transitionId: string, actor?: {kind: string, id: string}, coordinatorEpoch?: number, observedAt?: number}} options - Managed-effect start transition.
   * @returns {Promise<Record<string, any>>} - Persisted started effect.
   */
  async function markManagedEffectStarted(options) {
    const value = cloneBoundedJsonObject(
      options,
      EXECUTION_LEDGER_MAX_EVENT_PAYLOAD_BYTES,
      'markManagedEffectStarted',
    );
    const common = normalizeTransitionOptions(
      value,
      [
        'runId',
        'invocationId',
        'attemptId',
        'effectId',
        'fencingToken',
        'generation',
        'expectedVersion',
        'expectedEffectVersion',
        'transitionId',
        'actor',
        'coordinatorEpoch',
        'observedAt',
      ],
      'markManagedEffectStarted',
      now,
    );
    const invocationId = assertOpaqueId(
      value.invocationId,
      'markManagedEffectStarted.invocationId',
    );
    const attemptId = assertOpaqueId(
      value.attemptId,
      'markManagedEffectStarted.attemptId',
    );
    const effectId = assertOpaqueId(
      value.effectId,
      'markManagedEffectStarted.effectId',
    );
    const fencingToken = assertOpaqueId(
      value.fencingToken,
      'markManagedEffectStarted.fencingToken',
    );
    const generation = assertPositiveSafeInteger(
      value.generation,
      'markManagedEffectStarted.generation',
    );
    const expectedEffectVersion = assertPositiveSafeInteger(
      value.expectedEffectVersion,
      'markManagedEffectStarted.expectedEffectVersion',
    );
    const state = await readVerifiedRun(common.runId);
    if (!state) throw new ExecutionLedgerNotFoundError(common.runId);
    assertManualLifecycleRun(state, 'markManagedEffectStarted');
    const invocation = state.invocations.get(invocationId);
    const attempt = state.attempts.get(attemptMapKey(invocationId, attemptId));
    const effect = state.effects.get(effectMapKey(invocationId, effectId));
    const requestDigest = createTransitionRequestDigest('effect-started', {
      runId: common.runId,
      invocationId,
      attemptId,
      fencingToken,
      generation,
      expectedVersion: common.expectedVersion,
      transitionId: common.transitionId,
      effectId,
      expectedEffectVersion,
      actor: common.actor,
      coordinatorEpoch: common.coordinatorEpoch,
    });
    const existing = assertMatchingReceipt(
      state,
      await getTransitionReceipt(
        db,
        resolvedTableName,
        common.runId,
        common.transitionId,
      ),
      requestDigest,
    );
    if (existing) return await existingTransitionResult(state, existing);
    if (state.head.version !== common.expectedVersion) {
      throw new ExecutionLedgerConflictError(common.runId, 'stale run version');
    }
    if (
      !invocation ||
      !attempt ||
      !effect ||
      state.run.status !== RunStatus.RUNNING ||
      invocation.status !== InvocationStatus.RUNNING ||
      attempt.status !== AttemptStatus.STARTED ||
      state.run.cancellationRequest ||
      effect.status !== EffectStatus.PENDING ||
      effect.version !== expectedEffectVersion ||
      effect.requestedBy.attemptId !== attemptId
    ) {
      throw new ExecutionLedgerConflictError(
        common.runId,
        'effect is not currently pending for this attempt',
      );
    }
    assertCurrentAttemptFence(
      attempt,
      { coordinatorEpoch: common.coordinatorEpoch, fencingToken, generation },
      common.runId,
    );
    const sequence = state.head.sequence + 1;
    const nextRun = {
      ...cloneJsonObject(state.run, 'current run'),
      version: state.run.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
    };
    const nextInvocation = {
      ...cloneJsonObject(invocation, 'current invocation'),
      version: invocation.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
    };
    const nextAttempt = {
      ...cloneJsonObject(attempt, 'current attempt'),
      version: attempt.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
    };
    const nextEffect = {
      ...cloneJsonObject(effect, 'current effect'),
      status: EffectStatus.STARTED,
      startedBy: {
        attemptId,
        generation,
        coordinatorEpoch: common.coordinatorEpoch,
        fencingToken,
      },
      version: effect.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
    };
    assertStoppedAttemptClosureFits({
      run: nextRun,
      invocation: nextInvocation,
      attempt: nextAttempt,
      effects: [...state.effects.values()]
        .filter(
          (item) =>
            item.invocationId === invocationId &&
            item.requestedBy.attemptId === attemptId,
        )
        .map((item) => (item.effectId === effectId ? nextEffect : item)),
      label: 'markManagedEffectStarted',
    });
    const event = createEventRecord(
      common.runId,
      sequence,
      common.transitionId,
      requestDigest,
      'effect-started',
      common.observedAt,
      common.actor,
      {
        coordinatorEpoch: common.coordinatorEpoch,
        invocationGeneration: generation,
      },
      {
        run: nextRun,
        invocation: nextInvocation,
        attempt: nextAttempt,
        effect: nextEffect,
      },
    );
    return await appendOrReplay({
      state,
      runId: common.runId,
      transitionId: common.transitionId,
      requestDigest,
      event,
      nextRun,
      nextInvocation,
      nextAttempt,
      currentAttempt: attempt,
      nextEffect,
      currentEffect: effect,
    });
  }

  /**
   * Commit one verifier-substantiated destination outcome before it may be
   * delivered back to the component as an effect-result frame.
   * @param {{runId: string, invocationId: string, attemptId: string, effectId: string, fencingToken: string, generation: number, expectedVersion: number, expectedEffectVersion: number, transitionId: string, outcome: Record<string, any>, actor?: {kind: string, id: string}, coordinatorEpoch?: number, observedAt?: number}} options - Managed-effect outcome transition.
   * @returns {Promise<Record<string, any>>} - Persisted effect and canonical outcome.
   */
  async function commitManagedEffectOutcome(options) {
    const value = cloneBoundedJsonObject(
      options,
      EXECUTION_LEDGER_MAX_REFERENCED_PAYLOAD_BYTES,
      'commitManagedEffectOutcome',
    );
    const common = normalizeTransitionOptions(
      value,
      [
        'runId',
        'invocationId',
        'attemptId',
        'effectId',
        'fencingToken',
        'generation',
        'expectedVersion',
        'expectedEffectVersion',
        'transitionId',
        'outcome',
        'actor',
        'coordinatorEpoch',
        'observedAt',
      ],
      'commitManagedEffectOutcome',
      now,
    );
    const invocationId = assertOpaqueId(
      value.invocationId,
      'commitManagedEffectOutcome.invocationId',
    );
    const attemptId = assertOpaqueId(
      value.attemptId,
      'commitManagedEffectOutcome.attemptId',
    );
    const effectId = assertOpaqueId(
      value.effectId,
      'commitManagedEffectOutcome.effectId',
    );
    const fencingToken = assertOpaqueId(
      value.fencingToken,
      'commitManagedEffectOutcome.fencingToken',
    );
    const generation = assertPositiveSafeInteger(
      value.generation,
      'commitManagedEffectOutcome.generation',
    );
    const expectedEffectVersion = assertPositiveSafeInteger(
      value.expectedEffectVersion,
      'commitManagedEffectOutcome.expectedEffectVersion',
    );
    const state = await readVerifiedRun(common.runId);
    if (!state) throw new ExecutionLedgerNotFoundError(common.runId);
    assertManualLifecycleRun(state, 'commitManagedEffectOutcome');
    const invocation = state.invocations.get(invocationId);
    const attempt = state.attempts.get(attemptMapKey(invocationId, attemptId));
    const effect = state.effects.get(effectMapKey(invocationId, effectId));
    if (!effect) {
      throw new ExecutionLedgerConflictError(
        common.runId,
        'managed effect does not exist',
      );
    }
    const candidateOutcome = normalizeManagedEffectOutcome(
      {
        destinationEffectId: effect.destinationEffectId,
        adapter: effect.adapter,
        destination: effect.destination,
        verifier: effect.verifier,
        ok: value.outcome?.ok,
        ...(value.outcome?.ok === true
          ? { result: value.outcome.result }
          : { error: value.outcome?.error }),
        substantiatedReplayProperties: effect.substantiatedReplayProperties,
        evidence: value.outcome?.evidence,
      },
      'commitManagedEffectOutcome.outcome',
    );
    const payloadReader = createLedgerPayloadReader(payloadStore, common.runId);
    const logicalRequest = await payloadReader.readManagedEffectRequest(
      effect.requestRef,
    );
    verifyManagedEffectOutcome(
      effectVerifierRegistry,
      effect,
      logicalRequest,
      candidateOutcome,
      'commitManagedEffectOutcome.outcome',
    );
    const retainedReceipt = await getTransitionReceipt(
      db,
      resolvedTableName,
      common.runId,
      common.transitionId,
    );
    if (retainedReceipt) {
      const receiptState = await stateContainingTransitionReceipt(
        state,
        retainedReceipt,
      );
      const retainedEffect = receiptState.effects.get(
        effectMapKey(invocationId, effectId),
      );
      if (
        !retainedEffect?.outcomeRef ||
        ![EffectStatus.COMPLETED, EffectStatus.FAILED].includes(
          retainedEffect.status,
        ) ||
        retainedReceipt.type !==
          (candidateOutcome.ok ? 'effect-completed' : 'effect-failed') ||
        retainedReceipt.invocation_id !== invocationId ||
        retainedReceipt.attempt_id !== attemptId ||
        retainedReceipt.effect_id !== effectId ||
        !hasSameCanonicalJson(
          await payloadReader.readManagedEffectOutcome(
            retainedEffect.outcomeRef,
          ),
          candidateOutcome,
        )
      ) {
        throw new ExecutionLedgerTransitionConflictError(
          common.runId,
          common.transitionId,
        );
      }
      const requestDigest = createTransitionRequestDigest(
        candidateOutcome.ok ? 'effect-completed' : 'effect-failed',
        {
          runId: common.runId,
          invocationId,
          attemptId,
          fencingToken,
          generation,
          expectedVersion: common.expectedVersion,
          transitionId: common.transitionId,
          effectId,
          expectedEffectVersion,
          outcomeRef: retainedEffect.outcomeRef,
          actor: common.actor,
          coordinatorEpoch: common.coordinatorEpoch,
        },
      );
      const existing = assertMatchingReceipt(
        receiptState,
        retainedReceipt,
        requestDigest,
      );
      return {
        ...(await existingTransitionResult(
          receiptState,
          /** @type {Record<string, any>} */ (existing),
        )),
        outcome: candidateOutcome,
      };
    }
    if (state.head.version !== common.expectedVersion) {
      throw new ExecutionLedgerConflictError(common.runId, 'stale run version');
    }
    if (
      !invocation ||
      !attempt ||
      state.run.status !== RunStatus.RUNNING ||
      invocation.status !== InvocationStatus.RUNNING ||
      attempt.status !== AttemptStatus.STARTED ||
      effect.status !== EffectStatus.STARTED ||
      effect.version !== expectedEffectVersion ||
      effect.startedBy?.attemptId !== attemptId
    ) {
      throw new ExecutionLedgerConflictError(
        common.runId,
        'effect is not currently started for this attempt',
      );
    }
    assertCurrentAttemptFence(
      attempt,
      { coordinatorEpoch: common.coordinatorEpoch, fencingToken, generation },
      common.runId,
    );
    const outcomeRef = await putVerifiedPayload(payloadStore, {
      value: candidateOutcome,
      payloadSchema: MANAGED_EFFECT_OUTCOME_PAYLOAD_SCHEMA,
      label: 'commitManagedEffectOutcome.outcomeRef',
    });
    const eventType = candidateOutcome.ok
      ? 'effect-completed'
      : 'effect-failed';
    const requestDigest = createTransitionRequestDigest(eventType, {
      runId: common.runId,
      invocationId,
      attemptId,
      fencingToken,
      generation,
      expectedVersion: common.expectedVersion,
      transitionId: common.transitionId,
      effectId,
      expectedEffectVersion,
      outcomeRef,
      actor: common.actor,
      coordinatorEpoch: common.coordinatorEpoch,
    });
    const sequence = state.head.sequence + 1;
    const nextRun = {
      ...cloneJsonObject(state.run, 'current run'),
      version: state.run.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
    };
    const nextInvocation = {
      ...cloneJsonObject(invocation, 'current invocation'),
      version: invocation.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
    };
    const nextAttempt = {
      ...cloneJsonObject(attempt, 'current attempt'),
      version: attempt.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
    };
    const nextEffect = {
      ...cloneJsonObject(effect, 'current effect'),
      status: candidateOutcome.ok
        ? EffectStatus.COMPLETED
        : EffectStatus.FAILED,
      terminal: { ok: candidateOutcome.ok },
      outcomeRef,
      version: effect.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
    };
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
        attempt: nextAttempt,
        effect: nextEffect,
      },
    );
    const result = await appendOrReplay({
      state,
      runId: common.runId,
      transitionId: common.transitionId,
      requestDigest,
      event,
      nextRun,
      nextInvocation,
      nextAttempt,
      currentAttempt: attempt,
      nextEffect,
      currentEffect: effect,
    });
    return { ...result, outcome: candidateOutcome };
  }

  /**
   * Block the whole manual aggregate when an adapter may have begun but no
   * registered verifier can establish its destination outcome.
   * @param {{runId: string, invocationId: string, attemptId: string, effectId: string, fencingToken: string, generation: number, expectedVersion: number, expectedEffectVersion: number, transitionId: string, reason: Record<string, any>, actor?: {kind: string, id: string}, coordinatorEpoch?: number, observedAt?: number}} options - Managed-effect uncertainty transition.
   * @returns {Promise<Record<string, any>>} - Persisted blocked aggregate.
   */
  async function markManagedEffectUncertain(options) {
    const value = cloneBoundedJsonObject(
      options,
      EXECUTION_LEDGER_MAX_EVENT_PAYLOAD_BYTES,
      'markManagedEffectUncertain',
    );
    const common = normalizeTransitionOptions(
      value,
      [
        'runId',
        'invocationId',
        'attemptId',
        'effectId',
        'fencingToken',
        'generation',
        'expectedVersion',
        'expectedEffectVersion',
        'transitionId',
        'reason',
        'actor',
        'coordinatorEpoch',
        'observedAt',
      ],
      'markManagedEffectUncertain',
      now,
    );
    const invocationId = assertOpaqueId(
      value.invocationId,
      'markManagedEffectUncertain.invocationId',
    );
    const attemptId = assertOpaqueId(
      value.attemptId,
      'markManagedEffectUncertain.attemptId',
    );
    const effectId = assertOpaqueId(
      value.effectId,
      'markManagedEffectUncertain.effectId',
    );
    const fencingToken = assertOpaqueId(
      value.fencingToken,
      'markManagedEffectUncertain.fencingToken',
    );
    const generation = assertPositiveSafeInteger(
      value.generation,
      'markManagedEffectUncertain.generation',
    );
    const expectedEffectVersion = assertPositiveSafeInteger(
      value.expectedEffectVersion,
      'markManagedEffectUncertain.expectedEffectVersion',
    );
    const reason = cloneBoundedJsonObject(
      value.reason,
      EXECUTION_LEDGER_MAX_INLINE_PAYLOAD_BYTES,
      'markManagedEffectUncertain.reason',
    );
    const state = await readVerifiedRun(common.runId);
    if (!state) throw new ExecutionLedgerNotFoundError(common.runId);
    assertManualLifecycleRun(state, 'markManagedEffectUncertain');
    const invocation = state.invocations.get(invocationId);
    const attempt = state.attempts.get(attemptMapKey(invocationId, attemptId));
    const effect = state.effects.get(effectMapKey(invocationId, effectId));
    const unresolvedEffectsForUncertainty = [...state.effects.values()].filter(
      (item) =>
        item.invocationId === invocationId &&
        item.requestedBy.attemptId === attemptId &&
        [EffectStatus.PENDING, EffectStatus.STARTED].includes(item.status),
    );
    const requestDigest = createTransitionRequestDigest(
      'effect-became-uncertain',
      {
        runId: common.runId,
        invocationId,
        attemptId,
        fencingToken,
        generation,
        expectedVersion: common.expectedVersion,
        transitionId: common.transitionId,
        effectId,
        expectedEffectVersion,
        reason,
        actor: common.actor,
        coordinatorEpoch: common.coordinatorEpoch,
      },
    );
    const existing = assertMatchingReceipt(
      state,
      await getTransitionReceipt(
        db,
        resolvedTableName,
        common.runId,
        common.transitionId,
      ),
      requestDigest,
    );
    if (existing) return await existingTransitionResult(state, existing);
    if (state.head.version !== common.expectedVersion) {
      throw new ExecutionLedgerConflictError(common.runId, 'stale run version');
    }
    if (
      !invocation ||
      !attempt ||
      !effect ||
      state.run.status !== RunStatus.RUNNING ||
      invocation.status !== InvocationStatus.RUNNING ||
      attempt.status !== AttemptStatus.STARTED ||
      effect.status !== EffectStatus.STARTED ||
      effect.version !== expectedEffectVersion ||
      effect.startedBy?.attemptId !== attemptId ||
      unresolvedEffectsForUncertainty.length !== 1 ||
      unresolvedEffectsForUncertainty[0].effectId !== effectId
    ) {
      throw new ExecutionLedgerConflictError(
        common.runId,
        'effect is not currently started for uncertainty',
      );
    }
    assertCurrentAttemptFence(
      attempt,
      { coordinatorEpoch: common.coordinatorEpoch, fencingToken, generation },
      common.runId,
    );
    const sequence = state.head.sequence + 1;
    const nextRun = {
      ...cloneJsonObject(state.run, 'current run'),
      status: RunStatus.BLOCKED,
      version: state.run.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
    };
    const nextInvocation = {
      ...cloneJsonObject(invocation, 'current invocation'),
      status: InvocationStatus.UNCERTAIN,
      uncertainty: reason,
      version: invocation.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
    };
    const nextAttempt = {
      ...cloneJsonObject(attempt, 'current attempt'),
      status: AttemptStatus.ABANDONED,
      abandonment: reason,
      version: attempt.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
    };
    const nextEffect = {
      ...cloneJsonObject(effect, 'current effect'),
      status: EffectStatus.UNCERTAIN,
      uncertainty: reason,
      version: effect.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
    };
    const event = createEventRecord(
      common.runId,
      sequence,
      common.transitionId,
      requestDigest,
      'effect-became-uncertain',
      common.observedAt,
      common.actor,
      {
        coordinatorEpoch: common.coordinatorEpoch,
        invocationGeneration: generation,
      },
      {
        run: nextRun,
        invocation: nextInvocation,
        attempt: nextAttempt,
        effect: nextEffect,
      },
    );
    return await appendOrReplay({
      state,
      runId: common.runId,
      transitionId: common.transitionId,
      requestDigest,
      event,
      nextRun,
      nextInvocation,
      nextAttempt,
      currentAttempt: attempt,
      nextEffect,
      currentEffect: effect,
    });
  }

  /**
   * Atomically close the complete unresolved managed-effect set for a stopped
   * STARTED attempt, then retain the enclosing arbitrary activity as uncertain.
   * @param {{runId: string, invocationId: string, attemptId: string, fencingToken: string, generation: number, expectedVersion: number, transitionId: string, decisions: Array<{effectId: string, expectedEffectVersion: number, disposition: 'cancelled-before-start', reason?: Record<string, any>}|{effectId: string, expectedEffectVersion: number, disposition: 'outcome-recovered', outcome: Record<string, any>}|{effectId: string, expectedEffectVersion: number, disposition: 'outcome-uncertain', reason?: Record<string, any>}>, reason: Record<string, any>, actor?: {kind: string, id: string}, coordinatorEpoch?: number, observedAt?: number}} options - Exact stopped-attempt settlement.
   * @returns {Promise<{applied: boolean, receipt: Record<string, any>, run: Record<string, any>, invocation: Record<string, any>, attempt: Record<string, any>, effects: Record<string, any>[]}>} - Compound settlement result.
   */
  async function settleStoppedAttemptManagedEffects(options) {
    const value = cloneBoundedJsonObject(
      options,
      EXECUTION_LEDGER_MAX_REFERENCED_PAYLOAD_BYTES,
      'settleStoppedAttemptManagedEffects',
    );
    const common = normalizeTransitionOptions(
      value,
      [
        'runId',
        'invocationId',
        'attemptId',
        'fencingToken',
        'generation',
        'expectedVersion',
        'transitionId',
        'decisions',
        'reason',
        'actor',
        'coordinatorEpoch',
        'observedAt',
      ],
      'settleStoppedAttemptManagedEffects',
      now,
    );
    const invocationId = assertOpaqueId(
      value.invocationId,
      'settleStoppedAttemptManagedEffects.invocationId',
    );
    const attemptId = assertOpaqueId(
      value.attemptId,
      'settleStoppedAttemptManagedEffects.attemptId',
    );
    const fencingToken = assertOpaqueId(
      value.fencingToken,
      'settleStoppedAttemptManagedEffects.fencingToken',
    );
    const generation = assertPositiveSafeInteger(
      value.generation,
      'settleStoppedAttemptManagedEffects.generation',
    );
    const reason = cloneBoundedJsonObject(
      value.reason,
      STOPPED_ATTEMPT_SETTLEMENT_REASON_MAX_BYTES,
      'settleStoppedAttemptManagedEffects.reason',
    );
    if (!Array.isArray(value.decisions) || value.decisions.length === 0) {
      throw new TypeError(
        'settleStoppedAttemptManagedEffects.decisions must be a nonempty array.',
      );
    }
    if (
      value.decisions.length > EXECUTION_LEDGER_MAX_UNRESOLVED_MANAGED_EFFECTS
    ) {
      throw new RangeError(
        `settleStoppedAttemptManagedEffects.decisions must not exceed ${EXECUTION_LEDGER_MAX_UNRESOLVED_MANAGED_EFFECTS} entries.`,
      );
    }

    /** @type {Record<string, any>[]} */
    const decisions = value.decisions.map((candidate, index) => {
      const label = `settleStoppedAttemptManagedEffects.decisions[${index}]`;
      if (
        !candidate ||
        typeof candidate !== 'object' ||
        Array.isArray(candidate)
      ) {
        throw new TypeError(`${label} must be an object.`);
      }
      const disposition = candidate.disposition;
      if (disposition === 'outcome-recovered') {
        assertExactKeys(
          candidate,
          ['effectId', 'expectedEffectVersion', 'disposition', 'outcome'],
          label,
        );
      } else if (
        disposition === 'cancelled-before-start' ||
        disposition === 'outcome-uncertain'
      ) {
        assertSnapshotKeys(
          candidate,
          ['effectId', 'expectedEffectVersion', 'disposition'],
          ['reason'],
          label,
        );
      } else {
        throw new TypeError(`${label}.disposition is not supported.`);
      }
      return {
        effectId: assertOpaqueId(candidate.effectId, `${label}.effectId`),
        expectedEffectVersion: assertPositiveSafeInteger(
          candidate.expectedEffectVersion,
          `${label}.expectedEffectVersion`,
        ),
        disposition,
        ...(disposition === 'outcome-recovered'
          ? { outcome: candidate.outcome }
          : {
              reason: cloneBoundedJsonObject(
                candidate.reason ||
                  (disposition === 'cancelled-before-start'
                    ? DEFAULT_PRE_START_EFFECT_CANCELLATION
                    : reason),
                STOPPED_ATTEMPT_SETTLEMENT_REASON_MAX_BYTES,
                `${label}.reason`,
              ),
            }),
      };
    });
    const effectIds = decisions.map((decision) => decision.effectId);
    if (
      new Set(effectIds).size !== effectIds.length ||
      !hasSameCanonicalJson(effectIds, [...effectIds].sort())
    ) {
      throw new TypeError(
        'settleStoppedAttemptManagedEffects.decisions must have unique, canonically sorted effectId values.',
      );
    }

    const state = await readVerifiedRun(common.runId);
    if (!state) throw new ExecutionLedgerNotFoundError(common.runId);
    assertManualLifecycleRun(state, 'settleStoppedAttemptManagedEffects');
    const invocation = state.invocations.get(invocationId);
    const attempt = state.attempts.get(attemptMapKey(invocationId, attemptId));
    if (!invocation || !attempt) {
      throw new ExecutionLedgerConflictError(
        common.runId,
        'attempt does not belong to this invocation',
      );
    }
    const retainedReceipt = await getTransitionReceipt(
      db,
      resolvedTableName,
      common.runId,
      common.transitionId,
    );
    if (retainedReceipt) {
      if (
        retainedReceipt.type !== 'attempt-became-uncertain' ||
        retainedReceipt.invocation_id !== invocationId ||
        retainedReceipt.attempt_id !== attemptId
      ) {
        throw new ExecutionLedgerTransitionConflictError(
          common.runId,
          common.transitionId,
        );
      }
    } else {
      if (state.head.version !== common.expectedVersion) {
        throw new ExecutionLedgerConflictError(
          common.runId,
          'stale run version',
        );
      }
      if (
        !invocation ||
        !attempt ||
        state.run.status !== RunStatus.RUNNING ||
        invocation.status !== InvocationStatus.RUNNING ||
        attempt.status !== AttemptStatus.STARTED
      ) {
        throw new ExecutionLedgerConflictError(
          common.runId,
          'attempt cannot settle managed effects',
        );
      }
      assertCurrentAttemptFence(
        attempt,
        { coordinatorEpoch: common.coordinatorEpoch, fencingToken, generation },
        common.runId,
      );
      const unresolvedEffects = [...state.effects.values()]
        .filter(
          (effect) =>
            effect.invocationId === invocationId &&
            effect.requestedBy.attemptId === attemptId &&
            [EffectStatus.PENDING, EffectStatus.STARTED].includes(
              effect.status,
            ),
        )
        .sort((left, right) =>
          left.effectId < right.effectId
            ? -1
            : left.effectId > right.effectId
              ? 1
              : 0,
        );
      if (
        unresolvedEffects.length >
          EXECUTION_LEDGER_MAX_UNRESOLVED_MANAGED_EFFECTS ||
        !hasSameCanonicalJson(
          effectIds,
          unresolvedEffects.map((effect) => effect.effectId),
        )
      ) {
        throw new ExecutionLedgerConflictError(
          common.runId,
          'decisions do not cover the exact unresolved managed-effect set',
        );
      }
      for (const decision of decisions) {
        const effect = state.effects.get(
          effectMapKey(invocationId, decision.effectId),
        );
        if (
          !effect ||
          effect.version !== decision.expectedEffectVersion ||
          (effect.status === EffectStatus.PENDING &&
            decision.disposition !== 'cancelled-before-start') ||
          (effect.status === EffectStatus.STARTED &&
            !['outcome-recovered', 'outcome-uncertain'].includes(
              decision.disposition,
            )) ||
          (effect.status === EffectStatus.STARTED &&
            effect.startedBy?.attemptId !== attemptId)
        ) {
          throw new ExecutionLedgerConflictError(
            common.runId,
            'managed-effect settlement decision is stale or incompatible',
          );
        }
      }
    }
    const payloadReader = createLedgerPayloadReader(payloadStore, common.runId);

    /** @type {Array<{decision: Record<string, any>, effect: Record<string, any>, outcome?: Record<string, any>, outcomeRef?: Record<string, any>}>} */
    const prepared = [];
    for (const decision of decisions) {
      const effect = state.effects.get(
        effectMapKey(invocationId, decision.effectId),
      );
      if (!effect) {
        throw new ExecutionLedgerConflictError(
          common.runId,
          'managed effect does not exist',
        );
      }
      if (decision.disposition !== 'outcome-recovered') {
        prepared.push({ decision, effect });
        continue;
      }
      const outcome = normalizeManagedEffectOutcome(
        {
          destinationEffectId: effect.destinationEffectId,
          adapter: effect.adapter,
          destination: effect.destination,
          verifier: effect.verifier,
          ok: decision.outcome?.ok,
          ...(decision.outcome?.ok === true
            ? { result: decision.outcome.result }
            : { error: decision.outcome?.error }),
          substantiatedReplayProperties: effect.substantiatedReplayProperties,
          evidence: decision.outcome?.evidence,
        },
        `settleStoppedAttemptManagedEffects outcome ${decision.effectId}`,
      );
      const logicalRequest = await payloadReader.readManagedEffectRequest(
        effect.requestRef,
      );
      verifyManagedEffectOutcome(
        effectVerifierRegistry,
        effect,
        logicalRequest,
        outcome,
        `settleStoppedAttemptManagedEffects outcome ${decision.effectId}`,
      );
      prepared.push({ decision, effect, outcome });
    }

    // Persist references only after every recovered outcome has verified. The
    // content-addressed writes may be orphaned by a later control-store race,
    // but no partial ledger settlement can become visible.
    for (const item of prepared) {
      if (!item.outcome) continue;
      item.outcomeRef = await putVerifiedPayload(payloadStore, {
        value: item.outcome,
        payloadSchema: MANAGED_EFFECT_OUTCOME_PAYLOAD_SCHEMA,
        label: `settleStoppedAttemptManagedEffects outcomeRef ${item.decision.effectId}`,
      });
    }
    const digestDecisions = prepared.map((item) => ({
      effectId: item.decision.effectId,
      expectedEffectVersion: item.decision.expectedEffectVersion,
      disposition: item.decision.disposition,
      ...(item.outcomeRef
        ? { outcomeRef: item.outcomeRef }
        : { reason: item.decision.reason }),
    }));
    const requestDigest = createTransitionRequestDigest(
      'attempt-became-uncertain',
      {
        runId: common.runId,
        invocationId,
        attemptId,
        fencingToken,
        generation,
        expectedVersion: common.expectedVersion,
        transitionId: common.transitionId,
        decisions: digestDecisions,
        reason,
        actor: common.actor,
        coordinatorEpoch: common.coordinatorEpoch,
      },
    );
    if (retainedReceipt) {
      const existing = assertMatchingReceipt(
        state,
        retainedReceipt,
        requestDigest,
      );
      return /** @type {any} */ (
        await existingTransitionResult(
          state,
          /** @type {Record<string, any>} */ (existing),
          effectIds,
        )
      );
    }
    const sequence = state.head.sequence + 1;
    const nextRun = {
      ...cloneJsonObject(state.run, 'current run'),
      status: RunStatus.BLOCKED,
      version: state.run.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
    };
    const nextInvocation = {
      ...cloneJsonObject(invocation, 'current invocation'),
      status: InvocationStatus.UNCERTAIN,
      uncertainty: reason,
      version: invocation.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
    };
    const nextAttempt = {
      ...cloneJsonObject(attempt, 'current attempt'),
      status: AttemptStatus.ABANDONED,
      abandonment: reason,
      version: attempt.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
    };
    const nextEffects = prepared.map((item) => ({
      ...cloneJsonObject(item.effect, 'current effect'),
      ...(item.decision.disposition === 'cancelled-before-start'
        ? {
            status: EffectStatus.CANCELLED,
            cancellation: item.decision.reason,
          }
        : item.decision.disposition === 'outcome-uncertain'
          ? {
              status: EffectStatus.UNCERTAIN,
              uncertainty: item.decision.reason,
            }
          : {
              status:
                item.outcome?.ok === true
                  ? EffectStatus.COMPLETED
                  : EffectStatus.FAILED,
              terminal: { ok: item.outcome?.ok === true },
              outcomeRef: item.outcomeRef,
            }),
      version: item.effect.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
    }));
    const event = createEventRecord(
      common.runId,
      sequence,
      common.transitionId,
      requestDigest,
      'attempt-became-uncertain',
      common.observedAt,
      common.actor,
      {
        coordinatorEpoch: common.coordinatorEpoch,
        invocationGeneration: generation,
      },
      {
        run: nextRun,
        invocation: nextInvocation,
        attempt: nextAttempt,
        effects: nextEffects,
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
        nextAttempt,
        currentAttempt: attempt,
        effectTransitions: prepared.map((item, index) => ({
          currentEffect: item.effect,
          nextEffect: nextEffects[index],
        })),
        resultEffectIds: effectIds,
      })
    );
  }

  /**
   * Atomically record a host-verified protocol terminal together with the one
   * authoritative invocation and run outcome. This is the durable authority;
   * physical worker evidence alone is never treated as a durable outcome.
   * @param {{runId: string, invocationId: string, attemptId: string, fencingToken: string, generation: number, expectedVersion: number, transitionId: string, evidence: Record<string, any>, actor?: {kind: string, id: string}, coordinatorEpoch?: number, observedAt?: number}} options - Terminal commit request.
   * @returns {Promise<{applied: boolean, receipt: Record<string, any>, run: Record<string, any>, invocation: Record<string, any>, attempt?: Record<string, any>}>} - Terminal outcome.
   */
  async function commitVerifiedAttemptTerminal(options) {
    const value = cloneBoundedJsonObject(
      options,
      EXECUTION_LEDGER_MAX_REFERENCED_PAYLOAD_BYTES,
      'commitVerifiedAttemptTerminal',
    );
    const common = normalizeTransitionOptions(
      value,
      [
        'runId',
        'invocationId',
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
      'commitVerifiedAttemptTerminal',
      now,
    );
    const invocationId = assertOpaqueId(
      value.invocationId,
      'commitVerifiedAttemptTerminal.invocationId',
    );
    const attemptId = assertOpaqueId(
      value.attemptId,
      'commitVerifiedAttemptTerminal.attemptId',
    );
    const fencingToken = assertOpaqueId(
      value.fencingToken,
      'commitVerifiedAttemptTerminal.fencingToken',
    );
    const generation = assertPositiveSafeInteger(
      value.generation,
      'commitVerifiedAttemptTerminal.generation',
    );
    const state = await readVerifiedRun(common.runId);
    if (!state) throw new ExecutionLedgerNotFoundError(common.runId);
    assertManualLifecycleRun(state, 'commitVerifiedAttemptTerminal');
    const invocation = state.invocations.get(invocationId);
    const attempt = state.attempts.get(attemptMapKey(invocationId, attemptId));
    if (!invocation || !attempt) {
      throw new ExecutionLedgerConflictError(
        common.runId,
        'attempt does not belong to this invocation',
      );
    }
    const payloadReader = createLedgerPayloadReader(payloadStore, common.runId);
    const verifiedEvidence = validateLedgerAttemptEvidence(
      value.evidence,
      await createLedgerAttemptStart(
        state.run,
        invocation,
        attempt,
        payloadReader,
      ),
      'commitVerifiedAttemptTerminal.evidence',
    );
    const terminal = verifiedEvidence.terminal;
    const evidence = verifiedEvidence.evidence;
    const settlement = pendingEffectCancellation(
      state.effects,
      attempt,
      terminal,
      state.head.sequence + 1,
      common.observedAt,
    );
    await assertAttemptEvidenceMatchesManagedEffects(
      evidence,
      attempt,
      settlement,
      payloadReader,
      effectVerifierRegistry,
      common.runId,
    );
    await assertManagedEffectSuccessorTerminal({
      run: state.run,
      invocation,
      terminal,
      effects: settlement.effects,
      payloadReader,
    });
    if (
      !TERMINAL_TYPES.has(terminal.type) ||
      terminal.attemptId !== attemptId
    ) {
      throw new TypeError(
        'commitVerifiedAttemptTerminal.evidence must end with a terminal for the exact persisted attempt.',
      );
    }
    assertSupportedManualTerminal(
      terminal,
      evidence,
      state.run.cancellationRequest,
      'commitVerifiedAttemptTerminal',
    );
    const terminalSummary = createTerminalSummary(terminal);
    const existingReceipt = await getTransitionReceipt(
      db,
      resolvedTableName,
      common.runId,
      common.transitionId,
    );
    if (existingReceipt) {
      const receiptState = await stateContainingTransitionReceipt(
        state,
        existingReceipt,
      );
      if (
        existingReceipt.type !== 'attempt-terminal' ||
        existingReceipt.invocation_id !== invocationId ||
        existingReceipt.attempt_id !== attemptId
      ) {
        throw new ExecutionLedgerTransitionConflictError(
          common.runId,
          common.transitionId,
        );
      }
      const existingEvent = receiptState.events[existingReceipt.sequence - 1];
      if (
        !existingEvent ||
        existingEvent.event_id !== existingReceipt.event_id ||
        existingEvent.transition_id !== common.transitionId
      ) {
        throw new ExecutionLedgerProjectionError(
          common.runId,
          'terminal receipt event is unavailable',
        );
      }
      const existingAttempt = eventSnapshots(
        existingEvent,
        common.runId,
      ).attempt;
      if (
        !existingAttempt ||
        !hasSameCanonicalJson(existingAttempt.terminal, terminalSummary) ||
        !hasSameCanonicalJson(
          await payloadReader.readEvidence(existingAttempt.evidenceRef),
          evidence,
        )
      ) {
        throw new ExecutionLedgerTransitionConflictError(
          common.runId,
          common.transitionId,
        );
      }
      const existingRequestDigest = createTransitionRequestDigest(
        'attempt-terminal',
        {
          runId: common.runId,
          invocationId,
          attemptId,
          fencingToken,
          generation,
          expectedVersion: common.expectedVersion,
          transitionId: common.transitionId,
          terminal: terminalSummary,
          evidenceRef: existingAttempt.evidenceRef,
          actor: common.actor,
          coordinatorEpoch: common.coordinatorEpoch,
        },
      );
      const existing = assertMatchingReceipt(
        receiptState,
        existingReceipt,
        existingRequestDigest,
      );
      if (!existing) {
        throw new ExecutionLedgerProjectionError(
          common.runId,
          'terminal receipt disappeared',
        );
      }
      return await existingTransitionResult(receiptState, existing);
    }
    if (state.head.version !== common.expectedVersion) {
      throw new ExecutionLedgerConflictError(common.runId, 'stale run version');
    }
    if (
      state.run.status !== RunStatus.RUNNING ||
      invocation.status !== InvocationStatus.RUNNING ||
      attempt.status !== AttemptStatus.STARTED
    ) {
      throw new ExecutionLedgerConflictError(
        common.runId,
        'attempt cannot commit a terminal outcome',
      );
    }
    assertCurrentAttemptFence(
      attempt,
      { coordinatorEpoch: common.coordinatorEpoch, fencingToken, generation },
      common.runId,
    );
    const evidenceRef = await putVerifiedPayload(payloadStore, {
      value: evidence,
      payloadSchema: ACTIVITY_EVIDENCE_PAYLOAD_SCHEMA,
      label: 'commitVerifiedAttemptTerminal.evidenceRef',
    });
    const requestDigest = createTransitionRequestDigest('attempt-terminal', {
      runId: common.runId,
      invocationId,
      attemptId,
      fencingToken,
      generation,
      expectedVersion: common.expectedVersion,
      transitionId: common.transitionId,
      terminal: terminalSummary,
      evidenceRef,
      actor: common.actor,
      coordinatorEpoch: common.coordinatorEpoch,
    });
    const statuses = statusesForTerminal(terminal);
    const sequence = state.head.sequence + 1;
    const nextRun = {
      ...cloneJsonObject(state.run, 'current run'),
      status: statuses.run,
      version: state.run.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
    };
    const nextInvocation = {
      ...cloneJsonObject(invocation, 'current invocation'),
      status: statuses.invocation,
      version: invocation.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
      terminal: terminalSummary,
    };
    const nextAttempt = {
      ...cloneJsonObject(attempt, 'current attempt'),
      status: statuses.attempt,
      version: attempt.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
      terminal: terminalSummary,
      evidenceRef,
    };
    const event = createEventRecord(
      common.runId,
      sequence,
      common.transitionId,
      requestDigest,
      'attempt-terminal',
      common.observedAt,
      common.actor,
      {
        coordinatorEpoch: common.coordinatorEpoch,
        invocationGeneration: generation,
      },
      { run: nextRun, invocation: nextInvocation, attempt: nextAttempt },
    );
    return await appendOrReplay({
      state,
      runId: common.runId,
      transitionId: common.transitionId,
      requestDigest,
      event,
      nextRun,
      nextInvocation,
      nextAttempt,
      currentAttempt: attempt,
      effectTransitions: settlement.effectTransitions,
    });
  }

  /**
   * Persist the conservative result of losing confidence in a begun attempt:
   * the physical attempt is abandoned, but its invocation remains durably
   * uncertain and blocks the run rather than being silently retried.
   * @param {{runId: string, invocationId: string, attemptId: string, fencingToken: string, generation: number, expectedVersion: number, transitionId: string, reason: Record<string, any>, actor?: {kind: string, id: string}, coordinatorEpoch?: number, observedAt?: number}} options - Uncertainty transition request.
   * @returns {Promise<{applied: boolean, receipt: Record<string, any>, run: Record<string, any>, invocation: Record<string, any>, attempt?: Record<string, any>}>} - Uncertainty outcome.
   */
  async function markAttemptUncertain(options) {
    const value = cloneBoundedJsonObject(
      options,
      EXECUTION_LEDGER_MAX_EVENT_PAYLOAD_BYTES,
      'markAttemptUncertain',
    );
    const common = normalizeTransitionOptions(
      value,
      [
        'runId',
        'invocationId',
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
      'markAttemptUncertain',
      now,
    );
    const invocationId = assertOpaqueId(
      value.invocationId,
      'markAttemptUncertain.invocationId',
    );
    const attemptId = assertOpaqueId(
      value.attemptId,
      'markAttemptUncertain.attemptId',
    );
    const fencingToken = assertOpaqueId(
      value.fencingToken,
      'markAttemptUncertain.fencingToken',
    );
    const generation = assertPositiveSafeInteger(
      value.generation,
      'markAttemptUncertain.generation',
    );
    const reason = cloneBoundedJsonObject(
      value.reason,
      EXECUTION_LEDGER_MAX_INLINE_PAYLOAD_BYTES,
      'markAttemptUncertain.reason',
    );
    const state = await readVerifiedRun(common.runId);
    if (!state) throw new ExecutionLedgerNotFoundError(common.runId);
    assertManualLifecycleRun(state, 'markAttemptUncertain');
    const requestDigest = createTransitionRequestDigest(
      'attempt-became-uncertain',
      {
        runId: common.runId,
        invocationId,
        attemptId,
        fencingToken,
        generation,
        expectedVersion: common.expectedVersion,
        transitionId: common.transitionId,
        decisions: [],
        reason,
        actor: common.actor,
        coordinatorEpoch: common.coordinatorEpoch,
      },
    );
    const existing = assertMatchingReceipt(
      state,
      await getTransitionReceipt(
        db,
        resolvedTableName,
        common.runId,
        common.transitionId,
      ),
      requestDigest,
    );
    if (existing) return await existingTransitionResult(state, existing);
    if (state.head.version !== common.expectedVersion) {
      throw new ExecutionLedgerConflictError(common.runId, 'stale run version');
    }
    const invocation = state.invocations.get(invocationId);
    const attempt = state.attempts.get(attemptMapKey(invocationId, attemptId));
    const hasUnresolvedManagedEffect = [...state.effects.values()].some(
      (effect) =>
        effect.invocationId === invocationId &&
        effect.requestedBy.attemptId === attemptId &&
        [EffectStatus.PENDING, EffectStatus.STARTED].includes(effect.status),
    );
    if (
      !invocation ||
      !attempt ||
      state.run.status !== RunStatus.RUNNING ||
      invocation.status !== InvocationStatus.RUNNING ||
      attempt.status !== AttemptStatus.STARTED
    ) {
      throw new ExecutionLedgerConflictError(
        common.runId,
        'attempt cannot become uncertain',
      );
    }
    if (hasUnresolvedManagedEffect) {
      throw new ExecutionLedgerConflictError(
        common.runId,
        'managed effect must become uncertain explicitly',
      );
    }
    assertCurrentAttemptFence(
      attempt,
      { coordinatorEpoch: common.coordinatorEpoch, fencingToken, generation },
      common.runId,
    );
    const sequence = state.head.sequence + 1;
    const nextRun = {
      ...cloneJsonObject(state.run, 'current run'),
      status: RunStatus.BLOCKED,
      version: state.run.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
    };
    const nextInvocation = {
      ...cloneJsonObject(invocation, 'current invocation'),
      status: InvocationStatus.UNCERTAIN,
      version: invocation.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
      uncertainty: reason,
    };
    const nextAttempt = {
      ...cloneJsonObject(attempt, 'current attempt'),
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
      'attempt-became-uncertain',
      common.observedAt,
      common.actor,
      {
        coordinatorEpoch: common.coordinatorEpoch,
        invocationGeneration: generation,
      },
      {
        run: nextRun,
        invocation: nextInvocation,
        attempt: nextAttempt,
        effects: [],
      },
    );
    return await appendOrReplay({
      state,
      runId: common.runId,
      transitionId: common.transitionId,
      requestDigest,
      event,
      nextRun,
      nextInvocation,
      nextAttempt,
      currentAttempt: attempt,
    });
  }

  /**
   * Resolve one uncertain managed effect from immutable destination evidence.
   * The stopped attempt remains byte-identical ABANDONED and the aggregate
   * remains BLOCKED/UNCERTAIN; only the effect acquires a durable disposition.
   * @param {{runId: string, invocationId: string, attemptId: string, effectId: string, fencingToken: string, generation: number, coordinatorEpoch: number, expectedVersion: number, expectedEffectVersion: number, uncertaintyEventId: string, uncertaintySequence: number, transitionId: string, reconciliationId: string, actor?: {kind: string, id: string}, reason: Record<string, any>, resolution: {kind: 'outcome', outcome: Record<string, any>} | {kind: 'not-applied', verifier: {kind: string, version: number}, evidence: Record<string, any>}, observedAt?: number}} options - Evidence-backed uncertain-effect reconciliation request.
   * @returns {Promise<{applied: boolean, receipt: Record<string, any>, run: Record<string, any>, invocation: Record<string, any>, attempt?: Record<string, any>, effect?: Record<string, any>}>} - Reconciliation outcome.
   */
  async function reconcileUncertainManagedEffect(options) {
    const value = cloneBoundedJsonObject(
      options,
      EXECUTION_LEDGER_MAX_REFERENCED_PAYLOAD_BYTES,
      'reconcileUncertainManagedEffect',
    );
    const common = normalizeTransitionOptions(
      value,
      [
        'runId',
        'invocationId',
        'attemptId',
        'effectId',
        'fencingToken',
        'generation',
        'coordinatorEpoch',
        'expectedVersion',
        'expectedEffectVersion',
        'uncertaintyEventId',
        'uncertaintySequence',
        'transitionId',
        'reconciliationId',
        'actor',
        'reason',
        'resolution',
        'observedAt',
      ],
      'reconcileUncertainManagedEffect',
      now,
    );
    const invocationId = assertOpaqueId(
      value.invocationId,
      'reconcileUncertainManagedEffect.invocationId',
    );
    const attemptId = assertOpaqueId(
      value.attemptId,
      'reconcileUncertainManagedEffect.attemptId',
    );
    const effectId = assertOpaqueId(
      value.effectId,
      'reconcileUncertainManagedEffect.effectId',
    );
    const fencingToken = assertOpaqueId(
      value.fencingToken,
      'reconcileUncertainManagedEffect.fencingToken',
    );
    const generation = assertPositiveSafeInteger(
      value.generation,
      'reconcileUncertainManagedEffect.generation',
    );
    const expectedEffectVersion = assertPositiveSafeInteger(
      value.expectedEffectVersion,
      'reconcileUncertainManagedEffect.expectedEffectVersion',
    );
    const reconciliationId = assertOpaqueId(
      value.reconciliationId,
      'reconcileUncertainManagedEffect.reconciliationId',
    );
    const uncertaintyEventId = assertOpaqueId(
      value.uncertaintyEventId,
      'reconcileUncertainManagedEffect.uncertaintyEventId',
    );
    const uncertaintySequence = assertPositiveSafeInteger(
      value.uncertaintySequence,
      'reconcileUncertainManagedEffect.uncertaintySequence',
    );
    const reason = cloneInlinePayload(
      value.reason,
      'reconcileUncertainManagedEffect.reason',
    );
    const resolution = cloneBoundedJsonObject(
      value.resolution,
      EXECUTION_LEDGER_MAX_REFERENCED_PAYLOAD_BYTES,
      'reconcileUncertainManagedEffect.resolution',
    );
    if (resolution.kind === 'outcome') {
      assertExactKeys(
        resolution,
        ['kind', 'outcome'],
        'reconcileUncertainManagedEffect.resolution',
      );
    } else if (resolution.kind === 'not-applied') {
      assertExactKeys(
        resolution,
        ['kind', 'verifier', 'evidence'],
        'reconcileUncertainManagedEffect.resolution',
      );
    } else {
      throw new TypeError(
        'reconcileUncertainManagedEffect.resolution.kind is not supported.',
      );
    }

    const state = await readVerifiedRun(common.runId);
    if (!state) throw new ExecutionLedgerNotFoundError(common.runId);
    assertManualLifecycleRun(state, 'reconcileUncertainManagedEffect');
    const invocation = state.invocations.get(invocationId);
    const attempt = state.attempts.get(attemptMapKey(invocationId, attemptId));
    const effect = state.effects.get(effectMapKey(invocationId, effectId));
    if (!invocation || !attempt || !effect) {
      throw new ExecutionLedgerConflictError(
        common.runId,
        'managed effect does not belong to this stopped attempt',
      );
    }
    const payloadReader = createLedgerPayloadReader(payloadStore, common.runId);
    const request = await payloadReader.readManagedEffectRequest(
      effect.requestRef,
    );
    /** @type {ReturnType<typeof normalizeManagedEffectOutcome> | undefined} */
    let outcome;
    /** @type {Record<string, any> | undefined} */
    let negativeEvidence;
    /** @type {{kind: string, version: number}} */
    let verifier;
    /** @type {string} */
    let resolutionStatus;
    if (resolution.kind === 'outcome') {
      if (resolution.outcome?.ok === true) {
        assertExactKeys(
          resolution.outcome,
          ['ok', 'result', 'evidence'],
          'reconcileUncertainManagedEffect.resolution.outcome',
        );
      } else if (resolution.outcome?.ok === false) {
        assertExactKeys(
          resolution.outcome,
          ['ok', 'error', 'evidence'],
          'reconcileUncertainManagedEffect.resolution.outcome',
        );
      } else {
        throw new TypeError(
          'reconcileUncertainManagedEffect.resolution.outcome.ok must be a boolean.',
        );
      }
      outcome = normalizeManagedEffectOutcome(
        {
          destinationEffectId: effect.destinationEffectId,
          adapter: effect.adapter,
          destination: effect.destination,
          verifier: effect.verifier,
          ok: resolution.outcome?.ok,
          ...(resolution.outcome?.ok === true
            ? { result: resolution.outcome.result }
            : { error: resolution.outcome?.error }),
          substantiatedReplayProperties: effect.substantiatedReplayProperties,
          evidence: resolution.outcome?.evidence,
        },
        'reconcileUncertainManagedEffect.resolution.outcome',
      );
      verifyManagedEffectOutcome(
        effectVerifierRegistry,
        effect,
        request,
        outcome,
        'reconcileUncertainManagedEffect.resolution.outcome',
      );
      verifier = cloneInlinePayload(
        effect.verifier,
        'reconcileUncertainManagedEffect outcome verifier',
      );
      resolutionStatus = outcome.ok
        ? EffectStatus.COMPLETED
        : EffectStatus.FAILED;
    } else {
      verifier = normalizeEffectVerifierDescriptor(
        resolution.verifier,
        'reconcileUncertainManagedEffect.resolution.verifier',
      );
      negativeEvidence = cloneReferencedPayloadObject(
        resolution.evidence,
        'reconcileUncertainManagedEffect.resolution.evidence',
      );
      verifyManagedEffectReconciliationEvidence(
        effectVerifierRegistry,
        effect,
        request,
        verifier,
        negativeEvidence,
        'reconcileUncertainManagedEffect.resolution.evidence',
      );
      resolutionStatus = EffectStatus.NOT_APPLIED;
    }

    const retainedReceipt = await getTransitionReceipt(
      db,
      resolvedTableName,
      common.runId,
      common.transitionId,
    );
    if (retainedReceipt) {
      const receiptState = await stateContainingTransitionReceipt(
        state,
        retainedReceipt,
      );
      if (
        retainedReceipt.type !== 'uncertain-effect-reconciled' ||
        retainedReceipt.invocation_id !== invocationId ||
        retainedReceipt.attempt_id !== attemptId ||
        retainedReceipt.effect_id !== effectId
      ) {
        throw new ExecutionLedgerTransitionConflictError(
          common.runId,
          common.transitionId,
        );
      }
      const existingEvent = receiptState.events[retainedReceipt.sequence - 1];
      const existingReconciliation = existingEvent
        ? eventSnapshots(existingEvent, common.runId).reconciliation
        : undefined;
      if (
        !existingReconciliation ||
        existingReconciliation.resolutionStatus !== resolutionStatus ||
        !hasSameCanonicalJson(existingReconciliation.verifier, verifier)
      ) {
        throw new ExecutionLedgerTransitionConflictError(
          common.runId,
          common.transitionId,
        );
      }
      const existingEvidence =
        resolutionStatus === EffectStatus.NOT_APPLIED
          ? await payloadReader.readManagedEffectReconciliationEvidence(
              existingReconciliation.evidenceRef,
            )
          : await payloadReader.readManagedEffectOutcome(
              existingReconciliation.evidenceRef,
            );
      if (
        !hasSameCanonicalJson(existingEvidence, negativeEvidence || outcome)
      ) {
        throw new ExecutionLedgerTransitionConflictError(
          common.runId,
          common.transitionId,
        );
      }
      const requestDigest = createTransitionRequestDigest(
        'uncertain-effect-reconciled',
        {
          runId: common.runId,
          invocationId,
          attemptId,
          effectId,
          fencingToken,
          generation,
          expectedVersion: common.expectedVersion,
          expectedEffectVersion,
          transitionId: common.transitionId,
          reconciliationId,
          uncertaintyEventId,
          uncertaintySequence,
          verifier,
          evidenceRef: existingReconciliation.evidenceRef,
          resolutionStatus,
          reason,
          actor: common.actor,
          coordinatorEpoch: common.coordinatorEpoch,
        },
      );
      const existing = assertMatchingReceipt(
        receiptState,
        retainedReceipt,
        requestDigest,
      );
      return await existingTransitionResult(
        receiptState,
        /** @type {Record<string, any>} */ (existing),
      );
    }

    if (state.head.version !== common.expectedVersion) {
      throw new ExecutionLedgerConflictError(common.runId, 'stale run version');
    }
    const uncertaintyEvent = state.events[uncertaintySequence - 1];
    const effectReconciliationLink = {
      invocationId,
      attemptId,
      effectId,
      generation,
      coordinatorEpoch: common.coordinatorEpoch,
      fencingToken,
      uncertaintyEventId,
      uncertaintySequence,
    };
    if (
      state.run.status !== RunStatus.BLOCKED ||
      invocation.status !== InvocationStatus.UNCERTAIN ||
      invocation.generation !== generation ||
      attempt.status !== AttemptStatus.ABANDONED ||
      effect.status !== EffectStatus.UNCERTAIN ||
      effect.version !== expectedEffectVersion ||
      !hasExactEffectUncertaintyEventLink({
        run: state.run,
        invocation,
        attempt,
        effect,
        reconciliation: effectReconciliationLink,
        uncertaintyEvent,
        runId: common.runId,
      })
    ) {
      throw new ExecutionLedgerConflictError(
        common.runId,
        'effect is not the retained uncertain managed effect',
      );
    }
    assertCurrentAttemptFence(
      attempt,
      { coordinatorEpoch: common.coordinatorEpoch, fencingToken, generation },
      common.runId,
    );
    const evidenceRef = await putVerifiedPayload(payloadStore, {
      value: negativeEvidence || outcome,
      payloadSchema:
        resolutionStatus === EffectStatus.NOT_APPLIED
          ? MANAGED_EFFECT_RECONCILIATION_EVIDENCE_PAYLOAD_SCHEMA
          : MANAGED_EFFECT_OUTCOME_PAYLOAD_SCHEMA,
      label: 'reconcileUncertainManagedEffect.evidenceRef',
    });
    const reconciliation = {
      reconciliationId,
      ...effectReconciliationLink,
      verifier,
      evidenceRef,
      resolutionStatus,
      reason,
    };
    const requestDigest = createTransitionRequestDigest(
      'uncertain-effect-reconciled',
      {
        runId: common.runId,
        invocationId,
        attemptId,
        effectId,
        fencingToken,
        generation,
        expectedVersion: common.expectedVersion,
        expectedEffectVersion,
        transitionId: common.transitionId,
        reconciliationId,
        uncertaintyEventId,
        uncertaintySequence,
        verifier,
        evidenceRef,
        resolutionStatus,
        reason,
        actor: common.actor,
        coordinatorEpoch: common.coordinatorEpoch,
      },
    );
    const sequence = state.head.sequence + 1;
    const nextRun = {
      ...cloneJsonObject(state.run, 'current run'),
      version: state.run.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
    };
    const nextInvocation = {
      ...cloneJsonObject(invocation, 'current invocation'),
      version: invocation.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
    };
    const nextEffect = cloneJsonObject(effect, 'current effect');
    delete nextEffect.uncertainty;
    nextEffect.status = resolutionStatus;
    nextEffect.reconciliation = reconciliation;
    if (outcome) {
      nextEffect.terminal = { ok: outcome.ok };
      nextEffect.outcomeRef = evidenceRef;
    }
    nextEffect.version = effect.version + 1;
    nextEffect.lastSequence = sequence;
    nextEffect.updatedAt = common.observedAt;
    const event = createEventRecord(
      common.runId,
      sequence,
      common.transitionId,
      requestDigest,
      'uncertain-effect-reconciled',
      common.observedAt,
      common.actor,
      {
        coordinatorEpoch: common.coordinatorEpoch,
        invocationGeneration: generation,
      },
      {
        run: nextRun,
        invocation: nextInvocation,
        effect: nextEffect,
        reconciliation,
      },
    );
    return await appendOrReplay({
      state,
      runId: common.runId,
      transitionId: common.transitionId,
      requestDigest,
      event,
      nextRun,
      nextInvocation,
      nextEffect,
      currentEffect: effect,
    });
  }

  /**
   * Resolve one retained uncertain physical attempt from a complete, exact
   * Activity Protocol transcript. The physical attempt remains ABANDONED: this
   * transition only gives the previously blocked invocation and run their one
   * authoritative logical terminal outcome.
   * @param {{runId: string, invocationId: string, attemptId: string, fencingToken: string, generation: number, coordinatorEpoch: number, expectedVersion: number, uncertaintyEventId: string, uncertaintySequence: number, transitionId: string, reconciliationId: string, actor?: {kind: string, id: string}, reason: Record<string, any>, evidence: Record<string, any>, observedAt?: number}} options - Evidence-backed uncertain-attempt reconciliation request.
   * @returns {Promise<{applied: boolean, receipt: Record<string, any>, run: Record<string, any>, invocation: Record<string, any>, attempt?: Record<string, any>}>} - Reconciliation outcome.
   */
  async function reconcileUncertainManualAttempt(options) {
    const value = cloneBoundedJsonObject(
      options,
      EXECUTION_LEDGER_MAX_REFERENCED_PAYLOAD_BYTES,
      'reconcileUncertainManualAttempt',
    );
    const common = normalizeTransitionOptions(
      value,
      [
        'runId',
        'invocationId',
        'attemptId',
        'fencingToken',
        'generation',
        'coordinatorEpoch',
        'expectedVersion',
        'uncertaintyEventId',
        'uncertaintySequence',
        'transitionId',
        'reconciliationId',
        'actor',
        'reason',
        'evidence',
        'observedAt',
      ],
      'reconcileUncertainManualAttempt',
      now,
    );
    const invocationId = assertOpaqueId(
      value.invocationId,
      'reconcileUncertainManualAttempt.invocationId',
    );
    const attemptId = assertOpaqueId(
      value.attemptId,
      'reconcileUncertainManualAttempt.attemptId',
    );
    const fencingToken = assertOpaqueId(
      value.fencingToken,
      'reconcileUncertainManualAttempt.fencingToken',
    );
    const generation = assertPositiveSafeInteger(
      value.generation,
      'reconcileUncertainManualAttempt.generation',
    );
    const reconciliationId = assertOpaqueId(
      value.reconciliationId,
      'reconcileUncertainManualAttempt.reconciliationId',
    );
    const uncertaintyEventId = assertOpaqueId(
      value.uncertaintyEventId,
      'reconcileUncertainManualAttempt.uncertaintyEventId',
    );
    const uncertaintySequence = assertPositiveSafeInteger(
      value.uncertaintySequence,
      'reconcileUncertainManualAttempt.uncertaintySequence',
    );
    const reason = cloneInlinePayload(
      value.reason,
      'reconcileUncertainManualAttempt.reason',
    );
    const state = await readVerifiedRun(common.runId);
    if (!state) throw new ExecutionLedgerNotFoundError(common.runId);
    assertManualLifecycleRun(state, 'reconcileUncertainManualAttempt');
    const invocation = state.invocations.get(invocationId);
    const attempt = state.attempts.get(attemptMapKey(invocationId, attemptId));
    if (!invocation || !attempt) {
      throw new ExecutionLedgerConflictError(
        common.runId,
        'attempt does not belong to this invocation',
      );
    }
    const payloadReader = createLedgerPayloadReader(payloadStore, common.runId);
    const verifiedEvidence = validateLedgerAttemptEvidence(
      value.evidence,
      await createLedgerAttemptStart(
        state.run,
        invocation,
        attempt,
        payloadReader,
      ),
      'reconcileUncertainManualAttempt.evidence',
    );
    const terminal = verifiedEvidence.terminal;
    const evidence = verifiedEvidence.evidence;
    await assertAttemptEvidenceMatchesManagedEffects(
      evidence,
      attempt,
      state,
      payloadReader,
      effectVerifierRegistry,
      common.runId,
    );
    await assertManagedEffectSuccessorTerminal({
      run: state.run,
      invocation,
      terminal,
      effects: state.effects,
      payloadReader,
    });
    if (
      !TERMINAL_TYPES.has(terminal.type) ||
      terminal.attemptId !== attemptId
    ) {
      throw new TypeError(
        'reconcileUncertainManualAttempt.evidence must end with a terminal for the exact retained attempt.',
      );
    }
    assertSupportedManualTerminal(
      terminal,
      evidence,
      state.run.cancellationRequest,
      'reconcileUncertainManualAttempt',
    );
    const terminalSummary = createTerminalSummary(terminal);
    const existingReceipt = await getTransitionReceipt(
      db,
      resolvedTableName,
      common.runId,
      common.transitionId,
    );
    if (existingReceipt) {
      const receiptState = await stateContainingTransitionReceipt(
        state,
        existingReceipt,
      );
      if (
        existingReceipt.type !== 'uncertain-attempt-reconciled' ||
        existingReceipt.invocation_id !== invocationId ||
        existingReceipt.attempt_id !== attemptId
      ) {
        throw new ExecutionLedgerTransitionConflictError(
          common.runId,
          common.transitionId,
        );
      }
      const existingEvent = receiptState.events[existingReceipt.sequence - 1];
      if (
        !existingEvent ||
        existingEvent.event_id !== existingReceipt.event_id ||
        existingEvent.transition_id !== common.transitionId
      ) {
        throw new ExecutionLedgerProjectionError(
          common.runId,
          'reconciliation receipt event is unavailable',
        );
      }
      const existingReconciliation = eventSnapshots(
        existingEvent,
        common.runId,
      ).reconciliation;
      if (!existingReconciliation) {
        throw new ExecutionLedgerProjectionError(
          common.runId,
          'reconciliation receipt lacks reconciliation payload',
        );
      }
      if (
        !hasSameCanonicalJson(
          await payloadReader.readEvidence(existingReconciliation.evidenceRef),
          evidence,
        )
      ) {
        throw new ExecutionLedgerTransitionConflictError(
          common.runId,
          common.transitionId,
        );
      }
      const existingRequestDigest = createTransitionRequestDigest(
        'uncertain-attempt-reconciled',
        {
          runId: common.runId,
          invocationId,
          attemptId,
          fencingToken,
          generation,
          expectedVersion: common.expectedVersion,
          transitionId: common.transitionId,
          reconciliationId,
          uncertaintyEventId,
          uncertaintySequence,
          verifier: existingReconciliation.verifier,
          evidenceRef: existingReconciliation.evidenceRef,
          terminal: terminalSummary,
          reason,
          actor: common.actor,
          coordinatorEpoch: common.coordinatorEpoch,
        },
      );
      const existing = assertMatchingReceipt(
        receiptState,
        existingReceipt,
        existingRequestDigest,
      );
      if (!existing) {
        throw new ExecutionLedgerProjectionError(
          common.runId,
          'reconciliation receipt disappeared',
        );
      }
      return await existingTransitionResult(receiptState, existing);
    }
    if (state.head.version !== common.expectedVersion) {
      throw new ExecutionLedgerConflictError(common.runId, 'stale run version');
    }
    const uncertaintyEvent = state.events[uncertaintySequence - 1];
    if (
      state.run.status !== RunStatus.BLOCKED ||
      invocation.status !== InvocationStatus.UNCERTAIN ||
      invocation.generation !== generation ||
      attempt.status !== AttemptStatus.ABANDONED ||
      !hasExactUncertaintyEventLink({
        run: state.run,
        invocation,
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
        runId: common.runId,
      })
    ) {
      throw new ExecutionLedgerConflictError(
        common.runId,
        'attempt is not the retained uncertain attempt',
      );
    }
    assertCurrentAttemptFence(
      attempt,
      { coordinatorEpoch: common.coordinatorEpoch, fencingToken, generation },
      common.runId,
    );
    const evidenceRef = await putVerifiedPayload(payloadStore, {
      value: evidence,
      payloadSchema: ACTIVITY_EVIDENCE_PAYLOAD_SCHEMA,
      label: 'reconcileUncertainManualAttempt.evidenceRef',
    });
    const reconciliation = {
      reconciliationId,
      invocationId,
      attemptId,
      generation,
      coordinatorEpoch: common.coordinatorEpoch,
      fencingToken,
      uncertaintyEventId,
      uncertaintySequence,
      verifier: cloneInlinePayload(
        UNCERTAIN_ATTEMPT_RECONCILIATION_VERIFIER,
        'reconcileUncertainManualAttempt.verifier',
      ),
      evidenceRef,
      terminal: terminalSummary,
      reason,
    };
    const requestDigest = createTransitionRequestDigest(
      'uncertain-attempt-reconciled',
      {
        runId: common.runId,
        invocationId,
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
        reason,
        actor: common.actor,
        coordinatorEpoch: common.coordinatorEpoch,
      },
    );
    const statuses = statusesForTerminal(terminal);
    const sequence = state.head.sequence + 1;
    const nextRun = {
      ...cloneJsonObject(state.run, 'current run'),
      status: statuses.run,
      version: state.run.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
    };
    const nextInvocation = cloneJsonObject(invocation, 'current invocation');
    delete nextInvocation.uncertainty;
    nextInvocation.status = statuses.invocation;
    nextInvocation.version = invocation.version + 1;
    nextInvocation.lastSequence = sequence;
    nextInvocation.updatedAt = common.observedAt;
    nextInvocation.terminal = terminalSummary;
    const event = createEventRecord(
      common.runId,
      sequence,
      common.transitionId,
      requestDigest,
      'uncertain-attempt-reconciled',
      common.observedAt,
      common.actor,
      {
        coordinatorEpoch: common.coordinatorEpoch,
        invocationGeneration: generation,
      },
      { run: nextRun, invocation: nextInvocation, reconciliation },
    );
    return await appendOrReplay({
      state,
      runId: common.runId,
      transitionId: common.transitionId,
      requestDigest,
      event,
      nextRun,
      nextInvocation,
    });
  }

  /**
   * Recover a claim that demonstrably never crossed `STARTED`. It is safe to
   * abandon the physical attempt and return its invocation to `RUNNABLE`; this
   * method deliberately refuses a begun attempt, which must become uncertain.
   * @param {{runId: string, invocationId: string, attemptId: string, fencingToken: string, generation: number, expectedVersion: number, transitionId: string, reason: Record<string, any>, actor?: {kind: string, id: string}, coordinatorEpoch?: number, observedAt?: number}} options - Safe pre-start recovery request.
   * @returns {Promise<{applied: boolean, receipt: Record<string, any>, run: Record<string, any>, invocation: Record<string, any>, attempt?: Record<string, any>}>} - Recovery outcome.
   */
  async function abandonUnstartedAttempt(options) {
    const value = cloneBoundedJsonObject(
      options,
      EXECUTION_LEDGER_MAX_EVENT_PAYLOAD_BYTES,
      'abandonUnstartedAttempt',
    );
    const common = normalizeTransitionOptions(
      value,
      [
        'runId',
        'invocationId',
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
      'abandonUnstartedAttempt',
      now,
    );
    const invocationId = assertOpaqueId(
      value.invocationId,
      'abandonUnstartedAttempt.invocationId',
    );
    const attemptId = assertOpaqueId(
      value.attemptId,
      'abandonUnstartedAttempt.attemptId',
    );
    const fencingToken = assertOpaqueId(
      value.fencingToken,
      'abandonUnstartedAttempt.fencingToken',
    );
    const generation = assertPositiveSafeInteger(
      value.generation,
      'abandonUnstartedAttempt.generation',
    );
    const reason = cloneInlinePayload(
      value.reason,
      'abandonUnstartedAttempt.reason',
    );
    const state = await readVerifiedRun(common.runId);
    if (!state) throw new ExecutionLedgerNotFoundError(common.runId);
    assertManualLifecycleRun(state, 'abandonUnstartedAttempt');
    const requestDigest = createTransitionRequestDigest(
      'attempt-abandoned-before-start',
      {
        runId: common.runId,
        invocationId,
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
    const existing = assertMatchingReceipt(
      state,
      await getTransitionReceipt(
        db,
        resolvedTableName,
        common.runId,
        common.transitionId,
      ),
      requestDigest,
    );
    if (existing) return await existingTransitionResult(state, existing);
    if (state.head.version !== common.expectedVersion) {
      throw new ExecutionLedgerConflictError(common.runId, 'stale run version');
    }
    const invocation = state.invocations.get(invocationId);
    const attempt = state.attempts.get(attemptMapKey(invocationId, attemptId));
    if (
      !invocation ||
      !attempt ||
      state.run.status !== RunStatus.RUNNING ||
      invocation.status !== InvocationStatus.RUNNING ||
      attempt.status !== AttemptStatus.CLAIMED
    ) {
      throw new ExecutionLedgerConflictError(
        common.runId,
        'attempt cannot be safely abandoned',
      );
    }
    assertCurrentAttemptFence(
      attempt,
      { coordinatorEpoch: common.coordinatorEpoch, fencingToken, generation },
      common.runId,
    );
    const sequence = state.head.sequence + 1;
    const nextRun = {
      ...cloneJsonObject(state.run, 'current run'),
      version: state.run.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
    };
    const nextInvocation = {
      ...cloneJsonObject(invocation, 'current invocation'),
      status: InvocationStatus.RUNNABLE,
      version: invocation.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
    };
    const nextAttempt = {
      ...cloneJsonObject(attempt, 'current attempt'),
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
      'attempt-abandoned-before-start',
      common.observedAt,
      common.actor,
      {
        coordinatorEpoch: common.coordinatorEpoch,
        invocationGeneration: generation,
      },
      { run: nextRun, invocation: nextInvocation, attempt: nextAttempt },
    );
    return await appendOrReplay({
      state,
      runId: common.runId,
      transitionId: common.transitionId,
      requestDigest,
      event,
      nextRun,
      nextInvocation,
      nextAttempt,
      currentAttempt: attempt,
    });
  }

  /**
   * Reconcile one known run's replaceable ready-work locator from its
   * authoritative event fold. This is a liveness repair only: the run head is
   * condition-checked and the repaired row still grants no execution
   * authority. Supplying an observed stale row also removes that exact extra
   * locator in the same transaction.
   * @param {{appId: string, revisionId: string, runId: string, observed?: Record<string, any>}} options - Exact run and optional stale locator.
   * @returns {Promise<{applied: boolean, runId: string, expected?: Record<string, any>}>} - Repair result.
   */
  async function repairReadyWork(options) {
    const value = cloneBoundedJsonObject(
      options,
      EXECUTION_LEDGER_MAX_INLINE_PAYLOAD_BYTES,
      'repairReadyWork',
    );
    assertSupportedKeys(
      value,
      ['appId', 'revisionId', 'runId', 'observed'],
      'repairReadyWork',
    );
    assertLogicalId(value.appId, 'repairReadyWork.appId');
    assertApplicationRevisionId(value.revisionId, 'repairReadyWork.revisionId');
    const runId = assertOpaqueId(value.runId, 'repairReadyWork.runId');
    const state = await readVerifiedRun(runId);
    if (!state) throw new ExecutionLedgerNotFoundError(runId);
    if (
      state.run.appId !== value.appId ||
      state.run.revisionId !== value.revisionId
    ) {
      throw new ExecutionLedgerConflictError(
        runId,
        'ready-work repair scope mismatch',
      );
    }
    const invocations = [...state.invocations.values()];
    const cursor = state.workflowCursor;
    const invocation = cursor?.invocationId
      ? state.invocations.get(cursor.invocationId)
      : state.run.trigger.kind !== 'workflow' && invocations.length === 1
        ? invocations[0]
        : undefined;
    if (state.run.trigger.kind !== 'workflow' && !invocation) {
      throw new ExecutionLedgerProjectionError(
        runId,
        'ready-work repair cannot identify the current invocation',
      );
    }
    const expected = cursor
      ? createWorkflowReadyWorkRecord(
          state.run,
          cursor,
          invocation,
          invocation ? getReadyWorkAttempt(state, invocation) : undefined,
          cursor.timerId ? state.timers.get(cursor.timerId) : undefined,
        )
      : invocation
        ? createLifecycleReadyWorkRecord(
            state.run,
            invocation,
            getReadyWorkAttempt(state, invocation),
          )
        : undefined;
    const observed = Object.prototype.hasOwnProperty.call(value, 'observed')
      ? createExecutionLedgerReadyWorkRecord(value.observed)
      : undefined;
    if (
      observed &&
      (observed.app_id !== value.appId ||
        observed.revision_id !== value.revisionId ||
        observed.ledger_run_id !== runId)
    ) {
      throw new TypeError(
        'repairReadyWork.observed must name the exact requested run scope.',
      );
    }
    const expectedStored = expected
      ? await db.get({
          tableName: resolvedTableName,
          keyName: KEY_NAME,
          keyValue: expected[KEY_NAME],
          sortKeyName: SORT_KEY_NAME,
          sortKeyValue: expected[SORT_KEY_NAME],
          consistentRead: true,
        })
      : undefined;
    const expectedIsExact = Boolean(
      expectedStored && hasSameCanonicalJson(expectedStored, expected),
    );
    const observedNamesExpected = Boolean(
      observed &&
      expected &&
      observed[KEY_NAME] === expected[KEY_NAME] &&
      observed[SORT_KEY_NAME] === expected[SORT_KEY_NAME],
    );
    if (expected && expectedIsExact && (!observed || observedNamesExpected)) {
      return {
        applied: false,
        runId,
        expected: createReadyWorkPageItem(expected),
      };
    }
    if (!expected && !observed) return { applied: false, runId };

    /** @type {import('../storage/base.js').TransactionConditionCheck[]} */
    const conditionChecks = [
      {
        keyName: KEY_NAME,
        keyValue: runId,
        sortKeyName: SORT_KEY_NAME,
        sortKeyValue: getRunHeadSortKey(),
        conditions: [
          eq('version', state.head.version),
          eq('sequence', state.head.sequence),
          eq('revision_id', state.head.revision_id),
        ],
      },
    ];
    /** @type {import('../storage/base.js').TransactionPutRequest[]} */
    const putRequests = [];
    /** @type {import('../storage/base.js').TransactionDeleteRequest[]} */
    const deleteRequests = [];
    // The event-folded head is the only repair CAS. Projection bytes are
    // deliberately not conditions: they may be malformed, and every normal
    // lifecycle mutation advances this head while maintaining the row in the
    // same transaction. Concurrent repairs against one unchanged head are
    // therefore safely convergent writes of the same canonical locator.
    if (expected && !expectedIsExact) {
      putRequests.push({
        keyName: KEY_NAME,
        sortKeyName: SORT_KEY_NAME,
        record: expected,
      });
    }
    if (observed && !observedNamesExpected) {
      deleteRequests.push({
        keyName: KEY_NAME,
        keyValue: observed[KEY_NAME],
        sortKeyName: SORT_KEY_NAME,
        sortKeyValue: observed[SORT_KEY_NAME],
      });
    }

    try {
      await transactionWrite(
        {
          tableName: resolvedTableName,
          conditionChecks,
          ...(putRequests.length === 0 ? {} : { putRequests }),
          ...(deleteRequests.length === 0 ? {} : { deleteRequests }),
        },
        value.appId,
      );
    } catch (error) {
      if (isConditionalCheckFailed(error)) {
        await assertCurrentCoordinatorAuthority();
        throw new ExecutionLedgerConflictError(
          runId,
          'ready-work repair raced another transition',
        );
      }
      throw error;
    }
    return {
      applied: true,
      runId,
      ...(expected === undefined
        ? {}
        : { expected: createReadyWorkPageItem(expected) }),
    };
  }

  /**
   * Read the earliest bounded set of currently eligible work for one exact
   * embedded application revision. Rows are strict locators only: callers
   * must rebuild the named run and win its ordinary fenced transition before
   * dispatch, recovery, timer firing, or continuation work.
   * @param {{appId: string, revisionId: string, limit?: number, observedAt?: number, cursor?: string}} options - Exact revision-scoped query.
   * @returns {Promise<{items: Record<string, any>[], nextCursor?: string}>} - Eligible locators in canonical order.
   */
  async function listReadyWork(options) {
    if (typeof db.queryPage !== 'function') {
      throw new Error(
        'createExecutionLedger requires a DB client with queryPage for ready work.',
      );
    }
    const request = normalizeReadyWorkPageOptions(options, now());
    const scope = createExecutionLedgerReadyWorkScope({
      appId: request.appId,
      revisionId: request.revisionId,
    });
    const startAfter = parseReadyWorkCursor(request.cursor, scope);
    const page = await db.queryPage({
      tableName: resolvedTableName,
      consistentRead: true,
      keyConditions: [
        pkEq(KEY_NAME, scope.readyWorkId),
        skBegins(SORT_KEY_NAME, EXECUTION_LEDGER_READY_WORK_SORT_KEY_PREFIX),
      ],
      limit: request.limit,
      ...(startAfter === undefined ? {} : { startAfter }),
    });
    if (
      !page ||
      typeof page !== 'object' ||
      !Array.isArray(page.items) ||
      page.items.length > request.limit
    ) {
      throw new Error('DB queryPage returned an invalid ready-work page.');
    }

    /** @type {Record<string, any>[]} */
    const records = [];
    let previousSortKey = startAfter;
    let sawFutureBoundary = false;
    for (const raw of page.items) {
      if (
        !raw ||
        typeof raw !== 'object' ||
        Array.isArray(raw) ||
        typeof raw[SORT_KEY_NAME] !== 'string' ||
        !raw[SORT_KEY_NAME].startsWith(
          EXECUTION_LEDGER_READY_WORK_SORT_KEY_PREFIX,
        )
      ) {
        throw new Error('DB queryPage returned an invalid ready-work key.');
      }
      const sortKey = raw[SORT_KEY_NAME];
      if (
        previousSortKey !== undefined &&
        comparePortablePageKeys(sortKey, previousSortKey) <= 0
      ) {
        throw new Error('DB queryPage returned invalid ready-work order.');
      }
      previousSortKey = sortKey;
      try {
        if (
          parseExecutionLedgerReadyWorkSortKey(sortKey).availableAt >
          request.observedAt
        ) {
          sawFutureBoundary = true;
        }
      } catch {
        // A malformed locator is never returned as authority. Keeping its raw
        // key as the page boundary still lets the next page and healthy work
        // progress; a known run can be repaired from its event stream.
      }
      try {
        records.push(
          normalizeExecutionLedgerReadyWorkRecord(raw, {
            appId: request.appId,
            revisionId: request.revisionId,
          }),
        );
      } catch {
        // The index is a replaceable liveness projection. Corrupt rows are
        // skipped, never dispatched, and do not prevent cursor progress.
      }
    }
    const nextStartAfter = page.nextStartAfter;
    if (
      nextStartAfter !== undefined &&
      (typeof nextStartAfter !== 'string' ||
        page.items.length === 0 ||
        nextStartAfter !== page.items[page.items.length - 1][SORT_KEY_NAME])
    ) {
      throw new Error('DB queryPage returned an invalid ready-work cursor.');
    }
    return {
      items: records
        .filter((record) => record.available_at <= request.observedAt)
        .map(createReadyWorkPageItem),
      ...(nextStartAfter === undefined || sawFutureBoundary
        ? {}
        : { nextCursor: createReadyWorkCursor(scope, nextStartAfter) }),
    };
  }

  /**
   * Collect declared workload progress from one already-verified fold using
   * that fold's own payload reader so verified evidence costs no extra read.
   * @param {import('./records/workload-health.js').WorkloadScan | undefined} workloads - Optional workload collector.
   * @param {{run: Record<string, any>, events: Record<string, any>[], invocations: Map<string, Record<string, any>>}} state - Verified run fold.
   * @param {ReturnType<typeof createLedgerPayloadReader>} payloadReader - Verified reader created for this fold alone.
   * @returns {Promise<void>}
   */
  async function observeWorkloadState(workloads, state, payloadReader) {
    if (!workloads) return;
    await observeWorkloadRun(workloads, state, async (invocation) => {
      const terminal = await readRunOutputActivityTerminal(
        state,
        invocation,
        payloadReader,
      );
      return terminal.result;
    });
  }

  /**
   * A live run can commit after its page was read. Its directory row changes
   * in the same transaction, while the row's key never does. Refresh only that
   * row: verifying the rest of the page again takes longer than the next
   * transition of a busy run, so a page-wide retry need never succeed.
   * @param {Record<string, any>} listed - Normalized row from the page.
   * @param {import('./records/workload-health.js').WorkloadScan} [workloads] - Collects declared progress from this fold.
   * @returns {Promise<Record<string, any>>} - Row that matches its verified run.
   */
  async function readVerifiedRunDirectoryRow(listed, workloads) {
    const runId = listed.ledger_run_id;
    let directory = listed;
    for (let retry = 1; ; retry += 1) {
      if (retry > 1) {
        const row = await db.get({
          tableName: resolvedTableName,
          keyName: KEY_NAME,
          keyValue: listed[KEY_NAME],
          sortKeyName: SORT_KEY_NAME,
          sortKeyValue: listed[SORT_KEY_NAME],
          consistentRead: true,
        });
        if (!row) {
          throw new ExecutionLedgerProjectionError(
            runId,
            'run directory row missing',
          );
        }
        directory = normalizeRunDirectoryRecord(row, listed.app_id);
      }
      const payloadReader = createLedgerPayloadReader(payloadStore, runId);
      let state;
      try {
        // A commit during the paged query also invalidates the directory row.
        // Refresh both within the same retry budget, without nested retries.
        state = await readVerifiedRun(runId, payloadReader, 1);
      } catch (error) {
        if (
          !(error instanceof ExecutionLedgerConflictError) ||
          error.runId !== runId ||
          retry >= RUN_DIRECTORY_MAX_ROW_RETRIES
        ) {
          throw error;
        }
        continue;
      }
      if (!state) {
        throw new ExecutionLedgerProjectionError(
          runId,
          'directory run missing',
        );
      }
      try {
        assertRunDirectoryMatchesRun(directory, state.run);
      } catch (error) {
        if (retry >= RUN_DIRECTORY_MAX_ROW_RETRIES) throw error;
        continue;
      }
      await observeWorkloadState(workloads, state, payloadReader);
      return directory;
    }
  }

  /**
   * Read a bounded, redacted page of one application's durable run history.
   * The directory is only a locator: every row is matched to a fully rebuilt
   * run projection before it is returned. This is deliberately not a ready
   * queue and has no scheduling or cancellation authority.
   * @param {{appId: string, limit?: number, cursor?: string}} options - Scoped page request.
   * @param {import('./records/workload-health.js').WorkloadScan} [workloads] - Collects declared progress. The page itself never contains it.
   * @returns {Promise<{items: ReturnType<typeof createRunDirectoryPageItem>[], nextCursor?: string}>} - Verified history page.
   */
  async function listRuns(options, workloads) {
    if (typeof db.queryPage !== 'function') {
      throw new Error(
        'createExecutionLedger requires a DB client with queryPage for run history.',
      );
    }
    const request = normalizeRunDirectoryPageOptions(options);
    const scope = createExecutionLedgerRunDirectoryScope({
      appId: request.appId,
    });
    const startAfter = parseRunDirectoryCursor(request.cursor, scope);
    if (startAfter !== undefined) {
      const cursorRow = await db.get({
        tableName: resolvedTableName,
        keyName: KEY_NAME,
        keyValue: scope.directoryId,
        sortKeyName: SORT_KEY_NAME,
        sortKeyValue: startAfter,
        consistentRead: true,
      });
      if (!cursorRow) {
        throw new TypeError(
          'listRuns.cursor no longer identifies a durable run-history boundary.',
        );
      }
      normalizeRunDirectoryRecord(cursorRow, request.appId);
    }

    const page = await db.queryPage({
      tableName: resolvedTableName,
      consistentRead: true,
      keyConditions: [
        pkEq(KEY_NAME, scope.directoryId),
        {
          keyType: KEY_TYPE.SORT,
          conditionType: CONDITION_TYPE.BEGINS_WITH,
          propertyName: SORT_KEY_NAME,
          propertyValue: EXECUTION_LEDGER_RUN_DIRECTORY_SORT_KEY_PREFIX,
        },
      ],
      limit: request.limit,
      ...(startAfter === undefined ? {} : { startAfter }),
    });
    if (
      !page ||
      typeof page !== 'object' ||
      !Array.isArray(page.items) ||
      page.items.length > request.limit
    ) {
      throw new Error('DB queryPage returned an invalid run-history page.');
    }

    /** @type {Record<string, any>[]} */
    const directories = [];
    let previousSortKey = startAfter;
    const seenRunIds = new Set();
    for (const raw of page.items) {
      const directory = normalizeRunDirectoryRecord(raw, request.appId);
      const sortKey = directory[SORT_KEY_NAME];
      if (
        (previousSortKey !== undefined &&
          comparePortablePageKeys(sortKey, previousSortKey) <= 0) ||
        seenRunIds.has(directory.ledger_run_id)
      ) {
        throw new ExecutionLedgerProjectionError(
          directory.ledger_run_id,
          'run directory page order',
        );
      }
      previousSortKey = sortKey;
      seenRunIds.add(directory.ledger_run_id);
      directories.push(directory);
    }
    const nextStartAfter = page.nextStartAfter;
    if (
      nextStartAfter !== undefined &&
      (typeof nextStartAfter !== 'string' ||
        directories.length === 0 ||
        nextStartAfter !== directories[directories.length - 1][SORT_KEY_NAME])
    ) {
      throw new Error('DB queryPage returned an invalid run-history cursor.');
    }

    const verified = [];
    for (const directory of directories) {
      verified.push(await readVerifiedRunDirectoryRow(directory, workloads));
    }
    return {
      items: verified.map(createRunDirectoryPageItem),
      ...(nextStartAfter === undefined
        ? {}
        : { nextCursor: createRunDirectoryCursor(scope, nextStartAfter) }),
    };
  }

  /**
   * @param {string} runId - Run identity.
   * @returns {Promise<Record<string, any> | null>} - Current run projection after an event/projection verification.
   */
  async function getRun(runId) {
    const normalizedRunId = assertOpaqueId(runId, 'runId');
    const state = await readVerifiedRun(normalizedRunId);
    return state ? cloneJsonObject(state.run, 'run') : null;
  }

  /**
   * @param {string} runId - Run identity.
   * @param {string} invocationId - Invocation identity.
   * @returns {Promise<Record<string, any> | null>} - Current invocation projection after verification.
   */
  async function getInvocation(runId, invocationId) {
    const normalizedRunId = assertOpaqueId(runId, 'runId');
    const normalizedInvocationId = assertOpaqueId(invocationId, 'invocationId');
    const state = await readVerifiedRun(normalizedRunId);
    const invocation = state?.invocations.get(normalizedInvocationId);
    return invocation ? cloneJsonObject(invocation, 'invocation') : null;
  }

  /**
   * @param {string} runId - Run identity.
   * @param {string} timerId - Timer identity.
   * @returns {Promise<Record<string, any> | null>} - Verified timer snapshot.
   */
  async function getWorkflowTimer(runId, timerId) {
    const normalizedRunId = assertOpaqueId(runId, 'runId');
    assertWorkflowTimerId(timerId, 'timerId');
    const normalizedTimerId = timerId;
    const timer = (await readVerifiedRun(normalizedRunId))?.timers.get(
      normalizedTimerId,
    );
    return timer ? cloneJsonObject(timer, 'workflow timer') : null;
  }

  /**
   * @param {string} runId - Run identity.
   * @param {string} signalWaitId - Signal-wait identity.
   * @returns {Promise<Record<string, any> | null>} - Verified signal-wait snapshot.
   */
  async function getWorkflowSignalWait(runId, signalWaitId) {
    const normalizedRunId = assertOpaqueId(runId, 'runId');
    assertWorkflowSignalWaitId(signalWaitId, 'signalWaitId');
    const normalizedWaitId = signalWaitId;
    const wait = (await readVerifiedRun(normalizedRunId))?.signalWaits.get(
      normalizedWaitId,
    );
    return wait ? cloneJsonObject(wait, 'workflow signal wait') : null;
  }

  /**
   * @param {string} runId - Run identity.
   * @param {string} deliveryId - Signal-delivery identity.
   * @returns {Promise<Record<string, any> | null>} - Verified signal-delivery snapshot.
   */
  async function getWorkflowSignalDelivery(runId, deliveryId) {
    const normalizedRunId = assertOpaqueId(runId, 'runId');
    const normalizedDeliveryId = assertOpaqueId(deliveryId, 'deliveryId');
    const delivery = (
      await readVerifiedRun(normalizedRunId)
    )?.signalDeliveries.get(normalizedDeliveryId);
    return delivery
      ? cloneJsonObject(delivery, 'workflow signal delivery')
      : null;
  }

  /**
   * Read one manual invocation's immutable request and its exact creation
   * actor after verifying the complete event stream, every projection, and
   * the referenced request bytes. The creation actor is required when a
   * resident owner replays `createManualRun`: changing it would change the
   * immutable creation receipt instead of reaching the retained request.
   * @param {string} runId - Run identity.
   * @param {string} invocationId - Invocation identity.
   * @returns {Promise<{run: Record<string, any>, invocation: Record<string, any>, request: {input: any, callerMetadata: Record<string, any>}, actor: {kind: string, id: string}} | null>} - Verified manual request authority, or null when the run or invocation does not exist.
   */
  async function readManualRunRequest(runId, invocationId) {
    const normalizedRunId = assertOpaqueId(runId, 'runId');
    const normalizedInvocationId = assertOpaqueId(invocationId, 'invocationId');
    const state = await readVerifiedRun(normalizedRunId);
    const invocation = state?.invocations.get(normalizedInvocationId);
    if (!state || !invocation) return null;

    const creationEvent = state.events[0];
    if (
      state.run.trigger?.kind !== 'manual' ||
      creationEvent?.sequence !== 1 ||
      creationEvent?.type !== 'manual-run-created'
    ) {
      throw new ExecutionLedgerProjectionError(
        normalizedRunId,
        'manual run creation authority is unavailable',
      );
    }
    const creation = eventSnapshots(creationEvent, normalizedRunId);
    if (
      creation.run.runId !== state.run.runId ||
      creation.invocation.invocationId !== normalizedInvocationId ||
      !hasSameCanonicalJson(
        creation.invocation.requestRef,
        invocation.requestRef,
      )
    ) {
      throw new ExecutionLedgerProjectionError(
        normalizedRunId,
        'manual run creation authority disagrees with invocation',
      );
    }
    const request = await createLedgerPayloadReader(
      payloadStore,
      normalizedRunId,
    ).readActivityRequest(invocation.requestRef);
    return {
      run: cloneJsonObject(state.run, 'manual request run'),
      invocation: cloneJsonObject(invocation, 'manual request invocation'),
      request: {
        input: cloneReferencedPayload(request.input, 'manual request input'),
        callerMetadata: cloneJsonObject(
          request.callerMetadata,
          'manual request caller metadata',
        ),
      },
      actor: {
        kind: creationEvent.actor.kind,
        id: creationEvent.actor.id,
      },
    };
  }

  /**
   * @param {string} runId - Run identity.
   * @param {string} invocationId - Invocation identity.
   * @param {string} attemptId - Attempt identity.
   * @returns {Promise<Record<string, any> | null>} - Current retained attempt projection after verification.
   */
  async function getAttempt(runId, invocationId, attemptId) {
    const normalizedRunId = assertOpaqueId(runId, 'runId');
    const normalizedInvocationId = assertOpaqueId(invocationId, 'invocationId');
    const normalizedAttemptId = assertOpaqueId(attemptId, 'attemptId');
    const state = await readVerifiedRun(normalizedRunId);
    const attempt = state?.attempts.get(
      attemptMapKey(normalizedInvocationId, normalizedAttemptId),
    );
    return attempt ? cloneJsonObject(attempt, 'attempt') : null;
  }

  /**
   * @param {string} runId - Run identity.
   * @param {string} invocationId - Invocation identity.
   * @param {string} effectId - Logical effect identity.
   * @returns {Promise<Record<string, any> | null>} - Current retained effect projection after verification.
   */
  async function getEffect(runId, invocationId, effectId) {
    const normalizedRunId = assertOpaqueId(runId, 'runId');
    const normalizedInvocationId = assertOpaqueId(invocationId, 'invocationId');
    const normalizedEffectId = assertOpaqueId(effectId, 'effectId');
    const state = await readVerifiedRun(normalizedRunId);
    const effect = state?.effects.get(
      effectMapKey(normalizedInvocationId, normalizedEffectId),
    );
    return effect ? cloneJsonObject(effect, 'effect') : null;
  }

  /**
   * Read the immutable logical request and, when terminal, reverify and expose
   * the exact Activity Protocol result that may be redelivered after response
   * loss. A terminal projection alone is never sufficient authority: this
   * method rehashes both payload references and reruns the versioned verifier.
   * @param {string} runId - Run identity.
   * @param {string} invocationId - Invocation identity.
   * @param {string} effectId - Logical effect identity.
   * @returns {Promise<{run: Record<string, any>, invocation: Record<string, any>, attempt: Record<string, any>, effect: Record<string, any>, request: Record<string, any>, outcome?: Record<string, any>, resultFrame?: Readonly<Record<string, any>>}|null>} - Verified resumable delivery state.
   */
  async function readManagedEffectDelivery(runId, invocationId, effectId) {
    const normalizedRunId = assertOpaqueId(runId, 'runId');
    const normalizedInvocationId = assertOpaqueId(invocationId, 'invocationId');
    const normalizedEffectId = assertOpaqueId(effectId, 'effectId');
    const state = await readVerifiedRun(normalizedRunId);
    const invocation = state?.invocations.get(normalizedInvocationId);
    const effect = state?.effects.get(
      effectMapKey(normalizedInvocationId, normalizedEffectId),
    );
    if (!state || !invocation || !effect) return null;
    const attempt = state.attempts.get(
      attemptMapKey(normalizedInvocationId, effect.requestedBy.attemptId),
    );
    if (!attempt) {
      throw new ExecutionLedgerProjectionError(
        normalizedRunId,
        'managed effect attempt is unavailable',
      );
    }
    const payloadReader = createLedgerPayloadReader(
      payloadStore,
      normalizedRunId,
    );
    const request = await payloadReader.readManagedEffectRequest(
      effect.requestRef,
    );
    const result = {
      run: cloneJsonObject(state.run, 'managed effect run'),
      invocation: cloneJsonObject(invocation, 'managed effect invocation'),
      attempt: cloneJsonObject(attempt, 'managed effect attempt'),
      effect: cloneJsonObject(effect, 'managed effect'),
      request: cloneJsonObject(request, 'managed effect request'),
    };
    if (
      ![EffectStatus.COMPLETED, EffectStatus.FAILED].includes(effect.status)
    ) {
      return result;
    }
    if (!effect.outcomeRef || !effect.startedBy) {
      throw new ExecutionLedgerProjectionError(
        normalizedRunId,
        'terminal managed effect lacks outcome authority',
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
        'managed effect redelivery outcome',
      );
    } catch {
      throw new ExecutionLedgerProjectionError(
        normalizedRunId,
        'managed effect redelivery evidence is invalid',
      );
    }
    const resultFrame = validateActivityProtocolHostFrame(
      {
        protocol: ACTIVITY_PROTOCOL_NAME,
        protocolVersion: ACTIVITY_PROTOCOL_VERSION,
        type: 'effect-result',
        attemptId: effect.startedBy.attemptId,
        effectId: effect.effectId,
        ok: outcome.ok,
        ...(outcome.ok ? { result: outcome.result } : { error: outcome.error }),
        substantiatedReplayProperties: outcome.substantiatedReplayProperties,
        evidence: outcome.evidence,
      },
      'managed effect redelivery result',
    );
    return {
      ...result,
      outcome: cloneJsonObject(outcome, 'managed effect outcome'),
      resultFrame,
    };
  }

  /**
   * Read and strictly normalize one auxiliary attempt-log entry. The ordinary
   * run fold deliberately cannot see this separate partition.
   * @param {ActivityAttemptLogScope} scope - Complete private attempt-log scope.
   * @param {number} sequence - Activity Protocol component sequence.
   * @returns {Promise<Readonly<Record<string, any>> | null>} - Canonical retained entry.
   */
  async function readActivityAttemptLogEntry(scope, sequence) {
    const partition = createExecutionLedgerAttemptLogScope(scope);
    const raw = await db.get({
      tableName: resolvedTableName,
      keyName: KEY_NAME,
      keyValue: partition.attemptLogId,
      sortKeyName: SORT_KEY_NAME,
      sortKeyValue: getExecutionLedgerAttemptLogEntrySortKey(sequence),
      consistentRead: true,
    });
    if (!raw) return null;
    try {
      return normalizeExecutionLedgerAttemptLogEntryRecord(raw, scope);
    } catch {
      throw new ExecutionLedgerProjectionError(
        scope.runId,
        'retained activity attempt-log entry is invalid',
      );
    }
  }

  /**
   * Read and strictly normalize one auxiliary attempt-log head.
   * @param {ActivityAttemptLogScope} scope - Complete private attempt-log scope.
   * @returns {Promise<Readonly<Record<string, any>> | null>} - Canonical retained head.
   */
  async function readActivityAttemptLogHead(scope) {
    const partition = createExecutionLedgerAttemptLogScope(scope);
    const raw = await db.get({
      tableName: resolvedTableName,
      keyName: KEY_NAME,
      keyValue: partition.attemptLogId,
      sortKeyName: SORT_KEY_NAME,
      sortKeyValue: getExecutionLedgerAttemptLogHeadSortKey(),
      consistentRead: true,
    });
    if (!raw) return null;
    try {
      return normalizeExecutionLedgerAttemptLogHeadRecord(raw, scope);
    } catch {
      throw new ExecutionLedgerProjectionError(
        scope.runId,
        'retained activity attempt-log head is invalid',
      );
    }
  }

  /**
   * Re-read, re-hash, and validate one retained log-frame payload.
   * @param {ActivityAttemptLogScope} scope - Complete private attempt-log scope.
   * @param {Readonly<Record<string, any>>} entry - Canonical retained entry.
   * @returns {Promise<Readonly<Record<string, any>>>} - Exact validated log frame.
   */
  async function verifyActivityAttemptLogEntryPayload(scope, entry) {
    try {
      const verified = verifyPayloadBytes(
        await payloadStore.readBytes(entry.payload_ref),
        entry.payload_ref,
        EXECUTION_LEDGER_ATTEMPT_LOG_PAYLOAD_SCHEMA,
        'activity attempt-log payload verification',
      );
      const frame = validateActivityProtocolComponentFrame(
        verified.value,
        'retained activity attempt-log frame',
      );
      if (
        frame.type !== 'log' ||
        frame.attemptId !== scope.attemptId ||
        frame.sequence !== entry.protocol_sequence ||
        frame.level !== entry.level ||
        encodeCanonicalJsonPayload(frame).byteLength !==
          entry.canonical_payload_bytes
      ) {
        throw new TypeError(
          'retained activity attempt-log frame does not match its entry.',
        );
      }
      return frame;
    } catch {
      throw new ExecutionLedgerProjectionError(
        scope.runId,
        'retained activity attempt-log payload is invalid',
      );
    }
  }

  /**
   * Read a stable bounded snapshot of the entire auxiliary hash chain and
   * re-hash every retained payload. The head is only a compact mutation
   * guard; it is not accepted as evidence for missing intermediate entries.
   * @param {ActivityAttemptLogScope} scope - Complete private attempt-log scope.
   * @returns {Promise<{head: Readonly<Record<string, any>>, entries: Readonly<Record<string, any>>[], frames: Readonly<Record<string, any>>[]} | null>} - Fully verified retained chain.
   */
  async function readVerifiedActivityAttemptLogChain(scope) {
    const partition = createExecutionLedgerAttemptLogScope(scope);
    for (let snapshotAttempt = 0; snapshotAttempt < 3; snapshotAttempt += 1) {
      const firstHead = await readActivityAttemptLogHead(scope);
      const rawEntries = await db.query({
        tableName: resolvedTableName,
        consistentRead: true,
        keyConditions: [
          pkEq(KEY_NAME, partition.attemptLogId),
          skBegins(
            SORT_KEY_NAME,
            EXECUTION_LEDGER_ATTEMPT_LOG_ENTRY_SORT_KEY_PREFIX,
          ),
        ],
      });
      const secondHead = await readActivityAttemptLogHead(scope);
      const stableHead =
        firstHead === null
          ? secondHead === null
          : secondHead !== null && hasSameCanonicalJson(firstHead, secondHead);
      if (!stableHead) continue;
      if (rawEntries.length > EXECUTION_LEDGER_ATTEMPT_LOG_MAX_ENTRIES) {
        throw new ExecutionLedgerProjectionError(
          scope.runId,
          'retained activity attempt-log contains too many entries',
        );
      }
      /** @type {Readonly<Record<string, any>>[]} */
      let entries;
      try {
        entries = rawEntries
          .map((entry) =>
            normalizeExecutionLedgerAttemptLogEntryRecord(entry, scope),
          )
          .sort((left, right) =>
            left.protocol_sequence < right.protocol_sequence
              ? -1
              : left.protocol_sequence > right.protocol_sequence
                ? 1
                : 0,
          );
      } catch {
        throw new ExecutionLedgerProjectionError(
          scope.runId,
          'retained activity attempt-log chain is invalid',
        );
      }
      if (!firstHead) {
        if (entries.length !== 0) {
          throw new ExecutionLedgerProjectionError(
            scope.runId,
            'retained activity attempt-log entries lack a head',
          );
        }
        return null;
      }
      if (entries.length !== firstHead.entry_count) {
        throw new ExecutionLedgerProjectionError(
          scope.runId,
          'retained activity attempt-log entry count does not match its head',
        );
      }
      /** @type {Readonly<Record<string, any>>[]} */
      const frames = [];
      let cumulativePayloadBytes = 0;
      /** @type {Readonly<Record<string, any>> | null} */
      let previous = null;
      for (const entry of entries) {
        if (
          entry.previous_entry_id !== (previous?.entry_id || null) ||
          (previous && entry.protocol_sequence <= previous.protocol_sequence)
        ) {
          throw new ExecutionLedgerProjectionError(
            scope.runId,
            'retained activity attempt-log hash chain is discontinuous',
          );
        }
        cumulativePayloadBytes += entry.canonical_payload_bytes;
        frames.push(await verifyActivityAttemptLogEntryPayload(scope, entry));
        previous = entry;
      }
      if (
        !previous ||
        previous.protocol_sequence !== firstHead.last_protocol_sequence ||
        previous.entry_id !== firstHead.last_entry_id ||
        cumulativePayloadBytes !== firstHead.cumulative_payload_bytes
      ) {
        throw new ExecutionLedgerProjectionError(
          scope.runId,
          'retained activity attempt-log head does not match its hash chain',
        );
      }
      return { head: firstHead, entries, frames };
    }
    throw new ExecutionLedgerConflictError(
      scope.runId,
      'activity attempt-log changed during bounded verification',
    );
  }

  /**
   * Rebuild the exact requested run and attempt, then expose one ascending
   * page from a fully verified raw-log prefix. A continuation freezes the
   * original prefix while still requiring every currently retained entry and
   * payload to verify; valid later appends are deliberately outside its view.
   * @param {{appId: string, runId: string, attemptId: string, limit?: number, cursor?: string}} options - Exact app-scoped page request.
   * @returns {Promise<Readonly<{disclosure: 'application-sensitive-unredacted', scope: Readonly<Record<string, any>>, snapshot: Readonly<Record<string, any>>, items: Readonly<Record<string, any>>[], nextCursor?: string}> | null>} - Safe raw-log page, or null when the run/app/attempt does not match.
   */
  async function readActivityAttemptLogPage(options) {
    const value = normalizeExecutionLedgerAttemptLogPageOptions(options);
    const state = await readVerifiedRun(value.runId);
    if (!state || state.run.appId !== value.appId) return null;

    const matchingAttempts = [...state.attempts.values()].filter(
      (candidate) => candidate.attemptId === value.attemptId,
    );
    if (matchingAttempts.length === 0) return null;
    if (matchingAttempts.length !== 1) {
      throw new ExecutionLedgerProjectionError(
        value.runId,
        'attempt identity is not unique within its run',
      );
    }
    const attempt = matchingAttempts[0];
    const invocation = state.invocations.get(attempt.invocationId);
    if (
      attempt.runId !== state.run.runId ||
      attempt.appId !== state.run.appId ||
      attempt.revisionId !== state.run.revisionId ||
      !invocation ||
      invocation.appId !== attempt.appId ||
      invocation.revisionId !== attempt.revisionId ||
      invocation.activityId !== attempt.activityId
    ) {
      throw new ExecutionLedgerProjectionError(
        value.runId,
        'activity attempt-log reader scope is inconsistent',
      );
    }

    const scope = {
      appId: attempt.appId,
      revisionId: attempt.revisionId,
      activityId: attempt.activityId,
      runId: attempt.runId,
      invocationId: attempt.invocationId,
      attemptId: attempt.attemptId,
      fencingToken: attempt.fencingToken,
      generation: attempt.generation,
      coordinatorEpoch: attempt.coordinatorEpoch,
    };
    const safeScope = normalizeExecutionLedgerAttemptLogPageScope({
      appId: scope.appId,
      revisionId: scope.revisionId,
      activityId: scope.activityId,
      runId: scope.runId,
      invocationId: scope.invocationId,
      attemptId: scope.attemptId,
      generation: scope.generation,
      coordinatorEpoch: scope.coordinatorEpoch,
    });
    const continuation = value.cursor
      ? parseExecutionLedgerAttemptLogPageCursor(value.cursor, safeScope)
      : null;
    const chain = await readVerifiedActivityAttemptLogChain(scope);
    if (chain && !Object.prototype.hasOwnProperty.call(attempt, 'startedAt')) {
      throw new ExecutionLedgerProjectionError(
        value.runId,
        'never-started activity attempt retains logs',
      );
    }

    const currentSnapshot = chain
      ? {
          entryCount: chain.head.entry_count,
          cumulativePayloadBytes: chain.head.cumulative_payload_bytes,
          lastSequence: chain.head.last_protocol_sequence,
        }
      : {
          entryCount: 0,
          cumulativePayloadBytes: 0,
          lastSequence: null,
        };
    const snapshot = continuation?.snapshot || currentSnapshot;
    const startIndex = continuation?.nextIndex || 0;
    if (continuation) {
      if (!chain || chain.entries.length < snapshot.entryCount) {
        throw new TypeError(
          'readActivityAttemptLogPage.cursor snapshot is unavailable.',
        );
      }
      const prefix = chain.entries.slice(0, snapshot.entryCount);
      const prefixLast = prefix.at(-1);
      const cumulativePayloadBytes = prefix.reduce(
        (total, entry) => total + entry.canonical_payload_bytes,
        0,
      );
      if (
        !prefixLast ||
        prefixLast.protocol_sequence !== snapshot.lastSequence ||
        cumulativePayloadBytes !== snapshot.cumulativePayloadBytes ||
        chain.entries[startIndex - 1]?.protocol_sequence !==
          continuation.previousSequence
      ) {
        throw new TypeError(
          'readActivityAttemptLogPage.cursor does not match its retained prefix boundary.',
        );
      }
    }

    const endIndex = Math.min(startIndex + value.limit, snapshot.entryCount);
    const items = chain
      ? chain.entries.slice(startIndex, endIndex).map((entry, offset) => {
          const frame = chain.frames[startIndex + offset];
          return {
            sequence: entry.protocol_sequence,
            acceptedAt: entry.accepted_at,
            level: frame.level,
            message: frame.message,
            fields: frame.fields,
          };
        })
      : [];
    const nextCursor =
      chain && endIndex < snapshot.entryCount
        ? createExecutionLedgerAttemptLogPageCursor({
            scope: safeScope,
            snapshot,
            nextIndex: endIndex,
            previousSequence: chain.entries[endIndex - 1].protocol_sequence,
          })
        : undefined;
    return createExecutionLedgerAttemptLogPage({
      disclosure: EXECUTION_LEDGER_ATTEMPT_LOG_DISCLOSURE,
      scope: safeScope,
      snapshot,
      items,
      ...(nextCursor ? { nextCursor } : {}),
    });
  }

  /**
   * Resolve an exact retained append before consulting current attempt state.
   * This ordering lets a response-loss retry succeed after the attempt has
   * since terminalized without allowing a new terminal-attempt append.
   * @param {ActivityAttemptLogScope} scope - Complete private attempt-log scope.
   * @param {Readonly<Record<string, any>>} requestedFrame - Caller-validated frame.
   * @returns {Promise<{entry: Readonly<Record<string, any>>, head: Readonly<Record<string, any>>} | null>} - Exact replay, if retained.
   */
  async function readExactActivityAttemptLogReplay(scope, requestedFrame) {
    const entry = await readActivityAttemptLogEntry(
      scope,
      requestedFrame.sequence,
    );
    if (!entry) return null;
    const chain = await readVerifiedActivityAttemptLogChain(scope);
    const entryIndex = chain?.entries.findIndex(
      (candidate) => candidate.protocol_sequence === entry.protocol_sequence,
    );
    if (
      !chain ||
      entryIndex === undefined ||
      entryIndex < 0 ||
      !hasSameCanonicalJson(chain.entries[entryIndex], entry)
    ) {
      throw new ExecutionLedgerProjectionError(
        scope.runId,
        'retained activity attempt-log entry is not represented by its chain',
      );
    }
    const retainedFrame = chain.frames[entryIndex];
    if (!hasSameCanonicalJson(retainedFrame, requestedFrame)) {
      throw new ExecutionLedgerConflictError(
        scope.runId,
        'activity attempt-log sequence was reused with different content',
      );
    }
    return { entry, head: chain.head };
  }

  /**
   * Match every mutable scalar on a retained auxiliary head. The entry put is
   * immutable; this condition makes its hash-chain predecessor and cumulative
   * budget advance atomically.
   * @param {Readonly<Record<string, any>>} head - Canonical retained head.
   * @returns {import('../storage/base.js').KeyCondition[]} - Exact replacement conditions.
   */
  function activityAttemptLogHeadReplacementConditions(head) {
    return Object.entries(head)
      .filter(([property]) => ![KEY_NAME, SORT_KEY_NAME].includes(property))
      .map(([property, value]) => eq(property, value));
  }

  /**
   * Append one raw Activity Protocol log frame to a fenced physical attempt's
   * auxiliary partition. Positive component acknowledgement is authorized
   * only after this method returns.
   * @param {{appId: string, revisionId: string, activityId: string, runId: string, invocationId: string, attemptId: string, fencingToken: string, generation: number, coordinatorEpoch: number, frame: Record<string, any>}} options - Exact durable append request.
   * @returns {Promise<{applied: boolean, attemptId: string, acknowledgedComponentSequence: number, entryId: string}>} - Durable append or exact replay result.
   */
  async function appendActivityAttemptLog(options) {
    const value = cloneBoundedJsonObject(
      options,
      EXECUTION_LEDGER_MAX_REFERENCED_PAYLOAD_BYTES,
      'appendActivityAttemptLog',
    );
    assertExactKeys(
      value,
      [
        'appId',
        'revisionId',
        'activityId',
        'runId',
        'invocationId',
        'attemptId',
        'fencingToken',
        'generation',
        'coordinatorEpoch',
        'frame',
      ],
      'appendActivityAttemptLog',
    );
    assertLogicalId(value.appId, 'appendActivityAttemptLog.appId');
    assertApplicationRevisionId(
      value.revisionId,
      'appendActivityAttemptLog.revisionId',
    );
    assertLogicalId(value.activityId, 'appendActivityAttemptLog.activityId');
    const runId = assertOpaqueId(value.runId, 'appendActivityAttemptLog.runId');
    const invocationId = assertOpaqueId(
      value.invocationId,
      'appendActivityAttemptLog.invocationId',
    );
    const attemptId = assertOpaqueId(
      value.attemptId,
      'appendActivityAttemptLog.attemptId',
    );
    const fencingToken = assertOpaqueId(
      value.fencingToken,
      'appendActivityAttemptLog.fencingToken',
    );
    const generation = assertPositiveSafeInteger(
      value.generation,
      'appendActivityAttemptLog.generation',
    );
    const coordinatorEpoch = assertNonnegativeSafeInteger(
      value.coordinatorEpoch,
      'appendActivityAttemptLog.coordinatorEpoch',
    );
    const frame = validateActivityProtocolComponentFrame(
      value.frame,
      'appendActivityAttemptLog.frame',
    );
    if (frame.type !== 'log' || frame.attemptId !== attemptId) {
      throw new TypeError(
        'appendActivityAttemptLog.frame must be a log frame for the exact attempt.',
      );
    }
    const scope = {
      appId: value.appId,
      revisionId: value.revisionId,
      activityId: value.activityId,
      runId,
      invocationId,
      attemptId,
      fencingToken,
      generation,
      coordinatorEpoch,
    };
    const replay = await readExactActivityAttemptLogReplay(scope, frame);
    if (replay) {
      return {
        applied: false,
        attemptId,
        acknowledgedComponentSequence: frame.sequence,
        entryId: replay.entry.entry_id,
      };
    }

    const state = await readVerifiedRun(runId);
    if (!state) {
      throw new ExecutionLedgerConflictError(
        runId,
        'activity attempt is not current and STARTED for log append',
      );
    }
    const invocation = state.invocations.get(invocationId);
    const attempt = state.attempts.get(attemptMapKey(invocationId, attemptId));
    if (
      state.run.appId !== scope.appId ||
      state.run.revisionId !== scope.revisionId ||
      state.run.status !== RunStatus.RUNNING ||
      !invocation ||
      invocation.appId !== scope.appId ||
      invocation.revisionId !== scope.revisionId ||
      invocation.activityId !== scope.activityId ||
      invocation.status !== InvocationStatus.RUNNING ||
      !attempt ||
      attempt.appId !== scope.appId ||
      attempt.revisionId !== scope.revisionId ||
      attempt.activityId !== scope.activityId ||
      attempt.status !== AttemptStatus.STARTED
    ) {
      throw new ExecutionLedgerConflictError(
        runId,
        'activity attempt is not current and STARTED for log append',
      );
    }
    assertCurrentAttemptFence(
      attempt,
      { fencingToken, generation, coordinatorEpoch },
      runId,
    );

    const verifiedChain = await readVerifiedActivityAttemptLogChain(scope);
    const currentHead = verifiedChain?.head || null;
    if (currentHead && frame.sequence <= currentHead.last_protocol_sequence) {
      // An identical racing append may have committed after the first replay
      // read but before this head read.
      const racedReplay = await readExactActivityAttemptLogReplay(scope, frame);
      if (racedReplay) {
        return {
          applied: false,
          attemptId,
          acknowledgedComponentSequence: frame.sequence,
          entryId: racedReplay.entry.entry_id,
        };
      }
      throw new ExecutionLedgerConflictError(
        runId,
        'activity attempt-log sequence did not increase',
      );
    }
    const canonicalPayloadBytes = encodeCanonicalJsonPayload(frame).byteLength;
    if (
      currentHead &&
      (currentHead.entry_count >= EXECUTION_LEDGER_ATTEMPT_LOG_MAX_ENTRIES ||
        currentHead.cumulative_payload_bytes + canonicalPayloadBytes >
          EXECUTION_LEDGER_ATTEMPT_LOG_MAX_CUMULATIVE_PAYLOAD_BYTES)
    ) {
      throw new RangeError(
        'activity attempt-log append exceeds its retained attempt budget.',
      );
    }
    const payloadRef = await putVerifiedPayload(payloadStore, {
      value: frame,
      payloadSchema: EXECUTION_LEDGER_ATTEMPT_LOG_PAYLOAD_SCHEMA,
      label: 'activity attempt-log frame',
    });
    if (payloadRef.size !== canonicalPayloadBytes) {
      throw new ExecutionLedgerProjectionError(
        runId,
        'activity attempt-log payload size changed during publication',
      );
    }
    const acceptedAt = assertNonnegativeSafeInteger(
      now(),
      'appendActivityAttemptLog acceptedAt',
    );
    const entry = createExecutionLedgerAttemptLogEntryRecord({
      scope,
      sequence: frame.sequence,
      level: frame.level,
      payloadRef,
      canonicalPayloadBytes,
      acceptedAt,
      previousEntryId: currentHead?.last_entry_id || null,
    });
    const nextHead = currentHead
      ? advanceExecutionLedgerAttemptLogHeadRecord({
          scope,
          previousHead: currentHead,
          entry,
        })
      : createInitialExecutionLedgerAttemptLogHeadRecord({ scope, entry });
    const attemptRecord = createAttemptProjectionRecord(runId, attempt);

    try {
      await transactionWrite(
        {
          tableName: resolvedTableName,
          conditionChecks: [
            {
              keyName: KEY_NAME,
              keyValue: runId,
              sortKeyName: SORT_KEY_NAME,
              sortKeyValue: getAttemptProjectionSortKey(attemptId),
              conditions: [
                eq('record_type', attemptRecord.record_type),
                eq('schema_version', attemptRecord.schema_version),
                eq('invocation_id', attemptRecord.invocation_id),
                eq('attempt_id', attemptRecord.attempt_id),
                eq('status', AttemptStatus.STARTED),
                eq('generation', attemptRecord.generation),
                eq('version', attemptRecord.version),
                eq('fencing_token', attemptRecord.fencing_token),
                eq('coordinator_epoch', attemptRecord.coordinator_epoch),
                eq('revision_id', attemptRecord.revision_id),
              ],
            },
          ],
          putRequests: [
            {
              keyName: KEY_NAME,
              sortKeyName: SORT_KEY_NAME,
              record: entry,
              conditions: [notExists(SORT_KEY_NAME)],
            },
            {
              keyName: KEY_NAME,
              sortKeyName: SORT_KEY_NAME,
              record: nextHead,
              conditions: currentHead
                ? activityAttemptLogHeadReplacementConditions(currentHead)
                : [notExists(SORT_KEY_NAME)],
            },
          ],
        },
        scope.appId,
      );
    } catch (error) {
      if (!isConditionalCheckFailed(error)) throw error;
      const racedReplay = await readExactActivityAttemptLogReplay(scope, frame);
      if (racedReplay) {
        return {
          applied: false,
          attemptId,
          acknowledgedComponentSequence: frame.sequence,
          entryId: racedReplay.entry.entry_id,
        };
      }
      await assertCurrentCoordinatorAuthority();
      throw new ExecutionLedgerConflictError(
        runId,
        'activity attempt-log append lost its fence or ordering race',
      );
    }

    const retained = await readExactActivityAttemptLogReplay(scope, frame);
    if (!retained || !hasSameCanonicalJson(retained.entry, entry)) {
      throw new ExecutionLedgerProjectionError(
        runId,
        'accepted activity attempt-log entry is unavailable',
      );
    }
    return {
      applied: true,
      attemptId,
      acknowledgedComponentSequence: frame.sequence,
      entryId: retained.entry.entry_id,
    };
  }

  /**
   * Rebuild and rehash one exact app-scoped run, then return only its
   * sensitive logical values and polling state. No payload reference,
   * transcript, evidence, fence, actor, or storage identity crosses this
   * boundary.
   * @param {{appId: string, runId: string}} options - Exact app/run scope.
   * @returns {Promise<Readonly<{scope: Readonly<{appId: string, revisionId: string, runId: string}>, snapshot: Readonly<{runKind: string, status: string, version: number, lastSequence: number}>, outputs: Readonly<Array<Readonly<{stepId: string, stepIndex: number, value: any}>>>, terminal: Readonly<{type: string, result?: any, error?: Record<string, any>}> | null}> | null>} - Verified bounded value snapshot or missing scope.
   */
  async function readRunOutput(options) {
    const value = cloneBoundedJsonObject(
      options,
      EXECUTION_LEDGER_MAX_INLINE_PAYLOAD_BYTES,
      'readRunOutput',
    );
    assertExactKeys(value, ['appId', 'runId'], 'readRunOutput');
    assertLogicalId(value.appId, 'readRunOutput.appId');
    const runId = assertOpaqueId(value.runId, 'readRunOutput.runId');
    if (!(await hasRunProjectionAppScope(runId, value.appId))) return null;
    const state = await readVerifiedRun(runId);
    if (!state || state.run.appId !== value.appId) return null;

    const payloadReader = createLedgerPayloadReader(payloadStore, runId);
    const resolvedOutputs = state.workflowCursor
      ? await readWorkflowCursorOutputs(state.workflowCursor, payloadReader)
      : [];
    if (
      (state.run.trigger.kind === 'workflow') !==
      Boolean(state.workflowCursor)
    ) {
      throw new ExecutionLedgerProjectionError(
        runId,
        'run output workflow scope is inconsistent',
      );
    }
    const outputs = resolvedOutputs.map(({ binding, payload }) => ({
      stepId: binding.stepId,
      stepIndex: binding.stepIndex,
      value: payload.value,
    }));
    const terminal = await readVerifiedRunOutputTerminal(
      state,
      resolvedOutputs,
      payloadReader,
    );
    const snapshot = cloneBoundedJsonObject(
      {
        scope: {
          appId: state.run.appId,
          revisionId: state.run.revisionId,
          runId: state.run.runId,
        },
        snapshot: {
          runKind: state.run.trigger.kind,
          status: state.run.status,
          version: state.run.version,
          lastSequence: state.run.lastSequence,
        },
        outputs,
        terminal,
      },
      EXECUTION_LEDGER_RUN_OUTPUT_MAX_BYTES,
      'execution-ledger run output',
    );
    return deepFreezeJson(snapshot);
  }

  /**
   * @param {string} runId - Run identity.
   * @returns {Promise<Record<string, any>[]>} - Immutable event stream after verification.
   */
  async function getEvents(runId) {
    const normalizedRunId = assertOpaqueId(runId, 'runId');
    const state = await readVerifiedRun(normalizedRunId);
    return state
      ? state.events.map((event) => cloneJsonObject(event, 'event'))
      : [];
  }

  /**
   * Verify and expose a fully rebuilt run view for recovery/inspection. A
   * projection mismatch rejects rather than authorizing any later mutation.
   * @param {string} runId - Run identity.
   * @param {import('./records/workload-health.js').WorkloadScan} [workloads] - Collects declared progress when this fold sees a terminal run. The returned view never contains it.
   * @returns {Promise<{head: Record<string, any>, run: Record<string, any>, workflowCursor?: Record<string, any>, invocations: Record<string, any>[], timers: Record<string, any>[], signalWaits: Record<string, any>[], signalDeliveries: Record<string, any>[], attempts: Record<string, any>[], effects: Record<string, any>[], events: Record<string, any>[]}|null>} - Rebuilt run view.
   */
  async function rebuildRun(runId, workloads) {
    const normalizedRunId = assertOpaqueId(runId, 'runId');
    const payloadReader = createLedgerPayloadReader(
      payloadStore,
      normalizedRunId,
    );
    const state = await readVerifiedRun(normalizedRunId, payloadReader);
    if (!state) return null;
    await observeWorkloadState(workloads, state, payloadReader);
    return {
      head: cloneJsonObject(state.head, 'run head'),
      run: cloneJsonObject(state.run, 'run'),
      ...(state.workflowCursor
        ? {
            workflowCursor: cloneJsonObject(
              state.workflowCursor,
              'workflow cursor',
            ),
          }
        : {}),
      invocations: [...state.invocations.values()]
        .sort((left, right) =>
          left.invocationId < right.invocationId
            ? -1
            : left.invocationId > right.invocationId
              ? 1
              : 0,
        )
        .map((invocation) => cloneJsonObject(invocation, 'invocation')),
      timers: [...state.timers.values()]
        .sort((left, right) => left.timerId.localeCompare(right.timerId))
        .map((timer) => cloneJsonObject(timer, 'workflow timer')),
      signalWaits: [...state.signalWaits.values()]
        .sort((left, right) =>
          left.signalWaitId.localeCompare(right.signalWaitId),
        )
        .map((wait) => cloneJsonObject(wait, 'workflow signal wait')),
      signalDeliveries: [...state.signalDeliveries.values()]
        .sort((left, right) => left.deliveryId.localeCompare(right.deliveryId))
        .map((delivery) =>
          cloneJsonObject(delivery, 'workflow signal delivery'),
        ),
      attempts: [...state.attempts.values()]
        .sort((left, right) =>
          left.attemptId < right.attemptId
            ? -1
            : left.attemptId > right.attemptId
              ? 1
              : 0,
        )
        .map((attempt) => cloneJsonObject(attempt, 'attempt')),
      effects: [...state.effects.values()]
        .sort((left, right) => {
          const leftKey = effectMapKey(left.invocationId, left.effectId);
          const rightKey = effectMapKey(right.invocationId, right.effectId);
          return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
        })
        .map((effect) => cloneJsonObject(effect, 'effect')),
      events: state.events.map((event) => cloneJsonObject(event, 'event')),
    };
  }

  /**
   * Permanently close scheduling for an abandoned, transcript-less workflow
   * without resolving the physical outcome. The operator's decision, not the
   * current coordinator session or clock, identifies an exact retry.
   * @param {{actor: {kind: string, id: string}, decision: Record<string, any>}} options - Confirmed private handoff.
   * @returns {Promise<ReturnType<typeof transitionResult>>} - Applied or retained receipt.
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
      await getTransitionReceipt(db, resolvedTableName, runId, transitionId),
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

  /**
   * Create one ledger view over the same durable stores whose every mutation
   * is transactionally fenced by the supplied coordinator authority. Binding
   * is one-way so a caller cannot silently replace the identity held by an
   * already-authoritative resident.
   * @param {import('./coordinator-authority.js').CoordinatorAuthorityToken | import('./coordinator-authority.js').CoordinatorAuthoritySnapshot} authority - Exact active authority.
   * @returns {ExecutionLedgerStore} - Authority-bound ledger over the same stores.
   */
  function bindCoordinatorAuthority(authority) {
    if (resolvedCoordinatorAuthority) {
      throw new TypeError(
        'Execution ledger coordinator authority cannot be rebound.',
      );
    }
    return createExecutionLedger({
      db,
      tableName: resolvedTableName,
      payloadStore,
      coordinatorAuthority: authority,
      effectEvidenceVerifiers: boundVerifiers,
      now,
    });
  }

  /**
   * Return the epoch that must stamp new physical assignments. Admissions
   * remain epoch zero; the transaction fence still protects their mutation.
   * @returns {number} - Bound positive epoch, or zero for an unbound ledger.
   */
  function getCoordinatorEpoch() {
    return resolvedCoordinatorAuthority?.epoch ?? 0;
  }

  /**
   * Share the exact immutable token with trusted mutation collaborators.
   * Same-table schedules compare this control authority transactionally;
   * separate application state must explicitly adopt its own local barrier.
   * Neither collaborator invents an epoch or process identity independently.
   * @returns {import('./coordinator-authority.js').CoordinatorAuthorityToken | undefined} - Bound token, or undefined for an unbound ledger.
   */
  function getCoordinatorAuthority() {
    return resolvedCoordinatorAuthority;
  }

  const ledger = {
    abandonUnstartedAttempt,
    abandonUnstartedWorkflowActivityAttempt,
    appendActivityAttemptLog,
    authorizeManagedEffectSuccessorRetry,
    assertCurrentCoordinatorAuthority,
    bindCoordinatorAuthority,
    claimInvocation,
    claimWorkflowActivity,
    commitManagedEffectSuccessorOutcome,
    commitVerifiedAttemptTerminal,
    commitVerifiedWorkflowActivityTerminal,
    commitManagedEffectOutcome,
    createManualRun,
    createWorkflowRun,
    deliverWorkflowSignal,
    fireWorkflowTimer,
    getAttempt,
    getEffect,
    getEvents,
    getCoordinatorAuthority,
    getCoordinatorEpoch,
    getInvocation,
    getRun,
    getWorkflowSignalDelivery,
    getWorkflowSignalWait,
    getWorkflowTimer,
    listReadyWork,
    listRuns,
    markAttemptStarted,
    markWorkflowActivityAttemptUncertain,
    markWorkflowActivityStarted,
    markAttemptUncertain,
    markManagedEffectStarted,
    markManagedEffectUncertain,
    interruptManagedEffectSuccessor,
    recordManagedEffectRequest,
    readActivityAttemptLogPage,
    readManualRunRequest,
    readManagedEffectDelivery,
    readRunOutput,
    reconcileUncertainManagedEffect,
    reconcileUncertainManualAttempt,
    reconcileUncertainWorkflowActivityAttempt,
    retireUnknownWorkflowActivity,
    reconcileManagedEffectSuccessor,
    repairReadyWork,
    rebuildRun,
    requestManualRunCancellation,
    requestWorkflowRunCancellation,
    settleStoppedAttemptManagedEffects,
    startManagedEffectSuccessor,
  };
  EXECUTION_LEDGER_STORE_SCOPES.set(
    ledger,
    Object.freeze({
      db,
      tableName: resolvedTableName,
      payloadStore,
      coordinatorAuthorityBound: resolvedCoordinatorAuthority !== undefined,
      coordinatorAuthority: resolvedCoordinatorAuthority,
      additionalFences,
      effectEvidenceVerifiers: boundVerifiers,
      now,
      bindCoordinatorAuthority,
    }),
  );
  return ledger;
}

/**
 * Derive a more narrowly fenced execution-ledger view over one exact bound
 * store scope, preserving its clock, effect verifiers, bound authority, and
 * any previously attached transaction fences.
 * @param {unknown} ledger - Exact authority-bound execution-ledger object.
 * @param {{db: DBClient, tableName: string, payloadStore: LedgerOptions['payloadStore'], transactionFences: import('../storage/base.js').TransactionConditionCheck[]}} options - Exact scope and additional fences.
 * @returns {ExecutionLedgerStore} - More narrowly fenced view over the same stores.
 */
export function extendExecutionLedgerTransactionFences(
  ledger,
  { db, tableName, payloadStore, transactionFences },
) {
  if (typeof tableName !== 'string' || !tableName.trim()) {
    throw new TypeError(
      'extendExecutionLedgerTransactionFences requires a tableName.',
    );
  }
  const resolvedTableName = tableName.trim();
  assertExecutionLedgerPayloadStoreScope(
    ledger,
    db,
    resolvedTableName,
    payloadStore,
  );
  const scope = EXECUTION_LEDGER_STORE_SCOPES.get(
    /** @type {object} */ (ledger),
  );
  if (
    !scope ||
    !scope.coordinatorAuthorityBound ||
    !scope.coordinatorAuthority
  ) {
    throw new TypeError(
      'Additional execution ledger fences require an authority-bound execution ledger.',
    );
  }
  if (!Array.isArray(transactionFences)) {
    throw new TypeError(
      'extendExecutionLedgerTransactionFences requires an array of transactionFences.',
    );
  }
  return createExecutionLedger({
    db: scope.db,
    tableName: scope.tableName,
    payloadStore: scope.payloadStore,
    coordinatorAuthority: scope.coordinatorAuthority,
    transactionFences: [...scope.additionalFences, ...transactionFences],
    effectEvidenceVerifiers: scope.effectEvidenceVerifiers,
    now: scope.now,
  });
}

/**
 * Require the exact execution-ledger object constructed over one DB client and
 * table. Both unbound and authority-bound views are registered at construction;
 * copied, wrapped, or caller-shaped method surfaces have no capability.
 * @param {unknown} ledger - Candidate exact execution-ledger object.
 * @param {unknown} db - Required exact DB client object.
 * @param {unknown} tableName - Required exact table name.
 * @returns {void}
 */
export function assertExecutionLedgerStoreScope(ledger, db, tableName) {
  const scope =
    ledger !== null &&
    (typeof ledger === 'object' || typeof ledger === 'function')
      ? EXECUTION_LEDGER_STORE_SCOPES.get(/** @type {object} */ (ledger))
      : undefined;
  if (!scope || scope.db !== db || scope.tableName !== tableName) {
    throw new TypeError(
      'Execution ledger must be the exact store created for this DB client and table.',
    );
  }
}

/**
 * Require the exact immutable payload-store capability captured when the
 * ledger was constructed. Replacement startup uses this alongside the DB and
 * table scope so a caller cannot validate one distributed store identity while
 * reconstruction reads from another closure-held store.
 * @param {unknown} ledger - Candidate exact execution-ledger object.
 * @param {unknown} db - Required exact DB client object.
 * @param {unknown} tableName - Required exact table name.
 * @param {unknown} payloadStore - Required exact payload-store capability.
 * @returns {void}
 */
export function assertExecutionLedgerPayloadStoreScope(
  ledger,
  db,
  tableName,
  payloadStore,
) {
  assertExecutionLedgerStoreScope(ledger, db, tableName);
  const scope = EXECUTION_LEDGER_STORE_SCOPES.get(
    /** @type {object} */ (ledger),
  );
  if (!scope || scope.payloadStore !== payloadStore) {
    throw new TypeError(
      'Execution ledger must use the exact replacement payload store.',
    );
  }
}

/**
 * Prepare one authority-binding capability for an exact unbound ledger scope.
 * The returned closure invokes the original binder retained at construction,
 * so replacing a public method on the same ledger object cannot redirect the
 * authority-bound view to another DB client or table.
 * @param {unknown} ledger - Candidate exact unbound execution-ledger object.
 * @param {unknown} db - Required exact DB client object.
 * @param {unknown} tableName - Required exact table name.
 * @returns {(authority: import('./coordinator-authority.js').CoordinatorAuthorityToken | import('./coordinator-authority.js').CoordinatorAuthoritySnapshot) => ExecutionLedgerStore} - One-use exact binding capability.
 */
export function prepareExecutionLedgerCoordinatorAuthorityBinding(
  ledger,
  db,
  tableName,
) {
  assertExecutionLedgerStoreScope(ledger, db, tableName);
  const scope = EXECUTION_LEDGER_STORE_SCOPES.get(
    /** @type {object} */ (ledger),
  );
  if (!scope || scope.coordinatorAuthorityBound) {
    throw new TypeError(
      'Resident coordinator authority requires an exact unbound execution ledger.',
    );
  }
  let used = false;
  return Object.freeze((authority) => {
    if (used) {
      throw new TypeError(
        'Execution ledger coordinator authority binding was already used.',
      );
    }
    const boundLedger = scope.bindCoordinatorAuthority(authority);
    used = true;
    return boundLedger;
  });
}

/**
 * @typedef ExecutionLedgerStore
 * @property {(authority: import('./coordinator-authority.js').CoordinatorAuthorityToken | import('./coordinator-authority.js').CoordinatorAuthoritySnapshot) => ExecutionLedgerStore} bindCoordinatorAuthority - Returns a ledger over the same stores with every mutation fenced by one exact coordinator authority.
 * @property {() => Promise<void>} assertCurrentCoordinatorAuthority - Strongly reasserts that the bound stable authority token remains active; an unbound ledger resolves without conferring authority.
 * @property {() => import('./coordinator-authority.js').CoordinatorAuthorityToken | undefined} getCoordinatorAuthority - Returns the exact immutable bound token for trusted collaborators, or undefined when unbound; separate destinations require their own local fence.
 * @property {() => number} getCoordinatorEpoch - Returns the bound coordinator epoch, or zero when unbound.
 * @property {(...args: any[]) => Promise<any>} createManualRun - Creates one idempotent manual run.
 * @property {(...args: any[]) => Promise<any>} createWorkflowRun - Creates one idempotent activity-, timer-, or signal-headed workflow run.
 * @property {(...args: any[]) => Promise<any>} fireWorkflowTimer - Fires one exact due durable workflow timer.
 * @property {(...args: any[]) => Promise<any>} deliverWorkflowSignal - Durably accepts or rejects one app-scoped signal delivery identity.
 * @property {(...args: any[]) => Promise<any>} claimWorkflowActivity - Claims one exact cursor-bound workflow activity generation.
 * @property {(...args: any[]) => Promise<any>} markWorkflowActivityStarted - Persists the dispatch boundary for one exact workflow activity attempt.
 * @property {(...args: any[]) => Promise<any>} commitVerifiedWorkflowActivityTerminal - Atomically commits one supported verified workflow activity terminal, with output and successor only for completion.
 * @property {(...args: any[]) => Promise<any>} abandonUnstartedWorkflowActivityAttempt - Safely releases one cursor-bound workflow claim that never started.
 * @property {(...args: any[]) => Promise<any>} markWorkflowActivityAttemptUncertain - Blocks one cursor-bound begun workflow attempt without retrying it.
 * @property {(...args: any[]) => Promise<any>} reconcileUncertainWorkflowActivityAttempt - Resolves one blocked workflow activity from exact supported terminal evidence while retaining its abandoned attempt.
 * @property {(options: {actor: {kind: string, id: string}, decision: Record<string, any>}) => Promise<ReturnType<typeof transitionResult>>} retireUnknownWorkflowActivity - Ends scheduling under exclusive authority, retaining an abandoned attempt and its unknown outcome.
 * @property {(...args: any[]) => Promise<any>} authorizeManagedEffectSuccessorRetry - Atomically appends source authorization and creates one fresh effect-only retry run.
 * @property {(...args: any[]) => Promise<any>} startManagedEffectSuccessor - Atomically starts a successor's sole retained effect and authorizes one physical dispatch.
 * @property {(...args: any[]) => Promise<any>} commitManagedEffectSuccessorOutcome - Atomically closes a successor's sole started effect and aggregate terminal state.
 * @property {(...args: any[]) => Promise<any>} interruptManagedEffectSuccessor - Atomically blocks a successor after a potentially begun destination delivery.
 * @property {(...args: any[]) => Promise<any>} reconcileManagedEffectSuccessor - Resolves a blocked successor from destination evidence without rewriting its abandoned attempt.
 * @property {(...args: any[]) => Promise<any>} claimInvocation - Claims the next physical generation.
 * @property {(...args: any[]) => Promise<any>} markAttemptStarted - Persists the handler-start boundary.
 * @property {(options: {appId: string, revisionId: string, activityId: string, runId: string, invocationId: string, attemptId: string, fencingToken: string, generation: number, coordinatorEpoch: number, frame: Record<string, any>}) => Promise<{applied: boolean, attemptId: string, acknowledgedComponentSequence: number, entryId: string}>} appendActivityAttemptLog - Durably appends one fenced Activity Protocol log frame without advancing normal run history.
 * @property {(options: {appId: string, runId: string, attemptId: string, limit?: number, cursor?: string}) => Promise<Readonly<{disclosure: 'application-sensitive-unredacted', scope: Readonly<Record<string, any>>, snapshot: Readonly<Record<string, any>>, items: Readonly<Record<string, any>>[], nextCursor?: string}> | null>} readActivityAttemptLogPage - Rebuilds an exact app-scoped attempt and returns one fully verified frozen raw-log page.
 * @property {(...args: any[]) => Promise<any>} commitVerifiedAttemptTerminal - Commits validated terminal evidence.
 * @property {(...args: any[]) => Promise<any>} recordManagedEffectRequest - Persists a logical effect before adapter start.
 * @property {(...args: any[]) => Promise<any>} markManagedEffectStarted - Persists that an adapter may have begun.
 * @property {(...args: any[]) => Promise<any>} commitManagedEffectOutcome - Commits verifier-backed destination outcome evidence.
 * @property {(...args: any[]) => Promise<any>} markManagedEffectUncertain - Blocks an aggregate on an ambiguous begun effect.
 * @property {(...args: any[]) => Promise<any>} settleStoppedAttemptManagedEffects - Atomically closes every unresolved effect for a stopped attempt.
 * @property {(...args: any[]) => Promise<any>} markAttemptUncertain - Blocks a begun ambiguous attempt.
 * @property {(...args: any[]) => Promise<any>} reconcileUncertainManagedEffect - Resolves one uncertain managed effect from immutable destination evidence.
 * @property {(...args: any[]) => Promise<any>} reconcileUncertainManualAttempt - Resolves one retained uncertain attempt from exact durable evidence.
 * @property {(...args: any[]) => Promise<any>} abandonUnstartedAttempt - Safely releases an unstarted claim.
 * @property {(...args: any[]) => Promise<any>} requestManualRunCancellation - Persists the first cancellation request or returns authoritative terminal/uncertain state.
 * @property {(...args: any[]) => Promise<any>} requestWorkflowRunCancellation - Persists one cursor-aware first-wins workflow cancellation request.
 * @property {(runId: string) => Promise<Record<string, any> | null>} getRun - Reads a verified run projection.
 * @property {(runId: string, invocationId: string) => Promise<Record<string, any> | null>} getInvocation - Reads a verified invocation projection.
 * @property {(runId: string, timerId: string) => Promise<Record<string, any> | null>} getWorkflowTimer - Reads a verified workflow timer projection.
 * @property {(runId: string, signalWaitId: string) => Promise<Record<string, any> | null>} getWorkflowSignalWait - Reads a verified workflow signal-wait projection.
 * @property {(runId: string, deliveryId: string) => Promise<Record<string, any> | null>} getWorkflowSignalDelivery - Reads a verified workflow signal-delivery decision.
 * @property {(runId: string, invocationId: string, attemptId: string) => Promise<Record<string, any> | null>} getAttempt - Reads a verified attempt projection.
 * @property {(runId: string, invocationId: string, effectId: string) => Promise<Record<string, any> | null>} getEffect - Reads a verified effect projection.
 * @property {(runId: string, invocationId: string) => Promise<{run: Record<string, any>, invocation: Record<string, any>, request: {input: any, callerMetadata: Record<string, any>}, actor: {kind: string, id: string}} | null>} readManualRunRequest - Rehashes one manual request and returns its verified creation actor for identical durable replay.
 * @property {(runId: string, invocationId: string, effectId: string) => Promise<Record<string, any> | null>} readManagedEffectDelivery - Rehashes a logical request and re-verifies any terminal result for safe redelivery.
 * @property {(options: {appId: string, runId: string}) => Promise<Readonly<{scope: Readonly<{appId: string, revisionId: string, runId: string}>, snapshot: Readonly<{runKind: string, status: string, version: number, lastSequence: number}>, outputs: Readonly<Array<Readonly<{stepId: string, stepIndex: number, value: any}>>>, terminal: Readonly<{type: string, result?: any, error?: Record<string, any>}> | null}> | null>} readRunOutput - Rebuilds and rehashes one app-scoped run, then returns only bounded sensitive logical values and polling state.
 * @property {(runId: string) => Promise<Record<string, any>[]>} getEvents - Reads a verified event stream.
 * @property {(options: {appId: string, revisionId: string, limit?: number, observedAt?: number, cursor?: string}) => Promise<{items: Record<string, any>[], nextCursor?: string}>} listReadyWork - Reads an exact-revision page of current-work locators; each must be rebuilt before use.
 * @property {(options: {appId: string, revisionId: string, runId: string, observed?: Record<string, any>}) => Promise<{applied: boolean, runId: string, expected?: Record<string, any>}>} repairReadyWork - Rebuilds one known run's replaceable ready-work locator under an exact head condition.
 * @property {(options: {appId: string, limit?: number, cursor?: string}, workloads?: import('./records/workload-health.js').WorkloadScan) => Promise<{items: Record<string, any>[], nextCursor?: string}>} listRuns - Reads a verified bounded run-history page and optionally collects declared progress from it.
 * @property {(runId: string, workloads?: import('./records/workload-health.js').WorkloadScan) => Promise<Record<string, any> | null>} rebuildRun - Rebuilds and verifies a whole run and optionally collects declared progress from it.
 */

export default createExecutionLedger;

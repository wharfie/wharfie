import {
  ACTIVITY_PROTOCOL_NAME,
  ACTIVITY_PROTOCOL_TERMINAL_TYPES,
  ACTIVITY_PROTOCOL_VERSION,
  validateActivityProtocolHostFrame,
} from '../../contracts/activity-protocol.js';
import { assertApplicationRevisionId } from '../../contracts/application-revision.js';
import { createCanonicalJsonSha256Id } from '../../contracts/content-id.js';
import {
  cloneBoundedJsonObject,
  cloneJsonObject,
} from '../../contracts/json-value.js';
import { assertLogicalId } from '../../contracts/logical-id.js';
import {
  AttemptStatus,
  EXECUTION_LEDGER_MAX_INLINE_PAYLOAD_BYTES,
  EXECUTION_LEDGER_MAX_UNRESOLVED_MANAGED_EFFECTS,
  EXECUTION_LEDGER_SCHEMA_VERSION,
  EffectStatus,
  ExecutionLedgerConflictError,
  ExecutionLedgerProjectionError,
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
  cloneEventPayload,
  cloneInlinePayload,
  cloneReferencedPayload,
  cloneReferencedPayloadObject,
  createManagedEffectDestinationId,
  hasSameCanonicalJson,
  normalizeEffectAdapterDescriptor,
  normalizeEffectDestinationDescriptor,
  normalizeEffectVerifierDescriptor,
  normalizeManagedEffectRequest,
  normalizePayloadReference,
  normalizeReplayProperties,
} from '../records/execution-ledger-contract.js';
import { normalizeManagedEffectSuccessorAuthorization } from '../records/managed-effect-successor-contract.js';
import {
  getAttemptProjectionSortKey,
  getEffectProjectionSortKey,
  getInvocationProjectionSortKey,
  getRunHeadSortKey,
  getRunProjectionSortKey,
  getWorkflowCursorProjectionSortKey,
  getWorkflowSignalDeliveryProjectionSortKey,
  getWorkflowSignalWaitProjectionSortKey,
  getWorkflowTimerProjectionSortKey,
} from '../records/record-key.js';
import {
  createExecutionLedgerRunDirectoryScope,
  getExecutionLedgerRunDirectorySortKey,
} from '../records/run-directory.js';
import { normalizeScheduleRunCause } from '../records/schedule-occurrence.js';
import {
  WORKFLOW_ACTIVITY_REQUEST_PAYLOAD_SCHEMA as ACTIVITY_REQUEST_PAYLOAD_SCHEMA,
  WORKFLOW_OUTPUT_PAYLOAD_SCHEMA,
  WORKFLOW_PLAN_PAYLOAD_SCHEMA,
  WORKFLOW_START_PAYLOAD_SCHEMA,
  WorkflowCursorDisposition,
  assertWorkflowRunId,
  assertWorkflowSignalWaitId,
  assertWorkflowTimerId,
  createWorkflowSignalWaitId,
  createWorkflowTimerId,
  normalizeWorkflowCursor,
} from '../records/workflow-execution-contract.js';

export const KEY_NAME = 'run_id';

export const SORT_KEY_NAME = 'sort_key';

const RUN_DIRECTORY_RECORD_TYPE = 'execution_ledger_run_directory';

const RUN_DIRECTORY_RUN_KINDS = new Set([
  'manual',
  'workflow',
  'effect-successor',
]);

const SUCCESSOR_IDENTITY_SORT_KEY_PREFIX = 'successor-identity/v1/';

const SIGNAL_DELIVERY_IDENTITY_SORT_KEY_PREFIX = 'signal-delivery-identity/v1/';

export const WorkflowTimerStatus = Object.freeze({
  WAITING: 'WAITING',
  FIRED: 'FIRED',
  CANCELLED: 'CANCELLED',
});

export const WorkflowSignalWaitStatus = Object.freeze({
  WAITING: 'WAITING',
  CONSUMED: 'CONSUMED',
  CANCELLED: 'CANCELLED',
});

export const WorkflowSignalDeliveryStatus = Object.freeze({
  ACCEPTED: 'ACCEPTED',
  REJECTED: 'REJECTED',
});

export const TERMINAL_TYPES = new Set(ACTIVITY_PROTOCOL_TERMINAL_TYPES);

export const SUPPORTED_MANUAL_TERMINAL_TYPES = new Set([
  'completed',
  'failed',
  'cancelled',
  'protocol-failed',
]);

export const SUPPORTED_WORKFLOW_ACTIVITY_TERMINAL_TYPES = new Set([
  'completed',
  'failed',
  'cancelled',
  'deadline-exceeded',
  'protocol-failed',
]);

// Only these statuses have an output terminal. Retirement ends scheduling,
// but never invents an activity result.
export const TERMINAL_RUN_STATUSES = new Set([
  RunStatus.COMPLETED,
  RunStatus.FAILED,
  RunStatus.CANCELLED,
]);

export const ACTIVITY_EVIDENCE_PAYLOAD_SCHEMA =
  'wharfie.execution.activity-evidence.v1';

export const UNCERTAIN_ATTEMPT_RECONCILIATION_VERIFIER = Object.freeze({
  kind: 'wharfie.activity-protocol',
  protocol: ACTIVITY_PROTOCOL_NAME,
  protocolVersion: ACTIVITY_PROTOCOL_VERSION,
});

export const DEFAULT_PRE_START_EFFECT_CANCELLATION = Object.freeze({
  kind: 'managed-effect-cancelled-before-start',
  phase: 'before-durable-effect-start',
});

export const STOPPED_ATTEMPT_SETTLEMENT_REASON_MAX_BYTES = 2 * 1024;

const STOPPED_ATTEMPT_SETTLEMENT_REASON_RESERVE = Object.freeze({
  message: 'x'.repeat(STOPPED_ATTEMPT_SETTLEMENT_REASON_MAX_BYTES),
});

const WORKFLOW_ATTEMPT_UNCERTAINTY_REASON_MAX_BYTES = 32 * 1024;

const WORKFLOW_ATTEMPT_UNCERTAINTY_REASON_RESERVE = Object.freeze({
  message: 'x'.repeat(WORKFLOW_ATTEMPT_UNCERTAINTY_REASON_MAX_BYTES),
});

/**
 * @param {unknown} value - Candidate actor.
 * @returns {{kind: string, id: string}} - Validated actor.
 */
export function normalizeActor(value) {
  const actor = cloneBoundedJsonObject(
    value === undefined ? { kind: 'local', id: 'local' } : value,
    EXECUTION_LEDGER_MAX_INLINE_PAYLOAD_BYTES,
    'actor',
  );
  assertExactKeys(actor, ['kind', 'id'], 'actor');
  return {
    kind: assertOpaqueId(actor.kind, 'actor.kind'),
    id: assertOpaqueId(actor.id, 'actor.id'),
  };
}

/**
 * Normalize one durable cancellation reason through the Activity Protocol
 * host-frame validator. Persisting the exact protocol shape lets replay prove
 * that a later physical `cancelled` terminal was authorized by this decision.
 * @param {unknown} value - Candidate structured Activity Protocol error.
 * @param {string} label - Human-readable value path.
 * @returns {{code: string, name: string, message: string, details: Record<string, any>}} - Strict cancellation reason.
 */
export function normalizeCancellationReason(value, label) {
  const reason = cloneInlinePayload(value, label);
  const frame = validateActivityProtocolHostFrame(
    {
      protocol: ACTIVITY_PROTOCOL_NAME,
      protocolVersion: ACTIVITY_PROTOCOL_VERSION,
      type: 'cancel',
      attemptId: 'cancellation-reason-validation',
      reason,
    },
    label,
  );
  return /** @type {{code: string, name: string, message: string, details: Record<string, any>}} */ (
    cloneInlinePayload(frame.reason, label)
  );
}

/**
 * @param {unknown} value - Candidate retained cancellation request.
 * @param {string} label - Human-readable value path.
 * @returns {{requestId: string, transitionId: string, requestedAt: number, actor: {kind: string, id: string}, reason: {code: string, name: string, message: string, details: Record<string, any>}}} - Strict cancellation request.
 */
function normalizeCancellationRequest(value, label) {
  const request = cloneBoundedJsonObject(
    value,
    EXECUTION_LEDGER_MAX_INLINE_PAYLOAD_BYTES,
    label,
  );
  assertExactKeys(
    request,
    ['requestId', 'transitionId', 'requestedAt', 'actor', 'reason'],
    label,
  );
  return {
    requestId: assertOpaqueId(request.requestId, `${label}.requestId`),
    transitionId: assertOpaqueId(request.transitionId, `${label}.transitionId`),
    requestedAt: normalizeObservedAt(
      request.requestedAt,
      `${label}.requestedAt`,
    ),
    actor: normalizeActor(request.actor),
    reason: normalizeCancellationReason(request.reason, `${label}.reason`),
  };
}

/**
 * @param {unknown} value - Candidate run trigger.
 * @param {string} appId - Enclosing run application identity.
 * @returns {Record<string, any>} - Validated trigger.
 */
export function normalizeRunTrigger(value, appId) {
  const trigger = cloneBoundedJsonObject(
    value ?? { kind: 'manual' },
    EXECUTION_LEDGER_MAX_INLINE_PAYLOAD_BYTES,
    'trigger',
  );
  if (trigger.kind === 'manual') {
    assertExactKeys(trigger, ['kind'], 'trigger');
    return { kind: 'manual' };
  }
  if (trigger.kind === 'workflow') {
    const hasCause = Object.prototype.hasOwnProperty.call(trigger, 'cause');
    assertExactKeys(
      trigger,
      [
        'kind',
        'workflowId',
        'planId',
        'planRef',
        ...(hasCause ? ['cause'] : []),
      ],
      'trigger',
    );
    assertLogicalId(trigger.workflowId, 'trigger.workflowId');
    assertOpaqueId(trigger.planId, 'trigger.planId');
    trigger.planRef = normalizePayloadReference(
      trigger.planRef,
      WORKFLOW_PLAN_PAYLOAD_SCHEMA,
      'trigger.planRef',
    );
    if (hasCause) {
      trigger.cause = normalizeScheduleRunCause(trigger.cause, {
        appId,
        label: 'trigger.cause',
      });
    }
    return trigger;
  }
  if (trigger.kind === 'effect-successor') {
    return normalizeManagedEffectSuccessorAuthorization(trigger);
  }
  throw new TypeError(
    "trigger.kind must be 'manual', 'workflow', or 'effect-successor'.",
  );
}

/**
 * @param {Record<string, any>} trigger - Verified run trigger.
 * @returns {'manual'|'workflow'|'effect-successor'} - Redacted run-directory kind.
 */
function runKindFromTrigger(trigger) {
  return trigger.kind === 'workflow'
    ? 'workflow'
    : trigger.kind === 'effect-successor'
      ? 'effect-successor'
      : 'manual';
}

/**
 * @param {unknown} value - Candidate durable manual request envelope.
 * @param {string} label - Human-readable boundary label.
 * @returns {{input: any, callerMetadata: Record<string, any>}} - Strict manual request envelope.
 */
export function normalizeActivityRequestEnvelope(value, label) {
  const envelope = cloneReferencedPayloadObject(value, label);
  assertExactKeys(envelope, ['input', 'callerMetadata'], label);
  return {
    input: cloneReferencedPayload(envelope.input, `${label}.input`),
    callerMetadata: cloneReferencedPayloadObject(
      envelope.callerMetadata,
      `${label}.callerMetadata`,
    ),
  };
}

/**
 * Validate the private input of one host-managed successor invocation. The
 * raw effect ID is target-owned while the remaining logical request is the
 * exact content copied from the verified source effect.
 * @param {unknown} value - Candidate successor run input.
 * @param {string} label - Human-readable boundary label.
 * @returns {{effectId: string, request: Record<string, any>}} - Exact target request.
 */
export function normalizeManagedEffectSuccessorRunInput(value, label) {
  const input = cloneReferencedPayloadObject(value, label);
  assertExactKeys(input, ['effectRequest'], label);
  const effectRequest = cloneReferencedPayloadObject(
    input.effectRequest,
    `${label}.effectRequest`,
  );
  assertExactKeys(
    effectRequest,
    [
      'effectId',
      'capability',
      'operation',
      'input',
      'requestedReplayProperties',
    ],
    `${label}.effectRequest`,
  );
  const effectId = assertOpaqueId(
    effectRequest.effectId,
    `${label}.effectRequest.effectId`,
  );
  const request = normalizeManagedEffectRequest(
    {
      capability: effectRequest.capability,
      operation: effectRequest.operation,
      input: effectRequest.input,
      requestedReplayProperties: effectRequest.requestedReplayProperties,
    },
    `${label}.effectRequest`,
  );
  return { effectId, request };
}

/**
 * @param {Record<string, any>} terminal - Verified terminal protocol frame.
 * @returns {{type: string, attemptId: string}} - Minimal durable terminal summary.
 */
export function createTerminalSummary(terminal) {
  return {
    type: terminal.type,
    attemptId: terminal.attemptId,
  };
}

/**
 * @param {unknown} value - Candidate terminal summary.
 * @param {string} label - Human-readable boundary label.
 * @returns {{type: string, attemptId: string}} - Strict terminal summary.
 */
function normalizeTerminalSummary(value, label) {
  const summary = cloneInlinePayload(value, label);
  assertExactKeys(summary, ['type', 'attemptId'], label);
  if (!TERMINAL_TYPES.has(summary.type)) {
    throw new TypeError(`${label}.type must be an activity terminal type.`);
  }
  return {
    type: summary.type,
    attemptId: assertOpaqueId(summary.attemptId, `${label}.attemptId`),
  };
}

/**
 * Normalize the immutable evidence-backed decision that resolves one retained
 * uncertain attempt. The verifier is deliberately fixed in V10: accepting a
 * caller-selected verifier would make the durable event claim semantics that
 * this ledger does not actually implement.
 * @param {unknown} value - Candidate reconciliation event payload.
 * @param {string} label - Human-readable value path.
 * @param {Set<string>} terminalTypes - Outcomes implemented by the owning lifecycle.
 * @returns {{reconciliationId: string, invocationId: string, attemptId: string, generation: number, coordinatorEpoch: number, fencingToken: string, uncertaintyEventId: string, uncertaintySequence: number, verifier: {kind: 'wharfie.activity-protocol', protocol: string, protocolVersion: number}, evidenceRef: Readonly<import('../../contracts/execution-payload.js').ExecutionPayloadReference>, terminal: {type: string, attemptId: string}, reason: any}} - Strict reconciliation proof reference.
 */
export function normalizeUncertainAttemptReconciliation(
  value,
  label,
  terminalTypes,
) {
  const reconciliation = cloneBoundedJsonObject(
    value,
    EXECUTION_LEDGER_MAX_INLINE_PAYLOAD_BYTES,
    label,
  );
  assertExactKeys(
    reconciliation,
    [
      'reconciliationId',
      'invocationId',
      'attemptId',
      'generation',
      'coordinatorEpoch',
      'fencingToken',
      'uncertaintyEventId',
      'uncertaintySequence',
      'verifier',
      'evidenceRef',
      'terminal',
      'reason',
    ],
    label,
  );
  const verifier = cloneBoundedJsonObject(
    reconciliation.verifier,
    EXECUTION_LEDGER_MAX_INLINE_PAYLOAD_BYTES,
    `${label}.verifier`,
  );
  assertExactKeys(
    verifier,
    ['kind', 'protocol', 'protocolVersion'],
    `${label}.verifier`,
  );
  if (
    !hasSameCanonicalJson(verifier, UNCERTAIN_ATTEMPT_RECONCILIATION_VERIFIER)
  ) {
    throw new TypeError(`${label}.verifier is not supported.`);
  }
  const terminal = normalizeTerminalSummary(
    reconciliation.terminal,
    `${label}.terminal`,
  );
  if (!terminalTypes.has(terminal.type)) {
    throw new TypeError(`${label}.terminal.type is not supported.`);
  }
  return {
    reconciliationId: assertOpaqueId(
      reconciliation.reconciliationId,
      `${label}.reconciliationId`,
    ),
    invocationId: assertOpaqueId(
      reconciliation.invocationId,
      `${label}.invocationId`,
    ),
    attemptId: assertOpaqueId(reconciliation.attemptId, `${label}.attemptId`),
    generation: assertPositiveSafeInteger(
      reconciliation.generation,
      `${label}.generation`,
    ),
    coordinatorEpoch: assertNonnegativeSafeInteger(
      reconciliation.coordinatorEpoch,
      `${label}.coordinatorEpoch`,
    ),
    fencingToken: assertOpaqueId(
      reconciliation.fencingToken,
      `${label}.fencingToken`,
    ),
    uncertaintyEventId: assertOpaqueId(
      reconciliation.uncertaintyEventId,
      `${label}.uncertaintyEventId`,
    ),
    uncertaintySequence: assertPositiveSafeInteger(
      reconciliation.uncertaintySequence,
      `${label}.uncertaintySequence`,
    ),
    verifier:
      /** @type {{kind: 'wharfie.activity-protocol', protocol: string, protocolVersion: number}} */ (
        cloneInlinePayload(
          UNCERTAIN_ATTEMPT_RECONCILIATION_VERIFIER,
          `${label}.verifier`,
        )
      ),
    evidenceRef: normalizePayloadReference(
      reconciliation.evidenceRef,
      ACTIVITY_EVIDENCE_PAYLOAD_SCHEMA,
      `${label}.evidenceRef`,
    ),
    terminal,
    reason: cloneInlinePayload(reconciliation.reason, `${label}.reason`),
  };
}

/**
 * Normalize the immutable evidence-backed decision that resolves one managed
 * effect while deliberately retaining its stopped physical attempt and
 * blocked aggregate. The original uncertainty event remains the causal link;
 * this record only adds a verifier-backed disposition.
 * @param {unknown} value - Candidate effect reconciliation payload.
 * @param {string} label - Human-readable value path.
 * @returns {{reconciliationId: string, invocationId: string, attemptId: string, effectId: string, generation: number, coordinatorEpoch: number, fencingToken: string, uncertaintyEventId: string, uncertaintySequence: number, verifier: {kind: string, version: number}, evidenceRef: Readonly<import('../../contracts/execution-payload.js').ExecutionPayloadReference>, resolutionStatus: string, reason: any}} - Strict reconciliation proof reference.
 */
export function normalizeUncertainEffectReconciliation(value, label) {
  const reconciliation = cloneBoundedJsonObject(
    value,
    EXECUTION_LEDGER_MAX_INLINE_PAYLOAD_BYTES,
    label,
  );
  assertExactKeys(
    reconciliation,
    [
      'reconciliationId',
      'invocationId',
      'attemptId',
      'effectId',
      'generation',
      'coordinatorEpoch',
      'fencingToken',
      'uncertaintyEventId',
      'uncertaintySequence',
      'verifier',
      'evidenceRef',
      'resolutionStatus',
      'reason',
    ],
    label,
  );
  if (
    ![
      EffectStatus.COMPLETED,
      EffectStatus.FAILED,
      EffectStatus.NOT_APPLIED,
    ].includes(reconciliation.resolutionStatus)
  ) {
    throw new TypeError(`${label}.resolutionStatus is not supported.`);
  }
  return {
    reconciliationId: assertOpaqueId(
      reconciliation.reconciliationId,
      `${label}.reconciliationId`,
    ),
    invocationId: assertOpaqueId(
      reconciliation.invocationId,
      `${label}.invocationId`,
    ),
    attemptId: assertOpaqueId(reconciliation.attemptId, `${label}.attemptId`),
    effectId: assertOpaqueId(reconciliation.effectId, `${label}.effectId`),
    generation: assertPositiveSafeInteger(
      reconciliation.generation,
      `${label}.generation`,
    ),
    coordinatorEpoch: assertNonnegativeSafeInteger(
      reconciliation.coordinatorEpoch,
      `${label}.coordinatorEpoch`,
    ),
    fencingToken: assertOpaqueId(
      reconciliation.fencingToken,
      `${label}.fencingToken`,
    ),
    uncertaintyEventId: assertOpaqueId(
      reconciliation.uncertaintyEventId,
      `${label}.uncertaintyEventId`,
    ),
    uncertaintySequence: assertPositiveSafeInteger(
      reconciliation.uncertaintySequence,
      `${label}.uncertaintySequence`,
    ),
    verifier: normalizeEffectVerifierDescriptor(
      reconciliation.verifier,
      `${label}.verifier`,
    ),
    evidenceRef: normalizePayloadReference(
      reconciliation.evidenceRef,
      reconciliation.resolutionStatus === EffectStatus.NOT_APPLIED
        ? MANAGED_EFFECT_RECONCILIATION_EVIDENCE_PAYLOAD_SCHEMA
        : MANAGED_EFFECT_OUTCOME_PAYLOAD_SCHEMA,
      `${label}.evidenceRef`,
    ),
    resolutionStatus: reconciliation.resolutionStatus,
    reason: cloneInlinePayload(reconciliation.reason, `${label}.reason`),
  };
}

/**
 * @param {any} value - Candidate record.
 * @param {string} runId - Expected run identity.
 * @param {string} sortKey - Expected exact sort key.
 * @param {string} type - Expected record type.
 * @returns {Record<string, any>} - Validated record.
 */
export function requireRecord(value, runId, sortKey, type) {
  if (
    !value ||
    value[KEY_NAME] !== runId ||
    value[SORT_KEY_NAME] !== sortKey ||
    value.record_type !== type ||
    value.schema_version !== EXECUTION_LEDGER_SCHEMA_VERSION
  ) {
    throw new ExecutionLedgerProjectionError(runId, 'record shape mismatch');
  }
  return value;
}

/**
 * @param {string} runId - Run identity.
 * @param {number} version - Head version.
 * @param {number} sequence - Last allocated event sequence.
 * @param {string} appId - Immutable app identity.
 * @param {string} revisionId - Immutable revision identity.
 * @returns {Record<string, any>} - Head record.
 */
export function createHeadRecord(runId, version, sequence, appId, revisionId) {
  return {
    [KEY_NAME]: runId,
    [SORT_KEY_NAME]: getRunHeadSortKey(),
    record_type: 'execution_ledger_head',
    schema_version: EXECUTION_LEDGER_SCHEMA_VERSION,
    version,
    sequence,
    app_id: appId,
    revision_id: revisionId,
  };
}

/**
 * @param {string} runId - Run identity.
 * @param {Record<string, any>} data - Run projection.
 * @returns {Record<string, any>} - Run projection record.
 */
export function createRunProjectionRecord(runId, data) {
  return {
    [KEY_NAME]: runId,
    [SORT_KEY_NAME]: getRunProjectionSortKey(),
    record_type: 'execution_ledger_run_projection',
    schema_version: EXECUTION_LEDGER_SCHEMA_VERSION,
    status: data.status,
    version: data.version,
    sequence: data.lastSequence,
    app_id: data.appId,
    revision_id: data.revisionId,
    data: cloneInlinePayload(data, 'run projection'),
  };
}

/**
 * @param {unknown} value - Candidate workflow cursor projection.
 * @param {string} runId - Expected workflow run identity.
 * @returns {Record<string, any>} - Strict workflow cursor snapshot.
 */
export function normalizeWorkflowCursorSnapshot(value, runId) {
  try {
    const cursor = normalizeWorkflowCursor(value, 'workflow cursor projection');
    if (cursor.runId !== runId) {
      throw new TypeError('workflow cursor projection run identity mismatch.');
    }
    return cursor;
  } catch (error) {
    if (error instanceof ExecutionLedgerProjectionError) throw error;
    throw new ExecutionLedgerProjectionError(
      runId,
      'invalid workflow cursor projection',
    );
  }
}

/**
 * @param {string} runId - Workflow run identity.
 * @param {Record<string, any>} data - Workflow cursor projection.
 * @returns {Record<string, any>} - Typed cursor projection record.
 */
export function createWorkflowCursorProjectionRecord(runId, data) {
  const cursor = normalizeWorkflowCursorSnapshot(data, runId);
  return {
    [KEY_NAME]: runId,
    [SORT_KEY_NAME]: getWorkflowCursorProjectionSortKey(),
    record_type: 'execution_ledger_workflow_cursor_projection',
    schema_version: EXECUTION_LEDGER_SCHEMA_VERSION,
    disposition: cursor.disposition,
    version: cursor.version,
    sequence: cursor.lastSequence,
    revision_id: cursor.revisionId,
    data: cloneInlinePayload(cursor, 'workflow cursor projection'),
  };
}

/**
 * @param {unknown} value - Candidate workflow timer projection.
 * @param {string} runId - Expected workflow run identity.
 * @returns {Record<string, any>} - Strict timer snapshot.
 */
export function normalizeWorkflowTimerSnapshot(value, runId) {
  const timer = cloneBoundedJsonObject(
    value,
    EXECUTION_LEDGER_MAX_INLINE_PAYLOAD_BYTES,
    'workflow timer projection',
  );
  assertSnapshotKeys(
    timer,
    [
      'schemaVersion',
      'runId',
      'timerId',
      'appId',
      'revisionId',
      'workflowId',
      'planId',
      'continuationId',
      'stepId',
      'stepIndex',
      'status',
      'scheduledAt',
      'dueAt',
      'version',
      'lastSequence',
      'createdAt',
      'updatedAt',
    ],
    ['firedAt', 'outputRef', 'cancellationRequest'],
    'workflow timer projection',
  );
  if (
    timer.schemaVersion !== EXECUTION_LEDGER_SCHEMA_VERSION ||
    timer.runId !== runId
  ) {
    throw new ExecutionLedgerProjectionError(runId, 'workflow timer scope');
  }
  assertWorkflowRunId(timer.runId, 'workflow timer runId');
  assertWorkflowTimerId(timer.timerId, 'workflow timer timerId');
  assertLogicalId(timer.appId, 'workflow timer appId');
  assertApplicationRevisionId(timer.revisionId, 'workflow timer revisionId');
  assertLogicalId(timer.workflowId, 'workflow timer workflowId');
  assertOpaqueId(timer.planId, 'workflow timer planId');
  assertOpaqueId(timer.continuationId, 'workflow timer continuationId');
  assertLogicalId(timer.stepId, 'workflow timer stepId');
  timer.stepIndex = assertNonnegativeSafeInteger(
    timer.stepIndex,
    'workflow timer stepIndex',
  );
  if (
    timer.timerId !==
    createWorkflowTimerId({
      runId,
      planId: timer.planId,
      stepId: timer.stepId,
      stepIndex: timer.stepIndex,
    })
  ) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'workflow timer activation identity',
    );
  }
  if (!Object.values(WorkflowTimerStatus).includes(timer.status)) {
    throw new ExecutionLedgerProjectionError(runId, 'workflow timer status');
  }
  timer.scheduledAt = normalizeObservedAt(
    timer.scheduledAt,
    'workflow timer scheduledAt',
  );
  timer.dueAt = normalizeObservedAt(timer.dueAt, 'workflow timer dueAt');
  if (timer.dueAt <= timer.scheduledAt) {
    throw new ExecutionLedgerProjectionError(runId, 'workflow timer dueAt');
  }
  timer.version = assertPositiveSafeInteger(
    timer.version,
    'workflow timer version',
  );
  timer.lastSequence = assertPositiveSafeInteger(
    timer.lastSequence,
    'workflow timer sequence',
  );
  timer.createdAt = normalizeObservedAt(
    timer.createdAt,
    'workflow timer createdAt',
  );
  timer.updatedAt = normalizeObservedAt(
    timer.updatedAt,
    'workflow timer updatedAt',
  );
  const hasFiredAt = Object.prototype.hasOwnProperty.call(timer, 'firedAt');
  const hasOutputRef = Object.prototype.hasOwnProperty.call(timer, 'outputRef');
  const hasCancellation = Object.prototype.hasOwnProperty.call(
    timer,
    'cancellationRequest',
  );
  if (
    (timer.status === WorkflowTimerStatus.WAITING &&
      (hasFiredAt || hasOutputRef || hasCancellation)) ||
    (timer.status === WorkflowTimerStatus.FIRED &&
      (!hasFiredAt || !hasOutputRef || hasCancellation)) ||
    (timer.status === WorkflowTimerStatus.CANCELLED &&
      (hasFiredAt || hasOutputRef || !hasCancellation))
  ) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'workflow timer lifecycle fields',
    );
  }
  if (hasFiredAt) {
    timer.firedAt = normalizeObservedAt(
      timer.firedAt,
      'workflow timer firedAt',
    );
    if (timer.firedAt < timer.dueAt) {
      throw new ExecutionLedgerProjectionError(
        runId,
        'workflow timer fired before dueAt',
      );
    }
  }
  if (hasOutputRef) {
    timer.outputRef = normalizePayloadReference(
      timer.outputRef,
      WORKFLOW_OUTPUT_PAYLOAD_SCHEMA,
      'workflow timer outputRef',
    );
  }
  if (hasCancellation) {
    timer.cancellationRequest = normalizeCancellationRequest(
      timer.cancellationRequest,
      'workflow timer cancellationRequest',
    );
  }
  return timer;
}

/**
 * @param {string} runId - Workflow run identity.
 * @param {Record<string, any>} data - Timer projection.
 * @returns {Record<string, any>} - Typed timer projection record.
 */
export function createWorkflowTimerProjectionRecord(runId, data) {
  const timer = normalizeWorkflowTimerSnapshot(data, runId);
  return {
    [KEY_NAME]: runId,
    [SORT_KEY_NAME]: getWorkflowTimerProjectionSortKey(timer.timerId),
    record_type: 'execution_ledger_workflow_timer_projection',
    schema_version: EXECUTION_LEDGER_SCHEMA_VERSION,
    timer_id: timer.timerId,
    status: timer.status,
    version: timer.version,
    sequence: timer.lastSequence,
    revision_id: timer.revisionId,
    data: cloneInlinePayload(timer, 'workflow timer projection'),
  };
}

/**
 * @param {unknown} value - Candidate workflow signal-wait projection.
 * @param {string} runId - Expected workflow run identity.
 * @returns {Record<string, any>} - Strict signal-wait snapshot.
 */
export function normalizeWorkflowSignalWaitSnapshot(value, runId) {
  const wait = cloneBoundedJsonObject(
    value,
    EXECUTION_LEDGER_MAX_INLINE_PAYLOAD_BYTES,
    'workflow signal-wait projection',
  );
  assertSnapshotKeys(
    wait,
    [
      'schemaVersion',
      'runId',
      'signalWaitId',
      'appId',
      'revisionId',
      'workflowId',
      'planId',
      'continuationId',
      'stepId',
      'stepIndex',
      'signalId',
      'status',
      'version',
      'lastSequence',
      'createdAt',
      'updatedAt',
    ],
    ['deliveryId', 'payloadRef', 'acceptedAt', 'cancellationRequest'],
    'workflow signal-wait projection',
  );
  if (
    wait.schemaVersion !== EXECUTION_LEDGER_SCHEMA_VERSION ||
    wait.runId !== runId
  ) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'workflow signal-wait scope',
    );
  }
  assertWorkflowRunId(wait.runId, 'workflow signal-wait runId');
  assertWorkflowSignalWaitId(
    wait.signalWaitId,
    'workflow signal-wait signalWaitId',
  );
  assertLogicalId(wait.appId, 'workflow signal-wait appId');
  assertApplicationRevisionId(
    wait.revisionId,
    'workflow signal-wait revisionId',
  );
  assertLogicalId(wait.workflowId, 'workflow signal-wait workflowId');
  assertOpaqueId(wait.planId, 'workflow signal-wait planId');
  assertOpaqueId(wait.continuationId, 'workflow signal-wait continuationId');
  assertLogicalId(wait.stepId, 'workflow signal-wait stepId');
  assertLogicalId(wait.signalId, 'workflow signal-wait signalId');
  if (wait.signalId !== wait.stepId) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'workflow signal-wait signal identity',
    );
  }
  wait.stepIndex = assertNonnegativeSafeInteger(
    wait.stepIndex,
    'workflow signal-wait stepIndex',
  );
  if (
    wait.signalWaitId !==
    createWorkflowSignalWaitId({
      runId,
      planId: wait.planId,
      stepId: wait.stepId,
      stepIndex: wait.stepIndex,
    })
  ) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'workflow signal-wait activation identity',
    );
  }
  if (!Object.values(WorkflowSignalWaitStatus).includes(wait.status)) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'workflow signal-wait status',
    );
  }
  wait.version = assertPositiveSafeInteger(
    wait.version,
    'workflow signal-wait version',
  );
  wait.lastSequence = assertPositiveSafeInteger(
    wait.lastSequence,
    'workflow signal-wait sequence',
  );
  wait.createdAt = normalizeObservedAt(
    wait.createdAt,
    'workflow signal-wait createdAt',
  );
  wait.updatedAt = normalizeObservedAt(
    wait.updatedAt,
    'workflow signal-wait updatedAt',
  );
  const acceptedFields = ['deliveryId', 'payloadRef', 'acceptedAt'];
  const acceptedCount = acceptedFields.filter((field) =>
    Object.prototype.hasOwnProperty.call(wait, field),
  ).length;
  const hasCancellation = Object.prototype.hasOwnProperty.call(
    wait,
    'cancellationRequest',
  );
  if (
    (wait.status === WorkflowSignalWaitStatus.WAITING &&
      (acceptedCount !== 0 || hasCancellation)) ||
    (wait.status === WorkflowSignalWaitStatus.CONSUMED &&
      (acceptedCount !== acceptedFields.length || hasCancellation)) ||
    (wait.status === WorkflowSignalWaitStatus.CANCELLED &&
      (acceptedCount !== 0 || !hasCancellation))
  ) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'workflow signal-wait lifecycle fields',
    );
  }
  if (wait.status === WorkflowSignalWaitStatus.CONSUMED) {
    wait.deliveryId = assertOpaqueId(
      wait.deliveryId,
      'workflow signal-wait deliveryId',
    );
    wait.payloadRef = normalizePayloadReference(
      wait.payloadRef,
      WORKFLOW_OUTPUT_PAYLOAD_SCHEMA,
      'workflow signal-wait payloadRef',
    );
    wait.acceptedAt = normalizeObservedAt(
      wait.acceptedAt,
      'workflow signal-wait acceptedAt',
    );
  }
  if (hasCancellation) {
    wait.cancellationRequest = normalizeCancellationRequest(
      wait.cancellationRequest,
      'workflow signal-wait cancellationRequest',
    );
  }
  return wait;
}

/**
 * @param {string} runId - Workflow run identity.
 * @param {Record<string, any>} data - Signal-wait projection.
 * @returns {Record<string, any>} - Typed signal-wait projection record.
 */
export function createWorkflowSignalWaitProjectionRecord(runId, data) {
  const wait = normalizeWorkflowSignalWaitSnapshot(data, runId);
  return {
    [KEY_NAME]: runId,
    [SORT_KEY_NAME]: getWorkflowSignalWaitProjectionSortKey(wait.signalWaitId),
    record_type: 'execution_ledger_workflow_signal_wait_projection',
    schema_version: EXECUTION_LEDGER_SCHEMA_VERSION,
    signal_wait_id: wait.signalWaitId,
    status: wait.status,
    version: wait.version,
    sequence: wait.lastSequence,
    revision_id: wait.revisionId,
    data: cloneInlinePayload(wait, 'workflow signal-wait projection'),
  };
}

/**
 * @param {unknown} value - Candidate per-run signal-delivery projection.
 * @param {string} runId - Expected workflow run identity.
 * @returns {Record<string, any>} - Strict signal-delivery decision.
 */
export function normalizeWorkflowSignalDeliverySnapshot(value, runId) {
  const delivery = cloneBoundedJsonObject(
    value,
    EXECUTION_LEDGER_MAX_INLINE_PAYLOAD_BYTES,
    'workflow signal delivery projection',
  );
  assertSnapshotKeys(
    delivery,
    [
      'schemaVersion',
      'runId',
      'deliveryId',
      'appId',
      'signalId',
      'payloadRef',
      'actor',
      'status',
      'version',
      'lastSequence',
      'observedAt',
    ],
    ['signalWaitId', 'rejectionReason'],
    'workflow signal delivery projection',
  );
  if (
    delivery.schemaVersion !== EXECUTION_LEDGER_SCHEMA_VERSION ||
    delivery.runId !== runId
  ) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'workflow signal delivery scope',
    );
  }
  assertWorkflowRunId(delivery.runId, 'workflow signal delivery runId');
  delivery.deliveryId = assertOpaqueId(
    delivery.deliveryId,
    'workflow signal delivery deliveryId',
  );
  assertLogicalId(delivery.appId, 'workflow signal delivery appId');
  assertLogicalId(delivery.signalId, 'workflow signal delivery signalId');
  delivery.payloadRef = normalizePayloadReference(
    delivery.payloadRef,
    WORKFLOW_OUTPUT_PAYLOAD_SCHEMA,
    'workflow signal delivery payloadRef',
  );
  delivery.actor = normalizeActor(delivery.actor);
  if (!Object.values(WorkflowSignalDeliveryStatus).includes(delivery.status)) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'workflow signal delivery status',
    );
  }
  delivery.version = assertPositiveSafeInteger(
    delivery.version,
    'workflow signal delivery version',
  );
  delivery.lastSequence = assertPositiveSafeInteger(
    delivery.lastSequence,
    'workflow signal delivery sequence',
  );
  delivery.observedAt = normalizeObservedAt(
    delivery.observedAt,
    'workflow signal delivery observedAt',
  );
  const hasWait = Object.prototype.hasOwnProperty.call(
    delivery,
    'signalWaitId',
  );
  const hasReason = Object.prototype.hasOwnProperty.call(
    delivery,
    'rejectionReason',
  );
  if (
    (delivery.status === WorkflowSignalDeliveryStatus.ACCEPTED &&
      (!hasWait || hasReason)) ||
    (delivery.status === WorkflowSignalDeliveryStatus.REJECTED &&
      (hasWait || !hasReason))
  ) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'workflow signal delivery lifecycle fields',
    );
  }
  if (hasWait) {
    assertWorkflowSignalWaitId(
      delivery.signalWaitId,
      'workflow signal delivery signalWaitId',
    );
  }
  if (
    hasReason &&
    !['early-signal', 'unexpected-signal', 'late-signal'].includes(
      delivery.rejectionReason,
    )
  ) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'workflow signal delivery rejection reason',
    );
  }
  return delivery;
}

/**
 * @param {string} runId - Workflow run identity.
 * @param {Record<string, any>} data - Signal-delivery projection.
 * @returns {Record<string, any>} - Typed per-run delivery projection record.
 */
export function createWorkflowSignalDeliveryProjectionRecord(runId, data) {
  const delivery = normalizeWorkflowSignalDeliverySnapshot(data, runId);
  return {
    [KEY_NAME]: runId,
    [SORT_KEY_NAME]: getWorkflowSignalDeliveryProjectionSortKey(
      delivery.deliveryId,
    ),
    record_type: 'execution_ledger_workflow_signal_delivery_projection',
    schema_version: EXECUTION_LEDGER_SCHEMA_VERSION,
    delivery_id: delivery.deliveryId,
    status: delivery.status,
    version: delivery.version,
    sequence: delivery.lastSequence,
    data: cloneInlinePayload(delivery, 'workflow signal delivery projection'),
  };
}

/**
 * @param {Record<string, any>} run - Workflow run snapshot.
 * @param {Record<string, any>} cursor - Cursor selecting the new timer.
 * @param {Record<string, any>} descriptor - Pure timer materialization.
 * @param {number} sequence - Creating event sequence.
 * @param {number} observedAt - Creating event time.
 * @returns {Record<string, any>} - Initial waiting timer projection.
 */
export function createWaitingWorkflowTimerSnapshot(
  run,
  cursor,
  descriptor,
  sequence,
  observedAt,
) {
  return normalizeWorkflowTimerSnapshot(
    {
      schemaVersion: EXECUTION_LEDGER_SCHEMA_VERSION,
      runId: run.runId,
      timerId: descriptor.timerId,
      appId: run.appId,
      revisionId: run.revisionId,
      workflowId: cursor.workflowId,
      planId: cursor.planId,
      continuationId: descriptor.continuationId,
      stepId: descriptor.stepId,
      stepIndex: descriptor.stepIndex,
      status: WorkflowTimerStatus.WAITING,
      scheduledAt: descriptor.scheduledAt,
      dueAt: descriptor.dueAt,
      version: 1,
      lastSequence: sequence,
      createdAt: observedAt,
      updatedAt: observedAt,
    },
    run.runId,
  );
}

/**
 * @param {Record<string, any>} run - Workflow run snapshot.
 * @param {Record<string, any>} cursor - Cursor selecting the new wait.
 * @param {Record<string, any>} descriptor - Pure signal-wait materialization.
 * @param {number} sequence - Creating event sequence.
 * @param {number} observedAt - Creating event time.
 * @returns {Record<string, any>} - Initial waiting signal projection.
 */
export function createWaitingWorkflowSignalSnapshot(
  run,
  cursor,
  descriptor,
  sequence,
  observedAt,
) {
  return normalizeWorkflowSignalWaitSnapshot(
    {
      schemaVersion: EXECUTION_LEDGER_SCHEMA_VERSION,
      runId: run.runId,
      signalWaitId: descriptor.signalWaitId,
      appId: run.appId,
      revisionId: run.revisionId,
      workflowId: cursor.workflowId,
      planId: cursor.planId,
      continuationId: descriptor.continuationId,
      stepId: descriptor.stepId,
      stepIndex: descriptor.stepIndex,
      signalId: descriptor.signalId,
      status: WorkflowSignalWaitStatus.WAITING,
      version: 1,
      lastSequence: sequence,
      createdAt: observedAt,
      updatedAt: observedAt,
    },
    run.runId,
  );
}

/**
 * Build the small, redacted projection used to locate a service's run history.
 * The directory contains no payload references, terminal data, evidence, or
 * fencing tokens; callers must rebuild the referenced run before relying on
 * any state.
 * @param {string} runId - Durable run identity.
 * @param {Record<string, any>} data - Verified run snapshot.
 * @returns {Record<string, any>} - Typed directory record.
 */
export function createRunDirectoryRecord(runId, data) {
  if (data.runId !== runId) {
    throw new ExecutionLedgerProjectionError(runId, 'directory run identity');
  }
  const scope = createExecutionLedgerRunDirectoryScope({ appId: data.appId });
  return {
    [KEY_NAME]: scope.directoryId,
    [SORT_KEY_NAME]: getExecutionLedgerRunDirectorySortKey({
      createdAt: data.createdAt,
      runId,
    }),
    record_type: RUN_DIRECTORY_RECORD_TYPE,
    schema_version: EXECUTION_LEDGER_SCHEMA_VERSION,
    service_id: scope.serviceId,
    app_id: data.appId,
    ledger_run_id: runId,
    revision_id: data.revisionId,
    run_kind: runKindFromTrigger(data.trigger),
    status: data.status,
    version: data.version,
    sequence: data.lastSequence,
    created_at: data.createdAt,
    updated_at: data.updatedAt,
  };
}

/**
 * @param {string} successorId - Stable public successor identity.
 * @returns {string} - App-directory-scoped immutable identity key.
 */
export function getSuccessorIdentitySortKey(successorId) {
  const normalized = assertOpaqueId(successorId, 'successorId');
  return `${SUCCESSOR_IDENTITY_SORT_KEY_PREFIX}${createCanonicalJsonSha256Id({
    domain: 'wharfie:managed-effect-successor-public-id:v1',
    prefix: 'wsu',
    value: normalized,
    valuePath: 'managed effect successor public identity',
  })}`;
}

/**
 * @param {string} appId - Application scope.
 * @param {Record<string, any>} authorization - Exact immutable authorization.
 * @returns {Record<string, any>} - Global app-scoped successor identity row.
 */
export function createSuccessorIdentityRecord(appId, authorization) {
  const scope = createExecutionLedgerRunDirectoryScope({ appId });
  const normalized =
    normalizeManagedEffectSuccessorAuthorization(authorization);
  return {
    [KEY_NAME]: scope.directoryId,
    [SORT_KEY_NAME]: getSuccessorIdentitySortKey(normalized.successorId),
    record_type: 'execution_ledger_successor_identity',
    schema_version: EXECUTION_LEDGER_SCHEMA_VERSION,
    app_id: appId,
    successor_id: normalized.successorId,
    slot_id: normalized.slotId,
    source_run_id: normalized.source.runId,
    target_run_id: normalized.target.runId,
    authorization_digest: createCanonicalJsonSha256Id({
      domain: 'wharfie:managed-effect-successor-authorization:v1',
      prefix: 'wsy',
      value: normalized,
      valuePath: 'managed effect successor authorization',
    }),
  };
}

/**
 * @param {string} deliveryId - Stable app-scoped public delivery identity.
 * @returns {string} - Collision-safe app-directory sort key.
 */
export function getSignalDeliveryIdentitySortKey(deliveryId) {
  const normalized = assertOpaqueId(deliveryId, 'deliveryId');
  return `${SIGNAL_DELIVERY_IDENTITY_SORT_KEY_PREFIX}${createCanonicalJsonSha256Id(
    {
      domain: 'wharfie:workflow-signal-delivery-public-id:v1',
      prefix: 'wsd',
      value: normalized,
      valuePath: 'workflow signal delivery public identity',
    },
  )}`;
}

/**
 * @param {string} appId - Application identity scope.
 * @param {string} deliveryId - Stable public delivery identity.
 * @returns {string} - Stable per-run transition identity.
 */
export function createSignalDeliveryTransitionId(appId, deliveryId) {
  return createCanonicalJsonSha256Id({
    domain: 'wharfie:workflow-signal-delivery-transition:v1',
    prefix: 'wsg',
    value: {
      appId,
      deliveryId: assertOpaqueId(deliveryId, 'deliveryId'),
    },
    valuePath: 'workflow signal delivery transition identity',
  });
}

/**
 * @param {string} runId - Workflow run identity.
 * @param {string} timerId - Exact durable timer activation.
 * @returns {string} - Stable fire transition identity.
 */
export function createWorkflowTimerFireTransitionId(runId, timerId) {
  assertWorkflowRunId(runId, 'timer fire runId');
  assertWorkflowTimerId(timerId, 'timer fire timerId');
  return createCanonicalJsonSha256Id({
    domain: 'wharfie:workflow-timer-fire-transition:v1',
    prefix: 'wtf',
    value: {
      runId,
      timerId,
    },
    valuePath: 'workflow timer fire transition identity',
  });
}

/**
 * @param {{appId: string, runId: string, deliveryId: string, signalId: string, payloadId: string, actor: {kind: string, id: string}, transitionId: string, requestDigest: string}} value - Exact immutable delivery binding.
 * @returns {Record<string, any>} - Global app-scoped delivery identity row.
 */
export function createSignalDeliveryIdentityRecord(value) {
  const scope = createExecutionLedgerRunDirectoryScope({ appId: value.appId });
  assertWorkflowRunId(value.runId, 'signal delivery identity.runId');
  assertLogicalId(value.signalId, 'signal delivery identity.signalId');
  assertOpaqueId(value.deliveryId, 'signal delivery identity.deliveryId');
  assertOpaqueId(value.payloadId, 'signal delivery identity.payloadId');
  assertOpaqueId(value.transitionId, 'signal delivery identity.transitionId');
  assertOpaqueId(value.requestDigest, 'signal delivery identity.requestDigest');
  const actor = normalizeActor(value.actor);
  return {
    [KEY_NAME]: scope.directoryId,
    [SORT_KEY_NAME]: getSignalDeliveryIdentitySortKey(value.deliveryId),
    record_type: 'execution_ledger_signal_delivery_identity',
    schema_version: EXECUTION_LEDGER_SCHEMA_VERSION,
    app_id: value.appId,
    delivery_id: value.deliveryId,
    target_run_id: value.runId,
    signal_id: value.signalId,
    payload_id: value.payloadId,
    actor_kind: actor.kind,
    actor_id: actor.id,
    transition_id: value.transitionId,
    request_digest: value.requestDigest,
  };
}

/**
 * Strictly normalize a directory row before it becomes an index locator.
 * @param {unknown} raw - Candidate persisted directory row.
 * @param {string} appId - Expected application scope.
 * @returns {Record<string, any>} - Validated directory record.
 */
export function normalizeRunDirectoryRecord(raw, appId) {
  const record = cloneBoundedJsonObject(
    raw,
    EXECUTION_LEDGER_MAX_INLINE_PAYLOAD_BYTES,
    'run directory record',
  );
  assertExactKeys(
    record,
    [
      KEY_NAME,
      SORT_KEY_NAME,
      'record_type',
      'schema_version',
      'service_id',
      'app_id',
      'ledger_run_id',
      'revision_id',
      'run_kind',
      'status',
      'version',
      'sequence',
      'created_at',
      'updated_at',
    ],
    'run directory record',
  );
  assertLogicalId(appId, 'run directory appId');
  const scope = createExecutionLedgerRunDirectoryScope({ appId });
  const runId = assertOpaqueId(
    record.ledger_run_id,
    'run directory record.ledger_run_id',
  );
  if (
    record[KEY_NAME] !== scope.directoryId ||
    record[SORT_KEY_NAME] !==
      getExecutionLedgerRunDirectorySortKey({
        createdAt: record.created_at,
        runId,
      }) ||
    record.record_type !== RUN_DIRECTORY_RECORD_TYPE ||
    record.schema_version !== EXECUTION_LEDGER_SCHEMA_VERSION ||
    record.service_id !== scope.serviceId ||
    record.app_id !== appId ||
    !RUN_DIRECTORY_RUN_KINDS.has(record.run_kind)
  ) {
    throw new ExecutionLedgerProjectionError(runId, 'invalid run directory');
  }
  assertApplicationRevisionId(
    record.revision_id,
    'run directory record.revision_id',
  );
  if (!Object.values(RunStatus).includes(record.status)) {
    throw new ExecutionLedgerProjectionError(runId, 'run directory status');
  }
  assertPositiveSafeInteger(record.version, 'run directory record.version');
  assertPositiveSafeInteger(record.sequence, 'run directory record.sequence');
  normalizeObservedAt(record.created_at, 'run directory record.created_at');
  normalizeObservedAt(record.updated_at, 'run directory record.updated_at');
  return record;
}

/**
 * @param {Record<string, any>} directory - Validated directory record.
 * @param {Record<string, any>} run - Rebuilt verified run snapshot.
 * @returns {void} - Throws when the index and run projection disagree.
 */
export function assertRunDirectoryMatchesRun(directory, run) {
  const expected = createRunDirectoryRecord(run.runId, run);
  if (!hasSameCanonicalJson(directory, expected)) {
    throw new ExecutionLedgerProjectionError(
      run.runId,
      'run directory disagrees with projection',
    );
  }
}

/**
 * @param {string} runId - Run identity.
 * @param {Record<string, any>} data - Invocation projection.
 * @returns {Record<string, any>} - Invocation projection record.
 */
export function createInvocationProjectionRecord(runId, data) {
  return {
    [KEY_NAME]: runId,
    [SORT_KEY_NAME]: getInvocationProjectionSortKey(data.invocationId),
    record_type: 'execution_ledger_invocation_projection',
    schema_version: EXECUTION_LEDGER_SCHEMA_VERSION,
    invocation_id: data.invocationId,
    status: data.status,
    generation: data.generation,
    version: data.version,
    revision_id: data.revisionId,
    data: cloneInlinePayload(data, 'invocation projection'),
  };
}

/**
 * @param {string} runId - Run identity.
 * @param {Record<string, any>} data - Attempt projection.
 * @returns {Record<string, any>} - Attempt projection record.
 */
export function createAttemptProjectionRecord(runId, data) {
  return {
    [KEY_NAME]: runId,
    [SORT_KEY_NAME]: getAttemptProjectionSortKey(data.attemptId),
    record_type: 'execution_ledger_attempt_projection',
    schema_version: EXECUTION_LEDGER_SCHEMA_VERSION,
    invocation_id: data.invocationId,
    attempt_id: data.attemptId,
    status: data.status,
    generation: data.generation,
    version: data.version,
    fencing_token: data.fencingToken,
    coordinator_epoch: data.coordinatorEpoch,
    revision_id: data.revisionId,
    data: cloneInlinePayload(data, 'attempt projection'),
  };
}

/**
 * @param {string} runId - Run identity.
 * @param {Record<string, any>} data - Effect projection.
 * @returns {Record<string, any>} - Effect projection record.
 */
export function createEffectProjectionRecord(runId, data) {
  return {
    [KEY_NAME]: runId,
    [SORT_KEY_NAME]: getEffectProjectionSortKey(
      data.invocationId,
      data.effectId,
    ),
    record_type: 'execution_ledger_effect_projection',
    schema_version: EXECUTION_LEDGER_SCHEMA_VERSION,
    invocation_id: data.invocationId,
    effect_id: data.effectId,
    destination_effect_id: data.destinationEffectId,
    status: data.status,
    version: data.version,
    revision_id: data.revisionId,
    data: cloneInlinePayload(data, 'effect projection'),
  };
}

/**
 * @param {Record<string, any>} value - Candidate options object.
 * @param {string[]} allowed - Supported option names.
 * @param {string} label - Human-readable boundary label.
 * @returns {void}
 */
export function assertSupportedKeys(value, allowed, label) {
  const accepted = new Set(allowed);
  for (const key of Object.keys(value)) {
    if (!accepted.has(key)) {
      throw new TypeError(`${label}.${key} is not supported.`);
    }
  }
}

/**
 * @param {unknown} value - Candidate observation timestamp.
 * @param {string} label - Human-readable boundary label.
 * @returns {number} - Validated positive timestamp.
 */
export function normalizeObservedAt(value, label) {
  return assertPositiveSafeInteger(value, label);
}

/**
 * A local clock rollback must not strand a physical attempt. Order settlement
 * after the latest verified state, including any intervening audit event.
 * Explicit observations remain assertions about when the transition occurred.
 * @param {Record<string, any>} options - Cloned transition request.
 * @param {number} observedAt - Validated observation or clock sample.
 * @param {Record<string, any>} run - Verified run head.
 * @param {Record<string, any>} cursor - Current workflow cursor.
 * @param {Record<string, any>} attempt - Fenced physical attempt.
 * @param {'claim release'|'uncertainty'|'terminal'} phase - Settlement operation for diagnostics.
 * @returns {number} - Nondecreasing ledger event time.
 */
export function workflowSettlementTime(
  options,
  observedAt,
  run,
  cursor,
  attempt,
  phase,
) {
  const earliest = Math.max(run.updatedAt, cursor.updatedAt, attempt.updatedAt);
  if (observedAt >= earliest) return observedAt;
  if (Object.hasOwn(options, 'observedAt')) {
    throw new ExecutionLedgerConflictError(
      run.runId,
      `workflow ${phase} observation precedes durable state`,
    );
  }
  return earliest;
}

/**
 * Both append and fold derive the physical deadline from the immutable plan
 * and the original start event. Neither a claim nor a receipt replay starts
 * a new clock.
 * @param {Record<string, any>} step - Verified activity step.
 * @param {number} startedAt - Durable start observation.
 * @returns {{deadlineUnixMs?: number}} - Exact optional attempt fields.
 */
export function workflowStartDeadline(step, startedAt) {
  if (step.timeoutMs === undefined) return {};
  const deadlineUnixMs = startedAt + step.timeoutMs;
  if (!Number.isSafeInteger(deadlineUnixMs)) {
    throw new RangeError('Workflow activity deadline exceeds a safe integer.');
  }
  return { deadlineUnixMs };
}

/**
 * @param {string} invocationId - Invocation identity.
 * @param {string} attemptId - Attempt identity.
 * @returns {string} - Collision-free in-memory lookup key.
 */
export function attemptMapKey(invocationId, attemptId) {
  return JSON.stringify([invocationId, attemptId]);
}

/**
 * @param {string} invocationId - Invocation identity.
 * @param {string} effectId - Effect identity scoped to the invocation.
 * @returns {string} - Collision-free in-memory lookup key.
 */
export function effectMapKey(invocationId, effectId) {
  return JSON.stringify([invocationId, effectId]);
}

/**
 * @param {Record<string, any>} run - Candidate run snapshot.
 * @param {string} runId - Expected run identity.
 * @returns {Record<string, any>} - Strict cloned run snapshot.
 */
export function normalizeRunSnapshot(run, runId) {
  const value = cloneBoundedJsonObject(
    run,
    EXECUTION_LEDGER_MAX_INLINE_PAYLOAD_BYTES,
    'run snapshot',
  );
  assertSnapshotKeys(
    value,
    [
      'schemaVersion',
      'runId',
      'appId',
      'revisionId',
      'trigger',
      'requestRef',
      'status',
      'version',
      'lastSequence',
      'createdAt',
      'updatedAt',
    ],
    ['cancellationRequest'],
    'run snapshot',
  );
  if (value.schemaVersion !== EXECUTION_LEDGER_SCHEMA_VERSION) {
    throw new ExecutionLedgerProjectionError(runId, 'unsupported run schema');
  }
  if (value.runId !== runId) {
    throw new ExecutionLedgerProjectionError(runId, 'run projection identity');
  }
  assertLogicalId(value.appId, 'run projection appId');
  assertApplicationRevisionId(value.revisionId, 'run projection revisionId');
  if (!Object.values(RunStatus).includes(value.status)) {
    throw new ExecutionLedgerProjectionError(runId, 'run projection status');
  }
  assertPositiveSafeInteger(value.version, 'run projection version');
  assertPositiveSafeInteger(value.lastSequence, 'run projection sequence');
  normalizeObservedAt(value.createdAt, 'run projection createdAt');
  normalizeObservedAt(value.updatedAt, 'run projection updatedAt');
  value.trigger = normalizeRunTrigger(value.trigger, value.appId);
  value.requestRef = normalizePayloadReference(
    value.requestRef,
    value.trigger.kind === 'workflow'
      ? WORKFLOW_START_PAYLOAD_SCHEMA
      : ACTIVITY_REQUEST_PAYLOAD_SCHEMA,
    'run projection requestRef',
  );
  const hasCancellationRequest = Object.prototype.hasOwnProperty.call(
    value,
    'cancellationRequest',
  );
  if (value.status === RunStatus.CANCELLED && !hasCancellationRequest) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'cancelled run lacks cancellation request',
    );
  }
  if (hasCancellationRequest) {
    value.cancellationRequest = normalizeCancellationRequest(
      value.cancellationRequest,
      'run projection cancellationRequest',
    );
  }
  return value;
}

/**
 * Bind a workflow activity invocation to the exact persisted cursor that
 * materialized its logical request. Physical attempts retain their separate
 * generation and fence identities.
 * @param {unknown} value - Candidate workflow invocation binding.
 * @param {string} label - Human-readable boundary label.
 * @returns {{workflowId: string, planId: string, continuationId: string, stepId: string, stepIndex: number}} - Exact cursor binding.
 */
function normalizeWorkflowInvocationBinding(value, label) {
  const binding = cloneBoundedJsonObject(
    value,
    EXECUTION_LEDGER_MAX_INLINE_PAYLOAD_BYTES,
    label,
  );
  assertExactKeys(
    binding,
    ['workflowId', 'planId', 'continuationId', 'stepId', 'stepIndex'],
    label,
  );
  assertLogicalId(binding.workflowId, `${label}.workflowId`);
  assertOpaqueId(binding.planId, `${label}.planId`);
  assertOpaqueId(binding.continuationId, `${label}.continuationId`);
  assertLogicalId(binding.stepId, `${label}.stepId`);
  assertNonnegativeSafeInteger(binding.stepIndex, `${label}.stepIndex`);
  return /** @type {{workflowId: string, planId: string, continuationId: string, stepId: string, stepIndex: number}} */ (
    binding
  );
}

/**
 * @param {Record<string, any>} invocation - Candidate invocation snapshot.
 * @param {string} runId - Expected run identity.
 * @returns {Record<string, any>} - Strict cloned invocation snapshot.
 */
export function normalizeInvocationSnapshot(invocation, runId) {
  const value = cloneBoundedJsonObject(
    invocation,
    EXECUTION_LEDGER_MAX_INLINE_PAYLOAD_BYTES,
    'invocation snapshot',
  );
  assertSnapshotKeys(
    value,
    [
      'schemaVersion',
      'runId',
      'invocationId',
      'appId',
      'revisionId',
      'activityId',
      'requestRef',
      'status',
      'generation',
      'version',
      'lastSequence',
      'createdAt',
      'updatedAt',
    ],
    ['terminal', 'uncertainty', 'cancellationRequest', 'workflow'],
    'invocation snapshot',
  );
  if (value.schemaVersion !== EXECUTION_LEDGER_SCHEMA_VERSION) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'unsupported invocation schema',
    );
  }
  if (value.runId !== runId) {
    throw new ExecutionLedgerProjectionError(runId, 'invocation run identity');
  }
  assertOpaqueId(value.invocationId, 'invocation projection invocationId');
  assertLogicalId(value.appId, 'invocation projection appId');
  assertApplicationRevisionId(
    value.revisionId,
    'invocation projection revisionId',
  );
  assertLogicalId(value.activityId, 'invocation projection activityId');
  if (!Object.values(InvocationStatus).includes(value.status)) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'invocation projection status',
    );
  }
  assertNonnegativeSafeInteger(
    value.generation,
    'invocation projection generation',
  );
  assertPositiveSafeInteger(value.version, 'invocation projection version');
  assertPositiveSafeInteger(
    value.lastSequence,
    'invocation projection sequence',
  );
  normalizeObservedAt(value.createdAt, 'invocation projection createdAt');
  normalizeObservedAt(value.updatedAt, 'invocation projection updatedAt');
  value.requestRef = normalizePayloadReference(
    value.requestRef,
    ACTIVITY_REQUEST_PAYLOAD_SCHEMA,
    'invocation projection requestRef',
  );
  const hasTerminal = Object.prototype.hasOwnProperty.call(value, 'terminal');
  const hasUncertainty = Object.prototype.hasOwnProperty.call(
    value,
    'uncertainty',
  );
  const hasCancellationRequest = Object.prototype.hasOwnProperty.call(
    value,
    'cancellationRequest',
  );
  const hasWorkflow = Object.prototype.hasOwnProperty.call(value, 'workflow');
  if (
    ([InvocationStatus.RUNNABLE, InvocationStatus.RUNNING].includes(
      value.status,
    ) &&
      (hasTerminal || hasUncertainty)) ||
    (value.status === InvocationStatus.UNCERTAIN &&
      (!hasUncertainty || hasTerminal)) ||
    ([InvocationStatus.COMPLETED, InvocationStatus.FAILED].includes(
      value.status,
    ) &&
      (!hasTerminal || hasUncertainty)) ||
    (value.status === InvocationStatus.CANCELLED &&
      (!hasCancellationRequest || hasUncertainty))
  ) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'invalid invocation lifecycle fields',
    );
  }
  if (hasTerminal) {
    value.terminal = normalizeTerminalSummary(
      value.terminal,
      'invocation projection terminal',
    );
  }
  if (hasUncertainty) {
    value.uncertainty = cloneInlinePayload(
      value.uncertainty,
      'invocation projection uncertainty',
    );
  }
  if (hasCancellationRequest) {
    value.cancellationRequest = normalizeCancellationRequest(
      value.cancellationRequest,
      'invocation projection cancellationRequest',
    );
  }
  if (hasWorkflow) {
    value.workflow = normalizeWorkflowInvocationBinding(
      value.workflow,
      'invocation projection workflow',
    );
  }
  return value;
}

/**
 * @param {Record<string, any>} attempt - Candidate attempt snapshot.
 * @param {string} runId - Expected run identity.
 * @returns {Record<string, any>} - Strict cloned attempt snapshot.
 */
export function normalizeAttemptSnapshot(attempt, runId) {
  const value = cloneBoundedJsonObject(
    attempt,
    EXECUTION_LEDGER_MAX_INLINE_PAYLOAD_BYTES,
    'attempt snapshot',
  );
  assertSnapshotKeys(
    value,
    [
      'schemaVersion',
      'runId',
      'invocationId',
      'attemptId',
      'appId',
      'revisionId',
      'activityId',
      'status',
      'generation',
      'version',
      'coordinatorEpoch',
      'fencingToken',
      'claimedAt',
      'updatedAt',
      'lastSequence',
    ],
    [
      'startedAt',
      'deadlineUnixMs',
      'terminal',
      'evidenceRef',
      'abandonment',
      'cancellationRequest',
    ],
    'attempt snapshot',
  );
  if (value.schemaVersion !== EXECUTION_LEDGER_SCHEMA_VERSION) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'unsupported attempt schema',
    );
  }
  if (value.runId !== runId) {
    throw new ExecutionLedgerProjectionError(runId, 'attempt run identity');
  }
  assertOpaqueId(value.invocationId, 'attempt projection invocationId');
  assertOpaqueId(value.attemptId, 'attempt projection attemptId');
  assertLogicalId(value.appId, 'attempt projection appId');
  assertApplicationRevisionId(
    value.revisionId,
    'attempt projection revisionId',
  );
  assertLogicalId(value.activityId, 'attempt projection activityId');
  if (!Object.values(AttemptStatus).includes(value.status)) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'attempt projection status',
    );
  }
  assertPositiveSafeInteger(value.generation, 'attempt projection generation');
  assertPositiveSafeInteger(value.version, 'attempt projection version');
  assertNonnegativeSafeInteger(
    value.coordinatorEpoch,
    'attempt projection coordinatorEpoch',
  );
  assertOpaqueId(value.fencingToken, 'attempt projection fencingToken');
  assertPositiveSafeInteger(value.lastSequence, 'attempt projection sequence');
  normalizeObservedAt(value.claimedAt, 'attempt projection claimedAt');
  normalizeObservedAt(value.updatedAt, 'attempt projection updatedAt');
  const hasStartedAt = Object.prototype.hasOwnProperty.call(value, 'startedAt');
  const hasTerminal = Object.prototype.hasOwnProperty.call(value, 'terminal');
  const hasEvidenceRef = Object.prototype.hasOwnProperty.call(
    value,
    'evidenceRef',
  );
  const hasAbandonment = Object.prototype.hasOwnProperty.call(
    value,
    'abandonment',
  );
  const hasCancellationRequest = Object.prototype.hasOwnProperty.call(
    value,
    'cancellationRequest',
  );
  if (
    (value.status === AttemptStatus.CLAIMED &&
      (hasStartedAt ||
        hasTerminal ||
        hasEvidenceRef ||
        hasAbandonment ||
        hasCancellationRequest)) ||
    (value.status === AttemptStatus.STARTED &&
      (!hasStartedAt || hasTerminal || hasEvidenceRef || hasAbandonment)) ||
    ([AttemptStatus.COMPLETED, AttemptStatus.FAILED].includes(value.status) &&
      (!hasStartedAt || !hasTerminal || !hasEvidenceRef || hasAbandonment)) ||
    (value.status === AttemptStatus.CANCELLED &&
      (!hasCancellationRequest ||
        hasAbandonment ||
        hasStartedAt !== hasTerminal ||
        hasTerminal !== hasEvidenceRef)) ||
    (value.status === AttemptStatus.ABANDONED &&
      (hasTerminal || hasEvidenceRef || !hasAbandonment))
  ) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'invalid attempt lifecycle fields',
    );
  }
  if (hasStartedAt) {
    normalizeObservedAt(value.startedAt, 'attempt projection startedAt');
  }
  if (
    Object.hasOwn(value, 'deadlineUnixMs') &&
    (!hasStartedAt ||
      !Number.isSafeInteger(value.deadlineUnixMs) ||
      value.deadlineUnixMs <= value.startedAt)
  ) {
    throw new ExecutionLedgerProjectionError(runId, 'invalid attempt deadline');
  }
  if (hasTerminal) {
    value.terminal = normalizeTerminalSummary(
      value.terminal,
      'attempt projection terminal',
    );
  }
  if (hasEvidenceRef) {
    value.evidenceRef = normalizePayloadReference(
      value.evidenceRef,
      ACTIVITY_EVIDENCE_PAYLOAD_SCHEMA,
      'attempt projection evidenceRef',
    );
  }
  if (hasAbandonment) {
    value.abandonment = cloneInlinePayload(
      value.abandonment,
      'attempt projection abandonment',
    );
  }
  if (hasCancellationRequest) {
    value.cancellationRequest = normalizeCancellationRequest(
      value.cancellationRequest,
      'attempt projection cancellationRequest',
    );
  }
  return value;
}

/**
 * @param {unknown} value - Candidate physical attempt binding retained by an effect.
 * @param {string} label - Human-readable boundary label.
 * @param {boolean} includeProtocolSequence - Whether the request frame sequence is required.
 * @returns {{attemptId: string, generation: number, coordinatorEpoch: number, fencingToken: string, protocolSequence?: number}} - Strict attempt binding.
 */
function normalizeEffectAttemptBinding(value, label, includeProtocolSequence) {
  const binding = cloneBoundedJsonObject(
    value,
    EXECUTION_LEDGER_MAX_INLINE_PAYLOAD_BYTES,
    label,
  );
  assertExactKeys(
    binding,
    [
      'attemptId',
      'generation',
      'coordinatorEpoch',
      'fencingToken',
      ...(includeProtocolSequence ? ['protocolSequence'] : []),
    ],
    label,
  );
  return {
    attemptId: assertOpaqueId(binding.attemptId, `${label}.attemptId`),
    generation: assertPositiveSafeInteger(
      binding.generation,
      `${label}.generation`,
    ),
    coordinatorEpoch: assertNonnegativeSafeInteger(
      binding.coordinatorEpoch,
      `${label}.coordinatorEpoch`,
    ),
    fencingToken: assertOpaqueId(binding.fencingToken, `${label}.fencingToken`),
    ...(includeProtocolSequence
      ? {
          protocolSequence: assertPositiveSafeInteger(
            binding.protocolSequence,
            `${label}.protocolSequence`,
          ),
        }
      : {}),
  };
}

/**
 * @param {unknown} value - Candidate effect terminal summary.
 * @param {string} label - Human-readable boundary label.
 * @returns {{ok: boolean}} - Strict redacted outcome summary.
 */
function normalizeEffectTerminal(value, label) {
  const terminal = cloneInlinePayload(value, label);
  assertExactKeys(terminal, ['ok'], label);
  if (terminal.ok !== true && terminal.ok !== false) {
    throw new TypeError(`${label}.ok must be a boolean.`);
  }
  return { ok: terminal.ok };
}

/**
 * @param {Record<string, any>} effect - Candidate managed-effect projection.
 * @param {string} runId - Expected run identity.
 * @returns {Record<string, any>} - Strict cloned effect snapshot.
 */
export function normalizeEffectSnapshot(effect, runId) {
  const value = cloneBoundedJsonObject(
    effect,
    EXECUTION_LEDGER_MAX_INLINE_PAYLOAD_BYTES,
    'effect snapshot',
  );
  assertSnapshotKeys(
    value,
    [
      'schemaVersion',
      'runId',
      'invocationId',
      'effectId',
      'appId',
      'revisionId',
      'activityId',
      'destinationEffectId',
      'adapter',
      'destination',
      'verifier',
      'requestRef',
      'requestedReplayProperties',
      'substantiatedReplayProperties',
      'requestedBy',
      'status',
      'version',
      'lastSequence',
      'createdAt',
      'updatedAt',
    ],
    [
      'startedBy',
      'terminal',
      'outcomeRef',
      'cancellation',
      'uncertainty',
      'reconciliation',
    ],
    'effect snapshot',
  );
  if (value.schemaVersion !== EXECUTION_LEDGER_SCHEMA_VERSION) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'unsupported effect schema',
    );
  }
  if (value.runId !== runId) {
    throw new ExecutionLedgerProjectionError(runId, 'effect run identity');
  }
  assertOpaqueId(value.invocationId, 'effect projection invocationId');
  assertOpaqueId(value.effectId, 'effect projection effectId');
  assertLogicalId(value.appId, 'effect projection appId');
  assertApplicationRevisionId(value.revisionId, 'effect projection revisionId');
  assertLogicalId(value.activityId, 'effect projection activityId');
  value.destinationEffectId = assertOpaqueId(
    value.destinationEffectId,
    'effect projection destinationEffectId',
  );
  if (
    value.destinationEffectId !==
    createManagedEffectDestinationId({
      appId: value.appId,
      runId,
      invocationId: value.invocationId,
      effectId: value.effectId,
    })
  ) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'effect destination identity',
    );
  }
  value.adapter = normalizeEffectAdapterDescriptor(
    value.adapter,
    'effect projection adapter',
  );
  value.destination = normalizeEffectDestinationDescriptor(
    value.destination,
    'effect projection destination',
  );
  value.verifier = normalizeEffectVerifierDescriptor(
    value.verifier,
    'effect projection verifier',
  );
  value.requestRef = normalizePayloadReference(
    value.requestRef,
    MANAGED_EFFECT_REQUEST_PAYLOAD_SCHEMA,
    'effect projection requestRef',
  );
  value.requestedReplayProperties = normalizeReplayProperties(
    value.requestedReplayProperties,
    'effect projection requestedReplayProperties',
  );
  value.substantiatedReplayProperties = normalizeReplayProperties(
    value.substantiatedReplayProperties,
    'effect projection substantiatedReplayProperties',
  );
  if (
    !value.requestedReplayProperties.includes('unsafe') &&
    value.requestedReplayProperties.some(
      (/** @type {string} */ property) =>
        !value.substantiatedReplayProperties.includes(property),
    )
  ) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'effect replay properties are not substantiated',
    );
  }
  value.requestedBy = normalizeEffectAttemptBinding(
    value.requestedBy,
    'effect projection requestedBy',
    true,
  );
  if (!Object.values(EffectStatus).includes(value.status)) {
    throw new ExecutionLedgerProjectionError(runId, 'effect projection status');
  }
  assertPositiveSafeInteger(value.version, 'effect projection version');
  assertPositiveSafeInteger(value.lastSequence, 'effect projection sequence');
  normalizeObservedAt(value.createdAt, 'effect projection createdAt');
  normalizeObservedAt(value.updatedAt, 'effect projection updatedAt');
  const hasStartedBy = Object.prototype.hasOwnProperty.call(value, 'startedBy');
  const hasTerminal = Object.prototype.hasOwnProperty.call(value, 'terminal');
  const hasOutcomeRef = Object.prototype.hasOwnProperty.call(
    value,
    'outcomeRef',
  );
  const hasUncertainty = Object.prototype.hasOwnProperty.call(
    value,
    'uncertainty',
  );
  const hasCancellation = Object.prototype.hasOwnProperty.call(
    value,
    'cancellation',
  );
  const hasReconciliation = Object.prototype.hasOwnProperty.call(
    value,
    'reconciliation',
  );
  if (
    (value.status === EffectStatus.PENDING &&
      (hasStartedBy ||
        hasTerminal ||
        hasOutcomeRef ||
        hasCancellation ||
        hasUncertainty ||
        hasReconciliation)) ||
    (value.status === EffectStatus.STARTED &&
      (!hasStartedBy ||
        hasTerminal ||
        hasOutcomeRef ||
        hasCancellation ||
        hasUncertainty ||
        hasReconciliation)) ||
    ([EffectStatus.COMPLETED, EffectStatus.FAILED].includes(value.status) &&
      (!hasStartedBy ||
        !hasTerminal ||
        !hasOutcomeRef ||
        hasCancellation ||
        hasUncertainty)) ||
    (value.status === EffectStatus.CANCELLED &&
      (hasStartedBy ||
        hasTerminal ||
        hasOutcomeRef ||
        !hasCancellation ||
        hasUncertainty ||
        hasReconciliation)) ||
    (value.status === EffectStatus.UNCERTAIN &&
      (!hasStartedBy ||
        hasTerminal ||
        hasOutcomeRef ||
        hasCancellation ||
        !hasUncertainty ||
        hasReconciliation)) ||
    (value.status === EffectStatus.NOT_APPLIED &&
      (!hasStartedBy ||
        hasTerminal ||
        hasOutcomeRef ||
        hasCancellation ||
        hasUncertainty ||
        !hasReconciliation))
  ) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'invalid effect lifecycle fields',
    );
  }
  if (hasStartedBy) {
    value.startedBy = normalizeEffectAttemptBinding(
      value.startedBy,
      'effect projection startedBy',
      false,
    );
  }
  if (hasTerminal) {
    value.terminal = normalizeEffectTerminal(
      value.terminal,
      'effect projection terminal',
    );
    if (
      (value.status === EffectStatus.COMPLETED) !==
      (value.terminal.ok === true)
    ) {
      throw new ExecutionLedgerProjectionError(
        runId,
        'effect terminal does not match status',
      );
    }
  }
  if (hasOutcomeRef) {
    value.outcomeRef = normalizePayloadReference(
      value.outcomeRef,
      MANAGED_EFFECT_OUTCOME_PAYLOAD_SCHEMA,
      'effect projection outcomeRef',
    );
  }
  if (hasCancellation) {
    value.cancellation = cloneInlinePayload(
      value.cancellation,
      'effect projection cancellation',
    );
  }
  if (hasUncertainty) {
    value.uncertainty = cloneInlinePayload(
      value.uncertainty,
      'effect projection uncertainty',
    );
  }
  if (hasReconciliation) {
    value.reconciliation = normalizeUncertainEffectReconciliation(
      value.reconciliation,
      'effect projection reconciliation',
    );
    if (
      value.reconciliation.invocationId !== value.invocationId ||
      value.reconciliation.effectId !== value.effectId ||
      value.reconciliation.attemptId !== value.requestedBy.attemptId ||
      value.reconciliation.resolutionStatus !== value.status ||
      (value.status !== EffectStatus.NOT_APPLIED &&
        !hasSameCanonicalJson(
          value.reconciliation.evidenceRef,
          value.outcomeRef,
        ))
    ) {
      throw new ExecutionLedgerProjectionError(
        runId,
        'effect reconciliation does not match projection',
      );
    }
  }
  return value;
}

/**
 * Reserve enough encoded event space to close every currently unresolved
 * effect in one future stopped-attempt settlement. The synthetic event uses a
 * maximum-sized settlement reason for the aggregate and every effect, making
 * the admission check conservative while the real event remains exactly
 * checked by cloneEventPayload.
 * @param {{run: Record<string, any>, invocation: Record<string, any>, attempt: Record<string, any>, effects: Record<string, any>[], label: string}} input - Prospective live STARTED attempt state.
 * @returns {void}
 */
export function assertStoppedAttemptClosureFits(input) {
  const unresolved = input.effects
    .filter((effect) =>
      [EffectStatus.PENDING, EffectStatus.STARTED].includes(effect.status),
    )
    .sort((left, right) =>
      left.effectId < right.effectId
        ? -1
        : left.effectId > right.effectId
          ? 1
          : 0,
    );
  if (unresolved.length > EXECUTION_LEDGER_MAX_UNRESOLVED_MANAGED_EFFECTS) {
    throw new RangeError(
      `${input.label} exceeds the stopped-attempt managed-effect limit.`,
    );
  }
  // Use maximum-width safe integers so crossing a decimal digit boundary
  // cannot make a later admitted closure larger than this reservation.
  const sequence = Number.MAX_SAFE_INTEGER;
  const observedAt = Number.MAX_SAFE_INTEGER;
  const run = {
    ...cloneJsonObject(input.run, `${input.label} run reserve`),
    status: RunStatus.BLOCKED,
    version: Number.MAX_SAFE_INTEGER,
    lastSequence: sequence,
    updatedAt: observedAt,
  };
  const invocation = {
    ...cloneJsonObject(input.invocation, `${input.label} invocation reserve`),
    status: InvocationStatus.UNCERTAIN,
    uncertainty: STOPPED_ATTEMPT_SETTLEMENT_REASON_RESERVE,
    version: Number.MAX_SAFE_INTEGER,
    lastSequence: sequence,
    updatedAt: observedAt,
  };
  const attempt = {
    ...cloneJsonObject(input.attempt, `${input.label} attempt reserve`),
    status: AttemptStatus.ABANDONED,
    abandonment: STOPPED_ATTEMPT_SETTLEMENT_REASON_RESERVE,
    version: Number.MAX_SAFE_INTEGER,
    lastSequence: sequence,
    updatedAt: observedAt,
  };
  const effects = unresolved.map((effect) => ({
    ...cloneJsonObject(effect, `${input.label} effect reserve`),
    status:
      effect.status === EffectStatus.PENDING
        ? EffectStatus.CANCELLED
        : EffectStatus.UNCERTAIN,
    ...(effect.status === EffectStatus.PENDING
      ? { cancellation: STOPPED_ATTEMPT_SETTLEMENT_REASON_RESERVE }
      : { uncertainty: STOPPED_ATTEMPT_SETTLEMENT_REASON_RESERVE }),
    version: Number.MAX_SAFE_INTEGER,
    lastSequence: sequence,
    updatedAt: observedAt,
  }));
  cloneInlinePayload(run, `${input.label} run closure reserve`);
  cloneInlinePayload(invocation, `${input.label} invocation closure reserve`);
  cloneInlinePayload(attempt, `${input.label} attempt closure reserve`);
  for (const effect of effects) {
    cloneInlinePayload(effect, `${input.label} effect closure reserve`);
  }
  cloneEventPayload(
    { run, invocation, attempt, effects },
    `${input.label} stopped-attempt closure reserve`,
  );
}

/**
 * Keep enough encoded record and event space to turn one STARTED workflow
 * attempt into honest uncertainty after cancellation delivery or owner loss.
 * The uncertainty API is bounded by the same byte ceiling, so accepting a
 * cancellation can never strand the attempt without its mandatory closure.
 * @param {{run: Record<string, any>, invocation: Record<string, any>, workflowCursor: Record<string, any>, attempt: Record<string, any>, label: string}} input - Prospective cancelled-but-still-started workflow state.
 * @returns {void}
 */
export function assertWorkflowStoppedAttemptClosureFits(input) {
  const sequence = Number.MAX_SAFE_INTEGER;
  const observedAt = Number.MAX_SAFE_INTEGER;
  const run = {
    ...cloneJsonObject(input.run, `${input.label} run reserve`),
    status: RunStatus.BLOCKED,
    version: Number.MAX_SAFE_INTEGER,
    lastSequence: sequence,
    updatedAt: observedAt,
  };
  const invocation = {
    ...cloneJsonObject(input.invocation, `${input.label} invocation reserve`),
    status: InvocationStatus.UNCERTAIN,
    uncertainty: WORKFLOW_ATTEMPT_UNCERTAINTY_REASON_RESERVE,
    version: Number.MAX_SAFE_INTEGER,
    lastSequence: sequence,
    updatedAt: observedAt,
  };
  const workflowCursor = {
    ...cloneJsonObject(
      input.workflowCursor,
      `${input.label} workflow cursor reserve`,
    ),
    disposition: WorkflowCursorDisposition.ACTIVITY_UNCERTAIN,
    version: Number.MAX_SAFE_INTEGER,
    lastSequence: sequence,
    updatedAt: observedAt,
  };
  const attempt = {
    ...cloneJsonObject(input.attempt, `${input.label} attempt reserve`),
    status: AttemptStatus.ABANDONED,
    abandonment: WORKFLOW_ATTEMPT_UNCERTAINTY_REASON_RESERVE,
    version: Number.MAX_SAFE_INTEGER,
    lastSequence: sequence,
    updatedAt: observedAt,
  };
  cloneInlinePayload(run, `${input.label} run closure reserve`);
  cloneInlinePayload(invocation, `${input.label} invocation closure reserve`);
  cloneInlinePayload(
    workflowCursor,
    `${input.label} workflow cursor closure reserve`,
  );
  cloneInlinePayload(attempt, `${input.label} attempt closure reserve`);
  cloneEventPayload(
    { run, invocation, workflowCursor, attempt },
    `${input.label} workflow stopped-attempt closure reserve`,
  );
}

/**
 * @param {unknown} value - Candidate workflow uncertainty reason.
 * @param {string} label - Human-readable boundary label.
 * @returns {Record<string, any>} - Strict bounded reason.
 */
export function cloneWorkflowAttemptUncertaintyReason(value, label) {
  return cloneBoundedJsonObject(
    value,
    WORKFLOW_ATTEMPT_UNCERTAINTY_REASON_MAX_BYTES,
    label,
  );
}

/**
 * @param {Record<string, any>} left - First projection snapshot.
 * @param {Record<string, any>} right - Second projection snapshot.
 * @returns {boolean} - Whether snapshots are identical canonical JSON.
 */
export function sameSnapshot(left, right) {
  return hasSameCanonicalJson(left, right);
}

import { createCanonicalJsonSha256Id } from '../../contracts/content-id.js';
import { cloneBoundedJsonObject } from '../../contracts/json-value.js';
import { assertCoordinatorAuthorityToken } from '../coordinator-authority.js';
import {
  AttemptStatus,
  EXECUTION_LEDGER_MAX_EVENT_PAYLOAD_BYTES,
  EXECUTION_LEDGER_MAX_INLINE_PAYLOAD_BYTES,
  EXECUTION_LEDGER_MAX_UNRESOLVED_MANAGED_EFFECTS,
  EXECUTION_LEDGER_SCHEMA_VERSION,
  EffectStatus,
  ExecutionLedgerConflictError,
  ExecutionLedgerProjectionError,
  InvocationStatus,
  RunStatus,
  assertExactKeys,
  assertNonnegativeSafeInteger,
  assertOpaqueId,
  assertPositiveSafeInteger,
  assertSnapshotKeys,
  cloneEventPayload,
  cloneInlinePayload,
  hasSameCanonicalJson,
} from '../records/execution-ledger-contract.js';
import { normalizeManagedEffectSuccessorAuthorization } from '../records/managed-effect-successor-contract.js';
import {
  getEventSortKey,
  getTransitionSortKey,
} from '../records/record-key.js';
import {
  WorkflowCursorDisposition,
  assertWorkflowRunId,
} from '../records/workflow-execution-contract.js';
import {
  KEY_NAME,
  SORT_KEY_NAME,
  SUPPORTED_MANUAL_TERMINAL_TYPES,
  SUPPORTED_WORKFLOW_ACTIVITY_TERMINAL_TYPES,
  WorkflowSignalDeliveryStatus,
  assertSupportedKeys,
  normalizeActor,
  normalizeAttemptSnapshot,
  normalizeEffectSnapshot,
  normalizeInvocationSnapshot,
  normalizeObservedAt,
  normalizeRunSnapshot,
  normalizeUncertainAttemptReconciliation,
  normalizeUncertainEffectReconciliation,
  normalizeWorkflowCursorSnapshot,
  normalizeWorkflowSignalDeliverySnapshot,
  normalizeWorkflowSignalWaitSnapshot,
  normalizeWorkflowTimerSnapshot,
  requireRecord,
  sameSnapshot,
} from './snapshots.js';

const EVENT_TYPES = new Set([
  'manual-run-created',
  'workflow-run-created',
  'workflow-activity-claimed',
  'workflow-activity-started',
  'workflow-activity-succeeded',
  'workflow-activity-failed',
  'workflow-activity-cancelled',
  'workflow-activity-abandoned-before-start',
  'workflow-activity-became-uncertain',
  'workflow-activity-uncertainty-reconciled',
  'workflow-activity-uncertainty-retired',
  'workflow-cancellation-requested',
  'workflow-timer-fired',
  'workflow-signal-accepted',
  'workflow-signal-rejected',
  'effect-successor-authorized',
  'effect-successor-run-created',
  'effect-successor-started',
  'effect-successor-terminal',
  'effect-successor-interrupted',
  'effect-successor-reconciled',
  'manual-cancellation-requested',
  'attempt-claimed',
  'attempt-started',
  'attempt-terminal',
  'attempt-abandoned-before-start',
  'attempt-became-uncertain',
  'uncertain-attempt-reconciled',
  'effect-requested',
  'effect-started',
  'effect-completed',
  'effect-failed',
  'effect-became-uncertain',
  'uncertain-effect-reconciled',
]);

/**
 * @param {{runId: string, sequence: number, transitionId: string, requestDigest: string, type: string, observedAt: number, actor: Record<string, any>, fence: Record<string, any>, payload: Record<string, any>}} value - Immutable event identity inputs.
 * @returns {string} - Content-bound event identity.
 */
function createEventId({
  runId,
  sequence,
  transitionId,
  requestDigest,
  type,
  observedAt,
  actor,
  fence,
  payload,
}) {
  return createCanonicalJsonSha256Id({
    domain: 'wharfie:execution-ledger-event:v10',
    prefix: 'wle',
    value: {
      schemaVersion: EXECUTION_LEDGER_SCHEMA_VERSION,
      runId,
      sequence,
      transitionId,
      requestDigest,
      type,
      observedAt,
      actor,
      fence,
      payload,
    },
    valuePath: 'ledger event identity',
  });
}

/**
 * @param {string} runId - Run identity.
 * @param {number} sequence - Event sequence.
 * @param {string} transitionId - Stable transition identity.
 * @param {string} requestDigest - Canonical semantic request digest.
 * @param {string} type - Event type.
 * @param {number} observedAt - Observed time.
 * @param {{kind: string, id: string}} actor - Event actor.
 * @param {{coordinatorEpoch: number, invocationGeneration: number}} fence - Relevant fence.
 * @param {Record<string, any>} payload - Event payload.
 * @returns {Record<string, any>} - Immutable event record.
 */
export function createEventRecord(
  runId,
  sequence,
  transitionId,
  requestDigest,
  type,
  observedAt,
  actor,
  fence,
  payload,
) {
  const normalizedActor = cloneInlinePayload(actor, 'event actor');
  const normalizedFence = cloneInlinePayload(fence, 'event fence');
  const normalizedPayload = cloneEventPayload(payload, 'event payload');
  const eventId = createEventId({
    runId,
    sequence,
    transitionId,
    requestDigest,
    type,
    observedAt,
    actor: normalizedActor,
    fence: normalizedFence,
    payload: normalizedPayload,
  });
  return {
    [KEY_NAME]: runId,
    [SORT_KEY_NAME]: getEventSortKey(sequence),
    record_type: 'execution_ledger_event',
    schema_version: EXECUTION_LEDGER_SCHEMA_VERSION,
    sequence,
    event_id: eventId,
    transition_id: transitionId,
    request_digest: requestDigest,
    type,
    observed_at: observedAt,
    actor: normalizedActor,
    fence: normalizedFence,
    payload: normalizedPayload,
  };
}

/**
 * @param {string} runId - Run identity.
 * @param {string} transitionId - Stable transition identity.
 * @param {string} requestDigest - Canonical request digest.
 * @param {Record<string, any>} event - Newly accepted event.
 * @returns {Record<string, any>} - Immutable transition receipt.
 */
export function createTransitionRecord(
  runId,
  transitionId,
  requestDigest,
  event,
) {
  const attempt = event.payload?.attempt;
  const effect = event.payload?.effect;
  const reconciliation = event.payload?.reconciliation;
  const target = effect || attempt || reconciliation;
  return {
    [KEY_NAME]: runId,
    [SORT_KEY_NAME]: getTransitionSortKey(transitionId),
    record_type: 'execution_ledger_transition',
    schema_version: EXECUTION_LEDGER_SCHEMA_VERSION,
    transition_id: transitionId,
    request_digest: requestDigest,
    event_id: event.event_id,
    sequence: event.sequence,
    type: event.type,
    ...(target
      ? {
          invocation_id: target.invocationId,
          ...(attempt || reconciliation
            ? { attempt_id: (attempt || reconciliation).attemptId }
            : effect.requestedBy
              ? { attempt_id: effect.requestedBy.attemptId }
              : {}),
          ...(effect ? { effect_id: effect.effectId } : {}),
        }
      : {}),
  };
}

/**
 * @param {Record<string, any>} prior - Previous run snapshot.
 * @param {Record<string, any>} next - Candidate next run snapshot.
 * @param {number} sequence - Event sequence.
 * @param {string} runId - Run identity.
 * @returns {void}
 */
export function assertRunAdvance(prior, next, sequence, runId) {
  if (
    next.runId !== prior.runId ||
    next.appId !== prior.appId ||
    next.revisionId !== prior.revisionId ||
    !hasSameCanonicalJson(next.trigger, prior.trigger) ||
    !hasSameCanonicalJson(next.requestRef, prior.requestRef) ||
    next.createdAt !== prior.createdAt ||
    next.version !== prior.version + 1 ||
    next.lastSequence !== sequence
  ) {
    throw new ExecutionLedgerProjectionError(runId, 'invalid run transition');
  }
}

/**
 * Verify the immutable workflow scope and one-step cursor CAS advance. The
 * event-specific branch separately proves disposition, activation, and output
 * evolution.
 * @param {Record<string, any>} prior - Previous workflow cursor.
 * @param {Record<string, any>} next - Candidate next workflow cursor.
 * @param {Record<string, any>} event - Current event.
 * @param {string} runId - Durable run identity.
 * @returns {void}
 */
export function assertWorkflowCursorAdvance(prior, next, event, runId) {
  if (
    next.schemaVersion !== prior.schemaVersion ||
    next.runId !== prior.runId ||
    next.appId !== prior.appId ||
    next.revisionId !== prior.revisionId ||
    next.workflowId !== prior.workflowId ||
    next.planId !== prior.planId ||
    !hasSameCanonicalJson(next.planRef, prior.planRef) ||
    !hasSameCanonicalJson(next.startRef, prior.startRef) ||
    next.createdAt !== prior.createdAt ||
    next.version !== prior.version + 1 ||
    next.lastSequence !== event.sequence ||
    next.updatedAt !== event.observed_at
  ) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'invalid workflow cursor transition',
    );
  }
}

/**
 * @param {Record<string, any>} prior - Previous invocation snapshot.
 * @param {Record<string, any>} next - Candidate next invocation snapshot.
 * @param {number} sequence - Event sequence.
 * @param {string} runId - Run identity.
 * @returns {void}
 */
export function assertInvocationAdvance(prior, next, sequence, runId) {
  const priorHasWorkflow = Object.prototype.hasOwnProperty.call(
    prior,
    'workflow',
  );
  const nextHasWorkflow = Object.prototype.hasOwnProperty.call(
    next,
    'workflow',
  );
  if (
    next.runId !== prior.runId ||
    next.invocationId !== prior.invocationId ||
    next.appId !== prior.appId ||
    next.revisionId !== prior.revisionId ||
    next.activityId !== prior.activityId ||
    !hasSameCanonicalJson(next.requestRef, prior.requestRef) ||
    priorHasWorkflow !== nextHasWorkflow ||
    (priorHasWorkflow &&
      !hasSameCanonicalJson(next.workflow, prior.workflow)) ||
    next.createdAt !== prior.createdAt ||
    next.version !== prior.version + 1 ||
    next.lastSequence !== sequence
  ) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'invalid invocation transition',
    );
  }
}

/**
 * @param {Record<string, any>} attempt - Attempt snapshot.
 * @param {Record<string, any>} run - Run snapshot.
 * @param {Record<string, any>} invocation - Invocation snapshot.
 * @param {string} runId - Durable run identity.
 * @returns {void}
 */
export function assertAttemptBelongsToInvocation(
  attempt,
  run,
  invocation,
  runId,
) {
  if (
    attempt.runId !== run.runId ||
    attempt.runId !== runId ||
    attempt.invocationId !== invocation.invocationId ||
    attempt.appId !== run.appId ||
    attempt.appId !== invocation.appId ||
    attempt.revisionId !== run.revisionId ||
    attempt.revisionId !== invocation.revisionId ||
    attempt.activityId !== invocation.activityId
  ) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'attempt immutable identity mismatch',
    );
  }
}

/**
 * @param {Record<string, any>} prior - Previous attempt snapshot.
 * @param {Record<string, any>} next - Candidate next attempt snapshot.
 * @param {Record<string, any>} event - Current event record.
 * @param {string} runId - Durable run identity.
 * @returns {void}
 */
export function assertAttemptAdvance(prior, next, event, runId) {
  if (
    next.runId !== prior.runId ||
    next.invocationId !== prior.invocationId ||
    next.attemptId !== prior.attemptId ||
    next.appId !== prior.appId ||
    next.revisionId !== prior.revisionId ||
    next.activityId !== prior.activityId ||
    next.generation !== prior.generation ||
    next.coordinatorEpoch !== prior.coordinatorEpoch ||
    next.fencingToken !== prior.fencingToken ||
    next.claimedAt !== prior.claimedAt ||
    (event.type !== 'workflow-activity-started' &&
      next.deadlineUnixMs !== prior.deadlineUnixMs) ||
    next.version !== prior.version + 1 ||
    next.lastSequence !== event.sequence ||
    next.updatedAt !== event.observed_at
  ) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'invalid attempt transition',
    );
  }
  if (
    event.fence.coordinatorEpoch !== next.coordinatorEpoch ||
    event.fence.invocationGeneration !== next.generation
  ) {
    throw new ExecutionLedgerProjectionError(runId, 'attempt event fence');
  }
}

/**
 * @param {Record<string, any>} effect - Effect snapshot.
 * @param {Record<string, any>} run - Run snapshot.
 * @param {Record<string, any>} invocation - Invocation snapshot.
 * @param {string} runId - Durable run identity.
 * @returns {void}
 */
export function assertEffectBelongsToInvocation(
  effect,
  run,
  invocation,
  runId,
) {
  if (
    effect.runId !== run.runId ||
    effect.runId !== runId ||
    effect.invocationId !== invocation.invocationId ||
    effect.appId !== run.appId ||
    effect.appId !== invocation.appId ||
    effect.revisionId !== run.revisionId ||
    effect.revisionId !== invocation.revisionId ||
    effect.activityId !== invocation.activityId
  ) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'effect immutable identity mismatch',
    );
  }
}

/**
 * @param {Record<string, any>} prior - Previous effect snapshot.
 * @param {Record<string, any>} next - Candidate next effect snapshot.
 * @param {Record<string, any>} event - Current event record.
 * @param {string} runId - Durable run identity.
 * @returns {void}
 */
export function assertEffectAdvance(prior, next, event, runId) {
  if (
    next.runId !== prior.runId ||
    next.invocationId !== prior.invocationId ||
    next.effectId !== prior.effectId ||
    next.appId !== prior.appId ||
    next.revisionId !== prior.revisionId ||
    next.activityId !== prior.activityId ||
    next.destinationEffectId !== prior.destinationEffectId ||
    !hasSameCanonicalJson(next.adapter, prior.adapter) ||
    !hasSameCanonicalJson(next.destination, prior.destination) ||
    !hasSameCanonicalJson(next.verifier, prior.verifier) ||
    !hasSameCanonicalJson(next.requestRef, prior.requestRef) ||
    !hasSameCanonicalJson(
      next.requestedReplayProperties,
      prior.requestedReplayProperties,
    ) ||
    !hasSameCanonicalJson(
      next.substantiatedReplayProperties,
      prior.substantiatedReplayProperties,
    ) ||
    !hasSameCanonicalJson(next.requestedBy, prior.requestedBy) ||
    next.createdAt !== prior.createdAt ||
    next.version !== prior.version + 1 ||
    next.lastSequence !== event.sequence ||
    next.updatedAt !== event.observed_at
  ) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'invalid effect transition',
    );
  }
}

/**
 * @param {Record<string, any>} left - Prior projection snapshot.
 * @param {Record<string, any>} right - Next projection snapshot.
 * @returns {boolean} - Whether both snapshots retain the same cancellation request.
 */
export function hasSameCancellationRequest(left, right) {
  const leftHas = Object.prototype.hasOwnProperty.call(
    left,
    'cancellationRequest',
  );
  const rightHas = Object.prototype.hasOwnProperty.call(
    right,
    'cancellationRequest',
  );
  return (
    leftHas === rightHas &&
    (!leftHas ||
      hasSameCanonicalJson(left.cancellationRequest, right.cancellationRequest))
  );
}

/**
 * Compare selected optional lifecycle fields without treating absence as an
 * alias for an explicit undefined value. Cancellation may add its own request
 * metadata, but it must never manufacture or rewrite physical evidence.
 * @param {Record<string, any>} left - Prior projection snapshot.
 * @param {Record<string, any>} right - Next projection snapshot.
 * @param {string[]} fields - Optional lifecycle fields to preserve exactly.
 * @returns {boolean} - Whether field presence and canonical values match.
 */
export function hasSameOptionalFields(left, right, fields) {
  return fields.every((field) => {
    const leftHas = Object.prototype.hasOwnProperty.call(left, field);
    const rightHas = Object.prototype.hasOwnProperty.call(right, field);
    return (
      leftHas === rightHas &&
      (!leftHas || hasSameCanonicalJson(left[field], right[field]))
    );
  });
}

/**
 * @param {Record<string, any>} value - Candidate event record.
 * @param {string} runId - Expected run identity.
 * @returns {Record<string, any>} - Strict cloned event.
 */
export function normalizeEventRecord(value, runId) {
  const event = requireRecord(
    value,
    runId,
    String(value?.[SORT_KEY_NAME] || ''),
    'execution_ledger_event',
  );
  if (!EVENT_TYPES.has(event.type)) {
    throw new ExecutionLedgerProjectionError(runId, 'unknown event type');
  }
  assertExactKeys(
    event,
    [
      KEY_NAME,
      SORT_KEY_NAME,
      'record_type',
      'schema_version',
      'sequence',
      'event_id',
      'transition_id',
      'request_digest',
      'type',
      'observed_at',
      'actor',
      'fence',
      'payload',
    ],
    'event record',
  );
  assertPositiveSafeInteger(event.sequence, 'event sequence');
  assertOpaqueId(event.transition_id, 'event transition identity');
  assertOpaqueId(event.request_digest, 'event request digest');
  assertOpaqueId(event.event_id, 'event identity');
  normalizeObservedAt(event.observed_at, 'event observedAt');
  const actor = normalizeActor(event.actor);
  const fence = cloneBoundedJsonObject(
    event.fence,
    EXECUTION_LEDGER_MAX_INLINE_PAYLOAD_BYTES,
    'event fence',
  );
  assertExactKeys(
    fence,
    ['coordinatorEpoch', 'invocationGeneration'],
    'event fence',
  );
  const normalizedFence = {
    coordinatorEpoch: assertNonnegativeSafeInteger(
      fence.coordinatorEpoch,
      'event fence coordinatorEpoch',
    ),
    invocationGeneration: assertNonnegativeSafeInteger(
      fence.invocationGeneration,
      'event fence invocationGeneration',
    ),
  };
  const payload = cloneEventPayload(event.payload, 'event payload');
  const normalized = /** @type {Record<string, any>} */ ({
    ...event,
    actor,
    fence: normalizedFence,
    payload,
  });
  if (
    normalized.event_id !==
    createEventId({
      runId,
      sequence: normalized.sequence,
      transitionId: normalized.transition_id,
      requestDigest: normalized.request_digest,
      type: normalized.type,
      observedAt: normalized.observed_at,
      actor: normalized.actor,
      fence: normalized.fence,
      payload: normalized.payload,
    })
  ) {
    throw new ExecutionLedgerProjectionError(runId, 'event identity mismatch');
  }
  return normalized;
}

/**
 * @param {Record<string, any>} value - Candidate transition receipt.
 * @param {string} runId - Expected run identity.
 * @returns {Record<string, any>} - Strict cloned receipt.
 */
export function normalizeTransitionReceipt(value, runId) {
  const receipt = requireRecord(
    value,
    runId,
    String(value?.[SORT_KEY_NAME] || ''),
    'execution_ledger_transition',
  );
  assertSupportedKeys(
    receipt,
    [
      KEY_NAME,
      SORT_KEY_NAME,
      'record_type',
      'schema_version',
      'transition_id',
      'request_digest',
      'event_id',
      'sequence',
      'type',
      'invocation_id',
      'attempt_id',
      'effect_id',
    ],
    'transition receipt',
  );
  assertOpaqueId(receipt.transition_id, 'transition receipt identity');
  if (receipt[SORT_KEY_NAME] !== getTransitionSortKey(receipt.transition_id)) {
    throw new ExecutionLedgerProjectionError(runId, 'transition receipt key');
  }
  assertOpaqueId(receipt.request_digest, 'transition receipt request digest');
  assertOpaqueId(receipt.event_id, 'transition receipt event identity');
  assertPositiveSafeInteger(receipt.sequence, 'transition receipt sequence');
  if (!EVENT_TYPES.has(receipt.type)) {
    throw new ExecutionLedgerProjectionError(runId, 'transition receipt type');
  }
  const hasInvocation = Object.prototype.hasOwnProperty.call(
    receipt,
    'invocation_id',
  );
  const hasAttempt = Object.prototype.hasOwnProperty.call(
    receipt,
    'attempt_id',
  );
  if (hasInvocation !== hasAttempt) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'transition receipt attempt identity',
    );
  }
  if (hasInvocation) {
    assertOpaqueId(receipt.invocation_id, 'transition receipt invocation');
    assertOpaqueId(receipt.attempt_id, 'transition receipt attempt');
  }
  if (Object.prototype.hasOwnProperty.call(receipt, 'effect_id')) {
    if (!hasInvocation) {
      throw new ExecutionLedgerProjectionError(
        runId,
        'effect receipt lacks attempt identity',
      );
    }
    assertOpaqueId(receipt.effect_id, 'transition receipt effect');
  }
  return cloneBoundedJsonObject(
    receipt,
    EXECUTION_LEDGER_MAX_INLINE_PAYLOAD_BYTES,
    'transition receipt',
  );
}

/**
 * @param {Record<string, any>} event - Event being folded.
 * @param {string} runId - Expected run identity.
 * @returns {{run: Record<string, any>, invocation: Record<string, any>, coordinatorAuthority?: import('../coordinator-authority.js').CoordinatorAuthorityToken, workflowCursor?: Record<string, any>, nextInvocation?: Record<string, any>, timer?: Record<string, any>, nextTimer?: Record<string, any>, signalWait?: Record<string, any>, nextSignalWait?: Record<string, any>, signalDelivery?: Record<string, any>, attempt?: Record<string, any>, effect?: Record<string, any>, effects?: Record<string, any>[], reconciliation?: Record<string, any>, authorization?: Record<string, any>}} - Event projection snapshots. Wait-only events omit invocation at runtime and are handled before invocation-dependent folds.
 */
export function eventSnapshots(event, runId) {
  const payload = cloneBoundedJsonObject(
    event.payload,
    EXECUTION_LEDGER_MAX_EVENT_PAYLOAD_BYTES,
    'event payload',
  );
  if (event.type === 'workflow-run-created') {
    assertSnapshotKeys(
      payload,
      ['run', 'workflowCursor'],
      ['invocation', 'timer', 'signalWait', 'coordinatorAuthority'],
      'event payload',
    );
  } else if (
    event.type === 'workflow-activity-claimed' ||
    event.type === 'workflow-activity-started' ||
    event.type === 'workflow-activity-abandoned-before-start' ||
    event.type === 'workflow-activity-became-uncertain'
  ) {
    assertExactKeys(
      payload,
      ['run', 'invocation', 'workflowCursor', 'attempt'],
      'event payload',
    );
  } else if (event.type === 'workflow-cancellation-requested') {
    assertSnapshotKeys(
      payload,
      ['run', 'workflowCursor'],
      ['invocation', 'timer', 'signalWait', 'attempt'],
      'event payload',
    );
  } else if (event.type === 'workflow-activity-succeeded') {
    assertSnapshotKeys(
      payload,
      ['run', 'invocation', 'workflowCursor', 'attempt'],
      ['nextInvocation', 'nextTimer', 'nextSignalWait'],
      'event payload',
    );
  } else if (
    event.type === 'workflow-activity-failed' ||
    event.type === 'workflow-activity-cancelled'
  ) {
    assertExactKeys(
      payload,
      ['run', 'invocation', 'workflowCursor', 'attempt'],
      'event payload',
    );
  } else if (event.type === 'workflow-activity-uncertainty-retired') {
    assertExactKeys(
      payload,
      [
        'run',
        'invocation',
        'workflowCursor',
        'attempt',
        'retirement',
        'coordinatorAuthority',
      ],
      'event payload',
    );
  } else if (event.type === 'workflow-activity-uncertainty-reconciled') {
    assertSnapshotKeys(
      payload,
      ['run', 'invocation', 'workflowCursor', 'reconciliation'],
      ['nextInvocation', 'nextTimer', 'nextSignalWait'],
      'event payload',
    );
  } else if (event.type === 'workflow-timer-fired') {
    assertSnapshotKeys(
      payload,
      ['run', 'workflowCursor', 'timer'],
      ['nextInvocation', 'nextTimer', 'nextSignalWait'],
      'event payload',
    );
  } else if (event.type === 'workflow-signal-accepted') {
    assertSnapshotKeys(
      payload,
      ['run', 'workflowCursor', 'signalWait', 'signalDelivery'],
      ['nextInvocation', 'nextTimer', 'nextSignalWait'],
      'event payload',
    );
  } else if (event.type === 'workflow-signal-rejected') {
    assertExactKeys(payload, ['run', 'signalDelivery'], 'event payload');
  } else if (
    event.type === 'effect-successor-authorized' ||
    event.type === 'effect-successor-run-created'
  ) {
    assertSnapshotKeys(
      payload,
      ['run', 'invocation', 'authorization'],
      ['coordinatorAuthority'],
      'event payload',
    );
  } else if (event.type === 'manual-run-created') {
    assertSnapshotKeys(
      payload,
      ['run', 'invocation'],
      ['coordinatorAuthority'],
      'event payload',
    );
  } else if (event.type === 'manual-cancellation-requested') {
    assertSnapshotKeys(
      payload,
      ['run', 'invocation'],
      ['attempt'],
      'event payload',
    );
  } else if (event.type === 'uncertain-attempt-reconciled') {
    assertExactKeys(
      payload,
      ['run', 'invocation', 'reconciliation'],
      'event payload',
    );
  } else if (event.type === 'uncertain-effect-reconciled') {
    assertExactKeys(
      payload,
      ['run', 'invocation', 'effect', 'reconciliation'],
      'event payload',
    );
  } else if (event.type === 'effect-successor-reconciled') {
    assertExactKeys(
      payload,
      ['run', 'invocation', 'effect', 'reconciliation'],
      'event payload',
    );
  } else if (event.type === 'attempt-became-uncertain') {
    assertExactKeys(
      payload,
      ['run', 'invocation', 'attempt', 'effects'],
      'event payload',
    );
  } else if (event.type.startsWith('effect-')) {
    assertExactKeys(
      payload,
      ['run', 'invocation', 'attempt', 'effect'],
      'event payload',
    );
  } else {
    assertExactKeys(payload, ['run', 'invocation', 'attempt'], 'event payload');
  }
  const run = normalizeRunSnapshot(payload.run, runId);
  /** @type {{run: Record<string, any>, invocation: Record<string, any>, coordinatorAuthority?: import('../coordinator-authority.js').CoordinatorAuthorityToken, workflowCursor?: Record<string, any>, nextInvocation?: Record<string, any>, timer?: Record<string, any>, nextTimer?: Record<string, any>, signalWait?: Record<string, any>, nextSignalWait?: Record<string, any>, signalDelivery?: Record<string, any>, attempt?: Record<string, any>, effect?: Record<string, any>, effects?: Record<string, any>[], reconciliation?: Record<string, any>, authorization?: Record<string, any>}} */
  const result = /** @type {any} */ ({ run });
  if (Object.prototype.hasOwnProperty.call(payload, 'coordinatorAuthority')) {
    let authority;
    try {
      authority = assertCoordinatorAuthorityToken(
        payload.coordinatorAuthority,
        'event payload coordinatorAuthority',
      );
    } catch {
      throw new ExecutionLedgerProjectionError(
        runId,
        'invalid admission coordinator authority',
      );
    }
    if (authority.appId !== run.appId) {
      throw new ExecutionLedgerProjectionError(
        runId,
        'admission coordinator authority application mismatch',
      );
    }
    result.coordinatorAuthority = authority;
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'invocation')) {
    result.invocation = normalizeInvocationSnapshot(payload.invocation, runId);
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'workflowCursor')) {
    result.workflowCursor = normalizeWorkflowCursorSnapshot(
      payload.workflowCursor,
      runId,
    );
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'nextInvocation')) {
    result.nextInvocation = normalizeInvocationSnapshot(
      payload.nextInvocation,
      runId,
    );
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'timer')) {
    result.timer = normalizeWorkflowTimerSnapshot(payload.timer, runId);
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'nextTimer')) {
    result.nextTimer = normalizeWorkflowTimerSnapshot(payload.nextTimer, runId);
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'signalWait')) {
    result.signalWait = normalizeWorkflowSignalWaitSnapshot(
      payload.signalWait,
      runId,
    );
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'nextSignalWait')) {
    result.nextSignalWait = normalizeWorkflowSignalWaitSnapshot(
      payload.nextSignalWait,
      runId,
    );
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'signalDelivery')) {
    result.signalDelivery = normalizeWorkflowSignalDeliverySnapshot(
      payload.signalDelivery,
      runId,
    );
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'attempt')) {
    result.attempt = normalizeAttemptSnapshot(payload.attempt, runId);
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'effect')) {
    result.effect = normalizeEffectSnapshot(payload.effect, runId);
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'effects')) {
    if (!Array.isArray(payload.effects)) {
      throw new ExecutionLedgerProjectionError(
        runId,
        'attempt uncertainty effects are not an array',
      );
    }
    if (
      payload.effects.length > EXECUTION_LEDGER_MAX_UNRESOLVED_MANAGED_EFFECTS
    ) {
      throw new ExecutionLedgerProjectionError(
        runId,
        'attempt uncertainty effect count exceeds limit',
      );
    }
    result.effects = payload.effects.map((item) =>
      normalizeEffectSnapshot(item, runId),
    );
    const effectIds = result.effects.map((item) => item.effectId);
    const sortedEffectIds = [...effectIds].sort();
    if (
      new Set(effectIds).size !== effectIds.length ||
      !hasSameCanonicalJson(effectIds, sortedEffectIds)
    ) {
      throw new ExecutionLedgerProjectionError(
        runId,
        'attempt uncertainty effects are not canonical',
      );
    }
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'reconciliation')) {
    result.reconciliation =
      event.type === 'uncertain-effect-reconciled' ||
      event.type === 'effect-successor-reconciled'
        ? normalizeUncertainEffectReconciliation(
            payload.reconciliation,
            'event payload reconciliation',
          )
        : normalizeUncertainAttemptReconciliation(
            payload.reconciliation,
            'event payload reconciliation',
            event.type === 'workflow-activity-uncertainty-reconciled'
              ? SUPPORTED_WORKFLOW_ACTIVITY_TERMINAL_TYPES
              : SUPPORTED_MANUAL_TERMINAL_TYPES,
          );
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'authorization')) {
    result.authorization = normalizeManagedEffectSuccessorAuthorization(
      payload.authorization,
    );
  }
  if (
    event.type === 'workflow-run-created' &&
    [result.invocation, result.timer, result.signalWait].filter(Boolean)
      .length !== 1
  ) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'workflow creation activation count',
    );
  }
  return result;
}

/**
 * Prove that a reconciliation addresses the retained uncertainty boundary for
 * this exact attempt. A later terminal may only resolve the current blocked
 * state; it cannot cite an arbitrary historical abandonment or relabel a
 * different physical attempt.
 * @param {{run: Record<string, any>, invocation: Record<string, any>, attempt: Record<string, any>, reconciliation: Record<string, any>, uncertaintyEvent?: Record<string, any>, runId: string}} input - Current state and claimed uncertainty evidence.
 * @returns {boolean} - Whether the retained uncertainty event is exact.
 */
export function hasExactUncertaintyEventLink(input) {
  const { run, invocation, attempt, reconciliation, uncertaintyEvent, runId } =
    input;
  if (
    !uncertaintyEvent ||
    uncertaintyEvent.type !== 'attempt-became-uncertain' ||
    uncertaintyEvent.sequence !== reconciliation.uncertaintySequence ||
    uncertaintyEvent.event_id !== reconciliation.uncertaintyEventId ||
    uncertaintyEvent.fence.coordinatorEpoch !==
      reconciliation.coordinatorEpoch ||
    uncertaintyEvent.fence.invocationGeneration !== reconciliation.generation
  ) {
    return false;
  }
  const snapshots = eventSnapshots(uncertaintyEvent, runId);
  const uncertaintyAttempt = snapshots.attempt;
  if (!uncertaintyAttempt) return false;
  const runAdvance = run.lastSequence - reconciliation.uncertaintySequence;
  const invocationAdvance =
    invocation.lastSequence - reconciliation.uncertaintySequence;
  return (
    run.status === RunStatus.BLOCKED &&
    invocation.status === InvocationStatus.UNCERTAIN &&
    invocation.generation === reconciliation.generation &&
    attempt.status === AttemptStatus.ABANDONED &&
    snapshots.run.status === RunStatus.BLOCKED &&
    snapshots.invocation.status === InvocationStatus.UNCERTAIN &&
    uncertaintyAttempt.status === AttemptStatus.ABANDONED &&
    snapshots.invocation.invocationId === reconciliation.invocationId &&
    uncertaintyAttempt.invocationId === reconciliation.invocationId &&
    uncertaintyAttempt.attemptId === reconciliation.attemptId &&
    uncertaintyAttempt.generation === reconciliation.generation &&
    uncertaintyAttempt.coordinatorEpoch === reconciliation.coordinatorEpoch &&
    uncertaintyAttempt.fencingToken === reconciliation.fencingToken &&
    hasSameCanonicalJson(
      snapshots.invocation.uncertainty,
      uncertaintyAttempt.abandonment,
    ) &&
    hasSameCanonicalJson(
      snapshots.invocation.uncertainty,
      invocation.uncertainty,
    ) &&
    hasSameCanonicalJson(invocation.uncertainty, attempt.abandonment) &&
    hasSameCancellationRequest(snapshots.run, run) &&
    hasSameCancellationRequest(snapshots.invocation, invocation) &&
    runAdvance >= 0 &&
    invocationAdvance === runAdvance &&
    run.version - snapshots.run.version === runAdvance &&
    invocation.version - snapshots.invocation.version === runAdvance &&
    sameSnapshot(uncertaintyAttempt, attempt)
  );
}

/**
 * Reconstruct the blocked projections through the head immediately before
 * reconciliation. Only consume history already verified by applyEvent (including
 * delivery decisions, cancellation authority, fences and request digests).
 * Rejections advance only the run; one intent may also advance the invocation
 * and cursor. Neither can change the physical attempt.
 * @param {ReturnType<typeof eventSnapshots>} snapshots - Exact uncertainty snapshots.
 * @param {Record<string, any>[] | Map<number, Record<string, any>>} events - Verified history or fold prefix.
 * @param {number} throughSequence - Inclusive pre-reconciliation head.
 * @returns {{run: Record<string, any>, invocation: Record<string, any>, cursor: Record<string, any>} | undefined} - Exact blocked projections, or no valid link.
 */
export function projectWorkflowActivityUncertainty(
  snapshots,
  events,
  throughSequence,
) {
  const { attempt } = snapshots;
  let { run, invocation, workflowCursor: cursor } = snapshots;
  if (
    !attempt ||
    !cursor ||
    !Number.isSafeInteger(throughSequence) ||
    throughSequence < run.lastSequence
  ) {
    return undefined;
  }
  while (run.lastSequence < throughSequence) {
    const sequence = run.lastSequence + 1;
    const event = Array.isArray(events)
      ? events[sequence - 1]
      : events.get(sequence);
    if (
      !event ||
      event.sequence !== sequence ||
      event.observed_at < run.updatedAt
    ) {
      return undefined;
    }
    const { payload } = event;
    const advance = { lastSequence: sequence, updatedAt: event.observed_at };
    run = { ...run, version: run.version + 1, ...advance };
    if (event.type === 'workflow-signal-rejected') {
      const { signalDelivery } = payload;
      if (
        signalDelivery?.status !== WorkflowSignalDeliveryStatus.REJECTED ||
        !sameSnapshot(payload, { run, signalDelivery })
      ) {
        return undefined;
      }
      continue;
    }
    if (event.type !== 'workflow-cancellation-requested') return undefined;
    const { cancellationRequest } = payload.run;
    if (
      !cancellationRequest ||
      Object.hasOwn(run, 'cancellationRequest') ||
      Object.hasOwn(invocation, 'cancellationRequest') ||
      Object.hasOwn(attempt, 'cancellationRequest')
    ) {
      return undefined;
    }
    run.cancellationRequest = cancellationRequest;
    invocation = {
      ...invocation,
      version: invocation.version + 1,
      ...advance,
      cancellationRequest,
    };
    cursor = { ...cursor, version: cursor.version + 1, ...advance };
    if (!sameSnapshot(payload, { run, invocation, workflowCursor: cursor })) {
      return undefined;
    }
  }
  return { run, invocation, cursor };
}

/**
 * Prove that a workflow reconciliation addresses the exact cursor-bound
 * uncertainty boundary which retained its stopped physical attempt.
 * @param {{run: Record<string, any>, invocation: Record<string, any>, workflowCursor: Record<string, any>, attempt: Record<string, any>, reconciliation: Record<string, any>, uncertaintyEvent?: Record<string, any>, events: Record<string, any>[] | Map<number, Record<string, any>>, runId: string}} input - Current workflow state and claimed uncertainty evidence.
 * @returns {boolean} - Whether the retained workflow uncertainty event is exact.
 */
export function hasExactWorkflowActivityUncertaintyEventLink(input) {
  const {
    run,
    invocation,
    workflowCursor,
    attempt,
    reconciliation,
    uncertaintyEvent,
    runId,
  } = input;
  if (
    !uncertaintyEvent ||
    uncertaintyEvent.type !== 'workflow-activity-became-uncertain' ||
    uncertaintyEvent.sequence !== reconciliation.uncertaintySequence ||
    uncertaintyEvent.event_id !== reconciliation.uncertaintyEventId ||
    uncertaintyEvent.fence.coordinatorEpoch !==
      reconciliation.coordinatorEpoch ||
    uncertaintyEvent.fence.invocationGeneration !== reconciliation.generation
  ) {
    return false;
  }
  const snapshots = eventSnapshots(uncertaintyEvent, runId);
  const uncertaintyCursor = snapshots.workflowCursor;
  const uncertaintyAttempt = snapshots.attempt;
  const expected = projectWorkflowActivityUncertainty(
    snapshots,
    input.events,
    run.lastSequence,
  );
  return Boolean(
    uncertaintyCursor &&
    uncertaintyAttempt &&
    run.status === RunStatus.BLOCKED &&
    invocation.status === InvocationStatus.UNCERTAIN &&
    workflowCursor.disposition ===
      WorkflowCursorDisposition.ACTIVITY_UNCERTAIN &&
    attempt.status === AttemptStatus.ABANDONED &&
    snapshots.run.status === RunStatus.BLOCKED &&
    snapshots.invocation.status === InvocationStatus.UNCERTAIN &&
    uncertaintyCursor.disposition ===
      WorkflowCursorDisposition.ACTIVITY_UNCERTAIN &&
    uncertaintyAttempt.status === AttemptStatus.ABANDONED &&
    snapshots.invocation.invocationId === reconciliation.invocationId &&
    uncertaintyCursor.invocationId === reconciliation.invocationId &&
    uncertaintyAttempt.invocationId === reconciliation.invocationId &&
    uncertaintyAttempt.attemptId === reconciliation.attemptId &&
    uncertaintyAttempt.generation === reconciliation.generation &&
    uncertaintyAttempt.coordinatorEpoch === reconciliation.coordinatorEpoch &&
    uncertaintyAttempt.fencingToken === reconciliation.fencingToken &&
    hasSameCanonicalJson(
      snapshots.invocation.uncertainty,
      uncertaintyAttempt.abandonment,
    ) &&
    hasSameCanonicalJson(invocation.uncertainty, attempt.abandonment) &&
    expected &&
    sameSnapshot(expected.run, run) &&
    sameSnapshot(expected.invocation, invocation) &&
    sameSnapshot(expected.cursor, workflowCursor) &&
    sameSnapshot(uncertaintyAttempt, attempt),
  );
}

/**
 * Validate the entire operator decision, including attestations, before
 * checking receipts. Never infer a handoff from an error or elapsed time.
 * @param {unknown} raw - Private operator record.
 * @returns {Record<string, any>} - Exact bounded decision.
 */
export function normalizeWorkflowRetirement(raw) {
  const value = cloneBoundedJsonObject(raw, 4096, 'workflow retirement');
  assertExactKeys(
    value,
    [
      'runId',
      'requestId',
      'expectedVersion',
      'attemptId',
      'uncertaintyEventId',
      'effectCheckRef',
      'reason',
      'runnerStopped',
      'helpersStopped',
      'noTranscript',
    ],
    'workflow retirement',
  );
  assertWorkflowRunId(value.runId, 'retirement runId');
  assertPositiveSafeInteger(value.expectedVersion, 'retirement version');
  for (const key of ['attemptId', 'uncertaintyEventId', 'requestId']) {
    assertOpaqueId(value[key], `retirement ${key}`);
  }
  assertOpaqueId(`retire:${value.requestId}`, 'retirement transition');
  if (
    value.runnerStopped !== true ||
    value.helpersStopped !== true ||
    value.noTranscript !== true ||
    typeof value.reason !== 'string' ||
    !value.reason.trim() ||
    typeof value.effectCheckRef !== 'string' ||
    !value.effectCheckRef.trim()
  ) {
    throw new TypeError(
      'Retirement requires stopped runners and helpers, no transcript, an effect check and a reason.',
    );
  }
  return value;
}

/**
 * Both append and replay derive the one allowed change from the prior fold.
 * Cancellation or rejected signals can advance the head after uncertainty;
 * the physical attempt still pins its original event and generation.
 * @param {Record<string, any>} state - Prior verified fold.
 * @param {Record<string, any>} retirement - Normalized handoff.
 * @param {number} sequence - Next event sequence.
 * @param {number} observedAt - Observation of the operator decision.
 * @returns {{run: Record<string, any>, invocation: Record<string, any>, workflowCursor: Record<string, any>, attempt: Record<string, any>}} - Exact snapshots.
 */
export function deriveWorkflowRetirement(
  state,
  retirement,
  sequence,
  observedAt,
) {
  const { run, workflowCursor } = state;
  const invocation = state.invocations.get(workflowCursor?.invocationId);
  const attempt =
    invocation &&
    getCurrentGenerationAttempt(state, invocation, retirement.runId);
  const uncertainty = state.eventsBySequence
    ? state.eventsBySequence.get(attempt?.lastSequence)
    : state.events[attempt?.lastSequence - 1];
  if (
    !run ||
    run.runId !== retirement.runId ||
    run.trigger.kind !== 'workflow' ||
    run.status !== RunStatus.BLOCKED ||
    run.version !== retirement.expectedVersion ||
    run.lastSequence + 1 !== sequence ||
    observedAt < run.updatedAt ||
    workflowCursor?.disposition !==
      WorkflowCursorDisposition.ACTIVITY_UNCERTAIN ||
    invocation?.status !== InvocationStatus.UNCERTAIN ||
    attempt?.status !== AttemptStatus.ABANDONED ||
    attempt.attemptId !== retirement.attemptId ||
    uncertainty?.type !== 'workflow-activity-became-uncertain' ||
    uncertainty.event_id !== retirement.uncertaintyEventId ||
    !sameSnapshot(uncertainty.payload.attempt, attempt) ||
    state.effects.size !== 0
  ) {
    throw new ExecutionLedgerConflictError(
      retirement.runId,
      'retirement requires the exact blocked workflow attempt, event and run version',
    );
  }
  return {
    run: {
      ...run,
      version: run.version + 1,
      lastSequence: sequence,
      updatedAt: observedAt,
      status: RunStatus.RETIRED_UNKNOWN,
    },
    invocation,
    workflowCursor,
    attempt,
  };
}

/**
 * Prove that one effect reconciliation cites the exact event which first made
 * that effect uncertain. Other uncertain siblings may already have acquired
 * their own dispositions, so the aggregate head is allowed to have advanced;
 * the target effect and stopped physical attempt must still match the cited
 * event byte-for-byte.
 * @param {{run: Record<string, any>, invocation: Record<string, any>, attempt: Record<string, any>, effect: Record<string, any>, reconciliation: Record<string, any>, uncertaintyEvent?: Record<string, any>, runId: string}} input - Current state and claimed effect uncertainty evidence.
 * @returns {boolean} - Whether the retained effect uncertainty link is exact.
 */
export function hasExactEffectUncertaintyEventLink(input) {
  const {
    run,
    invocation,
    attempt,
    effect,
    reconciliation,
    uncertaintyEvent,
    runId,
  } = input;
  if (
    !uncertaintyEvent ||
    ![
      'effect-became-uncertain',
      'effect-successor-interrupted',
      'attempt-became-uncertain',
    ].includes(uncertaintyEvent.type) ||
    uncertaintyEvent.sequence !== reconciliation.uncertaintySequence ||
    uncertaintyEvent.event_id !== reconciliation.uncertaintyEventId ||
    uncertaintyEvent.fence.coordinatorEpoch !==
      reconciliation.coordinatorEpoch ||
    uncertaintyEvent.fence.invocationGeneration !== reconciliation.generation
  ) {
    return false;
  }
  const snapshots = eventSnapshots(uncertaintyEvent, runId);
  const uncertaintyAttempt = snapshots.attempt;
  const uncertaintyEffect =
    snapshots.effect ||
    snapshots.effects?.find(
      (candidate) => candidate.effectId === reconciliation.effectId,
    );
  if (!uncertaintyAttempt || !uncertaintyEffect) return false;
  return (
    run.status === RunStatus.BLOCKED &&
    invocation.status === InvocationStatus.UNCERTAIN &&
    attempt.status === AttemptStatus.ABANDONED &&
    effect.status === EffectStatus.UNCERTAIN &&
    snapshots.run.status === RunStatus.BLOCKED &&
    snapshots.invocation.status === InvocationStatus.UNCERTAIN &&
    uncertaintyAttempt.status === AttemptStatus.ABANDONED &&
    uncertaintyEffect.status === EffectStatus.UNCERTAIN &&
    snapshots.invocation.invocationId === reconciliation.invocationId &&
    uncertaintyAttempt.invocationId === reconciliation.invocationId &&
    uncertaintyAttempt.attemptId === reconciliation.attemptId &&
    uncertaintyAttempt.generation === reconciliation.generation &&
    uncertaintyAttempt.coordinatorEpoch === reconciliation.coordinatorEpoch &&
    uncertaintyAttempt.fencingToken === reconciliation.fencingToken &&
    uncertaintyEffect.invocationId === reconciliation.invocationId &&
    uncertaintyEffect.effectId === reconciliation.effectId &&
    uncertaintyEffect.requestedBy.attemptId === reconciliation.attemptId &&
    uncertaintyEffect.startedBy?.attemptId === reconciliation.attemptId &&
    hasSameCanonicalJson(
      snapshots.invocation.uncertainty,
      uncertaintyAttempt.abandonment,
    ) &&
    hasSameCanonicalJson(invocation.uncertainty, attempt.abandonment) &&
    sameSnapshot(uncertaintyAttempt, attempt) &&
    sameSnapshot(uncertaintyEffect, effect)
  );
}

/**
 * Classify one already-folded NOT_APPLIED effect as a legal immediate source
 * for the finite successor policy.  The two cases are deliberately
 * discriminated rather than accepting broad terminal/status combinations:
 * ordinary work remains BLOCKED/UNCERTAIN after its effect reconciliation,
 * while a framework successor terminalizes FAILED/FAILED when its sole
 * effect is permanently proven NOT_APPLIED.  Both retain the exact abandoned
 * physical attempt and immutable reconciliation evidence.
 * @param {{run: Record<string, any>, invocation: Record<string, any> | undefined, attempt: Record<string, any> | undefined, effect: Record<string, any> | undefined, uncertaintyEvent: Record<string, any> | undefined, reconciliationEvent: Record<string, any> | undefined, runId: string}} input - Candidate retained retry source.
 * @returns {'manual'|'effect-successor'|undefined} - Exact allowed source family.
 */
export function classifyNotAppliedManagedEffectSuccessorSource(input) {
  const {
    run,
    invocation,
    attempt,
    effect,
    uncertaintyEvent,
    reconciliationEvent,
    runId,
  } = input;
  const reconciliation = effect?.reconciliation;
  if (
    !invocation ||
    !attempt ||
    !effect ||
    !reconciliation ||
    effect.status !== EffectStatus.NOT_APPLIED ||
    reconciliation.resolutionStatus !== EffectStatus.NOT_APPLIED ||
    attempt.status !== AttemptStatus.ABANDONED ||
    effect.requestedBy?.attemptId !== attempt.attemptId ||
    !uncertaintyEvent ||
    !reconciliationEvent ||
    reconciliationEvent.event_id === uncertaintyEvent.event_id ||
    reconciliationEvent.sequence <= uncertaintyEvent.sequence ||
    reconciliation.uncertaintyEventId !== uncertaintyEvent.event_id ||
    reconciliation.uncertaintySequence !== uncertaintyEvent.sequence
  ) {
    return undefined;
  }
  let uncertaintySnapshots;
  let reconciliationSnapshots;
  try {
    uncertaintySnapshots = eventSnapshots(uncertaintyEvent, runId);
    reconciliationSnapshots = eventSnapshots(reconciliationEvent, runId);
  } catch {
    return undefined;
  }
  const uncertaintyEffects = [
    ...(uncertaintySnapshots.effect ? [uncertaintySnapshots.effect] : []),
    ...(uncertaintySnapshots.effects || []),
  ].filter((candidate) => candidate.effectId === effect.effectId);
  const uncertaintyEffect =
    uncertaintyEffects.length === 1 ? uncertaintyEffects[0] : undefined;
  const reconciledEffect = reconciliationSnapshots.effect;
  const invalidSnapshots =
    uncertaintySnapshots.attempt?.attemptId !== attempt.attemptId ||
    uncertaintySnapshots.attempt?.status !== AttemptStatus.ABANDONED ||
    !uncertaintyEffect ||
    uncertaintyEffect.invocationId !== invocation.invocationId ||
    uncertaintyEffect.status !== EffectStatus.UNCERTAIN ||
    uncertaintyEffect.requestedBy?.attemptId !== attempt.attemptId ||
    uncertaintyEffect.startedBy?.attemptId !== attempt.attemptId ||
    reconciledEffect?.effectId !== effect.effectId ||
    !reconciledEffect ||
    !sameSnapshot(reconciledEffect, effect) ||
    !hasSameCanonicalJson(
      reconciliationSnapshots.reconciliation,
      reconciliation,
    );
  if (invalidSnapshots) {
    return undefined;
  }
  if (
    run.trigger?.kind === 'manual' &&
    run.status === RunStatus.BLOCKED &&
    invocation.status === InvocationStatus.UNCERTAIN &&
    reconciliationEvent.type === 'uncertain-effect-reconciled'
  ) {
    return 'manual';
  }
  if (
    run.trigger?.kind !== 'effect-successor' ||
    run.status !== RunStatus.FAILED ||
    invocation.status !== InvocationStatus.FAILED ||
    invocation.terminal?.type !== 'failed' ||
    invocation.terminal?.attemptId !== attempt.attemptId ||
    reconciliationEvent.type !== 'effect-successor-reconciled'
  ) {
    return undefined;
  }
  try {
    const authorization = normalizeManagedEffectSuccessorAuthorization(
      run.trigger,
    );
    if (
      authorization.target.runId !== run.runId ||
      authorization.target.invocationId !== invocation.invocationId ||
      authorization.target.effectId !== effect.effectId ||
      authorization.target.destinationEffectId !== effect.destinationEffectId
    ) {
      return undefined;
    }
  } catch {
    return undefined;
  }
  return 'effect-successor';
}

/** @typedef {{run?: Record<string, any>, workflowCursor?: Record<string, any>, invocations: Map<string, Record<string, any>>, timers: Map<string, Record<string, any>>, signalWaits: Map<string, Record<string, any>>, signalDeliveries: Map<string, Record<string, any>>, attempts: Map<string, Record<string, any>>, effects: Map<string, Record<string, any>>, eventsBySequence: Map<number, Record<string, any>>, eventsById: Map<string, Record<string, any>>}} FoldState */

/**
 * Return the retained physical attempt for an invocation's current generation.
 * Generation zero is the only state with no attempt. Any other missing or
 * duplicate generation is corrupt history rather than a cancellable gap.
 * @param {Record<string, any>} state - Verified folded ledger state.
 * @param {Record<string, any>} invocation - Current invocation projection.
 * @param {string} runId - Durable run identity.
 * @returns {Record<string, any> | undefined} - Current generation attempt.
 */
export function getCurrentGenerationAttempt(state, invocation, runId) {
  if (invocation.generation === 0) return undefined;
  const attempts = [...state.attempts.values()].filter(
    (attempt) =>
      attempt.invocationId === invocation.invocationId &&
      attempt.generation === invocation.generation,
  );
  if (attempts.length !== 1) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'current invocation generation attempt count',
    );
  }
  return attempts[0];
}

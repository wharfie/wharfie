import { Command } from 'commander';
import { open } from 'node:fs/promises';
import { TextDecoder } from 'node:util';

import { assertApplicationRevisionId } from '../contracts/application-revision.js';
import { readOperatorJsonObjectFile } from '../host/json/json-document-file.js';
import {
  ACTIVITY_PROTOCOL_NAME,
  ACTIVITY_PROTOCOL_VERSION,
  validateActivityProtocolComponentFrame,
} from '../contracts/activity-protocol.js';
import {
  AttemptStatus,
  EXECUTION_LEDGER_MAX_REFERENCED_PAYLOAD_BYTES,
  EXECUTION_LEDGER_MAX_UNRESOLVED_MANAGED_EFFECTS,
  EffectStatus,
  InvocationStatus,
  RunStatus,
  WorkflowSignalWaitStatus,
  WorkflowTimerStatus,
  normalizeWorkflowRetirement,
  projectWorkflowActivityUncertainty,
} from '../ledger/execution-ledger.js';
import {
  LedgerServiceOwnerKind,
  createLedgerServiceId,
  createLedgerServiceOwnership,
  createLedgerServiceSessionId,
} from '../ledger/ledger-service-lifecycle.js';
import {
  MAX_EXECUTION_LEDGER_OPAQUE_ID_BYTES,
  assertLedgerOpaqueId,
} from '../ledger/records/record-key.js';
import { hasSameCanonicalJson } from '../ledger/records/execution-ledger-contract.js';
import { WorkflowCursorDisposition } from '../ledger/records/workflow-execution-contract.js';
import {
  assertInitialManagedEffectSuccessorRetryEligible,
  normalizeManagedEffectSuccessorAuthorization,
} from '../ledger/records/managed-effect-successor-contract.js';
import { assertLogicalId } from '../contracts/logical-id.js';
import {
  ManualLedgerRecoveryAction,
  reconcileManualLedgerActivity,
  recoverManualLedgerActivity,
} from '../execution/manual-ledger-run.js';
import {
  WorkflowLedgerRecoveryAction,
  recoverWorkflowLedgerActivity,
  requestWorkflowLedgerRunCancellation,
} from '../execution/workflow-ledger-run.js';
import {
  assertApplicationStateStoreIsolation,
  openApplicationStateDB,
  resolveApplicationStateStoreConfiguration,
  withApplicationStateDB,
} from '../application-state/application-state-store.js';
import { resolveApplicationStateCoordinatorAuthority } from '../application-state/application-state-authority.js';
import {
  preflightApplicationStateStoreIdentity,
  resolveApplicationStateWriteBinding,
} from '../application-state/application-state-readiness.js';
import { createCanonicalJsonSha256Id } from '../contracts/content-id.js';
import { cloneBoundedJsonObject } from '../contracts/json-value.js';
import {
  APPLICATION_STATE_ADAPTER_DESCRIPTOR,
  APPLICATION_STATE_RECONCILIATION_VERIFIER_DESCRIPTOR,
  APPLICATION_STATE_SUBSTANTIATED_REPLAY_PROPERTIES,
  APPLICATION_STATE_VERIFIER_DESCRIPTOR,
  normalizeApplicationStateDestination,
} from '../ledger/destinations/application-state-effect.js';
import {
  createBuiltinManagedEffectCatalog,
  createBuiltinManagedEffectReconciliationCatalog,
  createBuiltinManagedEffectRecoveryCatalog,
} from '../execution/builtin-catalog.js';
import { recoverStoppedManagedEffects } from '../execution/managed-effect.js';
import {
  executeManagedEffectSuccessorRun,
  recoverManagedEffectSuccessorRun,
} from '../execution/managed-effect-successor.js';
import {
  getLocalServiceSessionPrincipalId,
  getLocalServiceSessionScopeId,
} from '../storage/local-service-session.js';
import {
  isMissingReadOnlyStore,
  resolveExecutionLedgerStoreConfiguration,
  withExecutionLedger,
  withExecutionLedgerCoordinatorAuthority,
  withLocalLedgerServiceMutationOwnership,
} from '../service/execution-ledger-store.js';
import {
  LocalOwnerCommandError,
  sendLocalOwnerCommand,
} from '../service/local-owner-command.js';
import {
  createExecutionLedgerEffectReconciliationOperatorView,
  createExecutionLedgerEffectSuccessorOperatorView,
  createExecutionLedgerOperatorView,
  createExecutionLedgerReconciliationOperatorView,
  createExecutionLedgerRecoveryOperatorView,
  formatExecutionLedgerOperatorRows,
} from './execution-ledger-view.js';
import { describeRunTiming, formatRunTimingRows } from './execution-timing.js';

/**
 * The evidence is published into the ledger's immutable referenced-payload
 * store, so use that exact ceiling before parsing a host-provided file.
 */
export const EXECUTION_LEDGER_RECONCILIATION_EVIDENCE_FILE_MAX_BYTES =
  EXECUTION_LEDGER_MAX_REFERENCED_PAYLOAD_BYTES;

/** Keep optional operator prose comfortably inside the inline event cap. */
export const EXECUTION_LEDGER_RECONCILIATION_REASON_MAX_BYTES = 4096;

const RECONCILIATION_TRANSITION_PREFIX = 'reconcile:';
const EFFECT_RECONCILIATION_TRANSITION_PREFIX = 'reconcile-effect:';
const MANAGED_EFFECT_SUCCESSOR_REASON_KIND =
  'operator-managed-effect-successor-retry';
const DEFAULT_RECOVERY_OPERATOR_ACTOR = Object.freeze({
  kind: 'local',
  id: 'cli',
});
const MANAGED_EFFECT_SUCCESSOR_RECOVERY_ACTION = 'marked-successor-uncertain';

/**
 * Snapshot one exact recovery authority before any asynchronous read. The
 * same immutable actor must identify both destination-receipt recovery and
 * the following stopped-attempt transition.
 * @param {unknown} value - Optional recovery actor.
 * @returns {Readonly<{kind: string, id: string}>} - Exact immutable actor.
 */
function resolveRecoveryOperatorActor(value) {
  const candidate =
    value === undefined ? DEFAULT_RECOVERY_OPERATOR_ACTOR : value;
  if (
    !candidate ||
    typeof candidate !== 'object' ||
    Array.isArray(candidate) ||
    Object.keys(candidate).length !== 2 ||
    !Object.prototype.hasOwnProperty.call(candidate, 'kind') ||
    !Object.prototype.hasOwnProperty.call(candidate, 'id')
  ) {
    throw new TypeError(
      'Recovery operator actor requires exactly kind and id.',
    );
  }
  const actor = /** @type {{kind: unknown, id: unknown}} */ (candidate);
  return Object.freeze({
    kind: assertLedgerOpaqueId(
      actor.kind,
      'recoverExecutionLedgerRun.actor.kind',
    ),
    id: assertLedgerOpaqueId(actor.id, 'recoverExecutionLedgerRun.actor.id'),
  });
}

/** A packaged artifact was asked to operate outside its embedded app scope. */
export class ExecutionLedgerOperatorScopeError extends Error {
  /**
   * @param {string} runId - Requested exact run.
   * @param {string} expectedAppId - Embedded application authority.
   */
  constructor(runId, expectedAppId) {
    super(
      `Durable run ${runId} does not belong to packaged application '${expectedAppId}'.`,
    );
    this.name = 'ExecutionLedgerOperatorScopeError';
    this.runId = runId;
    this.expectedAppId = expectedAppId;
  }
}

/**
 * @param {unknown} value - Candidate durable run ID.
 * @param {'inspect'|'recover'|'retire-unknown'|'reconcile'|'reconcile-effect'|'retry-effect'|'cancel'} command - Operator command.
 * @returns {string} - Exact requested run ID.
 */
function requireRunId(value, command) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${command} requires --run-id <runId>.`);
  }
  return value;
}

/**
 * @param {unknown} value - Candidate exact managed-effect identity.
 * @returns {string} - Validated effect identity.
 */
function requireEffectId(value) {
  if (value === undefined) {
    throw new Error('reconcile-effect requires --effect-id <effectId>.');
  }
  return assertLedgerOpaqueId(value, 'reconcile-effect effectId');
}

/**
 * @param {unknown} value - Candidate source managed-effect identity.
 * @returns {string} - Validated source effect identity.
 */
function requireSuccessorEffectId(value) {
  if (value === undefined) {
    throw new Error('retry-effect requires --effect-id <effectId>.');
  }
  return assertLedgerOpaqueId(value, 'retry-effect effectId');
}

/**
 * @param {unknown} value - Candidate public idempotency identity.
 * @returns {string} - Validated stable successor identity.
 */
function requireSuccessorId(value) {
  if (value === undefined) {
    throw new Error(
      'retry-effect requires --successor-id <successorId>; reuse the same value after a lost response.',
    );
  }
  return assertLedgerOpaqueId(value, 'retry-effect successorId');
}

/**
 * @param {unknown} value - Candidate stable operator reconciliation identity.
 * @returns {string} - Validated stable caller identity.
 */
function resolveReconciliationId(value) {
  if (value === undefined) {
    throw new Error(
      'reconcile requires --reconciliation-id <reconciliationId>; reuse the same value after a lost response.',
    );
  }
  const reconciliationId = assertLedgerOpaqueId(
    value,
    'reconcile reconciliationId',
  );
  if (
    Buffer.byteLength(
      `${RECONCILIATION_TRANSITION_PREFIX}${reconciliationId}`,
      'utf8',
    ) > MAX_EXECUTION_LEDGER_OPAQUE_ID_BYTES
  ) {
    throw new RangeError(
      `reconcile --reconciliation-id must leave room for the ${RECONCILIATION_TRANSITION_PREFIX} transition namespace.`,
    );
  }
  return reconciliationId;
}

/**
 * Validate a stable identity in the distinct managed-effect transition
 * namespace. Keeping the namespace separate prevents a caller from making an
 * attempt transcript reconciliation alias an effect reconciliation receipt.
 * @param {unknown} value - Candidate stable operator reconciliation identity.
 * @returns {string} - Validated stable caller identity.
 */
function resolveEffectReconciliationId(value) {
  if (value === undefined) {
    throw new Error(
      'reconcile-effect requires --reconciliation-id <reconciliationId>; reuse the same value after a lost response.',
    );
  }
  const reconciliationId = assertLedgerOpaqueId(
    value,
    'reconcile-effect reconciliationId',
  );
  if (
    Buffer.byteLength(
      `${EFFECT_RECONCILIATION_TRANSITION_PREFIX}${reconciliationId}`,
      'utf8',
    ) > MAX_EXECUTION_LEDGER_OPAQUE_ID_BYTES
  ) {
    throw new RangeError(
      `reconcile-effect --reconciliation-id must leave room for the ${EFFECT_RECONCILIATION_TRANSITION_PREFIX} transition namespace.`,
    );
  }
  return reconciliationId;
}

/**
 * @param {unknown} value - Candidate optional operator explanation.
 * @param {'reconcile'|'reconcile-effect'|'retry-effect'} [command] - Operator command label.
 * @returns {string | undefined} - Bounded well-formed explanation.
 */
function resolveReconciliationReasonText(value, command = 'reconcile') {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`${command} --reason must be a nonempty string.`);
  }
  const isWellFormed = /** @type {any} */ (String.prototype).isWellFormed;
  if (typeof isWellFormed === 'function' && !isWellFormed.call(value)) {
    throw new TypeError(`${command} --reason must be well-formed Unicode.`);
  }
  if (
    Buffer.byteLength(value, 'utf8') >
    EXECUTION_LEDGER_RECONCILIATION_REASON_MAX_BYTES
  ) {
    throw new RangeError(
      `${command} --reason must not exceed ${EXECUTION_LEDGER_RECONCILIATION_REASON_MAX_BYTES} UTF-8 bytes.`,
    );
  }
  return value;
}

/**
 * Create deterministic, structured durable reason metadata without exposing
 * the optional prose in any operator response.
 * @param {string} reconciliationId - Stable caller reconciliation identity.
 * @param {unknown} reasonText - Optional operator explanation.
 * @param {'operator-evidence-reconciliation'|'operator-managed-effect-reconciliation'} [kind] - Durable reason kind.
 * @param {'reconcile'|'reconcile-effect'} [command] - Operator command label.
 * @returns {Record<string, any>} - Bounded durable reason.
 */
function createReconciliationReason(
  reconciliationId,
  reasonText,
  kind = 'operator-evidence-reconciliation',
  command = 'reconcile',
) {
  const message = resolveReconciliationReasonText(reasonText, command);
  return {
    kind,
    reconciliationId,
    ...(message === undefined ? {} : { message }),
  };
}

/**
 * Build the exact private reason persisted with a fresh-identity retry. The
 * stable successor ID is included so a replay cannot silently change prose
 * while claiming the same operator request.
 * @param {string} successorId - Stable public successor identity.
 * @param {unknown} reasonText - Optional private explanation.
 * @returns {Record<string, any>} - Bounded structured durable reason.
 */
function createManagedEffectSuccessorReason(successorId, reasonText) {
  const message = resolveReconciliationReasonText(reasonText, 'retry-effect');
  return {
    kind: MANAGED_EFFECT_SUCCESSOR_REASON_KIND,
    successorId,
    ...(message === undefined ? {} : { message }),
  };
}

/**
 * @param {unknown} value - Candidate evidence file path.
 * @returns {string} - Nonempty evidence file path.
 */
function requireEvidenceFile(value) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error('reconcile requires --evidence-file <path>.');
  }
  if (value.includes('\0')) {
    throw new TypeError('reconcile --evidence-file must not contain NUL.');
  }
  return value;
}

/**
 * Read a complete regular evidence file through one file descriptor. The
 * allocation occurs only after a byte-size preflight, and a final byte/read
 * size check rejects a file that grew or changed while it was read. The
 * parsed transcript is intentionally returned only to the durable validator;
 * callers must never echo it in command output.
 * @param {string} evidenceFile - Host path to a JSON transcript.
 * @returns {Promise<Record<string, any>>} - Raw bounded JSON evidence.
 */
export async function readExecutionLedgerReconciliationEvidenceFile(
  evidenceFile,
) {
  const filePath = requireEvidenceFile(evidenceFile);
  const handle = await open(filePath, 'r');
  try {
    const before = await handle.stat();
    if (!before.isFile()) {
      throw new Error('reconcile --evidence-file must name a regular file.');
    }
    if (
      !Number.isSafeInteger(before.size) ||
      before.size < 0 ||
      before.size > EXECUTION_LEDGER_RECONCILIATION_EVIDENCE_FILE_MAX_BYTES
    ) {
      throw new RangeError(
        `reconcile evidence file must not exceed ${EXECUTION_LEDGER_RECONCILIATION_EVIDENCE_FILE_MAX_BYTES} bytes.`,
      );
    }
    const bytes = Buffer.alloc(before.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(
        bytes,
        offset,
        bytes.length - offset,
        offset,
      );
      if (bytesRead === 0) {
        throw new Error('reconcile evidence file changed while it was read.');
      }
      offset += bytesRead;
    }
    const extra = Buffer.alloc(1);
    const { bytesRead: extraBytes } = await handle.read(
      extra,
      0,
      extra.length,
      bytes.length,
    );
    const after = await handle.stat();
    if (extraBytes !== 0 || after.size !== before.size) {
      throw new Error('reconcile evidence file changed while it was read.');
    }
    let parsed;
    try {
      parsed = JSON.parse(
        new TextDecoder('utf-8', { fatal: true }).decode(bytes),
      );
    } catch {
      throw new Error(
        'reconcile --evidence-file must contain valid UTF-8 JSON evidence.',
      );
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new TypeError(
        'reconcile --evidence-file must contain a JSON object evidence record.',
      );
    }
    return /** @type {Record<string, any>} */ (parsed);
  } finally {
    await handle.close();
  }
}

/**
 * @param {Record<string, any>} view - Verified run view.
 * @param {string | undefined} expectedAppId - Optional packaged app scope.
 * @returns {void}
 */
function assertExpectedApp(view, expectedAppId) {
  if (expectedAppId !== undefined && view.run.appId !== expectedAppId) {
    throw new ExecutionLedgerOperatorScopeError(view.run.runId, expectedAppId);
  }
}

/**
 * @param {unknown} value - Resolver output.
 * @returns {{appId: string, revisionId?: string} | undefined} - Validated immutable packaged identity.
 */
function normalizeExpectedIdentity(value) {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('Packaged operator identity must be an object.');
  }
  const candidate = /** @type {Record<string, unknown>} */ (value);
  assertLogicalId(candidate.appId, 'packaged operator appId');
  const appId = /** @type {string} */ (candidate.appId);
  if (candidate.revisionId !== undefined) {
    assertApplicationRevisionId(
      candidate.revisionId,
      'packaged operator revisionId',
    );
  }
  const revisionId = /** @type {string | undefined} */ (candidate.revisionId);
  return Object.freeze({
    appId,
    ...(revisionId === undefined ? {} : { revisionId }),
  });
}

/**
 * Read and verify one exact run without loading application source.
 * @param {{runId: string, expectedAppId?: string, configuration?: ReturnType<typeof resolveExecutionLedgerStoreConfiguration>}} options - Exact inspection request.
 * @returns {Promise<Record<string, any> | null>} - Verified run or null.
 */
export async function inspectExecutionLedgerRun(options) {
  try {
    const view = await withExecutionLedger(
      async (ledger) => await ledger.rebuildRun(options.runId),
      { readOnly: true, configuration: options.configuration },
    );
    if (view) assertExpectedApp(view, options.expectedAppId);
    return view;
  } catch (error) {
    if (isMissingReadOnlyStore(error)) return null;
    throw error;
  }
}

/**
 * Bind one direct operator mutation to a fresh coordinator authority after
 * acquiring local ownership when the adapter supports it. Owner-routed
 * commands never enter this scope: their active owner already holds authority.
 * The authority is released before local ownership and the control DB close.
 * @template T
 * @param {{appId: string, ledger: import('../ledger/execution-ledger.js').ExecutionLedgerStore, context: {db: import('../storage/base.js').DBClient, adapterName: import('../storage/db.js').DBAdapterName, controlPath: string, tableName: string, sessionPath: string, readOnly: boolean}, handler: (ledger: import('../ledger/execution-ledger.js').ExecutionLedgerStore, localOwner?: Record<string, any>) => Promise<T>}} options - Direct mutation scope.
 * @returns {Promise<T>} - Handler result after authority and local-owner cleanup.
 */
async function withDirectOperatorMutationAuthority(options) {
  return await withLocalLedgerServiceMutationOwnership({
    appId: options.appId,
    context: options.context,
    handler: async (localOwner) =>
      await withExecutionLedgerCoordinatorAuthority({
        appId: options.appId,
        coordinatorId: localOwner?.sessionId || createLedgerServiceSessionId(),
        ledger: options.ledger,
        context: options.context,
        handler: async (ledger) => await options.handler(ledger, localOwner),
      }),
  });
}

/** Exact authenticated local-owner command accepted by a manual ledger runner. */
export const EXECUTION_LEDGER_CANCEL_OWNER_COMMAND = 'execution-ledger-cancel';

const OwnerCancellationOutcome = Object.freeze({
  CANCELLATION_REQUESTED: 'cancellation-requested',
  TERMINAL_AUTHORITATIVE: 'terminal-authoritative',
  OUTCOME_UNCERTAIN: 'outcome-uncertain',
  OWNER_NOT_READY: 'owner-not-ready',
  OWNER_MOVED: 'owner-moved',
  OWNER_UNREACHABLE: 'owner-unreachable',
  AUTH_FAILED: 'auth-failed',
  REQUEST_UNAVAILABLE: 'request-unavailable',
});

/** @typedef {'cancellation-requested'|'terminal-authoritative'|'outcome-uncertain'|'owner-not-ready'|'owner-moved'|'owner-unreachable'|'auth-failed'|'request-unavailable'} OwnerCancellationOutcomeValue */
/** @typedef {'started'|'not-delivered'|'not-required'} OwnerCancellationDelivery */
/** @typedef {OwnerCancellationDelivery|'unconfirmed'} OperatorCancellationDelivery */

const OWNER_CANCELLATION_OUTCOMES = new Set(
  Object.values(OwnerCancellationOutcome),
);

const OWNER_CANCELLATION_DELIVERIES = new Set([
  'started',
  'not-delivered',
  'not-required',
]);
/** @type {Set<string>} */
const OWNER_CANCELLATION_RUN_STATUSES = new Set(Object.values(RunStatus));
/** @type {Set<string>} */
const OWNER_CANCELLATION_INVOCATION_STATUSES = new Set(
  Object.values(InvocationStatus),
);
/** @type {Set<string>} */
const OWNER_CANCELLATION_TIMER_STATUSES = new Set(
  Object.values(WorkflowTimerStatus),
);
/** @type {Set<string>} */
const OWNER_CANCELLATION_SIGNAL_STATUSES = new Set(
  Object.values(WorkflowSignalWaitStatus),
);

/**
 * @param {unknown} kind - Candidate activation class.
 * @param {unknown} status - Candidate status scoped by activation class.
 * @returns {boolean} - Whether the pair belongs to one exact lifecycle enum.
 */
function isSupportedOwnerCancellationActivationStatus(kind, status) {
  if (typeof status !== 'string') return false;
  if (kind === 'activity') {
    return OWNER_CANCELLATION_INVOCATION_STATUSES.has(status);
  }
  if (kind === 'timer') {
    return OWNER_CANCELLATION_TIMER_STATUSES.has(status);
  }
  if (kind === 'signal') {
    return OWNER_CANCELLATION_SIGNAL_STATUSES.has(status);
  }
  return false;
}

/**
 * @param {unknown} value - Optional user-supplied retry identity.
 * @returns {string} - Stable caller-supplied cancellation request ID.
 */
function resolveCancellationRequestId(value) {
  if (value === undefined) {
    throw new Error(
      'cancel requires --request-id <requestId>; reuse the same value after a lost response.',
    );
  }
  return assertLedgerOpaqueId(value, 'cancel requestId');
}

/**
 * @param {Record<string, any>} view - Verified exact ledger run.
 * @returns {Record<string, any> | undefined} - The manual invocation when present.
 */
function getManualInvocation(view) {
  return view.invocations.find(
    (/** @type {Record<string, any>} */ invocation) =>
      invocation.invocationId === 'manual',
  );
}

/**
 * Resolve the invocation whose state belongs in a cancellation response.
 * Workflow invocation IDs are cursor identities rather than the historical
 * `manual` constant, so cancellation must never report an unrelated or empty
 * status for a valid workflow target.
 * @param {Record<string, any>} view - Verified exact ledger run.
 * @returns {Record<string, any> | undefined} - Current cancellable invocation.
 */
function getCancellationInvocation(view) {
  if (view.run.trigger?.kind !== 'workflow') return getManualInvocation(view);
  const invocationId = view.workflowCursor?.invocationId;
  return typeof invocationId === 'string'
    ? view.invocations.find(
        (/** @type {Record<string, any>} */ invocation) =>
          invocation.invocationId === invocationId,
      )
    : undefined;
}

/**
 * Resolve a compact current activation classification for cancellation output.
 * Payload references, timer deadlines, and signal payload state remain private.
 * @param {Record<string, any>} view - Verified exact ledger run.
 * @returns {{kind: 'activity'|'timer'|'signal', status: string} | undefined} - Current activation summary.
 */
function getCancellationActivation(view) {
  const invocation = getCancellationInvocation(view);
  if (invocation) return undefined;
  const cursor = view.workflowCursor;
  if (typeof cursor?.timerId === 'string') {
    const timer = (view.timers || []).find(
      (/** @type {Record<string, any>} */ candidate) =>
        candidate.timerId === cursor.timerId,
    );
    return timer ? { kind: 'timer', status: timer.status } : undefined;
  }
  if (typeof cursor?.signalWaitId === 'string') {
    const wait = (view.signalWaits || []).find(
      (/** @type {Record<string, any>} */ candidate) =>
        candidate.signalWaitId === cursor.signalWaitId,
    );
    return wait ? { kind: 'signal', status: wait.status } : undefined;
  }
  return undefined;
}

/**
 * @param {Record<string, any>} view - Verified exact ledger run.
 * @returns {{activationKind?: string, activationStatus?: string}} - Safe optional fields.
 */
function cancellationActivationResponseFields(view) {
  const activation = getCancellationActivation(view);
  return activation
    ? {
        activationKind: activation.kind,
        activationStatus: activation.status,
      }
    : {};
}

/**
 * Resolve the one framework-owned invocation that the source-free recovery
 * command may inspect. Manual runs retain the historical `manual` identity;
 * successor runs carry a fresh invocation ID in their verified trigger.
 * @param {Record<string, any>} view - Verified exact ledger run.
 * @returns {Record<string, any> | undefined} - Exact recoverable invocation.
 */
function getRecoverableInvocation(view) {
  if (view.run.trigger?.kind !== 'effect-successor') {
    return getManualInvocation(view);
  }
  const authorization = normalizeManagedEffectSuccessorAuthorization(
    view.run.trigger,
  );
  return view.invocations.find(
    (/** @type {Record<string, any>} */ invocation) =>
      invocation.invocationId === authorization.target.invocationId,
  );
}

/**
 * Reduce a verified workflow cursor to the exact optimistic mutation guard
 * accepted by the ledger. Payload references and the output prefix remain
 * separately protected by the verified event snapshots.
 * @param {Record<string, any>} cursor - Verified workflow cursor.
 * @returns {{version: number, continuationId: string, stepId: string, stepIndex: number}} - Exact cursor guard.
 */
function workflowCursorGuard(cursor) {
  return {
    version: cursor.version,
    continuationId: cursor.continuationId,
    stepId: cursor.stepId,
    stepIndex: cursor.stepIndex,
  };
}

/**
 * Keep the uncertainty event and physical fence fixed, but reconstruct the
 * run and cursor guards at the original reconciliation boundary on replay.
 * @param {Record<string, any>} view - Verified complete run history.
 * @param {Record<string, any>} event - Candidate uncertainty event.
 * @param {number} throughSequence - Last event before the reconciliation.
 * @param {string} label - Diagnostic boundary.
 * @returns {{run: Record<string, any>, cursor: Record<string, any>, invocation: Record<string, any>, attempt: Record<string, any>, uncertaintyEvent: Record<string, any>} | undefined} - Exact authority if the workflow remained blocked.
 */
function getWorkflowUncertaintyAuthorityFromEvent(
  view,
  event,
  throughSequence,
  label,
) {
  const run = event?.payload?.run;
  const cursor = event?.payload?.workflowCursor;
  const invocation = event?.payload?.invocation;
  const attempt = event?.payload?.attempt;
  if (
    event?.type !== 'workflow-activity-became-uncertain' ||
    !run ||
    !cursor ||
    !invocation ||
    !attempt ||
    run.runId !== view.run.runId ||
    run.trigger?.kind !== 'workflow' ||
    run.status !== RunStatus.BLOCKED ||
    run.lastSequence !== event.sequence ||
    cursor.runId !== run.runId ||
    cursor.appId !== run.appId ||
    cursor.revisionId !== run.revisionId ||
    cursor.workflowId !== run.trigger.workflowId ||
    cursor.planId !== run.trigger.planId ||
    !hasSameCanonicalJson(cursor.planRef, run.trigger.planRef) ||
    !hasSameCanonicalJson(cursor.startRef, run.requestRef) ||
    cursor.disposition !== WorkflowCursorDisposition.ACTIVITY_UNCERTAIN ||
    cursor.lastSequence !== event.sequence ||
    invocation.runId !== run.runId ||
    invocation.appId !== run.appId ||
    invocation.revisionId !== run.revisionId ||
    invocation.invocationId !== cursor.invocationId ||
    invocation.status !== InvocationStatus.UNCERTAIN ||
    invocation.lastSequence !== event.sequence ||
    invocation.workflow?.workflowId !== cursor.workflowId ||
    invocation.workflow?.planId !== cursor.planId ||
    invocation.workflow?.continuationId !== cursor.continuationId ||
    invocation.workflow?.stepId !== cursor.stepId ||
    invocation.workflow?.stepIndex !== cursor.stepIndex ||
    attempt.runId !== run.runId ||
    attempt.appId !== run.appId ||
    attempt.revisionId !== run.revisionId ||
    attempt.invocationId !== invocation.invocationId ||
    attempt.activityId !== invocation.activityId ||
    attempt.generation !== invocation.generation ||
    attempt.status !== AttemptStatus.ABANDONED ||
    attempt.lastSequence !== event.sequence ||
    event.fence?.coordinatorEpoch !== attempt.coordinatorEpoch ||
    event.fence?.invocationGeneration !== attempt.generation
  ) {
    throw new Error(
      `${label} has inconsistent workflow uncertainty authority.`,
    );
  }
  const projected = projectWorkflowActivityUncertainty(
    event.payload,
    view.events,
    throughSequence,
  );
  return projected && { ...projected, attempt, uncertaintyEvent: event };
}

/**
 * Select a fresh uncertain workflow target or reconstruct the original target
 * of an already-committed same-ID reconciliation. The latter must follow the
 * immutable reconciliation link back to its uncertainty event: the current
 * cursor may already name a successor or terminal workflow.
 * @param {Record<string, any>} view - Verified complete workflow view.
 * @param {string} reconciliationId - Stable public retry identity.
 * @returns {{run: Record<string, any>, cursor: Record<string, any>, invocation: Record<string, any>, attempt: Record<string, any>, uncertaintyEvent: Record<string, any>, expectedVersion: number, transitionId: string}} - Exact original mutation authority.
 */
function getWorkflowReconciliationAuthority(view, reconciliationId) {
  if (view.run.trigger?.kind !== 'workflow') {
    throw new Error('The requested run is not a workflow run.');
  }
  const transitionId = `${RECONCILIATION_TRANSITION_PREFIX}${reconciliationId}`;
  const retained = view.events.filter(
    (/** @type {Record<string, any>} */ event) =>
      event.transition_id === transitionId,
  );
  if (retained.length > 1) {
    throw new Error(
      'The workflow reconciliation identity has multiple durable events.',
    );
  }
  const reconciliationEvent = retained[0];
  if (reconciliationEvent) {
    const reconciliation = reconciliationEvent.payload?.reconciliation;
    const reconciliationRun = reconciliationEvent.payload?.run;
    const uncertaintySequence = reconciliation?.uncertaintySequence;
    const uncertaintyEvent = Number.isSafeInteger(uncertaintySequence)
      ? view.events[uncertaintySequence - 1]
      : undefined;
    if (
      reconciliationEvent.type !== 'workflow-activity-uncertainty-reconciled' ||
      !reconciliation ||
      reconciliation.reconciliationId !== reconciliationId ||
      reconciliationEvent.payload?.invocation?.invocationId !==
        reconciliation.invocationId ||
      !reconciliationRun ||
      reconciliationRun.runId !== view.run.runId ||
      reconciliationRun.lastSequence !== reconciliationEvent.sequence ||
      !Number.isSafeInteger(reconciliationRun.version) ||
      reconciliationRun.version < 2 ||
      !uncertaintyEvent ||
      uncertaintyEvent.event_id !== reconciliation.uncertaintyEventId ||
      uncertaintyEvent.sequence !== reconciliation.uncertaintySequence
    ) {
      throw new Error(
        'The retained workflow reconciliation has inconsistent event authority.',
      );
    }
    const authority = getWorkflowUncertaintyAuthorityFromEvent(
      view,
      uncertaintyEvent,
      reconciliationEvent.sequence - 1,
      'Retained workflow reconciliation',
    );
    if (
      !authority ||
      reconciliation.invocationId !== authority.invocation.invocationId ||
      reconciliation.attemptId !== authority.attempt.attemptId ||
      reconciliation.generation !== authority.attempt.generation ||
      reconciliation.coordinatorEpoch !== authority.attempt.coordinatorEpoch ||
      reconciliation.fencingToken !== authority.attempt.fencingToken ||
      reconciliationEvent.fence?.coordinatorEpoch !==
        authority.attempt.coordinatorEpoch ||
      reconciliationEvent.fence?.invocationGeneration !==
        authority.attempt.generation ||
      reconciliationRun.version - 1 !== authority.run.version
    ) {
      throw new Error(
        'The retained workflow reconciliation does not match its original uncertainty.',
      );
    }
    return {
      ...authority,
      expectedVersion: reconciliationRun.version - 1,
      transitionId,
    };
  }

  const cursor = view.workflowCursor;
  const invocation = cursor
    ? view.invocations.find(
        (/** @type {Record<string, any>} */ candidate) =>
          candidate.invocationId === cursor.invocationId,
      )
    : undefined;
  const attempt = invocation
    ? view.attempts.find(
        (/** @type {Record<string, any>} */ candidate) =>
          candidate.invocationId === invocation.invocationId &&
          candidate.generation === invocation.generation,
      )
    : undefined;
  const uncertaintyEvent = attempt
    ? view.events[attempt.lastSequence - 1]
    : undefined;
  if (!cursor || !invocation || !attempt || !uncertaintyEvent) {
    throw new Error(
      'The workflow run has no retained uncertain activity to reconcile.',
    );
  }
  const authority = getWorkflowUncertaintyAuthorityFromEvent(
    view,
    uncertaintyEvent,
    view.run.lastSequence,
    'Current workflow',
  );
  if (
    !authority ||
    !hasSameCanonicalJson(authority.run, view.run) ||
    !hasSameCanonicalJson(authority.cursor, cursor) ||
    !hasSameCanonicalJson(authority.invocation, invocation) ||
    !hasSameCanonicalJson(authority.attempt, attempt)
  ) {
    throw new Error(
      'The current workflow uncertainty event does not match its projections.',
    );
  }
  return {
    ...authority,
    expectedVersion: view.run.version,
    transitionId,
  };
}

/**
 * @param {unknown} left - Candidate exact JSON tuple.
 * @param {unknown} right - Expected exact JSON tuple.
 * @returns {boolean} - Whether the arrays are positionally equal.
 */
function hasExactArray(left, right) {
  return (
    Array.isArray(left) &&
    Array.isArray(right) &&
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  );
}

/**
 * Require the one built-in destination contract this operator knows how to
 * verify physically. Unknown adapters must not be converted into a generic
 * missing-receipt uncertainty transition.
 * @param {Record<string, any>} effect - Retained unresolved effect.
 * @param {string} appId - Persisted application scope.
 * @returns {void}
 */
function assertRecoverableApplicationStateEffect(effect, appId) {
  const destination = normalizeApplicationStateDestination(effect.destination);
  if (
    effect.adapter?.id !== APPLICATION_STATE_ADAPTER_DESCRIPTOR.id ||
    effect.adapter?.version !== APPLICATION_STATE_ADAPTER_DESCRIPTOR.version ||
    effect.verifier?.kind !== APPLICATION_STATE_VERIFIER_DESCRIPTOR.kind ||
    effect.verifier?.version !==
      APPLICATION_STATE_VERIFIER_DESCRIPTOR.version ||
    !hasExactArray(
      effect.substantiatedReplayProperties,
      APPLICATION_STATE_SUBSTANTIATED_REPLAY_PROPERTIES,
    ) ||
    destination.configuration.provider !== 'lmdb' ||
    destination.configuration.namespace !== appId
  ) {
    throw new Error(
      `Managed effect ${effect.effectId} is not the exact built-in LMDB application-state contract recoverable by this operator.`,
    );
  }
}

/**
 * Select and fingerprint the complete bounded unresolved effect set before
 * ownership mutation. PENDING is safe from the ledger's generic no-dispatch
 * authority; only STARTED members require the exact built-in LMDB receipt
 * contract. Both statuses settle in one later ledger transition.
 * @param {Record<string, any>} view - Fresh verified run projection.
 * @returns {{invocationId: string, attemptId: string, attempt: Record<string, any>, effects: Record<string, any>[], hasStarted: boolean, fingerprint: string} | undefined} - Exact recovery set.
 */
function getStoppedEffectRecoveryTarget(view) {
  const invocation = getRecoverableInvocation(view);
  if (
    view.run.status !== RunStatus.RUNNING ||
    invocation?.status !== InvocationStatus.RUNNING
  ) {
    return undefined;
  }
  const attempt = view.attempts.find(
    (/** @type {Record<string, any>} */ candidate) =>
      candidate.invocationId === invocation.invocationId &&
      candidate.generation === invocation.generation,
  );
  if (attempt?.status !== AttemptStatus.STARTED) return undefined;

  const unresolved = (view.effects || []).filter(
    (/** @type {Record<string, any>} */ effect) =>
      effect.invocationId === invocation.invocationId &&
      effect.requestedBy?.attemptId === attempt.attemptId &&
      ![
        EffectStatus.COMPLETED,
        EffectStatus.FAILED,
        EffectStatus.CANCELLED,
        EffectStatus.NOT_APPLIED,
      ].includes(effect.status),
  );
  if (unresolved.length === 0) return undefined;
  if (unresolved.length > EXECUTION_LEDGER_MAX_UNRESOLVED_MANAGED_EFFECTS) {
    throw new RangeError(
      `Recovery supports at most ${EXECUTION_LEDGER_MAX_UNRESOLVED_MANAGED_EFFECTS} unresolved managed effects for one attempt; found ${unresolved.length}.`,
    );
  }
  unresolved.sort(
    (
      /** @type {Record<string, any>} */ left,
      /** @type {Record<string, any>} */ right,
    ) =>
      left.effectId < right.effectId
        ? -1
        : left.effectId > right.effectId
          ? 1
          : 0,
  );
  for (const effect of unresolved) {
    const requestedBy = effect.requestedBy;
    const exactRequestFence =
      requestedBy?.attemptId === attempt.attemptId &&
      requestedBy?.generation === attempt.generation &&
      requestedBy?.coordinatorEpoch === attempt.coordinatorEpoch &&
      requestedBy?.fencingToken === attempt.fencingToken;
    const exactStartFence =
      effect.status !== EffectStatus.STARTED ||
      (effect.startedBy?.attemptId === attempt.attemptId &&
        effect.startedBy?.generation === attempt.generation &&
        effect.startedBy?.coordinatorEpoch === attempt.coordinatorEpoch &&
        effect.startedBy?.fencingToken === attempt.fencingToken);
    if (
      effect.status !== EffectStatus.PENDING &&
      effect.status !== EffectStatus.STARTED
    ) {
      throw new Error(
        `Managed effect ${effect.effectId} has unsupported recovery status ${effect.status}.`,
      );
    }
    if (!exactRequestFence || !exactStartFence) {
      throw new Error(
        `Managed effect ${effect.effectId} does not belong to the exact current attempt fence.`,
      );
    }
    if (effect.status === EffectStatus.STARTED) {
      assertRecoverableApplicationStateEffect(effect, view.run.appId);
    }
  }
  const fingerprint = createCanonicalJsonSha256Id({
    domain: 'wharfie:operator-stopped-managed-effect-set:v1',
    prefix: 'wor',
    value: {
      schemaVersion: 1,
      run: view.run,
      invocation,
      attempt,
      effects: unresolved,
    },
    valuePath: 'operator stopped managed-effect recovery set',
  });
  return {
    invocationId: invocation.invocationId,
    attemptId: attempt.attemptId,
    attempt,
    effects: unresolved,
    hasStarted: unresolved.some(
      (/** @type {Record<string, any>} */ effect) =>
        effect.status === EffectStatus.STARTED,
    ),
    fingerprint,
  };
}

/**
 * Locate the exact uncertainty event retained by one managed effect. A new
 * reconciliation advances the aggregate head; an idempotent retry instead
 * recovers the original expected versions from the effect's reconciliation
 * event. The abandoned attempt itself never advances in either case.
 * @param {Record<string, any>} view - Fresh verified run projection.
 * @param {string} effectId - Exact logical managed-effect identity.
 * @param {string} reconciliationId - Stable caller reconciliation identity.
 * @param {{kind: string, id: string}} actor - Exact durable operator actor.
 * @param {Record<string, any>} reason - Exact durable reconciliation reason.
 * @returns {{effect: Record<string, any>, invocation: Record<string, any>, attempt: Record<string, any>, uncertaintyEvent: Record<string, any>, expectedVersion: number, expectedEffectVersion: number, reconciled: boolean, successor: boolean}} - Exact retained target and original request versions.
 */
function getUncertainEffectReconciliationTarget(
  view,
  effectId,
  reconciliationId,
  actor,
  reason,
) {
  const matches = (view.effects || []).filter(
    (/** @type {Record<string, any>} */ effect) => effect.effectId === effectId,
  );
  if (matches.length !== 1) {
    throw new Error(
      matches.length === 0
        ? `Durable run ${view.run.runId} has no managed effect ${effectId}.`
        : `Durable run ${view.run.runId} has more than one managed effect named ${effectId}; reconciliation requires an unambiguous effect identity.`,
    );
  }
  const effect = matches[0];
  assertRecoverableApplicationStateEffect(effect, view.run.appId);
  const invocation = view.invocations.find(
    (/** @type {Record<string, any>} */ candidate) =>
      candidate.invocationId === effect.invocationId,
  );
  const attempt = view.attempts.find(
    (/** @type {Record<string, any>} */ candidate) =>
      candidate.invocationId === effect.invocationId &&
      candidate.attemptId === effect.requestedBy?.attemptId,
  );
  const successor = view.run.trigger?.kind === 'effect-successor';
  if (successor) {
    let authorization;
    try {
      authorization = normalizeManagedEffectSuccessorAuthorization(
        view.run.trigger,
      );
    } catch {
      throw new Error(
        `Managed effect ${effectId} has an invalid successor trigger.`,
      );
    }
    if (
      authorization.target.runId !== view.run.runId ||
      authorization.target.invocationId !== invocation?.invocationId ||
      authorization.target.effectId !== effect.effectId ||
      authorization.target.destinationEffectId !== effect.destinationEffectId
    ) {
      throw new Error(
        `Managed effect ${effectId} does not match its successor trigger authority.`,
      );
    }
  }
  if (
    attempt?.status !== AttemptStatus.ABANDONED ||
    invocation.generation !== attempt.generation ||
    effect.requestedBy?.generation !== attempt.generation ||
    effect.requestedBy?.coordinatorEpoch !== attempt.coordinatorEpoch ||
    effect.requestedBy?.fencingToken !== attempt.fencingToken ||
    effect.startedBy?.attemptId !== attempt.attemptId ||
    effect.startedBy?.generation !== attempt.generation ||
    effect.startedBy?.coordinatorEpoch !== attempt.coordinatorEpoch ||
    effect.startedBy?.fencingToken !== attempt.fencingToken
  ) {
    throw new Error(
      `Managed effect ${effectId} is not bound to its retained abandoned attempt.`,
    );
  }

  const isUncertain = effect.status === EffectStatus.UNCERTAIN;
  const isReconciled =
    [
      EffectStatus.COMPLETED,
      EffectStatus.FAILED,
      EffectStatus.NOT_APPLIED,
    ].includes(effect.status) && Boolean(effect.reconciliation);
  if (!isUncertain && !isReconciled) {
    throw new Error(
      `Managed effect ${effectId} is ${effect.status}; it has no retained uncertain disposition to reconcile.`,
    );
  }
  if (
    isUncertain &&
    (view.run.status !== RunStatus.BLOCKED ||
      invocation.status !== InvocationStatus.UNCERTAIN)
  ) {
    throw new Error(
      `Managed effect ${effectId} is not in a blocked uncertain aggregate.`,
    );
  }
  if (
    isReconciled &&
    effect.reconciliation.reconciliationId !== reconciliationId
  ) {
    throw new Error(
      `Managed effect ${effectId} was already reconciled by ${effect.reconciliation.reconciliationId}; reuse that reconciliation ID after a lost response.`,
    );
  }

  const transitionId = `${EFFECT_RECONCILIATION_TRANSITION_PREFIX}${reconciliationId}`;
  const retainedTransitionEvents = (view.events || []).filter(
    (/** @type {Record<string, any>} */ event) =>
      event.transition_id === transitionId,
  );
  if (retainedTransitionEvents.length > 1) {
    throw new Error(
      `Managed-effect reconciliation transition ${transitionId} is not unique.`,
    );
  }
  const retainedTransitionEvent = retainedTransitionEvents[0];
  if (isUncertain && retainedTransitionEvent) {
    throw new Error(
      `Managed-effect reconciliation transition ${transitionId} is already owned by another durable event.`,
    );
  }

  const uncertaintySequence = isUncertain
    ? effect.lastSequence
    : effect.reconciliation.uncertaintySequence;
  const uncertaintyEventId = isUncertain
    ? undefined
    : effect.reconciliation.uncertaintyEventId;
  const uncertaintyEvent = view.events.find(
    (/** @type {Record<string, any>} */ event) =>
      event.sequence === uncertaintySequence &&
      (uncertaintyEventId === undefined ||
        event.event_id === uncertaintyEventId) &&
      (event.type === 'effect-became-uncertain' ||
        event.type === 'attempt-became-uncertain' ||
        (successor && event.type === 'effect-successor-interrupted')),
  );
  const uncertaintyEffect =
    uncertaintyEvent?.type === 'effect-became-uncertain' ||
    uncertaintyEvent?.type === 'effect-successor-interrupted'
      ? uncertaintyEvent.payload?.effect
      : uncertaintyEvent?.payload?.effects?.find(
          (/** @type {Record<string, any>} */ candidate) =>
            candidate.effectId === effectId,
        );
  if (
    !uncertaintyEvent ||
    uncertaintyEvent.fence?.coordinatorEpoch !== attempt.coordinatorEpoch ||
    uncertaintyEvent.fence?.invocationGeneration !== attempt.generation ||
    uncertaintyEvent.payload?.run?.status !== RunStatus.BLOCKED ||
    uncertaintyEvent.payload?.invocation?.status !==
      InvocationStatus.UNCERTAIN ||
    uncertaintyEffect?.status !== EffectStatus.UNCERTAIN ||
    uncertaintyEffect?.invocationId !== invocation.invocationId ||
    uncertaintyEffect?.effectId !== effect.effectId ||
    uncertaintyEffect?.requestedBy?.attemptId !== attempt.attemptId ||
    !Number.isSafeInteger(uncertaintyEffect?.version) ||
    uncertaintyEffect.version < 1
  ) {
    throw new Error(
      `Managed effect ${effectId} has no exact retained uncertainty event.`,
    );
  }

  let expectedVersion;
  let expectedEffectVersion;
  let reconciliationEvent;
  if (isUncertain) {
    expectedVersion = view.run.version;
    expectedEffectVersion = effect.version;
  } else {
    reconciliationEvent = view.events.find(
      (/** @type {Record<string, any>} */ event) =>
        event.sequence === effect.lastSequence &&
        event.type ===
          (successor
            ? 'effect-successor-reconciled'
            : 'uncertain-effect-reconciled') &&
        event.payload?.effect?.effectId === effect.effectId &&
        event.payload?.reconciliation?.reconciliationId ===
          effect.reconciliation.reconciliationId,
    );
    expectedVersion = reconciliationEvent?.payload?.run?.version - 1;
    expectedEffectVersion = reconciliationEvent?.payload?.effect?.version - 1;
  }
  if (
    !Number.isSafeInteger(expectedVersion) ||
    expectedVersion < 1 ||
    !Number.isSafeInteger(expectedEffectVersion) ||
    expectedEffectVersion < 1
  ) {
    throw new Error(
      `Managed effect ${effectId} has no valid retained reconciliation versions.`,
    );
  }
  if (
    isReconciled &&
    (retainedTransitionEvent !== reconciliationEvent ||
      reconciliationEvent?.transition_id !== transitionId ||
      !hasSameCanonicalJson(reconciliationEvent.actor, actor) ||
      !hasSameCanonicalJson(
        reconciliationEvent.payload?.reconciliation?.reason,
        reason,
      ))
  ) {
    throw new Error(
      `Managed-effect reconciliation ${reconciliationId} does not match its retained durable request.`,
    );
  }
  return {
    effect,
    invocation,
    attempt,
    uncertaintyEvent,
    expectedVersion,
    expectedEffectVersion,
    reconciled: isReconciled,
    successor,
  };
}

/**
 * Rebuild the original component frame from the immutable ledger request and
 * retained protocol ordering. The ledger payload intentionally stores only
 * semantic request fields; destination catalogs accept the full component
 * boundary that was originally validated before STARTED.
 * @param {Record<string, any>} delivery - Verified managed-effect delivery.
 * @returns {Readonly<Record<string, any>>} - Exact retained component frame.
 */
function reconstructOperatorManagedEffectRequest(delivery) {
  return validateActivityProtocolComponentFrame(
    {
      protocol: ACTIVITY_PROTOCOL_NAME,
      protocolVersion: ACTIVITY_PROTOCOL_VERSION,
      type: 'effect-request',
      attemptId: delivery.effect.requestedBy.attemptId,
      sequence: delivery.effect.requestedBy.protocolSequence,
      effectId: delivery.effect.effectId,
      capability: delivery.request.capability,
      operation: delivery.request.operation,
      input: delivery.request.input,
      requestedReplayProperties: delivery.request.requestedReplayProperties,
    },
    'reconcile-effect retained request',
  );
}

/**
 * Locate the one destination-finalized source that the initial retry policy
 * can consider. This is deliberately stricter than merely finding an effect
 * by ID: a direct manual source remains BLOCKED/UNCERTAIN, while a prior
 * successor that was permanently proven NOT_APPLIED is terminal FAILED/FAILED
 * with its abandoned physical attempt retained exactly. The ledger performs
 * the full event-link proof; this preflight mirrors only those two legal
 * source families before opening a destination catalog.
 * @param {Record<string, any>} view - Verified source run.
 * @param {string} effectId - Exact source effect identity.
 * @returns {{effect: Record<string, any>, invocation: Record<string, any>, attempt: Record<string, any>}} - Exact retained source projections.
 */
function getManagedEffectSuccessorRetryTarget(view, effectId) {
  const effects = (view.effects || []).filter(
    (/** @type {Record<string, any>} */ effect) => effect.effectId === effectId,
  );
  const effect = effects.length === 1 ? effects[0] : undefined;
  const invocation = view.invocations.find(
    (/** @type {Record<string, any>} */ candidate) =>
      candidate.invocationId === effect?.invocationId,
  );
  const attempt = view.attempts.find(
    (/** @type {Record<string, any>} */ candidate) =>
      candidate.invocationId === effect?.invocationId &&
      candidate.attemptId === effect?.requestedBy?.attemptId,
  );
  const directSource =
    view.run.trigger?.kind === 'manual' &&
    view.run.status === RunStatus.BLOCKED &&
    invocation?.status === InvocationStatus.UNCERTAIN;
  let chainedSource = false;
  if (view.run.trigger?.kind === 'effect-successor') {
    try {
      const authorization = normalizeManagedEffectSuccessorAuthorization(
        view.run.trigger,
      );
      chainedSource =
        view.run.status === RunStatus.FAILED &&
        invocation?.status === InvocationStatus.FAILED &&
        invocation.terminal?.type === 'failed' &&
        invocation.terminal?.attemptId === attempt?.attemptId &&
        authorization.target.runId === view.run.runId &&
        authorization.target.invocationId === invocation?.invocationId &&
        authorization.target.effectId === effect?.effectId &&
        authorization.target.destinationEffectId ===
          effect?.destinationEffectId;
    } catch {
      chainedSource = false;
    }
  }
  if (
    !effect ||
    !invocation ||
    !attempt ||
    (!directSource && !chainedSource) ||
    attempt.status !== AttemptStatus.ABANDONED ||
    effect.status !== EffectStatus.NOT_APPLIED ||
    effect.reconciliation?.resolutionStatus !== EffectStatus.NOT_APPLIED
  ) {
    throw new Error(
      `Managed effect ${effectId} is not an exact not-applied retry source.`,
    );
  }
  return { effect, invocation, attempt };
}

/**
 * Re-read the immutable source request and prove the currently open finite
 * catalog is the exact adapter/destination contract retained by the source.
 * This runs before the atomic authorization so catalog drift cannot create an
 * inert successor run.
 * @param {{ledger: import('../ledger/execution-ledger.js').ExecutionLedgerStore, view: Record<string, any>, effectId: string, catalog: Record<string, any>}} options - Pinned catalog preflight.
 * @returns {Promise<void>} - Resolves only for the supported exact contract.
 */
async function assertManagedEffectSuccessorCatalogPreflight(options) {
  const target = getManagedEffectSuccessorRetryTarget(
    options.view,
    options.effectId,
  );
  const delivery = await options.ledger.readManagedEffectDelivery(
    options.view.run.runId,
    target.invocation.invocationId,
    target.effect.effectId,
  );
  if (
    !delivery ||
    !hasSameCanonicalJson(delivery.run, options.view.run) ||
    !hasSameCanonicalJson(delivery.invocation, target.invocation) ||
    !hasSameCanonicalJson(delivery.attempt, target.attempt) ||
    !hasSameCanonicalJson(delivery.effect, target.effect)
  ) {
    throw new Error(
      `Managed effect ${target.effect.effectId} changed before successor authorization.`,
    );
  }
  assertInitialManagedEffectSuccessorRetryEligible({
    effect: delivery.effect,
    request: delivery.request,
  });
  const adapter = options.catalog.resolve(
    reconstructOperatorManagedEffectRequest(delivery),
  );
  if (
    !hasSameCanonicalJson(adapter.descriptor, target.effect.adapter) ||
    !hasSameCanonicalJson(adapter.destination, target.effect.destination) ||
    !hasSameCanonicalJson(adapter.verifier, target.effect.verifier) ||
    !hasSameCanonicalJson(
      adapter.substantiatedReplayProperties,
      target.effect.substantiatedReplayProperties,
    ) ||
    !hasSameCanonicalJson(
      options.catalog.destination,
      target.effect.destination,
    )
  ) {
    throw new Error(
      'The current application-state catalog does not match the retained retry source.',
    );
  }
}

/**
 * Finalize one retained destination effect and append its matching ledger
 * disposition. The caller must hold the local mutation owner before entering
 * this boundary. It never resolves or dispatches application code.
 * @param {{ledger: import('../ledger/execution-ledger.js').ExecutionLedgerStore, runId: string, effectId: string, reconciliationId: string, reconcileEffect: (input: {destinationEffectId: string, destination: Record<string, any>, identity: {runId: string, invocationId: string, effectId: string}, request: Record<string, any>}) => Promise<{kind: 'outcome', outcome: Record<string, any>}|{kind: 'not-applied', evidence: Record<string, any>}>, actor: {kind: string, id: string}, reason: Record<string, any>}} options - Exact operator reconciliation inputs.
 * @returns {Promise<{reconciliationId: string, effectId: string, status: string, changed: boolean, view: Record<string, any>} | null>} - Redacted metadata plus verified readback.
 */
export async function reconcileUncertainManagedEffectAtOperatorBoundary(
  options,
) {
  const view = await options.ledger.rebuildRun(options.runId);
  if (!view) return null;
  const target = getUncertainEffectReconciliationTarget(
    view,
    options.effectId,
    options.reconciliationId,
    options.actor,
    options.reason,
  );
  if (target.reconciled) {
    return {
      reconciliationId: options.reconciliationId,
      effectId: target.effect.effectId,
      status: target.effect.status,
      changed: false,
      view,
    };
  }
  const delivery = await options.ledger.readManagedEffectDelivery(
    options.runId,
    target.invocation.invocationId,
    target.effect.effectId,
  );
  if (
    !delivery ||
    !hasSameCanonicalJson(delivery.run, view.run) ||
    !hasSameCanonicalJson(delivery.invocation, target.invocation) ||
    !hasSameCanonicalJson(delivery.attempt, target.attempt) ||
    !hasSameCanonicalJson(delivery.effect, target.effect)
  ) {
    throw new Error(
      `Managed effect ${target.effect.effectId} changed before reconciliation.`,
    );
  }
  const destination = await options.reconcileEffect({
    destinationEffectId: target.effect.destinationEffectId,
    destination: target.effect.destination,
    identity: {
      runId: options.runId,
      invocationId: target.invocation.invocationId,
      effectId: target.effect.effectId,
    },
    request: reconstructOperatorManagedEffectRequest(delivery),
  });
  let resolution;
  if (destination?.kind === 'outcome') {
    resolution = { kind: 'outcome', outcome: destination.outcome };
  } else if (destination?.kind === 'not-applied') {
    resolution = {
      kind: 'not-applied',
      verifier: APPLICATION_STATE_RECONCILIATION_VERIFIER_DESCRIPTOR,
      evidence: destination.evidence,
    };
  } else {
    throw new TypeError(
      'Application-state reconciliation returned an unsupported destination disposition.',
    );
  }
  const result = target.successor
    ? await options.ledger.reconcileManagedEffectSuccessor({
        runId: options.runId,
        fencingToken: target.attempt.fencingToken,
        generation: target.attempt.generation,
        coordinatorEpoch: target.attempt.coordinatorEpoch,
        expectedVersion: target.expectedVersion,
        expectedEffectVersion: target.expectedEffectVersion,
        uncertaintyEventId: target.uncertaintyEvent.event_id,
        uncertaintySequence: target.uncertaintyEvent.sequence,
        transitionId: `${EFFECT_RECONCILIATION_TRANSITION_PREFIX}${options.reconciliationId}`,
        reconciliationId: options.reconciliationId,
        actor: options.actor,
        reason: options.reason,
        resolution,
      })
    : await options.ledger.reconcileUncertainManagedEffect({
        runId: options.runId,
        invocationId: target.invocation.invocationId,
        attemptId: target.attempt.attemptId,
        effectId: target.effect.effectId,
        fencingToken: target.attempt.fencingToken,
        generation: target.attempt.generation,
        coordinatorEpoch: target.attempt.coordinatorEpoch,
        expectedVersion: target.expectedVersion,
        expectedEffectVersion: target.expectedEffectVersion,
        uncertaintyEventId: target.uncertaintyEvent.event_id,
        uncertaintySequence: target.uncertaintyEvent.sequence,
        transitionId: `${EFFECT_RECONCILIATION_TRANSITION_PREFIX}${options.reconciliationId}`,
        reconciliationId: options.reconciliationId,
        actor: options.actor,
        reason: options.reason,
        resolution,
      });
  const current = await options.ledger.rebuildRun(options.runId);
  if (!current || !result.effect) {
    throw new Error(
      `Managed effect ${target.effect.effectId} reconciliation committed without a verified readback.`,
    );
  }
  return {
    reconciliationId: options.reconciliationId,
    effectId: target.effect.effectId,
    status: result.effect.status,
    changed: result.applied,
    view: current,
  };
}

/**
 * @param {Record<string, any>} run - Current run projection.
 * @returns {boolean} - Whether this run has an immutable terminal outcome.
 */
function isTerminalRun(run) {
  return ['COMPLETED', 'FAILED', 'CANCELLED'].includes(run.status);
}

const TERMINAL_INVOCATION_STATUSES = new Set([
  InvocationStatus.COMPLETED,
  InvocationStatus.FAILED,
  InvocationStatus.CANCELLED,
]);

const TERMINAL_ATTEMPT_STATUSES = new Set([
  AttemptStatus.COMPLETED,
  AttemptStatus.FAILED,
  AttemptStatus.CANCELLED,
  AttemptStatus.ABANDONED,
]);

/**
 * A different transition is authoritative only after a verified read proves
 * that this exact invocation and attempt can no longer own physical work.
 * Merely observing a new run version is insufficient: a still-RUNNING or
 * partially active set must surface the original recovery failure.
 * @param {Record<string, any>} view - Fresh verified run projection.
 * @param {{invocationId: string, attemptId: string, effects: Record<string, any>[]}} target - Original exact active set.
 * @returns {boolean} - Whether a different durable outcome is authoritative.
 */
function hasCompetingManagedEffectRecoveryAuthority(view, target) {
  const invocation = view.invocations.find(
    (/** @type {Record<string, any>} */ candidate) =>
      candidate.invocationId === target.invocationId,
  );
  const attempt = view.attempts.find(
    (/** @type {Record<string, any>} */ candidate) =>
      candidate.invocationId === target.invocationId &&
      candidate.attemptId === target.attemptId,
  );
  if (!invocation || !attempt) return false;

  const activeEffects = (view.effects || []).filter(
    (/** @type {Record<string, any>} */ effect) =>
      effect.invocationId === target.invocationId &&
      effect.requestedBy?.attemptId === target.attemptId &&
      [EffectStatus.PENDING, EffectStatus.STARTED].includes(effect.status),
  );
  if (activeEffects.length !== 0) return false;

  const blockedAuthority =
    view.run.status === RunStatus.BLOCKED &&
    invocation.status === InvocationStatus.UNCERTAIN &&
    attempt.status === AttemptStatus.ABANDONED &&
    invocation.generation === attempt.generation;
  const terminalAuthority =
    isTerminalRun(view.run) &&
    TERMINAL_INVOCATION_STATUSES.has(invocation.status) &&
    TERMINAL_ATTEMPT_STATUSES.has(attempt.status) &&
    invocation.generation === attempt.generation;
  return blockedAuthority || terminalAuthority;
}

/**
 * Keep competing authority handling at the operator boundary. The managed
 * effect helper may attribute a thrown write only to its own exact retained
 * transition; if a different transition won, this wrapper performs a fresh
 * verified read and returns the existing generic no-change result only for an
 * authoritative blocked or terminal state.
 *
 * This internal operator seam isolates the authority decision from store and
 * catalog plumbing; packaged command construction calls it only under held
 * local mutation ownership.
 * @param {{ledger: import('../ledger/execution-ledger.js').ExecutionLedgerStore, runId: string, target: {invocationId: string, attemptId: string, attempt: Record<string, any>, effects: Record<string, any>[]}, recoverOutcome?: (input: {destinationEffectId: string, destination: Record<string, any>, identity: {runId: string, invocationId: string, effectId: string}, request: Record<string, any>}) => Promise<unknown>|unknown, actor: {kind: string, id: string}}} options - Exact operator recovery inputs.
 * @returns {Promise<Record<string, any>>} - Plural recovery or retained generic authority.
 */
export async function recoverStoppedManagedEffectsAtOperatorBoundary(options) {
  try {
    const managedEffects = await recoverStoppedManagedEffects({
      ledger: options.ledger,
      runId: options.runId,
      invocationId: options.target.invocationId,
      ...(options.recoverOutcome
        ? { recoverOutcome: options.recoverOutcome }
        : {}),
      expectedAttempt: options.target.attempt,
      expectedEffects: options.target.effects,
      actor: options.actor,
    });
    return {
      found: true,
      mayExecute: false,
      ...managedEffects,
    };
  } catch (recoveryError) {
    let authority;
    try {
      authority = await options.ledger.rebuildRun(options.runId);
    } catch (readError) {
      throw new AggregateError(
        [recoveryError, readError],
        `Managed-effect recovery lost authority and the verified readback failed for run ${options.runId}.`,
      );
    }
    if (
      !authority ||
      !hasCompetingManagedEffectRecoveryAuthority(authority, options.target)
    ) {
      throw recoveryError;
    }

    let retained;
    try {
      retained = await recoverManualLedgerActivity({
        ledger: options.ledger,
        runId: options.runId,
        invocationId: options.target.invocationId,
        actor: options.actor,
      });
    } catch (readError) {
      throw new AggregateError(
        [recoveryError, readError],
        `Managed-effect recovery lost to authoritative state, but its generic readback failed for run ${options.runId}.`,
      );
    }
    if (
      retained.found !== true ||
      retained.mayExecute !== false ||
      retained.action !== ManualLedgerRecoveryAction.NONE ||
      retained.changed !== false
    ) {
      throw new AggregateError(
        [
          recoveryError,
          new Error(
            'Competing managed-effect authority did not remain a generic no-change outcome.',
          ),
        ],
        `Managed-effect recovery authority changed again for run ${options.runId}.`,
      );
    }
    return retained;
  }
}

/**
 * @param {Record<string, any>} view - Verified exact ledger run.
 * Workflow cancellation is allowed to add a no-continuation fence to an
 * uncertain activity, so only an already-retained request is classified
 * locally in that state. Manual cancellation keeps its historical behavior.
 * @returns {'cancellation-requested'|'terminal-authoritative'|'outcome-uncertain'|undefined} - Local no-delivery classification.
 */
function classifyNonDeliverableCancellation(view) {
  if (
    isTerminalRun(view.run) ||
    view.run.status === RunStatus.RETIRED_UNKNOWN
  ) {
    if (view.run.trigger?.kind === 'workflow' && view.run.cancellationRequest) {
      return OwnerCancellationOutcome.CANCELLATION_REQUESTED;
    }
    return view.run.status === RunStatus.RETIRED_UNKNOWN
      ? OwnerCancellationOutcome.OUTCOME_UNCERTAIN
      : OwnerCancellationOutcome.TERMINAL_AUTHORITATIVE;
  }
  const invocation = getCancellationInvocation(view);
  if (view.run.status === 'BLOCKED' && invocation?.status === 'UNCERTAIN') {
    if (view.run.trigger?.kind === 'workflow') {
      return view.run.cancellationRequest
        ? OwnerCancellationOutcome.CANCELLATION_REQUESTED
        : undefined;
    }
    return OwnerCancellationOutcome.OUTCOME_UNCERTAIN;
  }
  return undefined;
}

/**
 * Return only the status information an external operator needs. Reasons,
 * transcripts, payload references, endpoint paths, session IDs, and fences
 * never leave the current owner or read-only control layer through this API.
 * @param {{runId: string, requestId: string, outcome: OwnerCancellationOutcomeValue, delivery: OperatorCancellationDelivery, runStatus?: unknown, invocationStatus?: unknown, activationKind?: unknown, activationStatus?: unknown}} input - Candidate public cancellation response.
 * @returns {Readonly<{schemaVersion: 1, kind: 'wharfie.execution-ledger.cancel', runId: string, requestId: string, outcome: string, delivery: string, runStatus?: string, invocationStatus?: string, activationKind?: string, activationStatus?: string}>} - Redacted response.
 */
function createCancellationOperatorResponse(input) {
  if (!OWNER_CANCELLATION_OUTCOMES.has(input.outcome)) {
    throw new TypeError(
      'Local owner returned an unsupported cancellation outcome.',
    );
  }
  if (
    input.delivery !== 'unconfirmed' &&
    !OWNER_CANCELLATION_DELIVERIES.has(input.delivery)
  ) {
    throw new TypeError(
      'Local owner returned an unsupported cancellation delivery state.',
    );
  }
  /** @type {{schemaVersion: 1, kind: 'wharfie.execution-ledger.cancel', runId: string, requestId: string, outcome: OwnerCancellationOutcomeValue, delivery: OperatorCancellationDelivery, runStatus?: string, invocationStatus?: string, activationKind?: string, activationStatus?: string}} */
  const response = {
    schemaVersion: /** @type {const} */ (1),
    kind: /** @type {const} */ ('wharfie.execution-ledger.cancel'),
    runId: input.runId,
    requestId: input.requestId,
    outcome: input.outcome,
    delivery: input.delivery,
  };
  if (input.runStatus !== undefined) {
    if (
      typeof input.runStatus !== 'string' ||
      !OWNER_CANCELLATION_RUN_STATUSES.has(input.runStatus)
    ) {
      throw new TypeError(
        'Local owner returned an unsupported cancellation run status.',
      );
    }
    response.runStatus = input.runStatus;
  }
  if (input.invocationStatus !== undefined) {
    if (
      typeof input.invocationStatus !== 'string' ||
      !OWNER_CANCELLATION_INVOCATION_STATUSES.has(input.invocationStatus)
    ) {
      throw new TypeError(
        'Local owner returned an unsupported cancellation invocation status.',
      );
    }
    response.invocationStatus = input.invocationStatus;
  }
  const hasActivationKind = input.activationKind !== undefined;
  const hasActivationStatus = input.activationStatus !== undefined;
  if (
    (hasActivationKind || hasActivationStatus) &&
    !isSupportedOwnerCancellationActivationStatus(
      input.activationKind,
      input.activationStatus,
    )
  ) {
    throw new TypeError(
      'Local owner returned an unsupported cancellation activation status.',
    );
  }
  if (
    response.invocationStatus !== undefined &&
    hasActivationKind &&
    (input.activationKind !== 'activity' ||
      input.activationStatus !== response.invocationStatus)
  ) {
    throw new TypeError(
      'Local owner returned conflicting cancellation activation statuses.',
    );
  }
  if (hasActivationKind && hasActivationStatus) {
    response.activationKind = /** @type {string} */ (input.activationKind);
    response.activationStatus = /** @type {string} */ (input.activationStatus);
  }
  return Object.freeze(response);
}

/**
 * @param {Record<string, any>} view - Verified exact ledger run.
 * @param {string} requestId - Stable cancellation request identity.
 * @param {'cancellation-requested'|'terminal-authoritative'|'outcome-uncertain'} outcome - Current authority.
 * @returns {ReturnType<typeof createCancellationOperatorResponse>} - Safe no-delivery result.
 */
function createNonDeliverableCancellationResponse(view, requestId, outcome) {
  return createCancellationOperatorResponse({
    runId: view.run.runId,
    requestId,
    outcome,
    delivery: 'not-required',
    runStatus: view.run.status,
    invocationStatus: getCancellationInvocation(view)?.status,
    ...cancellationActivationResponseFields(view),
  });
}

/**
 * The public owner-command protocol has deliberately narrow state/delivery
 * pairs. In particular, this external surface only reaches a live STARTED
 * attempt; it cannot claim a pre-start delivery path that the current owner
 * does not implement.
 * @param {OwnerCancellationOutcomeValue} outcome - Owner-reported durable result.
 * @param {OwnerCancellationDelivery} delivery - Owner-reported physical delivery result.
 * @returns {boolean} - Whether the pair is a supported protocol result.
 */
function isSupportedOwnerCancellationResult(outcome, delivery) {
  if (outcome === OwnerCancellationOutcome.CANCELLATION_REQUESTED) {
    return (
      delivery === 'started' ||
      delivery === 'not-delivered' ||
      delivery === 'not-required'
    );
  }
  if (
    outcome === OwnerCancellationOutcome.TERMINAL_AUTHORITATIVE ||
    outcome === OwnerCancellationOutcome.OUTCOME_UNCERTAIN
  ) {
    return delivery === 'not-required';
  }
  return delivery === 'not-delivered';
}

/**
 * Validate statuses that an owner is permitted to report after an accepted
 * command. Non-accepted outcomes (such as owner-not-ready or
 * request-unavailable) intentionally use the caller's preflight view instead,
 * so a command for a different active run cannot leak or relabel that owner's
 * state. Accepted cancellation-requested responses must still be validated
 * even when signal delivery was not started (for example after a deadline race
 * following a wait-to-activity transition).
 * @param {Record<string, unknown>} candidate - Authenticated owner response.
 * @param {OwnerCancellationOutcomeValue} outcome - Validated owner outcome.
 * @returns {{runStatus: string, invocationStatus?: string, activationKind?: string, activationStatus?: string} | undefined} - Safe accepted-owner statuses, if accepted.
 */
function getAcceptedOwnerStatuses(candidate, outcome) {
  if (
    outcome !== OwnerCancellationOutcome.CANCELLATION_REQUESTED &&
    outcome !== OwnerCancellationOutcome.TERMINAL_AUTHORITATIVE &&
    outcome !== OwnerCancellationOutcome.OUTCOME_UNCERTAIN
  ) {
    return undefined;
  }
  const hasInvocationStatus = Object.prototype.hasOwnProperty.call(
    candidate,
    'invocationStatus',
  );
  if (
    hasInvocationStatus &&
    (typeof candidate.invocationStatus !== 'string' ||
      !OWNER_CANCELLATION_INVOCATION_STATUSES.has(candidate.invocationStatus))
  ) {
    throw Object.assign(
      new Error('Local owner returned invalid cancellation statuses.'),
      { code: 'local-owner-command-response' },
    );
  }
  const invocationStatus = hasInvocationStatus
    ? /** @type {string} */ (candidate.invocationStatus)
    : undefined;
  const hasActivationKind = Object.prototype.hasOwnProperty.call(
    candidate,
    'activationKind',
  );
  const hasActivationStatus = Object.prototype.hasOwnProperty.call(
    candidate,
    'activationStatus',
  );
  if (
    hasActivationKind !== hasActivationStatus ||
    (hasActivationKind &&
      !isSupportedOwnerCancellationActivationStatus(
        candidate.activationKind,
        candidate.activationStatus,
      ))
  ) {
    throw Object.assign(
      new Error('Local owner returned invalid cancellation statuses.'),
      { code: 'local-owner-command-response' },
    );
  }
  const activationKind = hasActivationKind
    ? /** @type {string} */ (candidate.activationKind)
    : undefined;
  const activationStatus = hasActivationStatus
    ? /** @type {string} */ (candidate.activationStatus)
    : undefined;
  if (
    invocationStatus !== undefined &&
    activationKind !== undefined &&
    (activationKind !== 'activity' || activationStatus !== invocationStatus)
  ) {
    throw Object.assign(
      new Error('Local owner returned invalid cancellation statuses.'),
      { code: 'local-owner-command-response' },
    );
  }
  if (
    typeof candidate.runStatus !== 'string' ||
    !OWNER_CANCELLATION_RUN_STATUSES.has(candidate.runStatus) ||
    (!invocationStatus && !(activationKind && activationStatus))
  ) {
    throw Object.assign(
      new Error('Local owner returned invalid cancellation statuses.'),
      { code: 'local-owner-command-response' },
    );
  }
  return {
    runStatus: candidate.runStatus,
    ...(invocationStatus ? { invocationStatus } : {}),
    ...(activationKind && activationStatus
      ? { activationKind, activationStatus }
      : {}),
  };
}

/**
 * Read exactly the ownership record that names a possible current local
 * activity owner. Foreground manual runners and resident workers expose the
 * same authenticated cancellation command; this lookup is only routing, not
 * authority to write the ledger. The server rechecks its durable generation
 * before dispatching the command.
 * @param {{appId: string, configuration: ReturnType<typeof resolveExecutionLedgerStoreConfiguration>}} options - Current app and immutable storage routing.
 * @returns {Promise<{serviceId: string, ownership: Readonly<Record<string, any>>} | null>} - Current local activity owner or no eligible owner.
 */
async function readLocalActivityOwner(options) {
  const serviceId = createLedgerServiceId({ appId: options.appId });
  try {
    return await withExecutionLedger(
      async (_ledger, context) => {
        const ownership = await createLedgerServiceOwnership({
          db: context.db,
          tableName: context.tableName,
        }).getOwnership({ serviceId });
        if (
          !ownership ||
          ![
            LedgerServiceOwnerKind.MANUAL,
            LedgerServiceOwnerKind.RESIDENT,
          ].includes(ownership.ownerKind)
        ) {
          return null;
        }
        if (
          ownership.serviceId !== serviceId ||
          ownership.appId !== options.appId
        ) {
          throw new Error(
            'The durable local owner record does not match the requested application.',
          );
        }
        return { serviceId, ownership };
      },
      { readOnly: true, configuration: options.configuration },
    );
  } catch (error) {
    if (isMissingReadOnlyStore(error)) return null;
    throw error;
  }
}

/**
 * @param {Readonly<Record<string, any>>} ownership - Durable owner snapshot.
 * @param {ReturnType<typeof resolveExecutionLedgerStoreConfiguration>} configuration - Immutable local routing configuration.
 * @returns {boolean} - Whether the record is addressable from this exact local principal/scope.
 */
function isAddressableLocalOwner(ownership, configuration) {
  return (
    ownership.scopeId ===
      getLocalServiceSessionScopeId({
        sessionRoot: configuration.sessionPath,
      }) && ownership.principalId === getLocalServiceSessionPrincipalId()
  );
}

/**
 * @param {unknown} error - Local command transport error.
 * @returns {'owner-moved'|'owner-unreachable'|'auth-failed'|'request-unavailable'} - Safe caller-facing category.
 */
function classifyOwnerCommandError(error) {
  const candidate =
    error && typeof error === 'object'
      ? /** @type {{code?: unknown}} */ (error)
      : undefined;
  const code = typeof candidate?.code === 'string' ? candidate.code : '';
  if (code.includes('auth')) return OwnerCancellationOutcome.AUTH_FAILED;
  if (code.includes('stale') || code.includes('moved')) {
    return OwnerCancellationOutcome.OWNER_MOVED;
  }
  if (
    code.includes('malformed') ||
    code.includes('response') ||
    code.includes('rejected') ||
    code.includes('timeout')
  ) {
    return OwnerCancellationOutcome.REQUEST_UNAVAILABLE;
  }
  return OwnerCancellationOutcome.OWNER_UNREACHABLE;
}

/**
 * Convert the source-free workflow cancellation helper into the deliberately
 * smaller public owner-command result. A retained unstarted or uncertain
 * cancellation is durable without any physical delivery requirement.
 * @param {Record<string, any>} result - Trusted runtime cancellation result.
 * @param {string} requestId - Stable caller request identity.
 * @returns {ReturnType<typeof createCancellationOperatorResponse>} - Redacted public result.
 */
function createWorkflowCancellationOperatorResponse(result, requestId) {
  const delivery =
    result.outcome === OwnerCancellationOutcome.OWNER_NOT_READY
      ? 'not-delivered'
      : result.outcome === OwnerCancellationOutcome.CANCELLATION_REQUESTED
        ? result.signalDelivered === true
          ? 'started'
          : result.cancellationDeliveryRequired === true
            ? 'not-delivered'
            : 'not-required'
        : 'not-required';
  const activation = result.invocation
    ? undefined
    : result.timer
      ? { kind: 'timer', status: result.timer.status }
      : result.signalWait
        ? { kind: 'signal', status: result.signalWait.status }
        : undefined;
  return createCancellationOperatorResponse({
    runId: result.run.runId,
    requestId,
    outcome: result.outcome,
    delivery,
    runStatus: result.run.status,
    ...(result.invocation
      ? { invocationStatus: result.invocation.status }
      : {}),
    ...(activation
      ? {
          activationKind: activation.kind,
          activationStatus: activation.status,
        }
      : {}),
  });
}

/**
 * Persist workflow cancellation under a short-lived owner after a read-only
 * preflight observed no routable owner. Application scope and trigger kind
 * are checked again inside the mutation fence.
 * @param {{preflight: Record<string, any>, requestId: string, expectedAppId?: string, configuration: ReturnType<typeof resolveExecutionLedgerStoreConfiguration>}} options - Offline workflow request.
 * @returns {Promise<ReturnType<typeof createCancellationOperatorResponse> | null>} - Redacted direct result or null if the run disappeared.
 */
async function cancelWorkflowWithoutResident(options) {
  const result = await withExecutionLedger(
    async (ledger, context) => {
      const current = await ledger.rebuildRun(options.preflight.run.runId);
      if (!current) return null;
      assertExpectedApp(current, options.expectedAppId);
      if (
        current.run.appId !== options.preflight.run.appId ||
        current.run.trigger?.kind !== 'workflow'
      ) {
        throw new Error(
          'Workflow cancellation authority changed before local ownership was acquired.',
        );
      }
      return await withDirectOperatorMutationAuthority({
        appId: current.run.appId,
        ledger,
        context,
        handler: async (boundLedger) =>
          await requestWorkflowLedgerRunCancellation({
            ledger: boundLedger,
            runId: current.run.runId,
            requestId: options.requestId,
            actor: {
              kind: 'local-owner-command',
              id: current.run.appId,
            },
          }),
      });
    },
    { configuration: options.configuration },
  );
  return result
    ? createWorkflowCancellationOperatorResponse(result, options.requestId)
    : null;
}

/**
 * Reread the run once after a cancellation whose result was lost. Only the
 * exact retained request establishes acceptance; any other, missing, or
 * unreadable state proves nothing.
 * @param {Record<string, any>} preflight - Verified run read before the request.
 * @param {string} requestId - Stable cancellation request identity.
 * @param {ReturnType<typeof resolveExecutionLedgerStoreConfiguration>} configuration - Immutable storage routing.
 * @returns {Promise<ReturnType<typeof createCancellationOperatorResponse> | null>} - Durable acceptance, or null when unproven.
 */
async function readRetainedCancellationResponse(
  preflight,
  requestId,
  configuration,
) {
  const current = await inspectExecutionLedgerRun({
    runId: preflight.run.runId,
    expectedAppId: preflight.run.appId,
    configuration,
  }).catch(() => null);
  if (current?.run.cancellationRequest?.requestId !== requestId) return null;
  return createCancellationOperatorResponse({
    runId: current.run.runId,
    requestId,
    outcome: OwnerCancellationOutcome.CANCELLATION_REQUESTED,
    delivery: classifyNonDeliverableCancellation(current)
      ? 'not-required'
      : 'unconfirmed',
    runStatus: current.run.status,
    invocationStatus: getCancellationInvocation(current)?.status,
    ...cancellationActivationResponseFields(current),
  });
}

/**
 * Ask the current same-principal LMDB owner to persist and, when applicable,
 * deliver cancellation. Manual runs retain their active-owner-only contract.
 * Workflow runs may instead acquire a short-lived owner when no resident is
 * present, because run-level cancellation does not require active user code.
 * @param {{runId: string, requestId: string, expectedAppId?: string, timeoutMs?: number, configuration?: ReturnType<typeof resolveExecutionLedgerStoreConfiguration>}} options - Exact cancellation request.
 * @returns {Promise<ReturnType<typeof createCancellationOperatorResponse> | null>} - Safe owner response or null when the run does not exist.
 */
export async function cancelExecutionLedgerRun(options) {
  const configuration =
    options.configuration || resolveExecutionLedgerStoreConfiguration();
  const requestId = resolveCancellationRequestId(options.requestId);
  if (configuration.adapterName !== 'lmdb') {
    throw new Error(
      `External cancellation requires the LMDB local-owner protocol; '${configuration.adapterName}' has no current-owner command contract.`,
    );
  }

  const preflight = await inspectExecutionLedgerRun({
    runId: options.runId,
    expectedAppId: options.expectedAppId,
    configuration,
  });
  if (!preflight) return null;

  // A managed-effect successor has no manual host and its dedicated lifecycle
  // intentionally has no cancellation transition. Do not look up or contact a
  // manual owner for it: an unrelated active manual run must never influence
  // the response for this framework-owned target.
  if (preflight.run.trigger?.kind === 'effect-successor') {
    throw new Error(
      'Cancellation is not supported for a managed-effect successor; reconcile its destination instead.',
    );
  }
  const isWorkflow = preflight.run.trigger?.kind === 'workflow';

  const nonDeliverable = classifyNonDeliverableCancellation(preflight);
  if (nonDeliverable) {
    return createNonDeliverableCancellationResponse(
      preflight,
      requestId,
      nonDeliverable,
    );
  }

  let owner = await readLocalActivityOwner({
    appId: preflight.run.appId,
    configuration,
  });
  if (isWorkflow && !owner) {
    try {
      return await cancelWorkflowWithoutResident({
        preflight,
        requestId,
        expectedAppId: options.expectedAppId,
        configuration,
      });
    } catch (error) {
      // Cover the inverse routing race: a resident may acquire ownership after
      // the read-only lookup but before the short-lived owner claim. Re-read
      // once and route only to that newly current resident.
      owner = await readLocalActivityOwner({
        appId: preflight.run.appId,
        configuration,
      });
      if (owner?.ownership.ownerKind !== LedgerServiceOwnerKind.RESIDENT) {
        // The short-lived owner can commit the request and then fail to
        // release. Without a resident to ask, reread before denying delivery.
        const retained = await readRetainedCancellationResponse(
          preflight,
          requestId,
          configuration,
        );
        if (retained) return retained;
      }
      if (!owner) {
        return createCancellationOperatorResponse({
          runId: preflight.run.runId,
          requestId,
          outcome: classifyOwnerCommandError(error),
          delivery: 'not-delivered',
          runStatus: preflight.run.status,
          invocationStatus: getCancellationInvocation(preflight)?.status,
          ...cancellationActivationResponseFields(preflight),
        });
      }
    }
  }
  if (!owner) {
    return createCancellationOperatorResponse({
      runId: preflight.run.runId,
      requestId,
      outcome: OwnerCancellationOutcome.OWNER_UNREACHABLE,
      delivery: 'not-delivered',
      runStatus: preflight.run.status,
      invocationStatus: getCancellationInvocation(preflight)?.status,
      ...cancellationActivationResponseFields(preflight),
    });
  }
  if (
    isWorkflow &&
    owner.ownership.ownerKind !== LedgerServiceOwnerKind.RESIDENT
  ) {
    return createCancellationOperatorResponse({
      runId: preflight.run.runId,
      requestId,
      outcome: OwnerCancellationOutcome.OWNER_NOT_READY,
      delivery: 'not-delivered',
      runStatus: preflight.run.status,
      invocationStatus: getCancellationInvocation(preflight)?.status,
      ...cancellationActivationResponseFields(preflight),
    });
  }
  if (!isAddressableLocalOwner(owner.ownership, configuration)) {
    return createCancellationOperatorResponse({
      runId: preflight.run.runId,
      requestId,
      outcome: OwnerCancellationOutcome.OWNER_MOVED,
      delivery: 'not-delivered',
      runStatus: preflight.run.status,
      invocationStatus: getCancellationInvocation(preflight)?.status,
      ...cancellationActivationResponseFields(preflight),
    });
  }

  try {
    const response = await sendLocalOwnerCommand({
      serviceId: owner.serviceId,
      sessionId: owner.ownership.sessionId,
      sessionRoot: configuration.sessionPath,
      requestId,
      command: EXECUTION_LEDGER_CANCEL_OWNER_COMMAND,
      request: { runId: preflight.run.runId },
      ...(options.timeoutMs === undefined
        ? {}
        : { timeoutMs: options.timeoutMs }),
    });
    if (!response || typeof response !== 'object' || Array.isArray(response)) {
      throw Object.assign(
        new Error('Local owner returned no cancellation response.'),
        {
          code: 'local-owner-command-response',
        },
      );
    }
    const candidate = /** @type {Record<string, unknown>} */ (response);
    if (
      typeof candidate.outcome !== 'string' ||
      !OWNER_CANCELLATION_OUTCOMES.has(
        /** @type {OwnerCancellationOutcomeValue} */ (candidate.outcome),
      ) ||
      typeof candidate.delivery !== 'string' ||
      !OWNER_CANCELLATION_DELIVERIES.has(
        /** @type {OwnerCancellationDelivery} */ (candidate.delivery),
      )
    ) {
      throw Object.assign(
        new Error('Local owner returned an invalid cancellation response.'),
        { code: 'local-owner-command-response' },
      );
    }
    const outcome = /** @type {OwnerCancellationOutcomeValue} */ (
      candidate.outcome
    );
    const delivery = /** @type {OwnerCancellationDelivery} */ (
      candidate.delivery
    );
    if (!isSupportedOwnerCancellationResult(outcome, delivery)) {
      throw Object.assign(
        new Error('Local owner returned an unsupported cancellation result.'),
        { code: 'local-owner-command-response' },
      );
    }
    const ownerStatuses = getAcceptedOwnerStatuses(candidate, outcome);
    return createCancellationOperatorResponse({
      runId: preflight.run.runId,
      requestId,
      outcome,
      delivery,
      // A wait may have advanced to an activity (or vice versa) since
      // preflight. Never mix statuses from two different activations.
      ...(ownerStatuses ?? {
        runStatus: preflight.run.status,
        invocationStatus: getCancellationInvocation(preflight)?.status,
        ...cancellationActivationResponseFields(preflight),
      }),
    });
  } catch (error) {
    // The handler can outlive the socket, or fail after committing. Do not
    // send again, acquire authority, or infer a physical signal from intent.
    // Only the exact retained request can establish durable acceptance here.
    const ambiguous =
      error instanceof LocalOwnerCommandError
        ? error.deliveryUnconfirmed
        : error instanceof Error &&
          'code' in error &&
          error.code === 'local-owner-command-response';
    if (ambiguous) {
      const retained = await readRetainedCancellationResponse(
        preflight,
        requestId,
        configuration,
      );
      if (retained) return retained;
    }
    return createCancellationOperatorResponse({
      runId: preflight.run.runId,
      requestId,
      outcome: classifyOwnerCommandError(error),
      delivery: ambiguous ? 'unconfirmed' : 'not-delivered',
      runStatus: preflight.run.status,
      invocationStatus: getCancellationInvocation(preflight)?.status,
      ...cancellationActivationResponseFields(preflight),
    });
  }
}

/**
 * Reconcile one exact run after a read-only existence/scope preflight. The
 * mutable phase reacquires the store, takes local ownership when available,
 * and rechecks packaged app scope inside that fence before changing state.
 * @param {{runId: string, expectedAppId?: string, actor?: {kind: string, id: string}, requireLocalOwnership?: boolean, configuration?: ReturnType<typeof resolveExecutionLedgerStoreConfiguration>, applicationStateConfiguration?: ReturnType<typeof resolveApplicationStateStoreConfiguration>}} options - Exact recovery request.
 * @returns {Promise<{recovery: Record<string, any>, view: Record<string, any>} | null>} - Recovery and verified readback, or null.
 */
export async function recoverExecutionLedgerRun(options) {
  const actor = resolveRecoveryOperatorActor(options.actor);
  const configuration =
    options.configuration || resolveExecutionLedgerStoreConfiguration();
  if (
    options.requireLocalOwnership === true &&
    configuration.adapterName !== 'lmdb'
  ) {
    throw new Error(
      `Packaged recovery requires the LMDB control adapter until '${configuration.adapterName}' has a coordinator ownership contract.`,
    );
  }
  const preflight = await inspectExecutionLedgerRun({
    runId: options.runId,
    expectedAppId: options.expectedAppId,
    configuration,
  });
  if (!preflight) return null;

  // Refuse unsupported effect sets while every opened store is still
  // read-only. The same selection is repeated under local ownership below so
  // a concurrent transition cannot authorize work from this stale view.
  const preflightTarget = ['effect-successor', 'workflow'].includes(
    preflight.run.trigger?.kind,
  )
    ? undefined
    : getStoppedEffectRecoveryTarget(preflight);

  return await withExecutionLedger(
    async (unboundLedger, context) =>
      await withDirectOperatorMutationAuthority({
        appId: options.expectedAppId || preflight.run.appId,
        ledger: unboundLedger,
        context,
        handler: async (ledger, localOwner) => {
          const current = await ledger.rebuildRun(options.runId);
          if (!current) return null;
          assertExpectedApp(current, options.expectedAppId);
          if (current.run.trigger?.kind === 'effect-successor') {
            if (!localOwner || context.adapterName !== 'lmdb') {
              throw new Error(
                'Recovery of a managed-effect successor requires the held LMDB local-owner protocol.',
              );
            }
            const successorRecovery = await recoverManagedEffectSuccessorRun({
              ledger,
              runId: current.run.runId,
              actor,
            });
            if (!successorRecovery) return null;
            const view = await ledger.rebuildRun(options.runId);
            if (!view) return null;
            assertExpectedApp(view, options.expectedAppId);
            const invocation = getRecoverableInvocation(view);
            const mayExecute =
              successorRecovery.outcome.disposition === 'in-progress' &&
              view.run.status === RunStatus.RUNNING &&
              invocation?.status === InvocationStatus.RUNNABLE;
            return {
              recovery: {
                found: true,
                mayExecute,
                action:
                  successorRecovery.outcome.reused === false
                    ? MANAGED_EFFECT_SUCCESSOR_RECOVERY_ACTION
                    : ManualLedgerRecoveryAction.NONE,
                changed: successorRecovery.outcome.reused === false,
              },
              view,
            };
          }
          if (current.run.trigger?.kind === 'workflow') {
            const cursor = current.workflowCursor;
            const invocation = cursor
              ? current.invocations.find(
                  (/** @type {Record<string, any>} */ candidate) =>
                    candidate.invocationId === cursor.invocationId,
                )
              : undefined;
            if (!cursor) {
              throw new Error(
                'The recoverable workflow cursor is unavailable.',
              );
            }
            if (!invocation) {
              if (
                typeof cursor.timerId !== 'string' &&
                typeof cursor.signalWaitId !== 'string'
              ) {
                throw new Error(
                  'The workflow cursor has no recoverable activation identity.',
                );
              }
              return {
                recovery: {
                  found: true,
                  mayExecute: false,
                  action: WorkflowLedgerRecoveryAction.NONE,
                  changed: false,
                },
                view: current,
              };
            }
            const workflowRecovery = await recoverWorkflowLedgerActivity({
              ledger,
              runId: options.runId,
              invocationId: invocation.invocationId,
              actor,
            });
            const view = await ledger.rebuildRun(options.runId);
            if (!workflowRecovery.found || !view) return null;
            assertExpectedApp(view, options.expectedAppId);
            return { recovery: workflowRecovery, view };
          }
          const target = getStoppedEffectRecoveryTarget(current);
          if (target?.fingerprint !== preflightTarget?.fingerprint) {
            throw new Error(
              'The managed-effect recovery set changed before local ownership was acquired; retry from a fresh read-only preflight.',
            );
          }
          /** @type {Record<string, any> | undefined} */
          let applicationState;
          /** @type {Record<string, any> | undefined} */
          let recovery;
          /** @type {unknown} */
          let operationError;
          let operationFailed = false;

          try {
            /** @type {((input: {destinationEffectId: string, destination: Record<string, any>, identity: {runId: string, invocationId: string, effectId: string}, request: Record<string, any>}) => Promise<unknown>|unknown) | undefined} */
            let recoverOutcome;
            if (target?.hasStarted) {
              if (!localOwner || context.adapterName !== 'lmdb') {
                throw new Error(
                  'Recovery of STARTED managed effects requires the held LMDB local-owner protocol.',
                );
              }
              const applicationStateConfiguration =
                options.applicationStateConfiguration ||
                resolveApplicationStateStoreConfiguration();
              if (applicationStateConfiguration.adapterName !== 'lmdb') {
                throw new Error(
                  'Recovery of a STARTED application-state effect requires the LMDB application-state adapter.',
                );
              }
              assertApplicationStateStoreIsolation(
                applicationStateConfiguration,
                context,
              );
              applicationState = await openApplicationStateDB({
                configuration: applicationStateConfiguration,
                readOnly: true,
              });
              assertApplicationStateStoreIsolation(
                applicationState.context,
                context,
              );
              const catalog = await createBuiltinManagedEffectRecoveryCatalog({
                db: applicationState.db,
                appId: current.run.appId,
                adapterName: applicationState.context.adapterName,
                tableName: applicationState.context.tableName,
              });
              recoverOutcome = catalog.recoverOutcome;
            }

            if (target) {
              if (!localOwner || context.adapterName !== 'lmdb') {
                throw new Error(
                  'Recovery of managed effects requires the held LMDB local-owner protocol.',
                );
              }
              recovery = await recoverStoppedManagedEffectsAtOperatorBoundary({
                ledger,
                runId: current.run.runId,
                target,
                ...(recoverOutcome ? { recoverOutcome } : {}),
                actor,
              });
            } else {
              const invocation = getRecoverableInvocation(current);
              if (!invocation) {
                throw new Error(
                  'The recoverable execution-ledger invocation is unavailable.',
                );
              }
              recovery = await recoverManualLedgerActivity({
                ledger,
                runId: options.runId,
                invocationId: invocation.invocationId,
                actor,
              });
            }
          } catch (error) {
            operationFailed = true;
            operationError = error;
          }

          /** @type {unknown} */
          let closeError;
          let closeFailed = false;
          try {
            await applicationState?.close();
          } catch (error) {
            closeFailed = true;
            closeError = error;
          }
          if (operationFailed && closeFailed) {
            throw new AggregateError(
              [operationError, closeError],
              'Managed-effect recovery and application-state cleanup both failed.',
            );
          }
          if (operationFailed) throw operationError;
          if (closeFailed) throw closeError;
          if (!recovery) {
            throw new Error('Durable recovery returned no result.');
          }

          const view = await ledger.rebuildRun(options.runId);
          if (!recovery.found || !view) return null;
          assertExpectedApp(view, options.expectedAppId);
          return {
            recovery,
            view,
          };
        },
      }),
    { configuration },
  );
}

/**
 * A local, source-free handoff. No owner routing, inferred head, or automatic
 * rebase: the exact reviewed decision must still match under exclusive ownership.
 * @param {{runId: string, decision: Record<string, any>, expectedAppId?: string, actor?: {kind: string, id: string}, configuration?: ReturnType<typeof resolveExecutionLedgerStoreConfiguration>}} options - Operator request.
 * @returns {Promise<{applied: boolean, view: Record<string, any>}>} - Verified post-decision state.
 */
export async function retireUnknownExecutionLedgerRun(options) {
  const configuration =
    options.configuration || resolveExecutionLedgerStoreConfiguration();
  if (configuration.adapterName !== 'lmdb') {
    throw new Error(
      'Workflow retirement requires exclusive local LMDB ownership.',
    );
  }
  const actor = resolveRecoveryOperatorActor(options.actor);
  const runId = requireRunId(options.runId, 'retire-unknown');
  const decision = cloneBoundedJsonObject(
    options.decision,
    4096,
    'retirement decision',
  );
  if (decision.runId !== runId) {
    throw new Error('Retirement decision does not match the requested run.');
  }
  const preflight = await inspectExecutionLedgerRun({
    runId,
    expectedAppId: options.expectedAppId,
    configuration,
  });
  if (!preflight || preflight.run.trigger.kind !== 'workflow') {
    throw new Error('Retirement requires an existing workflow run.');
  }
  return await withExecutionLedger(
    async (unboundLedger, context) =>
      await withDirectOperatorMutationAuthority({
        appId: preflight.run.appId,
        ledger: unboundLedger,
        context,
        handler: async (ledger) => {
          const result = await ledger.retireUnknownWorkflowActivity({
            actor,
            decision,
          });
          const view = await ledger.rebuildRun(runId);
          if (!view || view.run.status !== RunStatus.RETIRED_UNKNOWN) {
            throw new Error(
              'Retirement could not be verified. Reuse the same decision.',
            );
          }
          assertExpectedApp(view, preflight.run.appId);
          return { applied: result.applied, view };
        },
      }),
    { configuration },
  );
}

/**
 * Reconcile one exact retained uncertain run using evidence supplied by the
 * operator. Like recovery, this is source-free and performs a fresh
 * read-only scope/existence preflight before it acquires the mutation fence.
 * It deliberately does not contact a live owner, retry against a new head,
 * or select a new attempt: the core transition validates the original
 * uncertainty fence and stable reconciliation receipt.
 * @param {{runId: string, reconciliationId: string, evidence: Record<string, any>, reason?: string, expectedAppId?: string, actor?: {kind: string, id: string}, requireLocalOwnership?: boolean, configuration?: ReturnType<typeof resolveExecutionLedgerStoreConfiguration>}} options - Exact evidence-backed reconciliation request.
 * @returns {Promise<{reconciliation: {reconciliationId?: string, changed: boolean}, view: Record<string, any>} | null>} - Reconciliation and verified redaction source, or null.
 */
export async function reconcileExecutionLedgerRun(options) {
  const configuration =
    options.configuration || resolveExecutionLedgerStoreConfiguration();
  if (
    options.requireLocalOwnership === true &&
    configuration.adapterName !== 'lmdb'
  ) {
    throw new Error(
      `Packaged reconciliation requires the LMDB control adapter until '${configuration.adapterName}' has a coordinator ownership contract.`,
    );
  }
  const reconciliationId = resolveReconciliationId(options.reconciliationId);
  const reason = createReconciliationReason(reconciliationId, options.reason);
  const actor = resolveRecoveryOperatorActor(options.actor);
  if (
    !options.evidence ||
    typeof options.evidence !== 'object' ||
    Array.isArray(options.evidence)
  ) {
    throw new TypeError(
      'reconcileExecutionLedgerRun.evidence must be a JSON object.',
    );
  }
  const evidence = cloneBoundedJsonObject(
    options.evidence,
    EXECUTION_LEDGER_RECONCILIATION_EVIDENCE_FILE_MAX_BYTES,
    'reconcileExecutionLedgerRun.evidence',
  );
  const preflight = await inspectExecutionLedgerRun({
    runId: options.runId,
    expectedAppId: options.expectedAppId,
    configuration,
  });
  if (!preflight) return null;

  return await withExecutionLedger(
    async (unboundLedger, context) =>
      await withDirectOperatorMutationAuthority({
        appId: options.expectedAppId || preflight.run.appId,
        ledger: unboundLedger,
        context,
        handler: async (ledger) => {
          const current = await ledger.rebuildRun(options.runId);
          if (!current) return null;
          assertExpectedApp(current, options.expectedAppId);
          if (current.run.trigger?.kind === 'workflow') {
            const authority = getWorkflowReconciliationAuthority(
              current,
              reconciliationId,
            );
            const result =
              await ledger.reconcileUncertainWorkflowActivityAttempt({
                runId: options.runId,
                invocationId: authority.invocation.invocationId,
                cursor: workflowCursorGuard(authority.cursor),
                attemptId: authority.attempt.attemptId,
                fencingToken: authority.attempt.fencingToken,
                generation: authority.attempt.generation,
                coordinatorEpoch: authority.attempt.coordinatorEpoch,
                expectedVersion: authority.expectedVersion,
                uncertaintyEventId: authority.uncertaintyEvent.event_id,
                uncertaintySequence: authority.uncertaintyEvent.sequence,
                transitionId: authority.transitionId,
                reconciliationId,
                reason,
                evidence,
                actor,
              });
            const view = await ledger.rebuildRun(options.runId);
            if (!view) {
              throw new Error(
                `Workflow reconciliation committed without a verified readback: ${options.runId}`,
              );
            }
            assertExpectedApp(view, options.expectedAppId);
            return {
              reconciliation: {
                reconciliationId,
                changed: result.applied,
              },
              view,
            };
          }
          const invocation = getRecoverableInvocation(current);
          if (!invocation) {
            throw new Error(
              'The reconcilable execution-ledger invocation is unavailable.',
            );
          }
          const reconciliation = await reconcileManualLedgerActivity({
            ledger,
            runId: options.runId,
            invocationId: invocation.invocationId,
            reconciliationId,
            evidence,
            reason,
            actor,
          });
          if (!reconciliation.found || !reconciliation.view) return null;
          assertExpectedApp(reconciliation.view, options.expectedAppId);
          return { reconciliation, view: reconciliation.view };
        },
      }),
    { configuration },
  );
}

/**
 * Permanently reconcile one retained uncertain built-in managed effect. The
 * destination is resolved first under the same held local mutation owner; a
 * crash before the ledger append leaves a replayable receipt or not-applied
 * resolution rather than an unfenced read-time absence claim.
 * @param {{runId: string, effectId: string, reconciliationId: string, reason?: string, expectedAppId?: string, actor?: {kind: string, id: string}, requireLocalOwnership?: boolean, configuration?: ReturnType<typeof resolveExecutionLedgerStoreConfiguration>, applicationStateConfiguration?: ReturnType<typeof resolveApplicationStateStoreConfiguration>}} options - Exact destination-backed reconciliation request.
 * @returns {Promise<{reconciliation: {reconciliationId: string, effectId: string, status: string, changed: boolean}, view: Record<string, any>} | null>} - Redacted metadata and verified readback, or null.
 */
export async function reconcileExecutionLedgerEffect(options) {
  const configuration =
    options.configuration || resolveExecutionLedgerStoreConfiguration();
  if (
    options.requireLocalOwnership === true &&
    configuration.adapterName !== 'lmdb'
  ) {
    throw new Error(
      `Packaged effect reconciliation requires the LMDB control adapter until '${configuration.adapterName}' has a coordinator ownership contract.`,
    );
  }
  const effectId = requireEffectId(options.effectId);
  const reconciliationId = resolveEffectReconciliationId(
    options.reconciliationId,
  );
  const actor = resolveRecoveryOperatorActor(options.actor);
  const reason = createReconciliationReason(
    reconciliationId,
    options.reason,
    'operator-managed-effect-reconciliation',
    'reconcile-effect',
  );
  const preflight = await inspectExecutionLedgerRun({
    runId: options.runId,
    expectedAppId: options.expectedAppId,
    configuration,
  });
  if (!preflight) return null;
  getUncertainEffectReconciliationTarget(
    preflight,
    effectId,
    reconciliationId,
    actor,
    reason,
  );

  return await withExecutionLedger(
    async (unboundLedger, context) =>
      await withDirectOperatorMutationAuthority({
        appId: options.expectedAppId || preflight.run.appId,
        ledger: unboundLedger,
        context,
        handler: async (ledger, localOwner) => {
          const current = await ledger.rebuildRun(options.runId);
          if (!current) return null;
          assertExpectedApp(current, options.expectedAppId);
          const target = getUncertainEffectReconciliationTarget(
            current,
            effectId,
            reconciliationId,
            actor,
            reason,
          );
          if (!localOwner || context.adapterName !== 'lmdb') {
            throw new Error(
              'Application-state effect reconciliation requires the held LMDB local-owner protocol.',
            );
          }
          if (target.reconciled) {
            return {
              reconciliation: {
                reconciliationId,
                effectId: target.effect.effectId,
                status: target.effect.status,
                changed: false,
              },
              view: current,
            };
          }
          const applicationStateConfiguration =
            options.applicationStateConfiguration ||
            resolveApplicationStateStoreConfiguration();
          if (applicationStateConfiguration.adapterName !== 'lmdb') {
            throw new Error(
              'Application-state effect reconciliation requires the LMDB application-state adapter.',
            );
          }
          assertApplicationStateStoreIsolation(
            applicationStateConfiguration,
            context,
          );

          /** @type {Record<string, any> | undefined} */
          let applicationState;
          /** @type {Record<string, any> | null | undefined} */
          let reconciliation;
          /** @type {unknown} */
          let operationError;
          let operationFailed = false;
          try {
            const coordinatorAuthority =
              await resolveApplicationStateCoordinatorAuthority({
                ledger,
                appId: current.run.appId,
                controlContext: context,
              });
            const writeBinding = await resolveApplicationStateWriteBinding({
              appId: current.run.appId,
              controlContext: context,
              applicationStateContext: applicationStateConfiguration,
              expectedStoreId: target.effect.destination.configuration.storeId,
            });
            if (!writeBinding) {
              throw new Error(
                'Application-state reconciliation write binding is unavailable.',
              );
            }
            await preflightApplicationStateStoreIdentity({
              configuration: applicationStateConfiguration,
              controlContext: context,
              expectedStoreId: writeBinding.expectedStoreId,
              ...(writeBinding.destinationAuthorityFloor === undefined
                ? {}
                : {
                    appId: current.run.appId,
                    coordinatorAuthority,
                    destinationAuthorityFloor:
                      writeBinding.destinationAuthorityFloor,
                  }),
            });
            await withApplicationStateDB(
              async (db, readOnlyContext) => {
                assertApplicationStateStoreIsolation(readOnlyContext, context);
                const catalog =
                  await createBuiltinManagedEffectReconciliationCatalog({
                    db,
                    appId: current.run.appId,
                    adapterName: readOnlyContext.adapterName,
                    tableName: readOnlyContext.tableName,
                  });
                if (
                  !hasSameCanonicalJson(
                    catalog.destination,
                    target.effect.destination,
                  )
                ) {
                  throw new Error(
                    'Application-state reconciliation store does not match the retained destination.',
                  );
                }
              },
              {
                configuration: applicationStateConfiguration,
                readOnly: true,
              },
            );
            applicationState = await openApplicationStateDB({
              configuration: applicationStateConfiguration,
              readOnly: false,
            });
            assertApplicationStateStoreIsolation(
              applicationState.context,
              context,
            );
            const catalog =
              await createBuiltinManagedEffectReconciliationCatalog({
                db: applicationState.db,
                appId: current.run.appId,
                adapterName: applicationState.context.adapterName,
                tableName: applicationState.context.tableName,
                coordinatorAuthority,
                expectedStoreId: writeBinding.expectedStoreId,
                ...(writeBinding.destinationAuthorityFloor === undefined
                  ? {}
                  : {
                      destinationAuthorityFloor:
                        writeBinding.destinationAuthorityFloor,
                    }),
              });
            reconciliation =
              await reconcileUncertainManagedEffectAtOperatorBoundary({
                ledger,
                runId: options.runId,
                effectId,
                reconciliationId,
                reconcileEffect: catalog.reconcileEffect,
                actor,
                reason,
              });
          } catch (error) {
            operationFailed = true;
            operationError = error;
          }

          /** @type {unknown} */
          let closeError;
          let closeFailed = false;
          try {
            await applicationState?.close();
          } catch (error) {
            closeFailed = true;
            closeError = error;
          }
          if (operationFailed && closeFailed) {
            throw new AggregateError(
              [operationError, closeError],
              'Effect reconciliation and application-state cleanup both failed.',
            );
          }
          if (operationFailed) throw operationError;
          if (closeFailed) throw closeError;
          if (!reconciliation) {
            throw new Error(
              'Managed-effect reconciliation returned no result.',
            );
          }
          return {
            reconciliation: {
              reconciliationId: reconciliation.reconciliationId,
              effectId: reconciliation.effectId,
              status: reconciliation.status,
              changed: reconciliation.changed,
            },
            view: reconciliation.view,
          };
        },
      }),
    { configuration },
  );
}

/**
 * @param {{handoff: Record<string, any>, execution: Record<string, any>, sourceView: Record<string, any>, targetView: Record<string, any>}} input - Verified successor readbacks.
 * @returns {{successor: {successorId: string, intent: string, authorizationApplied: boolean, sourceEffectId: string, targetEffectId: string, targetDisposition: 'completed'|'failed'|'blocked'|'in-progress'}, sourceView: Record<string, any>, targetView: Record<string, any>}} - Safe internal operator result.
 */
function createManagedEffectSuccessorResult(input) {
  const targetDisposition = input.execution.outcome?.disposition;
  if (
    targetDisposition !== 'completed' &&
    targetDisposition !== 'failed' &&
    targetDisposition !== 'blocked' &&
    targetDisposition !== 'in-progress'
  ) {
    throw new Error(
      'Managed-effect successor execution returned an unsupported target disposition.',
    );
  }
  return {
    successor: {
      successorId: input.handoff.authorization.successorId,
      intent: input.handoff.authorization.intent,
      authorizationApplied: input.handoff.applied,
      sourceEffectId: input.handoff.authorization.source.effectId,
      targetEffectId: input.handoff.authorization.target.effectId,
      targetDisposition,
    },
    sourceView: input.sourceView,
    targetView: input.targetView,
  };
}

/**
 * Authorize and execute the initial finite managed-effect successor policy.
 * The source application handler is never loaded: after proving local owner
 * exclusion and the exact retained application-state destination, the ledger
 * atomically creates a causally linked effect-only run and a framework-owned
 * handler executes that run against the already-open catalog.
 * @param {{runId: string, effectId: string, successorId: string, reason?: string, expectedAppId?: string, actor?: {kind: string, id: string}, configuration?: ReturnType<typeof resolveExecutionLedgerStoreConfiguration>, applicationStateConfiguration?: ReturnType<typeof resolveApplicationStateStoreConfiguration>}} options - Exact successor retry request.
 * @returns {Promise<{successor: {successorId: string, intent: string, authorizationApplied: boolean, sourceEffectId: string, targetEffectId: string, targetDisposition: 'completed'|'failed'|'blocked'|'in-progress'}, sourceView: Record<string, any>, targetView: Record<string, any>} | null>} - Safe successor metadata and verified readbacks, or null.
 */
export async function retryExecutionLedgerEffect(options) {
  const configuration =
    options.configuration || resolveExecutionLedgerStoreConfiguration();
  if (configuration.adapterName !== 'lmdb') {
    throw new Error(
      `Managed-effect successor retry requires the LMDB local-owner protocol until '${configuration.adapterName}' has a coordinator ownership contract.`,
    );
  }
  const effectId = requireSuccessorEffectId(options.effectId);
  const successorId = requireSuccessorId(options.successorId);
  const actor = resolveRecoveryOperatorActor(options.actor);
  const reason = createManagedEffectSuccessorReason(
    successorId,
    options.reason,
  );
  const preflight = await inspectExecutionLedgerRun({
    runId: options.runId,
    expectedAppId: options.expectedAppId,
    configuration,
  });
  if (!preflight) return null;
  getManagedEffectSuccessorRetryTarget(preflight, effectId);

  return await withExecutionLedger(
    async (unboundLedger, context) =>
      await withDirectOperatorMutationAuthority({
        appId: options.expectedAppId || preflight.run.appId,
        ledger: unboundLedger,
        context,
        handler: async (ledger, localOwner) => {
          if (!localOwner || context.adapterName !== 'lmdb') {
            throw new Error(
              'Managed-effect successor retry requires the held LMDB local-owner protocol.',
            );
          }
          const current = await ledger.rebuildRun(options.runId);
          if (!current) return null;
          assertExpectedApp(current, options.expectedAppId);
          const retryTarget = getManagedEffectSuccessorRetryTarget(
            current,
            effectId,
          );

          const retainedAuthorization = current.events.find(
            (/** @type {Record<string, any>} */ event) =>
              event.type === 'effect-successor-authorized' &&
              event.payload?.authorization?.successorId === successorId,
          );
          if (retainedAuthorization) {
            const handoff = await ledger.authorizeManagedEffectSuccessorRetry({
              sourceRunId: current.run.runId,
              sourceEffectId: effectId,
              successorId,
              reason,
              actor,
            });
            const retainedTarget = await ledger.rebuildRun(
              handoff.authorization.target.runId,
            );
            const retainedInvocation = retainedTarget?.invocations.find(
              (/** @type {Record<string, any>} */ invocation) =>
                invocation.invocationId ===
                handoff.authorization.target.invocationId,
            );
            if (!retainedTarget || !retainedInvocation) {
              throw new Error(
                'Retained managed-effect successor target is unavailable.',
              );
            }
            if (
              retainedTarget.run.status !== RunStatus.RUNNING ||
              retainedInvocation.status !== InvocationStatus.RUNNABLE
            ) {
              const execution = await executeManagedEffectSuccessorRun({
                ledger,
                authorization: handoff.authorization,
                request: handoff.request,
                actor,
              });
              const sourceView = await ledger.rebuildRun(current.run.runId);
              const targetView = await ledger.rebuildRun(
                handoff.authorization.target.runId,
              );
              if (!sourceView || !targetView) {
                throw new Error(
                  'Retained managed-effect successor readback is unavailable.',
                );
              }
              return createManagedEffectSuccessorResult({
                handoff,
                execution,
                sourceView,
                targetView,
              });
            }
          }

          const applicationStateConfiguration =
            options.applicationStateConfiguration ||
            resolveApplicationStateStoreConfiguration();
          if (applicationStateConfiguration.adapterName !== 'lmdb') {
            throw new Error(
              'Managed-effect successor retry requires the LMDB application-state adapter.',
            );
          }
          assertApplicationStateStoreIsolation(
            applicationStateConfiguration,
            context,
          );

          const coordinatorAuthority =
            await resolveApplicationStateCoordinatorAuthority({
              ledger,
              appId: current.run.appId,
              controlContext: context,
            });
          const writeBinding = await resolveApplicationStateWriteBinding({
            appId: current.run.appId,
            controlContext: context,
            applicationStateContext: applicationStateConfiguration,
            expectedStoreId:
              retryTarget.effect.destination.configuration.storeId,
          });
          if (!writeBinding) {
            throw new Error(
              'Managed-effect successor write binding is unavailable.',
            );
          }
          await preflightApplicationStateStoreIdentity({
            configuration: applicationStateConfiguration,
            controlContext: context,
            expectedStoreId: writeBinding.expectedStoreId,
            ...(writeBinding.destinationAuthorityFloor === undefined
              ? {}
              : {
                  appId: current.run.appId,
                  coordinatorAuthority,
                  destinationAuthorityFloor:
                    writeBinding.destinationAuthorityFloor,
                }),
          });

          // A wrong or absent local volume must fail without materializing a
          // replacement store. The executable catalog is opened only after
          // this existing-identity probe proves the retained destination.
          await withApplicationStateDB(
            async (db, readOnlyContext) => {
              assertApplicationStateStoreIsolation(readOnlyContext, context);
              const readOnlyCatalog =
                await createBuiltinManagedEffectRecoveryCatalog({
                  db,
                  appId: current.run.appId,
                  adapterName: readOnlyContext.adapterName,
                  tableName: readOnlyContext.tableName,
                });
              const target = getManagedEffectSuccessorRetryTarget(
                current,
                effectId,
              );
              if (
                !hasSameCanonicalJson(
                  readOnlyCatalog.destination,
                  target.effect.destination,
                )
              ) {
                throw new Error(
                  'The configured application-state store does not match the retained retry destination.',
                );
              }
            },
            {
              configuration: applicationStateConfiguration,
              readOnly: true,
            },
          );

          const applicationState = await openApplicationStateDB({
            configuration: applicationStateConfiguration,
            readOnly: false,
          });
          /** @type {{successor: {successorId: string, intent: string, authorizationApplied: boolean, sourceEffectId: string, targetEffectId: string, targetDisposition: 'completed'|'failed'|'blocked'|'in-progress'}, sourceView: Record<string, any>, targetView: Record<string, any>} | null | undefined} */
          let result;
          /** @type {unknown} */
          let operationError;
          let operationFailed = false;
          try {
            assertApplicationStateStoreIsolation(
              applicationState.context,
              context,
            );
            const catalog = await createBuiltinManagedEffectCatalog({
              db: applicationState.db,
              appId: current.run.appId,
              adapterName: applicationState.context.adapterName,
              tableName: applicationState.context.tableName,
              coordinatorAuthority,
              expectedStoreId: writeBinding.expectedStoreId,
              ...(writeBinding.destinationAuthorityFloor === undefined
                ? {}
                : {
                    destinationAuthorityFloor:
                      writeBinding.destinationAuthorityFloor,
                  }),
            });
            await assertManagedEffectSuccessorCatalogPreflight({
              ledger,
              view: current,
              effectId,
              catalog,
            });
            const handoff = await ledger.authorizeManagedEffectSuccessorRetry({
              sourceRunId: current.run.runId,
              sourceEffectId: effectId,
              successorId,
              reason,
              actor,
            });
            const execution = await executeManagedEffectSuccessorRun({
              ledger,
              authorization: handoff.authorization,
              request: handoff.request,
              catalog,
              actor,
            });
            const sourceView = await ledger.rebuildRun(current.run.runId);
            const targetView = await ledger.rebuildRun(
              handoff.authorization.target.runId,
            );
            if (!sourceView || !targetView) {
              throw new Error(
                'Managed-effect successor execution committed without verified source and target readbacks.',
              );
            }
            result = createManagedEffectSuccessorResult({
              handoff,
              execution,
              sourceView,
              targetView,
            });
          } catch (error) {
            operationFailed = true;
            operationError = error;
          }

          /** @type {unknown} */
          let closeError;
          let closeFailed = false;
          try {
            await applicationState.close();
          } catch (error) {
            closeFailed = true;
            closeError = error;
          }
          if (operationFailed && closeFailed) {
            throw new AggregateError(
              [operationError, closeError],
              'Managed-effect successor retry and application-state cleanup both failed.',
            );
          }
          if (operationFailed) throw operationError;
          if (closeFailed) throw closeError;
          return result || null;
        },
      }),
    { configuration },
  );
}

/**
 * @param {string | Record<string, any>} action - Named recovery action or combined managed-effect recovery.
 * @returns {string} - Human-readable completed recovery message.
 */
function recoveryMessage(action) {
  if (typeof action === 'object' && Array.isArray(action?.managedEffects)) {
    const counts = action.managedEffects.reduce(
      (summary, effect) => {
        if (effect.action === 'cancelled-before-start') summary.cancelled += 1;
        if (effect.action === 'outcome-recovered') summary.recovered += 1;
        if (effect.action === 'outcome-uncertain') summary.uncertain += 1;
        return summary;
      },
      { cancelled: 0, recovered: 0, uncertain: 0 },
    );
    return `Settled ${action.managedEffects.length} managed effects atomically after runner exclusion (${counts.cancelled} cancelled before start, ${counts.recovered} recovered from permanent receipts, ${counts.uncertain} uncertain without receipts) and blocked the stopped attempt. No activity code was dispatched.`;
  }
  const recoveryAction =
    typeof action === 'object' && action ? action.action : action;
  if (recoveryAction === 'released-unstarted-claim') {
    return 'Released an unstarted claim. This command did not dispatch an activity.';
  }
  if (recoveryAction === 'marked-started-uncertain') {
    return 'Marked a begun attempt uncertain. This command did not dispatch an activity.';
  }
  if (recoveryAction === MANAGED_EFFECT_SUCCESSOR_RECOVERY_ACTION) {
    return 'Marked a started effect-only successor uncertain. This command did not dispatch the effect again; reconcile its destination before authorizing any later successor.';
  }
  return 'Verified durable recovery state. No recovery transition was needed.';
}

/**
 * @param {{reconciliationId?: string, changed: boolean}} reconciliation - Safe reconciliation result.
 * @returns {string} - Human-readable completed reconciliation message.
 */
function reconciliationMessage(reconciliation) {
  if (reconciliation.changed) {
    return `Reconciliation ${reconciliation.reconciliationId} was durably applied from verified evidence.`;
  }
  return `Reconciliation ${reconciliation.reconciliationId} was already durably applied.`;
}

/**
 * @param {{reconciliationId: string, effectId: string, status: string, changed: boolean}} reconciliation - Safe effect reconciliation result.
 * @returns {string} - Human-readable destination-backed result.
 */
function effectReconciliationMessage(reconciliation) {
  if (reconciliation.changed) {
    return `Managed effect ${reconciliation.effectId} was durably reconciled as ${reconciliation.status} by ${reconciliation.reconciliationId}. The abandoned activity attempt remains blocked.`;
  }
  return `Managed-effect reconciliation ${reconciliation.reconciliationId} was already durable with status ${reconciliation.status}. The abandoned activity attempt remains blocked.`;
}

/**
 * @param {{successorId: string, authorizationApplied: boolean, sourceEffectId: string, targetEffectId: string, targetDisposition: string}} successor - Safe successor result.
 * @returns {string} - Human-readable completed effect-only retry result.
 */
function effectSuccessorMessage(successor) {
  const authorization = successor.authorizationApplied
    ? `Managed effect ${successor.sourceEffectId} authorized successor ${successor.successorId}`
    : `Managed-effect successor ${successor.successorId} was already authorized`;
  return `${authorization}; framework-owned effect ${successor.targetEffectId} completed durably. The abandoned source activity remains blocked.`;
}

/**
 * Describe a safe non-completed target without implying that this command can
 * recover or redispatch a claimed successor attempt.
 * @param {{successorId: string, targetEffectId: string, targetDisposition: string}} successor - Safe successor result.
 * @param {Record<string, any>} targetView - Verified target run.
 * @returns {Error} - Public non-completed outcome.
 */
function effectSuccessorOutcomeError(successor, targetView) {
  if (successor.targetDisposition === 'failed') {
    return new Error(
      `Managed-effect successor ${successor.successorId} finished ${targetView.run.status}. Terminal details remain private durable evidence.`,
    );
  }
  if (successor.targetDisposition === 'blocked') {
    return new Error(
      `Managed-effect successor ${successor.successorId} is BLOCKED. This command did not recover or redispatch its uncertain target; inspect target run ${targetView.run.runId} before a separate recovery decision.`,
    );
  }
  return new Error(
    `Managed-effect successor ${successor.successorId} is already in progress. This command did not steal or recover target run ${targetView.run.runId}.`,
  );
}

/**
 * Keep destination identifiers, physical store identity, retained evidence,
 * and private operator prose out of the public command failure channel. The
 * programmatic boundary still throws the original error to trusted callers.
 * @param {unknown} _error - Private reconciliation failure.
 * @returns {Error} - Stable public failure without private details.
 */
export function redactExecutionLedgerEffectReconciliationError(_error) {
  return new Error(
    'Managed-effect reconciliation could not report a safe result. No destination details are shown; retry with the same reconciliation ID after inspecting trusted local diagnostics.',
  );
}

/**
 * Keep source requests, destination identity, private reason prose, and both
 * attempts' fencing details out of the public retry failure channel.
 * @param {unknown} _error - Private successor failure.
 * @returns {Error} - Stable public failure.
 */
export function redactExecutionLedgerEffectSuccessorError(_error) {
  return new Error(
    'Managed-effect successor retry could not report a safe result. No request or destination details are shown; retry with the same successor ID after inspecting trusted local diagnostics.',
  );
}

/**
 * @param {ReturnType<typeof createCancellationOperatorResponse>} response - Safe cancellation response.
 * @returns {boolean} - Whether a cancellation request was accepted and routed to the live attempt.
 */
function isDeliveredCancellation(response) {
  return (
    response.outcome === OwnerCancellationOutcome.CANCELLATION_REQUESTED &&
    response.delivery === 'started'
  );
}

/**
 * @param {ReturnType<typeof createCancellationOperatorResponse>} response - Safe cancellation response.
 * @returns {boolean} - Whether the command could not establish durable owner delivery.
 */
function isUndeliveredCancellation(response) {
  return (
    response.outcome === OwnerCancellationOutcome.OWNER_NOT_READY ||
    response.outcome === OwnerCancellationOutcome.OWNER_MOVED ||
    response.outcome === OwnerCancellationOutcome.OWNER_UNREACHABLE ||
    response.outcome === OwnerCancellationOutcome.AUTH_FAILED ||
    response.outcome === OwnerCancellationOutcome.REQUEST_UNAVAILABLE
  );
}

/**
 * @param {ReturnType<typeof createCancellationOperatorResponse>} response - Safe cancellation response.
 * @returns {string} - Human-readable safe outcome message.
 */
function cancellationMessage(response) {
  if (response.delivery === 'unconfirmed') {
    return response.outcome === OwnerCancellationOutcome.CANCELLATION_REQUESTED
      ? 'Cancellation is durably recorded; delivery to the active attempt is unconfirmed. Inspect the run.'
      : 'Cancellation delivery is unconfirmed. Inspect the run and reuse the same request ID if retrying.';
  }
  if (isDeliveredCancellation(response)) {
    return `Cancellation request ${response.requestId} was durably accepted and delivery to the active attempt began.`;
  }
  if (
    response.outcome === OwnerCancellationOutcome.CANCELLATION_REQUESTED &&
    response.delivery === 'not-required'
  ) {
    if (response.runStatus === RunStatus.RETIRED_UNKNOWN) {
      return 'The cancellation request was recorded before retirement. The run outcome remains unknown.';
    }
    return 'The cancellation request is durably recorded; no physical attempt delivery is required.';
  }
  if (response.outcome === OwnerCancellationOutcome.CANCELLATION_REQUESTED) {
    return 'Cancellation is durably recorded; this command did not start signal delivery.';
  }
  if (response.outcome === OwnerCancellationOutcome.TERMINAL_AUTHORITATIVE) {
    return 'The durable run already has an authoritative terminal outcome; no cancellation was delivered.';
  }
  if (response.outcome === OwnerCancellationOutcome.OUTCOME_UNCERTAIN) {
    if (response.runStatus === RunStatus.RETIRED_UNKNOWN) {
      return 'The run was retired with an unknown outcome. Cancellation cannot supply the missing result.';
    }
    return 'The durable run is already uncertain and remains blocked; cancellation cannot select an outcome.';
  }
  if (response.outcome === OwnerCancellationOutcome.OWNER_NOT_READY) {
    return 'The current local owner is not ready to accept this run; no cancellation was delivered.';
  }
  if (response.outcome === OwnerCancellationOutcome.OWNER_MOVED) {
    return 'The observed local owner changed before this command could reach it; no cancellation was delivered.';
  }
  if (response.outcome === OwnerCancellationOutcome.AUTH_FAILED) {
    return 'The current local owner rejected this command authentication; no cancellation was delivered.';
  }
  if (response.outcome === OwnerCancellationOutcome.REQUEST_UNAVAILABLE) {
    return 'The current local owner could not process this command; no cancellation was delivered.';
  }
  return 'No eligible current local owner could be reached; no cancellation was delivered.';
}

/**
 * @typedef ExecutionLedgerOperatorOutput
 * @property {(value: Record<string, any>) => void} json - Write JSON.
 * @property {(rows: Record<string, any>[]) => void} table - Write table rows.
 * @property {(message: string) => void} success - Write success text.
 * @property {(error: unknown) => void} failure - Write failure text.
 */

/**
 * @param {Partial<ExecutionLedgerOperatorOutput> | undefined} provided - Optional output hooks.
 * @returns {ExecutionLedgerOperatorOutput} - Complete output adapter.
 */
function resolveOutput(provided) {
  return {
    json:
      provided?.json ||
      ((value) => {
        console.log(JSON.stringify(value));
      }),
    table: provided?.table || ((rows) => console.table(rows)),
    success:
      provided?.success ||
      ((message) => {
        console.log('OK', message);
      }),
    failure:
      provided?.failure ||
      ((error) => {
        const message = error instanceof Error ? error.message : String(error);
        console.error(message);
      }),
  };
}

/**
 * @typedef CreateExecutionLedgerOperatorCommandsOptions
 * @property {() => Promise<{appId: string, revisionId?: string}>} [resolveExpectedIdentity] - Lazy packaged artifact authority.
 * @property {boolean} [requireLocalOwnership] - Require the current LMDB ownership protocol for recovery.
 * @property {(evidenceFile: string) => Promise<Record<string, any>>} [readReconciliationEvidenceFile] - Bounded evidence-reader seam for tests or hosts.
 * @property {typeof retryExecutionLedgerEffect} [retryEffect] - Successor boundary seam for tests or hosts.
 * @property {Partial<ExecutionLedgerOperatorOutput>} [output] - Test or host output hooks.
 */

/**
 * Create fresh exact-run leaf commands. Source and packaged parents must never
 * share Commander instances because addCommand reparents its child.
 * @param {CreateExecutionLedgerOperatorCommandsOptions} [options] - Host behavior.
 * @returns {{inspectCommand: Command, recoverCommand: Command, retireUnknownCommand: Command, reconcileCommand: Command, reconcileEffectCommand: Command, retryEffectCommand: Command, cancelCommand: Command}} - Fresh commands.
 */
export function createExecutionLedgerOperatorCommands(options = {}) {
  const output = resolveOutput(options.output);
  const readReconciliationEvidenceFile =
    options.readReconciliationEvidenceFile ||
    readExecutionLedgerReconciliationEvidenceFile;
  const retryEffect = options.retryEffect || retryExecutionLedgerEffect;

  const resolveIdentity = async () =>
    normalizeExpectedIdentity(
      options.resolveExpectedIdentity
        ? await options.resolveExpectedIdentity()
        : undefined,
    );

  const inspectCommand = new Command('inspect')
    .description('Inspect one verified durable ledger run by persisted run ID')
    .option('--run-id <runId>', 'Persisted execution-ledger run ID')
    .option('--timing', 'Separate queue, dispatch and execution time')
    .option('--json', 'Write a redacted machine-readable inspection view')
    .action(async (commandOptions) => {
      try {
        const runId = requireRunId(commandOptions.runId, 'inspect');
        const identity = await resolveIdentity();
        const view = await inspectExecutionLedgerRun({
          runId,
          expectedAppId: identity?.appId,
        });
        if (!view) {
          throw new Error(`No durable execution-ledger run exists: ${runId}`);
        }
        const report = createExecutionLedgerOperatorView(view);
        const timing = commandOptions.timing && describeRunTiming(report);
        if (commandOptions.json === true) {
          output.json(timing ? { ...report, timing } : report);
          return;
        }
        output.table(formatExecutionLedgerOperatorRows(view));
        if (timing) output.table(formatRunTimingRows(timing));
        output.success(
          `Verified durable run ${view.run.runId} with ${view.events.length} ledger events.`,
        );
      } catch (error) {
        output.failure(error);
        process.exitCode = 1;
      }
    });

  const recoverCommand = new Command('recover')
    .description('Reconcile one durable ledger run without loading app source')
    .option('--run-id <runId>', 'Persisted execution-ledger run ID')
    .option(
      '--confirm-runner-stopped',
      'Confirm that every prior runner for this run has stopped',
    )
    .option('--json', 'Write a redacted machine-readable recovery view')
    .action(async (commandOptions) => {
      try {
        const runId = requireRunId(commandOptions.runId, 'recover');
        if (commandOptions.confirmRunnerStopped !== true) {
          throw new Error(
            'recover requires --confirm-runner-stopped before it can change durable state.',
          );
        }
        const identity = await resolveIdentity();
        const result = await recoverExecutionLedgerRun({
          runId,
          expectedAppId: identity?.appId,
          requireLocalOwnership: options.requireLocalOwnership === true,
          ...(identity?.revisionId
            ? {
                actor: {
                  kind: 'packaged-operator',
                  id: identity.revisionId,
                },
              }
            : {}),
        });
        if (!result) {
          throw new Error(
            `No durable execution-ledger run exists; recovery refuses to create work: ${runId}`,
          );
        }
        if (commandOptions.json === true) {
          output.json(
            createExecutionLedgerRecoveryOperatorView(
              /** @type {{action: string, changed: boolean}} */ (
                result.recovery
              ),
              result.view,
            ),
          );
          return;
        }
        output.table(formatExecutionLedgerOperatorRows(result.view));
        output.success(recoveryMessage(result.recovery));
      } catch (error) {
        output.failure(error);
        process.exitCode = 1;
      }
    });

  const retireUnknownCommand = new Command('retire-unknown')
    .description(
      'End scheduling for an uncertain workflow without declaring its outcome',
    )
    .option('--run-id <runId>', 'Exact inspected workflow run ID')
    .option('--decision-file <path>', 'Private JSON decision from the operator')
    .option(
      '--confirm-runner-stopped',
      'Confirm every prior runner has stopped',
    )
    .option(
      '--confirm-helpers-stopped',
      'Confirm all writing descendants have stopped',
    )
    .option(
      '--confirm-no-transcript',
      'Confirm no verified transcript is available',
    )
    .option('--json', 'Write a redacted machine-readable retirement view')
    .action(async (commandOptions) => {
      try {
        const runId = requireRunId(commandOptions.runId, 'retire-unknown');
        if (
          commandOptions.confirmRunnerStopped !== true ||
          commandOptions.confirmHelpersStopped !== true ||
          commandOptions.confirmNoTranscript !== true ||
          !commandOptions.decisionFile
        ) {
          throw new Error(
            'retire-unknown requires --decision-file, --confirm-runner-stopped, --confirm-helpers-stopped and --confirm-no-transcript.',
          );
        }
        const identity = await resolveIdentity();
        let decision;
        try {
          const record = await readOperatorJsonObjectFile(
            commandOptions.decisionFile,
            'retirement decision',
            { privateFile: true },
          );
          if (
            Object.keys(record).some((key) =>
              ['runnerStopped', 'helpersStopped', 'noTranscript'].includes(key),
            )
          ) {
            throw new Error(
              'Confirmations must be supplied on the command line.',
            );
          }
          decision = normalizeWorkflowRetirement({
            ...record,
            runnerStopped: true,
            helpersStopped: true,
            noTranscript: true,
          });
        } catch {
          throw new Error(
            'retire-unknown requires a private mode 0600 JSON decision file without confirmation flags.',
          );
        }
        const result = await retireUnknownExecutionLedgerRun({
          runId,
          decision,
          expectedAppId: identity?.appId,
          ...(identity?.revisionId
            ? { actor: { kind: 'packaged-operator', id: identity.revisionId } }
            : {}),
        });
        if (commandOptions.json === true) {
          output.json({
            applied: result.applied,
            view: createExecutionLedgerOperatorView(result.view),
          });
          return;
        }
        output.table(formatExecutionLedgerOperatorRows(result.view));
        output.success(
          'Scheduling retired. The physical outcome remains unknown.',
        );
      } catch (error) {
        output.failure(error);
        process.exitCode = 1;
      }
    });

  const reconcileCommand = new Command('reconcile')
    .description(
      'Resolve one blocked uncertain ledger run from a verified host transcript without loading app source',
    )
    .option('--run-id <runId>', 'Persisted execution-ledger run ID')
    .requiredOption(
      '--reconciliation-id <reconciliationId>',
      'Required stable reconciliation ID; reuse it when retrying a lost response',
    )
    .requiredOption(
      '--evidence-file <path>',
      'Required bounded JSON host transcript file; its contents are never echoed',
    )
    .option(
      '--confirm-runner-stopped',
      'Confirm that every prior runner for this run has stopped',
    )
    .option('--reason <text>', 'Optional private durable operator explanation')
    .option('--json', 'Write a redacted machine-readable reconciliation view')
    .action(async (commandOptions) => {
      try {
        const runId = requireRunId(commandOptions.runId, 'reconcile');
        if (commandOptions.confirmRunnerStopped !== true) {
          throw new Error(
            'reconcile requires --confirm-runner-stopped before it can change durable state.',
          );
        }
        const reconciliationId = resolveReconciliationId(
          commandOptions.reconciliationId,
        );
        const evidenceFile = requireEvidenceFile(commandOptions.evidenceFile);
        const reasonText = resolveReconciliationReasonText(
          commandOptions.reason,
        );
        const identity = await resolveIdentity();
        const configuration = resolveExecutionLedgerStoreConfiguration();

        // Establish exact existence and packaged app scope before opening a
        // potentially sensitive evidence file. `reconcileExecutionLedgerRun`
        // repeats this preflight before its mutation fence to close the race.
        const preflight = await inspectExecutionLedgerRun({
          runId,
          expectedAppId: identity?.appId,
          configuration,
        });
        if (!preflight) {
          throw new Error(
            `No durable execution-ledger run exists; reconciliation refuses to create work: ${runId}`,
          );
        }
        const evidence = await readReconciliationEvidenceFile(evidenceFile);
        const result = await reconcileExecutionLedgerRun({
          runId,
          reconciliationId,
          evidence,
          ...(reasonText === undefined ? {} : { reason: reasonText }),
          expectedAppId: identity?.appId,
          requireLocalOwnership: options.requireLocalOwnership === true,
          configuration,
          ...(identity?.revisionId
            ? {
                actor: {
                  kind: 'packaged-operator',
                  id: identity.revisionId,
                },
              }
            : {}),
        });
        if (!result) {
          throw new Error(
            `No durable execution-ledger run exists; reconciliation refuses to create work: ${runId}`,
          );
        }
        if (commandOptions.json === true) {
          output.json(
            createExecutionLedgerReconciliationOperatorView(
              /** @type {{reconciliationId: string, changed: boolean}} */ (
                result.reconciliation
              ),
              result.view,
            ),
          );
          return;
        }
        output.table(formatExecutionLedgerOperatorRows(result.view));
        output.success(reconciliationMessage(result.reconciliation));
      } catch (error) {
        output.failure(error);
        process.exitCode = 1;
      }
    });

  const reconcileEffectCommand = new Command('reconcile-effect')
    .description(
      'Resolve one uncertain managed effect from a permanent destination decision without loading app source',
    )
    .option('--run-id <runId>', 'Persisted execution-ledger run ID')
    .requiredOption(
      '--effect-id <effectId>',
      'Exact retained managed-effect ID within the run',
    )
    .requiredOption(
      '--reconciliation-id <reconciliationId>',
      'Required stable reconciliation ID; reuse it when retrying a lost response',
    )
    .option(
      '--confirm-runner-stopped',
      'Confirm that every prior runner for this run has stopped',
    )
    .option('--reason <text>', 'Optional private durable operator explanation')
    .option(
      '--json',
      'Write a redacted machine-readable effect reconciliation view',
    )
    .action(async (commandOptions) => {
      if (commandOptions.confirmRunnerStopped !== true) {
        output.failure(
          new Error(
            'reconcile-effect requires --confirm-runner-stopped before it can change durable state.',
          ),
        );
        process.exitCode = 1;
        return;
      }
      let runId;
      let effectId;
      let reconciliationId;
      let reasonText;
      try {
        runId = requireRunId(commandOptions.runId, 'reconcile-effect');
        effectId = requireEffectId(commandOptions.effectId);
        reconciliationId = resolveEffectReconciliationId(
          commandOptions.reconciliationId,
        );
        reasonText = resolveReconciliationReasonText(
          commandOptions.reason,
          'reconcile-effect',
        );
      } catch (error) {
        output.failure(error);
        process.exitCode = 1;
        return;
      }
      try {
        const identity = await resolveIdentity();
        const result = await reconcileExecutionLedgerEffect({
          runId,
          effectId,
          reconciliationId,
          ...(reasonText === undefined ? {} : { reason: reasonText }),
          expectedAppId: identity?.appId,
          requireLocalOwnership: options.requireLocalOwnership === true,
          ...(identity?.revisionId
            ? {
                actor: {
                  kind: 'packaged-operator',
                  id: identity.revisionId,
                },
              }
            : {}),
        });
        if (!result) {
          throw new Error(
            `No durable execution-ledger run exists; effect reconciliation refuses to create work: ${runId}`,
          );
        }
        if (commandOptions.json === true) {
          output.json(
            createExecutionLedgerEffectReconciliationOperatorView(
              result.reconciliation,
              result.view,
            ),
          );
          return;
        }
        output.table(formatExecutionLedgerOperatorRows(result.view));
        output.success(effectReconciliationMessage(result.reconciliation));
      } catch (error) {
        output.failure(redactExecutionLedgerEffectReconciliationError(error));
        process.exitCode = 1;
      }
    });

  const retryEffectCommand = new Command('retry-effect')
    .description(
      'Run one fresh causally linked effect-only retry after a permanent not-applied decision',
    )
    .option('--run-id <runId>', 'Persisted source execution-ledger run ID')
    .requiredOption(
      '--effect-id <effectId>',
      'Exact not-applied source managed-effect ID',
    )
    .requiredOption(
      '--successor-id <successorId>',
      'Required stable successor ID; reuse it when retrying a lost response',
    )
    .option(
      '--confirm-runner-stopped',
      'Confirm that every prior runner for the source run has stopped',
    )
    .option('--reason <text>', 'Optional private durable operator explanation')
    .option(
      '--json',
      'Write a redacted machine-readable causal source/target view',
    )
    .action(async (commandOptions) => {
      if (commandOptions.confirmRunnerStopped !== true) {
        output.failure(
          new Error(
            'retry-effect requires --confirm-runner-stopped before it can authorize or execute new work.',
          ),
        );
        process.exitCode = 1;
        return;
      }
      let runId;
      let effectId;
      let successorId;
      let reasonText;
      try {
        runId = requireRunId(commandOptions.runId, 'retry-effect');
        effectId = requireSuccessorEffectId(commandOptions.effectId);
        successorId = requireSuccessorId(commandOptions.successorId);
        reasonText = resolveReconciliationReasonText(
          commandOptions.reason,
          'retry-effect',
        );
      } catch (error) {
        output.failure(error);
        process.exitCode = 1;
        return;
      }
      try {
        const identity = await resolveIdentity();
        const result = await retryEffect({
          runId,
          effectId,
          successorId,
          ...(reasonText === undefined ? {} : { reason: reasonText }),
          expectedAppId: identity?.appId,
          ...(identity?.revisionId
            ? {
                actor: {
                  kind: 'packaged-operator',
                  id: identity.revisionId,
                },
              }
            : {}),
        });
        if (!result) {
          throw new Error(
            `No durable execution-ledger run exists; successor retry refuses to create work: ${runId}`,
          );
        }
        if (commandOptions.json === true) {
          output.json(
            createExecutionLedgerEffectSuccessorOperatorView(
              result.successor,
              result.sourceView,
              result.targetView,
            ),
          );
        } else {
          output.table([
            ...formatExecutionLedgerOperatorRows(result.sourceView).map(
              (row) => ({ role: 'source', ...row }),
            ),
            ...formatExecutionLedgerOperatorRows(result.targetView).map(
              (row) => ({
                role: 'target',
                ...row,
              }),
            ),
          ]);
        }
        if (result.successor.targetDisposition !== 'completed') {
          output.failure(
            effectSuccessorOutcomeError(result.successor, result.targetView),
          );
          process.exitCode = 1;
          return;
        }
        if (commandOptions.json !== true) {
          output.success(effectSuccessorMessage(result.successor));
        }
      } catch (error) {
        output.failure(redactExecutionLedgerEffectSuccessorError(error));
        process.exitCode = 1;
      }
    });

  const cancelCommand = new Command('cancel')
    .description('Durably request cancellation of one exact ledger run')
    .option('--run-id <runId>', 'Persisted execution-ledger run ID')
    .requiredOption(
      '--request-id <requestId>',
      'Required stable cancellation request ID; reuse it when retrying a lost response',
    )
    .option('--json', 'Write a redacted machine-readable cancellation result')
    .action(async (commandOptions) => {
      try {
        const runId = requireRunId(commandOptions.runId, 'cancel');
        const identity = await resolveIdentity();
        const response = await cancelExecutionLedgerRun({
          runId,
          requestId: commandOptions.requestId,
          expectedAppId: identity?.appId,
        });
        if (!response) {
          throw new Error(
            `No durable execution-ledger run exists; cancellation refuses to create work: ${runId}`,
          );
        }
        if (commandOptions.json === true) output.json(response);
        else output.table([response]);

        const message = cancellationMessage(response);
        if (isUndeliveredCancellation(response)) {
          output.failure(new Error(message));
          process.exitCode = 1;
          return;
        }
        if (commandOptions.json !== true) output.success(message);
      } catch (error) {
        output.failure(error);
        process.exitCode = 1;
      }
    });

  return {
    inspectCommand,
    recoverCommand,
    retireUnknownCommand,
    reconcileCommand,
    reconcileEffectCommand,
    retryEffectCommand,
    cancelCommand,
  };
}

export default createExecutionLedgerOperatorCommands;

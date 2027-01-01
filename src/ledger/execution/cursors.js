import { assertApplicationRevisionId } from '../../contracts/application-revision.js';
import { cloneBoundedJsonObject } from '../../contracts/json-value.js';
import { assertLogicalId } from '../../contracts/logical-id.js';
import {
  EXECUTION_LEDGER_MAX_INLINE_PAYLOAD_BYTES,
  assertExactKeys,
  assertNonnegativeSafeInteger,
  assertOpaqueId,
  assertPositiveSafeInteger,
  assertSnapshotKeys,
} from '../records/execution-ledger-contract.js';
import {
  EXECUTION_LEDGER_READY_WORK_SORT_KEY_PREFIX,
  ExecutionLedgerReadyWorkKind,
} from '../records/ready-work.js';
import {
  EXECUTION_LEDGER_RUN_DIRECTORY_SORT_KEY_PREFIX,
  parseExecutionLedgerRunDirectorySortKey,
} from '../records/run-directory.js';
import { eventSnapshots } from './events.js';

const RUN_DIRECTORY_CURSOR_SCHEMA_VERSION = 8;

const RUN_DIRECTORY_DEFAULT_PAGE_SIZE = 50;

const RUN_DIRECTORY_MAX_PAGE_SIZE = 100;

const READY_WORK_DEFAULT_PAGE_SIZE = 50;

const READY_WORK_MAX_PAGE_SIZE = 100;

const READY_WORK_CURSOR_SCHEMA_VERSION = 1;

const READY_WORK_CURSOR_MAX_BYTES = 4096;

/**
 * Return the most recent workflow cursor captured at or before an event
 * sequence. Some workflow events (notably rejected signal deliveries) advance
 * the run head without changing or repeating the cursor snapshot.
 * @param {Record<string, any>} state - Verified folded state.
 * @param {number} sequence - Inclusive one-based event sequence.
 * @returns {Record<string, any> | undefined} - Historical workflow cursor.
 */
export function workflowCursorAtOrBeforeSequence(state, sequence) {
  for (
    let index = Math.min(sequence, state.events.length) - 1;
    index >= 0;
    index -= 1
  ) {
    const cursor = eventSnapshots(
      state.events[index],
      state.run.runId,
    ).workflowCursor;
    if (cursor) return cursor;
  }
  return undefined;
}

/**
 * @param {unknown} options - Candidate run-directory page request.
 * @returns {{appId: string, limit: number, cursor?: string}} - Normalized request.
 */
export function normalizeRunDirectoryPageOptions(options) {
  const value = cloneBoundedJsonObject(
    options,
    EXECUTION_LEDGER_MAX_INLINE_PAYLOAD_BYTES,
    'listRuns',
  );
  assertSnapshotKeys(value, ['appId'], ['limit', 'cursor'], 'listRuns');
  assertLogicalId(value.appId, 'listRuns.appId');
  const limit = Object.prototype.hasOwnProperty.call(value, 'limit')
    ? value.limit
    : RUN_DIRECTORY_DEFAULT_PAGE_SIZE;
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > RUN_DIRECTORY_MAX_PAGE_SIZE
  ) {
    throw new TypeError(
      `listRuns.limit must be a safe integer from 1 through ${RUN_DIRECTORY_MAX_PAGE_SIZE}.`,
    );
  }
  if (
    Object.prototype.hasOwnProperty.call(value, 'cursor') &&
    (typeof value.cursor !== 'string' || value.cursor.length === 0)
  ) {
    throw new TypeError('listRuns.cursor must be a nonempty opaque string.');
  }
  return {
    appId: value.appId,
    limit,
    ...(Object.prototype.hasOwnProperty.call(value, 'cursor')
      ? { cursor: value.cursor }
      : {}),
  };
}

/**
 * @param {{appId: string, serviceId: string, directoryId: string}} scope - Exact directory scope.
 * @param {string} startAfter - Exclusive sort key for a following page.
 * @returns {string} - Canonical opaque cursor.
 */
export function createRunDirectoryCursor(scope, startAfter) {
  parseExecutionLedgerRunDirectorySortKey(
    startAfter,
    'listRuns.cursor.startAfter',
  );
  const value = {
    schemaVersion: RUN_DIRECTORY_CURSOR_SCHEMA_VERSION,
    appId: scope.appId,
    serviceId: scope.serviceId,
    directoryId: scope.directoryId,
    startAfter,
  };
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

/**
 * @param {string | undefined} cursor - Candidate opaque cursor.
 * @param {{appId: string, serviceId: string, directoryId: string}} scope - Requested directory scope.
 * @returns {string | undefined} - Exclusive cursor sort key.
 */
export function parseRunDirectoryCursor(cursor, scope) {
  if (cursor === undefined) return undefined;
  if (Buffer.byteLength(cursor, 'utf8') > 4096) {
    throw new TypeError('listRuns.cursor is too large.');
  }
  let text;
  let parsed;
  try {
    const bytes = Buffer.from(cursor, 'base64url');
    if (bytes.toString('base64url') !== cursor) {
      throw new Error('noncanonical base64url');
    }
    text = bytes.toString('utf8');
    if (!Buffer.from(text, 'utf8').equals(bytes)) {
      throw new Error('invalid utf8');
    }
    parsed = JSON.parse(text);
  } catch {
    throw new TypeError('listRuns.cursor is not a valid opaque cursor.');
  }
  const value = cloneBoundedJsonObject(parsed, 4096, 'listRuns.cursor');
  assertExactKeys(
    value,
    ['schemaVersion', 'appId', 'serviceId', 'directoryId', 'startAfter'],
    'listRuns.cursor',
  );
  if (
    value.schemaVersion !== RUN_DIRECTORY_CURSOR_SCHEMA_VERSION ||
    value.appId !== scope.appId ||
    value.serviceId !== scope.serviceId ||
    value.directoryId !== scope.directoryId ||
    typeof value.startAfter !== 'string' ||
    value.startAfter.length === 0 ||
    !value.startAfter.startsWith(
      EXECUTION_LEDGER_RUN_DIRECTORY_SORT_KEY_PREFIX,
    ) ||
    text !== JSON.stringify(value)
  ) {
    throw new TypeError('listRuns.cursor does not match the requested scope.');
  }
  try {
    parseExecutionLedgerRunDirectorySortKey(
      value.startAfter,
      'listRuns.cursor.startAfter',
    );
  } catch {
    throw new TypeError('listRuns.cursor does not match the requested scope.');
  }
  return value.startAfter;
}

/**
 * @param {Record<string, any>} directory - Verified directory row.
 * @returns {{runId: string, appId: string, revisionId: string, kind: 'manual'|'workflow'|'effect-successor', status: string, version: number, lastSequence: number, createdAt: number, updatedAt: number}} - Redacted page item.
 */
export function createRunDirectoryPageItem(directory) {
  return {
    runId: directory.ledger_run_id,
    appId: directory.app_id,
    revisionId: directory.revision_id,
    kind: directory.run_kind,
    status: directory.status,
    version: directory.version,
    lastSequence: directory.sequence,
    createdAt: directory.created_at,
    updatedAt: directory.updated_at,
  };
}

/**
 * @param {unknown} options - Candidate ready-work query.
 * @param {number} defaultObservedAt - Store caller's current observation.
 * @returns {{appId: string, revisionId: string, limit: number, observedAt: number, cursor?: string}} - Exact bounded query.
 */
export function normalizeReadyWorkPageOptions(options, defaultObservedAt) {
  const value = cloneBoundedJsonObject(
    options,
    EXECUTION_LEDGER_MAX_INLINE_PAYLOAD_BYTES,
    'listReadyWork',
  );
  assertSnapshotKeys(
    value,
    ['appId', 'revisionId'],
    ['limit', 'observedAt', 'cursor'],
    'listReadyWork',
  );
  assertLogicalId(value.appId, 'listReadyWork.appId');
  assertApplicationRevisionId(value.revisionId, 'listReadyWork.revisionId');
  const limit = Object.prototype.hasOwnProperty.call(value, 'limit')
    ? value.limit
    : READY_WORK_DEFAULT_PAGE_SIZE;
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > READY_WORK_MAX_PAGE_SIZE
  ) {
    throw new TypeError(
      `listReadyWork.limit must be a safe integer from 1 through ${READY_WORK_MAX_PAGE_SIZE}.`,
    );
  }
  const observedAt = assertNonnegativeSafeInteger(
    Object.prototype.hasOwnProperty.call(value, 'observedAt')
      ? value.observedAt
      : defaultObservedAt,
    'listReadyWork.observedAt',
  );
  if (
    Object.prototype.hasOwnProperty.call(value, 'cursor') &&
    (typeof value.cursor !== 'string' || value.cursor.length === 0)
  ) {
    throw new TypeError(
      'listReadyWork.cursor must be a nonempty opaque string.',
    );
  }
  return {
    appId: value.appId,
    revisionId: value.revisionId,
    limit,
    observedAt,
    ...(Object.prototype.hasOwnProperty.call(value, 'cursor')
      ? { cursor: value.cursor }
      : {}),
  };
}

/**
 * Create a scope-bound opaque continuation for one provider page boundary.
 * The boundary may name a malformed locator row: carrying its exact key lets
 * the resident page past corruption without treating that row as authority.
 * @param {{appId: string, revisionId: string, serviceId: string, readyWorkId: string}} scope - Exact query scope.
 * @param {string} startAfter - Exclusive raw sort-key boundary.
 * @returns {string} - Canonical opaque cursor.
 */
export function createReadyWorkCursor(scope, startAfter) {
  if (
    typeof startAfter !== 'string' ||
    !startAfter.startsWith(EXECUTION_LEDGER_READY_WORK_SORT_KEY_PREFIX)
  ) {
    throw new TypeError('listReadyWork cursor boundary is invalid.');
  }
  const value = {
    schemaVersion: READY_WORK_CURSOR_SCHEMA_VERSION,
    appId: scope.appId,
    revisionId: scope.revisionId,
    serviceId: scope.serviceId,
    readyWorkId: scope.readyWorkId,
    startAfter,
  };
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

/**
 * Decode only this revision partition's canonical cursor representation.
 * @param {string | undefined} cursor - Candidate opaque cursor.
 * @param {{appId: string, revisionId: string, serviceId: string, readyWorkId: string}} scope - Exact query scope.
 * @returns {string | undefined} - Exclusive raw sort key.
 */
export function parseReadyWorkCursor(cursor, scope) {
  if (cursor === undefined) return undefined;
  if (Buffer.byteLength(cursor, 'utf8') > READY_WORK_CURSOR_MAX_BYTES) {
    throw new TypeError('listReadyWork.cursor is too large.');
  }
  let text;
  let parsed;
  try {
    const bytes = Buffer.from(cursor, 'base64url');
    if (bytes.toString('base64url') !== cursor) {
      throw new Error('noncanonical base64url');
    }
    text = bytes.toString('utf8');
    if (!Buffer.from(text, 'utf8').equals(bytes)) {
      throw new Error('invalid utf8');
    }
    parsed = JSON.parse(text);
  } catch {
    throw new TypeError('listReadyWork.cursor is not a valid opaque cursor.');
  }
  const value = cloneBoundedJsonObject(
    parsed,
    READY_WORK_CURSOR_MAX_BYTES,
    'listReadyWork.cursor',
  );
  assertExactKeys(
    value,
    [
      'schemaVersion',
      'appId',
      'revisionId',
      'serviceId',
      'readyWorkId',
      'startAfter',
    ],
    'listReadyWork.cursor',
  );
  if (
    value.schemaVersion !== READY_WORK_CURSOR_SCHEMA_VERSION ||
    value.appId !== scope.appId ||
    value.revisionId !== scope.revisionId ||
    value.serviceId !== scope.serviceId ||
    value.readyWorkId !== scope.readyWorkId ||
    typeof value.startAfter !== 'string' ||
    !value.startAfter.startsWith(EXECUTION_LEDGER_READY_WORK_SORT_KEY_PREFIX) ||
    text !== JSON.stringify(value)
  ) {
    throw new TypeError(
      'listReadyWork.cursor does not match the requested scope.',
    );
  }
  return value.startAfter;
}

/**
 * Expose only scheduling coordinates. Raw table keys and service partition
 * identities stay inside the ledger implementation.
 * @param {Record<string, any>} record - Strict ready-work storage record.
 * @returns {Record<string, any>} - Camel-cased locator item.
 */
export function createReadyWorkPageItem(record) {
  const common = {
    appId: record.app_id,
    revisionId: record.revision_id,
    runId: record.ledger_run_id,
    kind: record.kind,
    availableAt: record.available_at,
    runVersion: record.run_version,
    lastSequence: record.sequence,
  };
  const workflow = Object.prototype.hasOwnProperty.call(
    record,
    'cursor_version',
  )
    ? {
        cursorVersion: record.cursor_version,
        continuationId: record.continuation_id,
        stepId: record.step_id,
        stepIndex: record.step_index,
      }
    : {};
  if (record.kind === ExecutionLedgerReadyWorkKind.ACTIVITY) {
    return {
      ...common,
      invocationId: record.invocation_id,
      generation: record.generation,
      ...workflow,
    };
  }
  if (record.kind === ExecutionLedgerReadyWorkKind.RECOVERY) {
    return {
      ...common,
      invocationId: record.invocation_id,
      attemptId: record.attempt_id,
      generation: record.generation,
      ...workflow,
    };
  }
  const continuation = {
    ...common,
    cursorVersion: record.cursor_version,
    continuationId: record.continuation_id,
    stepId: record.step_id,
    stepIndex: record.step_index,
  };
  return record.kind === ExecutionLedgerReadyWorkKind.TIMER
    ? { ...continuation, timerId: record.timer_id }
    : continuation;
}

/**
 * Normalize the exact orchestration coordinates a workflow mutation observed.
 * The run-head version and physical attempt fence remain separate authorities;
 * neither can stand in for this cursor guard.
 * @param {unknown} value - Candidate workflow cursor guard.
 * @param {string} label - Human-readable boundary label.
 * @returns {{version: number, continuationId: string, stepId: string, stepIndex: number}} - Strict cursor guard.
 */
export function normalizeWorkflowCursorGuard(value, label) {
  const guard = cloneBoundedJsonObject(
    value,
    EXECUTION_LEDGER_MAX_INLINE_PAYLOAD_BYTES,
    label,
  );
  assertExactKeys(
    guard,
    ['version', 'continuationId', 'stepId', 'stepIndex'],
    label,
  );
  return {
    version: assertPositiveSafeInteger(guard.version, `${label}.version`),
    continuationId: assertOpaqueId(
      guard.continuationId,
      `${label}.continuationId`,
    ),
    stepId: (() => {
      assertLogicalId(guard.stepId, `${label}.stepId`);
      return guard.stepId;
    })(),
    stepIndex: assertNonnegativeSafeInteger(
      guard.stepIndex,
      `${label}.stepIndex`,
    ),
  };
}

/**
 * @param {Record<string, any>} cursor - Persisted workflow cursor.
 * @returns {{version: number, continuationId: string, stepId: string, stepIndex: number}} - Public mutation guard.
 */
export function workflowCursorGuard(cursor) {
  return {
    version: cursor.version,
    continuationId: cursor.continuationId,
    stepId: cursor.stepId,
    stepIndex: cursor.stepIndex,
  };
}

/* eslint-disable jsdoc/valid-types, jsdoc/require-param, jsdoc/require-param-description, jsdoc/require-returns, jsdoc/require-returns-description -- Internal exact-schema helpers stay compact, and TypeScript assertion/readonly signatures are not understood by the current JSDoc lint parser. */

import { assertApplicationRevisionId } from '../contracts/application-revision.js';
import {
  assertDomainSeparatedSha256Id,
  createCanonicalJsonSha256Id,
} from '../contracts/content-id.js';
import { cloneBoundedJsonObject } from '../contracts/json-value.js';
import { assertLogicalId } from '../contracts/logical-id.js';
import {
  SCHEDULE_MAX_UTC_TIMESTAMP_MS,
  SCHEDULE_MINUTE_MS,
  SCHEDULE_OCCURRENCE_MAX_SCAN_MINUTES,
} from '../contracts/schedule-definition.js';
import {
  RunStatus,
  hasSameCanonicalJson,
  assertNonnegativeSafeInteger,
  assertPositiveSafeInteger,
} from './records/execution-ledger-contract.js';
import {
  assertScheduleDefinitionId,
  assertScheduleMinute,
  assertScheduleOccurrenceId,
  createScheduleOccurrenceId,
  normalizeScheduleRunCause,
} from './records/schedule-occurrence.js';
import { assertRunNowId, createRunNowRunId } from './records/run-now.js';
import { getRunHeadSortKey } from './records/record-key.js';
import {
  assertWorkflowPlanId,
  assertWorkflowRunId,
  createWorkflowRunId,
} from './records/workflow-execution-contract.js';
import { CONDITION_TYPE } from '../storage/base.js';
import {
  assertLocalAdmissionRevision,
  isLocalAdmission,
} from './records/local-admission.js';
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
  LEDGER_SERVICE_OWNERSHIP_RECORD_KIND,
  LEDGER_SERVICE_OWNERSHIP_SCHEMA_VERSION,
  LEDGER_SERVICE_OWNERSHIP_SORT_KEY,
  LedgerServiceOwnerKind,
  assertLedgerServiceId,
  assertLedgerServiceSessionId,
  createLedgerServiceId,
  getLedgerServiceLifecyclePartitionKey,
} from './ledger-service-lifecycle.js';
import { getLocalApplicationRunCreationFence } from './local-application-activation.js';
import {
  REQUEST_SORT_KEY as RUN_NOW_REQUEST_SORT_KEY,
  readIndexedRequest,
} from './run-now-index.js';

const KEY_NAME = 'run_id';
const SORT_KEY_NAME = 'sort_key';
const CURSOR_SORT_KEY = 'schedule-control/v1/cursor';
const OCCURRENCE_SORT_KEY = 'schedule-control/v1/occurrence';
const RUN_NOW_HOLD_SORT_KEY = 'schedule-control/v1/run-now-hold';
const CURSOR_PARTITION_DOMAIN = 'wharfie:schedule-control-cursor:v1';
const CURSOR_PARTITION_PREFIX = 'wscp';
const OCCURRENCE_PARTITION_DOMAIN = 'wharfie:schedule-control-occurrence:v1';
const OCCURRENCE_PARTITION_PREFIX = 'wsop';
const RECORD_MAX_BYTES = 32 * 1024;
const PREPARED_ADMISSIONS = new WeakMap();

const CURSOR_STORAGE_KEYS = Object.freeze([
  KEY_NAME,
  SORT_KEY_NAME,
  'schema_version',
  'record_kind',
  'app_id',
  'schedule_id',
  'revision_id',
  'definition_id',
  'activation_boundary',
  'horizon',
  'version',
  'updated_at',
]);
const OCCURRENCE_STORAGE_KEYS_V1 = Object.freeze([
  KEY_NAME,
  SORT_KEY_NAME,
  'schema_version',
  'record_kind',
  'app_id',
  'schedule_id',
  'revision_id',
  'definition_id',
  'workflow_id',
  'plan_id',
  'run_id_value',
  'occurrence_id',
  'scheduled_at',
  'window_after_exclusive',
  'through_inclusive',
  'scanned_minute_count',
  'skipped',
  'cause',
  'created_at',
]);
const OCCURRENCE_STORAGE_KEYS_V2 = Object.freeze([
  ...OCCURRENCE_STORAGE_KEYS_V1,
  'coordinator_authority',
]);
// A calendar slot recorded against run-now work that was already active. Its
// run is not derived from the slot, so an older reader must refuse it.
const OCCURRENCE_STORAGE_KEYS_V3 = Object.freeze([
  ...OCCURRENCE_STORAGE_KEYS_V2,
  'run_now_id',
]);
const RUN_NOW_HOLD_STORAGE_KEYS = Object.freeze([
  KEY_NAME,
  SORT_KEY_NAME,
  'schema_version',
  'record_kind',
  'app_id',
  'schedule_id',
  'revision_id',
  'definition_id',
  'cursor_version',
  'request_id',
  'joined',
]);
const RUN_NOW_REQUEST_STORAGE_KEYS = Object.freeze([
  KEY_NAME,
  SORT_KEY_NAME,
  'schema_version',
  'record_kind',
  'app_id',
  'schedule_id',
  'revision_id',
  'definition_id',
  'workflow_id',
  'origin_id',
  'decision',
  'created_at',
]);
const OWNER_KEYS = Object.freeze([
  'schemaVersion',
  'serviceId',
  'appId',
  'scopeId',
  'principalId',
  'sessionId',
  'ownerKind',
  'generation',
  'claimedAt',
  'updatedAt',
]);
const EXPECTED_KEYS = Object.freeze([
  'appId',
  'revisionId',
  'scheduleId',
  'definitionId',
  'workflowId',
  'planId',
  'runId',
  'cause',
]);

/** @template T @param {T} value */
function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const nested of Object.values(value)) deepFreeze(nested);
    Object.freeze(value);
  }
  return value;
}

/** @param {string} propertyName @param {unknown} propertyValue */
function eq(propertyName, propertyValue) {
  return Object.freeze({
    conditionType: CONDITION_TYPE.EQUALS,
    propertyName,
    propertyValue,
  });
}

/** @param {string} propertyName */
function notExists(propertyName) {
  return Object.freeze({
    conditionType: CONDITION_TYPE.NOT_EXISTS,
    propertyName,
  });
}

/** @param {unknown} error */
function isConditionalCheckFailed(error) {
  return (
    error instanceof Error && error.name === 'ConditionalCheckFailedException'
  );
}

/** @param {Record<string, any>} value @param {readonly string[]} keys @param {string} label */
function assertExactKeys(value, keys, label) {
  const allowed = new Set(keys);
  if (
    Object.keys(value).length !== keys.length ||
    Object.keys(value).some((key) => !allowed.has(key))
  ) {
    throw new TypeError(`${label} must contain exactly ${keys.join(', ')}.`);
  }
}

/**
 * Reject extra operation fields while permitting only named optional fields.
 * @param {unknown} value
 * @param {readonly string[]} required
 * @param {readonly string[]} optional
 * @param {string} label
 */
function assertInputKeys(value, required, optional, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object.`);
  }
  const input = /** @type {Record<string, any>} */ (value);
  const allowed = new Set([...required, ...optional]);
  if (
    required.some((key) => !Object.prototype.hasOwnProperty.call(input, key)) ||
    Object.keys(input).some((key) => !allowed.has(key))
  ) {
    throw new TypeError(
      `${label} must contain ${required.join(', ')}${
        optional.length ? ` and only optional ${optional.join(', ')}` : ''
      }.`,
    );
  }
}

/** @param {unknown} value @param {string} label */
function normalizeTimestamp(value, label) {
  const timestamp = assertNonnegativeSafeInteger(value, label);
  if (timestamp > SCHEDULE_MAX_UTC_TIMESTAMP_MS) {
    throw new TypeError(`${label} exceeds the supported UTC timestamp range.`);
  }
  return timestamp;
}

/** @param {number} value */
function floorScheduleMinute(value) {
  return Math.floor(value / SCHEDULE_MINUTE_MS) * SCHEDULE_MINUTE_MS;
}

/** @param {string} appId @param {string} scheduleId */
function cursorPartition(appId, scheduleId) {
  return createCanonicalJsonSha256Id({
    domain: CURSOR_PARTITION_DOMAIN,
    prefix: CURSOR_PARTITION_PREFIX,
    value: { appId, scheduleId },
    valuePath: 'schedule cursor partition',
  });
}

/** @param {string} occurrenceId */
function occurrencePartition(occurrenceId) {
  assertScheduleOccurrenceId(occurrenceId);
  return createCanonicalJsonSha256Id({
    domain: OCCURRENCE_PARTITION_DOMAIN,
    prefix: OCCURRENCE_PARTITION_PREFIX,
    value: { occurrenceId },
    valuePath: 'schedule occurrence partition',
  });
}

/** @param {Readonly<Record<string, any>>} owner @param {string} appId */
function normalizeOwner(owner, appId) {
  const normalized = cloneBoundedJsonObject(
    owner,
    RECORD_MAX_BYTES,
    'schedule resident owner',
  );
  assertExactKeys(normalized, OWNER_KEYS, 'schedule resident owner');
  if (normalized.schemaVersion !== LEDGER_SERVICE_OWNERSHIP_SCHEMA_VERSION) {
    throw new TypeError('schedule resident owner schemaVersion is invalid.');
  }
  assertLedgerServiceId(
    normalized.serviceId,
    'schedule resident owner.serviceId',
  );
  assertLogicalId(normalized.appId, 'schedule resident owner.appId');
  assertLogicalId(normalized.scopeId, 'schedule resident owner.scopeId');
  assertLogicalId(
    normalized.principalId,
    'schedule resident owner.principalId',
  );
  assertLedgerServiceSessionId(
    normalized.sessionId,
    'schedule resident owner.sessionId',
  );
  if (normalized.ownerKind !== LedgerServiceOwnerKind.RESIDENT) {
    throw new TypeError('schedule owner must be a resident owner.');
  }
  const generation = assertPositiveSafeInteger(
    normalized.generation,
    'schedule resident owner.generation',
  );
  const claimedAt = normalizeTimestamp(
    normalized.claimedAt,
    'schedule resident owner.claimedAt',
  );
  const updatedAt = normalizeTimestamp(
    normalized.updatedAt,
    'schedule resident owner.updatedAt',
  );
  if (
    normalized.appId !== appId ||
    normalized.serviceId !== createLedgerServiceId({ appId }) ||
    updatedAt < claimedAt
  ) {
    throw new TypeError(
      'schedule resident owner does not match its application or timestamps.',
    );
  }
  return Object.freeze({
    schemaVersion: LEDGER_SERVICE_OWNERSHIP_SCHEMA_VERSION,
    serviceId: normalized.serviceId,
    appId,
    scopeId: normalized.scopeId,
    principalId: normalized.principalId,
    sessionId: normalized.sessionId,
    ownerKind: /** @type {'resident'} */ (LedgerServiceOwnerKind.RESIDENT),
    generation,
    claimedAt,
    updatedAt,
  });
}

/** @param {Readonly<Record<string, any>>} owner */
function ownerFence(owner) {
  return deepFreeze({
    keyName: KEY_NAME,
    keyValue: getLedgerServiceLifecyclePartitionKey(owner.serviceId),
    sortKeyName: SORT_KEY_NAME,
    sortKeyValue: LEDGER_SERVICE_OWNERSHIP_SORT_KEY,
    conditions: [
      eq('schema_version', owner.schemaVersion),
      eq('record_kind', LEDGER_SERVICE_OWNERSHIP_RECORD_KIND),
      eq('service_id', owner.serviceId),
      eq('app_id', owner.appId),
      eq('scope_id', owner.scopeId),
      eq('principal_id', owner.principalId),
      eq('session_id', owner.sessionId),
      eq('owner_kind', owner.ownerKind),
      eq('generation', owner.generation),
      eq('claimed_at', owner.claimedAt),
      eq('updated_at', owner.updatedAt),
    ],
  });
}

/** @param {unknown} value @param {string} label */
function normalizeCursor(value, label = 'schedule cursor') {
  const cursor = cloneBoundedJsonObject(value, RECORD_MAX_BYTES, label);
  const login = Object.hasOwn(cursor, 'loginOccurrenceId');
  const prior = Object.hasOwn(cursor, 'priorLoginOccurrenceId');
  assertExactKeys(
    cursor,
    [
      'appId',
      'scheduleId',
      'revisionId',
      'definitionId',
      'activationBoundary',
      'horizon',
      'version',
      'updatedAt',
      ...(login
        ? ['loginOccurrenceId', 'loginScheduledAt']
        : prior
          ? ['priorLoginOccurrenceId']
          : []),
    ],
    label,
  );
  assertLogicalId(cursor.appId, `${label}.appId`);
  assertLogicalId(cursor.scheduleId, `${label}.scheduleId`);
  assertApplicationRevisionId(cursor.revisionId, `${label}.revisionId`);
  assertScheduleDefinitionId(cursor.definitionId, `${label}.definitionId`);
  if (login)
    assertScheduleOccurrenceId(
      cursor.loginOccurrenceId,
      `${label}.loginOccurrenceId`,
    );
  if (prior)
    assertScheduleOccurrenceId(
      cursor.priorLoginOccurrenceId,
      `${label}.priorLoginOccurrenceId`,
    );
  const activationBoundary = assertScheduleMinute(
    cursor.activationBoundary,
    `${label}.activationBoundary`,
  );
  const horizon = assertScheduleMinute(cursor.horizon, `${label}.horizon`);
  if (login) {
    const at = assertScheduleMinute(
      cursor.loginScheduledAt,
      `${label}.loginScheduledAt`,
    );
    if (at < activationBoundary || at > horizon) {
      throw new TypeError(`${label} login lies outside the activated window.`);
    }
  }
  const updatedAt = normalizeTimestamp(cursor.updatedAt, `${label}.updatedAt`);
  if (horizon < activationBoundary || updatedAt < horizon) {
    throw new TypeError(
      `${label} horizon must not precede activationBoundary or updatedAt.`,
    );
  }
  return Object.freeze({
    appId: cursor.appId,
    scheduleId: cursor.scheduleId,
    revisionId: cursor.revisionId,
    definitionId: cursor.definitionId,
    activationBoundary,
    horizon,
    version: assertPositiveSafeInteger(cursor.version, `${label}.version`),
    updatedAt,
    ...(prior ? { priorLoginOccurrenceId: cursor.priorLoginOccurrenceId } : {}),
    ...(login
      ? {
          loginOccurrenceId: cursor.loginOccurrenceId,
          loginScheduledAt: cursor.loginScheduledAt,
        }
      : {}),
  });
}

/** @param {Readonly<Record<string, any>>} cursor */
function cursorRecord(cursor) {
  return {
    [KEY_NAME]: cursorPartition(cursor.appId, cursor.scheduleId),
    [SORT_KEY_NAME]: CURSOR_SORT_KEY,
    schema_version:
      cursor.loginOccurrenceId || cursor.priorLoginOccurrenceId ? 2 : 1,
    record_kind: 'schedule-cursor',
    ...(cursor.loginOccurrenceId
      ? {
          login_occurrence_id: cursor.loginOccurrenceId,
          login_scheduled_at: cursor.loginScheduledAt,
        }
      : cursor.priorLoginOccurrenceId
        ? { prior_login_occurrence_id: cursor.priorLoginOccurrenceId }
        : {}),
    app_id: cursor.appId,
    schedule_id: cursor.scheduleId,
    revision_id: cursor.revisionId,
    definition_id: cursor.definitionId,
    activation_boundary: cursor.activationBoundary,
    horizon: cursor.horizon,
    version: cursor.version,
    updated_at: cursor.updatedAt,
  };
}

/** @param {Readonly<Record<string, any>>} cursor */
function cursorFence(cursor) {
  const record = cursorRecord(cursor);
  return deepFreeze({
    keyName: KEY_NAME,
    keyValue: record[KEY_NAME],
    sortKeyName: SORT_KEY_NAME,
    sortKeyValue: record[SORT_KEY_NAME],
    conditions: [
      eq('schema_version', record.schema_version),
      eq('record_kind', record.record_kind),
      eq('app_id', record.app_id),
      eq('schedule_id', record.schedule_id),
      eq('revision_id', record.revision_id),
      eq('definition_id', record.definition_id),
      eq('activation_boundary', record.activation_boundary),
      eq('horizon', record.horizon),
      eq('version', record.version),
      eq('updated_at', record.updated_at),
      ...(cursor.loginOccurrenceId
        ? [
            eq('login_occurrence_id', cursor.loginOccurrenceId),
            eq('login_scheduled_at', cursor.loginScheduledAt),
          ]
        : cursor.priorLoginOccurrenceId
          ? [eq('prior_login_occurrence_id', cursor.priorLoginOccurrenceId)]
          : []),
    ],
  });
}

/**
 * Prepare a holder check for a local barrier transition. This is also the
 * owner tuple compared when a due occurrence commits.
 * @param {Readonly<Record<string, any>>} owner
 * @param {string} appId
 */
export function scheduleOwnerFence(owner, appId) {
  return ownerFence(normalizeOwner(owner, appId));
}

/** @param {Readonly<Record<string, any>>} cursor */
export function scheduleCursorFence(cursor) {
  return cursorFence(normalizeCursor(cursor));
}

/**
 * Every transition, including cancellation, advances this exact head.
 * @param {Readonly<Record<string, any>>} run - Verified active projection.
 * @returns {import('../storage/base.js').TransactionConditionCheck} - Same-transaction fence.
 */
export function joinableRunFence(run) {
  if (run.status !== RunStatus.RUNNING || run.cancellationRequest) {
    throw new TypeError('Only active work can be joined.');
  }
  return {
    keyName: KEY_NAME,
    keyValue: run.runId,
    sortKeyName: SORT_KEY_NAME,
    sortKeyValue: getRunHeadSortKey(),
    conditions: [
      eq(
        'version',
        assertPositiveSafeInteger(run.version, 'active run version'),
      ),
      eq('app_id', run.appId),
      eq('revision_id', run.revisionId),
    ],
  };
}

/**
 * @param {Readonly<Record<string, any>>} cursor
 * @param {string} requestId
 * @param {boolean} [joined] - A calendar minute already shares this run.
 */
function runNowHoldRecord(cursor, requestId, joined = false) {
  assertRunNowId(requestId, 'run-now hold requestId');
  return {
    [KEY_NAME]: cursorPartition(cursor.appId, cursor.scheduleId),
    [SORT_KEY_NAME]: RUN_NOW_HOLD_SORT_KEY,
    schema_version: 1,
    record_kind: 'schedule-run-now-hold',
    app_id: cursor.appId,
    schedule_id: cursor.scheduleId,
    revision_id: cursor.revisionId,
    definition_id: cursor.definitionId,
    cursor_version: cursor.version,
    request_id: requestId,
    joined,
  };
}

/**
 * An absent or older hold is normal after an ordinary cursor advance. Index
 * each held version independently so a lost or backdated hold cannot look
 * like such an advance. Older readers can still consume the v1 cursor.
 * @param {Readonly<Record<string, any>>} cursor
 */
function holdIndexKey(cursor) {
  return `${RUN_NOW_HOLD_SORT_KEY}/${cursor.version}`;
}

/**
 * @param {Readonly<Record<string, any>>} cursor
 * @param {string} requestId
 * @param {boolean} joined
 * @returns {import('../storage/base.js').TransactionPutRequest}
 */
function holdIndexPut(cursor, requestId, joined) {
  return {
    keyName: KEY_NAME,
    sortKeyName: SORT_KEY_NAME,
    record: {
      [KEY_NAME]: cursorPartition(cursor.appId, cursor.scheduleId),
      [SORT_KEY_NAME]: holdIndexKey(cursor),
      request_id: requestId,
      joined,
    },
    conditions: [notExists(SORT_KEY_NAME)],
  };
}

/**
 * @param {Readonly<Record<string, any>>} cursor
 * @param {string} requestId
 * @param {boolean} [joined]
 */
function runNowHoldConditions(cursor, requestId, joined = false) {
  const record = runNowHoldRecord(cursor, requestId, joined);
  return [
    eq('schema_version', record.schema_version),
    eq('record_kind', record.record_kind),
    eq('app_id', record.app_id),
    eq('schedule_id', record.schedule_id),
    eq('revision_id', record.revision_id),
    eq('definition_id', record.definition_id),
    eq('cursor_version', record.cursor_version),
    eq('request_id', record.request_id),
    eq('joined', record.joined),
  ];
}

/**
 * Fence the exact run-now hold bound to a cursor in the same transaction.
 * @param {Readonly<Record<string, any>>} cursor
 * @param {string} requestId
 * @param {boolean} [joined]
 */
export function scheduleRunNowHoldFence(cursor, requestId, joined = false) {
  const normalized = normalizeCursor(cursor);
  return deepFreeze({
    keyName: KEY_NAME,
    keyValue: cursorPartition(normalized.appId, normalized.scheduleId),
    sortKeyName: SORT_KEY_NAME,
    sortKeyValue: RUN_NOW_HOLD_SORT_KEY,
    conditions: runNowHoldConditions(normalized, requestId, joined),
  });
}

/**
 * Fence the exact calendar or login occurrence holding a coalescing cursor.
 * @param {Readonly<Record<string, any>>} cursor
 * @param {string} occurrenceId
 * @param {string} runId
 */
export function scheduleOccurrenceFence(cursor, occurrenceId, runId) {
  const normalized = normalizeCursor(cursor);
  assertScheduleOccurrenceId(occurrenceId, 'schedule occurrence fence id');
  assertWorkflowRunId(runId, 'schedule occurrence fence runId');
  const loginAtHorizon = normalized.loginScheduledAt === normalized.horizon;
  const expectedOccurrenceId = loginAtHorizon
    ? normalized.loginOccurrenceId
    : createScheduleOccurrenceId({
        appId: normalized.appId,
        scheduleId: normalized.scheduleId,
        scheduledAt: normalized.horizon,
      });
  if (
    (!loginAtHorizon && normalized.horizon === normalized.activationBoundary) ||
    occurrenceId !== expectedOccurrenceId
  ) {
    throw new TypeError(
      'Schedule occurrence fence does not match the cursor horizon.',
    );
  }
  return deepFreeze({
    keyName: KEY_NAME,
    keyValue: occurrencePartition(occurrenceId),
    sortKeyName: SORT_KEY_NAME,
    sortKeyValue: OCCURRENCE_SORT_KEY,
    conditions: [
      eq('record_kind', 'schedule-occurrence'),
      eq('occurrence_id', occurrenceId),
      eq('app_id', normalized.appId),
      eq('schedule_id', normalized.scheduleId),
      eq('revision_id', normalized.revisionId),
      eq('definition_id', normalized.definitionId),
      eq('run_id_value', runId),
      eq('scheduled_at', normalized.horizon),
      eq('through_inclusive', normalized.horizon),
      eq('created_at', normalized.updatedAt),
      notExists('run_now_id'),
    ],
  });
}

/**
 * Validate any retained hold record, including superseded ones from earlier
 * versions or revisions.
 * @param {Record<string, any>} record
 * @param {Readonly<Record<string, any>>} cursor
 */
function parseRunNowHoldRecord(record, cursor) {
  const raw = cloneBoundedJsonObject(
    record,
    RECORD_MAX_BYTES,
    'schedule run-now hold record',
  );
  assertExactKeys(
    raw,
    RUN_NOW_HOLD_STORAGE_KEYS,
    'schedule run-now hold record',
  );
  if (
    raw[KEY_NAME] !== cursorPartition(cursor.appId, cursor.scheduleId) ||
    raw[SORT_KEY_NAME] !== RUN_NOW_HOLD_SORT_KEY ||
    raw.schema_version !== 1 ||
    raw.record_kind !== 'schedule-run-now-hold' ||
    raw.app_id !== cursor.appId ||
    raw.schedule_id !== cursor.scheduleId ||
    typeof raw.joined !== 'boolean'
  ) {
    throw new Error('Schedule run-now hold record is invalid.');
  }
  assertApplicationRevisionId(
    raw.revision_id,
    'schedule run-now hold.revisionId',
  );
  assertScheduleDefinitionId(
    raw.definition_id,
    'schedule run-now hold.definitionId',
  );
  const cursorVersion = assertPositiveSafeInteger(
    raw.cursor_version,
    'schedule run-now hold.cursorVersion',
  );
  assertRunNowId(raw.request_id, 'schedule run-now hold.requestId');
  return {
    cursorVersion,
    requestId: raw.request_id,
    joined: raw.joined,
  };
}

/**
 * Name the run-now request whose new run holds this schedule. Only the cursor
 * version changes, so no calendar minute is consumed and an observation that
 * prepared an admission first must lose. The hold applies to exactly that
 * version: any later admission, advance, rebinding or handoff supersedes it
 * without a cleanup write, including one by a worker that predates holds.
 * @param {Readonly<Record<string, any>>} cursor
 * @param {string} requestId
 * @returns {import('../storage/base.js').TransactionPutRequest[]}
 */
export function prepareRunNowHold(cursor, requestId) {
  const current = normalizeCursor(cursor);
  const next = normalizeCursor({ ...current, version: current.version + 1 });
  return [
    {
      keyName: KEY_NAME,
      sortKeyName: SORT_KEY_NAME,
      record: cursorRecord(next),
      conditions: cursorFence(current).conditions,
    },
    {
      keyName: KEY_NAME,
      sortKeyName: SORT_KEY_NAME,
      record: runNowHoldRecord(next, requestId),
    },
    holdIndexPut(next, requestId, false),
  ];
}

/**
 * Rebinding resets the calendar, not the fact that a login was consumed.
 * Keep one independent pointer to corroborate the immutable session index.
 * It must never be treated as work belonging to the new calendar.
 * @param {Readonly<Record<string, any>> | null} cursor
 */
function priorLogin(cursor) {
  const id = cursor?.loginOccurrenceId ?? cursor?.priorLoginOccurrenceId;
  return id ? { priorLoginOccurrenceId: id } : {};
}

/**
 * Rebind the cursor in the same transaction as an explicit local handoff.
 * The previous horizon becomes the new revision's exclusive boundary. A
 * newly selected calendar instead begins at the reviewed switch, never
 * before the old cursor, even after a backwards clock correction.
 * @param {{current: Readonly<Record<string, any>> | null, binding: {appId: string, revisionId: string, definitionId: string, scheduleId: string}, reset: boolean, observedAt: number}} options
 * @returns {import('../storage/base.js').TransactionPutRequest}
 */
export function prepareScheduleCursorHandoff({
  current,
  binding,
  reset,
  observedAt,
}) {
  const { appId, revisionId, definitionId, scheduleId } = binding;
  const previous = current && normalizeCursor(current);
  if (
    (!previous && !reset) ||
    (previous &&
      (previous.appId !== appId || previous.scheduleId !== scheduleId))
  ) {
    throw new Error('Missing or mismatched schedule handoff predecessor.');
  }
  const updatedAt = Math.max(previous?.updatedAt ?? 0, observedAt);
  const boundary =
    previous && !reset ? previous.horizon : floorScheduleMinute(updatedAt);
  const next = normalizeCursor({
    appId,
    revisionId,
    definitionId,
    scheduleId,
    activationBoundary: boundary,
    horizon: boundary,
    version: (previous?.version ?? 0) + 1,
    ...priorLogin(previous),
    updatedAt,
  });
  return {
    keyName: KEY_NAME,
    sortKeyName: SORT_KEY_NAME,
    record: cursorRecord(next),
    conditions: previous
      ? cursorFence(previous).conditions
      : [notExists(SORT_KEY_NAME)],
  };
}

/** @param {Record<string, any>} record @param {string} appId @param {string} scheduleId */
function cursorFromRecord(record, appId, scheduleId) {
  const raw = cloneBoundedJsonObject(
    record,
    RECORD_MAX_BYTES,
    'schedule cursor record',
  );
  const prior =
    raw.schema_version === 2 && Object.hasOwn(raw, 'prior_login_occurrence_id');
  const login = raw.schema_version === 2 && !prior;
  assertExactKeys(
    raw,
    login
      ? [...CURSOR_STORAGE_KEYS, 'login_occurrence_id', 'login_scheduled_at']
      : prior
        ? [...CURSOR_STORAGE_KEYS, 'prior_login_occurrence_id']
        : CURSOR_STORAGE_KEYS,
    'schedule cursor record',
  );
  if (
    raw[KEY_NAME] !== cursorPartition(appId, scheduleId) ||
    raw[SORT_KEY_NAME] !== CURSOR_SORT_KEY ||
    (raw.schema_version !== 2 && raw.schema_version !== 1) ||
    raw.record_kind !== 'schedule-cursor' ||
    raw.app_id !== appId ||
    raw.schedule_id !== scheduleId
  ) {
    throw new Error('Schedule cursor record is invalid.');
  }
  return normalizeCursor({
    appId: raw.app_id,
    scheduleId: raw.schedule_id,
    revisionId: raw.revision_id,
    definitionId: raw.definition_id,
    activationBoundary: raw.activation_boundary,
    horizon: raw.horizon,
    version: raw.version,
    updatedAt: raw.updated_at,
    ...(prior ? { priorLoginOccurrenceId: raw.prior_login_occurrence_id } : {}),
    ...(login
      ? {
          loginOccurrenceId: raw.login_occurrence_id,
          loginScheduledAt: raw.login_scheduled_at,
        }
      : {}),
  });
}

/** @param {unknown} value */
function normalizeExpected(value) {
  const expected = cloneBoundedJsonObject(
    value,
    RECORD_MAX_BYTES,
    'prepared schedule workflow admission expected',
  );
  assertExactKeys(
    expected,
    EXPECTED_KEYS,
    'prepared schedule workflow admission expected',
  );
  assertLogicalId(expected.appId, 'expected.appId');
  assertApplicationRevisionId(expected.revisionId, 'expected.revisionId');
  assertLogicalId(expected.scheduleId, 'expected.scheduleId');
  assertScheduleDefinitionId(expected.definitionId, 'expected.definitionId');
  assertLogicalId(expected.workflowId, 'expected.workflowId');
  assertWorkflowPlanId(expected.planId, 'expected.planId');
  assertWorkflowRunId(expected.runId, 'expected.runId');
  const cause = normalizeScheduleRunCause(expected.cause, {
    appId: expected.appId,
    label: 'expected.cause',
  });
  if (
    cause.scheduleId !== expected.scheduleId ||
    cause.definitionId !== expected.definitionId ||
    expected.runId !==
      createWorkflowRunId({
        appId: expected.appId,
        idempotencyKey: cause.occurrenceId,
      })
  ) {
    throw new TypeError(
      'prepared schedule workflow admission expected identities conflict.',
    );
  }
  return Object.freeze({
    appId: expected.appId,
    revisionId: expected.revisionId,
    scheduleId: expected.scheduleId,
    definitionId: expected.definitionId,
    workflowId: expected.workflowId,
    planId: expected.planId,
    runId: expected.runId,
    cause,
  });
}

/** @param {unknown} value @param {number} afterExclusive @param {number} scheduledAt @param {number} scannedMinuteCount */
function normalizeSkipped(
  value,
  afterExclusive,
  scheduledAt,
  scannedMinuteCount,
) {
  if (value === null) return null;
  const skipped = cloneBoundedJsonObject(
    value,
    RECORD_MAX_BYTES,
    'schedule skipped occurrences',
  );
  assertExactKeys(
    skipped,
    ['count', 'firstScheduledAtMs', 'lastScheduledAtMs'],
    'schedule skipped occurrences',
  );
  const count = assertPositiveSafeInteger(
    skipped.count,
    'schedule skipped occurrences.count',
  );
  const firstScheduledAtMs = assertScheduleMinute(
    skipped.firstScheduledAtMs,
    'schedule skipped occurrences.firstScheduledAtMs',
  );
  const lastScheduledAtMs = assertScheduleMinute(
    skipped.lastScheduledAtMs,
    'schedule skipped occurrences.lastScheduledAtMs',
  );
  if (
    firstScheduledAtMs <= afterExclusive ||
    lastScheduledAtMs < firstScheduledAtMs ||
    lastScheduledAtMs >= scheduledAt ||
    count > scannedMinuteCount - 1 ||
    count > (lastScheduledAtMs - firstScheduledAtMs) / SCHEDULE_MINUTE_MS + 1
  ) {
    throw new TypeError(
      'schedule skipped occurrences must stay inside the evaluated window and precede the selected occurrence.',
    );
  }
  return Object.freeze({ count, firstScheduledAtMs, lastScheduledAtMs });
}

/** @param {Record<string, any>} record */
function occurrenceFromRecord(record) {
  const raw = cloneBoundedJsonObject(
    record,
    RECORD_MAX_BYTES,
    'schedule occurrence record',
  );
  const schemaVersion = raw.schema_version;
  if (schemaVersion === 1) {
    assertExactKeys(
      raw,
      OCCURRENCE_STORAGE_KEYS_V1,
      'schedule occurrence record',
    );
  } else if (schemaVersion === 2) {
    assertExactKeys(
      raw,
      OCCURRENCE_STORAGE_KEYS_V2,
      'schedule occurrence record',
    );
  } else if (schemaVersion === 3) {
    assertExactKeys(
      raw,
      OCCURRENCE_STORAGE_KEYS_V3,
      'schedule occurrence record',
    );
  } else {
    throw new Error('Schedule occurrence record schema is invalid.');
  }
  const joined = schemaVersion === 3;
  if (
    joined &&
    (raw.cause?.loginMode !== undefined ||
      raw.run_id_value !== createRunNowRunId(raw.app_id, raw.run_now_id))
  ) {
    throw new Error('Joined schedule occurrence record is invalid.');
  }
  const expected = normalizeExpected({
    appId: raw.app_id,
    revisionId: raw.revision_id,
    scheduleId: raw.schedule_id,
    definitionId: raw.definition_id,
    workflowId: raw.workflow_id,
    planId: raw.plan_id,
    // The slot's own identity still has to be internally consistent.
    runId: joined
      ? createWorkflowRunId({
          appId: raw.app_id,
          idempotencyKey: raw.occurrence_id,
        })
      : raw.run_id_value,
    cause: raw.cause,
  });
  if (
    raw[KEY_NAME] !== occurrencePartition(expected.cause.occurrenceId) ||
    raw[SORT_KEY_NAME] !== OCCURRENCE_SORT_KEY ||
    raw.record_kind !== 'schedule-occurrence' ||
    raw.occurrence_id !== expected.cause.occurrenceId ||
    raw.scheduled_at !== expected.cause.scheduledAt
  ) {
    throw new Error('Schedule occurrence record is invalid.');
  }
  const windowAfterExclusive = assertScheduleMinute(
    raw.window_after_exclusive,
    'schedule occurrence.windowAfterExclusive',
  );
  const throughInclusive = assertScheduleMinute(
    raw.through_inclusive,
    'schedule occurrence.throughInclusive',
  );
  const loginOnly = expected.cause.loginMode === 'only';
  const scannedMinuteCount = assertNonnegativeSafeInteger(
    raw.scanned_minute_count,
    'schedule occurrence.scannedMinuteCount',
  );
  if (
    (loginOnly
      ? expected.cause.scheduledAt < windowAfterExclusive ||
        expected.cause.scheduledAt !== throughInclusive ||
        raw.skipped !== null
      : expected.cause.scheduledAt <= windowAfterExclusive) ||
    expected.cause.scheduledAt > throughInclusive ||
    (expected.cause.loginMode &&
      (schemaVersion !== 2 ||
        expected.cause.scheduledAt !== throughInclusive)) ||
    (joined && expected.cause.scheduledAt !== throughInclusive) ||
    scannedMinuteCount > SCHEDULE_OCCURRENCE_MAX_SCAN_MINUTES ||
    scannedMinuteCount !==
      (throughInclusive - windowAfterExclusive) / SCHEDULE_MINUTE_MS
  ) {
    throw new Error('Schedule occurrence window is invalid.');
  }
  const skipped = normalizeSkipped(
    raw.skipped,
    windowAfterExclusive,
    expected.cause.scheduledAt,
    scannedMinuteCount,
  );
  const createdAt = normalizeTimestamp(
    raw.created_at,
    'schedule occurrence.createdAt',
  );
  if (
    createdAt < throughInclusive ||
    (loginOnly && floorScheduleMinute(createdAt) !== throughInclusive)
  ) {
    throw new Error('Schedule occurrence creation precedes its scan window.');
  }
  const coordinatorAuthority =
    schemaVersion !== 1
      ? assertCoordinatorAuthorityToken(
          raw.coordinator_authority,
          'schedule occurrence.coordinatorAuthority',
        )
      : undefined;
  if (
    coordinatorAuthority !== undefined &&
    coordinatorAuthority.appId !== expected.appId
  ) {
    throw new Error(
      'Schedule occurrence coordinator authority does not match its application.',
    );
  }
  return Object.freeze({
    ...expected,
    ...(joined ? { runId: raw.run_id_value, runNowId: raw.run_now_id } : {}),
    occurrenceId: expected.cause.occurrenceId,
    scheduledAt: expected.cause.scheduledAt,
    windowAfterExclusive,
    throughInclusive,
    scannedMinuteCount,
    skipped,
    createdAt,
    ...(coordinatorAuthority === undefined ? {} : { coordinatorAuthority }),
  });
}

/** @param {Readonly<Record<string, any>>} occurrence */
function occurrenceRecord(occurrence) {
  const coordinatorAuthority =
    occurrence.coordinatorAuthority === undefined
      ? undefined
      : assertCoordinatorAuthorityToken(
          occurrence.coordinatorAuthority,
          'schedule occurrence.coordinatorAuthority',
        );
  if (
    coordinatorAuthority !== undefined &&
    coordinatorAuthority.appId !== occurrence.appId
  ) {
    throw new TypeError(
      'schedule occurrence coordinatorAuthority must bind its appId.',
    );
  }
  return {
    [KEY_NAME]: occurrencePartition(occurrence.occurrenceId),
    [SORT_KEY_NAME]: OCCURRENCE_SORT_KEY,
    schema_version: occurrence.runNowId
      ? 3
      : coordinatorAuthority === undefined
        ? 1
        : 2,
    record_kind: 'schedule-occurrence',
    app_id: occurrence.appId,
    schedule_id: occurrence.scheduleId,
    revision_id: occurrence.revisionId,
    definition_id: occurrence.definitionId,
    workflow_id: occurrence.workflowId,
    plan_id: occurrence.planId,
    run_id_value: occurrence.runId,
    occurrence_id: occurrence.occurrenceId,
    scheduled_at: occurrence.scheduledAt,
    window_after_exclusive: occurrence.windowAfterExclusive,
    through_inclusive: occurrence.throughInclusive,
    scanned_minute_count: occurrence.scannedMinuteCount,
    skipped: occurrence.skipped,
    cause: occurrence.cause,
    created_at: occurrence.createdAt,
    ...(coordinatorAuthority === undefined
      ? {}
      : { coordinator_authority: coordinatorAuthority }),
    ...(occurrence.runNowId ? { run_now_id: occurrence.runNowId } : {}),
  };
}

/** @param {Readonly<Record<string, any>>} left @param {Readonly<Record<string, any>>} right */
function sameOccurrenceRequest(left, right) {
  /** @param {Readonly<Record<string, any>>} value */
  const withoutCreatedAt = (value) => {
    const {
      createdAt: _createdAt,
      coordinatorAuthority: _coordinatorAuthority,
      ...identity
    } = value;
    return identity;
  };
  return hasSameCanonicalJson(withoutCreatedAt(left), withoutCreatedAt(right));
}

/**
 * Attach the exact authority that will fence a new combined admission. Legacy
 * and unbound occurrences intentionally omit authorship instead of treating
 * epoch zero or a later coordinator as historical provenance.
 * @param {Readonly<Record<string, any>>} occurrence
 * @param {import('./coordinator-authority.js').CoordinatorAuthorityToken | undefined} coordinatorAuthority
 */
function occurrenceWithCoordinatorAuthority(occurrence, coordinatorAuthority) {
  const {
    coordinatorAuthority: _retainedCoordinatorAuthority,
    ...logicalOccurrence
  } = occurrence;
  return Object.freeze({
    ...logicalOccurrence,
    ...(coordinatorAuthority === undefined ? {} : { coordinatorAuthority }),
  });
}

/** @param {unknown} prepared @param {unknown} expected @param {unknown} context */
function preparedMetadata(prepared, expected, context) {
  if (!prepared || typeof prepared !== 'object') {
    throw new TypeError('prepared schedule workflow admission is invalid.');
  }
  const metadata = PREPARED_ADMISSIONS.get(prepared);
  if (!metadata) {
    throw new TypeError(
      'prepared schedule workflow admission was not created by this module.',
    );
  }
  assertInputKeys(
    context,
    ['db', 'tableName'],
    ['coordinatorAuthority'],
    'prepared schedule workflow admission store context',
  );
  const store = /** @type {Record<string, any>} */ (context);
  if (store.db !== metadata.db || store.tableName !== metadata.tableName) {
    throw new TypeError(
      'prepared schedule workflow admission belongs to another durable store.',
    );
  }
  const normalizedExpected = normalizeExpected(expected);
  if (!hasSameCanonicalJson(metadata.expected, normalizedExpected)) {
    throw new TypeError(
      'prepared schedule workflow admission expected identity changed.',
    );
  }
  const contextAuthority =
    store.coordinatorAuthority === undefined
      ? undefined
      : assertCoordinatorAuthorityToken(
          store.coordinatorAuthority,
          'prepared schedule workflow admission context.coordinatorAuthority',
        );
  if (
    (contextAuthority && contextAuthority.appId !== normalizedExpected.appId) ||
    (metadata.coordinatorAuthority &&
      (!contextAuthority ||
        !hasSameCanonicalJson(metadata.coordinatorAuthority, contextAuthority)))
  ) {
    throw new TypeError(
      'prepared schedule workflow admission coordinator authority must match its consuming execution ledger.',
    );
  }
  return { metadata, contextAuthority };
}

/**
 * Resolve private schedule-control transaction material for execution-ledger.
 * A bound admission requires the same stable token in its consuming ledger;
 * that ledger adds the single authority item check to the combined transaction.
 * @param {unknown} prepared - Opaque prepared admission.
 * @param {unknown} expected - Exact caller-owned workflow identity.
 * @param {{db: import('../storage/base.js').DBClient, tableName: string, coordinatorAuthority?: import('./coordinator-authority.js').CoordinatorAuthorityToken | import('./coordinator-authority.js').CoordinatorAuthoritySnapshot}} context - Exact execution-ledger store and authority binding.
 * @returns {Readonly<{mode: 'create'|'replay', coordinatorAuthority?: import('./coordinator-authority.js').CoordinatorAuthorityToken, conditionChecks: readonly import('../storage/base.js').TransactionConditionCheck[], putRequests: readonly import('../storage/base.js').TransactionPutRequest[]}>}
 */
export function resolvePreparedScheduleWorkflowAdmission(
  prepared,
  expected,
  context,
) {
  const { metadata, contextAuthority } = preparedMetadata(
    prepared,
    expected,
    context,
  );
  const occurrence =
    metadata.mode === 'create'
      ? occurrenceWithCoordinatorAuthority(
          metadata.occurrence,
          contextAuthority,
        )
      : metadata.occurrence;
  const occurrenceChanged = !hasSameCanonicalJson(
    occurrence.coordinatorAuthority ?? null,
    metadata.occurrence.coordinatorAuthority ?? null,
  );
  const putRequests =
    metadata.mode === 'create' && occurrenceChanged
      ? Object.freeze(
          metadata.putRequests.map(
            (/** @type {Record<string, any>} */ request) =>
              request.record?.record_kind === 'schedule-occurrence'
                ? deepFreeze({
                    ...request,
                    record: occurrenceRecord(occurrence),
                  })
                : request,
          ),
        )
      : metadata.putRequests;
  const retainedAuthority = occurrence.coordinatorAuthority;
  return Object.freeze({
    mode: metadata.mode,
    ...(retainedAuthority === undefined
      ? {}
      : { coordinatorAuthority: retainedAuthority }),
    conditionChecks: metadata.conditionChecks,
    putRequests,
  });
}

/**
 * Classify the durable result after an ambiguous execution-ledger response.
 * @param {unknown} prepared - Opaque prepared admission.
 * @param {unknown} expected - Exact caller-owned workflow identity.
 * @param {{db: import('../storage/base.js').DBClient, tableName: string, coordinatorAuthority?: import('./coordinator-authority.js').CoordinatorAuthorityToken | import('./coordinator-authority.js').CoordinatorAuthoritySnapshot}} context - Exact execution-ledger store and authority binding.
 * @returns {Promise<Readonly<{status: 'absent'|'exact'|'conflict', occurrence?: Readonly<Record<string, any>>}>>}
 */
export async function reconcilePreparedScheduleWorkflowAdmission(
  prepared,
  expected,
  context,
) {
  const { metadata } = preparedMetadata(prepared, expected, context);
  const occurrence = await metadata.readOccurrence(
    metadata.expected.cause.occurrenceId,
  );
  if (!occurrence) return Object.freeze({ status: 'absent' });
  if (!sameOccurrenceRequest(occurrence, metadata.occurrence)) {
    return Object.freeze({ status: 'conflict' });
  }
  return Object.freeze({ status: 'exact', occurrence });
}

/**
 * Create the durable schedule cursor and occurrence-control kernel.
 * @param {{db: import('../storage/base.js').DBClient, tableName: string, coordinatorAuthority?: import('./coordinator-authority.js').CoordinatorAuthorityToken | import('./coordinator-authority.js').CoordinatorAuthoritySnapshot, now?: () => number}} options - Store dependencies.
 */
export function createScheduleControl({
  db,
  tableName,
  coordinatorAuthority,
  now = () => Date.now(),
}) {
  if (
    !db ||
    typeof db.get !== 'function' ||
    typeof db.transactionWrite !== 'function'
  ) {
    throw new TypeError(
      'createScheduleControl requires a DB client with get and transactionWrite.',
    );
  }
  if (typeof tableName !== 'string' || !tableName.trim()) {
    throw new TypeError('createScheduleControl requires a tableName.');
  }
  if (typeof now !== 'function') {
    throw new TypeError('createScheduleControl now must be a function.');
  }
  const resolvedTableName = tableName.trim();
  const resolvedCoordinatorAuthority =
    coordinatorAuthority === undefined
      ? undefined
      : assertCoordinatorAuthorityToken(
          coordinatorAuthority,
          'createScheduleControl.coordinatorAuthority',
        );
  const coordinatorQuiescenceBarrier = createCoordinatorQuiescenceBarrier({
    db,
    tableName: resolvedTableName,
  });

  /** @param {string} appId */
  function assertCoordinatorAppScope(appId) {
    if (
      resolvedCoordinatorAuthority &&
      resolvedCoordinatorAuthority.appId !== appId
    ) {
      throw new TypeError(
        'Schedule control coordinator authority must bind the mutated appId.',
      );
    }
  }

  /**
   * Check the stable active authority tuple in the same transaction as every
   * cursor mutation, alongside the existing application and local-owner
   * fences. A diagnostic read before the transaction cannot provide fencing.
   * @param {import('../storage/base.js').TransactionWriteParams} params
   * @param {string} appId
   */
  async function transactionWrite(params, appId) {
    assertCoordinatorAppScope(appId);
    const conditionChecks = [...(params.conditionChecks || [])];
    if (resolvedCoordinatorAuthority) {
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
   * Diagnose a failed conditional transaction only after callers preserve an
   * exact known result. Successful and write-free replays do not need a later
   * authority read that could hide their already accepted result.
   * @param {unknown} error
   */
  async function assertCurrentCoordinatorAuthorityAfterFailure(error) {
    if (!resolvedCoordinatorAuthority || !isConditionalCheckFailed(error)) {
      return;
    }
    await assertCoordinatorAuthorityCurrent({
      db,
      tableName: resolvedTableName,
      authority: resolvedCoordinatorAuthority,
    });
  }

  /**
   * Diagnose a barrier race after the exact durable winner and coordinator
   * authority have had precedence. A currently OPEN barrier does not explain
   * the failed exact fence, so the original conditional failure remains.
   * @param {unknown} error
   * @param {string} appId
   */
  async function assertCoordinatorAdmissionOpenAfterFailure(error, appId) {
    if (!isConditionalCheckFailed(error)) return;
    await coordinatorQuiescenceBarrier.prepareFreshAdmission({ appId });
  }

  /**
   * Preserve stale-authority precedence when a fresh mutation observes an
   * already CLOSED barrier. OPEN observations remain transactionally fenced.
   * @param {string} appId
   * @param {string} revisionId
   */
  async function prepareCoordinatorAdmission(appId, revisionId) {
    try {
      const admission =
        await coordinatorQuiescenceBarrier.prepareFreshAdmission({
          appId,
        });
      assertLocalAdmissionRevision(admission.barrier, revisionId);
      return admission;
    } catch (error) {
      if (
        resolvedCoordinatorAuthority &&
        error instanceof CoordinatorQuiescenceBarrierClosedError
      ) {
        await assertCoordinatorAuthorityCurrent({
          db,
          tableName: resolvedTableName,
          authority: resolvedCoordinatorAuthority,
        });
      }
      throw error;
    }
  }

  /** @param {string} appId @param {string} scheduleId */
  async function readCursor(appId, scheduleId) {
    const record = await db.get({
      tableName: resolvedTableName,
      keyName: KEY_NAME,
      keyValue: cursorPartition(appId, scheduleId),
      sortKeyName: SORT_KEY_NAME,
      sortKeyValue: CURSOR_SORT_KEY,
      consistentRead: true,
    });
    return record ? cursorFromRecord(record, appId, scheduleId) : null;
  }

  /**
   * An immutable per-session index is committed with the occurrence, run
   * and cursor. It survives a new revision or a reset of the calendar.
   * @param {string} appId
   * @param {string} scheduleId
   * @param {string} sessionId
   */
  function loginKey(appId, scheduleId, sessionId) {
    assertLogicalId(appId);
    assertLogicalId(scheduleId);
    assertDomainSeparatedSha256Id(sessionId, 'wls1');
    return {
      [KEY_NAME]: cursorPartition(appId, scheduleId),
      [SORT_KEY_NAME]: `schedule-control/v1/login/${sessionId}`,
    };
  }

  /** @param {{appId: string, scheduleId: string, sessionId: string}} input */
  async function loginIndex(input) {
    const key = loginKey(input.appId, input.scheduleId, input.sessionId);
    const row = await db.get({
      tableName: resolvedTableName,
      keyName: KEY_NAME,
      keyValue: key[KEY_NAME],
      sortKeyName: SORT_KEY_NAME,
      sortKeyValue: key[SORT_KEY_NAME],
      consistentRead: true,
    });
    if (!row) return null;
    assertScheduleOccurrenceId(row.occurrence_id);
    if (
      !hasSameCanonicalJson(row, { ...key, occurrence_id: row.occurrence_id })
    ) {
      throw new Error('Invalid schedule login index.');
    }
    return row.occurrence_id;
  }

  /**
   * Verify the immutable creating run-now request referenced by a hold or
   * joined occurrence.
   * @param {{requestId: string, appId: string, scheduleId: string, revisionId: string, definitionId: string, workflowId?: string}} expected
   */
  async function verifyRunNowOriginRequest(expected) {
    assertRunNowId(expected.requestId, 'run-now requestId');
    const stored = await readIndexedRequest(
      { db, tableName: resolvedTableName },
      expected.appId,
      expected.requestId,
    );
    if (!stored) {
      throw new Error('Schedule run-now request record is missing.');
    }
    const row = cloneBoundedJsonObject(
      stored,
      RECORD_MAX_BYTES,
      'run-now request record',
    );
    assertExactKeys(
      row,
      RUN_NOW_REQUEST_STORAGE_KEYS,
      'run-now request record',
    );
    assertLogicalId(row.workflow_id, 'run-now request.workflowId');
    const createdAt = normalizeTimestamp(
      row.created_at,
      'run-now request.createdAt',
    );
    if (
      (expected.workflowId !== undefined &&
        row.workflow_id !== expected.workflowId) ||
      !hasSameCanonicalJson(row, {
        [KEY_NAME]: expected.requestId,
        [SORT_KEY_NAME]: RUN_NOW_REQUEST_SORT_KEY,
        schema_version: 1,
        record_kind: 'schedule-run-now-request',
        app_id: expected.appId,
        schedule_id: expected.scheduleId,
        revision_id: expected.revisionId,
        definition_id: expected.definitionId,
        workflow_id: row.workflow_id,
        origin_id: expected.requestId,
        decision: 'created',
        created_at: createdAt,
      })
    ) {
      throw new Error('Schedule run-now request record is invalid.');
    }
    return row;
  }

  /** @param {string} occurrenceId */
  async function readOccurrence(occurrenceId) {
    assertScheduleOccurrenceId(occurrenceId);
    const record = await db.get({
      tableName: resolvedTableName,
      keyName: KEY_NAME,
      keyValue: occurrencePartition(occurrenceId),
      sortKeyName: SORT_KEY_NAME,
      sortKeyValue: OCCURRENCE_SORT_KEY,
      consistentRead: true,
    });
    if (!record) return null;
    const occurrence = occurrenceFromRecord(record);
    const sessionId = occurrence.cause.loginSessionId;
    if (
      occurrence.occurrenceId !== occurrenceId ||
      (sessionId &&
        (await loginIndex({ ...occurrence, sessionId })) !== occurrenceId)
    ) {
      throw new Error('Schedule occurrence does not match its index.');
    }
    if (occurrence.runNowId) {
      await verifyRunNowOriginRequest({
        requestId: occurrence.runNowId,
        appId: occurrence.appId,
        scheduleId: occurrence.scheduleId,
        revisionId: occurrence.revisionId,
        definitionId: occurrence.definitionId,
        workflowId: occurrence.workflowId,
      });
    }
    return occurrence;
  }

  /** @param {{appId: string, scheduleId: string, sessionId: string}} input */
  async function getLoginOccurrence(input) {
    const id = await loginIndex(input);
    if (!id) return null;
    const receipt = await readOccurrence(id);
    if (
      receipt?.appId !== input.appId ||
      receipt.scheduleId !== input.scheduleId ||
      receipt.cause.loginSessionId !== input.sessionId
    ) {
      throw new Error('Unverified schedule login occurrence.');
    }
    return receipt;
  }

  /**
   * Validate the saved login even when a new binding or a later calendar
   * occurrence hides it from `last`. readOccurrence checks the session index.
   * @param {Readonly<Record<string, any>>} cursor
   */
  async function getCursorLogin(cursor) {
    const id = cursor.loginOccurrenceId ?? cursor.priorLoginOccurrenceId;
    if (!id) return null;
    const receipt = await readOccurrence(id);
    if (
      !receipt?.cause.loginMode ||
      receipt.appId !== cursor.appId ||
      receipt.scheduleId !== cursor.scheduleId ||
      (cursor.priorLoginOccurrenceId
        ? receipt.scheduledAt > cursor.activationBoundary
        : receipt.definitionId !== cursor.definitionId ||
          receipt.revisionId !== cursor.revisionId ||
          receipt.scheduledAt !== cursor.loginScheduledAt)
    ) {
      throw new Error('Cannot verify the schedule login cursor.');
    }
    return receipt;
  }

  /** @param {{appId: string, scheduleId: string}} input */
  async function getCursor(input) {
    assertInputKeys(input, ['appId', 'scheduleId'], [], 'getCursor');
    assertLogicalId(input?.appId, 'getCursor.appId');
    assertLogicalId(input?.scheduleId, 'getCursor.scheduleId');
    return await readCursor(input.appId, input.scheduleId);
  }

  /**
   * Bind a schedule to one selected revision. Definition changes reset the
   * scan boundary; exact replay retains progress.
   * @param {{appId: string, scheduleId: string, revisionId: string, definitionId: string, owner: Readonly<Record<string, any>>, observedAt?: number}} input
   */
  async function activate(input) {
    assertInputKeys(
      input,
      ['appId', 'scheduleId', 'revisionId', 'definitionId', 'owner'],
      ['observedAt'],
      'activate',
    );
    const { appId, scheduleId, revisionId, definitionId } = input;
    assertLogicalId(appId, 'activate.appId');
    assertCoordinatorAppScope(appId);
    assertLogicalId(scheduleId, 'activate.scheduleId');
    assertApplicationRevisionId(revisionId, 'activate.revisionId');
    assertScheduleDefinitionId(definitionId, 'activate.definitionId');
    const owner = normalizeOwner(input.owner, appId);
    const observedAt = normalizeTimestamp(
      input.observedAt ?? now(),
      'activate.observedAt',
    );
    const current = await readCursor(appId, scheduleId);
    // Wall clocks can regress across NTP correction or process restart.
    // Existing cursor progress is authoritative; a changed definition starts
    // no earlier than its last durable observation.
    const effectiveObservedAt = current
      ? Math.max(observedAt, current.updatedAt)
      : observedAt;
    const sameDefinition =
      current?.revisionId === revisionId &&
      current.definitionId === definitionId;
    const next = sameDefinition
      ? current
      : normalizeCursor({
          appId,
          scheduleId,
          revisionId,
          definitionId,
          activationBoundary: floorScheduleMinute(effectiveObservedAt),
          horizon: floorScheduleMinute(effectiveObservedAt),
          version: current ? current.version + 1 : 1,
          ...priorLogin(current),
          updatedAt: effectiveObservedAt,
        });
    if (sameDefinition) {
      const admissionFence = await getLocalApplicationRunCreationFence({
        db,
        tableName: resolvedTableName,
        appId,
        revisionId,
      });
      try {
        await transactionWrite(
          {
            tableName: resolvedTableName,
            conditionChecks: [
              admissionFence,
              ownerFence(owner),
              cursorFence(current),
            ],
          },
          appId,
        );
        return Object.freeze({ applied: false, cursor: current });
      } catch (error) {
        await assertCurrentCoordinatorAuthorityAfterFailure(error);
        throw error;
      }
    }
    const coordinatorAdmission = await prepareCoordinatorAdmission(
      appId,
      revisionId,
    );
    // Resume verifies every cursor and handoff writes every new binding
    // before reopening. A missing or different cursor here means lost
    // evidence; first activation would silently discard the missed window.
    if (isLocalAdmission(coordinatorAdmission.barrier)) {
      throw new Error(
        `Cannot verify the selected schedule cursor: ${scheduleId}`,
      );
    }
    const admissionFence = await getLocalApplicationRunCreationFence({
      db,
      tableName: resolvedTableName,
      appId,
      revisionId,
    });
    try {
      await transactionWrite(
        {
          tableName: resolvedTableName,
          conditionChecks: [
            coordinatorAdmission.conditionCheck,
            admissionFence,
            ownerFence(owner),
          ],
          putRequests: [
            {
              keyName: KEY_NAME,
              sortKeyName: SORT_KEY_NAME,
              record: cursorRecord(next),
              conditions: current
                ? cursorFence(current).conditions
                : [notExists(SORT_KEY_NAME)],
            },
          ],
        },
        appId,
      );
    } catch (error) {
      await assertCurrentCoordinatorAuthorityAfterFailure(error);
      await assertCoordinatorAdmissionOpenAfterFailure(error, appId);
      throw error;
    }
    return Object.freeze({ applied: true, cursor: next });
  }

  /**
   * CAS-advance a window that contained no due occurrence.
   * @param {{expectedCursor: Readonly<Record<string, any>>, throughInclusive: number, owner: Readonly<Record<string, any>>, observedAt?: number}} input
   */
  async function advance(input) {
    assertInputKeys(
      input,
      ['expectedCursor', 'throughInclusive', 'owner'],
      ['observedAt'],
      'advance',
    );
    const expected = normalizeCursor(input?.expectedCursor);
    assertCoordinatorAppScope(expected.appId);
    const throughInclusive = assertScheduleMinute(
      input?.throughInclusive,
      'advance.throughInclusive',
    );
    if (throughInclusive < expected.horizon) {
      throw new TypeError('advance.throughInclusive must not precede horizon.');
    }
    if (
      (throughInclusive - expected.horizon) / SCHEDULE_MINUTE_MS >
      SCHEDULE_OCCURRENCE_MAX_SCAN_MINUTES
    ) {
      throw new TypeError(
        'advance scan window exceeds the supported minute bound.',
      );
    }
    const owner = normalizeOwner(input.owner, expected.appId);
    const observedAt = normalizeTimestamp(
      input.observedAt ?? now(),
      'advance.observedAt',
    );
    if (observedAt < expected.updatedAt || observedAt < throughInclusive) {
      throw new TypeError(
        'advance.observedAt must not precede cursor updatedAt or throughInclusive.',
      );
    }
    if (throughInclusive === expected.horizon) {
      const admissionFence = await getLocalApplicationRunCreationFence({
        db,
        tableName: resolvedTableName,
        appId: expected.appId,
        revisionId: expected.revisionId,
      });
      try {
        await transactionWrite(
          {
            tableName: resolvedTableName,
            conditionChecks: [
              admissionFence,
              ownerFence(owner),
              cursorFence(expected),
            ],
          },
          expected.appId,
        );
      } catch (error) {
        await assertCurrentCoordinatorAuthorityAfterFailure(error);
        throw error;
      }
      return Object.freeze({ applied: false, cursor: expected });
    }
    // Keep the last login proof even when no calendar slot was due. It
    // remains inspectable and corroborates the per-session index on restart.
    const next = normalizeCursor({
      ...expected,
      horizon: throughInclusive,
      version: expected.version + 1,
      updatedAt: observedAt,
    });
    const coordinatorAdmission = await prepareCoordinatorAdmission(
      expected.appId,
      expected.revisionId,
    );
    const admissionFence = await getLocalApplicationRunCreationFence({
      db,
      tableName: resolvedTableName,
      appId: expected.appId,
      revisionId: expected.revisionId,
    });
    try {
      await transactionWrite(
        {
          tableName: resolvedTableName,
          conditionChecks: [
            coordinatorAdmission.conditionCheck,
            admissionFence,
            ownerFence(owner),
          ],
          putRequests: [
            {
              keyName: KEY_NAME,
              sortKeyName: SORT_KEY_NAME,
              record: cursorRecord(next),
              conditions: cursorFence(expected).conditions,
            },
          ],
        },
        expected.appId,
      );
    } catch (error) {
      const current = await readCursor(expected.appId, expected.scheduleId);
      if (
        resolvedCoordinatorAuthority &&
        current &&
        hasSameCanonicalJson(current, next)
      ) {
        // The exact requested cursor is already durable. Returning this
        // read-only result must not be hidden by a takeover after commit or
        // cause another transaction under the predecessor's stale token.
        return Object.freeze({ applied: false, cursor: current });
      }
      if (
        current &&
        current.revisionId === expected.revisionId &&
        current.definitionId === expected.definitionId &&
        current.activationBoundary === expected.activationBoundary &&
        current.horizon >= throughInclusive &&
        current.version > expected.version
      ) {
        await assertCurrentCoordinatorAuthorityAfterFailure(error);
        const currentAdmissionFence = await getLocalApplicationRunCreationFence(
          {
            db,
            tableName: resolvedTableName,
            appId: current.appId,
            revisionId: current.revisionId,
          },
        );
        try {
          await transactionWrite(
            {
              tableName: resolvedTableName,
              conditionChecks: [
                currentAdmissionFence,
                ownerFence(owner),
                cursorFence(current),
              ],
            },
            current.appId,
          );
        } catch (replayError) {
          await assertCurrentCoordinatorAuthorityAfterFailure(replayError);
          throw replayError;
        }
        return Object.freeze({ applied: false, cursor: current });
      }
      await assertCurrentCoordinatorAuthorityAfterFailure(error);
      await assertCoordinatorAdmissionOpenAfterFailure(error, expected.appId);
      throw error;
    }
    return Object.freeze({ applied: true, cursor: next });
  }

  /**
   * Prepare the schedule rows that execution-ledger will append atomically with
   * a new workflow run.
   * @param {{expectedCursor: Readonly<Record<string, any>>, scheduledAt: number, throughInclusive: number, skipped: null | {count: number, firstScheduledAtMs: number, lastScheduledAtMs: number}, workflowId: string, planId: string, runId: string, cause: unknown, owner: Readonly<Record<string, any>>, observedAt?: number}} input
   */
  async function prepareWorkflowAdmission(input) {
    assertInputKeys(
      input,
      [
        'expectedCursor',
        'scheduledAt',
        'throughInclusive',
        'skipped',
        'workflowId',
        'planId',
        'runId',
        'cause',
        'owner',
      ],
      ['observedAt'],
      'prepareWorkflowAdmission',
    );
    const cursor = normalizeCursor(input?.expectedCursor);
    assertCoordinatorAppScope(cursor.appId);
    assertLogicalId(input?.workflowId, 'prepareWorkflowAdmission.workflowId');
    assertWorkflowPlanId(input?.planId, 'prepareWorkflowAdmission.planId');
    assertWorkflowRunId(input?.runId, 'prepareWorkflowAdmission.runId');
    const cause = normalizeScheduleRunCause(input?.cause, {
      appId: cursor.appId,
      label: 'prepareWorkflowAdmission.cause',
    });
    const scheduledAt = assertScheduleMinute(
      input?.scheduledAt,
      'prepareWorkflowAdmission.scheduledAt',
    );
    const throughInclusive = assertScheduleMinute(
      input?.throughInclusive,
      'prepareWorkflowAdmission.throughInclusive',
    );
    const loginOnly = cause.loginMode === 'only';
    if (
      cause.scheduleId !== cursor.scheduleId ||
      cause.definitionId !== cursor.definitionId ||
      cause.scheduledAt !== scheduledAt ||
      (cause.loginMode &&
        (!resolvedCoordinatorAuthority || scheduledAt !== throughInclusive)) ||
      (loginOnly
        ? scheduledAt < cursor.horizon ||
          scheduledAt !== throughInclusive ||
          input.skipped !== null
        : scheduledAt <= cursor.horizon) ||
      scheduledAt > throughInclusive
    ) {
      throw new TypeError(
        'prepared schedule occurrence does not match its cursor or evaluated window.',
      );
    }
    const scannedMinuteCount =
      (throughInclusive - cursor.horizon) / SCHEDULE_MINUTE_MS;
    if (
      !Number.isSafeInteger(scannedMinuteCount) ||
      scannedMinuteCount < (loginOnly ? 0 : 1) ||
      scannedMinuteCount > SCHEDULE_OCCURRENCE_MAX_SCAN_MINUTES
    ) {
      throw new TypeError(
        'prepared schedule occurrence scan window is outside the supported bound.',
      );
    }
    const skipped = normalizeSkipped(
      input.skipped,
      cursor.horizon,
      scheduledAt,
      scannedMinuteCount,
    );
    const owner = normalizeOwner(input.owner, cursor.appId);
    const observedAt = normalizeTimestamp(
      input.observedAt ?? now(),
      'prepareWorkflowAdmission.observedAt',
    );
    if (
      observedAt < cursor.updatedAt ||
      observedAt < throughInclusive ||
      (loginOnly && floorScheduleMinute(observedAt) !== throughInclusive)
    ) {
      throw new TypeError(
        'prepareWorkflowAdmission.observedAt must not precede cursor updatedAt or throughInclusive.',
      );
    }
    const expected = normalizeExpected({
      appId: cursor.appId,
      revisionId: cursor.revisionId,
      scheduleId: cursor.scheduleId,
      definitionId: cursor.definitionId,
      workflowId: input.workflowId,
      planId: input.planId,
      runId: input.runId,
      cause,
    });
    let occurrence = Object.freeze({
      ...expected,
      occurrenceId: cause.occurrenceId,
      scheduledAt,
      windowAfterExclusive: cursor.horizon,
      throughInclusive,
      scannedMinuteCount,
      skipped,
      createdAt: observedAt,
      ...(resolvedCoordinatorAuthority === undefined
        ? {}
        : { coordinatorAuthority: resolvedCoordinatorAuthority }),
    });
    const current = await readOccurrence(cause.occurrenceId);
    let mode;
    let conditionChecks;
    let putRequests;
    if (current) {
      if (!sameOccurrenceRequest(current, occurrence)) {
        throw new Error(
          `Schedule occurrence conflicts with durable state: ${cause.occurrenceId}`,
        );
      }
      mode = /** @type {'replay'} */ ('replay');
      conditionChecks = Object.freeze([]);
      putRequests = Object.freeze([]);
      occurrence = current;
    } else {
      mode = /** @type {'create'} */ ('create');
      const coordinatorAdmission = await prepareCoordinatorAdmission(
        cursor.appId,
        cursor.revisionId,
      );
      const { priorLoginOccurrenceId: _prior, ...currentBinding } = cursor;
      const nextCursor = normalizeCursor({
        ...(cause.loginMode ? currentBinding : cursor),
        ...(cause.loginMode
          ? {
              loginOccurrenceId: cause.occurrenceId,
              loginScheduledAt: scheduledAt,
            }
          : {}),
        horizon: throughInclusive,
        version: cursor.version + 1,
        updatedAt: observedAt,
      });
      conditionChecks = Object.freeze([
        coordinatorAdmission.conditionCheck,
        ownerFence(owner),
      ]);
      putRequests = Object.freeze([
        deepFreeze({
          keyName: KEY_NAME,
          sortKeyName: SORT_KEY_NAME,
          record: cursorRecord(nextCursor),
          conditions: cursorFence(cursor).conditions,
        }),
        deepFreeze({
          keyName: KEY_NAME,
          sortKeyName: SORT_KEY_NAME,
          record: occurrenceRecord(occurrence),
          conditions: [notExists(SORT_KEY_NAME)],
        }),
        ...(cause.loginSessionId
          ? [
              deepFreeze({
                keyName: KEY_NAME,
                sortKeyName: SORT_KEY_NAME,
                record: {
                  ...loginKey(
                    cursor.appId,
                    cursor.scheduleId,
                    cause.loginSessionId,
                  ),
                  occurrence_id: cause.occurrenceId,
                },
                conditions: [notExists(SORT_KEY_NAME)],
              }),
            ]
          : []),
      ]);
    }
    const prepared = Object.freeze({ mode, occurrence });
    PREPARED_ADMISSIONS.set(prepared, {
      db,
      tableName: resolvedTableName,
      coordinatorAuthority: resolvedCoordinatorAuthority,
      mode,
      expected,
      occurrence,
      conditionChecks,
      putRequests,
      readOccurrence,
    });
    return prepared;
  }

  /**
   * Read the run-now request holding this exact cursor version.
   * @param {Readonly<Record<string, any>>} expectedCursor
   * @returns {Promise<Readonly<{requestId: string, joined: boolean}> | null>}
   */
  async function getRunNowHold(expectedCursor) {
    const cursor = normalizeCursor(expectedCursor);
    const key = {
      tableName: resolvedTableName,
      keyName: KEY_NAME,
      keyValue: cursorPartition(cursor.appId, cursor.scheduleId),
      sortKeyName: SORT_KEY_NAME,
      consistentRead: true,
    };
    const row = await db.get({ ...key, sortKeyValue: RUN_NOW_HOLD_SORT_KEY });
    const index = await db.get({ ...key, sortKeyValue: holdIndexKey(cursor) });
    if (index && (!row || row.cursor_version !== cursor.version)) {
      const current = await readCursor(cursor.appId, cursor.scheduleId);
      if (current && current.version > cursor.version) return null;
      throw new Error(
        row
          ? 'Schedule run-now hold record is invalid.'
          : 'Schedule run-now hold record is missing.',
      );
    }
    if (row) {
      const parsed = parseRunNowHoldRecord(row, cursor);
      if (parsed.cursorVersion > cursor.version) {
        const current = await readCursor(cursor.appId, cursor.scheduleId);
        if (!current || parsed.cursorVersion > current.version) {
          throw new Error('Schedule run-now hold record is invalid.');
        }
        return null;
      }
      if (parsed.cursorVersion === cursor.version) {
        const { requestId, joined } = parsed;
        if (
          !index ||
          !hasSameCanonicalJson(
            index,
            holdIndexPut(cursor, requestId, joined).record,
          ) ||
          !hasSameCanonicalJson(
            row,
            runNowHoldRecord(cursor, requestId, joined),
          )
        ) {
          throw new Error('Schedule run-now hold record is invalid.');
        }
        const request = await verifyRunNowOriginRequest({
          requestId,
          appId: cursor.appId,
          scheduleId: cursor.scheduleId,
          revisionId: cursor.revisionId,
          definitionId: cursor.definitionId,
        });
        if (joined) {
          if (
            cursor.horizon !== cursor.activationBoundary ||
            cursor.loginOccurrenceId !== undefined
          ) {
            throw new Error('Schedule run-now hold record is invalid.');
          }
          const occurrenceId = createScheduleOccurrenceId({
            appId: cursor.appId,
            scheduleId: cursor.scheduleId,
            scheduledAt: cursor.activationBoundary,
          });
          const occurrence = await readOccurrence(occurrenceId);
          if (
            !occurrence ||
            occurrence.runNowId !== requestId ||
            occurrence.appId !== cursor.appId ||
            occurrence.scheduleId !== cursor.scheduleId ||
            occurrence.revisionId !== cursor.revisionId ||
            occurrence.definitionId !== cursor.definitionId ||
            occurrence.workflowId !== request.workflow_id ||
            occurrence.scheduledAt !== cursor.activationBoundary ||
            occurrence.throughInclusive !== cursor.activationBoundary ||
            occurrence.createdAt !== cursor.updatedAt
          ) {
            throw new Error('Cannot verify joined schedule occurrence.');
          }
        } else if (
          cursor.horizon === cursor.activationBoundary &&
          cursor.loginOccurrenceId === undefined
        ) {
          const occurrenceId = createScheduleOccurrenceId({
            appId: cursor.appId,
            scheduleId: cursor.scheduleId,
            scheduledAt: cursor.activationBoundary,
          });
          const atBoundary = await readOccurrence(occurrenceId);
          if (atBoundary?.runNowId === requestId) {
            throw new Error('Schedule run-now hold record is invalid.');
          }
        }
        return Object.freeze({ requestId, joined });
      }
      if (
        !parsed.joined &&
        cursor.horizon === cursor.activationBoundary &&
        cursor.loginOccurrenceId === undefined
      ) {
        const occurrenceId = createScheduleOccurrenceId({
          appId: cursor.appId,
          scheduleId: cursor.scheduleId,
          scheduledAt: cursor.activationBoundary,
        });
        const atBoundary = await readOccurrence(occurrenceId);
        if (
          atBoundary?.runNowId === parsed.requestId &&
          atBoundary.definitionId === cursor.definitionId
        ) {
          throw new Error('Schedule run-now hold record is invalid.');
        }
      }
      return null;
    }
    if (
      cursor.horizon === cursor.activationBoundary &&
      cursor.loginOccurrenceId === undefined
    ) {
      const occurrenceId = createScheduleOccurrenceId({
        appId: cursor.appId,
        scheduleId: cursor.scheduleId,
        scheduledAt: cursor.activationBoundary,
      });
      const atBoundary = await readOccurrence(occurrenceId);
      if (
        atBoundary?.runNowId &&
        atBoundary.definitionId === cursor.definitionId
      ) {
        const current = await readCursor(cursor.appId, cursor.scheduleId);
        if (current && current.version === cursor.version) {
          throw new Error('Schedule run-now hold record is missing.');
        }
      }
    }
    return null;
  }

  /**
   * Record one due calendar slot against the active run-now work holding this
   * cursor, instead of admitting another run. The slot, its skip accounting
   * and the cursor commit together with a check of the run's exact head, so a
   * run that settles, blocks or starts cancelling first leaves the window due.
   * The slot becomes the cursor's boundary, and the hold keeps naming the run.
   * A build that predates run-now looks up slots only after the boundary, so
   * it can inspect and take over this cursor without reading the slot.
   * @param {{expectedCursor: Readonly<Record<string, any>>, scheduledAt: number, throughInclusive: number, skipped: null | {count: number, firstScheduledAtMs: number, lastScheduledAtMs: number}, workflowId: string, planId: string, runId: string, cause: unknown, owner: Readonly<Record<string, any>>, observedAt?: number, runNowId: string, activeRun: Readonly<Record<string, any>>}} input
   */
  async function joinOccurrence(input) {
    const { runNowId, activeRun, ...admission } = input;
    if (!resolvedCoordinatorAuthority) {
      throw new TypeError('joinOccurrence requires coordinator authority.');
    }
    const prepared = await prepareWorkflowAdmission(admission);
    const metadata = PREPARED_ADMISSIONS.get(prepared);
    // These rows name another run. The ledger must never author one from them.
    PREPARED_ADMISSIONS.delete(prepared);
    const { appId, revisionId, cause } = metadata.expected;
    const hold = await getRunNowHold(admission.expectedCursor);
    if (
      metadata.mode !== 'create' ||
      cause.loginMode ||
      metadata.occurrence.throughInclusive !==
        metadata.occurrence.scheduledAt ||
      hold?.requestId !== runNowId ||
      hold.joined ||
      activeRun.runId !== createRunNowRunId(appId, runNowId) ||
      activeRun.appId !== appId ||
      activeRun.revisionId !== revisionId ||
      activeRun.trigger?.workflowId !== admission.workflowId ||
      activeRun.trigger?.planId !== admission.planId ||
      activeRun.trigger?.cause !== undefined
    ) {
      throw new Error(
        `Schedule occurrence cannot join run-now work: ${cause.occurrenceId}`,
      );
    }
    const occurrence = Object.freeze({
      ...metadata.occurrence,
      runId: createRunNowRunId(appId, runNowId),
      runNowId,
    });
    const expectedCursor = normalizeCursor(admission.expectedCursor);
    // An earlier login now precedes the boundary, as after a rebinding.
    const {
      loginOccurrenceId: _login,
      loginScheduledAt: _loginAt,
      ...cursor
    } = expectedCursor;
    const nextCursor = normalizeCursor({
      ...cursor,
      ...priorLogin(expectedCursor),
      activationBoundary: occurrence.scheduledAt,
      horizon: occurrence.throughInclusive,
      version: cursor.version + 1,
      updatedAt: occurrence.createdAt,
    });
    const admissionFence = await getLocalApplicationRunCreationFence({
      db,
      tableName: resolvedTableName,
      appId,
      revisionId,
    });
    let committed = occurrence;
    try {
      await transactionWrite(
        {
          tableName: resolvedTableName,
          conditionChecks: [
            admissionFence,
            joinableRunFence(activeRun),
            ...metadata.conditionChecks,
          ],
          putRequests: [
            ...metadata.putRequests.map(
              (/** @type {Record<string, any>} */ request) => ({
                ...request,
                record:
                  request.record.record_kind === 'schedule-occurrence'
                    ? occurrenceRecord(occurrence)
                    : cursorRecord(nextCursor),
              }),
            ),
            {
              keyName: KEY_NAME,
              sortKeyName: SORT_KEY_NAME,
              record: runNowHoldRecord(nextCursor, runNowId, true),
              conditions: runNowHoldConditions(expectedCursor, runNowId, false),
            },
            holdIndexPut(nextCursor, runNowId, true),
          ],
        },
        appId,
      );
    } catch (error) {
      const retained = await readOccurrence(cause.occurrenceId);
      if (!retained || !sameOccurrenceRequest(retained, occurrence)) {
        await assertCurrentCoordinatorAuthorityAfterFailure(error);
        throw error;
      }
      if (!hasSameCanonicalJson(retained, occurrence)) {
        await assertCurrentCoordinatorAuthorityAfterFailure(error);
      }
      committed = retained;
    }
    return committed;
  }

  /** @param {{occurrenceId: string}} input */
  async function getOccurrence(input) {
    assertInputKeys(input, ['occurrenceId'], [], 'getOccurrence');
    assertScheduleOccurrenceId(
      input?.occurrenceId,
      'getOccurrence.occurrenceId',
    );
    return await readOccurrence(input.occurrenceId);
  }

  return Object.freeze({
    getCursor,
    activate,
    advance,
    prepareWorkflowAdmission,
    joinOccurrence,
    getRunNowHold,
    getOccurrence,
    getLoginOccurrence,
    getCursorLogin,
  });
}

export default {
  createScheduleControl,
  reconcilePreparedScheduleWorkflowAdmission,
  resolvePreparedScheduleWorkflowAdmission,
};

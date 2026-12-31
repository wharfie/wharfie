/* eslint-disable jsdoc/valid-types, jsdoc/require-returns-description -- TypeScript assertion signatures are not understood by the current JSDoc lint parser. */

import { assertApplicationRevisionId } from '../../contracts/application-revision.js';
import {
  assertDomainSeparatedSha256Id,
  createCanonicalJsonSha256Id,
} from '../../contracts/content-id.js';
import { cloneBoundedJsonObject } from '../../contracts/json-value.js';
import { assertLogicalId } from '../../contracts/logical-id.js';
import {
  SCHEDULE_DEFINITIONS_MAX_BYTES,
  SCHEDULE_MAX_UTC_TIMESTAMP_MS,
  SCHEDULE_MINUTE_MS,
  validateScheduleDefinition,
} from '../../contracts/schedule-definition.js';
import { assertWorkflowPlanId } from './workflow-execution-contract.js';

export const SCHEDULE_OCCURRENCE_CAUSE_SCHEMA_VERSION = 1;
const LOGIN_CAUSE_SCHEMA_VERSION = 2;
export const SCHEDULE_DEFINITION_ID_SCHEMA_VERSION = 1;
export const SCHEDULE_DEFINITION_ID_DOMAIN = 'wharfie:schedule-definition:v1';
export const SCHEDULE_OCCURRENCE_ID_DOMAIN = 'wharfie:schedule-occurrence:v1';
export const SCHEDULE_OCCURRENCE_ID_PREFIX = 'wso';
export const SCHEDULE_DEFINITION_ID_PREFIX = 'wsd';
export const SCHEDULE_OCCURRENCE_MAX_BYTES = 16 * 1024;

const SCHEDULE_CAUSE_KEYS = Object.freeze([
  'schemaVersion',
  'kind',
  'scheduleId',
  'definitionId',
  'occurrenceId',
  'scheduledAt',
]);

/**
 * @typedef {Readonly<{schemaVersion: 1|2, kind: 'schedule', scheduleId: string, definitionId: string, occurrenceId: string, scheduledAt: number, loginMode?: 'only'|'catch-up', loginSessionId?: string}>} ScheduleCause
 */

/**
 * Require one plain object to contain exactly the named data fields.
 * @param {Record<string, any>} value - Candidate object.
 * @param {readonly string[]} keys - Exact fields.
 * @param {string} label - Human-readable boundary label.
 * @returns {void}
 */
function assertExactKeys(value, keys, label) {
  const allowed = new Set(keys);
  const actual = Object.keys(value);
  if (
    actual.length !== allowed.size ||
    actual.some((key) => !allowed.has(key))
  ) {
    throw new TypeError(`${label} must contain exactly ${keys.join(', ')}.`);
  }
}

/**
 * Require a nonnegative UTC Unix timestamp on an exact minute boundary.
 * @param {unknown} value - Candidate timestamp.
 * @param {string} [label] - Human-readable boundary label.
 * @returns {number} - Exact timestamp.
 */
export function assertScheduleMinute(
  value,
  label = 'schedule occurrence scheduledAt',
) {
  if (
    !Number.isSafeInteger(value) ||
    Number(value) < 0 ||
    Number(value) > SCHEDULE_MAX_UTC_TIMESTAMP_MS ||
    Number(value) % SCHEDULE_MINUTE_MS !== 0
  ) {
    throw new TypeError(
      `${label} must be a nonnegative safe UTC Unix timestamp on an exact minute boundary.`,
    );
  }
  return Number(value);
}

/**
 * Assert one typed schedule-definition content identity.
 * @param {unknown} value - Candidate definition ID.
 * @param {string} [label] - Human-readable boundary label.
 * @returns {asserts value is string}
 */
export function assertScheduleDefinitionId(
  value,
  label = 'schedule definitionId',
) {
  assertDomainSeparatedSha256Id(value, SCHEDULE_DEFINITION_ID_PREFIX, label);
}

/**
 * Assert one typed logical schedule-occurrence identity.
 * @param {unknown} value - Candidate occurrence ID.
 * @param {string} [label] - Human-readable boundary label.
 * @returns {asserts value is string}
 */
export function assertScheduleOccurrenceId(
  value,
  label = 'schedule occurrenceId',
) {
  assertDomainSeparatedSha256Id(value, SCHEDULE_OCCURRENCE_ID_PREFIX, label);
}

/**
 * Derive the revision-bound identity of one exact schedule and its sealed
 * workflow plan. This identity is causal provenance, not logical occurrence
 * identity; changing revision, plan, cron, policy, or static input changes it.
 * @param {{appId: string, revisionId: string, scheduleId: string, planId: string, definition: unknown}} value - Definition identity inputs.
 * @returns {string} - Stable definition ID.
 */
export function createScheduleDefinitionId(value) {
  const input = cloneBoundedJsonObject(
    value,
    SCHEDULE_DEFINITIONS_MAX_BYTES,
    'schedule definition identity',
  );
  assertExactKeys(
    input,
    ['appId', 'revisionId', 'scheduleId', 'planId', 'definition'],
    'schedule definition identity',
  );
  assertLogicalId(input.appId, 'schedule definition identity.appId');
  assertApplicationRevisionId(
    input.revisionId,
    'schedule definition identity.revisionId',
  );
  assertLogicalId(input.scheduleId, 'schedule definition identity.scheduleId');
  assertWorkflowPlanId(input.planId, 'schedule definition identity.planId');
  const definition = validateScheduleDefinition(
    input.definition,
    'schedule definition identity.definition',
  );
  return createCanonicalJsonSha256Id({
    domain: SCHEDULE_DEFINITION_ID_DOMAIN,
    prefix: SCHEDULE_DEFINITION_ID_PREFIX,
    value: {
      schemaVersion: SCHEDULE_DEFINITION_ID_SCHEMA_VERSION,
      appId: input.appId,
      revisionId: input.revisionId,
      scheduleId: input.scheduleId,
      planId: input.planId,
      definition,
    },
    valuePath: 'schedule definition identity',
  });
}

/**
 * Derive one logical scheduled minute independently of revision, observation
 * time, retry count, or coordinator generation. A revision update racing the
 * same named minute must conflict or replay; it cannot mint a second logical
 * occurrence merely by changing artifact identity.
 * @param {{appId: string, scheduleId: string, scheduledAt: number}} value - Occurrence identity inputs.
 * @returns {string} - Stable occurrence ID.
 */
export function createScheduleOccurrenceId(value) {
  const input = cloneBoundedJsonObject(
    value,
    SCHEDULE_OCCURRENCE_MAX_BYTES,
    'schedule occurrence identity',
  );
  assertExactKeys(
    input,
    ['appId', 'scheduleId', 'scheduledAt'],
    'schedule occurrence identity',
  );
  assertLogicalId(input.appId, 'schedule occurrence identity.appId');
  assertLogicalId(input.scheduleId, 'schedule occurrence identity.scheduleId');
  const scheduledAt = assertScheduleMinute(
    input.scheduledAt,
    'schedule occurrence identity.scheduledAt',
  );
  return createCanonicalJsonSha256Id({
    domain: SCHEDULE_OCCURRENCE_ID_DOMAIN,
    prefix: SCHEDULE_OCCURRENCE_ID_PREFIX,
    value: {
      appId: input.appId,
      scheduleId: input.scheduleId,
      scheduledAt,
    },
    valuePath: 'schedule occurrence identity',
  });
}

/**
 * Create the authoritative causal identity embedded in a scheduled workflow
 * run. The definition digest remains revision-bound while occurrence identity
 * deliberately stays app/schedule/minute-bound.
 * A login with no missed calendar minute has its own session-bound identity.
 * Catch-up always keeps the calendar minute's ordinary occurrence identity.
 * @param {{appId: string, scheduleId: string, definitionId: string, scheduledAt: number, loginMode?: 'only'|'catch-up', loginSessionId?: string}} value - Cause inputs.
 * @returns {ScheduleCause} - Frozen schedule cause.
 */
export function createScheduleRunCause(value) {
  const input = cloneBoundedJsonObject(
    value,
    SCHEDULE_OCCURRENCE_MAX_BYTES,
    'schedule run cause input',
  );
  const login = Object.hasOwn(input, 'loginMode');
  assertExactKeys(
    input,
    [
      'appId',
      'scheduleId',
      'definitionId',
      'scheduledAt',
      ...(login ? ['loginMode', 'loginSessionId'] : []),
    ],
    'schedule run cause input',
  );
  assertLogicalId(input.appId, 'schedule run cause input.appId');
  assertLogicalId(input.scheduleId, 'schedule run cause input.scheduleId');
  assertScheduleDefinitionId(
    input.definitionId,
    'schedule run cause input.definitionId',
  );
  const scheduledAt = assertScheduleMinute(
    input.scheduledAt,
    'schedule run cause input.scheduledAt',
  );
  if (login) {
    if (input.loginMode !== 'only' && input.loginMode !== 'catch-up') {
      throw new TypeError('Invalid schedule login mode.');
    }
    assertDomainSeparatedSha256Id(
      input.loginSessionId,
      'wls1',
      'schedule login session',
    );
  }
  return Object.freeze({
    schemaVersion: login
      ? LOGIN_CAUSE_SCHEMA_VERSION
      : SCHEDULE_OCCURRENCE_CAUSE_SCHEMA_VERSION,
    kind: /** @type {'schedule'} */ ('schedule'),
    scheduleId: input.scheduleId,
    definitionId: input.definitionId,
    ...(login
      ? { loginMode: input.loginMode, loginSessionId: input.loginSessionId }
      : {}),
    occurrenceId:
      input.loginMode === 'only'
        ? createCanonicalJsonSha256Id({
            domain: 'wharfie:schedule-login-occurrence:v1',
            prefix: SCHEDULE_OCCURRENCE_ID_PREFIX,
            value: {
              appId: input.appId,
              scheduleId: input.scheduleId,
              loginSessionId: input.loginSessionId,
            },
          })
        : createScheduleOccurrenceId({
            appId: input.appId,
            scheduleId: input.scheduleId,
            scheduledAt,
          }),
    scheduledAt,
  });
}

/**
 * Validate one untrusted run cause against its enclosing application. The
 * occurrence digest is recomputed so a syntactically valid ID cannot be moved
 * between schedules or nominal minutes.
 * @param {unknown} value - Candidate cause.
 * @param {{appId: string, label?: string}} options - Enclosing run scope.
 * @returns {ScheduleCause} - Frozen normalized cause.
 */
export function normalizeScheduleRunCause(value, options) {
  const label = options?.label || 'schedule run cause';
  assertLogicalId(options?.appId, `${label} appId`);
  const cause = cloneBoundedJsonObject(
    value,
    SCHEDULE_OCCURRENCE_MAX_BYTES,
    label,
  );
  const login = cause.schemaVersion === LOGIN_CAUSE_SCHEMA_VERSION;
  assertExactKeys(
    cause,
    login
      ? [...SCHEDULE_CAUSE_KEYS, 'loginMode', 'loginSessionId']
      : SCHEDULE_CAUSE_KEYS,
    label,
  );
  if (
    (!login &&
      cause.schemaVersion !== SCHEDULE_OCCURRENCE_CAUSE_SCHEMA_VERSION) ||
    cause.kind !== 'schedule'
  ) {
    throw new TypeError(
      `${label} must be a schemaVersion 1 schedule cause or a schemaVersion 2 login cause.`,
    );
  }
  assertLogicalId(cause.scheduleId, `${label}.scheduleId`);
  assertScheduleDefinitionId(cause.definitionId, `${label}.definitionId`);
  assertScheduleOccurrenceId(cause.occurrenceId, `${label}.occurrenceId`);
  const scheduledAt = assertScheduleMinute(
    cause.scheduledAt,
    `${label}.scheduledAt`,
  );
  const expected = createScheduleRunCause({
    appId: options.appId,
    scheduleId: cause.scheduleId,
    definitionId: cause.definitionId,
    scheduledAt,
    ...(login
      ? { loginMode: cause.loginMode, loginSessionId: cause.loginSessionId }
      : {}),
  });
  if (cause.occurrenceId !== expected.occurrenceId) {
    throw new TypeError(
      `${label}.occurrenceId does not bind its application, schedule, and scheduledAt.`,
    );
  }
  return expected;
}

export default {
  SCHEDULE_DEFINITION_ID_DOMAIN,
  SCHEDULE_DEFINITION_ID_PREFIX,
  SCHEDULE_DEFINITION_ID_SCHEMA_VERSION,
  SCHEDULE_MINUTE_MS,
  SCHEDULE_OCCURRENCE_CAUSE_SCHEMA_VERSION,
  SCHEDULE_OCCURRENCE_ID_DOMAIN,
  SCHEDULE_OCCURRENCE_ID_PREFIX,
  SCHEDULE_OCCURRENCE_MAX_BYTES,
  assertScheduleDefinitionId,
  assertScheduleMinute,
  assertScheduleOccurrenceId,
  createScheduleDefinitionId,
  createScheduleOccurrenceId,
  createScheduleRunCause,
  normalizeScheduleRunCause,
};

import {
  COORDINATOR_AUTHORITY_MAX_RECORD_BYTES,
  CoordinatorAuthorityStatus,
  createCoordinatorAuthorityToken,
} from './coordinator-authority.js';
import { assertLedgerOpaqueId } from './records/record-key.js';
import { createCanonicalJsonSha256Id } from '../contracts/content-id.js';
import { cloneBoundedJsonObject } from '../contracts/json-value.js';
import { assertLogicalId } from '../contracts/logical-id.js';

export const COORDINATOR_AUTHORITY_INSPECTION_SCHEMA_VERSION = 1;
export const COORDINATOR_AUTHORITY_INSPECTION_KIND =
  'wharfie.coordinator-authority.inspection';
export const COORDINATOR_AUTHORITY_TAKEOVER_SCHEMA_VERSION = 1;
export const COORDINATOR_AUTHORITY_TAKEOVER_KIND =
  'wharfie.coordinator-authority.takeover';
export const COORDINATOR_AUTHORITY_INSPECTION_MAX_BYTES = 64 * 1024;
export const COORDINATOR_AUTHORITY_TAKEOVER_RECEIPT_MAX_BYTES = 128 * 1024;
export const COORDINATOR_AUTHORITY_OPERATOR_RELEASE_REQUEST_DOMAIN =
  'wharfie:coordinator-authority-operator-release-request:v1';
export const COORDINATOR_AUTHORITY_OPERATOR_RELEASE_REQUEST_PREFIX = 'wcor';

const TOKEN_KEYS = Object.freeze([
  'schemaVersion',
  'appId',
  'coordinatorId',
  'authorityId',
  'epoch',
]);
const SNAPSHOT_KEYS = Object.freeze([
  ...TOKEN_KEYS,
  'status',
  'recordVersion',
  'acquisitionRequestId',
  'acquiredAt',
  'heartbeatAt',
  'releasedAt',
  'updatedAt',
  'lastRequestId',
]);
const INSPECTION_KEYS = Object.freeze([
  'schemaVersion',
  'kind',
  'authority',
  'authoritative',
  'integrity',
  'scope',
  'observedAuthority',
]);
const TAKEOVER_RECEIPT_KEYS = Object.freeze([
  'schemaVersion',
  'kind',
  'action',
  'applied',
  'scope',
  'releaseRequestId',
  'observedAuthority',
  'takeoverAuthority',
  'resultAuthority',
]);

/**
 * @param {unknown} value - Candidate object.
 * @returns {value is Record<string, any>} - Whether the value is a non-array object.
 */
export function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {Record<string, any>} value - Candidate object.
 * @param {Readonly<string[]>} keys - Exact required keys.
 * @param {string} label - Safe boundary label.
 * @returns {void} - Throws when fields are missing or unsupported.
 */
function assertExactKeys(value, keys, label) {
  const accepted = new Set(keys);
  const actual = Object.keys(value);
  if (
    actual.length !== keys.length ||
    keys.some((key) => !Object.hasOwn(value, key)) ||
    actual.some((key) => !accepted.has(key))
  ) {
    throw new TypeError(`${label} has unsupported or missing fields.`);
  }
}

/**
 * @param {unknown} value - Candidate app identity.
 * @param {string} label - Safe boundary label.
 * @returns {string} - Canonical application ID.
 */
export function normalizeAppId(value, label) {
  assertLogicalId(value, label);
  return /** @type {string} */ (value);
}

/**
 * Canonicalize a complete authority snapshot. The stable-token validator also
 * validates full snapshots, while the explicit key check prevents a bare
 * token from being admitted where exact takeover evidence is required.
 * @param {unknown} value - Candidate full snapshot.
 * @param {string} label - Safe boundary label.
 * @returns {Readonly<Record<string, any>>} - Canonical frozen snapshot.
 */
export function normalizeAuthoritySnapshot(value, label) {
  const snapshot = cloneBoundedJsonObject(
    value,
    COORDINATOR_AUTHORITY_MAX_RECORD_BYTES,
    label,
  );
  assertExactKeys(snapshot, SNAPSHOT_KEYS, label);
  createCoordinatorAuthorityToken(snapshot, label);
  return Object.freeze(
    Object.fromEntries(SNAPSHOT_KEYS.map((key) => [key, snapshot[key]])),
  );
}

/**
 * @param {Readonly<Record<string, any>>} left - First canonical snapshot.
 * @param {Readonly<Record<string, any>>} right - Second canonical snapshot.
 * @returns {boolean} - Whether every exact snapshot field matches.
 */
function sameAuthoritySnapshot(left, right) {
  return SNAPSHOT_KEYS.every((key) => left[key] === right[key]);
}

/**
 * @param {Readonly<Record<string, any>>} left - First canonical snapshot.
 * @param {Readonly<Record<string, any>>} right - Second canonical snapshot.
 * @returns {boolean} - Whether both snapshots name one stable authority.
 */
export function sameAuthorityToken(left, right) {
  const leftToken = createCoordinatorAuthorityToken(left);
  const rightToken = createCoordinatorAuthorityToken(right);
  return (
    leftToken.schemaVersion === rightToken.schemaVersion &&
    leftToken.appId === rightToken.appId &&
    leftToken.coordinatorId === rightToken.coordinatorId &&
    leftToken.authorityId === rightToken.authorityId &&
    leftToken.epoch === rightToken.epoch
  );
}

/**
 * Derive the release leg's durable request ID from the caller's stable
 * takeover intent. Retrying after either response is lost therefore replays
 * both kernel transitions instead of creating a new mutation.
 * @param {{appId: string, coordinatorId: string, requestId: string}} input - Canonical takeover identity.
 * @returns {string} - Stable bounded release request ID.
 */
export function createCoordinatorAuthorityOperatorReleaseRequestId(input) {
  if (!isObject(input)) {
    throw new TypeError(
      'Coordinator authority operator release request input must be an object.',
    );
  }
  const appId = normalizeAppId(
    input.appId,
    'coordinator authority operator release request appId',
  );
  const coordinatorId = assertLedgerOpaqueId(
    input.coordinatorId,
    'coordinator authority operator release request coordinatorId',
  );
  const requestId = assertLedgerOpaqueId(
    input.requestId,
    'coordinator authority operator release request takeover requestId',
  );
  return createCanonicalJsonSha256Id({
    domain: COORDINATOR_AUTHORITY_OPERATOR_RELEASE_REQUEST_DOMAIN,
    prefix: COORDINATOR_AUTHORITY_OPERATOR_RELEASE_REQUEST_PREFIX,
    value: { appId, coordinatorId, requestId },
    valuePath: 'coordinator authority operator release request identity',
  });
}

/**
 * Create the stable non-authoritative document consumed by takeover. It
 * contains the exact full store snapshot but grants no replacement authority.
 * @param {string} appId - Application scope.
 * @param {unknown} observedAuthority - Full authority snapshot or null.
 * @returns {Readonly<Record<string, any>>} - Schema-v1 inspection document.
 */
export function createCoordinatorAuthorityInspectionDocument(
  appId,
  observedAuthority,
) {
  const scopeAppId = normalizeAppId(
    appId,
    'coordinator authority inspection appId',
  );
  const snapshot =
    observedAuthority === null
      ? null
      : normalizeAuthoritySnapshot(
          observedAuthority,
          'coordinator authority inspection observedAuthority',
        );
  if (snapshot && snapshot.appId !== scopeAppId) {
    throw new TypeError(
      'Coordinator authority inspection snapshot crossed application scope.',
    );
  }
  return Object.freeze({
    schemaVersion: COORDINATOR_AUTHORITY_INSPECTION_SCHEMA_VERSION,
    kind: COORDINATOR_AUTHORITY_INSPECTION_KIND,
    authority: 'none',
    authoritative: false,
    integrity: Object.freeze({ verified: true }),
    scope: Object.freeze({ appId: scopeAppId }),
    observedAuthority: snapshot,
  });
}

/**
 * Validate one complete reusable inspection document and bind it to the
 * requested application. An absent or released observation is valid for
 * inspection output but cannot authorize takeover.
 * @param {unknown} value - Candidate inspection document.
 * @param {string} expectedAppId - Exact command application scope.
 * @param {{requireActive?: boolean}} [options] - Takeover-specific state requirement.
 * @returns {Readonly<Record<string, any>>} - Canonical inspection document.
 */
export function validateCoordinatorAuthorityInspectionDocument(
  value,
  expectedAppId,
  options = {},
) {
  const appId = normalizeAppId(
    expectedAppId,
    'coordinator authority expected appId',
  );
  const document = cloneBoundedJsonObject(
    value,
    COORDINATOR_AUTHORITY_INSPECTION_MAX_BYTES,
    'coordinator authority inspection document',
  );
  assertExactKeys(
    document,
    INSPECTION_KEYS,
    'Coordinator authority inspection document',
  );
  if (
    document.schemaVersion !==
      COORDINATOR_AUTHORITY_INSPECTION_SCHEMA_VERSION ||
    document.kind !== COORDINATOR_AUTHORITY_INSPECTION_KIND ||
    document.authority !== 'none' ||
    document.authoritative !== false
  ) {
    throw new TypeError(
      'Coordinator authority inspection document contract is invalid.',
    );
  }
  if (!isObject(document.integrity)) {
    throw new TypeError(
      'Coordinator authority inspection integrity is invalid.',
    );
  }
  assertExactKeys(
    document.integrity,
    ['verified'],
    'Coordinator authority inspection integrity',
  );
  if (document.integrity.verified !== true) {
    throw new TypeError(
      'Coordinator authority inspection must contain verified integrity.',
    );
  }
  if (!isObject(document.scope)) {
    throw new TypeError('Coordinator authority inspection scope is invalid.');
  }
  assertExactKeys(
    document.scope,
    ['appId'],
    'Coordinator authority inspection scope',
  );
  if (document.scope.appId !== appId) {
    throw new TypeError(
      'Coordinator authority inspection does not match the requested application.',
    );
  }
  const snapshot =
    document.observedAuthority === null
      ? null
      : normalizeAuthoritySnapshot(
          document.observedAuthority,
          'coordinator authority inspection observedAuthority',
        );
  if (snapshot && snapshot.appId !== appId) {
    throw new TypeError(
      'Coordinator authority inspection snapshot crossed application scope.',
    );
  }
  if (
    options.requireActive === true &&
    (!snapshot || snapshot.status !== CoordinatorAuthorityStatus.ACTIVE)
  ) {
    throw new TypeError(
      'Coordinator authority takeover requires an exact active predecessor inspection.',
    );
  }
  return createCoordinatorAuthorityInspectionDocument(appId, snapshot);
}

/**
 * Validate and canonicalize a fence-and-release receipt before rendering it.
 * This prevents an injected or remote operation from expanding the public
 * schema or substituting a different predecessor/successor transition.
 * @param {unknown} value - Candidate receipt.
 * @param {{appId: string, coordinatorId: string, requestId: string, inspection: unknown}} expected - Exact admitted request.
 * @returns {Readonly<Record<string, any>>} - Exact schema-v1 receipt.
 */
export function validateCoordinatorAuthorityTakeoverReceipt(value, expected) {
  if (!isObject(expected)) {
    throw new TypeError(
      'Coordinator authority takeover receipt expectation must be an object.',
    );
  }
  const appId = normalizeAppId(
    expected.appId,
    'coordinator authority takeover receipt expected appId',
  );
  const coordinatorId = assertLedgerOpaqueId(
    expected.coordinatorId,
    'coordinator authority takeover receipt expected coordinatorId',
  );
  const requestId = assertLedgerOpaqueId(
    expected.requestId,
    'coordinator authority takeover receipt expected requestId',
  );
  const inspection = validateCoordinatorAuthorityInspectionDocument(
    expected.inspection,
    appId,
    { requireActive: true },
  );
  const receipt = cloneBoundedJsonObject(
    value,
    COORDINATOR_AUTHORITY_TAKEOVER_RECEIPT_MAX_BYTES,
    'coordinator authority takeover receipt',
  );
  assertExactKeys(
    receipt,
    TAKEOVER_RECEIPT_KEYS,
    'Coordinator authority takeover receipt',
  );
  if (
    receipt.schemaVersion !== COORDINATOR_AUTHORITY_TAKEOVER_SCHEMA_VERSION ||
    receipt.kind !== COORDINATOR_AUTHORITY_TAKEOVER_KIND ||
    receipt.action !== 'takeover-and-release' ||
    typeof receipt.applied !== 'boolean'
  ) {
    throw new TypeError('Coordinator authority takeover receipt is invalid.');
  }
  if (!isObject(receipt.scope)) {
    throw new TypeError(
      'Coordinator authority takeover receipt scope is invalid.',
    );
  }
  assertExactKeys(
    receipt.scope,
    ['appId'],
    'Coordinator authority takeover receipt scope',
  );
  if (receipt.scope.appId !== appId) {
    throw new TypeError(
      'Coordinator authority takeover receipt crossed application scope.',
    );
  }
  const releaseRequestId = createCoordinatorAuthorityOperatorReleaseRequestId({
    appId,
    coordinatorId,
    requestId,
  });
  if (receipt.releaseRequestId !== releaseRequestId) {
    throw new TypeError(
      'Coordinator authority takeover receipt release request is invalid.',
    );
  }
  const observedAuthority = normalizeAuthoritySnapshot(
    receipt.observedAuthority,
    'coordinator authority takeover receipt observedAuthority',
  );
  const takeoverAuthority = normalizeAuthoritySnapshot(
    receipt.takeoverAuthority,
    'coordinator authority takeover receipt takeoverAuthority',
  );
  const resultAuthority = normalizeAuthoritySnapshot(
    receipt.resultAuthority,
    'coordinator authority takeover receipt resultAuthority',
  );
  if (
    !sameAuthoritySnapshot(observedAuthority, inspection.observedAuthority) ||
    takeoverAuthority.appId !== appId ||
    takeoverAuthority.coordinatorId !== coordinatorId ||
    takeoverAuthority.acquisitionRequestId !== requestId ||
    takeoverAuthority.status !== CoordinatorAuthorityStatus.ACTIVE ||
    takeoverAuthority.epoch !== observedAuthority.epoch + 1 ||
    !sameAuthorityToken(takeoverAuthority, resultAuthority) ||
    resultAuthority.status !== CoordinatorAuthorityStatus.RELEASED ||
    resultAuthority.recordVersion !== takeoverAuthority.recordVersion + 1 ||
    resultAuthority.lastRequestId !== releaseRequestId ||
    resultAuthority.releasedAt === null
  ) {
    throw new TypeError(
      'Coordinator authority takeover receipt does not match the admitted transition.',
    );
  }
  return Object.freeze({
    schemaVersion: COORDINATOR_AUTHORITY_TAKEOVER_SCHEMA_VERSION,
    kind: COORDINATOR_AUTHORITY_TAKEOVER_KIND,
    action: 'takeover-and-release',
    applied: receipt.applied,
    scope: Object.freeze({ appId }),
    releaseRequestId,
    observedAuthority,
    takeoverAuthority,
    resultAuthority,
  });
}

/**
 * Build the public receipt after the takeover and release have been verified.
 * @param {{appId: string, observedAuthority: Readonly<Record<string, any>>, releaseRequestId: string, transitions: {takeoverApplied: boolean, releaseApplied: boolean, takeoverAuthority: Readonly<Record<string, any>>, resultAuthority: Readonly<Record<string, any>>}}} input - Verified transition pair.
 * @returns {Readonly<Record<string, any>>} - Exact schema-v1 receipt.
 */
export function createCoordinatorAuthorityTakeoverReceipt({
  appId,
  observedAuthority,
  releaseRequestId,
  transitions,
}) {
  return Object.freeze({
    schemaVersion: COORDINATOR_AUTHORITY_TAKEOVER_SCHEMA_VERSION,
    kind: COORDINATOR_AUTHORITY_TAKEOVER_KIND,
    action: 'takeover-and-release',
    applied: transitions.takeoverApplied || transitions.releaseApplied,
    scope: Object.freeze({ appId }),
    releaseRequestId,
    observedAuthority,
    takeoverAuthority: transitions.takeoverAuthority,
    resultAuthority: transitions.resultAuthority,
  });
}

/* eslint-disable jsdoc/valid-types, jsdoc/require-param, jsdoc/require-returns, jsdoc/require-returns-description -- Internal exact-state helpers keep their types compact, and TypeScript assertion signatures are not understood by the current JSDoc lint parser. */

import { assertApplicationRevisionId } from '../contracts/application-revision.js';
import { assertArtifactId } from '../contracts/artifact-record.js';
import {
  assertDomainSeparatedSha256Id,
  createCanonicalJsonSha256Id,
} from '../contracts/content-id.js';
import { cloneBoundedJsonObject } from '../contracts/json-value.js';
import { assertLogicalId } from '../contracts/logical-id.js';
import { CONDITION_TYPE } from '../storage/base.js';
import {
  createCoordinatorQuiescenceAdmissionFence,
  createCoordinatorQuiescenceBarrierFence,
} from './coordinator-quiescence-barrier.js';
import {
  COORDINATOR_AUTHORITY_SORT_KEY,
  CoordinatorAuthorityStatus,
  createCoordinatorAuthority,
  getCoordinatorAuthorityPartitionKey,
} from './coordinator-authority.js';

const KEY_NAME = 'run_id';
const SORT_KEY_NAME = 'sort_key';

export const LOCAL_APPLICATION_ACTIVATION_SCHEMA_VERSION = 1;
export const LOCAL_APPLICATION_ACTIVATION_RECORD_KIND =
  'local-application-activation';
export const LOCAL_APPLICATION_ACTIVATION_SORT_KEY =
  'local-application/v1/activation';
export const LOCAL_APPLICATION_ACTIVATION_PARTITION_DOMAIN =
  'wharfie:local-application-activation-partition:v1';
export const LOCAL_APPLICATION_ACTIVATION_PARTITION_PREFIX = 'wlap';
export const LOCAL_APPLICATION_ACTIVATION_TRANSITION_DOMAIN =
  'wharfie:local-application-activation-transition:v1';
export const LOCAL_APPLICATION_ACTIVATION_TRANSITION_PREFIX = 'wlat';
export const LOCAL_APPLICATION_ACTIVATION_MAX_RECORD_BYTES = 32 * 1024;

export const LocalApplicationActivationPhase = Object.freeze({
  ACTIVE: 'ACTIVE',
  QUIESCING: 'QUIESCING',
  QUIESCENT: 'QUIESCENT',
  SELECTED: 'SELECTED',
  ACTIVATING: 'ACTIVATING',
});

export const LocalApplicationActivationAction = Object.freeze({
  INSTALL: 'install',
  UPDATE: 'update',
  ROLLBACK: 'rollback',
});

export const LocalApplicationActivationDestination = Object.freeze({
  SOURCE: 'source',
  TARGET: 'target',
});

export const LocalApplicationActivationOutcome = Object.freeze({
  TARGET_ACTIVE: 'target-active',
  SOURCE_RETAINED: 'source-retained',
  SOURCE_RESTORED: 'source-restored',
});

const PHASES = new Set(Object.values(LocalApplicationActivationPhase));
const ACTIONS = new Set(Object.values(LocalApplicationActivationAction));
const OUTCOMES = new Set(Object.values(LocalApplicationActivationOutcome));
const STORAGE_RECORD_KEYS = new Set([
  KEY_NAME,
  SORT_KEY_NAME,
  'schema_version',
  'record_kind',
  'app_id',
  'record_version',
  'selection_generation',
  'phase',
  'selected_artifact_id',
  'selected_revision_id',
  'desired_artifact_id',
  'desired_revision_id',
  'rollback_artifact_id',
  'rollback_revision_id',
  'transition_id',
  'transition_action',
  'transition_source_record_version',
  'transition_source_selection_generation',
  'transition_source_artifact_id',
  'transition_source_revision_id',
  'transition_target_artifact_id',
  'transition_target_revision_id',
  'transition_started_at',
  'last_transition_id',
  'last_transition_outcome',
  'created_at',
  'updated_at',
]);

export class LocalApplicationActivationConflictError extends Error {
  /** @param {string} appId - Application identity. @param {string} reason - Safe conflict reason. */
  constructor(appId, reason) {
    super(
      `Local application activation changed concurrently: ${appId} (${reason})`,
    );
    this.name = 'LocalApplicationActivationConflictError';
    this.code = 'WHARFIE_LOCAL_APPLICATION_ACTIVATION_CONFLICT';
    this.appId = appId;
    this.reason = reason;
  }
}

export class LocalApplicationActivationNotFoundError extends Error {
  /** @param {string} appId - Application identity. */
  constructor(appId) {
    super(`Local application activation was not found: ${appId}`);
    this.name = 'LocalApplicationActivationNotFoundError';
    this.code = 'WHARFIE_LOCAL_APPLICATION_ACTIVATION_NOT_FOUND';
    this.appId = appId;
  }
}

export class LocalApplicationActivationRecordError extends Error {
  /** @param {string} appId - Application identity. @param {string} reason - Safe record failure. */
  constructor(appId, reason) {
    super(
      `Local application activation record is invalid: ${appId} (${reason})`,
    );
    this.name = 'LocalApplicationActivationRecordError';
    this.code = 'WHARFIE_LOCAL_APPLICATION_ACTIVATION_RECORD_INVALID';
    this.appId = appId;
    this.reason = reason;
  }
}

export class LocalApplicationAdmissionClosedError extends Error {
  /**
   * @param {{appId: string, revisionId: string, artifactId?: string, operation: 'run-creation'|'service-start', phase?: string, selectedRevisionId?: string}} input - Safe admission details.
   */
  constructor(input) {
    super(
      `Local application admission is closed for ${input.operation}: ${input.appId}`,
    );
    this.name = 'LocalApplicationAdmissionClosedError';
    this.code = 'WHARFIE_LOCAL_APPLICATION_ADMISSION_CLOSED';
    this.appId = input.appId;
    this.revisionId = input.revisionId;
    this.artifactId = input.artifactId;
    this.operation = input.operation;
    this.phase = input.phase;
    this.selectedRevisionId = input.selectedRevisionId;
  }
}

/** @param {string} propertyName - Field. @param {string|number|null} propertyValue - Value. @returns {import('../storage/base.js').KeyCondition} - Equality condition. */
function eq(propertyName, propertyValue) {
  return {
    conditionType: CONDITION_TYPE.EQUALS,
    propertyName,
    propertyValue,
  };
}

/** @param {string} propertyName - Field. @returns {import('../storage/base.js').KeyCondition} - Nonexistence condition. */
function notExists(propertyName) {
  return { conditionType: CONDITION_TYPE.NOT_EXISTS, propertyName };
}

/** @param {unknown} error - Candidate failure. @returns {boolean} - Whether a portable condition failed. */
function isConditionalFailure(error) {
  return (
    error instanceof Error && error.name === 'ConditionalCheckFailedException'
  );
}

/** @param {unknown} value - Candidate integer. @param {string} label - Boundary label. @returns {number} - Nonnegative integer. */
function nonnegativeInteger(value, label) {
  if (!Number.isSafeInteger(value) || Number(value) < 0) {
    throw new TypeError(`${label} must be a nonnegative safe integer.`);
  }
  return Number(value);
}

/** @param {unknown} value - Candidate integer. @param {string} label - Boundary label. @returns {number} - Positive integer. */
function positiveInteger(value, label) {
  if (!Number.isSafeInteger(value) || Number(value) < 1) {
    throw new TypeError(`${label} must be a positive safe integer.`);
  }
  return Number(value);
}

/** @param {Record<string, any>} value - Object. @param {Set<string>} allowed - Keys. @param {string} label - Boundary label. @returns {void} */
function assertExactKeys(value, allowed, label) {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key))
      throw new TypeError(`${label}.${key} is not supported.`);
  }
  for (const key of allowed) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) {
      throw new TypeError(`${label}.${key} is required.`);
    }
  }
}

/** @param {unknown} value - Candidate input. @param {Set<string>} allowed - Exact keys. @param {string} label - Boundary label. @returns {Record<string, any>} - Cloned input. */
function normalizeInput(value, allowed, label) {
  const input = cloneBoundedJsonObject(
    value,
    LOCAL_APPLICATION_ACTIVATION_MAX_RECORD_BYTES,
    label,
  );
  for (const key of Object.keys(input)) {
    if (!allowed.has(key))
      throw new TypeError(`${label}.${key} is not supported.`);
  }
  return input;
}

/** @param {unknown} value - Candidate release. @param {string} label - Boundary label. @returns {Readonly<{artifactId: string, revisionId: string}>} - Exact release. */
function normalizeRelease(value, label) {
  const release = cloneBoundedJsonObject(value, 2048, label);
  assertExactKeys(release, new Set(['artifactId', 'revisionId']), label);
  assertArtifactId(release.artifactId, `${label}.artifactId`);
  assertApplicationRevisionId(release.revisionId, `${label}.revisionId`);
  return Object.freeze({
    artifactId: release.artifactId,
    revisionId: release.revisionId,
  });
}

/** @param {Readonly<{artifactId: string, revisionId: string}> | null} left - Release. @param {Readonly<{artifactId: string, revisionId: string}> | null} right - Release. @returns {boolean} - Exact equality. */
function sameRelease(left, right) {
  return (
    left === right ||
    (left !== null &&
      right !== null &&
      left.artifactId === right.artifactId &&
      left.revisionId === right.revisionId)
  );
}

/** @param {Record<string, any>} record - Storage record. @param {string} prefix - Field prefix. @param {string} label - Boundary label. @param {boolean} nullable - Whether null is permitted. @returns {Readonly<{artifactId: string, revisionId: string}> | null} - Release reference. */
function readStoredRelease(record, prefix, label, nullable) {
  const artifactId = record[`${prefix}_artifact_id`];
  const revisionId = record[`${prefix}_revision_id`];
  if (artifactId === null || revisionId === null) {
    if (!nullable || artifactId !== null || revisionId !== null) {
      throw new TypeError(`${label} must be one paired release reference.`);
    }
    return null;
  }
  assertArtifactId(artifactId, `${label}.artifactId`);
  assertApplicationRevisionId(revisionId, `${label}.revisionId`);
  return Object.freeze({ artifactId, revisionId });
}

/** @param {unknown} value - Candidate action. @param {boolean} includeInstall - Whether install is legal. @returns {'install'|'update'|'rollback'} - Valid action. */
function normalizeAction(value, includeInstall) {
  const action = /** @type {'install'|'update'|'rollback'} */ (value);
  if (!ACTIONS.has(action) || (!includeInstall && action === 'install')) {
    throw new TypeError(
      includeInstall
        ? "activation action must be 'install', 'update', or 'rollback'."
        : "activation action must be 'update' or 'rollback'.",
    );
  }
  return action;
}

/** @param {unknown} value - Candidate transition ID. @param {string} [label] - Boundary label. @returns {asserts value is string} */
export function assertLocalApplicationActivationTransitionId(
  value,
  label = 'transitionId',
) {
  assertDomainSeparatedSha256Id(
    value,
    LOCAL_APPLICATION_ACTIVATION_TRANSITION_PREFIX,
    label,
  );
}

/**
 * @param {{appId: string, action: string, source: Readonly<{artifactId: string, revisionId: string}> | null, target: Readonly<{artifactId: string, revisionId: string}>, sourceRecordVersion: number, sourceSelectionGeneration: number}} input - Transition identity fields.
 * @returns {string} - Deterministic transition identity.
 */
export function createLocalApplicationActivationTransitionId(input) {
  assertLogicalId(input.appId, 'transition.appId');
  const action = normalizeAction(input.action, true);
  const source =
    input.source === null
      ? null
      : normalizeRelease(input.source, 'transition.source');
  const target = normalizeRelease(input.target, 'transition.target');
  const sourceRecordVersion = nonnegativeInteger(
    input.sourceRecordVersion,
    'transition.sourceRecordVersion',
  );
  const sourceSelectionGeneration = nonnegativeInteger(
    input.sourceSelectionGeneration,
    'transition.sourceSelectionGeneration',
  );
  if (action === LocalApplicationActivationAction.INSTALL) {
    if (source !== null) {
      throw new TypeError(
        'install transition identity requires a null source.',
      );
    }
  } else if (source === null || sameRelease(source, target)) {
    throw new TypeError(
      'update and rollback transition identities require distinct source and target releases.',
    );
  }
  return createCanonicalJsonSha256Id({
    domain: LOCAL_APPLICATION_ACTIVATION_TRANSITION_DOMAIN,
    prefix: LOCAL_APPLICATION_ACTIVATION_TRANSITION_PREFIX,
    value: {
      schemaVersion: LOCAL_APPLICATION_ACTIVATION_SCHEMA_VERSION,
      appId: input.appId,
      action,
      source,
      target,
      sourceRecordVersion,
      sourceSelectionGeneration,
    },
    valuePath: 'local application activation transition',
  });
}

/** @param {string} appId - Application identity. @returns {string} - Reserved shared-table partition. */
export function getLocalApplicationActivationPartitionKey(appId) {
  assertLogicalId(appId, 'appId');
  return createCanonicalJsonSha256Id({
    domain: LOCAL_APPLICATION_ACTIVATION_PARTITION_DOMAIN,
    prefix: LOCAL_APPLICATION_ACTIVATION_PARTITION_PREFIX,
    value: {
      schemaVersion: LOCAL_APPLICATION_ACTIVATION_SCHEMA_VERSION,
      appId,
    },
    valuePath: 'local application activation partition',
  });
}

/** @param {Record<string, any>} record - Storage record. @returns {Readonly<Record<string, any>>} - Frozen public snapshot. */
function toSnapshot(record) {
  const selected = readStoredRelease(record, 'selected', 'selected', true);
  const desired = readStoredRelease(record, 'desired', 'desired', false);
  const rollbackCandidate = readStoredRelease(
    record,
    'rollback',
    'rollbackCandidate',
    true,
  );
  const source = readStoredRelease(
    record,
    'transition_source',
    'transition.source',
    true,
  );
  const target = readStoredRelease(
    record,
    'transition_target',
    'transition.target',
    true,
  );
  const transition =
    record.transition_id === null
      ? null
      : Object.freeze({
          transitionId: record.transition_id,
          action: record.transition_action,
          ...(record.unhealthy_rollback_id ? { retryTarget: true } : {}),
          sourceRecordVersion: record.transition_source_record_version,
          sourceSelectionGeneration:
            record.transition_source_selection_generation,
          source,
          target,
          startedAt: record.transition_started_at,
        });
  return Object.freeze({
    schemaVersion: record.schema_version,
    appId: record.app_id,
    recordVersion: record.record_version,
    selectionGeneration: record.selection_generation,
    phase: record.phase,
    selected,
    desired,
    rollbackCandidate,
    transition,
    lastTransition:
      record.last_transition_id === null
        ? null
        : Object.freeze({
            transitionId: record.last_transition_id,
            outcome: record.last_transition_outcome,
          }),
    createdAt: record.created_at,
    updatedAt: record.updated_at,
  });
}

/** @param {unknown} raw - Candidate storage record. @param {string} appId - Expected application. @returns {Record<string, any>} - Strict record. */
function normalizeStorageRecord(raw, appId) {
  let record;
  try {
    record = cloneBoundedJsonObject(
      raw,
      LOCAL_APPLICATION_ACTIVATION_MAX_RECORD_BYTES,
      'local application activation record',
    );
    const unhealthyRollback = Object.hasOwn(record, 'unhealthy_rollback_id');
    assertExactKeys(
      record,
      unhealthyRollback
        ? new Set([...STORAGE_RECORD_KEYS, 'unhealthy_rollback_id'])
        : STORAGE_RECORD_KEYS,
      'local application activation record',
    );
    if (record[KEY_NAME] !== getLocalApplicationActivationPartitionKey(appId)) {
      throw new TypeError('partition');
    }
    if (record[SORT_KEY_NAME] !== LOCAL_APPLICATION_ACTIVATION_SORT_KEY) {
      throw new TypeError('sort key');
    }
    if (record.schema_version !== LOCAL_APPLICATION_ACTIVATION_SCHEMA_VERSION) {
      throw new TypeError('schema version');
    }
    if (record.record_kind !== LOCAL_APPLICATION_ACTIVATION_RECORD_KIND) {
      throw new TypeError('record kind');
    }
    if (record.app_id !== appId) throw new TypeError('application');
    assertLogicalId(record.app_id, 'activation.appId');
    const recordVersion = positiveInteger(
      record.record_version,
      'activation.recordVersion',
    );
    const selectionGeneration = nonnegativeInteger(
      record.selection_generation,
      'activation.selectionGeneration',
    );
    if (!PHASES.has(record.phase)) throw new TypeError('phase');
    const selected = readStoredRelease(record, 'selected', 'selected', true);
    const desired = readStoredRelease(record, 'desired', 'desired', false);
    const rollbackCandidate = readStoredRelease(
      record,
      'rollback',
      'rollbackCandidate',
      true,
    );
    const source = readStoredRelease(
      record,
      'transition_source',
      'transition.source',
      true,
    );
    const target = readStoredRelease(
      record,
      'transition_target',
      'transition.target',
      true,
    );
    const createdAt = nonnegativeInteger(
      record.created_at,
      'activation.createdAt',
    );
    const updatedAt = nonnegativeInteger(
      record.updated_at,
      'activation.updatedAt',
    );
    if (updatedAt < createdAt) throw new TypeError('timestamps');

    if (record.last_transition_id === null) {
      if (record.last_transition_outcome !== null)
        throw new TypeError('last transition');
    } else {
      assertLocalApplicationActivationTransitionId(
        record.last_transition_id,
        'activation.lastTransitionId',
      );
      if (!OUTCOMES.has(record.last_transition_outcome)) {
        throw new TypeError('last transition outcome');
      }
    }

    if (
      unhealthyRollback &&
      (record.transition_action !== LocalApplicationActivationAction.UPDATE ||
        record.unhealthy_rollback_id !== record.transition_id ||
        !target ||
        !sameRelease(rollbackCandidate, target) ||
        !sameRelease(desired, target))
    )
      throw new TypeError('unhealthy rollback');
    if (record.phase === LocalApplicationActivationPhase.ACTIVE) {
      if (
        selected === null ||
        !sameRelease(selected, desired) ||
        selectionGeneration < 1 ||
        record.last_transition_id === null ||
        sameRelease(selected, rollbackCandidate) ||
        record.transition_id !== null ||
        record.transition_action !== null ||
        record.transition_source_record_version !== null ||
        record.transition_source_selection_generation !== null ||
        source !== null ||
        target !== null ||
        record.transition_started_at !== null
      ) {
        throw new TypeError('active invariants');
      }
    } else {
      assertLocalApplicationActivationTransitionId(
        record.transition_id,
        'activation.transitionId',
      );
      const action = normalizeAction(record.transition_action, true);
      const sourceRecordVersion = nonnegativeInteger(
        record.transition_source_record_version,
        'activation.transitionSourceRecordVersion',
      );
      const sourceSelectionGeneration = nonnegativeInteger(
        record.transition_source_selection_generation,
        'activation.transitionSourceSelectionGeneration',
      );
      if (target === null) throw new TypeError('transition target');
      const startedAt = nonnegativeInteger(
        record.transition_started_at,
        'activation.transitionStartedAt',
      );
      if (startedAt < createdAt || startedAt > updatedAt) {
        throw new TypeError('transition timestamps');
      }
      if (sourceRecordVersion >= recordVersion) {
        throw new TypeError('transition source record version');
      }
      if (
        record.last_transition_id !== null &&
        record.last_transition_id === record.transition_id
      ) {
        throw new TypeError('transition incarnation');
      }
      if (
        createLocalApplicationActivationTransitionId({
          appId,
          action,
          source,
          target,
          sourceRecordVersion,
          sourceSelectionGeneration,
        }) !== record.transition_id
      ) {
        throw new TypeError('transition identity');
      }
      if (action === LocalApplicationActivationAction.INSTALL) {
        if (
          source !== null ||
          rollbackCandidate !== null ||
          record.last_transition_id !== null ||
          !sameRelease(desired, target) ||
          sourceSelectionGeneration > selectionGeneration ||
          selectionGeneration - sourceSelectionGeneration > 1 ||
          (sourceRecordVersion === 0 && sourceSelectionGeneration !== 0)
        ) {
          throw new TypeError('install transition');
        }
      } else {
        if (
          source === null ||
          selected === null ||
          record.last_transition_id === null ||
          sourceRecordVersion < 1 ||
          sourceSelectionGeneration < 1 ||
          sourceSelectionGeneration > selectionGeneration ||
          selectionGeneration - sourceSelectionGeneration > 2 ||
          (!sameRelease(selected, source) && !sameRelease(selected, target)) ||
          (sameRelease(selected, source) &&
            selectionGeneration !== sourceSelectionGeneration &&
            selectionGeneration !== sourceSelectionGeneration + 2) ||
          (sameRelease(selected, target) &&
            selectionGeneration !== sourceSelectionGeneration + 1)
        ) {
          throw new TypeError('change transition');
        }
        if (
          action === LocalApplicationActivationAction.ROLLBACK &&
          !sameRelease(rollbackCandidate, target)
        ) {
          throw new TypeError('rollback target');
        }
      }
      if (!sameRelease(desired, source) && !sameRelease(desired, target)) {
        throw new TypeError('desired transition release');
      }
      if (action !== LocalApplicationActivationAction.INSTALL) {
        const beforeSelection =
          record.phase === LocalApplicationActivationPhase.QUIESCING ||
          record.phase === LocalApplicationActivationPhase.QUIESCENT;
        const selectingTarget = sameRelease(desired, target);
        const expectedSelected = selectingTarget
          ? beforeSelection
            ? source
            : target
          : beforeSelection
            ? target
            : source;
        const expectedSelectionGeneration =
          sourceSelectionGeneration +
          (selectingTarget
            ? beforeSelection
              ? 0
              : 1
            : beforeSelection
              ? 1
              : 2);
        if (
          !sameRelease(selected, expectedSelected) ||
          selectionGeneration !== expectedSelectionGeneration
        ) {
          throw new TypeError('change transition direction');
        }
      }
      if (
        (record.phase === LocalApplicationActivationPhase.SELECTED ||
          record.phase === LocalApplicationActivationPhase.ACTIVATING) &&
        (selected === null ||
          selectionGeneration < 1 ||
          !sameRelease(selected, desired))
      ) {
        throw new TypeError('selected transition release');
      }
    }
  } catch (error) {
    if (error instanceof LocalApplicationActivationRecordError) throw error;
    throw new LocalApplicationActivationRecordError(appId, 'record shape');
  }
  return record;
}

/** @param {Record<string, any>} record - Observed record. @returns {import('../storage/base.js').KeyCondition[]} - Exact CAS conditions. */
function replacementConditions(record) {
  const conditions = [...STORAGE_RECORD_KEYS]
    .filter((key) => key !== KEY_NAME && key !== SORT_KEY_NAME)
    .map((key) => eq(key, record[key]));
  conditions.push(
    record.unhealthy_rollback_id
      ? eq('unhealthy_rollback_id', record.unhealthy_rollback_id)
      : notExists('unhealthy_rollback_id'),
  );
  return conditions;
}

/** @param {import('../storage/base.js').DBClient} db - DB client. @param {string} tableName - Table. @param {string} appId - Application. @returns {Promise<Record<string, any> | null>} - Strict record. */
async function readStored(db, tableName, appId) {
  const raw = await db.get({
    tableName,
    keyName: KEY_NAME,
    keyValue: getLocalApplicationActivationPartitionKey(appId),
    sortKeyName: SORT_KEY_NAME,
    sortKeyValue: LOCAL_APPLICATION_ACTIVATION_SORT_KEY,
    consistentRead: true,
  });
  return raw ? normalizeStorageRecord(raw, appId) : null;
}

/** @param {Record<string, any>} current - Current record. @param {Record<string, any>} changes - Replacement fields. @param {number} observedAt - Observation timestamp. @returns {Record<string, any>} - Next record. */
function replaceRecord(current, changes, observedAt) {
  /** @type {Record<string, any>} */
  const next = {
    ...current,
    ...changes,
    record_version: positiveInteger(
      current.record_version + 1,
      'next activation record version',
    ),
    updated_at: Math.max(current.updated_at, observedAt),
  };
  if (changes.phase === LocalApplicationActivationPhase.ACTIVE)
    delete next.unhealthy_rollback_id;
  return next;
}

/** @param {unknown} value - Candidate timestamp. @param {() => number} now - Clock. @param {string} label - Boundary label. @returns {number} - Timestamp. */
function observedAt(value, now, label) {
  return nonnegativeInteger(value === undefined ? now() : value, label);
}

/**
 * Build the same exact successor for ordinary and resident-initiated changes.
 * @param {Record<string, any>} current - Observed activation.
 * @param {string} action - Validated update or rollback.
 * @param {{artifactId: string, revisionId: string}} target - Desired release.
 * @param {number} timestamp - Monotonic observation.
 */
function changeRecord(current, action, target, timestamp) {
  const source = readStoredRelease(current, 'selected', 'selected', false);
  if (!source || current.phase !== LocalApplicationActivationPhase.ACTIVE) {
    throw new LocalApplicationActivationConflictError(
      current.app_id,
      'expected active source',
    );
  }
  const transitionId = createLocalApplicationActivationTransitionId({
    appId: current.app_id,
    action,
    source,
    target,
    sourceRecordVersion: current.record_version,
    sourceSelectionGeneration: current.selection_generation,
  });
  return replaceRecord(
    current,
    {
      phase: LocalApplicationActivationPhase.QUIESCING,
      desired_artifact_id: target.artifactId,
      desired_revision_id: target.revisionId,
      transition_id: transitionId,
      transition_action: action,
      transition_source_record_version: current.record_version,
      transition_source_selection_generation: current.selection_generation,
      transition_source_artifact_id: source.artifactId,
      transition_source_revision_id: source.revisionId,
      transition_target_artifact_id: target.artifactId,
      transition_target_revision_id: target.revisionId,
      transition_started_at: timestamp,
    },
    timestamp,
  );
}

/**
 * Replace the activation check in the resident's pause transaction with an
 * exact CAS of that same record. No interval exists in which a pause can be
 * mistaken for an operator pause or recovered against a different target.
 * @param {{db: import('../storage/base.js').DBClient, tableName: string, appId: string, revisionId: string, artifactId: string, target: {artifactId: string, revisionId: string}, transitionId: string, observedAt: number}} input - Resident identity and exact transition.
 * @returns {Promise<import('../storage/base.js').TransactionPutRequest>}
 */
export async function prepareLocalDrainActivation(input) {
  const current = await readStored(input.db, input.tableName, input.appId);
  if (
    !current ||
    current.selected_revision_id !== input.revisionId ||
    current.selected_artifact_id !== input.artifactId
  ) {
    throw new Error('Drain requires the exact installed resident.');
  }
  const record = changeRecord(
    current,
    'update',
    normalizeRelease(input.target, 'drain.target'),
    Math.max(current.updated_at, input.observedAt),
  );
  normalizeStorageRecord(record, input.appId);
  if (record.transition_id !== input.transitionId) {
    throw new Error('Drain does not match the exact activation generation.');
  }
  return {
    keyName: KEY_NAME,
    sortKeyName: SORT_KEY_NAME,
    record,
    conditions: replacementConditions(current),
  };
}

/**
 * Create the durable local application activation state machine.
 * @param {{db: import('../storage/base.js').DBClient, tableName: string, now?: () => number}} options - Store dependencies.
 * @returns {Readonly<Record<string, Function>>} - Activation operations.
 */
export function createLocalApplicationActivation({
  db,
  tableName,
  now = () => Date.now(),
}) {
  if (
    !db ||
    typeof db.get !== 'function' ||
    typeof db.transactionWrite !== 'function'
  ) {
    throw new TypeError(
      'createLocalApplicationActivation requires a DB client with get and transactionWrite.',
    );
  }
  if (typeof tableName !== 'string' || !tableName.trim()) {
    throw new TypeError(
      'createLocalApplicationActivation requires a tableName.',
    );
  }
  if (typeof now !== 'function') {
    throw new TypeError(
      'createLocalApplicationActivation now must be a function.',
    );
  }
  const resolvedTableName = tableName.trim();

  /** @param {string} appId - Application. @returns {Promise<Record<string, any> | null>} - Record. */
  async function read(appId) {
    return await readStored(db, resolvedTableName, appId);
  }

  /**
   * A stopped resident can still hold authority after SIGKILL. Compare the
   * exact release (or absence) through every selection barrier write.
   * @param {string} appId - Application.
   * @returns {Promise<import('../storage/base.js').TransactionConditionCheck>}
   */
  async function stoppedCoordinatorFence(appId) {
    const authority = await createCoordinatorAuthority({
      db,
      tableName: resolvedTableName,
    }).get({ appId });
    if (authority?.status === CoordinatorAuthorityStatus.ACTIVE) {
      throw new LocalApplicationActivationConflictError(
        appId,
        'the stopped release still holds coordinator authority; inspect and recover the coordinator before retrying',
      );
    }
    return {
      keyName: KEY_NAME,
      keyValue: getCoordinatorAuthorityPartitionKey(appId),
      sortKeyName: SORT_KEY_NAME,
      sortKeyValue: COORDINATOR_AUTHORITY_SORT_KEY,
      conditions: authority
        ? [
            eq('status', CoordinatorAuthorityStatus.RELEASED),
            eq('authority_id', authority.authorityId),
            eq('record_version', authority.recordVersion),
          ]
        : [notExists(SORT_KEY_NAME)],
    };
  }

  /** @param {string} appId - Application. @param {Record<string, any> | null} current - Current record. @param {Record<string, any>} record - Next record. @param {import('../storage/base.js').TransactionConditionCheck[]} [checks] - Additional fences. @returns {Promise<{applied: true, activation: Readonly<Record<string, any>>}>} - Applied record. */
  async function write(appId, current, record, checks = []) {
    normalizeStorageRecord(record, appId);
    const stopFence =
      ([
        LocalApplicationActivationPhase.QUIESCENT,
        LocalApplicationActivationPhase.SELECTED,
        LocalApplicationActivationPhase.ACTIVATING,
      ].includes(record.phase) &&
        record.transition_action !==
          LocalApplicationActivationAction.INSTALL) ||
      (record.unhealthy_rollback_id &&
        current?.phase === LocalApplicationActivationPhase.ACTIVE);
    try {
      await db.transactionWrite({
        tableName: resolvedTableName,
        ...(stopFence
          ? {
              conditionChecks: [
                await stoppedCoordinatorFence(appId),
                ...checks,
              ],
            }
          : checks.length
            ? { conditionChecks: checks }
            : {}),
        putRequests: [
          {
            keyName: KEY_NAME,
            sortKeyName: SORT_KEY_NAME,
            record,
            conditions: current
              ? replacementConditions(current)
              : [notExists(SORT_KEY_NAME)],
          },
        ],
      });
    } catch (error) {
      if (isConditionalFailure(error)) {
        throw new LocalApplicationActivationConflictError(
          appId,
          'concurrent activation update',
        );
      }
      throw error;
    }
    return { applied: true, activation: toSnapshot(record) };
  }

  /** @param {{appId: string}} input - Application. @returns {Promise<Readonly<Record<string, any>> | null>} - Snapshot. */
  async function get(input) {
    const options = normalizeInput(input, new Set(['appId']), 'activation get');
    assertLogicalId(options.appId, 'get.appId');
    const record = await read(options.appId);
    return record ? toSnapshot(record) : null;
  }

  /** @param {{appId: string, target: {artifactId: string, revisionId: string}, observedAt?: number}} input - Initial install. @returns {Promise<Record<string, any>>} - Activation result. */
  async function beginInstall(input) {
    const options = normalizeInput(
      input,
      new Set(['appId', 'target', 'observedAt']),
      'activation beginInstall',
    );
    assertLogicalId(options.appId, 'beginInstall.appId');
    const target = normalizeRelease(options.target, 'beginInstall.target');
    const current = await read(options.appId);
    if (current) {
      const snapshot = toSnapshot(current);
      if (
        (snapshot.phase === LocalApplicationActivationPhase.ACTIVE &&
          sameRelease(snapshot.selected, target)) ||
        (snapshot.transition?.action ===
          LocalApplicationActivationAction.INSTALL &&
          sameRelease(snapshot.transition.target, target))
      ) {
        return { applied: false, activation: snapshot };
      }
      throw new LocalApplicationActivationConflictError(
        options.appId,
        'activation already exists',
      );
    }
    const timestamp = observedAt(
      options.observedAt,
      now,
      'beginInstall.observedAt',
    );
    const transitionId = createLocalApplicationActivationTransitionId({
      appId: options.appId,
      action: LocalApplicationActivationAction.INSTALL,
      source: null,
      target,
      sourceRecordVersion: 0,
      sourceSelectionGeneration: 0,
    });
    const record = {
      [KEY_NAME]: getLocalApplicationActivationPartitionKey(options.appId),
      [SORT_KEY_NAME]: LOCAL_APPLICATION_ACTIVATION_SORT_KEY,
      schema_version: LOCAL_APPLICATION_ACTIVATION_SCHEMA_VERSION,
      record_kind: LOCAL_APPLICATION_ACTIVATION_RECORD_KIND,
      app_id: options.appId,
      record_version: 1,
      selection_generation: 0,
      phase: LocalApplicationActivationPhase.QUIESCING,
      selected_artifact_id: null,
      selected_revision_id: null,
      desired_artifact_id: target.artifactId,
      desired_revision_id: target.revisionId,
      rollback_artifact_id: null,
      rollback_revision_id: null,
      transition_id: transitionId,
      transition_action: LocalApplicationActivationAction.INSTALL,
      transition_source_record_version: 0,
      transition_source_selection_generation: 0,
      transition_source_artifact_id: null,
      transition_source_revision_id: null,
      transition_target_artifact_id: target.artifactId,
      transition_target_revision_id: target.revisionId,
      transition_started_at: timestamp,
      last_transition_id: null,
      last_transition_outcome: null,
      created_at: timestamp,
      updated_at: timestamp,
    };
    return await write(options.appId, null, record);
  }

  /** @param {{appId: string, transitionId: string, recordVersion: number, target: {artifactId: string, revisionId: string}, observedAt?: number}} input - Fenced replacement for a failed first-install target. @returns {Promise<Record<string, any>>} - Activation result. */
  async function replaceInstall(input) {
    const options = normalizeInput(
      input,
      new Set([
        'appId',
        'transitionId',
        'recordVersion',
        'target',
        'observedAt',
      ]),
      'activation replaceInstall',
    );
    assertLogicalId(options.appId, 'replaceInstall.appId');
    assertLocalApplicationActivationTransitionId(
      options.transitionId,
      'replaceInstall.transitionId',
    );
    const recordVersion = positiveInteger(
      options.recordVersion,
      'replaceInstall.recordVersion',
    );
    const target = normalizeRelease(options.target, 'replaceInstall.target');
    const current = await read(options.appId);
    if (!current)
      throw new LocalApplicationActivationNotFoundError(options.appId);
    const snapshot = toSnapshot(current);
    if (
      snapshot.transition?.action ===
        LocalApplicationActivationAction.INSTALL &&
      snapshot.transition.sourceRecordVersion === recordVersion &&
      sameRelease(snapshot.transition.target, target)
    ) {
      return { applied: false, activation: snapshot };
    }
    if (
      snapshot.phase === LocalApplicationActivationPhase.ACTIVE ||
      snapshot.transition?.action !==
        LocalApplicationActivationAction.INSTALL ||
      snapshot.transition.transitionId !== options.transitionId ||
      current.record_version !== recordVersion
    ) {
      throw new LocalApplicationActivationConflictError(
        options.appId,
        'expected exact in-flight install version',
      );
    }
    if (sameRelease(snapshot.transition.target, target)) {
      return { applied: false, activation: snapshot };
    }
    const timestamp = Math.max(
      current.updated_at,
      observedAt(options.observedAt, now, 'replaceInstall.observedAt'),
    );
    const transitionId = createLocalApplicationActivationTransitionId({
      appId: options.appId,
      action: LocalApplicationActivationAction.INSTALL,
      source: null,
      target,
      sourceRecordVersion: current.record_version,
      sourceSelectionGeneration: current.selection_generation,
    });
    return await write(
      options.appId,
      current,
      replaceRecord(
        current,
        {
          phase: LocalApplicationActivationPhase.QUIESCING,
          desired_artifact_id: target.artifactId,
          desired_revision_id: target.revisionId,
          transition_id: transitionId,
          transition_action: LocalApplicationActivationAction.INSTALL,
          transition_source_record_version: current.record_version,
          transition_source_selection_generation: current.selection_generation,
          transition_source_artifact_id: null,
          transition_source_revision_id: null,
          transition_target_artifact_id: target.artifactId,
          transition_target_revision_id: target.revisionId,
          transition_started_at: timestamp,
        },
        timestamp,
      ),
    );
  }

  /** @param {{appId: string, action: 'update'|'rollback', source: {artifactId: string, revisionId: string}, target: {artifactId: string, revisionId: string}, observedAt?: number, unhealthyRollbackId?: string}} input - Update or rollback. @returns {Promise<Record<string, any>>} - Activation result. */
  async function beginChange(input) {
    const options = normalizeInput(
      input,
      new Set([
        'appId',
        'action',
        'source',
        'target',
        'observedAt',
        'unhealthyRollbackId',
      ]),
      'activation beginChange',
    );
    assertLogicalId(options.appId, 'beginChange.appId');
    const action = normalizeAction(options.action, false);
    const source = normalizeRelease(options.source, 'beginChange.source');
    const target = normalizeRelease(options.target, 'beginChange.target');
    if (options.unhealthyRollbackId !== undefined)
      assertLocalApplicationActivationTransitionId(options.unhealthyRollbackId);
    if (sameRelease(source, target)) {
      throw new TypeError('beginChange source and target must differ.');
    }
    const current = await read(options.appId);
    if (!current)
      throw new LocalApplicationActivationNotFoundError(options.appId);
    const snapshot = toSnapshot(current);
    if (
      snapshot.transition &&
      snapshot.transition.action === action &&
      sameRelease(snapshot.transition.source, source) &&
      sameRelease(snapshot.transition.target, target) &&
      (options.unhealthyRollbackId === undefined ||
        current.unhealthy_rollback_id === options.unhealthyRollbackId) &&
      sameRelease(snapshot.desired, target)
    ) {
      return { applied: false, activation: snapshot };
    }
    if (
      snapshot.phase !== LocalApplicationActivationPhase.ACTIVE ||
      !sameRelease(snapshot.selected, source)
    ) {
      throw new LocalApplicationActivationConflictError(
        options.appId,
        'expected exact active source release',
      );
    }
    if (
      action === LocalApplicationActivationAction.ROLLBACK &&
      !sameRelease(snapshot.rollbackCandidate, target)
    ) {
      throw new LocalApplicationActivationConflictError(
        options.appId,
        'rollback target is not the retained candidate',
      );
    }
    const timestamp = Math.max(
      current.updated_at,
      observedAt(options.observedAt, now, 'beginChange.observedAt'),
    );
    const record = changeRecord(current, action, target, timestamp);
    // Only a guarded change from an unstartable source to its exact retained
    // peer may opt out of default source restoration. Persist this choice in
    // the same CAS as intent so recovery cannot lose it on process death.
    if (options.unhealthyRollbackId !== undefined) {
      if (
        action !== LocalApplicationActivationAction.UPDATE ||
        !sameRelease(snapshot.rollbackCandidate, target) ||
        options.unhealthyRollbackId !== record.transition_id
      ) {
        throw new LocalApplicationActivationConflictError(
          options.appId,
          'stale unhealthy rollback',
        );
      }
      record.unhealthy_rollback_id = options.unhealthyRollbackId;
    }
    return await write(options.appId, current, record);
  }

  /** @param {unknown} input - Transition fence. @param {string} operation - Operation. @returns {Promise<{options: Record<string, any>, current: Record<string, any>, snapshot: Readonly<Record<string, any>>, timestamp: number}>} - Current transition. */
  async function currentTransition(input, operation) {
    const options = normalizeInput(
      input,
      new Set(['appId', 'transitionId', 'observedAt']),
      `activation ${operation}`,
    );
    assertLogicalId(options.appId, `${operation}.appId`);
    assertLocalApplicationActivationTransitionId(
      options.transitionId,
      `${operation}.transitionId`,
    );
    const current = await read(options.appId);
    if (!current)
      throw new LocalApplicationActivationNotFoundError(options.appId);
    const snapshot = toSnapshot(current);
    return {
      options,
      current,
      snapshot,
      timestamp: Math.max(
        current.updated_at,
        observedAt(options.observedAt, now, `${operation}.observedAt`),
      ),
    };
  }

  /** @param {{appId: string, transitionId: string, observedAt?: number}} input - Transition. @returns {Promise<Record<string, any>>} - Activation result. */
  async function markQuiescent(input) {
    const context = await currentTransition(input, 'markQuiescent');
    if (
      context.snapshot.transition?.transitionId !== context.options.transitionId
    ) {
      throw new LocalApplicationActivationConflictError(
        context.options.appId,
        'stale transition',
      );
    }
    if (
      context.snapshot.phase === LocalApplicationActivationPhase.QUIESCENT ||
      context.snapshot.phase === LocalApplicationActivationPhase.SELECTED ||
      context.snapshot.phase === LocalApplicationActivationPhase.ACTIVATING
    ) {
      return { applied: false, activation: context.snapshot };
    }
    if (context.snapshot.phase !== LocalApplicationActivationPhase.QUIESCING) {
      throw new LocalApplicationActivationConflictError(
        context.options.appId,
        `expected QUIESCING, found ${context.snapshot.phase}`,
      );
    }
    return await write(
      context.options.appId,
      context.current,
      replaceRecord(
        context.current,
        { phase: LocalApplicationActivationPhase.QUIESCENT },
        context.timestamp,
      ),
    );
  }

  /**
   * Check before touching the physical selector, including on recovery of a
   * QUIESCENT row left by an older binary. markSelected repeats the CAS.
   * @param {{appId:string,transitionId:string}} input - Pending operation.
   */
  async function assertCanSelect(input) {
    const { snapshot } = await currentTransition(input, 'assertCanSelect');
    if (
      snapshot.phase !== LocalApplicationActivationPhase.QUIESCENT ||
      snapshot.transition?.transitionId !== input.transitionId
    )
      throw new LocalApplicationActivationConflictError(
        input.appId,
        'stale selection',
      );
    if (snapshot.transition.source) await stoppedCoordinatorFence(input.appId);
  }

  /** @param {{appId: string, transitionId: string, destination: 'source'|'target', observedAt?: number}} input - Selection. @returns {Promise<Record<string, any>>} - Activation result. */
  async function markSelected(input) {
    const options = normalizeInput(
      input,
      new Set(['appId', 'transitionId', 'destination', 'observedAt']),
      'activation markSelected',
    );
    if (
      options.destination !== LocalApplicationActivationDestination.SOURCE &&
      options.destination !== LocalApplicationActivationDestination.TARGET
    ) {
      throw new TypeError(
        "markSelected.destination must be 'source' or 'target'.",
      );
    }
    const context = await currentTransition(
      {
        appId: options.appId,
        transitionId: options.transitionId,
        ...(Object.prototype.hasOwnProperty.call(options, 'observedAt')
          ? { observedAt: options.observedAt }
          : {}),
      },
      'markSelected',
    );
    if (context.snapshot.transition?.transitionId !== options.transitionId) {
      throw new LocalApplicationActivationConflictError(
        options.appId,
        'stale transition',
      );
    }
    const release =
      options.destination === LocalApplicationActivationDestination.SOURCE
        ? context.snapshot.transition.source
        : context.snapshot.transition.target;
    if (release === null || !sameRelease(context.snapshot.desired, release)) {
      throw new LocalApplicationActivationConflictError(
        options.appId,
        'destination does not match desired release',
      );
    }
    if (
      (context.snapshot.phase === LocalApplicationActivationPhase.SELECTED ||
        context.snapshot.phase ===
          LocalApplicationActivationPhase.ACTIVATING) &&
      sameRelease(context.snapshot.selected, release)
    ) {
      return { applied: false, activation: context.snapshot };
    }
    if (context.snapshot.phase !== LocalApplicationActivationPhase.QUIESCENT) {
      throw new LocalApplicationActivationConflictError(
        options.appId,
        `expected QUIESCENT, found ${context.snapshot.phase}`,
      );
    }
    const changed = !sameRelease(context.snapshot.selected, release);
    const record = replaceRecord(
      context.current,
      {
        phase: LocalApplicationActivationPhase.SELECTED,
        selection_generation: changed
          ? positiveInteger(
              context.current.selection_generation + 1,
              'next activation selection generation',
            )
          : context.current.selection_generation,
        selected_artifact_id: release.artifactId,
        selected_revision_id: release.revisionId,
      },
      context.timestamp,
    );
    return await write(options.appId, context.current, record);
  }

  /** @param {{appId: string, transitionId: string, observedAt?: number}} input - Transition. @returns {Promise<Record<string, any>>} - Activation result. */
  async function markActivating(input) {
    const context = await currentTransition(input, 'markActivating');
    if (
      context.snapshot.transition?.transitionId !== context.options.transitionId
    ) {
      throw new LocalApplicationActivationConflictError(
        context.options.appId,
        'stale transition',
      );
    }
    if (context.snapshot.phase === LocalApplicationActivationPhase.ACTIVATING) {
      return { applied: false, activation: context.snapshot };
    }
    if (
      context.snapshot.phase !== LocalApplicationActivationPhase.SELECTED ||
      !sameRelease(context.snapshot.selected, context.snapshot.desired)
    ) {
      throw new LocalApplicationActivationConflictError(
        context.options.appId,
        `expected exact SELECTED release, found ${context.snapshot.phase}`,
      );
    }
    return await write(
      context.options.appId,
      context.current,
      replaceRecord(
        context.current,
        { phase: LocalApplicationActivationPhase.ACTIVATING },
        context.timestamp,
      ),
    );
  }

  /** @param {{appId: string, transitionId: string, observedAt?: number}} input - Failed target transition. @returns {Promise<Record<string, any>>} - Activation result. */
  async function beginSourceRestore(input) {
    const context = await currentTransition(input, 'beginSourceRestore');
    if (
      context.snapshot.transition?.transitionId !== context.options.transitionId
    ) {
      throw new LocalApplicationActivationConflictError(
        context.options.appId,
        'stale transition',
      );
    }
    const source = context.snapshot.transition.source;
    if (context.snapshot.transition.retryTarget) {
      throw new LocalApplicationActivationConflictError(
        context.options.appId,
        'cannot restore an unhealthy rollback source',
      );
    }
    if (source === null) {
      throw new LocalApplicationActivationConflictError(
        context.options.appId,
        'install transition has no source to restore',
      );
    }
    if (sameRelease(context.snapshot.desired, source)) {
      return { applied: false, activation: context.snapshot };
    }
    if (context.snapshot.phase === LocalApplicationActivationPhase.ACTIVE) {
      throw new LocalApplicationActivationConflictError(
        context.options.appId,
        'transition is already complete',
      );
    }
    if (
      context.snapshot.phase !== LocalApplicationActivationPhase.ACTIVATING ||
      !sameRelease(
        context.snapshot.selected,
        context.snapshot.transition.target,
      ) ||
      !sameRelease(
        context.snapshot.desired,
        context.snapshot.transition.target,
      ) ||
      context.snapshot.selectionGeneration !==
        context.snapshot.transition.sourceSelectionGeneration + 1
    ) {
      throw new LocalApplicationActivationConflictError(
        context.options.appId,
        'source restoration requires the exact activating target selection',
      );
    }
    const record = replaceRecord(
      context.current,
      {
        phase: LocalApplicationActivationPhase.QUIESCING,
        desired_artifact_id: source.artifactId,
        desired_revision_id: source.revisionId,
      },
      context.timestamp,
    );
    return await write(context.options.appId, context.current, record);
  }

  /** @param {{appId: string, transitionId: string, observedAt?: number}} input - Forward change refused before the selected source was stopped. @returns {Promise<Record<string, any>>} - Activation result. */
  async function abortChange(input) {
    const context = await currentTransition(input, 'abortChange');
    if (
      context.snapshot.phase === LocalApplicationActivationPhase.ACTIVE &&
      context.snapshot.lastTransition?.transitionId ===
        context.options.transitionId &&
      context.snapshot.lastTransition.outcome ===
        LocalApplicationActivationOutcome.SOURCE_RETAINED
    ) {
      return { applied: false, activation: context.snapshot };
    }
    if (
      context.snapshot.transition?.transitionId !== context.options.transitionId
    ) {
      throw new LocalApplicationActivationConflictError(
        context.options.appId,
        'stale transition',
      );
    }
    const transition = context.snapshot.transition;
    if (
      transition.action === LocalApplicationActivationAction.INSTALL ||
      transition.source === null ||
      context.snapshot.phase !== LocalApplicationActivationPhase.QUIESCING ||
      !sameRelease(context.snapshot.selected, transition.source) ||
      !sameRelease(context.snapshot.desired, transition.target) ||
      context.snapshot.selectionGeneration !==
        transition.sourceSelectionGeneration
    ) {
      throw new LocalApplicationActivationConflictError(
        context.options.appId,
        'change can be aborted only before source quiescence or selection changes',
      );
    }
    const record = replaceRecord(
      context.current,
      {
        phase: LocalApplicationActivationPhase.ACTIVE,
        desired_artifact_id: transition.source.artifactId,
        desired_revision_id: transition.source.revisionId,
        transition_id: null,
        transition_action: null,
        transition_source_record_version: null,
        transition_source_selection_generation: null,
        transition_source_artifact_id: null,
        transition_source_revision_id: null,
        transition_target_artifact_id: null,
        transition_target_revision_id: null,
        transition_started_at: null,
        last_transition_id: context.options.transitionId,
        last_transition_outcome:
          LocalApplicationActivationOutcome.SOURCE_RETAINED,
      },
      context.timestamp,
    );
    return await write(context.options.appId, context.current, record);
  }

  /** @param {{appId: string, transitionId: string, observedAt?: number}} input - Healthy selected release. @returns {Promise<Record<string, any>>} - Activation result. */
  async function completeActivation(input) {
    const context = await currentTransition(input, 'completeActivation');
    if (
      context.snapshot.phase === LocalApplicationActivationPhase.ACTIVE &&
      context.snapshot.lastTransition?.transitionId ===
        context.options.transitionId
    ) {
      return { applied: false, activation: context.snapshot };
    }
    if (
      context.snapshot.transition?.transitionId !== context.options.transitionId
    ) {
      throw new LocalApplicationActivationConflictError(
        context.options.appId,
        'stale transition',
      );
    }
    if (
      context.snapshot.phase !== LocalApplicationActivationPhase.ACTIVATING ||
      !sameRelease(context.snapshot.selected, context.snapshot.desired)
    ) {
      throw new LocalApplicationActivationConflictError(
        context.options.appId,
        `expected exact ACTIVATING release, found ${context.snapshot.phase}`,
      );
    }
    const transition = context.snapshot.transition;
    const targetActive = sameRelease(
      context.snapshot.selected,
      transition.target,
    );
    const sourceRestored = sameRelease(
      context.snapshot.selected,
      transition.source,
    );
    if (!targetActive && !sourceRestored) {
      throw new LocalApplicationActivationConflictError(
        context.options.appId,
        'selected release is outside the transition',
      );
    }
    const expectedSelectionGeneration =
      transition.sourceSelectionGeneration + (targetActive ? 1 : 2);
    if (context.snapshot.selectionGeneration !== expectedSelectionGeneration) {
      throw new LocalApplicationActivationConflictError(
        context.options.appId,
        'selected release generation does not prove the activation outcome',
      );
    }
    const rollbackCandidate = targetActive
      ? transition.source
      : context.snapshot.rollbackCandidate;
    const record = replaceRecord(
      context.current,
      {
        phase: LocalApplicationActivationPhase.ACTIVE,
        desired_artifact_id: context.snapshot.selected.artifactId,
        desired_revision_id: context.snapshot.selected.revisionId,
        rollback_artifact_id: rollbackCandidate?.artifactId ?? null,
        rollback_revision_id: rollbackCandidate?.revisionId ?? null,
        transition_id: null,
        transition_action: null,
        transition_source_record_version: null,
        transition_source_selection_generation: null,
        transition_source_artifact_id: null,
        transition_source_revision_id: null,
        transition_target_artifact_id: null,
        transition_target_revision_id: null,
        transition_started_at: null,
        last_transition_id: context.options.transitionId,
        last_transition_outcome: targetActive
          ? LocalApplicationActivationOutcome.TARGET_ACTIVE
          : LocalApplicationActivationOutcome.SOURCE_RESTORED,
      },
      context.timestamp,
    );
    return await write(context.options.appId, context.current, record);
  }

  /**
   * Explicitly retire a never-accepted pause after verifying the source.
   * Race the resident's atomic pause+beginChange on both records: either it
   * wins and we must recover CLOSED, or its old request can never commit.
   * @param {{appId:string, transitionId:string, target:{artifactId:string,revisionId:string}, barrier:import('./coordinator-quiescence-barrier.js').CoordinatorQuiescenceBarrierSnapshot|null}} input - Exact observed request.
   * @returns {Promise<Record<string,any>>} - Fenced retention.
   */
  async function retireDrain({ appId, transitionId, target, barrier }) {
    const current = await read(appId);
    if (
      !current ||
      current.phase !== LocalApplicationActivationPhase.ACTIVE ||
      changeRecord(
        current,
        LocalApplicationActivationAction.UPDATE,
        target,
        now(),
      ).transition_id !== transitionId
    )
      throw new LocalApplicationActivationConflictError(
        appId,
        'stale pre-pause drain',
      );
    return await write(
      appId,
      current,
      replaceRecord(
        current,
        {
          last_transition_id: transitionId,
          last_transition_outcome:
            LocalApplicationActivationOutcome.SOURCE_RETAINED,
        },
        now(),
      ),
      // Retiring a superseded request creates no work and never changes a
      // manual pause. Fence that exact CLOSED generation just like OPEN.
      [
        barrier?.state === 'CLOSED' && barrier.appId === appId
          ? createCoordinatorQuiescenceBarrierFence(barrier)
          : createCoordinatorQuiescenceAdmissionFence({ appId, barrier }),
      ],
    );
  }

  return Object.freeze({
    get,
    retireDrain,
    beginInstall,
    replaceInstall,
    beginChange,
    markQuiescent,
    assertCanSelect,
    markSelected,
    markActivating,
    beginSourceRestore,
    abortChange,
    completeActivation,
  });
}

/** @param {string} appId - Application. @param {Record<string, any> | null} record - Activation record. @returns {Readonly<import('../storage/base.js').TransactionConditionCheck>} - Portable transaction fence. */
function createAdmissionFence(appId, record) {
  const conditionCheck = {
    keyName: KEY_NAME,
    keyValue: getLocalApplicationActivationPartitionKey(appId),
    sortKeyName: SORT_KEY_NAME,
    sortKeyValue: LOCAL_APPLICATION_ACTIVATION_SORT_KEY,
    conditions: record
      ? [
          eq('schema_version', record.schema_version),
          eq('record_kind', record.record_kind),
          eq('app_id', record.app_id),
          eq('record_version', record.record_version),
          eq('selection_generation', record.selection_generation),
          eq('phase', record.phase),
          eq('selected_artifact_id', record.selected_artifact_id),
          eq('selected_revision_id', record.selected_revision_id),
          eq('desired_artifact_id', record.desired_artifact_id),
          eq('desired_revision_id', record.desired_revision_id),
          eq('transition_id', record.transition_id),
        ]
      : [notExists(SORT_KEY_NAME)],
  };
  for (const condition of conditionCheck.conditions) Object.freeze(condition);
  Object.freeze(conditionCheck.conditions);
  return Object.freeze(conditionCheck);
}

/**
 * No local writer may enter the stop/selector gap. A manual command has no
 * selected-service start proof, so it must also wait through ACTIVATING.
 * Check both ownership and authority: a caller may pause between those steps.
 * @param {{db:import('../storage/base.js').DBClient,tableName:string,appId:string,resident:boolean}} input - Local writer.
 */
export async function getLocalApplicationWriterFence(input) {
  const record = await readStored(input.db, input.tableName, input.appId);
  if (
    record &&
    // Target-only rollback already stopped its source before intent. Do
    // not replace an abandoned claim while waiting for the stop barrier.
    ((record.phase === LocalApplicationActivationPhase.QUIESCING &&
      record.unhealthy_rollback_id) ||
      record.phase === LocalApplicationActivationPhase.QUIESCENT ||
      record.phase === LocalApplicationActivationPhase.SELECTED ||
      (!input.resident &&
        record.phase === LocalApplicationActivationPhase.ACTIVATING))
  )
    throw new LocalApplicationActivationConflictError(
      input.appId,
      'local writer acquisition is closed during service selection',
    );
  return createAdmissionFence(input.appId, record);
}

/** @param {{db: import('../storage/base.js').DBClient, tableName: string, appId: string, revisionId: string}} input - Run admission request. @returns {Promise<Readonly<import('../storage/base.js').TransactionConditionCheck>>} - Same-transaction run fence. */
export async function getLocalApplicationRunCreationFence(input) {
  if (!input?.db || typeof input.db.get !== 'function') {
    throw new TypeError(
      'run creation admission requires a DB client with get.',
    );
  }
  if (typeof input.tableName !== 'string' || !input.tableName.trim()) {
    throw new TypeError('run creation admission requires a tableName.');
  }
  assertLogicalId(input.appId, 'run admission.appId');
  assertApplicationRevisionId(input.revisionId, 'run admission.revisionId');
  const record = await readStored(
    input.db,
    input.tableName.trim(),
    input.appId,
  );
  if (!record) return createAdmissionFence(input.appId, null);
  const selected = readStoredRelease(record, 'selected', 'selected', true);
  if (
    record.phase !== LocalApplicationActivationPhase.ACTIVE ||
    selected === null ||
    selected.revisionId !== input.revisionId
  ) {
    throw new LocalApplicationAdmissionClosedError({
      appId: input.appId,
      revisionId: input.revisionId,
      operation: 'run-creation',
      phase: record.phase,
      selectedRevisionId: selected?.revisionId,
    });
  }
  return createAdmissionFence(input.appId, record);
}

/** @param {{db: import('../storage/base.js').DBClient, tableName: string, appId: string, revisionId: string, artifactId?: string}} input - Service admission request. @returns {Promise<Readonly<import('../storage/base.js').TransactionConditionCheck>>} - Same-transaction service fence. */
export async function getLocalApplicationServiceStartFence(input) {
  if (!input?.db || typeof input.db.get !== 'function') {
    throw new TypeError(
      'service start admission requires a DB client with get.',
    );
  }
  if (typeof input.tableName !== 'string' || !input.tableName.trim()) {
    throw new TypeError('service start admission requires a tableName.');
  }
  assertLogicalId(input.appId, 'service admission.appId');
  assertApplicationRevisionId(input.revisionId, 'service admission.revisionId');
  if (input.artifactId !== undefined) {
    assertArtifactId(input.artifactId, 'service admission.artifactId');
  }
  const record = await readStored(
    input.db,
    input.tableName.trim(),
    input.appId,
  );
  if (!record) return createAdmissionFence(input.appId, null);
  const selected = readStoredRelease(record, 'selected', 'selected', true);
  const desired = readStoredRelease(record, 'desired', 'desired', false);
  const source = readStoredRelease(
    record,
    'transition_source',
    'transition.source',
    true,
  );
  const target = readStoredRelease(
    record,
    'transition_target',
    'transition.target',
    true,
  );
  const drainingSource =
    record.phase === LocalApplicationActivationPhase.QUIESCING &&
    !record.unhealthy_rollback_id &&
    record.transition_action !== LocalApplicationActivationAction.INSTALL &&
    source !== null &&
    target !== null &&
    sameRelease(selected, source) &&
    sameRelease(desired, target);
  const phaseAdmits =
    record.phase === LocalApplicationActivationPhase.ACTIVE ||
    record.phase === LocalApplicationActivationPhase.ACTIVATING ||
    drainingSource;
  if (
    !phaseAdmits ||
    selected === null ||
    selected.revisionId !== input.revisionId ||
    input.artifactId === undefined ||
    selected.artifactId !== input.artifactId
  ) {
    throw new LocalApplicationAdmissionClosedError({
      appId: input.appId,
      revisionId: input.revisionId,
      ...(input.artifactId ? { artifactId: input.artifactId } : {}),
      operation: 'service-start',
      phase: record.phase,
      selectedRevisionId: selected?.revisionId,
    });
  }
  return createAdmissionFence(input.appId, record);
}

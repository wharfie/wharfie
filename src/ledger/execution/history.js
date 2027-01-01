import { assertApplicationRevisionId } from '../../contracts/application-revision.js';
import {
  cloneBoundedJsonObject,
  cloneJsonObject,
} from '../../contracts/json-value.js';
import { assertLogicalId } from '../../contracts/logical-id.js';
import {
  CONDITION_TYPE,
  DB_ADAPTER_NAMES,
  KEY_TYPE,
} from '../../storage/base.js';
import {
  EXECUTION_LEDGER_MAX_INLINE_PAYLOAD_BYTES,
  EXECUTION_LEDGER_SCHEMA_VERSION,
  ExecutionLedgerConflictError,
  ExecutionLedgerProjectionError,
  assertExactKeys,
  assertOpaqueId,
  hasSameCanonicalJson,
} from '../records/execution-ledger-contract.js';
import { normalizeManagedEffectSuccessorAuthorization } from '../records/managed-effect-successor-contract.js';
import {
  EXECUTION_LEDGER_SORT_KEY_PREFIX,
  getAttemptProjectionSortKey,
  getEffectProjectionSortKey,
  getEventSortKey,
  getInvocationProjectionSortKey,
  getRunHeadSortKey,
  getRunProjectionSortKey,
  getWorkflowCursorProjectionSortKey,
  getWorkflowSignalDeliveryProjectionSortKey,
  getWorkflowSignalWaitProjectionSortKey,
  getWorkflowTimerProjectionSortKey,
} from '../records/record-key.js';
import { createExecutionLedgerRunDirectoryScope } from '../records/run-directory.js';
import { assertWorkflowRunId } from '../records/workflow-execution-contract.js';
import {
  eventSnapshots,
  normalizeEventRecord,
  normalizeTransitionReceipt,
} from './events.js';
import { applyEvent } from './fold.js';
import { createLedgerPayloadReader } from './payloads.js';
import {
  KEY_NAME,
  SORT_KEY_NAME,
  attemptMapKey,
  createSignalDeliveryIdentityRecord,
  createSuccessorIdentityRecord,
  effectMapKey,
  getSignalDeliveryIdentitySortKey,
  getSuccessorIdentitySortKey,
  normalizeAttemptSnapshot,
  normalizeEffectSnapshot,
  normalizeInvocationSnapshot,
  normalizeRunSnapshot,
  normalizeWorkflowCursorSnapshot,
  normalizeWorkflowSignalDeliverySnapshot,
  normalizeWorkflowSignalWaitSnapshot,
  normalizeWorkflowTimerSnapshot,
  requireRecord,
  sameSnapshot,
} from './snapshots.js';

const RUN_READ_MAX_ATTEMPTS = 3;

/**
 * @param {string} propertyName - Property name.
 * @param {string} propertyValue - Required primary-key value.
 * @returns {import('../../storage/base.js').KeyCondition} - Primary-key equality condition.
 */
export function pkEq(propertyName, propertyValue) {
  return {
    keyType: KEY_TYPE.PRIMARY,
    conditionType: CONDITION_TYPE.EQUALS,
    propertyName,
    propertyValue,
  };
}

/**
 * @param {string} propertyName - Sort-key field.
 * @param {string} propertyValue - Required sort-key prefix.
 * @returns {import('../../storage/base.js').KeyCondition} - Sort-key prefix condition.
 */
export function skBegins(propertyName, propertyValue) {
  return {
    keyType: KEY_TYPE.SORT,
    conditionType: CONDITION_TYPE.BEGINS_WITH,
    propertyName,
    propertyValue,
  };
}

/**
 * @param {HistoryCapabilities['db']} db - Store-scoped reads.
 * @param {HistoryCapabilities['adapterIdentity']} adapterIdentity - Original adapter identity probe.
 * @param {string} tableName - One-table ledger namespace.
 * @param {string} runId - Run identity.
 * @param {number} [maxAttempts] - Limit complete queries when the head moves.
 * @returns {Promise<Record<string, any>[]>} - All records for the run.
 */
async function readRunRecords(
  db,
  adapterIdentity,
  tableName,
  runId,
  maxAttempts = RUN_READ_MAX_ATTEMPTS,
) {
  const query = {
    tableName,
    consistentRead: true,
    // A custom V10 table may deliberately retain older or lifecycle rows in the
    // same physical partition. Only the fresh V10 record namespace participates
    // in replay; no old history is accidentally treated as a malformed V10 run.
    keyConditions: [
      pkEq(KEY_NAME, runId),
      skBegins(SORT_KEY_NAME, EXECUTION_LEDGER_SORT_KEY_PREFIX),
    ],
  };
  // Local adapters scan synchronously in one snapshot, including when the
  // resident performs the scan for a remote facade.
  const adapter = adapterIdentity();
  if (adapter === DB_ADAPTER_NAMES.LMDB || adapter === DB_ADAPTER_NAMES.VANILLA)
    return await db.query(query);

  // DynamoDB's consistent reads don't isolate successive pages. Every append
  // advances the head atomically with the projections. Fence the entire query:
  // the head *in* the result may itself come from either side of a commit.
  const headKey = {
    tableName,
    keyName: KEY_NAME,
    keyValue: runId,
    sortKeyName: SORT_KEY_NAME,
    sortKeyValue: getRunHeadSortKey(),
    consistentRead: true,
  };
  let before = await db.get(headKey);
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const records = await db.query(query);
    const after = await db.get(headKey);
    if (hasSameCanonicalJson(before, after)) {
      const head = records.find(
        (record) => record?.[SORT_KEY_NAME] === headKey.sortKeyValue,
      );
      if (!hasSameCanonicalJson(head, after)) {
        // A lost admission response can leave the first run query empty
        // during reconciliation. Never report absence against a known head.
        if (!records.length && attempt + 1 < maxAttempts) continue;
        throw new ExecutionLedgerProjectionError(runId, 'run head mismatch');
      }
      return records;
    }
    before = after;
  }
  throw new ExecutionLedgerConflictError(runId, 'run changed during read');
}

/**
 * Fold one run's retained event stream, then verify every current projection
 * against that fold before returning state that may authorize another write.
 * @param {Record<string, any>[]} records - All partition records.
 * @param {string} runId - Expected run identity.
 * @param {ReturnType<typeof createLedgerPayloadReader>} payloadReader - Verified reader created for this fold alone.
 * @param {Map<string, {descriptor: {kind: string, version: number}, verify: (input: Record<string, any>) => boolean}>} effectVerifierRegistry - Versioned deterministic effect verifiers.
 * @returns {Promise<{head: Record<string, any>, run: Record<string, any>, workflowCursor?: Record<string, any>, invocations: Map<string, Record<string, any>>, timers: Map<string, Record<string, any>>, signalWaits: Map<string, Record<string, any>>, signalDeliveries: Map<string, Record<string, any>>, attempts: Map<string, Record<string, any>>, effects: Map<string, Record<string, any>>, events: Record<string, any>[]}|null>} - Verified current state, if the run exists.
 */
async function foldAndVerifyRun(
  records,
  runId,
  payloadReader,
  effectVerifierRegistry,
) {
  if (records.length === 0) return null;

  /** @type {Record<string, any> | undefined} */
  let head;
  /** @type {Record<string, any> | undefined} */
  let runProjection;
  /** @type {Record<string, any> | undefined} */
  let workflowCursorProjection;
  const invocationProjections = new Map();
  const timerProjections = new Map();
  const signalWaitProjections = new Map();
  const signalDeliveryProjections = new Map();
  const attemptProjections = new Map();
  const effectProjections = new Map();
  /** @type {Record<string, any>[]} */
  const rawEvents = [];
  /** @type {Record<string, any>[]} */
  const rawReceipts = [];

  for (const record of records) {
    if (!record || record[KEY_NAME] !== runId) {
      throw new ExecutionLedgerProjectionError(runId, 'partition identity');
    }
    switch (record.record_type) {
      case 'execution_ledger_head':
        if (head || record[SORT_KEY_NAME] !== getRunHeadSortKey()) {
          throw new ExecutionLedgerProjectionError(runId, 'duplicate run head');
        }
        head = requireRecord(
          record,
          runId,
          getRunHeadSortKey(),
          'execution_ledger_head',
        );
        break;
      case 'execution_ledger_run_projection':
        if (
          runProjection ||
          record[SORT_KEY_NAME] !== getRunProjectionSortKey()
        ) {
          throw new ExecutionLedgerProjectionError(
            runId,
            'duplicate run projection',
          );
        }
        runProjection = requireRecord(
          record,
          runId,
          getRunProjectionSortKey(),
          'execution_ledger_run_projection',
        );
        break;
      case 'execution_ledger_workflow_cursor_projection': {
        if (workflowCursorProjection) {
          throw new ExecutionLedgerProjectionError(
            runId,
            'duplicate workflow cursor projection',
          );
        }
        const cursor = normalizeWorkflowCursorSnapshot(record.data, runId);
        requireRecord(
          record,
          runId,
          getWorkflowCursorProjectionSortKey(),
          'execution_ledger_workflow_cursor_projection',
        );
        if (
          record.disposition !== cursor.disposition ||
          record.version !== cursor.version ||
          record.sequence !== cursor.lastSequence ||
          record.revision_id !== cursor.revisionId
        ) {
          throw new ExecutionLedgerProjectionError(
            runId,
            'workflow cursor projection index mismatch',
          );
        }
        workflowCursorProjection = cursor;
        break;
      }
      case 'execution_ledger_invocation_projection': {
        const invocation = normalizeInvocationSnapshot(record.data, runId);
        const expectedSortKey = getInvocationProjectionSortKey(
          invocation.invocationId,
        );
        requireRecord(
          record,
          runId,
          expectedSortKey,
          'execution_ledger_invocation_projection',
        );
        if (
          record.invocation_id !== invocation.invocationId ||
          record.status !== invocation.status ||
          record.generation !== invocation.generation ||
          record.version !== invocation.version ||
          record.revision_id !== invocation.revisionId ||
          invocationProjections.has(invocation.invocationId)
        ) {
          throw new ExecutionLedgerProjectionError(
            runId,
            'invocation projection index mismatch',
          );
        }
        invocationProjections.set(invocation.invocationId, invocation);
        break;
      }
      case 'execution_ledger_workflow_timer_projection': {
        const timer = normalizeWorkflowTimerSnapshot(record.data, runId);
        const expectedSortKey = getWorkflowTimerProjectionSortKey(
          timer.timerId,
        );
        requireRecord(
          record,
          runId,
          expectedSortKey,
          'execution_ledger_workflow_timer_projection',
        );
        if (
          record.timer_id !== timer.timerId ||
          record.status !== timer.status ||
          record.version !== timer.version ||
          record.sequence !== timer.lastSequence ||
          record.revision_id !== timer.revisionId ||
          timerProjections.has(timer.timerId)
        ) {
          throw new ExecutionLedgerProjectionError(
            runId,
            'workflow timer projection index mismatch',
          );
        }
        timerProjections.set(timer.timerId, timer);
        break;
      }
      case 'execution_ledger_workflow_signal_wait_projection': {
        const wait = normalizeWorkflowSignalWaitSnapshot(record.data, runId);
        const expectedSortKey = getWorkflowSignalWaitProjectionSortKey(
          wait.signalWaitId,
        );
        requireRecord(
          record,
          runId,
          expectedSortKey,
          'execution_ledger_workflow_signal_wait_projection',
        );
        if (
          record.signal_wait_id !== wait.signalWaitId ||
          record.status !== wait.status ||
          record.version !== wait.version ||
          record.sequence !== wait.lastSequence ||
          record.revision_id !== wait.revisionId ||
          signalWaitProjections.has(wait.signalWaitId)
        ) {
          throw new ExecutionLedgerProjectionError(
            runId,
            'workflow signal-wait projection index mismatch',
          );
        }
        signalWaitProjections.set(wait.signalWaitId, wait);
        break;
      }
      case 'execution_ledger_workflow_signal_delivery_projection': {
        const delivery = normalizeWorkflowSignalDeliverySnapshot(
          record.data,
          runId,
        );
        const expectedSortKey = getWorkflowSignalDeliveryProjectionSortKey(
          delivery.deliveryId,
        );
        requireRecord(
          record,
          runId,
          expectedSortKey,
          'execution_ledger_workflow_signal_delivery_projection',
        );
        if (
          record.delivery_id !== delivery.deliveryId ||
          record.status !== delivery.status ||
          record.version !== delivery.version ||
          record.sequence !== delivery.lastSequence ||
          signalDeliveryProjections.has(delivery.deliveryId)
        ) {
          throw new ExecutionLedgerProjectionError(
            runId,
            'workflow signal delivery projection index mismatch',
          );
        }
        signalDeliveryProjections.set(delivery.deliveryId, delivery);
        break;
      }
      case 'execution_ledger_attempt_projection': {
        const attempt = normalizeAttemptSnapshot(record.data, runId);
        const expectedSortKey = getAttemptProjectionSortKey(attempt.attemptId);
        requireRecord(
          record,
          runId,
          expectedSortKey,
          'execution_ledger_attempt_projection',
        );
        const key = attemptMapKey(attempt.invocationId, attempt.attemptId);
        if (
          record.invocation_id !== attempt.invocationId ||
          record.attempt_id !== attempt.attemptId ||
          record.status !== attempt.status ||
          record.generation !== attempt.generation ||
          record.version !== attempt.version ||
          record.fencing_token !== attempt.fencingToken ||
          record.coordinator_epoch !== attempt.coordinatorEpoch ||
          record.revision_id !== attempt.revisionId ||
          attemptProjections.has(key)
        ) {
          throw new ExecutionLedgerProjectionError(
            runId,
            'attempt projection index mismatch',
          );
        }
        attemptProjections.set(key, attempt);
        break;
      }
      case 'execution_ledger_effect_projection': {
        const effect = normalizeEffectSnapshot(record.data, runId);
        const expectedSortKey = getEffectProjectionSortKey(
          effect.invocationId,
          effect.effectId,
        );
        requireRecord(
          record,
          runId,
          expectedSortKey,
          'execution_ledger_effect_projection',
        );
        const key = effectMapKey(effect.invocationId, effect.effectId);
        if (
          record.invocation_id !== effect.invocationId ||
          record.effect_id !== effect.effectId ||
          record.destination_effect_id !== effect.destinationEffectId ||
          record.status !== effect.status ||
          record.version !== effect.version ||
          record.revision_id !== effect.revisionId ||
          effectProjections.has(key)
        ) {
          throw new ExecutionLedgerProjectionError(
            runId,
            'effect projection index mismatch',
          );
        }
        effectProjections.set(key, effect);
        break;
      }
      case 'execution_ledger_event':
        rawEvents.push(record);
        break;
      case 'execution_ledger_transition':
        rawReceipts.push(record);
        break;
      default:
        throw new ExecutionLedgerProjectionError(runId, 'unknown record type');
    }
  }

  if (!head || !runProjection) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'missing head or run projection',
    );
  }
  if (
    !Number.isSafeInteger(head.version) ||
    head.version < 1 ||
    !Number.isSafeInteger(head.sequence) ||
    head.sequence < 1 ||
    typeof head.app_id !== 'string' ||
    typeof head.revision_id !== 'string'
  ) {
    throw new ExecutionLedgerProjectionError(runId, 'invalid run head');
  }
  assertLogicalId(head.app_id, 'run head app_id');
  assertApplicationRevisionId(head.revision_id, 'run head revision_id');

  const events = rawEvents
    .map((event) => normalizeEventRecord(event, runId))
    .sort((left, right) => left.sequence - right.sequence);
  if (events.length !== head.sequence) {
    throw new ExecutionLedgerProjectionError(runId, 'event sequence length');
  }
  const receipts = rawReceipts.map((receipt) =>
    normalizeTransitionReceipt(receipt, runId),
  );
  if (receipts.length !== events.length) {
    throw new ExecutionLedgerProjectionError(runId, 'transition receipt count');
  }
  const receiptsByTransition = new Map();
  for (const receipt of receipts) {
    if (receiptsByTransition.has(receipt.transition_id)) {
      throw new ExecutionLedgerProjectionError(
        runId,
        'duplicate transition receipt',
      );
    }
    receiptsByTransition.set(receipt.transition_id, receipt);
  }

  /** @type {{run?: Record<string, any>, workflowCursor?: Record<string, any>, invocations: Map<string, Record<string, any>>, timers: Map<string, Record<string, any>>, signalWaits: Map<string, Record<string, any>>, signalDeliveries: Map<string, Record<string, any>>, attempts: Map<string, Record<string, any>>, effects: Map<string, Record<string, any>>, eventsBySequence: Map<number, Record<string, any>>, eventsById: Map<string, Record<string, any>>}} */
  const state = {
    invocations: new Map(),
    timers: new Map(),
    signalWaits: new Map(),
    signalDeliveries: new Map(),
    attempts: new Map(),
    effects: new Map(),
    eventsBySequence: new Map(),
    eventsById: new Map(),
  };
  for (const [index, event] of events.entries()) {
    const expectedSequence = index + 1;
    if (
      event.sequence !== expectedSequence ||
      event[SORT_KEY_NAME] !== getEventSortKey(expectedSequence)
    ) {
      throw new ExecutionLedgerProjectionError(
        runId,
        'noncontiguous event stream',
      );
    }
    const snapshots = eventSnapshots(event, runId);
    const receipt = receiptsByTransition.get(event.transition_id);
    if (
      !receipt ||
      receipt.sequence !== event.sequence ||
      receipt.event_id !== event.event_id ||
      receipt.type !== event.type ||
      receipt.request_digest !== event.request_digest
    ) {
      throw new ExecutionLedgerProjectionError(
        runId,
        'transition receipt disagrees with event',
      );
    }
    const receiptTarget =
      snapshots.effect || snapshots.attempt || snapshots.reconciliation;
    const receiptAttempt = snapshots.attempt || snapshots.reconciliation;
    if (
      receiptTarget
        ? !receiptAttempt ||
          receipt.invocation_id !== receiptTarget.invocationId ||
          receipt.attempt_id !== receiptAttempt.attemptId ||
          (snapshots.effect
            ? receipt.effect_id !== snapshots.effect.effectId
            : Object.prototype.hasOwnProperty.call(receipt, 'effect_id'))
        : Object.prototype.hasOwnProperty.call(receipt, 'invocation_id') ||
          Object.prototype.hasOwnProperty.call(receipt, 'attempt_id') ||
          Object.prototype.hasOwnProperty.call(receipt, 'effect_id')
    ) {
      throw new ExecutionLedgerProjectionError(
        runId,
        'transition receipt attempt mismatch',
      );
    }
    await applyEvent(
      snapshots.run,
      snapshots.invocation,
      snapshots.workflowCursor,
      snapshots.nextInvocation,
      snapshots.timer,
      snapshots.nextTimer,
      snapshots.signalWait,
      snapshots.nextSignalWait,
      snapshots.signalDelivery,
      snapshots.attempt,
      snapshots.effect,
      snapshots.effects,
      snapshots.reconciliation,
      event,
      state,
      runId,
      payloadReader,
      effectVerifierRegistry,
    );
    if (
      state.eventsBySequence.has(event.sequence) ||
      state.eventsById.has(event.event_id)
    ) {
      throw new ExecutionLedgerProjectionError(
        runId,
        'duplicate event identity',
      );
    }
    state.eventsBySequence.set(event.sequence, event);
    state.eventsById.set(event.event_id, event);
  }

  if (!state.run) {
    throw new ExecutionLedgerProjectionError(runId, 'event stream has no run');
  }
  if (
    state.run.trigger.kind === 'workflow'
      ? !state.workflowCursor ||
        !workflowCursorProjection ||
        !sameSnapshot(state.workflowCursor, workflowCursorProjection)
      : state.workflowCursor || workflowCursorProjection
  ) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'workflow cursor projection disagrees',
    );
  }
  const expectedRun = normalizeRunSnapshot(runProjection.data, runId);
  if (
    !sameSnapshot(state.run, expectedRun) ||
    head.version !== state.run.version ||
    head.sequence !== state.run.lastSequence ||
    head.app_id !== state.run.appId ||
    head.revision_id !== state.run.revisionId ||
    runProjection.status !== state.run.status ||
    runProjection.version !== state.run.version ||
    runProjection.sequence !== state.run.lastSequence ||
    runProjection.app_id !== state.run.appId ||
    runProjection.revision_id !== state.run.revisionId
  ) {
    throw new ExecutionLedgerProjectionError(runId, 'run projection disagrees');
  }
  if (state.invocations.size !== invocationProjections.size) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'invocation projection count',
    );
  }
  for (const [invocationId, invocation] of state.invocations) {
    const projection = invocationProjections.get(invocationId);
    if (!projection || !sameSnapshot(invocation, projection)) {
      throw new ExecutionLedgerProjectionError(
        runId,
        'invocation projection disagrees',
      );
    }
  }
  /** @type {Array<[string, Map<string, Record<string, any>>, Map<string, Record<string, any>>]>} */
  const workflowProjectionSets = [
    ['workflow timer', state.timers, timerProjections],
    ['workflow signal-wait', state.signalWaits, signalWaitProjections],
    [
      'workflow signal delivery',
      state.signalDeliveries,
      signalDeliveryProjections,
    ],
  ];
  for (const [label, folded, projected] of workflowProjectionSets) {
    if (folded.size !== projected.size) {
      throw new ExecutionLedgerProjectionError(runId, `${label} count`);
    }
    for (const [key, snapshot] of folded) {
      const projection = projected.get(key);
      if (!projection || !sameSnapshot(snapshot, projection)) {
        throw new ExecutionLedgerProjectionError(runId, `${label} disagrees`);
      }
    }
  }
  if (state.attempts.size !== attemptProjections.size) {
    throw new ExecutionLedgerProjectionError(runId, 'attempt projection count');
  }
  for (const [key, attempt] of state.attempts) {
    const projection = attemptProjections.get(key);
    if (!projection || !sameSnapshot(attempt, projection)) {
      throw new ExecutionLedgerProjectionError(
        runId,
        'attempt projection disagrees',
      );
    }
  }
  if (state.effects.size !== effectProjections.size) {
    throw new ExecutionLedgerProjectionError(runId, 'effect projection count');
  }
  for (const [key, effect] of state.effects) {
    const projection = effectProjections.get(key);
    if (!projection || !sameSnapshot(effect, projection)) {
      throw new ExecutionLedgerProjectionError(
        runId,
        'effect projection disagrees',
      );
    }
  }

  return {
    head: cloneJsonObject(head, 'run head'),
    run: state.run,
    ...(state.workflowCursor ? { workflowCursor: state.workflowCursor } : {}),
    invocations: state.invocations,
    timers: state.timers,
    signalWaits: state.signalWaits,
    signalDeliveries: state.signalDeliveries,
    attempts: state.attempts,
    effects: state.effects,
    events,
  };
}

/**
 * @typedef {{
 *   db: Pick<import('../../storage/base.js').DBClient, 'get' | 'query'>,
 *   adapterIdentity: () => import('../../storage/base.js').DBAdapterIdentity | undefined,
 *   resolvedTableName: string,
 *   payloadStore: Parameters<typeof import('./payloads.js').createLedgerPayloadReader>[0],
 *   effectVerifierRegistry: ReturnType<typeof import('../records/execution-ledger-contract.js').normalizeEffectEvidenceVerifiers>,
 * }} HistoryCapabilities
 */

// Read and verify complete run histories and their atomic identity links.
export const bindHistory = (
  /** @type {HistoryCapabilities} */ {
    db,
    adapterIdentity,
    resolvedTableName,
    payloadStore,
    effectVerifierRegistry,
  },
) => {
  /**
   * @param {string} appId - Application scope.
   * @param {string} successorId - Stable public identity.
   * @returns {Promise<Record<string, any> | null>} - Verified identity row.
   */
  async function readSuccessorIdentityRecord(appId, successorId) {
    const scope = createExecutionLedgerRunDirectoryScope({ appId });
    const sortKey = getSuccessorIdentitySortKey(successorId);
    const raw = await db.get({
      tableName: resolvedTableName,
      keyName: KEY_NAME,
      keyValue: scope.directoryId,
      sortKeyName: SORT_KEY_NAME,
      sortKeyValue: sortKey,
      consistentRead: true,
    });
    if (!raw) return null;
    const record = cloneBoundedJsonObject(
      raw,
      EXECUTION_LEDGER_MAX_INLINE_PAYLOAD_BYTES,
      'successor identity record',
    );
    assertExactKeys(
      record,
      [
        KEY_NAME,
        SORT_KEY_NAME,
        'record_type',
        'schema_version',
        'app_id',
        'successor_id',
        'slot_id',
        'source_run_id',
        'target_run_id',
        'authorization_digest',
      ],
      'successor identity record',
    );
    if (
      record[KEY_NAME] !== scope.directoryId ||
      record[SORT_KEY_NAME] !== sortKey ||
      record.record_type !== 'execution_ledger_successor_identity' ||
      record.schema_version !== EXECUTION_LEDGER_SCHEMA_VERSION ||
      record.app_id !== appId ||
      record.successor_id !== successorId
    ) {
      throw new ExecutionLedgerProjectionError(
        record.target_run_id || successorId,
        'invalid successor identity record',
      );
    }
    for (const [field, label] of [
      ['slot_id', 'successor identity slot'],
      ['source_run_id', 'successor identity source run'],
      ['target_run_id', 'successor identity target run'],
      ['authorization_digest', 'successor identity authorization digest'],
    ]) {
      assertOpaqueId(record[field], label);
    }
    return record;
  }

  /**
   * @param {string} appId - Application identity scope.
   * @param {string} deliveryId - Stable public delivery identity.
   * @returns {Promise<Record<string, any> | null>} - Verified immutable identity row.
   */
  async function readSignalDeliveryIdentityRecord(appId, deliveryId) {
    const scope = createExecutionLedgerRunDirectoryScope({ appId });
    const sortKey = getSignalDeliveryIdentitySortKey(deliveryId);
    const raw = await db.get({
      tableName: resolvedTableName,
      keyName: KEY_NAME,
      keyValue: scope.directoryId,
      sortKeyName: SORT_KEY_NAME,
      sortKeyValue: sortKey,
      consistentRead: true,
    });
    if (!raw) return null;
    const record = cloneBoundedJsonObject(
      raw,
      EXECUTION_LEDGER_MAX_INLINE_PAYLOAD_BYTES,
      'signal delivery identity record',
    );
    assertExactKeys(
      record,
      [
        KEY_NAME,
        SORT_KEY_NAME,
        'record_type',
        'schema_version',
        'app_id',
        'delivery_id',
        'target_run_id',
        'signal_id',
        'payload_id',
        'actor_kind',
        'actor_id',
        'transition_id',
        'request_digest',
      ],
      'signal delivery identity record',
    );
    if (
      record[KEY_NAME] !== scope.directoryId ||
      record[SORT_KEY_NAME] !== sortKey ||
      record.record_type !== 'execution_ledger_signal_delivery_identity' ||
      record.schema_version !== EXECUTION_LEDGER_SCHEMA_VERSION ||
      record.app_id !== appId ||
      record.delivery_id !== deliveryId
    ) {
      throw new ExecutionLedgerProjectionError(
        record.target_run_id || deliveryId,
        'invalid signal delivery identity record',
      );
    }
    assertWorkflowRunId(record.target_run_id, 'signal identity target run');
    assertLogicalId(record.signal_id, 'signal identity signal');
    for (const [field, label] of [
      ['payload_id', 'signal identity payload'],
      ['actor_kind', 'signal identity actor kind'],
      ['actor_id', 'signal identity actor id'],
      ['transition_id', 'signal identity transition'],
      ['request_digest', 'signal identity request digest'],
    ]) {
      assertOpaqueId(record[field], label);
    }
    return record;
  }

  /**
   * @param {string} runId - Run identity.
   * @param {ReturnType<typeof createLedgerPayloadReader>} [payloadReader] - Unused reader the caller keeps for this one fold.
   * @param {number} [maxAttempts] - Limit complete run queries for this fold.
   * @returns {Promise<ReturnType<typeof foldAndVerifyRun>>} - Verified run state.
   */
  async function readFoldedRun(
    runId,
    payloadReader = createLedgerPayloadReader(payloadStore, runId),
    maxAttempts,
  ) {
    return await foldAndVerifyRun(
      await readRunRecords(
        db,
        adapterIdentity,
        resolvedTableName,
        runId,
        maxAttempts,
      ),
      runId,
      payloadReader,
      effectVerifierRegistry,
    );
  }

  /**
   * Use the small current projection only as a pre-fold application router.
   * A mismatched or malformed row is indistinguishable from absence here so a
   * cross-app request cannot force foreign event or payload verification. A
   * matching hint grants no authority: the complete fold below must still
   * validate this projection and every other retained record.
   * @param {string} runId - Exact durable run identity.
   * @param {string} appId - Requested application scope.
   * @returns {Promise<boolean>} - Whether the run may belong to this app.
   */
  async function hasRunProjectionAppScope(runId, appId) {
    const record = await db.get({
      tableName: resolvedTableName,
      keyName: KEY_NAME,
      keyValue: runId,
      sortKeyName: SORT_KEY_NAME,
      sortKeyValue: getRunProjectionSortKey(),
      consistentRead: true,
    });
    return Boolean(
      record &&
      typeof record === 'object' &&
      !Array.isArray(record) &&
      record.app_id === appId,
    );
  }

  /**
   * Verify the bounded cross-partition records created by one atomic successor
   * handoff. Base folds intentionally do not recurse, so both source and target
   * reads can validate their immediate edge without walking an ancestry chain.
   * @param {Record<string, any>} state - Locally folded run state.
   * @returns {Promise<void>}
   */
  async function verifyManagedEffectSuccessorLinks(state) {
    /** @type {Record<string, any>[]} */
    const authorizations = [];
    if (state.run.trigger?.kind === 'effect-successor') {
      authorizations.push(
        normalizeManagedEffectSuccessorAuthorization(state.run.trigger),
      );
    }
    for (const event of state.events) {
      if (event.type === 'effect-successor-authorized') {
        authorizations.push(
          normalizeManagedEffectSuccessorAuthorization(
            event.payload.authorization,
          ),
        );
      }
    }
    for (const authorization of authorizations) {
      const identity = await readSuccessorIdentityRecord(
        state.run.appId,
        authorization.successorId,
      );
      const expectedIdentity = createSuccessorIdentityRecord(
        state.run.appId,
        authorization,
      );
      if (!identity || !hasSameCanonicalJson(identity, expectedIdentity)) {
        throw new ExecutionLedgerProjectionError(
          state.run.runId,
          'successor atomic identity link is unavailable',
        );
      }

      const source =
        state.run.runId === authorization.source.runId
          ? state
          : await readFoldedRun(authorization.source.runId);
      const target =
        state.run.runId === authorization.target.runId
          ? state
          : await readFoldedRun(authorization.target.runId);
      const sourceEvent = source?.events.find(
        (/** @type {Record<string, any>} */ event) =>
          event.type === 'effect-successor-authorized' &&
          hasSameCanonicalJson(event.payload.authorization, authorization),
      );
      const targetEvent = target?.events[0];
      const sourceAdmissionAuthority =
        sourceEvent && source
          ? eventSnapshots(sourceEvent, source.run.runId).coordinatorAuthority
          : undefined;
      const targetAdmissionAuthority =
        targetEvent && target
          ? eventSnapshots(targetEvent, target.run.runId).coordinatorAuthority
          : undefined;
      if (
        !source ||
        !target ||
        source.run.appId !== state.run.appId ||
        target.run.appId !== state.run.appId ||
        target.run.revisionId !== authorization.target.revisionId ||
        !sourceEvent ||
        targetEvent?.type !== 'effect-successor-run-created' ||
        !hasSameCanonicalJson(
          targetEvent.payload.authorization,
          authorization,
        ) ||
        !hasSameCanonicalJson(
          sourceAdmissionAuthority ?? null,
          targetAdmissionAuthority ?? null,
        ) ||
        !hasSameCanonicalJson(target.run.trigger, authorization)
      ) {
        throw new ExecutionLedgerProjectionError(
          state.run.runId,
          'successor atomic source-target link is unavailable',
        );
      }
    }
  }

  /**
   * Prove that every per-run signal decision retains its atomically-created
   * app-scoped public identity. Missing or changed directory authority makes
   * reads and rebuilds fail closed.
   * @param {Record<string, any>} state - Locally folded run state.
   * @returns {Promise<void>}
   */
  async function verifyWorkflowSignalDeliveryLinks(state) {
    for (const delivery of state.signalDeliveries.values()) {
      const event = state.events[delivery.lastSequence - 1];
      if (
        !event ||
        !['workflow-signal-accepted', 'workflow-signal-rejected'].includes(
          event.type,
        ) ||
        event.payload.signalDelivery?.deliveryId !== delivery.deliveryId
      ) {
        throw new ExecutionLedgerProjectionError(
          state.run.runId,
          'signal delivery event link is unavailable',
        );
      }
      const expected = createSignalDeliveryIdentityRecord({
        appId: delivery.appId,
        runId: delivery.runId,
        deliveryId: delivery.deliveryId,
        signalId: delivery.signalId,
        payloadId: delivery.payloadRef.payloadId,
        actor: delivery.actor,
        transitionId: event.transition_id,
        requestDigest: event.request_digest,
      });
      const identity = await readSignalDeliveryIdentityRecord(
        delivery.appId,
        delivery.deliveryId,
      );
      if (!identity || !hasSameCanonicalJson(identity, expected)) {
        throw new ExecutionLedgerProjectionError(
          state.run.runId,
          'signal delivery atomic identity link is unavailable',
        );
      }
    }
  }

  /**
   * @param {string} runId - Run identity.
   * @param {ReturnType<typeof createLedgerPayloadReader>} [payloadReader] - Unused reader the caller keeps for this one fold.
   * @param {number} [maxAttempts] - Limit complete run queries for this fold.
   * @returns {Promise<ReturnType<typeof foldAndVerifyRun>>} - Fully verified run state.
   */
  async function readVerifiedRun(runId, payloadReader, maxAttempts) {
    const state = await readFoldedRun(runId, payloadReader, maxAttempts);
    if (state) {
      await verifyManagedEffectSuccessorLinks(state);
      await verifyWorkflowSignalDeliveryLinks(state);
    }
    return state;
  }

  return {
    readSuccessorIdentityRecord,
    readSignalDeliveryIdentityRecord,
    hasRunProjectionAppScope,
    readVerifiedRun,
  };
};

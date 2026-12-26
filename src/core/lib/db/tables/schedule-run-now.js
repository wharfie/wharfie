import { assertApplicationRevisionId } from '../../../runtime/application-revision.js';
import { cloneBoundedJsonObject } from '../../../runtime/json-value.js';
import { assertLogicalId } from '../../../runtime/logical-id.js';
import {
  RunStatus,
  assertNonnegativeSafeInteger,
  hasSameCanonicalJson,
} from '../../ledger/execution-ledger-contract.js';
import { assertLocalAdmissionRevision } from '../../ledger/local-admission.js';
import { getRunHeadSortKey } from '../../ledger/record-key.js';
import { assertRunNowId, isRunNowId } from '../../ledger/run-now.js';
import {
  assertScheduleDefinitionId,
  assertScheduleOccurrenceId,
  createScheduleDefinitionId,
} from '../../ledger/schedule-occurrence.js';
import { createWorkflowRunId } from '../../ledger/workflow-execution-contract.js';
import { CONDITION_TYPE } from '../base.js';
import {
  assertCoordinatorAuthorityToken,
  createCoordinatorAuthorityFence,
} from './coordinator-authority.js';
import { createCoordinatorQuiescenceBarrier } from './coordinator-quiescence-barrier.js';
import { getLocalApplicationRunCreationFence } from './local-application-activation.js';
import {
  prepareRunNowHold,
  scheduleCursorFence,
  scheduleOccurrenceFence,
  scheduleOwnerFence,
  scheduleRunNowHoldFence,
} from './schedule-control.js';

/**
 * @typedef {Readonly<Record<string, any>>} Snapshot
 * @typedef {'created'|'joined'} RunNowDecision
 * @typedef {Readonly<{requestId: string, appId: string, scheduleId: string, revisionId: string, definitionId: string, workflowId: string, originId: string, runId: string, decision: RunNowDecision, createdAt: number}>} RunNowRecord
 * @typedef {{conditionChecks: import('../base.js').TransactionConditionCheck[], putRequests: import('../base.js').TransactionPutRequest[]}} Changes
 */

const KEY_NAME = 'run_id';
const SORT_KEY_NAME = 'sort_key';
const REQUEST_SORT_KEY = 'schedule-control/v1/run-now-request';
const RECORD_MAX_BYTES = 8 * 1024;

/** Creation actor of a run that a request started outside the calendar. */
export const RUN_NOW_ACTOR_KIND = 'resident-run-now';

/**
 * One immutable decision per request. `originId` is always the request or the
 * schedule occurrence that created the run, never another alias, so following
 * it takes one step however many requests joined.
 * @param {Omit<RunNowRecord, 'runId'>} value - Decision fields.
 * @returns {Record<string, any>} - Durable row.
 */
function requestRow(value) {
  assertRunNowId(value.requestId);
  assertLogicalId(value.appId, 'run-now request.appId');
  assertLogicalId(value.scheduleId, 'run-now request.scheduleId');
  assertLogicalId(value.workflowId, 'run-now request.workflowId');
  assertApplicationRevisionId(value.revisionId, 'run-now request.revisionId');
  assertScheduleDefinitionId(
    value.definitionId,
    'run-now request.definitionId',
  );
  if (isRunNowId(value.originId)) {
    assertRunNowId(value.originId, 'run-now request.originId');
  } else {
    assertScheduleOccurrenceId(value.originId, 'run-now request.originId');
  }
  if (
    (value.decision !== 'created' && value.decision !== 'joined') ||
    (isRunNowId(value.originId) &&
      (value.originId === value.requestId) !== (value.decision === 'created'))
  ) {
    throw new TypeError('run-now request decision does not match its origin.');
  }
  return {
    [KEY_NAME]: value.requestId,
    [SORT_KEY_NAME]: REQUEST_SORT_KEY,
    schema_version: 1,
    record_kind: 'schedule-run-now-request',
    app_id: value.appId,
    schedule_id: value.scheduleId,
    revision_id: value.revisionId,
    definition_id: value.definitionId,
    workflow_id: value.workflowId,
    origin_id: value.originId,
    decision: value.decision,
    created_at: assertNonnegativeSafeInteger(
      value.createdAt,
      'run-now request.createdAt',
    ),
  };
}

/**
 * @param {Omit<RunNowRecord, 'runId'>} value - Decision fields.
 * @returns {import('../base.js').TransactionPutRequest} - First writer wins.
 */
function requestPut(value) {
  return {
    keyName: KEY_NAME,
    sortKeyName: SORT_KEY_NAME,
    record: requestRow(value),
    conditions: [
      {
        conditionType: CONDITION_TYPE.NOT_EXISTS,
        propertyName: SORT_KEY_NAME,
      },
    ],
  };
}

/**
 * @param {{db: import('../base.js').DBClient, tableName: string}} context - Control store.
 * @param {string} appId - Expected application.
 * @param {string} requestId - Request identity.
 * @returns {Promise<RunNowRecord | null>} - Retained decision for any schedule of this application.
 */
export async function readRunNowRequest({ db, tableName }, appId, requestId) {
  assertRunNowId(requestId);
  const stored = await db.get({
    tableName,
    keyName: KEY_NAME,
    keyValue: requestId,
    sortKeyName: SORT_KEY_NAME,
    sortKeyValue: REQUEST_SORT_KEY,
    consistentRead: true,
  });
  if (!stored) return null;
  const row = cloneBoundedJsonObject(
    stored,
    RECORD_MAX_BYTES,
    'run-now request record',
  );
  const value = {
    requestId,
    appId,
    scheduleId: row.schedule_id,
    revisionId: row.revision_id,
    definitionId: row.definition_id,
    workflowId: row.workflow_id,
    originId: row.origin_id,
    decision: row.decision,
    createdAt: row.created_at,
  };
  if (!hasSameCanonicalJson(row, requestRow(value))) {
    throw new Error('Run-now request record is invalid.');
  }
  return Object.freeze({
    ...value,
    runId: createWorkflowRunId({ appId, idempotencyKey: value.originId }),
  });
}

/**
 * Build the schedule rows that the execution ledger appends atomically with a
 * run started by run-now. The ledger itself fences the coordinator, the
 * activation and, for a manual start, the admission generation. A start that
 * consumes a due slot already carries the slot, cursor and owner checks in its
 * schedule admission and only adds the request.
 * @param {Snapshot} request - `{requestId, cursor, owner, definition}`.
 * @param {Snapshot} start - Normalized identity the ledger is about to commit.
 * @returns {Changes} - Atomic additions.
 */
export function prepareRunNowStart(request, start) {
  const { requestId, cursor, owner, definition } = request;
  const { appId, revisionId, workflowId, planId, runId, actor, cause } = start;
  const definitionId = createScheduleDefinitionId({
    appId,
    revisionId,
    scheduleId: cursor.scheduleId,
    planId,
    definition,
  });
  const originId = cause?.occurrenceId ?? requestId;
  if (
    start.coordinatorAuthority?.appId !== appId ||
    cursor.appId !== appId ||
    cursor.revisionId !== revisionId ||
    cursor.definitionId !== definitionId ||
    definition.overlap !== 'coalesce' ||
    definition.workflow !== workflowId ||
    !hasSameCanonicalJson(start.startPayload.input, definition.input) ||
    !hasSameCanonicalJson(start.startPayload.callerMetadata, {}) ||
    runId !== createWorkflowRunId({ appId, idempotencyKey: originId }) ||
    (cause
      ? cause.definitionId !== definitionId ||
        cause.scheduleId !== cursor.scheduleId
      : actor.kind !== RUN_NOW_ACTOR_KIND || actor.id !== definitionId)
  ) {
    throw new TypeError('Run-now start does not match its schedule binding.');
  }
  return {
    conditionChecks: cause ? [] : [scheduleOwnerFence(owner, appId)],
    putRequests: [
      requestPut({
        requestId,
        appId,
        scheduleId: cursor.scheduleId,
        revisionId,
        definitionId,
        workflowId,
        originId,
        decision: 'created',
        createdAt: start.observedAt,
      }),
      ...(cause ? [] : prepareRunNowHold(cursor, requestId)),
    ],
  };
}

/**
 * Compare the exact head of a run verified as joinable. Every transition,
 * including completion, uncertainty and a cancellation request, advances it.
 * @param {Snapshot} run - Verified run projection.
 * @returns {import('../base.js').TransactionConditionCheck} - Same-transaction fence.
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
      {
        conditionType: CONDITION_TYPE.EQUALS,
        propertyName: 'version',
        propertyValue: run.version,
      },
    ],
  };
}

/**
 * Bind one request to work that is already active. Nothing but the request is
 * written: the cursor, its due window and the run stay exactly as they were.
 * @param {{db: import('../base.js').DBClient, tableName: string, coordinatorAuthority: import('./coordinator-authority.js').CoordinatorAuthorityToken}} context - Authority-bound control store.
 * @param {{requestId: string, binding: Snapshot, cursor: Snapshot, owner: Snapshot, run: Snapshot, originId: string, joined?: boolean, observedAt: number}} join - Verified evidence for the active run.
 * @returns {Promise<void>} - Resolves after the decision is durable.
 */
export async function joinRunNowRequest(context, join) {
  const { db, tableName } = context;
  const { requestId, binding, cursor, owner, run, originId } = join;
  const { appId, revisionId, scheduleId, definitionId, workflowId } = binding;
  const authority = assertCoordinatorAuthorityToken(
    context.coordinatorAuthority,
    'run-now join coordinatorAuthority',
  );
  if (
    authority.appId !== appId ||
    cursor.appId !== appId ||
    cursor.scheduleId !== scheduleId ||
    cursor.definitionId !== definitionId ||
    run.appId !== appId ||
    run.revisionId !== revisionId ||
    run.runId !== createWorkflowRunId({ appId, idempotencyKey: originId })
  ) {
    throw new TypeError('Run-now join does not match its schedule binding.');
  }
  const activeFence = isRunNowId(originId)
    ? scheduleRunNowHoldFence(cursor, originId, join.joined === true)
    : scheduleOccurrenceFence(cursor, originId, run.runId);
  const admission = await createCoordinatorQuiescenceBarrier({
    db,
    tableName,
  }).prepareFreshAdmission({ appId });
  assertLocalAdmissionRevision(admission.barrier, revisionId);
  await db.transactionWrite({
    tableName,
    conditionChecks: [
      createCoordinatorAuthorityFence(authority),
      await getLocalApplicationRunCreationFence({
        db,
        tableName,
        appId,
        revisionId,
      }),
      admission.conditionCheck,
      scheduleOwnerFence(owner, appId),
      scheduleCursorFence(cursor),
      activeFence,
      joinableRunFence(run),
    ],
    putRequests: [
      requestPut({
        requestId,
        appId,
        scheduleId,
        revisionId,
        definitionId,
        workflowId,
        originId,
        decision: 'joined',
        createdAt: join.observedAt,
      }),
    ],
  });
}

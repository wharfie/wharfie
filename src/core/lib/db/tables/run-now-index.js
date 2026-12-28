import { createCanonicalJsonSha256Id } from '../../../runtime/content-id.js';
import { hasSameCanonicalJson } from '../../ledger/execution-ledger-contract.js';
import { assertRunNowId, createRunNowRunId } from '../../ledger/run-now.js';
import { getRunHeadSortKey } from '../../ledger/record-key.js';

/** @typedef {{db: import('../base.js').DBClient, tableName: string}} Store */

export const REQUEST_SORT_KEY = 'schedule-control/v1/run-now-request';
const INDEX_SORT_KEY = 'schedule-control/v1/run-now-index';

/**
 * Reserve the key even when it joined another run. The corresponding manual
 * run ID is known before deciding the request, and also lets a checkpoint
 * find a manual run's schedule without changing the ledger event schema.
 * @param {Record<string, any>} row - Exact decision written in this transaction.
 * @returns {Record<string, any>} - Independent immutable decision index.
 */
export function runNowIndex(row) {
  return {
    run_id: createRunNowRunId(row.app_id, row.run_id),
    sort_key: INDEX_SORT_KEY,
    request_id: row.run_id,
    decision_id: createCanonicalJsonSha256Id({
      domain: 'wharfie:run-now-decision:v1',
      prefix: 'wrnd1',
      value: row,
      valuePath: 'run-now decision',
    }),
  };
}

/**
 * @param {Store} context - Ledger table.
 * @param {string} keyValue - Partition.
 * @param {string} sortKeyValue - Exact row.
 * @returns {Promise<Record<string, any> | null>} - Consistent read.
 */
async function read({ db, tableName }, keyValue, sortKeyValue) {
  const row = await db.get({
    tableName,
    keyName: 'run_id',
    keyValue,
    sortKeyName: 'sort_key',
    sortKeyValue,
    consistentRead: true,
  });
  return row || null;
}

/**
 * @param {Store} context - Ledger table.
 * @param {string} appId - Verified run application.
 * @param {string} runId - Manual-origin workflow.
 * @returns {Promise<string>} - Request to verify against its decision.
 */
export async function readManualRequestId(context, appId, runId) {
  const index = await read(context, runId, INDEX_SORT_KEY);
  const requestId = index?.request_id;
  assertRunNowId(requestId);
  if (createRunNowRunId(appId, requestId) !== runId)
    throw new Error('Run-now index does not match its run.');
  return requestId;
}

/**
 * Never treat a partially retained decision as a fresh key, even if the next
 * admission would consume a calendar minute instead of creating a manual run.
 * @param {Store} context - Ledger table.
 * @param {string} appId - Expected application.
 * @param {string} requestId - Opaque request identity.
 * @returns {Promise<Record<string, any> | null>} - Exact row or an unused key.
 */
export async function readIndexedRequest(context, appId, requestId) {
  const runId = createRunNowRunId(appId, requestId);
  let index = await read(context, runId, INDEX_SORT_KEY);
  let row = await read(context, requestId, REQUEST_SORT_KEY);
  if (!index && !row) {
    if (!(await read(context, runId, getRunHeadSortKey()))) return null;
    // A concurrent manual start may have committed after both absent reads.
    row = await read(context, requestId, REQUEST_SORT_KEY);
  }
  if (!row)
    throw new Error('Run-now identity conflict: request record is missing.');
  // The two immutable rows can appear together between our reads.
  index ??= await read(context, runId, INDEX_SORT_KEY);
  if (!index || !hasSameCanonicalJson(index, runNowIndex(row))) {
    throw new Error('Cannot verify run-now request against its index.');
  }
  return row;
}

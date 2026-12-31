/* eslint-disable jsdoc/valid-types, jsdoc/require-returns-description -- TypeScript assertion signatures are not understood by the current JSDoc lint parser. */

import {
  assertDomainSeparatedSha256Id,
  createCanonicalJsonSha256Id,
} from '../../contracts/content-id.js';
import { assertLogicalId } from '../../contracts/logical-id.js';
import { assertLedgerOpaqueId } from './record-key.js';
import { createWorkflowRunId } from './workflow-execution-contract.js';

const RUN_NOW_ID_DOMAIN = 'wharfie:schedule-run-now:v1';
const RUN_NOW_ID_PREFIX = 'wrn1';

/**
 * Derive one request identity from the operator's retry key. The schedule is
 * deliberately not part of it: reusing a key for another schedule or revision
 * must conflict instead of quietly naming different work. The raw key never
 * reaches the worker or the store.
 * @param {string} appId - Application scope.
 * @param {string} key - Operator-chosen retry key.
 * @returns {string} - Stable request identity.
 */
export function createRunNowId(appId, key) {
  assertLogicalId(appId, 'run-now appId');
  return createCanonicalJsonSha256Id({
    domain: RUN_NOW_ID_DOMAIN,
    prefix: RUN_NOW_ID_PREFIX,
    value: { appId, key: assertLedgerOpaqueId(key, 'run-now key') },
    valuePath: 'run-now request identity',
  });
}

/**
 * @param {unknown} value - Candidate request identity.
 * @param {string} [label] - Human-readable boundary label.
 * @returns {asserts value is string}
 */
export function assertRunNowId(value, label = 'run-now requestId') {
  assertDomainSeparatedSha256Id(value, RUN_NOW_ID_PREFIX, label);
}

/**
 * @param {unknown} value - Origin of a run: a request or a schedule occurrence.
 * @returns {boolean} - Whether a run-now request started it.
 */
export function isRunNowId(value) {
  return typeof value === 'string' && value.startsWith(`${RUN_NOW_ID_PREFIX}_`);
}

/**
 * @param {string} appId - Application scope.
 * @param {string} requestId - Request that started the run.
 * @returns {string} - The run that only this request can create.
 */
export function createRunNowRunId(appId, requestId) {
  assertRunNowId(requestId);
  return createWorkflowRunId({ appId, idempotencyKey: requestId });
}

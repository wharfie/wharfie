import {
  assertDomainSeparatedSha256Id,
  createCanonicalJsonSha256Id,
} from '../../contracts/content-id.js';
import { assertLogicalId } from '../../contracts/logical-id.js';

export const LEDGER_SERVICE_ID_SCHEMA_VERSION = 1;
export const LEDGER_SERVICE_ID_DOMAIN = 'wharfie:ledger-service:v1';
export const LEDGER_SERVICE_ID_PREFIX = 'wls';

/* eslint-disable jsdoc/valid-types -- JSDoc's parser does not recognize TypeScript assertion signatures. */
/**
 * @param {unknown} value - Candidate service identity.
 * @param {string} [valuePath] - Human-readable value path.
 * @returns {asserts value is string} - Narrows a verified service ID.
 */
export function assertLedgerServiceId(value, valuePath = 'serviceId') {
  assertDomainSeparatedSha256Id(value, LEDGER_SERVICE_ID_PREFIX, valuePath);
}
/* eslint-enable jsdoc/valid-types */

/**
 * Create the immutable resident ledger-service identity for one application. The
 * identity intentionally excludes its revision: a new revision must contend
 * for the same process/session partition, while each lifecycle record keeps
 * its own immutable revision binding.
 * @param {{appId: string}} input - Stable application binding.
 * @returns {string} - Deterministic typed service identity.
 */
export function createLedgerServiceId({ appId }) {
  assertLogicalId(appId, 'appId');
  return createCanonicalJsonSha256Id({
    domain: LEDGER_SERVICE_ID_DOMAIN,
    prefix: LEDGER_SERVICE_ID_PREFIX,
    value: {
      schemaVersion: LEDGER_SERVICE_ID_SCHEMA_VERSION,
      appId,
    },
    valuePath: 'ledger service identity',
  });
}

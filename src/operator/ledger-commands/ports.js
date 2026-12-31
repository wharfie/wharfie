import { assertApplicationRevisionId } from '../../contracts/application-revision.js';
import { assertLogicalId } from '../../contracts/logical-id.js';

/**
 * @param {unknown} value - Resolver output.
 * @returns {{appId: string, revisionId?: string} | undefined} - Validated immutable packaged identity.
 */
export function normalizeExpectedIdentity(value) {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('Packaged operator identity must be an object.');
  }
  const candidate = /** @type {Record<string, unknown>} */ (value);
  assertLogicalId(candidate.appId, 'packaged operator appId');
  const appId = /** @type {string} */ (candidate.appId);
  if (candidate.revisionId !== undefined) {
    assertApplicationRevisionId(
      candidate.revisionId,
      'packaged operator revisionId',
    );
  }
  const revisionId = /** @type {string | undefined} */ (candidate.revisionId);
  return Object.freeze({
    appId,
    ...(revisionId === undefined ? {} : { revisionId }),
  });
}

/**
 * @typedef ExecutionLedgerOperatorOutput
 * @property {(value: Record<string, any>) => void} json - Write JSON.
 * @property {(rows: Record<string, any>[]) => void} table - Write table rows.
 * @property {(message: string) => void} success - Write success text.
 * @property {(error: unknown) => void} failure - Write failure text.
 */

/**
 * @param {Partial<ExecutionLedgerOperatorOutput> | undefined} provided - Optional output hooks.
 * @returns {ExecutionLedgerOperatorOutput} - Complete output adapter.
 */
export function resolveOutput(provided) {
  return {
    json:
      provided?.json ||
      ((value) => {
        console.log(JSON.stringify(value));
      }),
    table: provided?.table || ((rows) => console.table(rows)),
    success:
      provided?.success ||
      ((message) => {
        console.log('OK', message);
      }),
    failure:
      provided?.failure ||
      ((error) => {
        const message = error instanceof Error ? error.message : String(error);
        console.error(message);
      }),
  };
}

/**
 * @typedef LedgerCommandPorts
 * @property {() => Promise<ReturnType<typeof normalizeExpectedIdentity>>} resolveIdentity - Lazy packaged identity, absent for source.
 * @property {ExecutionLedgerOperatorOutput} output - Host output adapter.
 */

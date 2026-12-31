import { EXECUTION_LEDGER_MAX_REFERENCED_PAYLOAD_BYTES } from '../../ledger/execution-ledger.js';
import {
  MAX_EXECUTION_LEDGER_OPAQUE_ID_BYTES,
  assertLedgerOpaqueId,
} from '../../ledger/records/record-key.js';

/**
 * The evidence is published into the ledger's immutable referenced-payload
 * store, so use that exact ceiling before parsing a host-provided file.
 */
export const EXECUTION_LEDGER_RECONCILIATION_EVIDENCE_FILE_MAX_BYTES =
  EXECUTION_LEDGER_MAX_REFERENCED_PAYLOAD_BYTES;

/** Keep optional operator prose comfortably inside the inline event cap. */
export const EXECUTION_LEDGER_RECONCILIATION_REASON_MAX_BYTES = 4096;

export const RECONCILIATION_TRANSITION_PREFIX = 'reconcile:';
export const EFFECT_RECONCILIATION_TRANSITION_PREFIX = 'reconcile-effect:';

/**
 * @param {unknown} value - Candidate stable operator reconciliation identity.
 * @returns {string} - Validated stable caller identity.
 */
export function resolveReconciliationId(value) {
  if (value === undefined) {
    throw new Error(
      'reconcile requires --reconciliation-id <reconciliationId>; reuse the same value after a lost response.',
    );
  }
  const reconciliationId = assertLedgerOpaqueId(
    value,
    'reconcile reconciliationId',
  );
  if (
    Buffer.byteLength(
      `${RECONCILIATION_TRANSITION_PREFIX}${reconciliationId}`,
      'utf8',
    ) > MAX_EXECUTION_LEDGER_OPAQUE_ID_BYTES
  ) {
    throw new RangeError(
      `reconcile --reconciliation-id must leave room for the ${RECONCILIATION_TRANSITION_PREFIX} transition namespace.`,
    );
  }
  return reconciliationId;
}

/**
 * Validate a stable identity in the distinct managed-effect transition
 * namespace. Keeping the namespace separate prevents a caller from making an
 * attempt transcript reconciliation alias an effect reconciliation receipt.
 * @param {unknown} value - Candidate stable operator reconciliation identity.
 * @returns {string} - Validated stable caller identity.
 */
export function resolveEffectReconciliationId(value) {
  if (value === undefined) {
    throw new Error(
      'reconcile-effect requires --reconciliation-id <reconciliationId>; reuse the same value after a lost response.',
    );
  }
  const reconciliationId = assertLedgerOpaqueId(
    value,
    'reconcile-effect reconciliationId',
  );
  if (
    Buffer.byteLength(
      `${EFFECT_RECONCILIATION_TRANSITION_PREFIX}${reconciliationId}`,
      'utf8',
    ) > MAX_EXECUTION_LEDGER_OPAQUE_ID_BYTES
  ) {
    throw new RangeError(
      `reconcile-effect --reconciliation-id must leave room for the ${EFFECT_RECONCILIATION_TRANSITION_PREFIX} transition namespace.`,
    );
  }
  return reconciliationId;
}

/**
 * @param {unknown} value - Candidate optional operator explanation.
 * @param {'reconcile'|'reconcile-effect'|'retry-effect'} [command] - Operator command label.
 * @returns {string | undefined} - Bounded well-formed explanation.
 */
export function resolveReconciliationReasonText(value, command = 'reconcile') {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`${command} --reason must be a nonempty string.`);
  }
  const isWellFormed = /** @type {any} */ (String.prototype).isWellFormed;
  if (typeof isWellFormed === 'function' && !isWellFormed.call(value)) {
    throw new TypeError(`${command} --reason must be well-formed Unicode.`);
  }
  if (
    Buffer.byteLength(value, 'utf8') >
    EXECUTION_LEDGER_RECONCILIATION_REASON_MAX_BYTES
  ) {
    throw new RangeError(
      `${command} --reason must not exceed ${EXECUTION_LEDGER_RECONCILIATION_REASON_MAX_BYTES} UTF-8 bytes.`,
    );
  }
  return value;
}

/**
 * Create deterministic, structured durable reason metadata without exposing
 * the optional prose in any operator response.
 * @param {string} reconciliationId - Stable caller reconciliation identity.
 * @param {unknown} reasonText - Optional operator explanation.
 * @param {'operator-evidence-reconciliation'|'operator-managed-effect-reconciliation'} [kind] - Durable reason kind.
 * @param {'reconcile'|'reconcile-effect'} [command] - Operator command label.
 * @returns {Record<string, any>} - Bounded durable reason.
 */
export function createReconciliationReason(
  reconciliationId,
  reasonText,
  kind = 'operator-evidence-reconciliation',
  command = 'reconcile',
) {
  const message = resolveReconciliationReasonText(reasonText, command);
  return {
    kind,
    reconciliationId,
    ...(message === undefined ? {} : { message }),
  };
}

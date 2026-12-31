import {
  EXECUTION_LEDGER_MAX_UNRESOLVED_MANAGED_EFFECTS,
  ExecutionLedgerConflictError,
} from '../ledger/records/execution-ledger-contract.js';

// One burst of siblings appends three transitions each, plus cancellation.
const EFFECT_CONFLICT_LIMIT =
  EXECUTION_LEDGER_MAX_UNRESOLVED_MANAGED_EFFECTS * 4;

/**
 * A newer version alone cannot explain a failed fence, phase or admission
 * check. Only rebase a known head race, and only on this same run.
 * @param {unknown} error - Rejected transition.
 * @param {string} runId - Exact run identity.
 * @param {number} conflicts - Conflicts already seen in this phase.
 * @param {number} submittedVersion - Run version the transition expected.
 * @param {number | undefined} currentVersion - Verified current run version.
 * @returns {boolean} - Whether to submit again against the newer version.
 */
export function isRetryableVersionConflict(
  error,
  runId,
  conflicts,
  submittedVersion,
  currentVersion,
) {
  return (
    error instanceof ExecutionLedgerConflictError &&
    error.runId === runId &&
    (error.reason === 'stale run version' ||
      error.reason === 'run changed during read') &&
    conflicts < EFFECT_CONFLICT_LIMIT &&
    typeof currentVersion === 'number' &&
    Number.isSafeInteger(currentVersion) &&
    Number.isSafeInteger(submittedVersion) &&
    currentVersion > submittedVersion
  );
}

/**
 * Repeat a paged read only when the run moved between pages.
 * @template T
 * @param {string} runId - Exact run identity.
 * @param {() => Promise<T>} read - Verified ledger read.
 * @returns {Promise<T>} - One coherent view.
 */
export async function readSettledView(runId, read) {
  for (let conflicts = 1; ; conflicts += 1) {
    try {
      return await read();
    } catch (error) {
      if (
        !(error instanceof ExecutionLedgerConflictError) ||
        error.runId !== runId ||
        error.reason !== 'run changed during read' ||
        conflicts >= EFFECT_CONFLICT_LIMIT
      ) {
        throw error;
      }
    }
  }
}

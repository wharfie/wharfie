import { open } from 'node:fs/promises';
import { TextDecoder } from 'node:util';
import { EXECUTION_LEDGER_RECONCILIATION_EVIDENCE_FILE_MAX_BYTES } from './operations/reconciliation-input.js';

/**
 * @param {unknown} value - Candidate evidence file path.
 * @returns {string} - Nonempty evidence file path.
 */
export function requireEvidenceFile(value) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error('reconcile requires --evidence-file <path>.');
  }
  if (value.includes('\0')) {
    throw new TypeError('reconcile --evidence-file must not contain NUL.');
  }
  return value;
}

/**
 * Read a complete regular evidence file through one file descriptor. The
 * allocation occurs only after a byte-size preflight, and a final byte/read
 * size check rejects a file that grew or changed while it was read. The
 * parsed transcript is intentionally returned only to the durable validator;
 * callers must never echo it in command output.
 * @param {string} evidenceFile - Host path to a JSON transcript.
 * @returns {Promise<Record<string, any>>} - Raw bounded JSON evidence.
 */
export async function readExecutionLedgerReconciliationEvidenceFile(
  evidenceFile,
) {
  const filePath = requireEvidenceFile(evidenceFile);
  const handle = await open(filePath, 'r');
  try {
    const before = await handle.stat();
    if (!before.isFile()) {
      throw new Error('reconcile --evidence-file must name a regular file.');
    }
    if (
      !Number.isSafeInteger(before.size) ||
      before.size < 0 ||
      before.size > EXECUTION_LEDGER_RECONCILIATION_EVIDENCE_FILE_MAX_BYTES
    ) {
      throw new RangeError(
        `reconcile evidence file must not exceed ${EXECUTION_LEDGER_RECONCILIATION_EVIDENCE_FILE_MAX_BYTES} bytes.`,
      );
    }
    const bytes = Buffer.alloc(before.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(
        bytes,
        offset,
        bytes.length - offset,
        offset,
      );
      if (bytesRead === 0) {
        throw new Error('reconcile evidence file changed while it was read.');
      }
      offset += bytesRead;
    }
    const extra = Buffer.alloc(1);
    const { bytesRead: extraBytes } = await handle.read(
      extra,
      0,
      extra.length,
      bytes.length,
    );
    const after = await handle.stat();
    if (extraBytes !== 0 || after.size !== before.size) {
      throw new Error('reconcile evidence file changed while it was read.');
    }
    let parsed;
    try {
      parsed = JSON.parse(
        new TextDecoder('utf-8', { fatal: true }).decode(bytes),
      );
    } catch {
      throw new Error(
        'reconcile --evidence-file must contain valid UTF-8 JSON evidence.',
      );
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new TypeError(
        'reconcile --evidence-file must contain a JSON object evidence record.',
      );
    }
    return /** @type {Record<string, any>} */ (parsed);
  } finally {
    await handle.close();
  }
}

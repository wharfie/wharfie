/** @typedef {import('./types.js').BatchError['code']} BatchErrorCode */

/** @type {Readonly<Record<BatchErrorCode, string>>} */
const MESSAGES = Object.freeze({
  'batch-selection-failed': 'The batch could not select its next item.',
  'batch-selection-invalid':
    'The batch selected an invalid item or a key out of order.',
  'batch-store-failed': 'The batch checkpoint store failed.',
  'batch-store-unsafe':
    'The batch checkpoint directory must already exist. It and its files must not be links, and only this user may own or access them.',
  'batch-store-corrupt':
    'The batch checkpoint store is damaged. The pass stopped without replacing it.',
});

/**
 * A failure whose message, code and details are safe to persist. An activity
 * records exactly those three fields; the cause stays in this process.
 */
export class BatchError extends Error {
  /**
   * @param {BatchErrorCode} code - Stable failure category.
   * @param {unknown} [cause] - Original error, which may hold private data.
   */
  constructor(code, cause) {
    super(MESSAGES[code], cause === undefined ? {} : { cause });
    this.name = 'BatchError';
    this.code = code;
    /** @type {Record<string, number>} */
    this.details = {};
  }
}

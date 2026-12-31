/** @typedef {import('./types.js').ResumableBatchOptions} Options */

const MAX_IDENTITY_BYTES = 512;
const MAX_TIMER_DELAY_MS = 2_147_483_647;
const DEFAULT_SETTLE_GRACE_MS = 100;

/**
 * Reject identities that UTF-8 storage would truncate or alias.
 * @param {unknown} value - Candidate queue, key or work identity.
 * @returns {value is string} - Whether the identity can round-trip.
 */
export function isIdentity(value) {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    !value.includes('\0') &&
    Buffer.byteLength(value) <= MAX_IDENTITY_BYTES &&
    Buffer.from(value).toString() === value
  );
}

/**
 * @param {unknown} value - Candidate limit.
 * @param {string} name - Option name.
 * @param {number} minimum - Smallest allowed value.
 * @returns {void}
 */
function assertInteger(value, name, minimum) {
  if (
    !Number.isInteger(value) ||
    Number(value) < minimum ||
    Number(value) > MAX_TIMER_DELAY_MS
  ) {
    throw new TypeError(
      `runResumableBatch.${name} must be an integer from ${minimum} to ${MAX_TIMER_DELAY_MS}.`,
    );
  }
}

/**
 * Take one snapshot of a pass's policy. Unknown names are refused because a
 * misspelled `verify` would silently remove the destination check.
 * @param {Options} input - Caller options.
 * @returns {Readonly<Options & {settleGraceMs: number}>} - Validated options.
 */
export function readOptions(input) {
  if (!input || typeof input !== 'object') {
    throw new TypeError('runResumableBatch requires options.');
  }
  // A spread would silently drop a prototype method or non-enumerable verify.
  const hasVerify = 'verify' in input;
  const { settleGraceMs = DEFAULT_SETTLE_GRACE_MS } = input;
  const options = {
    store: input.store,
    queue: input.queue,
    maxItems: input.maxItems,
    totalBudgetMs: input.totalBudgetMs,
    itemBudgetMs: input.itemBudgetMs,
    settleGraceMs,
    signal: input.signal,
    next: input.next,
    perform: input.perform,
    verify: input.verify,
  };
  for (const key of Object.keys(input)) {
    if (!Object.hasOwn(options, key)) {
      throw new TypeError(`runResumableBatch.${key} is not supported.`);
    }
  }
  if (!isIdentity(options.queue)) {
    throw new TypeError(
      `runResumableBatch.queue must be 1 to ${MAX_IDENTITY_BYTES} UTF-8 bytes without NUL.`,
    );
  }
  if (typeof options.store?.acquire !== 'function') {
    throw new TypeError('runResumableBatch.store must be a batch store.');
  }
  for (const name of /** @type {const} */ (['next', 'perform', 'verify'])) {
    if (name === 'verify' && !hasVerify) continue;
    if (typeof options[name] !== 'function') {
      throw new TypeError(`runResumableBatch.${name} must be a function.`);
    }
  }
  if (
    options.signal !== undefined &&
    (typeof options.signal?.aborted !== 'boolean' ||
      typeof options.signal.addEventListener !== 'function')
  ) {
    throw new TypeError('runResumableBatch.signal must be an AbortSignal.');
  }
  assertInteger(options.maxItems, 'maxItems', 1);
  assertInteger(options.totalBudgetMs, 'totalBudgetMs', 1);
  assertInteger(options.itemBudgetMs, 'itemBudgetMs', 1);
  assertInteger(options.settleGraceMs, 'settleGraceMs', 0);
  return Object.freeze(options);
}

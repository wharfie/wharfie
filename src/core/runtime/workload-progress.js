import { cloneBoundedJsonObject } from './json-value.js';

/** Result member that carries a report. Everything beside it stays private. */
export const WORKLOAD_PROGRESS_MEMBER = 'wharfieWorkloadProgress';
export const WORKLOAD_PROGRESS_SCHEMA_VERSION = 1;
const WORKLOAD_PROGRESS_MAX_BYTES = 512;
const MAX_REASON_CODES = 4;
const COUNT_NAMES = Object.freeze([
  'completed',
  'failed',
  'deferred',
  'remaining',
]);

// Status prints these words. An application picks from this list and can't add
// to it, so a message, path, URL or record ID has nowhere to go.
const REASON_CODES = new Set([
  'access-denied',
  'batch-limit',
  'incomplete',
  'invalid-data',
  'rate-limited',
  'retry-pending',
  'time-budget',
  'unavailable',
]);

/**
 * @typedef {{completed: number, failed: number, deferred: number, remaining: number}} WorkloadCounts
 * @typedef {{checkedThrough: number | null, counts: WorkloadCounts, reasonCodes: string[]}} WorkloadProgress
 */

/**
 * @param {Record<string, any>} value - Cloned JSON object.
 * @param {Readonly<string[]>} names - Every supported field.
 * @returns {void}
 */
function assertOnlyKeys(value, names) {
  // Never repeat an unexpected field name: it is application data.
  if (Object.keys(value).some((key) => !names.includes(key)))
    throw new TypeError(
      `Workload progress supports only ${names.join(', ')} here.`,
    );
}

/**
 * @param {unknown} value - Nonnegative integer candidate.
 * @returns {value is number} - Whether the value is a safe count or time.
 */
function isNatural(value) {
  return Number.isSafeInteger(value) && Number(value) >= 0;
}

/**
 * @param {Record<string, any>} report - Cloned fields without the version.
 * @returns {WorkloadProgress} - Closed public projection.
 */
function normalizeProgress(report) {
  assertOnlyKeys(report, ['checkedThrough', 'counts', 'reasonCodes']);
  const { checkedThrough, counts, reasonCodes } = report;
  if (!counts || typeof counts !== 'object' || Array.isArray(counts))
    throw new TypeError('Workload progress counts must be an object.');
  assertOnlyKeys(counts, COUNT_NAMES);
  if (!COUNT_NAMES.every((name) => isNatural(counts[name])))
    throw new TypeError(
      `Workload progress counts must be nonnegative safe integers: ${COUNT_NAMES.join(', ')}.`,
    );
  if (
    !Array.isArray(reasonCodes) ||
    reasonCodes.length > MAX_REASON_CODES ||
    new Set(reasonCodes).size !== reasonCodes.length ||
    !reasonCodes.every((code) => REASON_CODES.has(code))
  )
    throw new TypeError(
      `Workload progress accepts up to ${MAX_REASON_CODES} distinct reason codes: ${[...REASON_CODES].join(', ')}.`,
    );
  const progress = {
    checkedThrough,
    counts: {
      completed: counts.completed,
      failed: counts.failed,
      deferred: counts.deferred,
      remaining: counts.remaining,
    },
    reasonCodes,
  };
  if (checkedThrough === null ? isFull(progress) : !isNatural(checkedThrough))
    throw new TypeError(
      'Workload progress checkedThrough must be Unix milliseconds. Use null only for incomplete work that verified nothing.',
    );
  return progress;
}

/**
 * @param {WorkloadProgress} progress - Valid report.
 * @returns {boolean} - Whether nothing was left undone.
 */
export function isFull({ counts, reasonCodes }) {
  return (
    counts.failed + counts.deferred + counts.remaining === 0 &&
    reasonCodes.length === 0
  );
}

/**
 * Decode one committed report. It may come from another language or an older
 * build, so nothing the author helper checked is assumed here.
 * @param {unknown} candidate - Value of the report member only.
 * @returns {WorkloadProgress | null} - Public projection, or null if malformed.
 */
export function readWorkloadProgress(candidate) {
  try {
    const { schemaVersion, ...report } = cloneBoundedJsonObject(
      candidate,
      WORKLOAD_PROGRESS_MAX_BYTES,
      'workload progress',
    );
    return schemaVersion === WORKLOAD_PROGRESS_SCHEMA_VERSION
      ? normalizeProgress(report)
      : null;
  } catch {
    return null;
  }
}

/**
 * Build the member a reporting activity returns or spreads into its result.
 * This only creates data: nothing is published until the run commits. It never
 * compares checkedThrough with a clock, so skew can't fail finished work.
 * @param {{checkedThrough: number | null, counts: {completed: number, failed?: number, deferred?: number, remaining?: number}, reasonCodes?: Readonly<string[]>}} value - Public progress.
 * @returns {{wharfieWorkloadProgress: {schemaVersion: 1} & WorkloadProgress}} - Versioned result member.
 */
export function workloadProgress(value) {
  let input;
  try {
    input = cloneBoundedJsonObject(
      value,
      WORKLOAD_PROGRESS_MAX_BYTES,
      'workloadProgress',
    );
  } catch {
    // The cloning error names the exact field, which can be application data.
    throw new TypeError(
      `Workload progress must be plain JSON of at most ${WORKLOAD_PROGRESS_MAX_BYTES} bytes. Omit a field instead of passing undefined.`,
    );
  }
  const { counts } = input;
  const progress = normalizeProgress({
    reasonCodes: [],
    ...input,
    counts:
      counts && typeof counts === 'object' && !Array.isArray(counts)
        ? { failed: 0, deferred: 0, remaining: 0, ...counts }
        : counts,
  });
  return {
    [WORKLOAD_PROGRESS_MEMBER]: {
      schemaVersion: WORKLOAD_PROGRESS_SCHEMA_VERSION,
      ...progress,
    },
  };
}

import { channel } from 'node:diagnostics_channel';
import { debuglog } from 'node:util';
import {
  AWS_IAM_EVIDENCE_DEFAULT_MAX_ATTEMPTS,
  AWS_IAM_EVIDENCE_MAX_ATTEMPTS,
  AwsIamEvidenceTransientError,
  AwsIamEvidenceUnknownError,
} from './deployment-aws-iam-evidence.js';

const diagnostics = channel('wharfie.deployment.aws.iam.retry');
const debug = debuglog('wharfie-iam');

/* eslint-disable jsdoc/no-undefined-types -- TypeScript resolves the generic reader in the factory's scope; the JSDoc linter only sees module scope. */
/**
 * Bind one read-only retry window to a fixed graph resource. Neither the
 * mutation nor its authorization check belongs inside a retry callback.
 * @param {Record<string, any>} options - Validated factory option surface.
 * @param {'runtime-role'|'runtime-role-policy'|'runtime-identity'|'runtime-identity-role-association'} resourceKey - Static graph key.
 * @param {string} path - Factory name for validation errors.
 * @returns {typeof readWithRetry} Bounded evidence reader.
 */
export function createAwsIamReadPolicy(options, resourceKey, path) {
  /* eslint-enable jsdoc/no-undefined-types */
  const maxAttempts = Object.hasOwn(options, 'maxAttempts')
    ? options.maxAttempts
    : AWS_IAM_EVIDENCE_DEFAULT_MAX_ATTEMPTS;
  if (
    !Number.isSafeInteger(maxAttempts) ||
    maxAttempts < 1 ||
    maxAttempts > AWS_IAM_EVIDENCE_MAX_ATTEMPTS
  ) {
    throw new TypeError(
      `${path} maxAttempts must be an integer from 1 through ${AWS_IAM_EVIDENCE_MAX_ATTEMPTS}.`,
    );
  }
  const waitForRetry = Object.hasOwn(options, 'waitForRetry')
    ? options.waitForRetry
    : null;
  if (
    Object.hasOwn(options, 'waitForRetry') &&
    typeof waitForRetry !== 'function'
  ) {
    throw new TypeError(`${path} waitForRetry must be a function.`);
  }

  /**
   * @template T
   * @param {'observe'|'settle'|'recover'} phase - Read purpose.
   * @param {() => Promise<T>} read - One complete evidence sample.
   * @param {(value: T) => boolean} pending - Whether the sample needs another read.
   * @returns {Promise<{value: T, clean: boolean}>} Last sample and whether the
   * entire window was readable. A dirty negative history cannot prove absence.
   */
  async function readWithRetry(phase, read, pending) {
    let clean = true;
    for (let attempt = 1; ; attempt += 1) {
      const last = attempt === maxAttempts;
      const delayMs = last ? 0 : Math.min(2_000 * 2 ** (attempt - 1), 30_000);
      const window = { resourceKey, phase, attempt, maxAttempts, delayMs };
      /**
       * Never project provider input, errors, IDs or credentials into diagnostics.
       * @param {string} reason - Evidence class.
       * @param {string} outcome - Retry decision.
       */
      function report(reason, outcome) {
        const event = Object.freeze({ ...window, reason, outcome });
        diagnostics.publish(event);
        debug('%j', event);
      }

      let reason = 'pending';
      try {
        const value = await read();
        if (!pending(value)) return { value, clean };
        if (last) {
          report(reason, 'limit');
          return { value, clean };
        }
      } catch (error) {
        if (error instanceof AwsIamEvidenceTransientError) reason = 'transient';
        else if (error instanceof AwsIamEvidenceUnknownError)
          reason = 'unknown';
        else throw error;
        clean = false;
        if (last) {
          report(reason, 'limit');
          throw error;
        }
      }
      report(reason, 'retry');
      try {
        if (waitForRetry) await waitForRetry(attempt);
        else await new Promise((resolve) => setTimeout(resolve, delayMs));
      } catch {
        report(reason, 'wait-failed');
        throw new AwsIamEvidenceUnknownError();
      }
    }
  }

  return readWithRetry;
}

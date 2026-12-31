// Only explicit, single-request EC2 refusals are proof of non-commit.
// In particular neither a generic 4xx nor IdempotentParameterMismatch is.
const REFUSALS = new Map([
  ['VcpuLimitExceeded', 400],
  ['InstanceLimitExceeded', 400],
  ['VolumeLimitExceeded', 400],
  ['UnauthorizedOperation', 403],
]);

/** A fixed, secret-free result of a refused RunInstances request. */
export class AwsSingleNodeLaunchRejectedError extends Error {
  /** @param {string} reason - Allowlisted EC2 classification. */
  constructor(reason) {
    if (!REFUSALS.has(reason)) throw new TypeError('Unknown EC2 refusal.');
    super(`AWS refused the EC2 launch (${reason}).`);
    this.name = 'AwsSingleNodeLaunchRejectedError';
    this.code = 'AWS_SINGLE_NODE_LAUNCH_REJECTED';
    this.stage = 'instance';
    this.reason = reason;
  }
}

/**
 * Do not invoke accessors or carry raw SDK messages, causes or metadata past
 * the operation boundary. Even a final refusal after a transport retry is
 * ambiguous. The production EC2 client is limited to one attempt.
 * @param {unknown} error - Thrown SDK or operation error.
 * @returns {AwsSingleNodeLaunchRejectedError|null} - Narrow refusal or unknown.
 */
export function classifyAwsLaunchRejection(error) {
  if (error === null || typeof error !== 'object') return null;
  try {
    if (error instanceof AwsSingleNodeLaunchRejectedError) {
      return new AwsSingleNodeLaunchRejectedError(
        Object.getOwnPropertyDescriptor(error, 'reason')?.value,
      );
    }
    const name = Object.getOwnPropertyDescriptor(error, 'name')?.value;
    const metadata = Object.getOwnPropertyDescriptor(error, '$metadata')?.value;
    if (!REFUSALS.has(name) || !metadata || typeof metadata !== 'object') {
      return null;
    }
    const status = Object.getOwnPropertyDescriptor(metadata, 'httpStatusCode');
    const attempts = Object.getOwnPropertyDescriptor(metadata, 'attempts');
    const fault = Object.getOwnPropertyDescriptor(error, '$fault');
    if (
      status?.value !== REFUSALS.get(name) ||
      ('attempts' in metadata && attempts?.value !== 1) ||
      ('$fault' in error && fault?.value !== 'client')
    ) {
      return null;
    }
    return new AwsSingleNodeLaunchRejectedError(name);
  } catch {
    return null;
  }
}

/** Only an explicit EC2 response to a single-ID lookup can supply this hint. */
export class AwsInstanceNotFoundError extends Error {
  constructor() {
    super('EC2 did not find the requested instance.');
    this.name = 'AwsInstanceNotFoundError';
  }
}

/**
 * Distinguish exact not-found from empty lists, permissions, transport
 * failures and malformed SDK errors. Never forward provider error text.
 * @param {unknown} error - SDK failure or sanitized operation result.
 * @returns {boolean} - Whether EC2 explicitly reported a missing ID.
 */
export function isAwsInstanceNotFound(error) {
  if (!error || typeof error !== 'object') return false;
  try {
    if (error instanceof AwsInstanceNotFoundError) return true;
    const metadata = Object.getOwnPropertyDescriptor(error, '$metadata')?.value;
    return (
      Object.getOwnPropertyDescriptor(error, 'name')?.value ===
        'InvalidInstanceID.NotFound' &&
      metadata !== null &&
      typeof metadata === 'object' &&
      Object.getOwnPropertyDescriptor(metadata, 'httpStatusCode')?.value ===
        400 &&
      (!('attempts' in metadata) ||
        Object.getOwnPropertyDescriptor(metadata, 'attempts')?.value === 1) &&
      (!('$fault' in error) ||
        Object.getOwnPropertyDescriptor(error, '$fault')?.value === 'client')
    );
  } catch {
    return false;
  }
}

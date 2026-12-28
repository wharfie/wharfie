import { channel } from 'node:diagnostics_channel';

/** @param {() => Promise<unknown>} operation */
export async function captureIamRetries(operation) {
  const diagnostics = channel('wharfie.deployment.aws.iam.retry');
  /** @type {unknown[]} */
  const events = [];
  const capture = (/** @type {unknown} */ event) => events.push(event);
  diagnostics.subscribe(capture);
  try {
    await operation();
    return events;
  } finally {
    diagnostics.unsubscribe(capture);
  }
}

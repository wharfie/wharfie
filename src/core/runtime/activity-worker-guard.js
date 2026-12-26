import { AsyncLocalStorage } from 'node:async_hooks';

// One local coordinator session can host many serial physical attempts. Losing
// confirmation of worker exit must close that session even if its ledger runner
// successfully converted the transport error into a BLOCKED outcome. Keep this
// separate from caller cancellation, and from other apps in the same process.
/** @typedef {AbortController & {beforeHelperStart?: (group: number) => Promise<void>, supervisedReleaseId?: string, supervisorAttached?: () => boolean}} LocalActivityWorkerGuard */
/** @type {AsyncLocalStorage<LocalActivityWorkerGuard>} */
export const localActivityWorkerGuard = new AsyncLocalStorage();

/**
 * A worker could not be started before its attempt was recorded. It never
 * received the application bundle, so trying again repeats no authored code.
 */
export class ActivityWorkerStartError extends Error {
  /** @param {unknown} cause - Local startup failure. */
  constructor(cause) {
    super('The activity worker did not start.', { cause });
    this.name = 'ActivityWorkerStartError';
    this.code = 'activity-worker-start-failed';
  }
}

export class WorkerTerminationUnconfirmed extends Error {
  /** A safe supervisor-facing failure, not a cancellation reason. */
  constructor() {
    super(
      'Activity worker exit unconfirmed. Stop the prior runner and its helpers before inspected coordinator takeover.',
    );
    this.name = 'WorkerTerminationUnconfirmed';
    this.code = 'worker-termination-unconfirmed';
  }
}

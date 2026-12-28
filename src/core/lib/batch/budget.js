import { addAbortListener } from 'node:events';

/**
 * @typedef Budget
 * @property {AbortSignal} signal - Cooperative cancellation signal.
 * @property {() => boolean} stopped - Checks parent, monotonic time and abort state.
 * @property {() => void} close - Clears the owned timer and parent listener.
 */

/**
 * Abort cooperatively on a timer, but also check monotonic time between
 * operations: a synchronous callback can run straight through a timer.
 * @param {number} milliseconds - Positive, timer-safe budget.
 * @param {AbortSignal | Budget} [parent] - Caller or outer pass cancellation.
 * @returns {Budget} - Owned timer and cancellation boundary.
 */
export function startBudget(milliseconds, parent) {
  const end = performance.now() + milliseconds;
  const parentSignal = parent && 'signal' in parent ? parent.signal : parent;
  const parentStopped = () =>
    parent && 'stopped' in parent ? parent.stopped() : Boolean(parent?.aborted);
  const controller = new AbortController();
  const stop = () => controller.abort();
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  /** @type {ReturnType<typeof addAbortListener> | undefined} */
  let listener;
  if (parentStopped()) {
    stop();
  } else {
    // Application listeners can stop propagation on any of these signals.
    if (parentSignal) listener = addAbortListener(parentSignal, stop);
    timer = setTimeout(stop, milliseconds);
  }
  return {
    signal: controller.signal,
    stopped() {
      if (parentStopped() || performance.now() >= end) stop();
      return controller.signal.aborted;
    },
    close() {
      clearTimeout(timer);
      listener?.[Symbol.dispose]();
    },
  };
}

/**
 * Wait for application code, but not forever once it has been told to stop.
 * Aborting proves nothing about the callback, so one that outlives its grace is
 * returned as still running instead of being treated as finished.
 * @template T
 * @param {() => T | Promise<T>} callback - Application callback.
 * @param {AbortSignal} signal - Signal the callback was given.
 * @param {number} graceMs - Wait after the signal aborts.
 * @returns {Promise<{status: 'returned', value: T} | {status: 'failed', error: unknown} | {status: 'running', settled: Promise<unknown>}>} - Outcome; `settled` never rejects.
 */
export function settleWithin(callback, signal, graceMs) {
  const settled = (async () => callback())().then(
    (value) => ({ status: /** @type {const} */ ('returned'), value }),
    (error) => ({ status: /** @type {const} */ ('failed'), error }),
  );
  return new Promise((resolve) => {
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer;
    const startGrace = () => {
      timer = setTimeout(
        () => resolve({ status: 'running', settled }),
        graceMs,
      );
    };
    const listener = addAbortListener(signal, startGrace);
    settled.then((outcome) => {
      clearTimeout(timer);
      listener[Symbol.dispose]();
      resolve(outcome);
    });
  });
}

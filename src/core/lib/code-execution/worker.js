import { join } from 'node:path';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { MessageChannel, Worker } from 'node:worker_threads';
import { x } from 'tar';
import { Readable } from 'node:stream';
import { buffer as streamToBuffer } from 'node:stream/consumers';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import {
  ActivityEffectCancelledBeforeStartError,
  DEFAULT_ACTIVITY_CANCELLATION_GRACE_MS,
  DEFAULT_ACTIVITY_HOST_OPERATION_TIMEOUT_MS,
  RETAINS_CANCELLED_EFFECT_REQUESTS,
  serializeActivityAttemptError,
} from '../../runtime/activity-attempt.js';
import {
  recordTransportFailure,
  recordUnconfirmedTermination,
} from '../../runtime/activity-transport-diagnostic.js';
import {
  ActivityWorkerStartError,
  localActivityWorkerGuard,
  WorkerTerminationUnconfirmed,
} from '../../runtime/activity-worker-guard.js';
import {
  ACTIVITY_PROTOCOL_NAME,
  ACTIVITY_PROTOCOL_VERSION,
  ActivityProtocolTranscriptValidator,
  validateActivityProtocolComponentFrame,
} from '../../runtime/activity-protocol.js';

// esbuild inlines this file as text (configure: loader { '.worker.js': 'text' })
// In normal Node/Jest execution, this import resolves to the module default export (a function),
// NOT the source text. We fall back to reading the file from disk when needed.
// @ts-ignore
// eslint-disable-next-line import/default
import workerSource from './runner.worker.js';
import { startActivityHelper } from './activity-helper.js';
import { NativeActivityWire } from './native-activity-wire.js';

import paths from '../paths.js';
const VM_PATH = join(paths.temp, 'vms');
const require = createRequire(import.meta.url);

// --- bundle-isolated workers + response routing ---
let nextId = 1;
const MAX_TIMER_DELAY_MS = 2_147_483_647;
// Packaged workflows allow this much time separately for thread startup
// and bundle loading. Other attempts keep their combined ready limit.
const WORKFLOW_WORKER_STARTUP_TIMEOUT_MS = 60_000;
const DEFAULT_ACTIVITY_WORKER_READY_TIMEOUT_MS = 5_000;
// After an uninterrupted close only the thread has to exit. A slow host must
// not turn that result into an uncertain attempt.
const ACTIVITY_WORKER_CLOSE_TIMEOUT_MS = 60_000;
// Any other stop must fit, with the resident's drain, inside the service
// manager's stop limit.
const ACTIVITY_WORKER_TERMINATION_TIMEOUT_MS = 5_000;
const ACTIVITY_SCRATCH_REMOVAL_TIMEOUT_MS = 5_000;

/**
 * @typedef WorkerState
 * @property {string} key - Stable bundle key.
 * @property {string} activityKey - Stable activity name/source key.
 * @property {string} name - Activity name.
 * @property {Sandbox} sandbox - Private filesystem root owned by this worker.
 * @property {Worker} worker - Worker instance.
 * @property {import('../../runtime/activity-worker-guard.js').LocalActivityWorkerGuard | undefined} guard - Exact local coordinator session that started this worker.
 * @property {import('./activity-helper.js').ActivityHelper | null} helper - One private process group, held until confirmed gone.
 * @property {Map<number, PendingActivityAttempt>} activityAttempts - Framed Activity Protocol attempts awaiting completion.
 * @property {Map<number, PendingActivityAttempt>} closingActivityAttempts - Terminal attempts kept until their dedicated worker exits.
 * @property {Promise<void>} online - Settles once the trusted runner answers, or fails, before any bundle is sent.
 * @property {boolean} bundleSent - Whether application code may have reached this worker.
 * @property {number} activeExecutions - Number of active framed attempt calls.
 * @property {boolean} destroyRequested - Whether to terminate once idle.
 * @property {boolean} terminating - Whether termination has started.
 * @property {boolean} exited - Whether the worker has exited.
 * @property {Promise<void> | null} terminationPromise - Active termination.
 * @property {Promise<void> | null} disposalPromise - Best-effort scratch removal started by the exit event.
 */

/**
 * @typedef {import('../../runtime/activity-transport-diagnostic.js').TransportFailureCategory} TransportFailureCategory
 * @typedef PendingActivityAttempt
 * @property {number} openedAt - Monotonic host time before sandbox setup.
 * @property {(value: any) => void} resolve - Resolve verified host-collected evidence.
 * @property {(error: any) => void} reject - Reject transport/evidence failure.
 * @property {Readonly<Record<string, any>>} start - Host-accepted start frame.
 * @property {ActivityProtocolTranscriptValidator} transcript - Host-owned transcript validator.
 * @property {Readonly<Record<string, any>>[]} frames - Host-accepted ordered frames.
 * @property {Readonly<Record<string, any>> | null} terminal - Host-accepted terminal.
 * @property {boolean} ready - Whether the runner loaded the private wrapper.
 * @property {boolean} startSent - Whether the host start frame was sent.
 * @property {boolean} finished - Whether the runner reported normal wrapper completion.
 * @property {boolean} cancelRequested - Whether the host has accepted a cancellation request.
 * @property {Readonly<Record<string, any>> | null} pendingCancel - Host-accepted cancellation held until the start frame is physically sent.
 * @property {import('node:worker_threads').MessagePort} port - Private host/runner Activity Protocol port, never exposed to bundle code.
 * @property {string} transportAuth - Opaque per-attempt authenticator required on runner lifecycle messages.
 * @property {number} nextHostControlSequence - Next authenticated host-to-runner control sequence.
 * @property {{sequence: number, timer: ReturnType<typeof setTimeout>} | null} helperDelivery - Private result awaiting the matching runner acknowledgement.
 * @property {NativeActivityWire | null} native - Host transcript of the one native program that is this activity.
 * @property {((frame: Readonly<Record<string, any>>) => unknown | Promise<unknown>) | null} onComponentFrame - Ordered host-owned component-frame sink.
 * @property {{frame: Readonly<Record<string, any>>, sequence: number} | null} pendingComponentDelivery - The one accepted frame awaiting sink settlement and acknowledgement.
 * @property {((request: Readonly<Record<string, any>>, options: {signal: AbortSignal}) => unknown | Promise<unknown>) | null} handleEffect - Host-owned managed-effect handler.
 * @property {AbortController} effectController - Host-owned effect interruption boundary.
 * @property {Map<string, Readonly<Record<string, any>>>} effectRequests - Exact host-accepted effect requests awaiting results.
 * @property {Map<string, Promise<void>>} effectOperations - In-flight host handler operations retained through attempt close.
 * @property {Readonly<Record<string, any>> | null} pendingTerminal - Statelessly validated terminal withheld until effect handlers settle.
 * @property {boolean} effectHandlerFailed - Whether an adapter failure closed admission for new host effects.
 * @property {boolean} closeRequested - Whether the runner finished while host effect operations were settling.
 * @property {{error: Error, forceTerminate: boolean} | null} deferredFailure - Failure retained until host effect operations settle.
 * @property {number} readyTimeoutMs - Maximum time to load the private wrapper and report readiness.
 * @property {ReturnType<typeof setTimeout> | null} readyTimer - Runner readiness watchdog.
 * @property {number} cancellationGraceMs - Bounded cooperative-cancellation grace.
 * @property {ReturnType<typeof setTimeout> | null} cancellationTimer - Cooperative-cancellation watchdog.
 * @property {ReturnType<typeof setTimeout> | null} deadlineTimer - Host deadline watchdog.
 * @property {ReturnType<typeof setTimeout> | null} terminalTimer - Post-terminal close watchdog.
 * @property {(() => void) | null} removeAbortListener - External abort cleanup.
 */

/** @type {Map<string, WorkerState>} */
const workers = new Map();

/**
 * Write the exact text runner.worker.js authenticates. Sorted text cannot go
 * through a rebuilt object: JavaScript always enumerates integer-like keys
 * first and in numeric order, whatever order they were inserted in.
 * @param {any} value - JSON control value.
 * @returns {string} - Canonical JSON text.
 */
function stringifyCanonicalHostControl(value) {
  if (Array.isArray(value)) {
    let output = '[';
    for (let index = 0; index < value.length; index += 1) {
      if (index > 0) output += ',';
      output += stringifyCanonicalHostControl(value[index]);
    }
    return `${output}]`;
  }
  if (value !== null && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    let output = '{';
    for (let index = 0; index < keys.length; index += 1) {
      const key = keys[index];
      if (index > 0) output += ',';
      output += `${JSON.stringify(key)}:${stringifyCanonicalHostControl(value[key])}`;
    }
    return `${output}}`;
  }
  return JSON.stringify(value);
}

/**
 * Send one host control message with a per-attempt monotonic sequence and an
 * HMAC. Bundle code may discover the MessagePort and observe signed controls,
 * but cannot forge a new payload or replay an already consumed sequence.
 * @param {PendingActivityAttempt} attempt - Exact attempt transport.
 * @param {Record<string, any>} message - Unsigned host control fields.
 * @returns {void}
 */
function sendAuthenticatedActivityAttemptControl(attempt, message) {
  const unsigned = {
    ...message,
    id: message.id,
    controlSequence: attempt.nextHostControlSequence,
  };
  const transportAuth = createHmac('sha256', attempt.transportAuth)
    .update('wharfie-activity-host-control-v1\0')
    .update(stringifyCanonicalHostControl(unsigned))
    .digest('base64url');
  attempt.port.postMessage({ ...unsigned, transportAuth });
  attempt.nextHostControlSequence += 1;
}

/**
 * @param {string} name - Activity name.
 * @param {string} codeString - Bundled activity source.
 * @returns {string} - Stable activity name/source key.
 */
function getActivityKey(name, codeString) {
  return createHash('sha256')
    .update('wharfie-activity-v1\0')
    .update(String(name))
    .update('\0')
    .update(String(codeString))
    .digest('hex');
}

/**
 * @param {Buffer | Uint8Array | null | undefined} externalsTar - External bundle bytes.
 * @returns {string} - Stable external bundle content digest.
 */
function getExternalBundleDigest(externalsTar) {
  const bytes = externalsTar ? Buffer.from(externalsTar) : Buffer.alloc(0);
  return createHash('sha256')
    .update('wharfie-externals-v1\0')
    .update(bytes)
    .digest('hex');
}

/**
 * @param {string} activityKey - Stable activity name/source key.
 * @param {string} externalBundleDigest - External bundle content digest.
 * @returns {string} - Stable worker/sandbox key.
 */
function getBundleKey(activityKey, externalBundleDigest) {
  return createHash('sha256')
    .update('wharfie-sandbox-v1\0')
    .update(activityKey)
    .update('\0')
    .update(externalBundleDigest)
    .digest('hex');
}

/**
 * Derive a one-shot sandbox key for an Activity Protocol attempt. The stable
 * bundle key remains the content identity; the random isolation ID makes a
 * force-terminable worker and filesystem root belong to this physical attempt
 * alone, never to another attempt using the same bundle.
 * @param {string} bundleKey - Stable content-addressed bundle key.
 * @param {string} isolationId - Fresh physical-attempt isolation ID.
 * @returns {string} - One-shot worker/sandbox key.
 */
function getActivityAttemptSandboxKey(bundleKey, isolationId) {
  return createHash('sha256')
    .update('wharfie-activity-attempt-sandbox-v1\0')
    .update(bundleKey)
    .update('\0')
    .update(isolationId)
    .digest('hex');
}

/**
 * @returns {string} - Result.
 */
function getWorkerSourceText() {
  if (typeof workerSource === 'string') return workerSource;

  // Node/Jest path: load the worker source code from disk.
  const p = findRunnerWorkerPath();
  return readFileSync(p, 'utf8');
}

/**
 * Locate runner.worker.js on disk for non-bundled execution (e.g. Node/Jest).
 *
 * Resolve relative to this module so installed-package callers can change
 * `process.cwd()` without breaking sandbox startup.
 * @returns {string} - Result.
 */
function findRunnerWorkerPath() {
  return require.resolve('./runner.worker.js');
}

/**
 * Stop timers/listeners owned by one framed attempt. This is intentionally
 * idempotent because normal finish, a worker exit, and forced termination can
 * converge on the same attempt.
 * @param {PendingActivityAttempt} attempt - Pending framed attempt.
 * @returns {void}
 */
function cleanupPendingActivityAttempt(attempt) {
  // Arbitrary host sinks cannot be cancelled. Clearing the identity makes any
  // later settlement inert after worker exit, forced termination, or failure.
  attempt.pendingComponentDelivery = null;
  if (attempt.helperDelivery) {
    clearTimeout(attempt.helperDelivery.timer);
    attempt.helperDelivery = null;
  }
  if (attempt.readyTimer) {
    clearTimeout(attempt.readyTimer);
    attempt.readyTimer = null;
  }
  if (attempt.cancellationTimer) {
    clearTimeout(attempt.cancellationTimer);
    attempt.cancellationTimer = null;
  }
  if (attempt.deadlineTimer) {
    clearTimeout(attempt.deadlineTimer);
    attempt.deadlineTimer = null;
  }
  if (attempt.terminalTimer) {
    clearTimeout(attempt.terminalTimer);
    attempt.terminalTimer = null;
  }
  if (attempt.removeAbortListener) {
    try {
      attempt.removeAbortListener();
    } catch {}
    attempt.removeAbortListener = null;
  }
}

/**
 * @param {PendingActivityAttempt} attempt - Pending framed attempt.
 * @returns {void}
 */
function closeActivityAttemptPort(attempt) {
  try {
    attempt.port.close();
  } catch {}
}

/**
 * The host has already accepted a terminal frame, so cancellation/deadline
 * watchdogs are no longer relevant. Keep a short close watchdog instead: a
 * terminal without a runner completion cannot safely be reported as a fully
 * closed physical attempt.
 * @param {PendingActivityAttempt} attempt - Pending framed attempt.
 * @returns {void}
 */
function stopActivityAttemptInterruptionWatchdogs(attempt) {
  if (attempt.cancellationTimer) {
    clearTimeout(attempt.cancellationTimer);
    attempt.cancellationTimer = null;
  }
  if (attempt.deadlineTimer) {
    clearTimeout(attempt.deadlineTimer);
    attempt.deadlineTimer = null;
  }
  if (attempt.removeAbortListener) {
    try {
      attempt.removeAbortListener();
    } catch {}
    attempt.removeAbortListener = null;
  }
}

/**
 * @param {WorkerState} state - Worker state.
 * @param {Error} error - Rejection error.
 * @param {TransportFailureCategory} category - Failure observed by the host.
 * @param {number} [exitCode] - Worker exit code when observed.
 * @returns {void}
 */
function rejectPendingActivityAttempts(state, error, category, exitCode) {
  for (const [id] of [...state.activityAttempts.entries()]) {
    failActivityAttempt(state, id, error, {
      forceTerminate: false,
      category,
      exitCode,
    });
  }
}

/**
 * @param {WorkerState} state - Worker state.
 * @param {Error} error - Rejection error.
 * @param {TransportFailureCategory} category - Failure observed by the host.
 * @param {number} [exitCode] - Worker exit code when observed.
 * @returns {void}
 */
function rejectClosingActivityAttempts(state, error, category, exitCode) {
  for (const attempt of state.closingActivityAttempts.values()) {
    cleanupPendingActivityAttempt(attempt);
    closeActivityAttemptPort(attempt);
    attempt.reject(recordTransportFailure(error, category, attempt, exitCode));
  }
  state.closingActivityAttempts.clear();
}

/**
 * @param {WorkerState} state - Worker state.
 * @returns {void}
 */
function removeWorkerState(state) {
  if (workers.get(state.key) === state) {
    workers.delete(state.key);
  }
}

/**
 * Stop a sandbox from being acquired by a new invocation before its worker is
 * terminated or its filesystem root is removed.
 * @param {Sandbox} sandbox - Sandbox to detach.
 * @returns {void}
 */
function detachSandbox(sandbox) {
  if (sandboxes.get(sandbox.key) === sandbox) {
    sandboxes.delete(sandbox.key);
  }
}

/**
 * A detached root is never reused. Release its in-memory ownership even on
 * failure; a long-running resident must not retain a path per failed removal.
 * @param {string} root - Private root with no live worker.
 * @returns {Promise<void>}
 */
async function discardSandboxRoot(root) {
  try {
    await waitForWorkerOperation(
      rm(root, { force: true, recursive: true, maxRetries: 3, retryDelay: 10 }),
      ACTIVITY_SCRATCH_REMOVAL_TIMEOUT_MS,
    );
  } catch {
    console.error(
      '[worker:cleanup] Could not remove the private activity sandbox.',
    );
  } finally {
    ownedSandboxRoots.delete(root);
  }
}

class WorkerOperationTimeout extends Error {}

/**
 * Bound the host wait without assuming the underlying operation stopped.
 * Promise.race also observes a late rejection after timeout.
 * @param {Promise<unknown>} operation - Worker shutdown or scratch removal.
 * @param {number} timeoutMs - This phase's independent allowance.
 */
async function waitForWorkerOperation(operation, timeoutMs) {
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  try {
    await Promise.race([
      operation,
      new Promise((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new WorkerOperationTimeout()),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * @param {Sandbox} sandbox - Detached scratch with no live worker.
 * @returns {Promise<void>} - Removal failure or delay is a warning only.
 */
function discardSandbox(sandbox) {
  // The exit listener and a concurrent cache clear share one deadline and
  // one warning. Neither retries a removal that may still be in progress.
  sandbox.cleanupPromise ??= discardSandboxRoot(sandbox.root);
  return sandbox.cleanupPromise;
}

/**
 * @param {WorkerState} state - Worker state.
 * @param {{ force?: boolean, exitTimeoutMs?: number }} [options] - Termination options.
 * @returns {Promise<void>}
 */
async function terminateWorkerState(state, options = {}) {
  if (state.terminationPromise) {
    await state.terminationPromise;
    return;
  }

  state.destroyRequested = true;
  if (state.activeExecutions > 0 && options.force !== true) {
    return;
  }

  state.terminating = true;
  state.helper?.stop();
  removeWorkerState(state);
  detachSandbox(state.sandbox);

  if (state.activityAttempts.size > 0) {
    rejectPendingActivityAttempts(
      state,
      new Error('Sandbox activity attempt worker was terminated.'),
      'worker-terminated',
    );
  }

  state.terminationPromise = (async () => {
    try {
      if (!state.exited) {
        await waitForWorkerOperation(
          state.worker.terminate(),
          options.exitTimeoutMs ?? ACTIVITY_WORKER_TERMINATION_TIMEOUT_MS,
        );
      }
      if (!state.exited) throw new WorkerTerminationUnconfirmed();
    } catch (error) {
      if (!state.exited) {
        state.worker.unref();
        if (state.bundleSent) {
          state.guard?.abort(new WorkerTerminationUnconfirmed());
        } else {
          // The runner never received application code or the scratch path.
          // Don't retain one extracted archive per retry waiting for exit.
          await discardSandbox(state.sandbox);
        }
        throw error;
      }
    }
    // A filesystem error cannot invalidate a closed transcript or mask a
    // transport failure.
    await state.disposalPromise;
  })();
  await state.terminationPromise;
}

/**
 * @param {string} message - Safe diagnostic message.
 * @param {unknown} [cause] - Local failure cause.
 * @returns {Error} - Error classified as invalid activity-attempt evidence.
 */
function createActivityAttemptEvidenceError(message, cause) {
  const error = /** @type {Error & {code?: string, cause?: unknown}} */ (
    new Error(message)
  );
  if (cause !== undefined) error.cause = cause;
  error.code = 'activity-attempt-evidence-invalid';
  return error;
}

/**
 * @param {WorkerState} state - Worker state.
 * @param {number} id - Transport session ID.
 * @param {Error} error - Attempt failure.
 * @param {{forceTerminate?: boolean, category?: TransportFailureCategory, exitCode?: number}} [options] - Failure site and termination policy.
 * @returns {void}
 */
function failActivityAttempt(
  state,
  id,
  error,
  { forceTerminate = true, category = 'protocol-invalid', exitCode } = {},
) {
  const attempt = state.activityAttempts.get(id);
  if (!attempt) return;
  recordTransportFailure(error, category, attempt, exitCode);
  state.helper?.stop();
  if (!attempt.effectController.signal.aborted) {
    try {
      attempt.effectController.abort(error);
    } catch {}
  }
  if (attempt.effectOperations.size > 0) {
    attempt.deferredFailure ||= { error, forceTerminate };
    return;
  }
  state.activityAttempts.delete(id);
  cleanupPendingActivityAttempt(attempt);
  closeActivityAttemptPort(attempt);
  attempt.reject(error);
  if (forceTerminate) {
    terminateWorkerState(state, { force: true }).catch(() => {});
  }
}

/**
 * A cooperative handler can close its own transcript after an interruption.
 * That is still a forced stop. An interruption that arrives after a terminal
 * was accepted is not: the result stands and only its worker has to exit.
 * @param {PendingActivityAttempt} attempt - Terminal attempt.
 * @returns {boolean} - Whether the host interrupted this attempt.
 */
function wasInterrupted(attempt) {
  return (
    attempt.cancelRequested || attempt.terminal?.type === 'deadline-exceeded'
  );
}

/**
 * Terminate a completed attempt's dedicated worker before publishing its
 * evidence. The closing map remains live during termination so any late frame
 * is rejected instead of being silently ignored after a terminal.
 * @param {WorkerState} state - Worker state.
 * @param {number} id - Transport session ID.
 * @param {PendingActivityAttempt} attempt - Terminal attempt.
 * @returns {void}
 */
function closeVerifiedActivityAttempt(state, id, attempt) {
  if (attempt.effectOperations.size > 0) {
    attempt.closeRequested = true;
    return;
  }
  state.activityAttempts.delete(id);
  state.closingActivityAttempts.set(id, attempt);
  cleanupPendingActivityAttempt(attempt);
  const evidence = {
    status: attempt.terminal?.type,
    start: attempt.start,
    terminal: attempt.terminal,
    frames: [...attempt.frames],
    transcript: attempt.transcript.snapshot(),
  };
  terminateWorkerState(state, {
    force: true,
    exitTimeoutMs: wasInterrupted(attempt)
      ? ACTIVITY_WORKER_TERMINATION_TIMEOUT_MS
      : ACTIVITY_WORKER_CLOSE_TIMEOUT_MS,
  }).then(
    () => {
      if (state.closingActivityAttempts.get(id) !== attempt) return;
      state.closingActivityAttempts.delete(id);
      closeActivityAttemptPort(attempt);
      attempt.resolve(evidence);
    },
    (cause) => {
      if (state.closingActivityAttempts.get(id) !== attempt) return;
      state.closingActivityAttempts.delete(id);
      closeActivityAttemptPort(attempt);
      const error = new Error(
        'Could not close the verified activity attempt worker.',
      );
      /** @type {Error & {cause?: unknown}} */ (error).cause = cause;
      attempt.reject(
        recordTransportFailure(
          error,
          cause instanceof WorkerOperationTimeout
            ? 'worker-termination-timeout'
            : 'worker-termination-failed',
          attempt,
        ),
      );
    },
  );
}

/**
 * A bundle must load its fixed private wrapper and report readiness within a
 * finite bound. Without this watchdog, a top-level loop or blocked module
 * initialization could leave an otherwise unbounded attempt pending forever.
 * @param {WorkerState} state - Worker state.
 * @param {number} id - Transport session ID.
 * @param {PendingActivityAttempt} attempt - Pending attempt.
 * @returns {void}
 */
function armActivityAttemptReadyWatchdog(state, id, attempt) {
  if (attempt.ready || attempt.readyTimer) return;
  attempt.readyTimer = setTimeout(() => {
    attempt.readyTimer = null;
    if (state.activityAttempts.get(id) !== attempt || attempt.ready) return;
    failActivityAttempt(
      state,
      id,
      new Error(
        `The activity runner did not become ready within ${attempt.readyTimeoutMs}ms.`,
      ),
      { category: 'ready-timeout' },
    );
  }, attempt.readyTimeoutMs);
}

/**
 * @param {WorkerState} state - Worker state.
 * @param {number} id - Transport session ID.
 * @param {PendingActivityAttempt} attempt - Pending attempt.
 * @returns {void}
 */
function armActivityAttemptDeadlineWatchdog(state, id, attempt) {
  if (
    attempt.terminal ||
    attempt.cancelRequested ||
    attempt.deadlineTimer ||
    !Object.prototype.hasOwnProperty.call(attempt.start, 'deadlineUnixMs')
  ) {
    return;
  }

  const remaining = attempt.start.deadlineUnixMs - Date.now();
  const delay = Math.max(0, Math.min(remaining, MAX_TIMER_DELAY_MS));
  attempt.deadlineTimer = setTimeout(() => {
    attempt.deadlineTimer = null;
    if (
      state.activityAttempts.get(id) !== attempt ||
      attempt.terminal ||
      attempt.cancelRequested
    ) {
      return;
    }
    if (Date.now() < attempt.start.deadlineUnixMs) {
      armActivityAttemptDeadlineWatchdog(state, id, attempt);
      return;
    }
    // A native program has the deadline from its start frame, and the same
    // grace as a Node handler to stop.
    if (state.helper?.interrupt) state.helper.interrupt('deadline');
    else state.helper?.stop();
    if (!attempt.effectController.signal.aborted) {
      try {
        attempt.effectController.abort(
          new Error('The activity attempt deadline was exceeded.'),
        );
      } catch {}
    }
    armActivityAttemptForcedTermination(
      state,
      id,
      attempt,
      'The activity attempt exceeded its host deadline without a verified terminal frame.',
    );
  }, delay);
}

/**
 * Bound the time an unresponsive worker can continue after cancellation or a
 * deadline. Every protocol attempt owns a one-shot worker, so this is a true
 * per-attempt termination boundary rather than collateral termination of a
 * shared sandbox.
 * @param {WorkerState} state - Worker state.
 * @param {number} id - Transport session ID.
 * @param {PendingActivityAttempt} attempt - Pending attempt.
 * @param {string} message - Safe transport diagnostic.
 * @returns {void}
 */
function armActivityAttemptForcedTermination(state, id, attempt, message) {
  if (attempt.terminal || attempt.cancellationTimer) return;
  // The wrapper awaits its host-owned ledger operation before it can answer.
  // Charge the worker its grace once that operation has actually settled.
  if (
    attempt.cancelRequested &&
    attempt.effectOperations.size > 0 &&
    attempt.handleEffect &&
    Object.hasOwn(attempt.handleEffect, RETAINS_CANCELLED_EFFECT_REQUESTS)
  ) {
    return;
  }
  attempt.cancellationTimer = setTimeout(() => {
    attempt.cancellationTimer = null;
    if (state.activityAttempts.get(id) !== attempt || attempt.terminal) return;
    // The program answered in time. Its exit and group shutdown have their own
    // bounds, and delivery of the outcome starts a new grace for the adapter.
    if (attempt.native?.terminal && state.helper) return;
    failActivityAttempt(state, id, new Error(message), {
      category: attempt.cancelRequested
        ? 'cancellation-grace-timeout'
        : 'deadline-exceeded',
    });
  }, attempt.cancellationGraceMs);
}

/**
 * A terminal component frame is evidence, but the runner must also close the
 * wrapper before the host releases the one-shot worker. This catches a bundle
 * that sends a terminal and then emits a late frame or hangs forever.
 * @param {WorkerState} state - Worker state.
 * @param {number} id - Transport session ID.
 * @param {PendingActivityAttempt} attempt - Pending attempt.
 * @returns {void}
 */
function armActivityAttemptTerminalWatchdog(state, id, attempt) {
  if (attempt.terminalTimer || !attempt.terminal) return;
  const timeoutMs = wasInterrupted(attempt)
    ? ACTIVITY_WORKER_TERMINATION_TIMEOUT_MS
    : DEFAULT_ACTIVITY_HOST_OPERATION_TIMEOUT_MS;
  attempt.terminalTimer = setTimeout(() => {
    attempt.terminalTimer = null;
    if (
      state.activityAttempts.get(id) !== attempt ||
      !attempt.terminal ||
      attempt.finished
    ) {
      return;
    }
    failActivityAttempt(
      state,
      id,
      new Error(
        'The activity worker delivered a terminal frame but did not close its framed attempt.',
      ),
      { category: 'post-terminal-close-timeout' },
    );
  }, timeoutMs);
}

/**
 * @param {WorkerState} state - Worker state.
 * @param {number} id - Transport session ID.
 * @param {Record<string, any>} reason - Strict structured cancellation reason.
 * @returns {void}
 */
function requestActivityAttemptCancellation(state, id, reason) {
  const attempt = state.activityAttempts.get(id);
  if (!attempt || attempt.terminal || attempt.cancelRequested) return;
  if (
    Object.prototype.hasOwnProperty.call(attempt.start, 'deadlineUnixMs') &&
    Date.now() >= attempt.start.deadlineUnixMs
  ) {
    // The deadline is an absolute admission fence. A cancellation accepted
    // before it owns its grace; a new cancellation at/after it does not alter
    // the deadline-owned outcome.
    return;
  }

  try {
    const cancel = attempt.transcript.acceptHostFrame({
      protocol: ACTIVITY_PROTOCOL_NAME,
      protocolVersion: ACTIVITY_PROTOCOL_VERSION,
      type: 'cancel',
      attemptId: attempt.start.attemptId,
      reason,
    });
    attempt.frames.push(cancel);
    attempt.cancelRequested = true;
    if (state.helper?.interrupt) state.helper.interrupt('cancel');
    else state.helper?.stop();
    if (!attempt.effectController.signal.aborted) {
      try {
        attempt.effectController.abort(reason);
      } catch {}
    }
    if (!attempt.startSent) {
      attempt.pendingCancel = cancel;
      armActivityAttemptForcedTermination(
        state,
        id,
        attempt,
        'The activity attempt did not become ready before bounded cancellation grace elapsed.',
      );
      return;
    }
    sendAuthenticatedActivityAttemptControl(attempt, {
      kind: 'activity-attempt-host-frame',
      id,
      frame: cancel,
    });
    armActivityAttemptForcedTermination(
      state,
      id,
      attempt,
      'The activity attempt did not produce a verified terminal frame after cancellation.',
    );
  } catch (cause) {
    failActivityAttempt(
      state,
      id,
      createActivityAttemptEvidenceError(
        'The activity host could not deliver its cancellation frame.',
        cause,
      ),
      { category: 'cancel-delivery-failed' },
    );
  }
}

/**
 * Send the already validated start frame once the runner reports that its
 * fixed private wrapper is loaded.
 * @param {WorkerState} state - Worker state.
 * @param {number} id - Transport session ID.
 * @param {PendingActivityAttempt} attempt - Pending attempt.
 * @returns {void}
 */
function sendActivityAttemptStart(state, id, attempt) {
  if (attempt.startSent) {
    failActivityAttempt(
      state,
      id,
      createActivityAttemptEvidenceError(
        'The activity runner reported readiness more than once.',
      ),
    );
    return;
  }
  let deliveringStart = false;
  try {
    if (attempt.pendingCancel) {
      sendAuthenticatedActivityAttemptControl(attempt, {
        kind: 'activity-attempt-pre-cancel',
        id,
        reason: attempt.pendingCancel.reason,
      });
    }
    deliveringStart = true;
    sendAuthenticatedActivityAttemptControl(attempt, {
      kind: 'activity-attempt-host-frame',
      id,
      frame: attempt.start,
    });
    deliveringStart = false;
    attempt.startSent = true;
    if (attempt.pendingCancel) {
      const cancel = attempt.pendingCancel;
      attempt.pendingCancel = null;
      sendAuthenticatedActivityAttemptControl(attempt, {
        kind: 'activity-attempt-host-frame',
        id,
        frame: cancel,
      });
    }
  } catch (cause) {
    const error = new Error('Could not start activity attempt.');
    /** @type {Error & {cause?: unknown}} */ (error).cause = cause;
    failActivityAttempt(state, id, error, {
      category: deliveringStart
        ? 'start-delivery-failed'
        : 'cancel-delivery-failed',
    });
  }
}

/**
 * Acknowledge one already accepted component frame and only then expose any
 * effect request to its host handler. The no-sink path calls this
 * synchronously, preserving the existing transport behavior.
 * @param {WorkerState} state - Worker state.
 * @param {number} id - Transport session ID.
 * @param {PendingActivityAttempt} attempt - Exact pending attempt.
 * @param {Readonly<Record<string, any>>} frame - Accepted component frame.
 * @returns {void}
 */
function acknowledgeActivityAttemptComponent(state, id, attempt, frame) {
  if (
    frame.type === 'completed' ||
    frame.type === 'failed' ||
    frame.type === 'cancelled' ||
    frame.type === 'deadline-exceeded' ||
    frame.type === 'protocol-failed'
  ) {
    armActivityAttemptTerminalWatchdog(state, id, attempt);
  }
  sendAuthenticatedActivityAttemptControl(attempt, {
    kind: 'activity-attempt-component-ack',
    id,
    sequence: frame.sequence,
    ok: true,
  });
  if (frame.type !== 'effect-request') return;
  const retainCancelled =
    attempt.cancelRequested &&
    attempt.handleEffect &&
    Object.hasOwn(attempt.handleEffect, RETAINS_CANCELLED_EFFECT_REQUESTS);
  if (
    attempt.effectHandlerFailed ||
    (!retainCancelled &&
      (attempt.cancelRequested || attempt.effectController.signal.aborted))
  ) {
    attempt.effectRequests.delete(frame.effectId);
    sendAuthenticatedActivityAttemptControl(attempt, {
      kind: 'activity-attempt-effect-rejected',
      id,
      effectId: frame.effectId,
      error: attempt.effectHandlerFailed
        ? 'The host managed-effect handler is closed.'
        : 'The host rejected the activity effect request after interruption.',
    });
    return;
  }
  beginActivityAttemptEffect(state, id, attempt, frame);
}

/**
 * Deliver one accepted component frame to the optional host sink. A physical
 * runner already serializes component sends around acknowledgements; retain a
 * single explicit pending identity so a malformed overtaking frame and a late
 * promise settlement both fail closed.
 * @param {WorkerState} state - Worker state.
 * @param {number} id - Transport session ID.
 * @param {PendingActivityAttempt} attempt - Exact pending attempt.
 * @param {Readonly<Record<string, any>>} frame - Accepted component frame.
 * @returns {void}
 */
function deliverAcceptedActivityAttemptComponent(state, id, attempt, frame) {
  if (attempt.pendingComponentDelivery) {
    throw new Error(
      'The activity runner emitted a component frame before its prior frame was acknowledged.',
    );
  }
  const acknowledge = () => {
    try {
      acknowledgeActivityAttemptComponent(state, id, attempt, frame);
    } catch (cause) {
      failActivityAttempt(
        state,
        id,
        new Error(
          'The activity host could not acknowledge an accepted component frame.',
          { cause },
        ),
        { category: 'ack-failed' },
      );
    }
  };
  if (!attempt.onComponentFrame) return acknowledge();

  const pending = {
    frame,
    sequence: frame.sequence,
  };
  attempt.pendingComponentDelivery = pending;
  Promise.resolve()
    .then(() => attempt.onComponentFrame?.(frame))
    .then(
      () => {
        if (
          state.activityAttempts.get(id) !== attempt ||
          attempt.pendingComponentDelivery !== pending
        ) {
          return;
        }
        attempt.pendingComponentDelivery = null;
        // A separately detected failure may be waiting for an earlier host
        // effect to settle. It must not be superseded by a late successful
        // component delivery.
        if (attempt.deferredFailure) return;
        acknowledge();
      },
      (cause) => {
        if (
          state.activityAttempts.get(id) !== attempt ||
          attempt.pendingComponentDelivery !== pending
        ) {
          return;
        }
        attempt.pendingComponentDelivery = null;
        try {
          sendAuthenticatedActivityAttemptControl(attempt, {
            kind: 'activity-attempt-component-ack',
            id,
            sequence: frame.sequence,
            ok: false,
            error: 'The host rejected the activity component frame.',
          });
        } catch {}
        const error = new Error(
          'The activity component-frame sink rejected an accepted frame.',
        );
        /** @type {Error & {cause?: unknown}} */ (error).cause = cause;
        failActivityAttempt(state, id, error, {
          category: 'component-sink-failed',
        });
      },
    );
}

/**
 * Accept and acknowledge a terminal only after every already-dispatched host
 * effect handler has settled. Until this point the outer transcript remains
 * active so successful handler receipts can still be recorded before terminal.
 * @param {WorkerState} state - Worker state.
 * @param {number} id - Transport session ID.
 * @param {PendingActivityAttempt} attempt - Exact pending attempt.
 * @param {Readonly<Record<string, any>>} candidate - Statelessly validated terminal.
 * @returns {void}
 */
function acceptActivityAttemptTerminal(state, id, attempt, candidate) {
  const terminal = attempt.transcript.acceptComponentFrame(candidate);
  if (
    terminal.type !== 'completed' &&
    terminal.type !== 'failed' &&
    terminal.type !== 'cancelled' &&
    terminal.type !== 'deadline-exceeded' &&
    terminal.type !== 'protocol-failed'
  ) {
    throw new TypeError('The buffered activity frame was not terminal.');
  }
  attempt.pendingTerminal = null;
  attempt.frames.push(terminal);
  attempt.terminal = terminal;
  if (!attempt.effectController.signal.aborted) {
    try {
      attempt.effectController.abort(
        new Error('The activity attempt emitted its terminal frame.'),
      );
    } catch {}
  }
  stopActivityAttemptInterruptionWatchdogs(attempt);
  deliverAcceptedActivityAttemptComponent(state, id, attempt, terminal);
}

/**
 * Finish whichever attempt transition was waiting for all host effect handlers
 * to settle. The caller removes its own operation from effectOperations before
 * entering this helper.
 * @param {WorkerState} state - Worker state.
 * @param {number} id - Transport session ID.
 * @param {PendingActivityAttempt} attempt - Exact pending attempt.
 * @returns {void}
 */
function settleActivityAttemptEffectOperations(state, id, attempt) {
  if (
    attempt.effectOperations.size > 0 ||
    state.activityAttempts.get(id) !== attempt
  ) {
    return;
  }
  if (attempt.deferredFailure) {
    const failure = attempt.deferredFailure;
    attempt.deferredFailure = null;
    failActivityAttempt(state, id, failure.error, {
      forceTerminate: failure.forceTerminate,
    });
    return;
  }
  if (attempt.pendingTerminal) {
    const terminal = attempt.pendingTerminal;
    try {
      acceptActivityAttemptTerminal(state, id, attempt, terminal);
    } catch (cause) {
      failActivityAttempt(
        state,
        id,
        createActivityAttemptEvidenceError(
          'The activity runner emitted an invalid buffered terminal frame.',
          cause,
        ),
      );
    }
    return;
  }
  if (attempt.closeRequested) {
    closeVerifiedActivityAttempt(state, id, attempt);
  } else if (attempt.cancelRequested && !attempt.terminal) {
    armActivityAttemptForcedTermination(
      state,
      id,
      attempt,
      'The activity attempt did not produce a verified terminal frame after cancellation.',
    );
  }
}

/**
 * Execute one already host-accepted effect request. The host transcript owns
 * result validation and evidence ordering; the runner receives only the exact
 * accepted host frame or a bounded local rejection notification.
 * @param {WorkerState} state - Worker state.
 * @param {number} id - Transport session ID.
 * @param {PendingActivityAttempt} attempt - Exact active attempt.
 * @param {Readonly<Record<string, any>>} request - Host-accepted request.
 * @returns {void}
 */
function beginActivityAttemptEffect(state, id, attempt, request) {
  const effectId = request.effectId;
  const operation = Promise.resolve()
    .then(() =>
      attempt.handleEffect?.(request, {
        signal: attempt.effectController.signal,
      }),
    )
    .then((value) => {
      if (state.activityAttempts.get(id) !== attempt) {
        throw new Error(
          'The activity effect handler settled after its attempt closed.',
        );
      }
      if (
        !value ||
        typeof value !== 'object' ||
        Array.isArray(value) ||
        /** @type {Record<string, any>} */ (value).type !== 'effect-result' ||
        /** @type {Record<string, any>} */ (value).attemptId !==
          request.attemptId ||
        /** @type {Record<string, any>} */ (value).effectId !== effectId
      ) {
        throw new TypeError(
          'The activity effect handler returned an uncorrelated result.',
        );
      }
      const frame = attempt.transcript.acceptHostFrame(value);
      attempt.frames.push(frame);
      attempt.effectRequests.delete(effectId);
      sendAuthenticatedActivityAttemptControl(attempt, {
        kind: 'activity-attempt-host-frame',
        id,
        frame,
      });
    })
    .catch((error) => {
      if (state.activityAttempts.get(id) !== attempt) return;
      // The verified ledger read can beat the cancellation writer's reply.
      // Deliver that same durable reason before releasing the pending request.
      const cancelled =
        error instanceof ActivityEffectCancelledBeforeStartError;
      if (cancelled) {
        requestActivityAttemptCancellation(state, id, error.reason);
        if (
          state.activityAttempts.get(id) !== attempt ||
          attempt.deferredFailure
        ) {
          return;
        }
      }
      const cancelledBeforeStart = cancelled && attempt.cancelRequested;
      if (!cancelledBeforeStart) {
        attempt.effectHandlerFailed = true;
      }
      attempt.effectRequests.delete(effectId);
      try {
        sendAuthenticatedActivityAttemptControl(attempt, {
          kind: 'activity-attempt-effect-rejected',
          id,
          effectId,
          ...(cancelledBeforeStart ? { cancelledBeforeStart: true } : {}),
          error: 'The host managed-effect handler failed.',
        });
      } catch (cause) {
        const error = createActivityAttemptEvidenceError(
          'The activity host could not report its effect-handler failure.',
          cause,
        );
        recordTransportFailure(error, 'effect-delivery-failed', attempt);
        attempt.deferredFailure ||= { error, forceTerminate: true };
      }
    })
    .finally(() => {
      attempt.effectOperations.delete(effectId);
      settleActivityAttemptEffectOperations(state, id, attempt);
    });
  // The attempt retains and observes every operation until its own close path
  // has run. No host handler may outlive the DB/catalog lifetime of its caller.
  operation.catch(() => {});
  attempt.effectOperations.set(effectId, operation);
}

/**
 * Helper requests use private runner controls, never protocol evidence or a
 * managed-effect identity. Keep ownership in the host even if the runner dies.
 * @param {WorkerState} state - One-shot worker.
 * @param {number} id - Private session.
 * @param {PendingActivityAttempt} attempt - Exact running attempt.
 * @param {any} request - Private helper request or absolute native program path.
 * @param {boolean} native - Whether the program itself speaks Activity Protocol.
 */
function beginActivityHelper(state, id, attempt, request, native) {
  if (
    !attempt.startSent ||
    attempt.finished ||
    attempt.terminal ||
    attempt.pendingTerminal ||
    attempt.helperDelivery ||
    attempt.native ||
    // The program's sequence numbers must also be the adapter's.
    (native && attempt.transcript.snapshot().nextComponentSequence !== 1) ||
    state.helper ||
    state.terminating ||
    state.exited
  ) {
    failActivityAttempt(
      state,
      id,
      createActivityAttemptEvidenceError('Unexpected activity helper request.'),
    );
    return;
  }
  // A request may cross an interruption in flight. The adapter's abort
  // signal settles its waiter; never admit another command in that interval.
  const interrupted = () =>
    attempt.cancelRequested ||
    attempt.effectController.signal.aborted ||
    (attempt.start.deadlineUnixMs !== undefined &&
      Date.now() >= attempt.start.deadlineUnixMs);
  if (interrupted()) {
    if (native) {
      deliverNativeOutcome(
        state,
        id,
        attempt,
        { type: 'interrupted' },
        interrupted,
      );
    }
    return;
  }
  let helper;
  try {
    if (native) {
      attempt.native = new NativeActivityWire(
        request,
        attempt.start,
        (frame) => {
          if (state.activityAttempts.get(id) !== attempt) return;
          sendAuthenticatedActivityAttemptControl(attempt, {
            kind: 'activity-attempt-native-log',
            id,
            frame,
          });
        },
      );
    }
    helper = startActivityHelper(
      request,
      state.sandbox.root,
      state.guard?.beforeHelperStart,
      interrupted,
      attempt.native ?? undefined,
    );
  } catch {
    failActivityAttempt(
      state,
      id,
      new Error('Activity helper launch failed.'),
      {
        category: 'helper-launch-failed',
      },
    );
    return;
  }
  state.helper = helper;
  helper.closed.then(
    (result) => {
      state.helper = null;
      if (state.activityAttempts.get(id) !== attempt) return;
      if (attempt.native) {
        const outcome = attempt.native.settle(result.ok, interrupted());
        if (outcome) {
          deliverNativeOutcome(state, id, attempt, outcome, interrupted);
        } else failNativeActivity(state, id, attempt.native, result);
        return;
      }
      if (interrupted()) return;
      deliverActivityHelperResult(state, id, attempt, result, interrupted);
    },
    () => {
      // Retain the rejected barrier for worker exit and scratch disposal.
      state.guard?.abort(new WorkerTerminationUnconfirmed());
      const error = new Error('Activity helper exit unconfirmed.');
      const category = 'helper-termination-failed';
      // An interrupted handler can close its transcript before this barrier
      // settles. Report the helper then too, not its worker.
      rejectClosingActivityAttempts(state, error, category);
      failActivityAttempt(state, id, error, { category });
    },
  );
}

/**
 * @param {WorkerState} state - One-shot worker.
 * @param {number} id - Private session.
 * @param {PendingActivityAttempt} attempt - Exact running attempt.
 * @param {import('./activity-helper.js').HelperResult} result - Private result after group exit.
 * @param {() => boolean} interrupted - Whether an interruption already bounds the attempt.
 * @returns {void}
 */
function deliverActivityHelperResult(state, id, attempt, result, interrupted) {
  try {
    const sequence = attempt.nextHostControlSequence;
    sendAuthenticatedActivityAttemptControl(attempt, {
      kind: 'activity-attempt-helper-result',
      id,
      result,
    });
    // postMessage can succeed on a closed port. Even an untimed activity
    // must not hang indefinitely after its bounded helper has exited.
    attempt.helperDelivery = {
      sequence,
      timer: setTimeout(() => {
        if (attempt.helperDelivery?.sequence !== sequence || interrupted())
          return;
        failActivityAttempt(
          state,
          id,
          new Error('Helper delivery was not acknowledged.'),
          { category: 'helper-delivery-failed' },
        );
      }, DEFAULT_ACTIVITY_HOST_OPERATION_TIMEOUT_MS),
    };
  } catch {
    failActivityAttempt(state, id, new Error('Helper delivery failed.'), {
      category: 'helper-delivery-failed',
    });
  }
}

/**
 * Pass a settled outcome to the adapter, which emits the attempt's terminal.
 * @param {WorkerState} state - One-shot worker.
 * @param {number} id - Private session.
 * @param {PendingActivityAttempt} attempt - Exact running attempt.
 * @param {import('./native-activity-wire.js').NativeOutcome} outcome - Host-verified outcome.
 * @param {() => boolean} interrupted - Whether the attempt is within a grace period.
 * @returns {void}
 */
function deliverNativeOutcome(state, id, attempt, outcome, interrupted) {
  const result = {
    ok: /** @type {const} */ (true),
    stdout: JSON.stringify(outcome),
  };
  deliverActivityHelperResult(state, id, attempt, result, interrupted);
  if (!interrupted() || state.activityAttempts.get(id) !== attempt) return;
  if (attempt.cancellationTimer) clearTimeout(attempt.cancellationTimer);
  attempt.cancellationTimer = null;
  armActivityAttemptForcedTermination(
    state,
    id,
    attempt,
    'The activity wrapper did not finish after its interrupted program.',
  );
}

/**
 * The program may have done its work. No exit status, partial transcript or
 * malformed reply shows that it did not, so report only a transport failure.
 * @param {WorkerState} state - One-shot worker.
 * @param {number} id - Private session.
 * @param {NativeActivityWire} native - Transcript without an outcome.
 * @param {import('./activity-helper.js').HelperResult} result - How the process ended.
 * @returns {void}
 */
function failNativeActivity(state, id, native, result) {
  if (!result.ok && result.reason === 'protocol') {
    failActivityAttempt(
      state,
      id,
      createActivityAttemptEvidenceError(
        'The native activity broke the Activity Protocol.',
      ),
    );
    return;
  }
  failActivityAttempt(
    state,
    id,
    new Error('The native activity ended without a verified outcome.'),
    {
      category: native.launched
        ? 'native-program-failed'
        : 'helper-launch-failed',
    },
  );
}

/**
 * Authenticate a message arriving on one attempt's private MessagePort before
 * it can affect any host state. The bundled code shares a Node isolate with
 * the runner and may discover the port, but it never receives this opaque
 * capability: the runner captures it before evaluating the bundle and adds it
 * only to its own lifecycle messages.
 * @param {WorkerState} state - Worker state.
 * @param {number} id - Expected transport session ID.
 * @param {PendingActivityAttempt} attempt - Exact attempt that owns the port.
 * @param {unknown} value - Candidate runner message.
 * @returns {void}
 */
function handleAuthenticatedActivityAttemptPortMessage(
  state,
  id,
  attempt,
  value,
) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const msg = /** @type {Record<string, any>} */ (value);
  if (msg.transportAuth !== attempt.transportAuth) return;
  if (msg.id !== id) {
    const error = createActivityAttemptEvidenceError(
      'The authenticated activity runner sent a message for the wrong attempt.',
    );
    if (state.activityAttempts.get(id) === attempt) {
      failActivityAttempt(state, id, error);
    } else if (state.closingActivityAttempts.get(id) === attempt) {
      state.closingActivityAttempts.delete(id);
      cleanupPendingActivityAttempt(attempt);
      closeActivityAttemptPort(attempt);
      attempt.reject(
        recordTransportFailure(error, 'protocol-invalid', attempt),
      );
    }
    return;
  }
  handleActivityAttemptMessage(state, msg);
}

/**
 * @param {WorkerState} state - Worker state.
 * @param {Record<string, any>} msg - Candidate worker message.
 * @returns {boolean} - Whether this was an Activity Protocol transport message.
 */
function handleActivityAttemptMessage(state, msg) {
  const recognizedKinds = new Set([
    'activity-attempt-ready',
    'activity-attempt-helper',
    'activity-attempt-native',
    'activity-attempt-helper-ack',
    'activity-attempt-component-frame',
    'activity-attempt-finished',
    'activity-attempt-failed',
    'activity-attempt-force-terminate',
  ]);
  if (!recognizedKinds.has(msg.kind)) return false;

  const id = msg.id;
  if (!Number.isSafeInteger(id) || id < 1) return true;
  const closingAttempt = state.closingActivityAttempts.get(id);
  if (closingAttempt) {
    state.closingActivityAttempts.delete(id);
    cleanupPendingActivityAttempt(closingAttempt);
    closeActivityAttemptPort(closingAttempt);
    closingAttempt.reject(
      recordTransportFailure(
        createActivityAttemptEvidenceError(
          'The activity runner emitted a late framed message after its terminal frame.',
        ),
        'protocol-invalid',
        closingAttempt,
      ),
    );
    return true;
  }
  const attempt = state.activityAttempts.get(id);
  if (!attempt) return true;

  if (
    msg.kind === 'activity-attempt-helper' ||
    msg.kind === 'activity-attempt-native'
  ) {
    const native = msg.kind === 'activity-attempt-native';
    beginActivityHelper(state, id, attempt, msg.request, native);
    return true;
  }

  if (msg.kind === 'activity-attempt-helper-ack') {
    const delivery = attempt.helperDelivery;
    if (!delivery || delivery.sequence !== msg.controlSequence) {
      failActivityAttempt(
        state,
        id,
        createActivityAttemptEvidenceError('Invalid helper acknowledgement.'),
      );
    } else {
      clearTimeout(delivery.timer);
      attempt.helperDelivery = null;
    }
    return true;
  }

  if (msg.kind === 'activity-attempt-ready') {
    if (attempt.ready || attempt.finished) {
      failActivityAttempt(
        state,
        id,
        createActivityAttemptEvidenceError(
          'The activity runner sent an invalid readiness transition.',
        ),
      );
      return true;
    }
    attempt.ready = true;
    if (attempt.readyTimer) {
      clearTimeout(attempt.readyTimer);
      attempt.readyTimer = null;
    }
    sendActivityAttemptStart(state, id, attempt);
    return true;
  }

  if (msg.kind === 'activity-attempt-component-frame') {
    if (!attempt.ready || !attempt.startSent || attempt.finished) {
      failActivityAttempt(
        state,
        id,
        createActivityAttemptEvidenceError(
          'The activity runner emitted a component frame outside an active attempt.',
        ),
      );
      return true;
    }
    if (attempt.terminal || attempt.pendingTerminal) {
      failActivityAttempt(
        state,
        id,
        createActivityAttemptEvidenceError(
          'The activity runner emitted a component frame after its terminal frame.',
        ),
      );
      return true;
    }
    if (attempt.pendingComponentDelivery) {
      failActivityAttempt(
        state,
        id,
        createActivityAttemptEvidenceError(
          'The activity runner emitted a component frame before its prior frame was acknowledged.',
        ),
      );
      return true;
    }
    try {
      const hasDeadline = Object.prototype.hasOwnProperty.call(
        attempt.start,
        'deadlineUnixMs',
      );
      const deadlinePassed =
        hasDeadline && Date.now() >= attempt.start.deadlineUnixMs;
      const candidate = validateActivityProtocolComponentFrame(
        msg.frame,
        'worker activity component frame',
      );
      if (attempt.native && !attempt.native.matches(candidate)) {
        throw new Error('The activity wrapper contradicted its program.');
      }
      const componentType = candidate.type;
      if (componentType === 'deadline-exceeded' && !deadlinePassed) {
        throw new Error(
          'The activity runner emitted deadline-exceeded before the host deadline.',
        );
      }
      if (attempt.cancelRequested) {
        // A cancellation accepted before the deadline owns its bounded grace.
        // The adapter may log cleanup, then only cancel or report a local
        // protocol failure; it cannot replace the host interruption with a
        // successful, failed, or deadline terminal.
        if (
          componentType === 'completed' ||
          componentType === 'failed' ||
          componentType === 'deadline-exceeded'
        ) {
          throw new Error(
            'The activity runner emitted an incompatible terminal after host cancellation.',
          );
        }
      } else if (
        deadlinePassed &&
        componentType !== 'log' &&
        componentType !== 'deadline-exceeded' &&
        componentType !== 'protocol-failed'
      ) {
        // Cooperative cleanup may log until the existing grace expires.
        // A log neither extends the watchdog nor authorizes effects or an
        // alternative terminal after expiry. A protocol failure may still be
        // reported instead of an ordinary outcome.
        throw new Error(
          'The activity runner emitted an incompatible frame after the host deadline.',
        );
      }
      if (componentType === 'effect-request' && !attempt.handleEffect) {
        throw new TypeError(
          'Activity Protocol effects are unavailable on this worker transport.',
        );
      }
      const isTerminal =
        componentType === 'completed' ||
        componentType === 'failed' ||
        componentType === 'cancelled' ||
        componentType === 'deadline-exceeded' ||
        componentType === 'protocol-failed';
      if (isTerminal) {
        if (
          (state.helper || attempt.helperDelivery) &&
          componentType !== 'cancelled' &&
          componentType !== 'deadline-exceeded'
        ) {
          throw new Error('Activity returned with a pending helper.');
        }
        state.helper?.stop();
        if (attempt.effectOperations.size > 0) {
          const snapshot = attempt.transcript.snapshot();
          if (
            candidate.attemptId !== attempt.start.attemptId ||
            candidate.sequence !== snapshot.nextComponentSequence ||
            (componentType === 'cancelled' && !snapshot.cancelRequested) ||
            (componentType === 'deadline-exceeded' && !hasDeadline)
          ) {
            throw new Error(
              'The activity runner emitted an invalid terminal transition.',
            );
          }
          attempt.pendingTerminal = candidate;
          if (!attempt.effectController.signal.aborted) {
            try {
              attempt.effectController.abort(
                new Error('The activity attempt emitted its terminal frame.'),
              );
            } catch {}
          }
          // The component is responsive and waiting for an ACK. Host handler
          // settlement, not worker cancellation grace, now owns the lifetime.
          stopActivityAttemptInterruptionWatchdogs(attempt);
          return true;
        }
        acceptActivityAttemptTerminal(state, id, attempt, candidate);
        return true;
      }

      const frame = attempt.transcript.acceptComponentFrame(candidate);
      attempt.frames.push(frame);
      if (frame.type === 'effect-request') {
        attempt.effectRequests.set(frame.effectId, frame);
      }
      deliverAcceptedActivityAttemptComponent(state, id, attempt, frame);
    } catch (cause) {
      failActivityAttempt(
        state,
        id,
        createActivityAttemptEvidenceError(
          'The activity runner emitted an invalid component frame.',
          cause,
        ),
      );
    }
    return true;
  }

  if (msg.kind === 'activity-attempt-finished') {
    if (
      !attempt.ready ||
      !attempt.startSent ||
      attempt.finished ||
      attempt.pendingComponentDelivery ||
      !attempt.terminal
    ) {
      failActivityAttempt(
        state,
        id,
        createActivityAttemptEvidenceError(
          'The activity runner finished without one verified terminal frame.',
        ),
      );
      return true;
    }
    attempt.finished = true;
    closeVerifiedActivityAttempt(state, id, attempt);
    return true;
  }

  if (msg.kind === 'activity-attempt-force-terminate') {
    // The wrapper may request termination after either form of interruption.
    // A request alone is not proof that the host cancelled this attempt.
    const deadlinePassed =
      attempt.start.deadlineUnixMs !== undefined &&
      Date.now() >= attempt.start.deadlineUnixMs;
    failActivityAttempt(
      state,
      id,
      new Error('The activity worker requested forced termination.'),
      {
        category: attempt.cancelRequested
          ? 'cancellation-grace-timeout'
          : deadlinePassed
            ? 'deadline-exceeded'
            : 'runner-failed',
      },
    );
    return true;
  }

  failActivityAttempt(
    state,
    id,
    new Error(
      typeof msg.error === 'string'
        ? `The activity runner failed: ${msg.error}`
        : 'The activity runner failed before producing verifiable evidence.',
    ),
    { category: 'runner-failed' },
  );
  return true;
}

/**
 * @param {string} name - name.
 * @param {string} codeString - Bundled activity source.
 * @param {Sandbox} sandbox - Prepared private sandbox.
 * @returns {WorkerState | null} - Worker state, or null when the sandbox was invalidated.
 */
function ensureWorker(name, codeString, sandbox) {
  const guard = localActivityWorkerGuard.getStore();
  guard?.signal.throwIfAborted();
  const activityKey = getActivityKey(name, codeString);
  const key = sandbox.key;
  if (sandboxes.get(key) !== sandbox) return null;

  const existing = workers.get(key);
  if (existing && !existing.terminating && !existing.exited) {
    return existing.sandbox === sandbox ? existing : null;
  }

  const src = getWorkerSourceText();
  const workerUrl = new URL(
    `data:text/javascript;base64,${Buffer.from(src, 'utf8').toString('base64')}`,
  );
  const workerEnvironment = { ...process.env };
  delete workerEnvironment.NODE_OPTIONS;

  // @ts-ignore
  const w = new Worker(workerUrl, {
    // Activity isolates must not inherit host bootstrap/debug/preload flags.
    // Their authority comes only from the sealed bundle, explicit env, and
    // private Activity Protocol port passed below.
    env: workerEnvironment,
    execArgv: [],
    stdout: true,
    stderr: true,
  });
  const online = new Promise((resolve, reject) => {
    // Nothing else can post here yet: the bundle is sent only after this.
    w.once('message', (message) => {
      if (message?.kind === 'activity-runner-online') resolve(undefined);
      else reject(new Error('The activity runner sent an invalid greeting.'));
    });
    w.once('error', reject);
    w.once('exit', () =>
      reject(new Error('The activity runner exited while starting.')),
    );
  });
  online.catch(() => {}); // The caller may stop waiting first.
  /** @type {WorkerState} */
  const state = {
    key,
    activityKey,
    name,
    sandbox,
    worker: w,
    guard,
    helper: null,
    activityAttempts: new Map(),
    closingActivityAttempts: new Map(),
    online,
    bundleSent: false,
    activeExecutions: 0,
    destroyRequested: false,
    terminating: false,
    exited: false,
    terminationPromise: null,
    disposalPromise: null,
  };
  workers.set(key, state);

  // Only the framed logger is a supported activity log channel. Drain raw
  // streams without mixing authored output into service logs or CLI JSON.
  w.stdout.resume();
  w.stderr.resume();

  w.on('error', (cause) => {
    const error = new Error('The activity worker reported an uncaught error.', {
      cause,
    });
    rejectPendingActivityAttempts(state, error, 'worker-error');
    rejectClosingActivityAttempts(state, error, 'worker-error');
    removeWorkerState(state);
    detachSandbox(state.sandbox);
  });

  w.on('exit', (code) => {
    state.exited = true;
    if (state.activityAttempts.size > 0) {
      rejectPendingActivityAttempts(
        state,
        new Error(
          `Activity attempt worker exited with code ${code} before completing its framed transcript.`,
        ),
        'worker-exit',
        code,
      );
    }
    if (!state.terminating && state.closingActivityAttempts.size > 0) {
      rejectClosingActivityAttempts(
        state,
        new Error(
          `Activity attempt worker exited with code ${code} while closing its framed transcript.`,
        ),
        'worker-exit',
        code,
      );
    }
    removeWorkerState(state);
    detachSandbox(state.sandbox);
    const helper = state.helper;
    helper?.stop();
    state.disposalPromise = helper
      ? helper.closed.then(() => discardSandbox(state.sandbox))
      : discardSandbox(state.sandbox);
    // A late exit can follow an already reported termination timeout.
    state.disposalPromise.catch(() => {});
  });

  return state;
}

// --- per-bundle sandbox cache: avoids recreating/extracting per call ---
/**
 * Every cached root is fresh for this process. The deterministic bundle key is
 * only a lookup key and a mkdtemp prefix; it is never used as a reusable path.
 */

/**
 * @typedef Sandbox
 * @property {string} key - Stable in-process lookup key.
 * @property {string} root - root.
 * @property {string} nodeModules - nodeModules.
 * @property {string} pkgFile - pkgFile.
 * @property {string} entryFile - entryFile.
 * @property {string} codeString - codeString.
 * @property {Promise<void> | null} cleanupPromise - Active root cleanup.
 */

/**
 * @type {Map<string,Sandbox>}
 */
const sandboxes = new Map();
/** @type {Map<string, Promise<Sandbox>>} */
const sandboxPreparations = new Map();
/** @type {Set<string>} */
const ownedSandboxRoots = new Set();
let sandboxCacheGeneration = 0;
/** @type {Promise<void> | null} */
let sandboxClearPromise = null;

class SandboxPreparationInvalidatedError extends Error {}

/**
 * Assert that a filesystem path is a private, non-symbolic-link directory.
 * @param {string} directory - Directory to validate.
 * @param {string} label - Human-readable path label.
 * @returns {Promise<import('node:fs').Stats>} - Directory identity.
 */
async function assertPrivateDirectory(directory, label) {
  const stats = await lstat(directory);
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error(`${label} must be a non-symbolic-link directory.`);
  }
  if ((stats.mode & 0o777) !== 0o700) {
    throw new Error(`${label} must have mode 0700.`);
  }
  return stats;
}

/**
 * Create and validate the process-independent parent for fresh VM roots.
 * @returns {Promise<import('node:fs').Stats>} - Validated parent identity.
 */
async function ensurePrivateVmParent() {
  await mkdir(VM_PATH, { recursive: true, mode: 0o700 });
  const before = await lstat(VM_PATH);
  if (before.isSymbolicLink() || !before.isDirectory()) {
    throw new Error('Wharfie VM parent must be a non-symbolic-link directory.');
  }
  await chmod(VM_PATH, 0o700);
  const after = await assertPrivateDirectory(VM_PATH, 'Wharfie VM parent');
  if (before.dev !== after.dev || before.ino !== after.ino) {
    throw new Error('Wharfie VM parent changed while it was being validated.');
  }
  return after;
}

/**
 * Create a never-before-used private root beneath the validated VM parent.
 * @param {string} key - Stable bundle key used only as a readable prefix.
 * @returns {Promise<string>} - Fresh private root.
 */
async function createFreshSandboxRoot(key) {
  const parent = await ensurePrivateVmParent();
  const root = await mkdtemp(join(VM_PATH, `${key}-`));
  ownedSandboxRoots.add(root);
  try {
    await chmod(root, 0o700);
    await assertPrivateDirectory(root, 'Wharfie sandbox root');
    const currentParent = await assertPrivateDirectory(
      VM_PATH,
      'Wharfie VM parent',
    );
    if (parent.dev !== currentParent.dev || parent.ino !== currentParent.ino) {
      throw new Error(
        'Wharfie VM parent changed while a sandbox root was being created.',
      );
    }
    return root;
  } catch (error) {
    await discardSandboxRoot(root);
    throw error;
  }
}

/**
 * Reject every extracted path that is not a regular file or directory. The
 * walk uses lstat and never follows a symbolic link.
 * @param {string} root - Fresh extraction root.
 * @returns {Promise<void>}
 */
async function assertRegularSandboxTree(root) {
  await assertPrivateDirectory(root, 'Wharfie sandbox root');

  /** @param {string} directory - Directory to inspect. */
  async function visit(directory) {
    const names = await readdir(directory);
    names.sort();
    for (const name of names) {
      const entryPath = join(directory, name);
      const stats = await lstat(entryPath);
      if (stats.isSymbolicLink()) {
        throw new Error(
          `External archive produced symbolic link '${entryPath}'.`,
        );
      }
      if (stats.isDirectory()) {
        await visit(entryPath);
      } else if (!stats.isFile()) {
        throw new Error(
          `External archive produced unsupported special path '${entryPath}'.`,
        );
      }
    }
  }

  await visit(root);
}

/**
 * @param {string} name - name.
 * @param {string} codeString - codeString.
 * @param {Buffer | null} externalsTar - Materialized external bundle bytes.
 * @param {string} externalBundleDigest - External bundle content digest.
 * @param {{ isolationId?: string }} [options] - Optional one-shot physical-attempt isolation.
 * @returns {Promise<Sandbox>} - Result.
 */
async function ensureSandboxForName(
  name,
  codeString,
  externalsTar,
  externalBundleDigest,
  options = {},
) {
  if (sandboxClearPromise) {
    await sandboxClearPromise;
  }

  const activityKey = getActivityKey(name, codeString);
  const bundleKey = getBundleKey(activityKey, externalBundleDigest);
  const key = options.isolationId
    ? getActivityAttemptSandboxKey(bundleKey, options.isolationId)
    : bundleKey;
  const cached = sandboxes.get(key);
  if (cached) return cached;

  const existingPreparation = sandboxPreparations.get(key);
  if (existingPreparation) return await existingPreparation;

  const generation = sandboxCacheGeneration;
  const preparation = (async () => {
    const root = await createFreshSandboxRoot(key);
    const nodeModules = join(root, 'node_modules');
    const pkgFile = join(root, 'package.json');
    const entryFile = join(root, 'entry.js');
    /** @type {Sandbox} */
    const sandbox = {
      key,
      root,
      nodeModules,
      pkgFile,
      entryFile,
      codeString,
      cleanupPromise: null,
    };

    try {
      await mkdir(nodeModules, { mode: 0o700 });

      if (externalsTar && externalsTar.length > 0) {
        let unsupportedEntryType = null;
        await x({
          cwd: root,
          input: externalsTar,
          preserveOwner: false,
          preservePaths: false,
          strict: true,
          filter: (_entryPath, entry) => {
            const entryType = 'type' in entry ? String(entry.type) : 'unknown';
            if (!['Directory', 'File', 'OldFile'].includes(entryType)) {
              unsupportedEntryType ||= entryType;
              return false;
            }
            return true;
          },
        });
        if (unsupportedEntryType) {
          throw new Error(
            `External archive contains unsupported entry type '${unsupportedEntryType}'.`,
          );
        }
      }

      // An archive may contain a root directory record with wider mode bits.
      await chmod(root, 0o700);
      await assertRegularSandboxTree(root);

      // The archive cannot choose the manifest used as createRequire's base.
      await writeFile(
        pkgFile,
        JSON.stringify(
          { name: `wharfie-sandbox-${key.slice(0, 16)}`, private: true },
          null,
          2,
        ),
        { mode: 0o600 },
      );
      await chmod(pkgFile, 0o600);

      if (generation !== sandboxCacheGeneration) {
        throw new SandboxPreparationInvalidatedError(
          'Sandbox preparation was invalidated by a cache clear.',
        );
      }

      sandboxes.set(key, sandbox);
      return sandbox;
    } catch (error) {
      detachSandbox(sandbox);
      await discardSandbox(sandbox);
      throw error;
    }
  })();

  sandboxPreparations.set(key, preparation);
  try {
    return await preparation;
  } finally {
    if (sandboxPreparations.get(key) === preparation) {
      sandboxPreparations.delete(key);
    }
  }
}

/**
 * Materialize an external bundle once so its bytes can be hashed and extracted
 * without consuming an iterable twice.
 * @param {Buffer | Uint8Array | Iterable<any> | AsyncIterable<any> | undefined} externalsTar - External bundle input.
 * @returns {Promise<Buffer | null>} - Materialized bundle bytes.
 */
async function materializeExternalBundle(externalsTar) {
  if (externalsTar === undefined || externalsTar === null) return null;
  if (Buffer.isBuffer(externalsTar) || externalsTar instanceof Uint8Array) {
    return Buffer.from(externalsTar);
  }

  const iterable = /** @type {any} */ (externalsTar);
  const isIterable =
    typeof iterable === 'object' &&
    (typeof iterable[Symbol.iterator] === 'function' ||
      typeof iterable[Symbol.asyncIterator] === 'function');
  if (!isIterable) {
    throw new TypeError(
      'externalsTar must be a Buffer, Uint8Array, or byte iterable.',
    );
  }

  return await streamToBuffer(Readable.from(iterable));
}

/**
 * @typedef ActivityAttemptSandboxOptions
 * @property {Buffer | Uint8Array | Iterable<any> | AsyncIterable<any>} [externalsTar] - Frozen external bundle bytes.
 * @property {string} [externalBundleDigest] - Expected external-bundle content digest.
 * @property {Object<string,string>} [env] - Fixed sandbox environment additions.
 * @property {string} entrypointSymbol - Fixed private protocol wrapper symbol.
 * @property {AbortSignal} [signal] - Optional host cancellation signal.
 * @property {(frame: Readonly<Record<string, any>>) => unknown | Promise<unknown>} [onComponentFrame] - Optional ordered host component-frame sink. Resolution acknowledges the frame.
 * @property {(request: Readonly<Record<string, any>>, options: {signal: AbortSignal}) => unknown | Promise<unknown>} [handleEffect] - Optional trusted host managed-effect handler. Once dispatched it must eventually settle after signal abort; the attempt retains its lifetime until it does.
 * @property {BootedActivityWorker} [booted] - Worker started ahead of a durable claim. Consumed by this attempt.
 * @property {number} [bootTimeoutMs] - Maximum trusted-runner startup time when booting ahead of a claim.
 * @property {number} [readyTimeoutMs] - Maximum time to load the bundle and report readiness.
 * @property {number} [cancellationGraceMs] - Cooperative cancellation grace before worker termination.
 */

/**
 * @param {unknown} value - Candidate cancellation grace duration.
 * @returns {number} - Valid nonnegative finite grace duration.
 */
function validateActivityAttemptCancellationGrace(value) {
  const grace =
    value === undefined ? DEFAULT_ACTIVITY_CANCELLATION_GRACE_MS : value;
  if (
    typeof grace !== 'number' ||
    !Number.isSafeInteger(grace) ||
    grace < 0 ||
    grace > MAX_TIMER_DELAY_MS
  ) {
    throw new TypeError(
      `cancellationGraceMs must be a nonnegative safe integer no greater than ${MAX_TIMER_DELAY_MS}.`,
    );
  }
  return grace;
}

/**
 * @param {'bootTimeoutMs'|'readyTimeoutMs'} name - Startup phase being bounded.
 * @param {unknown} value - Candidate startup timeout duration.
 * @param {number} fallback - Default for this dispatch path and phase.
 * @returns {number} - Valid positive finite timeout.
 */
function validateActivityAttemptStartupTimeout(name, value, fallback) {
  const timeout = value === undefined ? fallback : value;
  if (
    typeof timeout !== 'number' ||
    !Number.isSafeInteger(timeout) ||
    timeout < 1 ||
    timeout > MAX_TIMER_DELAY_MS
  ) {
    throw new TypeError(
      `${name} must be a positive safe integer no greater than ${MAX_TIMER_DELAY_MS}.`,
    );
  }
  return timeout;
}

/**
 * Wait for the trusted runner without sending it application code.
 * @param {WorkerState} state - New one-shot worker.
 * @param {number} timeoutMs - Startup allowance.
 * @param {AbortSignal} [signal] - Host stop before any dispatch.
 */
async function waitForActivityRunner(state, timeoutMs, signal) {
  if (signal?.aborted) throw signal.reason;
  /** @type {(() => void) | undefined} */
  let stop;
  try {
    await waitForWorkerOperation(
      signal
        ? Promise.race([
            state.online,
            new Promise((_resolve, reject) => {
              stop = () => reject(signal.reason);
              signal.addEventListener('abort', stop, { once: true });
            }),
          ])
        : state.online,
      timeoutMs,
    );
  } finally {
    if (stop) signal?.removeEventListener('abort', stop);
  }
}

/**
 * Create the isolated sandbox and worker for one physical attempt. This does
 * not evaluate the bundle: extraction writes only its external package files,
 * and the worker has received nothing but the trusted runner's own source.
 * @param {string} name - Declared activity logical ID.
 * @param {string} codeString - Exact bundled activity source.
 * @param {Pick<ActivityAttemptSandboxOptions, 'externalsTar'|'externalBundleDigest'> & {beforeClaim?: boolean}} options - Frozen external bundle and whether worker startup can be retried.
 * @param {number} openedAt - Monotonic time for diagnostics.
 * @returns {Promise<{state: WorkerState, sandbox: Sandbox}>} - Idle worker holding one active execution.
 */
async function openActivityWorker(
  name,
  codeString,
  { externalsTar, externalBundleDigest: expectedDigest, beforeClaim },
  openedAt,
) {
  // A physical attempt gets an isolated sandbox/worker even for identical
  // bundle bytes. This makes host-enforced Worker.terminate() precisely scoped.
  const isolationId = randomUUID();
  let materializedExternals;
  let externalBundleDigest;
  try {
    materializedExternals = await materializeExternalBundle(externalsTar);
    externalBundleDigest = getExternalBundleDigest(materializedExternals);
    if (
      expectedDigest !== undefined &&
      expectedDigest !== externalBundleDigest
    ) {
      throw new Error(
        'External bundle digest does not match externalsTar bytes.',
      );
    }
  } catch (error) {
    throw recordTransportFailure(
      error instanceof Error
        ? error
        : new Error('Activity bundle preparation failed.', { cause: error }),
      'sandbox-setup-failed',
      { openedAt },
    );
  }
  for (;;) {
    /** @type {Sandbox} */
    let sandbox;
    try {
      sandbox = await ensureSandboxForName(
        name,
        codeString,
        materializedExternals,
        externalBundleDigest,
        { isolationId },
      );
    } catch (error) {
      if (error instanceof SandboxPreparationInvalidatedError) continue;
      throw recordTransportFailure(
        error instanceof Error
          ? error
          : new Error('Activity sandbox preparation failed.', { cause: error }),
        'sandbox-setup-failed',
        { openedAt },
      );
    }

    try {
      const state = ensureWorker(name, codeString, sandbox);
      if (!state) continue;
      state.activeExecutions += 1;
      return { state, sandbox };
    } catch (error) {
      const failure = recordTransportFailure(
        new Error('Activity worker startup failed.', { cause: error }),
        'worker-start-failed',
        { openedAt },
      );
      detachSandbox(sandbox);
      await discardSandbox(sandbox);
      if (beforeClaim) throw new ActivityWorkerStartError(failure);
      throw failure;
    }
  }
}

/**
 * Stop a worker that never received a bundle or scratch path.
 * @param {WorkerState} state - Unused worker.
 */
async function releaseActivityWorker(state) {
  state.activeExecutions -= 1;
  await terminateWorkerState(state, { force: true }).catch(() => {});
}

/**
 * @typedef BootedActivityWorker
 * @property {(name: string, codeString: string) => {state: WorkerState, sandbox: Sandbox} | null} take - Transfer the worker to one attempt, or null if no longer usable.
 * @property {() => Promise<void>} release - Stop the worker unless an attempt took it.
 */

/**
 * Start the worker for one attempt before the caller records that the attempt
 * exists. Only worker startup and interrupted waits are retryable. Leave
 * sandbox preparation failures to the ordinary recorded attempt.
 * @param {string} name - Declared activity logical ID.
 * @param {string} codeString - Exact bundled activity source.
 * @param {Pick<ActivityAttemptSandboxOptions, 'externalsTar'|'externalBundleDigest'|'signal'|'bootTimeoutMs'>} [options] - Startup inputs.
 * @returns {Promise<BootedActivityWorker>} - One unused worker.
 */
async function bootActivityWorker(name, codeString, options = {}) {
  const timeoutMs = validateActivityAttemptStartupTimeout(
    'bootTimeoutMs',
    options.bootTimeoutMs,
    WORKFLOW_WORKER_STARTUP_TIMEOUT_MS,
  );
  if (options.signal?.aborted) {
    throw new ActivityWorkerStartError(options.signal.reason);
  }
  const opened = await openActivityWorker(
    name,
    codeString,
    { ...options, beforeClaim: true },
    performance.now(),
  );
  try {
    await waitForActivityRunner(opened.state, timeoutMs, options.signal);
  } catch (cause) {
    await releaseActivityWorker(opened.state);
    throw new ActivityWorkerStartError(cause);
  }
  const activityKey = getActivityKey(name, codeString);
  let taken = false;
  return Object.freeze({
    take: (
      /** @type {string} */ takenName,
      /** @type {string} */ takenCode,
    ) => {
      if (taken || getActivityKey(takenName, takenCode) !== activityKey) {
        throw new Error('A booted activity worker belongs to one attempt.');
      }
      const { state } = opened;
      // Error detaches a worker immediately, even if exit is still pending.
      // Exit and explicit termination also remove it from the registry. A
      // closed coordinator must not send code to this worker either; opening
      // a replacement repeats that check. Leave an unused one to release().
      if (workers.get(state.key) !== state || state.guard?.signal.aborted) {
        return null;
      }
      taken = true;
      return opened;
    },
    release: async () => {
      if (taken) return;
      taken = true;
      await releaseActivityWorker(opened.state);
    },
  });
}

/**
 * Run exactly one private activity wrapper on a one-shot worker using framed
 * Activity Protocol messages. The host, not the bundle, owns the start frame,
 * transcript validator, cancellation watchdog, and returned evidence.
 * @param {string} name - Declared activity logical ID.
 * @param {string} codeString - Exact bundled activity source.
 * @param {unknown} startFrame - Candidate host-owned Activity Protocol start frame.
 * @param {ActivityAttemptSandboxOptions} options - Framed attempt options.
 * @returns {Promise<Record<string, any>>} - Host-collected raw evidence for final revalidation.
 */
async function runActivityAttemptInSandbox(
  name,
  codeString,
  startFrame,
  {
    externalsTar,
    externalBundleDigest,
    env = {},
    entrypointSymbol,
    signal,
    onComponentFrame,
    handleEffect,
    booted,
    readyTimeoutMs,
    cancellationGraceMs,
  } = /** @type {ActivityAttemptSandboxOptions} */ ({}),
) {
  if (typeof entrypointSymbol !== 'string' || entrypointSymbol.length === 0) {
    throw new TypeError(
      'Activity Protocol worker transport requires a nonempty entrypointSymbol.',
    );
  }
  if (
    signal !== undefined &&
    (!signal ||
      typeof signal !== 'object' ||
      typeof signal.addEventListener !== 'function' ||
      typeof signal.removeEventListener !== 'function')
  ) {
    throw new TypeError(
      'signal must be an AbortSignal with addEventListener and removeEventListener when provided.',
    );
  }
  if (handleEffect !== undefined && typeof handleEffect !== 'function') {
    throw new TypeError(
      'handleEffect must be a function when provided to the worker transport.',
    );
  }
  if (
    onComponentFrame !== undefined &&
    typeof onComponentFrame !== 'function'
  ) {
    throw new TypeError(
      'onComponentFrame must be a function when provided to the worker transport.',
    );
  }

  const grace = validateActivityAttemptCancellationGrace(cancellationGraceMs);
  const readyTimeout = validateActivityAttemptStartupTimeout(
    'readyTimeoutMs',
    readyTimeoutMs,
    booted
      ? WORKFLOW_WORKER_STARTUP_TIMEOUT_MS
      : DEFAULT_ACTIVITY_WORKER_READY_TIMEOUT_MS,
  );
  const transcript = new ActivityProtocolTranscriptValidator();
  const start = transcript.acceptHostFrame(startFrame);
  if (start.type !== 'start') {
    throw new TypeError(
      'Activity Protocol worker transport requires a start frame.',
    );
  }
  if (start.activityId !== name) {
    throw new TypeError(
      `Activity Protocol start selects '${start.activityId}', not '${name}'.`,
    );
  }

  const openedAt = performance.now();
  // A booted worker that exited while idle never received a bundle either.
  const { state, sandbox: sb } =
    booted?.take(name, codeString) ??
    (await openActivityWorker(
      name,
      codeString,
      { externalsTar, externalBundleDigest },
      openedAt,
    ));

  const id = nextId++;
  /** @type {PendingActivityAttempt | null} */
  let attempt = null;
  /** @type {unknown} */
  let failure;
  try {
    const transportAuth = randomUUID();
    const { port1, port2 } = new MessageChannel();
    return await new Promise((resolve, reject) => {
      attempt = {
        openedAt,
        resolve,
        reject,
        start,
        transcript,
        frames: [start],
        terminal: null,
        ready: false,
        startSent: false,
        finished: false,
        cancelRequested: false,
        pendingCancel: null,
        port: port1,
        transportAuth,
        nextHostControlSequence: 1,
        helperDelivery: null,
        native: null,
        onComponentFrame: onComponentFrame || null,
        pendingComponentDelivery: null,
        handleEffect: handleEffect || null,
        effectController: new AbortController(),
        effectRequests: new Map(),
        effectOperations: new Map(),
        pendingTerminal: null,
        effectHandlerFailed: false,
        closeRequested: false,
        deferredFailure: null,
        readyTimeoutMs: readyTimeout,
        readyTimer: null,
        cancellationGraceMs: grace,
        cancellationTimer: null,
        deadlineTimer: null,
        terminalTimer: null,
        removeAbortListener: null,
      };
      const pendingAttempt = attempt;
      state.activityAttempts.set(id, pendingAttempt);
      port1.on('message', (/** @type {unknown} */ msg) => {
        handleAuthenticatedActivityAttemptPortMessage(
          state,
          id,
          pendingAttempt,
          msg,
        );
      });
      port1.on('messageerror', () => {
        failActivityAttempt(
          state,
          id,
          new Error(
            'The private Activity Protocol port could not decode a message.',
          ),
          { category: 'protocol-invalid' },
        );
      });
      armActivityAttemptReadyWatchdog(state, id, pendingAttempt);
      armActivityAttemptDeadlineWatchdog(state, id, attempt);

      if (signal) {
        const onAbort = () => {
          requestActivityAttemptCancellation(
            state,
            id,
            serializeActivityAttemptError(signal.reason, 'cancel-requested'),
          );
        };
        signal.addEventListener('abort', onAbort, { once: true });
        attempt.removeAbortListener = () =>
          signal.removeEventListener('abort', onAbort);
        if (signal.aborted) onAbort();
      }

      try {
        state.bundleSent = true;
        state.worker.postMessage(
          {
            kind: 'activity-attempt-open',
            id,
            codeString: sb.codeString,
            entryFile: sb.entryFile,
            tmpRoot: sb.root,
            pkgFile: sb.pkgFile,
            env,
            entrypointSymbol,
            effectsAvailable: pendingAttempt.handleEffect !== null,
            transportPort: port2,
            transportAuth,
          },
          [port2],
        );
      } catch (cause) {
        try {
          port2.close();
        } catch {}
        const error = new Error(
          'Could not open framed activity attempt worker transport.',
        );
        /** @type {Error & {cause?: unknown}} */ (error).cause = cause;
        failActivityAttempt(state, id, error, {
          category: 'transport-open-failed',
        });
      }
    });
  } catch (error) {
    failure = attempt
      ? error
      : recordTransportFailure(
          new Error('Could not create the private activity channel.', {
            cause: error,
          }),
          'transport-open-failed',
          { openedAt },
        );
    throw failure;
  } finally {
    const pending = state.activityAttempts.get(id);
    if (pending) {
      state.activityAttempts.delete(id);
      cleanupPendingActivityAttempt(pending);
      closeActivityAttemptPort(pending);
    }
    state.activeExecutions -= 1;
    // Termination may already have been awaited by closeVerifiedActivityAttempt.
    // A second rejection of that promise must not erase the first failure site.
    const termination = terminateWorkerState(state, { force: true });
    if (failure === undefined) await termination;
    else
      await termination.catch((error) =>
        recordUnconfirmedTermination(
          failure,
          error instanceof WorkerOperationTimeout ? 'timeout' : 'failed',
        ),
      );
  }
}

/**
 * Terminate all workers, or only workers for one activity/bundle.
 * @param {string} [name] - Optional activity name.
 * @param {string} [codeString] - Optional exact bundle source.
 * @param {string} [externalBundleDigest] - Optional exact external bundle digest.
 * @returns {Promise<void>}
 */
async function destroyWorker(name, codeString, externalBundleDigest) {
  let states;
  if (
    typeof name === 'string' &&
    typeof codeString === 'string' &&
    typeof externalBundleDigest === 'string'
  ) {
    const state = workers.get(
      getBundleKey(getActivityKey(name, codeString), externalBundleDigest),
    );
    states = state ? [state] : [];
  } else if (typeof name === 'string' && typeof codeString === 'string') {
    const activityKey = getActivityKey(name, codeString);
    states = [...workers.values()].filter(
      (state) => state.activityKey === activityKey,
    );
  } else if (typeof name === 'string') {
    states = [...workers.values()].filter((state) => state.name === name);
  } else {
    states = [...workers.values()];
  }

  const force = typeof name !== 'string';
  await Promise.all(
    states.map((state) => terminateWorkerState(state, { force })),
  );
}

/**
 * Invalidate cached/preparing sandboxes, terminate their workers, and wait
 * for bounded disposal. A worker sent a bundle owns its root until exit.
 * @returns {Promise<void>}
 */
async function clearSandboxCache() {
  if (sandboxClearPromise) {
    await sandboxClearPromise;
    return;
  }

  const operation = (async () => {
    sandboxCacheGeneration += 1;
    const cachedSandboxes = [...sandboxes.values()];
    const preparations = [...sandboxPreparations.values()];
    sandboxes.clear();
    sandboxPreparations.clear();

    await destroyWorker();
    const preparedResults = await Promise.allSettled(preparations);
    for (const result of preparedResults) {
      if (result.status === 'fulfilled') {
        cachedSandboxes.push(result.value);
      }
    }

    await Promise.all([...new Set(cachedSandboxes)].map(discardSandbox));
  })();

  sandboxClearPromise = operation;
  try {
    await operation;
  } finally {
    if (sandboxClearPromise === operation) {
      sandboxClearPromise = null;
    }
  }
}

export default {
  bootActivityWorker,
  runActivityAttemptInSandbox,
  getExternalBundleDigest,
  _destroyWorker: destroyWorker,
  _clearSandboxCache: clearSandboxCache,
  _getOwnedSandboxRoots: () => [...ownedSandboxRoots].sort(),
};

// Only observations made by the host belong here. Never classify by parsing
// exception text, or copy fields supplied by a bundle into a durable reason.
const categories = /** @type {const} */ ([
  'sandbox-setup-failed',
  'worker-start-failed',
  'transport-open-failed',
  'ready-timeout',
  'start-delivery-failed',
  'cancel-delivery-failed',
  'worker-error',
  'worker-exit',
  'worker-terminated',
  'worker-termination-failed',
  'worker-termination-timeout',
  'helper-launch-failed',
  'helper-delivery-failed',
  'helper-termination-failed',
  'native-program-failed',
  'runner-failed',
  'protocol-invalid',
  'component-sink-failed',
  'effect-delivery-failed',
  'ack-failed',
  'deadline-exceeded',
  'cancellation-grace-timeout',
  'post-terminal-close-timeout',
  'cleanup-failed', // Earlier observations did not distinguish termination from removal.
]);

/**
 * @typedef {(typeof categories)[number]} TransportFailureCategory
 * @typedef {{openedAt: number, ready?: boolean, startSent?: boolean, terminal?: unknown, pendingTerminal?: unknown, finished?: boolean}} TransportObservations
 */

// Exception identity is local to the host. An authored error with a matching
// code/name or a diagnostic property cannot mint these observations.
/** @type {WeakMap<object, Readonly<Record<string, any>>>} */
const diagnostics = new WeakMap();

/**
 * Physical shutdown signal from the resident, distinct from an operator's
 * durable cancellation request. Only its identity crosses the diagnostic boundary.
 */
export class ResidentWorkerDrainExpired extends Error {
  /**
   * @param {string} runId - Active durable run.
   * @param {number} drainTimeoutMs - Resident drain allowance.
   */
  constructor(runId, drainTimeoutMs) {
    super(`Resident shutdown drain expired for durable run ${runId}.`);
    this.name = 'ResidentWorkerDrainExpired';
    this.code = 'resident-worker-drain-expired';
    this.details = { runId, drainTimeoutMs };
  }
}

/**
 * @param {TransportObservations} attempt - Current host observations.
 * @returns {string} - Last host phase reached.
 */
function transportStage(attempt) {
  if (attempt.ready === undefined) return 'setup';
  if (!attempt.ready) return 'startup';
  if (!attempt.startSent) return 'dispatch';
  if (attempt.finished) return 'cleanup';
  return attempt.terminal ? 'closing' : 'execution';
}

/**
 * Snapshot the first failure, even when settlement must await pending effects.
 * Sending a start frame does not establish receipt or execution by the handler.
 * @param {Error} error - Local exception, returned unchanged.
 * @param {TransportFailureCategory} category - Host failure site.
 * @param {TransportObservations} attempt - Host state at failure.
 * @param {number} [exitCode] - Observed worker exit, never a guessed status.
 * @returns {Error} - The original exception.
 */
export function recordTransportFailure(error, category, attempt, exitCode) {
  if (!diagnostics.has(error)) {
    diagnostics.set(
      error,
      Object.freeze({
        schemaVersion: 1,
        category,
        stage: transportStage(attempt),
        startFrame: attempt.startSent
          ? 'sent'
          : category === 'start-delivery-failed'
            ? 'unknown'
            : 'not-sent',
        terminalFrame: attempt.terminal
          ? 'accepted'
          : attempt.pendingTerminal
            ? 'buffered'
            : 'none',
        elapsedMs: Math.max(
          0,
          Math.floor(performance.now() - attempt.openedAt),
        ),
        ...(exitCode === undefined
          ? {}
          : { exitClass: exitCode === 0 ? 'zero' : 'nonzero' }),
      }),
    );
  }
  return error;
}

/**
 * Carry the host observation through the public exception boundary without
 * serializing, walking or consulting any exception properties.
 * @param {Error} wrapper - Host-created error.
 * @param {unknown} cause - Immediate local transport failure.
 */
export function inheritTransportDiagnostic(wrapper, cause) {
  const diagnostic = diagnostics.get(/** @type {object} */ (cause));
  if (diagnostic) diagnostics.set(wrapper, diagnostic);
}

/**
 * Keep a failed stop visible even when an earlier watchdog owns the failure.
 * @param {unknown} error - Original transport failure, prior to wrapping.
 * @param {'timeout'|'failed'} termination - Host observation at shutdown.
 */
export function recordUnconfirmedTermination(error, termination) {
  const key = /** @type {object} */ (error);
  const first = diagnostics.get(key);
  if (
    first &&
    first.category !== 'worker-termination-timeout' &&
    first.category !== 'worker-termination-failed'
  ) {
    diagnostics.set(key, Object.freeze({ ...first, termination }));
  }
}

/**
 * @param {unknown} error - Dispatch failure.
 * @returns {{diagnostic?: Readonly<Record<string, any>>}} - Optional reason fields.
 */
export function transportDiagnosticFields(error) {
  const diagnostic = diagnostics.get(/** @type {object} */ (error));
  return diagnostic ? { diagnostic } : {};
}

/**
 * Project only known scalars from a rebuilt record. The ledger also accepts
 * private, application-specific reasons and histories predating these fields.
 * @param {Record<string, any>} attempt - Verified physical attempt.
 * @returns {Record<string, any> | undefined} - Public diagnostic, never evidence.
 */
export function inspectTransportDiagnostic(attempt) {
  if (attempt.status !== 'ABANDONED' || attempt.startedAt === undefined) return;
  const reason = attempt.abandonment;
  const workflow =
    reason?.kind === 'resident-workflow-attempt-uncertain' &&
    reason.attemptId === attempt.attemptId;
  const unknownFrames = {
    schemaVersion: 1,
    startFrame: 'unknown',
    terminalFrame: 'unknown',
  };
  if (workflow && reason.phase === 'resident-restart-after-start') {
    return { ...unknownFrames, category: 'resident-restart-after-start' };
  }
  if (
    reason?.kind === 'operator-recovery-after-start' &&
    (reason.attemptId === attempt.attemptId ||
      // Compound stopped-effect settlement carries the attempt identity on
      // the containing event, not in its shared reason.
      (reason.attemptId === undefined &&
        reason.phase === 'after-runner-exclusion'))
  ) {
    return { ...unknownFrames, category: 'operator-recovery-after-start' };
  }
  if (workflow && reason.phase === 'shutdown-before-dispatch') {
    return {
      schemaVersion: 1,
      category: 'shutdown-before-dispatch',
      startFrame: 'not-sent',
      terminalFrame: 'none',
    };
  }
  const drained = workflow && reason.interruption === 'resident-drain';
  if (drained && reason.phase === 'terminal-commit') {
    // A rejected commit is not proof of any particular transport transcript.
    return {
      ...unknownFrames,
      category: 'terminal-commit-failed',
      interruption: 'resident-drain',
    };
  }
  if (
    !(workflow && reason.phase === 'physical-dispatch') &&
    !(
      reason?.kind === 'local-attempt-uncertain' &&
      reason.phase === 'runtime-dispatch'
    )
  ) {
    return;
  }
  const interruption = drained ? { interruption: 'resident-drain' } : {};
  if (
    ![
      'activity-attempt-transport-failed',
      'activity-attempt-evidence-invalid',
    ].includes(reason.error?.code)
  ) {
    if (drained)
      return { ...unknownFrames, category: 'resident-drain-expired' };
    return;
  }
  const value = reason.diagnostic;
  if (
    value?.schemaVersion !== 1 ||
    !categories.includes(value.category) ||
    ![
      'setup',
      'startup',
      'dispatch',
      'execution',
      'closing',
      'cleanup',
    ].includes(value.stage) ||
    !['not-sent', 'sent', 'unknown'].includes(value.startFrame) ||
    !['none', 'buffered', 'accepted'].includes(value.terminalFrame) ||
    !Number.isSafeInteger(value.elapsedMs) ||
    value.elapsedMs < 0 ||
    (value.termination !== undefined &&
      !['timeout', 'failed'].includes(value.termination)) ||
    (value.exitClass !== undefined &&
      !['zero', 'nonzero'].includes(value.exitClass))
  ) {
    return { ...unknownFrames, category: 'transport-unknown', ...interruption };
  }
  return {
    schemaVersion: 1,
    category: value.category,
    stage: value.stage,
    startFrame: value.startFrame,
    terminalFrame: value.terminalFrame,
    elapsedMs: value.elapsedMs,
    ...interruption,
    ...(value.termination === undefined
      ? {}
      : { termination: value.termination }),
    ...(value.exitClass === undefined ? {} : { exitClass: value.exitClass }),
  };
}

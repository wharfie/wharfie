/**
 * Explain where recorded time went, using only facts the ledger already
 * retains. Durable times are wall clock and include any time the host slept.
 * Nothing here is evidence about external effects or permission to retry.
 * @typedef {'claimed'|'started'|'runner-startup'|'start-delivery'|'handler'|'closing'|'settled'|'unknown'} AttemptPhase
 * @typedef {'not-started'|'open'|'uncertain'|'verified'} AttemptOutcome
 * @typedef {{invocationId: string, attemptId: string, generation: number, runnableAt: number | null, claimedAt: number, startedAt: number | null, endedAt: number | null, queueMs: number | null, dispatchMs: number | null, attemptMs: number | null, lastPhase: AttemptPhase, startFrame: 'sent'|'not-sent'|'unknown', runnerMs: number | null, outcome: AttemptOutcome}} AttemptTiming
 * @typedef {{schemaVersion: 1, authority: 'none', scheduledAt: number | null, createdAt: number, admissionDelayMs: number | null, attempts: AttemptTiming[]}} RunTiming
 */

const VERIFIED = new Set(['COMPLETED', 'FAILED', 'CANCELLED']);

/** @type {Record<string, AttemptPhase>} */
const PHASE_BY_STAGE = {
  setup: 'runner-startup',
  startup: 'runner-startup',
  dispatch: 'start-delivery',
  execution: 'handler',
  closing: 'closing',
  cleanup: 'closing',
};

/**
 * @param {number | null | undefined} from - Earlier recorded time.
 * @param {number | null | undefined} to - Later recorded time.
 * @returns {number | null} - Duration, or unknown after a missing or moved clock.
 */
function duration(from, to) {
  return typeof from === 'number' && typeof to === 'number' && to >= from
    ? to - from
    : null;
}

/**
 * @param {Record<string, any>} attempt - Redacted attempt.
 * @returns {{lastPhase: AttemptPhase, startFrame: AttemptTiming['startFrame'], outcome: AttemptOutcome}} - Furthest host observation.
 */
function classify(attempt) {
  if (attempt.startedAt === undefined)
    return {
      lastPhase: 'claimed',
      startFrame: 'not-sent',
      outcome: 'not-started',
    };
  if (VERIFIED.has(attempt.status))
    return { lastPhase: 'settled', startFrame: 'sent', outcome: 'verified' };
  if (attempt.status !== 'ABANDONED')
    // The ledger does not record readiness while an attempt is running.
    return { lastPhase: 'started', startFrame: 'unknown', outcome: 'open' };
  const { diagnostic } = attempt;
  return {
    lastPhase:
      diagnostic?.category === 'shutdown-before-dispatch'
        ? 'start-delivery'
        : (PHASE_BY_STAGE[diagnostic?.stage] ?? 'unknown'),
    startFrame: diagnostic?.startFrame ?? 'unknown',
    // A bundle can run initializers before the host sends its start frame.
    // Even `not-sent` therefore says nothing about external effects.
    outcome: 'uncertain',
  };
}

/**
 * @param {Record<string, any>} view - Redacted `inspect` view.
 * @returns {RunTiming} - Separate admission, queue, dispatch and attempt times.
 */
export function describeRunTiming(view) {
  const { cause } = view.run.trigger;
  // A login-only occurrence has no due time, just the minute it was observed.
  const scheduledAt =
    cause && cause.loginMode !== 'only' ? (cause.scheduledAt ?? null) : null;
  const invocations = new Map(
    view.invocations.map((/** @type {Record<string, any>} */ invocation) => [
      invocation.invocationId,
      invocation,
    ]),
  );
  const previous = new Map();
  const attempts = [...view.attempts]
    .sort((left, right) => left.generation - right.generation)
    .map((attempt) => {
      const { invocationId, claimedAt } = attempt;
      const prior = previous.get(invocationId);
      previous.set(invocationId, attempt);
      // Only a claim released before its start makes work runnable again at a
      // recorded time. Any later generation followed operator intervention.
      const runnableAt =
        prior === undefined
          ? attempt.generation === 1
            ? (invocations.get(invocationId)?.createdAt ?? null)
            : null
          : prior.startedAt === undefined
            ? prior.updatedAt
            : null;
      const startedAt = attempt.startedAt ?? null;
      const { lastPhase, startFrame, outcome } = classify(attempt);
      const endedAt =
        outcome === 'open' || attempt.status === 'CLAIMED'
          ? null
          : attempt.updatedAt;
      return {
        invocationId,
        attemptId: attempt.attemptId,
        generation: attempt.generation,
        runnableAt,
        claimedAt,
        startedAt,
        endedAt,
        queueMs: duration(runnableAt, claimedAt),
        dispatchMs: duration(claimedAt, startedAt),
        // Includes runner startup, the handler and closing. A successful
        // attempt retains no separate time for the runner becoming ready.
        attemptMs: duration(startedAt, endedAt),
        lastPhase,
        startFrame,
        runnerMs: attempt.diagnostic?.elapsedMs ?? null,
        outcome,
      };
    });
  return {
    schemaVersion: 1,
    authority: 'none',
    scheduledAt,
    createdAt: view.run.createdAt,
    admissionDelayMs: duration(scheduledAt, view.run.createdAt),
    attempts,
  };
}

/**
 * @param {RunTiming} timing - Described run.
 * @returns {Record<string, any>[]} - Compact rows for human output.
 */
export function formatRunTimingRows(timing) {
  return timing.attempts.map((attempt) => ({
    attempt_id: attempt.attemptId,
    admission_delay_ms: timing.admissionDelayMs ?? '',
    queue_ms: attempt.queueMs ?? '',
    dispatch_ms: attempt.dispatchMs ?? '',
    attempt_ms: attempt.attemptMs ?? '',
    last_phase: attempt.lastPhase,
    start_frame: attempt.startFrame,
    outcome:
      attempt.outcome === 'uncertain'
        ? 'uncertain: check effects before any retry'
        : attempt.outcome,
  }));
}

/**
 * The service publishes STARTING once it holds the store and READY after its
 * endpoints are bound. Stopping replaces the READY time, so it is then unknown.
 * @param {Readonly<Record<string, any>> | null} service - Retained lifecycle.
 * @returns {{observedAt: number, startingAt: number | null, readyAt: number | null, startupMs: number | null}} - Resident startup, separate from any run.
 */
export function describeWorkerStartup(service) {
  const startingAt = service?.startedAt ?? null;
  const readyAt = service?.status === 'READY' ? service.updatedAt : null;
  return {
    observedAt: Date.now(),
    startingAt,
    readyAt,
    startupMs: duration(startingAt, readyAt),
  };
}

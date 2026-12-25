import { isDeepStrictEqual } from 'node:util';

/** Captured output must describe the present, not an earlier attempt. */
export const OBSERVATION_MAX_AGE_MS = 10 * 60_000;

/**
 * @typedef {Record<string, any>} Json
 * @typedef {{admissionVersion: number, pausedRevisionId: string, observedAt: number, startup: Json | null}} WorkerFacts
 */

/**
 * @param {unknown} observedAt - Epoch milliseconds.
 * @param {number} now - Review time.
 * @returns {boolean} - Whether the observation is recent and not in the future.
 */
export function isFresh(observedAt, now) {
  return (
    typeof observedAt === 'number' &&
    Number.isSafeInteger(observedAt) &&
    observedAt <= now &&
    now - observedAt <= OBSERVATION_MAX_AGE_MS
  );
}

/**
 * Accept added fields from another build, but none of the ones used here may
 * be absent or contradict the dated doctor report.
 * @param {Json} doctor - `doctor --json`.
 * @param {Json} admission - `admission status --json`.
 * @param {{appId: string, revisionId: string}} release - Inspecting build.
 * @param {number} now - Review time.
 * @returns {string | null} - Refusal, or null for usable evidence.
 */
function verifyObservations(doctor, admission, { appId, revisionId }, now) {
  const { recorded, work, admission: barrier } = doctor;
  const { quiescence, lifecycle } = admission;
  if (
    doctor.schemaVersion !== 1 ||
    doctor.kind !== 'wharfie.resident-health' ||
    doctor.controlStore !== 'present' ||
    typeof doctor.ownerProbe !== 'string' ||
    ![doctor, admission].every(
      (report) => report.appId === appId && report.revisionId === revisionId,
    ) ||
    ![recorded, work, barrier, quiescence].every(
      (value) => value && typeof value === 'object',
    ) ||
    ![doctor.schedules, admission.schedules, admission.resetSchedules].every(
      Array.isArray,
    ) ||
    !Number.isSafeInteger(admission.version)
  )
    return 'observation-invalid';
  if (!isFresh(doctor.observedAt, now)) return 'observation-stale';
  const bindings = (/** @type {Json[]} */ rows) =>
    rows.map(({ scheduleId, binding }) => [scheduleId, binding]);
  return barrier.version === admission.version &&
    barrier.state === admission.state &&
    barrier.pausedRevisionId === admission.pausedRevisionId &&
    recorded.lifecycle?.status === lifecycle?.status &&
    recorded.lifecycle?.revisionId === lifecycle?.revisionId &&
    work.nonterminal === quiescence.nonterminalRunCount &&
    work.scanned === quiescence.scannedRunCount &&
    isDeepStrictEqual(bindings(doctor.schedules), bindings(admission.schedules))
    ? null
    : 'observations-disagree';
}

/**
 * @param {Json[]} schedules - Doctor calendars, in canonical order.
 * @param {string[]} expected - Calendars sealed into the inspecting build.
 * @param {(row: Json) => boolean} owned - Expected owner of one calendar.
 * @returns {boolean} - Whether every calendar is present with that owner.
 */
function ownsCalendars(schedules, expected, owned) {
  return (
    isDeepStrictEqual(
      schedules.map(({ scheduleId }) => scheduleId).sort(),
      [...expected].sort(),
    ) && schedules.every((row) => row.overLimit === false && owned(row))
  );
}

/**
 * @param {{step: 'replace'|'handoff', doctor: Json, admission: Json, installed: import('./release.js').Release, candidate: import('./release.js').Release, resets: string[], previous?: Json, now: number}} input - Captured output and verified packages.
 * @returns {{facts: WorkerFacts, issues: string[]}} - Bound state and refusals.
 */
export function reviewWorker(input) {
  const { step, doctor, admission, installed, candidate, resets } = input;
  const inspecting = step === 'replace' ? installed : candidate;
  const facts = {
    admissionVersion: admission.version ?? null,
    pausedRevisionId: admission.pausedRevisionId ?? null,
    observedAt: doctor.observedAt ?? null,
    // Older releases cannot separate startup, so its absence is not a refusal.
    startup: admission.timing ?? null,
  };
  const refusal = verifyObservations(
    doctor,
    admission,
    {
      appId: inspecting.record.appId,
      revisionId: inspecting.revisionId,
    },
    input.now,
  );
  if (refusal) return { facts, issues: [refusal] };

  /** @type {string[]} */
  const issues = [];
  const { recorded, serving, work, schedules } = doctor;
  if (recorded.activation || admission.serviceDrain)
    issues.push('service-managed');
  if (
    admission.state !== 'CLOSED' ||
    admission.pausedRevisionId !== installed.revisionId
  )
    issues.push('admission-not-paused');
  if (work.nonterminal !== 0 || admission.quiescence.quiescent !== true)
    issues.push('work-outstanding');
  const calendars = Object.keys(inspecting.revision.contract.schedules ?? {});
  const paused = (/** @type {Json} */ row) =>
    row.cursorRevisionId === installed.revisionId;

  if (step === 'replace') {
    if (
      recorded.lifecycle?.status !== 'STOPPED' ||
      recorded.lifecycle.revisionId !== installed.revisionId ||
      recorded.coordinatorStatus !== 'RELEASED' ||
      doctor.ownerProbe !== 'none' ||
      serving !== null
    )
      issues.push('worker-not-stopped');
    if (
      !ownsCalendars(
        schedules,
        calendars,
        (row) => row.binding === 'current' && paused(row),
      )
    )
      issues.push('calendar-not-current');
    return { facts, issues };
  }

  if (
    doctor.readiness !== 'READY' ||
    doctor.ownerProbe !== 'responding' ||
    serving?.revisionId !== candidate.revisionId ||
    serving.activeWork !== null
  )
    issues.push('worker-not-ready');
  else if (serving.supervision !== 'attached')
    issues.push('supervisor-unconfirmed');
  if (
    input.previous &&
    (input.previous.admissionVersion !== admission.version ||
      input.previous.pausedRevisionId !== admission.pausedRevisionId)
  )
    issues.push('admission-changed');
  if (!isDeepStrictEqual(admission.resetSchedules, resets))
    issues.push('calendar-reset-mismatch');
  if (
    !ownsCalendars(schedules, calendars, (row) =>
      resets.includes(row.scheduleId)
        ? row.binding !== 'current'
        : row.binding === 'transferable' && paused(row),
    )
  )
    issues.push('calendar-not-transferable');
  return { facts, issues };
}

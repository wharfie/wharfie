import { isDeepStrictEqual } from 'node:util';
import { assertApplicationRevisionId } from '../../src/core/runtime/application-revision.js';

/** Captured output must describe the present, not an earlier attempt. */
export const OBSERVATION_MAX_AGE_MS = 10 * 60_000;

const SCHEDULE_BINDINGS = new Set([
  'current',
  'transferable',
  'different',
  'inactive',
]);
const TIMING_KEYS = new Set([
  'observedAt',
  'startingAt',
  'readyAt',
  'startupMs',
]);

/**
 * @typedef {Record<string, any>} Json
 * @typedef {{admissionVersion: number, pausedRevisionId: string | null, observedAt: number, startup: Json | null}} WorkerFacts
 */

/**
 * @param {unknown} value - Candidate JSON object.
 * @returns {value is Json} - Whether value is a non-array object.
 */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {unknown} value - Candidate nonnegative integer.
 * @returns {value is number} - Whether value is a nonnegative safe integer.
 */
function isNonnegativeInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * @param {unknown} value - Captured revision, or explicit absence.
 * @returns {boolean} - Whether the value can be included in redacted output.
 */
function isRevisionOrNull(value) {
  if (value === null) return true;
  try {
    assertApplicationRevisionId(value);
    return true;
  } catch {
    return false;
  }
}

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
 * @param {unknown} timing - Optional `admission status --timing` section.
 * @returns {boolean} - Whether the timing record has valid internal invariants.
 */
function isValidTiming(timing) {
  if (
    !isObject(timing) ||
    Object.keys(timing).length !== TIMING_KEYS.size ||
    Object.keys(timing).some((key) => !TIMING_KEYS.has(key)) ||
    !Number.isSafeInteger(timing.observedAt)
  )
    return false;
  const { observedAt, startingAt, readyAt, startupMs } = timing;
  if (
    (startingAt !== null && !isNonnegativeInteger(startingAt)) ||
    (readyAt !== null && !isNonnegativeInteger(readyAt)) ||
    (startupMs !== null && !isNonnegativeInteger(startupMs))
  )
    return false;
  if (startingAt !== null && startingAt > observedAt) return false;
  if (readyAt !== null && readyAt > observedAt) return false;
  if (startingAt !== null && readyAt !== null)
    return readyAt >= startingAt && startupMs === readyAt - startingAt;
  return startupMs === null;
}

/**
 * Accept added fields from another build, but none of the ones used here may
 * be absent or contradict the dated doctor report.
 * @param {Json} doctor - `doctor --json`.
 * @param {Json} admission - `admission status --json`.
 * @param {{appId: string, revisionId: string}} release - Inspecting build.
 * @param {number} now - Review time.
 * @param {Json | undefined} previous - Bound replace clearance for handoff.
 * @returns {string | null} - Refusal, or null for usable evidence.
 */
function verifyObservations(
  doctor,
  admission,
  { appId, revisionId },
  now,
  previous,
) {
  const { recorded, work, admission: barrier } = doctor;
  const { quiescence, lifecycle, timing } = admission;
  if (
    doctor.schemaVersion !== 1 ||
    doctor.kind !== 'wharfie.resident-health' ||
    doctor.controlStore !== 'present' ||
    typeof doctor.ownerProbe !== 'string' ||
    typeof doctor.readiness !== 'string' ||
    ![doctor, admission].every(
      (report) => report.appId === appId && report.revisionId === revisionId,
    ) ||
    ![recorded, work, barrier, quiescence].every(isObject) ||
    !Object.hasOwn(recorded, 'activation') ||
    !Object.hasOwn(recorded, 'lifecycle') ||
    !Object.hasOwn(admission, 'lifecycle') ||
    (recorded.lifecycle !== null &&
      (!isObject(recorded.lifecycle) ||
        ((Object.hasOwn(recorded.lifecycle, 'updatedAt') ||
          timing !== undefined) &&
          !isNonnegativeInteger(recorded.lifecycle.updatedAt)))) ||
    (lifecycle !== null && !isObject(lifecycle)) ||
    !isNonnegativeInteger(work.nonterminal) ||
    !isNonnegativeInteger(work.scanned) ||
    (Object.hasOwn(work, 'blocked') && !isNonnegativeInteger(work.blocked)) ||
    !isNonnegativeInteger(quiescence.nonterminalRunCount) ||
    !isNonnegativeInteger(quiescence.scannedRunCount) ||
    typeof quiescence.quiescent !== 'boolean' ||
    !isNonnegativeInteger(admission.version) ||
    typeof admission.state !== 'string' ||
    !isRevisionOrNull(barrier.pausedRevisionId) ||
    !isRevisionOrNull(admission.pausedRevisionId) ||
    (barrier.selectedRevisionId != null &&
      !isRevisionOrNull(barrier.selectedRevisionId)) ||
    (admission.selectedRevisionId != null &&
      !isRevisionOrNull(admission.selectedRevisionId)) ||
    ![doctor.schedules, admission.schedules, admission.resetSchedules].every(
      Array.isArray,
    ) ||
    doctor.schedules.some(
      (/** @type {unknown} */ row) =>
        !isObject(row) ||
        typeof row.scheduleId !== 'string' ||
        !SCHEDULE_BINDINGS.has(row.binding) ||
        typeof row.overLimit !== 'boolean' ||
        (row.cursorRevisionId !== null &&
          typeof row.cursorRevisionId !== 'string'),
    ) ||
    admission.schedules.some(
      (/** @type {unknown} */ row) =>
        !isObject(row) ||
        typeof row.scheduleId !== 'string' ||
        !SCHEDULE_BINDINGS.has(row.binding),
    ) ||
    admission.resetSchedules.some(
      (/** @type {unknown} */ id) => typeof id !== 'string',
    ) ||
    (timing !== undefined && !isValidTiming(timing))
  )
    return 'observation-invalid';
  if (
    !isFresh(doctor.observedAt, now) ||
    (recorded.lifecycle &&
      Object.hasOwn(recorded.lifecycle, 'updatedAt') &&
      recorded.lifecycle.updatedAt > doctor.observedAt) ||
    (timing !== undefined && !isFresh(timing.observedAt, now)) ||
    (previous &&
      (doctor.observedAt < previous.observedAt ||
        (timing !== undefined && timing.observedAt < previous.observedAt)))
  )
    return 'observation-stale';
  const bindings = (/** @type {Json[]} */ rows) =>
    rows.map(({ scheduleId, binding }) => [scheduleId, binding]);
  const schedulesAgree =
    isDeepStrictEqual(
      bindings(doctor.schedules),
      bindings(admission.schedules),
    ) &&
    doctor.schedules.every(
      (/** @type {Json} */ row, /** @type {number} */ i) => {
        const other = admission.schedules[i];
        return (
          (!Object.hasOwn(other, 'revisionId') ||
            other.revisionId === row.cursorRevisionId) &&
          (!Object.hasOwn(other, 'overLimit') ||
            other.overLimit === row.overLimit)
        );
      },
    );
  // When --timing is present, cross-check the lifecycle timestamps so a worker
  // restart between the two captures cannot pass on the same revision.
  const timingAgrees =
    timing === undefined
      ? true
      : lifecycle === null
        ? timing.startingAt === null && timing.readyAt === null
        : lifecycle.status === 'READY'
          ? timing.startingAt !== null &&
            timing.readyAt === recorded.lifecycle?.updatedAt
          : timing.readyAt === null &&
            timing.startingAt !== null &&
            timing.startingAt <= recorded.lifecycle?.updatedAt;
  return barrier.version === admission.version &&
    barrier.state === admission.state &&
    barrier.pausedRevisionId === admission.pausedRevisionId &&
    (barrier.selectedRevisionId ?? null) ===
      (admission.selectedRevisionId ?? null) &&
    (recorded.lifecycle === null) === (lifecycle === null) &&
    recorded.lifecycle?.status === lifecycle?.status &&
    recorded.lifecycle?.revisionId === lifecycle?.revisionId &&
    work.nonterminal === quiescence.nonterminalRunCount &&
    work.scanned === quiescence.scannedRunCount &&
    schedulesAgree &&
    timingAgrees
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
 * @param {{step: 'replace'|'handoff', storeBindingId: string | null, doctor: Json, admission: Json, installed: import('./release.js').Release, candidate: import('./release.js').Release, resets: string[], previous?: Json, now: number}} input - Launcher captures, physical store binding and verified packages.
 * @returns {{facts: WorkerFacts | null, issues: string[]}} - Bound state and refusals. Unusable output is never repeated.
 */
export function reviewWorker(input) {
  const { step, storeBindingId, installed, candidate, resets } = input;
  const captures = [input.doctor, input.admission];
  if (
    !storeBindingId ||
    captures.some(
      (capture) =>
        capture.storeBindingId !== storeBindingId ||
        !isObject(capture.report) ||
        !isNonnegativeInteger(capture.capturedAt),
    )
  )
    return { facts: null, issues: ['observation-invalid'] };
  if (
    captures.some(
      (capture) =>
        !isFresh(capture.capturedAt, input.now) ||
        (input.previous && capture.capturedAt < input.previous.observedAt),
    )
  )
    return { facts: null, issues: ['observation-stale'] };
  const doctor = input.doctor.report;
  const admission = input.admission.report;
  const inspecting = step === 'replace' ? installed : candidate;
  const refusal = verifyObservations(
    doctor,
    admission,
    {
      appId: inspecting.record.appId,
      revisionId: inspecting.revisionId,
    },
    input.now,
    input.previous,
  );
  if (refusal) return { facts: null, issues: [refusal] };
  const facts = {
    admissionVersion: admission.version,
    pausedRevisionId: admission.pausedRevisionId,
    // The launcher dates both reads, even on builds without --timing.
    observedAt: Math.min(
      doctor.observedAt,
      input.doctor.capturedAt,
      input.admission.capturedAt,
    ),
    // Older releases cannot separate startup, so its absence is not a refusal.
    startup: admission.timing ?? null,
  };

  /** @type {string[]} */
  const issues = [];
  const { recorded, serving, work, schedules } = doctor;
  if (recorded.activation || admission.serviceDrain)
    issues.push('service-managed');
  if (
    admission.state !== 'CLOSED' ||
    admission.pausedRevisionId !== installed.revisionId ||
    admission.selectedRevisionId !== null
  )
    issues.push('admission-not-paused');
  if (
    work.nonterminal !== 0 ||
    (work.blocked ?? 0) !== 0 ||
    admission.quiescence.quiescent !== true
  )
    issues.push('work-outstanding');
  const calendars = Object.keys(inspecting.revision.contract.schedules ?? {});
  const paused = (/** @type {Json} */ row) =>
    row.cursorRevisionId === installed.revisionId;

  if (step === 'replace') {
    // A candidate that never took over may have been the last to stop. The
    // pause and every cursor still belong to the installed release.
    if (
      doctor.readiness !== 'UNKNOWN' ||
      recorded.lifecycle?.status !== 'STOPPED' ||
      ![installed.revisionId, candidate.revisionId].includes(
        recorded.lifecycle.revisionId,
      ) ||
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
    recorded.lifecycle?.status !== 'READY' ||
    recorded.lifecycle.revisionId !== candidate.revisionId ||
    recorded.coordinatorStatus !== 'ACTIVE' ||
    !isObject(serving) ||
    serving.revisionId !== candidate.revisionId ||
    serving.foregroundRunId != null ||
    serving.activeWork !== null
  )
    issues.push('worker-not-ready');
  else if (serving.supervision !== 'attached')
    issues.push('supervisor-unconfirmed');
  if (
    input.previous &&
    (input.previous.worker.admissionVersion !== admission.version ||
      input.previous.worker.pausedRevisionId !== admission.pausedRevisionId)
  )
    issues.push('admission-changed');
  if (!isDeepStrictEqual(admission.resetSchedules, resets))
    issues.push('calendar-reset-mismatch');
  const installedSchedules = installed.revision.contract.schedules ?? {};
  // A reset replaces any retained cursor. A schedule the paused release owned
  // must still hold its cursor; an added schedule may retain this candidate's.
  if (
    !ownsCalendars(schedules, calendars, (row) =>
      resets.includes(row.scheduleId)
        ? Object.hasOwn(installedSchedules, row.scheduleId)
          ? row.binding === 'different' && paused(row)
          : row.binding !== 'transferable'
        : row.binding === 'transferable' && paused(row),
    )
  )
    issues.push('calendar-not-transferable');
  return { facts, issues };
}

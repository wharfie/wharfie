import { compareCanonicalStrings } from '../../contracts/canonical-order.js';
import {
  isFull,
  readWorkloadProgress,
  WORKLOAD_PROGRESS_MEMBER,
} from '../../contracts/workload-progress.js';
import { RunStatus } from './execution-ledger-contract.js';
import {
  createWorkflowPlanId,
  WORKFLOW_EXECUTION_PAYLOAD_SCHEMA_VERSION,
  WORKFLOW_PLAN_PAYLOAD_KIND,
} from './workflow-execution-contract.js';

/**
 * @typedef {import('../../contracts/workload-progress.js').WorkloadProgress} Progress
 * @typedef {{workloadId: string, scheduleId: string | null, workflowId: string | null, activityId: string, maxAgeMs: number}} Target
 * @typedef {'full'|'partial'|'unknown'|'failed'} Outcome
 * @typedef {{runId: string, startedAt: number, createdAt: number, finishedAt: number, outcome: Outcome, progress: Progress | null, reasonCodes: string[]}} Sample
 * @typedef {{target: Target, planId?: string, acceptsRunNow: boolean, latest?: Sample, full?: Sample}} History
 * @typedef {{appId: string, revisionId: string, histories: Map<string, History>}} WorkloadScan
 * @typedef {'current'|'stale'|'partial'|'failed'|'unknown'} WorkloadState
 * @typedef {Target & {state: WorkloadState, stale: boolean | null, reasonCodes: string[], counts: Progress['counts'] | null, checkedThrough: number | null, lastRunId: string | null, lastFinishedAt: number | null, lastFullSuccessAt: number | null, lastFullCheckedThrough: number | null}} WorkloadHealth
 */

/** @type {Outcome[]} */
const MILDEST_FIRST = ['full', 'partial', 'unknown', 'failed'];

/**
 * Bind declarations to this inspecting build. A run can match only through its
 * verified trigger and creation actor, never through a result, caller metadata
 * or schedule input.
 * @param {{appId: string, revisionId: string, manifest: Record<string, any>}} identity - Sealed execution.
 * @param {Readonly<import('../../execution/manifest-schedule-binding.js').ManifestScheduleBinding[]>} bindings - Exact calendars.
 * @returns {WorkloadScan | undefined} - Collector holding at most two samples per workload, or nothing when undeclared.
 */
export function createWorkloadScan({ appId, revisionId, manifest }, bindings) {
  if (!manifest.workloads) return undefined;
  /** @type {WorkloadScan['histories']} */
  const histories = new Map();
  for (const workloadId of Object.keys(manifest.workloads).sort(
    compareCanonicalStrings,
  )) {
    const { maxAgeMs, activity, schedule, workflow } =
      manifest.workloads[workloadId];
    const binding = bindings.find((row) => row.scheduleId === schedule);
    const workflowId = binding?.workflowId ?? workflow ?? null;
    const definition = workflowId && manifest.workflows[workflowId];
    histories.set(
      binding
        ? `schedule:${binding.definitionId}`
        : workflow
          ? `workflow:${workflow}`
          : `activity:${activity}`,
      {
        target: {
          workloadId,
          scheduleId: schedule ?? null,
          workflowId,
          activityId: activity ?? definition.steps.at(-1).activity,
          maxAgeMs,
        },
        acceptsRunNow: binding?.scheduleDefinition.overlap === 'coalesce',
        planId: definition
          ? createWorkflowPlanId({
              schemaVersion: WORKFLOW_EXECUTION_PAYLOAD_SCHEMA_VERSION,
              kind: WORKFLOW_PLAN_PAYLOAD_KIND,
              appId,
              revisionId,
              workflowId,
              definition,
            })
          : undefined,
      },
    );
  }
  return { appId, revisionId, histories };
}

/**
 * Order runs by when they started, not when they settled. A slow or later
 * reconciled run must not hide what a newer one found. Ties on start time keep
 * the worse outcome, then older verified coverage, so scan order never flips a
 * workload to current.
 * @param {Sample} sample - Candidate.
 * @param {Sample | undefined} prior - Current selection.
 * @returns {boolean} - Whether the candidate replaces it.
 */
function supersedes(sample, prior) {
  if (!prior) return true;
  return (
    (sample.startedAt - prior.startedAt ||
      sample.createdAt - prior.createdAt ||
      MILDEST_FIRST.indexOf(sample.outcome) -
        MILDEST_FIRST.indexOf(prior.outcome) ||
      (prior.progress?.checkedThrough ?? -1) -
        (sample.progress?.checkedThrough ?? -1) ||
      sample.finishedAt - prior.finishedAt ||
      compareCanonicalStrings(sample.runId, prior.runId)) > 0
  );
}

/**
 * @param {unknown} result - Verified result of the reporting activity.
 * @param {number} finishedAt - Ledger time of the completing event.
 * @returns {Pick<Sample, 'outcome'|'progress'|'reasonCodes'>} - Only closed public fields.
 */
function classifyResult(result, finishedAt) {
  const unknown = (/** @type {string} */ code) => ({
    outcome: /** @type {const} */ ('unknown'),
    progress: null,
    reasonCodes: [code],
  });
  if (
    !result ||
    typeof result !== 'object' ||
    !Object.hasOwn(result, WORKLOAD_PROGRESS_MEMBER)
  )
    return unknown('report-missing');
  const progress = readWorkloadProgress(
    /** @type {Record<string, unknown>} */ (result)[WORKLOAD_PROGRESS_MEMBER],
  );
  if (!progress) return unknown('report-invalid');
  // Nobody can have checked past the moment the run finished.
  if (progress.checkedThrough !== null && progress.checkedThrough > finishedAt)
    return unknown('report-in-future');
  return {
    outcome: isFull(progress) ? 'full' : 'partial',
    progress,
    reasonCodes: progress.reasonCodes,
  };
}

/**
 * Consider one run after its directory row, event fold and linked projections
 * agree. Use the event that ended the run: a rejected signal can move
 * run.updatedAt long afterwards.
 * @param {WorkloadScan} scan - Collector for the inspecting build.
 * @param {{run: Record<string, any>, events: Record<string, any>[], invocations: Map<string, Record<string, any>>}} state - Verified history.
 * @param {(invocation: Record<string, any>) => Promise<unknown>} readResult - Reads a completed invocation's result from evidence this fold verified.
 * @returns {Promise<void>}
 */
export async function observeWorkloadRun(scan, state, readResult) {
  const { runId, appId, revisionId, trigger, status, createdAt } = state.run;
  if (
    appId !== scan.appId ||
    revisionId !== scan.revisionId ||
    status === RunStatus.RUNNING ||
    status === RunStatus.BLOCKED
  )
    return;
  const { cause } = trigger;
  let history;
  if (trigger.kind === 'manual') {
    const [invocation] = state.invocations.values();
    history = scan.histories.get(`activity:${invocation?.activityId}`);
  } else if (trigger.kind === 'workflow') {
    if (cause) {
      history = scan.histories.get(`schedule:${cause.definitionId}`);
      if (history?.target.scheduleId !== cause.scheduleId) return;
    } else {
      // Off-calendar run-now has no occurrence. Only the verified creation
      // actor names its schedule. An untracked one is never a direct start.
      const creation = state.events[0];
      if (creation.type !== 'workflow-run-created') return;
      if (creation.actor.kind === 'resident-run-now') {
        history = scan.histories.get(`schedule:${creation.actor.id}`);
        if (!history?.acceptsRunNow) return;
      } else {
        history = scan.histories.get(`workflow:${trigger.workflowId}`);
      }
    }
    if (history?.target.workflowId !== trigger.workflowId) return;
  }
  if (!history || history.planId !== trigger.planId) return;
  const ended = state.events.find(
    (event) => event.payload.run.status === status,
  );
  if (!ended) throw new Error('Unverified workload completion.');

  /** @type {Pick<Sample, 'outcome'|'progress'|'reasonCodes'>} */
  let observed;
  if (status === RunStatus.COMPLETED) {
    const { invocation } = ended.payload;
    if (invocation?.activityId !== history.target.activityId)
      throw new Error('Unverified workload completion.');
    observed = classifyResult(await readResult(invocation), ended.observed_at);
  } else if (status === RunStatus.FAILED) {
    observed = {
      outcome: 'failed',
      progress: null,
      reasonCodes: ['run-failed'],
    };
  } else {
    observed = {
      outcome: 'unknown',
      progress: null,
      reasonCodes: [
        status === RunStatus.CANCELLED ? 'run-cancelled' : 'run-retired',
      ],
    };
  }
  /** @type {Sample} */
  const sample = {
    runId,
    // A login-only run is ordered by session admission, not the rounded
    // minute. A creation before that minute remains an implausible clock.
    startedAt:
      cause?.loginMode === 'only'
        ? Math.max(createdAt, cause.scheduledAt)
        : (cause?.scheduledAt ?? createdAt),
    createdAt,
    finishedAt: ended.observed_at,
    ...observed,
  };
  if (supersedes(sample, history.latest)) history.latest = sample;
  if (sample.outcome === 'full' && supersedes(sample, history.full))
    history.full = sample;
}

/**
 * A clock that moved backwards leaves runs that end in the future or before
 * they began. Their times can't be compared with anything.
 * @param {Sample | undefined} sample - Selected run.
 * @param {number} observedAt - The report's own observation time.
 * @returns {Sample | undefined} - The run, if its times are possible.
 */
function plausible(sample, observedAt) {
  return sample &&
    sample.finishedAt <= observedAt &&
    sample.finishedAt >= sample.createdAt &&
    sample.createdAt >= sample.startedAt
    ? sample
    : undefined;
}

/**
 * Freshness measures verified full coverage, never recent execution: neither a
 * partial run nor a failure can move it forward.
 * @param {WorkloadScan} scan - Collected runs.
 * @param {number} observedAt - The report's own observation time.
 * @returns {WorkloadHealth[]} - One redacted row per declaration, in ID order.
 */
export function summarizeWorkloads(scan, observedAt) {
  return Array.from(scan.histories.values(), ({ target, latest, full }) => {
    const seen = plausible(latest, observedAt);
    const success = plausible(full, observedAt);
    const lastFullCheckedThrough = success?.progress?.checkedThrough ?? null;
    const stale =
      lastFullCheckedThrough === null
        ? null
        : observedAt - lastFullCheckedThrough > target.maxAgeMs;
    /** @type {WorkloadState} */
    let state = 'unknown';
    if (seen?.outcome === 'full') state = stale ? 'stale' : 'current';
    else if (seen) state = seen.outcome;
    return {
      ...target,
      state,
      stale,
      reasonCodes:
        seen?.reasonCodes ??
        (latest ? ['clock-moved-back'] : ['no-finished-run']),
      counts: seen?.progress?.counts ?? null,
      checkedThrough: seen?.progress?.checkedThrough ?? null,
      lastRunId: latest?.runId ?? null,
      lastFinishedAt: seen?.finishedAt ?? null,
      lastFullSuccessAt: success?.finishedAt ?? null,
      lastFullCheckedThrough,
    };
  });
}

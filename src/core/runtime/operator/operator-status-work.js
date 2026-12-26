import {
  InvocationStatus,
  RunStatus,
} from '../../lib/ledger/execution-ledger-contract.js';
import { WorkflowCursorDisposition } from '../../lib/ledger/workflow-execution-contract.js';
import {
  LOCAL_APPLICATION_QUIESCENCE_BLOCKER_SAMPLE_LIMIT,
  LOCAL_APPLICATION_QUIESCENCE_PAGE_SIZE,
} from '../services/local-application-quiescence.js';

/**
 * @typedef {import('../../lib/db/tables/execution-ledger.js').ExecutionLedgerStore} Ledger
 * @typedef {'blocked'|'signal'|'timer'|'runnable'|'inProgress'} WorkState
 * @typedef {{runId: string, revisionId: string, kind: string, state: WorkState, stepId: string | null}} Blocker
 * @typedef {{scanned: number, nonterminal: number, blocked: number, waiting: {signal: number, timer: number}, runnable: number, inProgress: number, blockers: Blocker[], blockersTruncated: boolean}} WorkSummary
 */

/**
 * A RUNNING run may just be waiting. Use the verified current activation,
 * never a historical invocation, a ready-work locator or a process guess.
 * @param {Record<string, any>} view - Verified run.
 * @returns {WorkState} - Durable category.
 */
function classify(view) {
  if (view.run.status === RunStatus.BLOCKED) return 'blocked';
  const kind = view.run.trigger?.kind;
  if (kind === 'workflow') {
    const cursor = view.workflowCursor;
    if (!cursor) {
      throw new Error('Missing running workflow activation.');
    }
    switch (cursor.disposition) {
      case WorkflowCursorDisposition.SIGNAL_WAITING:
        return 'signal';
      case WorkflowCursorDisposition.TIMER_WAITING: {
        const timer = view.timers.find(
          (/** @type {Record<string, any>} */ item) =>
            item.timerId === cursor.timerId,
        );
        if (!timer) throw new Error('Unverified status timer.');
        // The dispatcher treats an elapsed timer as ready work. Reporting it
        // as still waiting would hide a run that only lacks a worker.
        return timer.dueAt <= Date.now() ? 'runnable' : 'timer';
      }
      case WorkflowCursorDisposition.ACTIVITY_RUNNABLE:
        return 'runnable';
      case WorkflowCursorDisposition.ACTIVITY_RUNNING:
        return 'inProgress';
      default:
        throw new Error('Unrecognized running workflow activation.');
    }
  }
  if (kind !== 'manual' && kind !== 'effect-successor') {
    throw new Error('Unrecognized running run kind.');
  }
  if (!Array.isArray(view.invocations) || view.invocations.length !== 1) {
    throw new Error('Unrecognized running invocation state.');
  }
  const [invocation] = view.invocations;
  if (invocation?.status === InvocationStatus.RUNNABLE) return 'runnable';
  if (invocation?.status === InvocationStatus.RUNNING) return 'inProgress';
  throw new Error('Unrecognized running invocation state.');
}

/**
 * Scan all revisions. Keep a bounded sample, preferring uncertainty and
 * signal waits even if many newer queued runs precede them in the directory.
 * @param {Pick<Ledger, 'listRuns'|'rebuildRun'> | null} ledger - Existing ledger, or confirmed absent.
 * @param {string} appId - Application scope.
 * @param {() => Promise<void>} [beforeNextPage] - May reject to abandon a long scan.
 * @param {import('../../lib/ledger/workload-health.js').WorkloadScan} [workloads] - Optional terminal progress projection.
 * @returns {Promise<WorkSummary>} - Redacted observations, not a quiescence proof.
 */
export async function summarizeOperatorWork(
  ledger,
  appId,
  beforeNextPage,
  workloads,
) {
  const counts = {
    blocked: 0,
    signal: 0,
    timer: 0,
    runnable: 0,
    inProgress: 0,
  };
  const priority = ['blocked', 'signal', 'timer', 'inProgress', 'runnable'];
  /** @type {Blocker[]} */
  const blockers = [];
  const seenRunIds = new Set();
  const seenCursors = new Set();
  let scanned = 0;
  let nonterminal = 0;
  let cursor;
  do {
    if (!ledger) break;
    const page = await ledger.listRuns(
      {
        appId,
        limit: LOCAL_APPLICATION_QUIESCENCE_PAGE_SIZE,
        ...(cursor === undefined ? {} : { cursor }),
      },
      workloads,
    );
    if (
      !page ||
      !Array.isArray(page.items) ||
      page.items.length > LOCAL_APPLICATION_QUIESCENCE_PAGE_SIZE
    ) {
      throw new Error('Unverified status run page.');
    }
    for (const item of page.items) {
      if (
        !item ||
        item.appId !== appId ||
        typeof item.runId !== 'string' ||
        seenRunIds.has(item.runId)
      ) {
        throw new Error('Unverified status run.');
      }
      seenRunIds.add(item.runId);
      scanned++;
      if (
        item.status !== RunStatus.RUNNING &&
        item.status !== RunStatus.BLOCKED
      )
        continue;
      const view = workloads
        ? await ledger.rebuildRun(item.runId, workloads)
        : await ledger.rebuildRun(item.runId);
      if (
        !view ||
        view.run.runId !== item.runId ||
        view.run.appId !== appId ||
        view.run.revisionId !== item.revisionId ||
        view.run.trigger?.kind !== item.kind
      ) {
        throw new Error('Unverified status run.');
      }
      // Work may have completed since listRuns verified its page.
      if (
        view.run.status !== RunStatus.RUNNING &&
        view.run.status !== RunStatus.BLOCKED
      )
        continue;
      const state = classify(view);
      counts[state]++;
      nonterminal++;
      blockers.push({
        runId: item.runId,
        revisionId: item.revisionId,
        kind: item.kind,
        state,
        stepId: view.workflowCursor?.stepId ?? null,
      });
      blockers.sort(
        (a, b) => priority.indexOf(a.state) - priority.indexOf(b.state),
      );
      if (blockers.length > LOCAL_APPLICATION_QUIESCENCE_BLOCKER_SAMPLE_LIMIT)
        blockers.pop();
    }
    if (page.nextCursor !== undefined) {
      if (
        page.items.length === 0 ||
        typeof page.nextCursor !== 'string' ||
        page.nextCursor.length === 0 ||
        seenCursors.has(page.nextCursor)
      ) {
        throw new Error('Unverified status run page.');
      }
      seenCursors.add(page.nextCursor);
      await beforeNextPage?.();
    }
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  return {
    scanned,
    nonterminal,
    blocked: counts.blocked,
    waiting: { signal: counts.signal, timer: counts.timer },
    runnable: counts.runnable,
    inProgress: counts.inProgress,
    blockers,
    blockersTruncated: nonterminal > blockers.length,
  };
}

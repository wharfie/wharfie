import { RunStatus } from '../../lib/ledger/execution-ledger-contract.js';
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
  const cursor = view.workflowCursor;
  if (cursor) {
    switch (cursor.disposition) {
      case WorkflowCursorDisposition.SIGNAL_WAITING:
        return 'signal';
      case WorkflowCursorDisposition.TIMER_WAITING:
        return 'timer';
      case WorkflowCursorDisposition.ACTIVITY_RUNNABLE:
        return 'runnable';
      case WorkflowCursorDisposition.ACTIVITY_RUNNING:
        return 'inProgress';
      default:
        throw new Error('Unrecognized running workflow activation.');
    }
  }
  return view.invocations.some(
    (/** @type {Record<string, any>} */ item) => item.status === 'RUNNABLE',
  )
    ? 'runnable'
    : 'inProgress';
}

/**
 * Scan all revisions. Keep a bounded sample, preferring uncertainty and
 * signal waits even if many newer queued runs precede them in the directory.
 * @param {Pick<Ledger, 'listRuns'|'rebuildRun'> | null} ledger - Existing ledger, or confirmed absent.
 * @param {string} appId - Application scope.
 * @returns {Promise<WorkSummary>} - Redacted observations, not a quiescence proof.
 */
export async function summarizeOperatorWork(ledger, appId) {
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
  let scanned = 0;
  let nonterminal = 0;
  let cursor;
  do {
    if (!ledger) break;
    const page = await ledger.listRuns({
      appId,
      limit: LOCAL_APPLICATION_QUIESCENCE_PAGE_SIZE,
      ...(cursor === undefined ? {} : { cursor }),
    });
    for (const item of page.items) {
      scanned++;
      if (
        item.status !== RunStatus.RUNNING &&
        item.status !== RunStatus.BLOCKED
      )
        continue;
      const view = await ledger.rebuildRun(item.runId);
      if (
        !view ||
        view.run.runId !== item.runId ||
        view.run.appId !== appId ||
        view.run.revisionId !== item.revisionId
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

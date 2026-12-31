import {
  AttemptStatus,
  ExecutionLedgerProjectionError,
  InvocationStatus,
  RunStatus,
  hasSameCanonicalJson,
} from '../records/execution-ledger-contract.js';
import {
  ExecutionLedgerReadyWorkKind,
  createExecutionLedgerReadyWorkRecord,
} from '../records/ready-work.js';
import { WorkflowCursorDisposition } from '../records/workflow-execution-contract.js';
import { WorkflowTimerStatus } from './snapshots.js';

/**
 * Locate the one physical attempt that keeps a RUNNING invocation
 * discoverable after a coordinator process dies. The ready-work projection
 * never creates authority; it names this already-folded attempt so a new
 * resident can enter the ordinary conservative recovery transition.
 * @param {Record<string, any> | null} state - Verified current fold.
 * @param {Record<string, any>} invocation - Exact invocation projection.
 * @returns {Record<string, any> | undefined} - Current recoverable attempt.
 */
export function getReadyWorkAttempt(state, invocation) {
  if (!state || invocation.status !== InvocationStatus.RUNNING) {
    return undefined;
  }
  const candidates = [...state.attempts.values()].filter(
    (candidate) =>
      candidate.invocationId === invocation.invocationId &&
      candidate.generation === invocation.generation &&
      [AttemptStatus.CLAIMED, AttemptStatus.STARTED].includes(candidate.status),
  );
  if (candidates.length !== 1) {
    throw new ExecutionLedgerProjectionError(
      state.run.runId,
      'running invocation lacks one ready-work attempt',
    );
  }
  return candidates[0];
}

/**
 * Derive the locator row implied by one authoritative lifecycle snapshot.
 * Manual work has no cursor coordinates; workflow activity work is bound to
 * the exact persisted continuation that selected its logical request.
 * @param {Record<string, any>} run - Run snapshot.
 * @param {Record<string, any>} invocation - Current invocation snapshot.
 * @param {Record<string, any> | undefined} attempt - Current physical attempt.
 * @param {Record<string, any> | undefined} workflowCursor - Current workflow cursor.
 * @returns {Record<string, any> | undefined} - Canonical storage row.
 */
export function createLifecycleReadyWorkRecord(
  run,
  invocation,
  attempt,
  workflowCursor = undefined,
) {
  if (
    !['manual', 'workflow'].includes(run.trigger?.kind) ||
    run.status !== RunStatus.RUNNING
  ) {
    return undefined;
  }
  if (
    invocation.runId !== run.runId ||
    invocation.appId !== run.appId ||
    invocation.revisionId !== run.revisionId
  ) {
    throw new ExecutionLedgerProjectionError(
      run.runId,
      'ready-work invocation scope mismatch',
    );
  }
  const isWorkflow = run.trigger.kind === 'workflow';
  const expectedWorkflowDisposition =
    invocation.status === InvocationStatus.RUNNABLE
      ? WorkflowCursorDisposition.ACTIVITY_RUNNABLE
      : invocation.status === InvocationStatus.RUNNING
        ? WorkflowCursorDisposition.ACTIVITY_RUNNING
        : undefined;
  if (
    isWorkflow
      ? !workflowCursor ||
        workflowCursor.runId !== run.runId ||
        workflowCursor.appId !== run.appId ||
        workflowCursor.revisionId !== run.revisionId ||
        workflowCursor.workflowId !== run.trigger.workflowId ||
        workflowCursor.planId !== run.trigger.planId ||
        workflowCursor.invocationId !== invocation.invocationId ||
        !expectedWorkflowDisposition ||
        workflowCursor.disposition !== expectedWorkflowDisposition ||
        !invocation.workflow ||
        !hasSameCanonicalJson(invocation.workflow, {
          workflowId: workflowCursor.workflowId,
          planId: workflowCursor.planId,
          continuationId: workflowCursor.continuationId,
          stepId: workflowCursor.stepId,
          stepIndex: workflowCursor.stepIndex,
        })
      : workflowCursor || invocation.workflow
  ) {
    throw new ExecutionLedgerProjectionError(
      run.runId,
      'ready-work workflow cursor mismatch',
    );
  }
  const common = {
    appId: run.appId,
    revisionId: run.revisionId,
    runId: run.runId,
    runVersion: run.version,
    lastSequence: run.lastSequence,
  };
  if (invocation.status === InvocationStatus.RUNNABLE) {
    return createExecutionLedgerReadyWorkRecord({
      ...common,
      kind: ExecutionLedgerReadyWorkKind.ACTIVITY,
      availableAt: invocation.updatedAt,
      invocationId: invocation.invocationId,
      generation: invocation.generation,
      ...(workflowCursor
        ? {
            cursorVersion: workflowCursor.version,
            continuationId: workflowCursor.continuationId,
            stepId: workflowCursor.stepId,
            stepIndex: workflowCursor.stepIndex,
          }
        : {}),
    });
  }
  if (invocation.status !== InvocationStatus.RUNNING) return undefined;
  if (
    !attempt ||
    attempt.invocationId !== invocation.invocationId ||
    attempt.generation !== invocation.generation ||
    ![AttemptStatus.CLAIMED, AttemptStatus.STARTED].includes(attempt.status)
  ) {
    throw new ExecutionLedgerProjectionError(
      run.runId,
      'ready-work recovery attempt mismatch',
    );
  }
  return createExecutionLedgerReadyWorkRecord({
    ...common,
    kind: ExecutionLedgerReadyWorkKind.RECOVERY,
    availableAt: attempt.updatedAt,
    invocationId: invocation.invocationId,
    attemptId: attempt.attemptId,
    generation: attempt.generation,
    ...(workflowCursor
      ? {
          cursorVersion: workflowCursor.version,
          continuationId: workflowCursor.continuationId,
          stepId: workflowCursor.stepId,
          stepIndex: workflowCursor.stepIndex,
        }
      : {}),
  });
}

/**
 * Derive the current workflow locator from the cursor's strict activation
 * union. Signal waits and terminal cursors deliberately have no row.
 * @param {Record<string, any>} run - Workflow run projection.
 * @param {Record<string, any>} cursor - Current workflow cursor.
 * @param {Record<string, any> | undefined} invocation - Current activity invocation.
 * @param {Record<string, any> | undefined} attempt - Current physical attempt.
 * @param {Record<string, any> | undefined} timer - Current timer projection.
 * @returns {Record<string, any> | undefined} - Canonical ready-work row.
 */
export function createWorkflowReadyWorkRecord(
  run,
  cursor,
  invocation,
  attempt,
  timer,
) {
  if (Object.prototype.hasOwnProperty.call(cursor, 'invocationId')) {
    if (!invocation || invocation.invocationId !== cursor.invocationId) {
      if (run.status === RunStatus.RUNNING) {
        throw new ExecutionLedgerProjectionError(
          run.runId,
          'workflow ready activity projection is unavailable',
        );
      }
      return undefined;
    }
    return createLifecycleReadyWorkRecord(run, invocation, attempt, cursor);
  }
  if (Object.prototype.hasOwnProperty.call(cursor, 'timerId')) {
    if (
      run.status !== RunStatus.RUNNING ||
      cursor.disposition !== WorkflowCursorDisposition.TIMER_WAITING
    ) {
      return undefined;
    }
    if (
      !timer ||
      timer.timerId !== cursor.timerId ||
      timer.status !== WorkflowTimerStatus.WAITING ||
      timer.runId !== run.runId ||
      timer.appId !== run.appId ||
      timer.revisionId !== run.revisionId ||
      timer.continuationId !== cursor.continuationId ||
      timer.stepId !== cursor.stepId ||
      timer.stepIndex !== cursor.stepIndex
    ) {
      throw new ExecutionLedgerProjectionError(
        run.runId,
        'workflow ready timer projection mismatch',
      );
    }
    return createExecutionLedgerReadyWorkRecord({
      appId: run.appId,
      revisionId: run.revisionId,
      runId: run.runId,
      kind: ExecutionLedgerReadyWorkKind.TIMER,
      availableAt: timer.dueAt,
      runVersion: run.version,
      lastSequence: run.lastSequence,
      cursorVersion: cursor.version,
      continuationId: cursor.continuationId,
      stepId: cursor.stepId,
      stepIndex: cursor.stepIndex,
      timerId: timer.timerId,
    });
  }
  if (
    run.status === RunStatus.RUNNING &&
    cursor.disposition !== WorkflowCursorDisposition.SIGNAL_WAITING
  ) {
    throw new ExecutionLedgerProjectionError(
      run.runId,
      'workflow signal activation has invalid cursor disposition',
    );
  }
  return undefined;
}

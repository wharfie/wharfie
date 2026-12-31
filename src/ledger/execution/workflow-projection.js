import {
  EXECUTION_LEDGER_SCHEMA_VERSION,
  ExecutionLedgerProjectionError,
  InvocationStatus,
  RunStatus,
  hasSameCanonicalJson,
} from '../records/execution-ledger-contract.js';
import { normalizeWorkflowActivityRequest } from '../records/workflow-execution-contract.js';
import {
  createWaitingWorkflowSignalSnapshot,
  createWaitingWorkflowTimerSnapshot,
} from './snapshots.js';

/**
 * Select the one exact prior output named by an activity input selector.
 * @param {Record<string, any>} step - Validated workflow activity step.
 * @param {Array<{binding: Record<string, any>, payload: Record<string, any>}>} outputs - Rehashed output prefix.
 * @param {string} label - Human-readable failure context.
 * @returns {{binding: Record<string, any>, payload: Record<string, any>} | undefined} - Exact selected output.
 */
export function selectWorkflowStepOutput(step, outputs, label) {
  if (step.kind !== 'activity' || step.input.kind !== 'step-output') {
    return undefined;
  }
  const selected = outputs.filter(
    ({ binding }) => binding.stepId === step.input.step,
  );
  if (selected.length !== 1) {
    throw new TypeError(
      `${label} cannot resolve the exact persisted output for step '${step.input.step}'.`,
    );
  }
  return selected[0];
}

/**
 * @param {Record<string, any>} materialized - Pure decision after a successful step.
 * @returns {string} - Aggregate state shared by commit and replay.
 */
export function workflowStepCompletionStatus(materialized) {
  if (materialized.failed) return RunStatus.FAILED;
  return materialized.completed ? RunStatus.COMPLETED : RunStatus.RUNNING;
}

/**
 * Verify exactly one materialized successor projection, or no projection for
 * a terminal workflow. Payload-backed activity requests are rehashed here.
 * @param {{materialized: Record<string, any>, nextInvocation?: Record<string, any>, nextTimer?: Record<string, any>, nextSignalWait?: Record<string, any>, run: Record<string, any>, cursor: Record<string, any>, sequence: number, observedAt: number, state: Record<string, any>, payloadReader: ReturnType<typeof import('./payloads.js').createLedgerPayloadReader>, label: string}} input - Successor verification inputs.
 * @returns {Promise<void>}
 */
export async function assertWorkflowSuccessorProjection(input) {
  const actualCount = [
    input.nextInvocation,
    input.nextTimer,
    input.nextSignalWait,
  ].filter(Boolean).length;
  if (input.materialized.completed || input.materialized.failed) {
    if (actualCount !== 0) {
      throw new ExecutionLedgerProjectionError(
        input.run.runId,
        `${input.label} terminal workflow retains a successor`,
      );
    }
    return;
  }
  if (actualCount !== 1) {
    throw new ExecutionLedgerProjectionError(
      input.run.runId,
      `${input.label} successor count`,
    );
  }
  if (input.materialized.nextActivity) {
    const activity = input.materialized.nextActivity;
    const next = input.nextInvocation;
    if (!next || input.nextTimer || input.nextSignalWait) {
      throw new ExecutionLedgerProjectionError(
        input.run.runId,
        `${input.label} activity successor is unavailable`,
      );
    }
    const request = normalizeWorkflowActivityRequest(
      await input.payloadReader.readActivityRequest(next.requestRef),
      `${input.label} activity request`,
    );
    const expected = {
      schemaVersion: EXECUTION_LEDGER_SCHEMA_VERSION,
      runId: input.run.runId,
      invocationId: activity.invocationId,
      appId: input.run.appId,
      revisionId: input.run.revisionId,
      activityId: activity.activityId,
      requestRef: next.requestRef,
      status: InvocationStatus.RUNNABLE,
      generation: 0,
      version: 1,
      lastSequence: input.sequence,
      createdAt: input.observedAt,
      updatedAt: input.observedAt,
      workflow: {
        workflowId: input.cursor.workflowId,
        planId: input.cursor.planId,
        continuationId: activity.continuationId,
        stepId: activity.stepId,
        stepIndex: activity.stepIndex,
      },
    };
    if (
      input.state.invocations.has(next.invocationId) ||
      !hasSameCanonicalJson(request, activity.activityRequest) ||
      !hasSameCanonicalJson(next, expected)
    ) {
      throw new ExecutionLedgerProjectionError(
        input.run.runId,
        `${input.label} activity successor mismatch`,
      );
    }
    return;
  }
  if (input.materialized.nextTimer) {
    const next = input.nextTimer;
    const expected = createWaitingWorkflowTimerSnapshot(
      input.run,
      input.cursor,
      input.materialized.nextTimer,
      input.sequence,
      input.observedAt,
    );
    if (
      !next ||
      input.nextInvocation ||
      input.nextSignalWait ||
      input.state.timers.has(next.timerId) ||
      !hasSameCanonicalJson(next, expected)
    ) {
      throw new ExecutionLedgerProjectionError(
        input.run.runId,
        `${input.label} timer successor mismatch`,
      );
    }
    return;
  }
  const descriptor = input.materialized.nextSignalWait;
  const next = input.nextSignalWait;
  const expected = descriptor
    ? createWaitingWorkflowSignalSnapshot(
        input.run,
        input.cursor,
        descriptor,
        input.sequence,
        input.observedAt,
      )
    : undefined;
  if (
    !descriptor ||
    !next ||
    input.nextInvocation ||
    input.nextTimer ||
    input.state.signalWaits.has(next.signalWaitId) ||
    !hasSameCanonicalJson(next, expected)
  ) {
    throw new ExecutionLedgerProjectionError(
      input.run.runId,
      `${input.label} signal-wait successor mismatch`,
    );
  }
}

import { RunStatus } from '../records/execution-ledger-contract.js';
import { WorkflowCursorDisposition } from '../records/workflow-execution-contract.js';
import { WorkflowSignalWaitStatus } from './snapshots.js';

/**
 * Classify a signal against one verified workflow head. The same derivation is
 * used both before append and while replaying the event chain so a validly
 * shaped rejection cannot contradict the durable cursor and plan.
 * @param {Record<string, any>} run - Current workflow run.
 * @param {Record<string, any>} cursor - Current workflow cursor.
 * @param {Record<string, any> | undefined} currentWait - Selected signal wait.
 * @param {Record<string, any>} planPayload - Rehashed workflow plan.
 * @param {string} signalId - Delivered logical signal identity.
 * @returns {{accepts: true} | {accepts: false, rejectionReason: 'early-signal' | 'unexpected-signal' | 'late-signal'}} - Exact durable classification.
 */
export function classifyWorkflowSignalDelivery(
  run,
  cursor,
  currentWait,
  planPayload,
  signalId,
) {
  const accepts =
    run.status === RunStatus.RUNNING &&
    cursor.disposition === WorkflowCursorDisposition.SIGNAL_WAITING &&
    currentWait?.status === WorkflowSignalWaitStatus.WAITING &&
    currentWait.signalId === signalId;
  if (accepts) return { accepts: true };

  const steps = /** @type {Record<string, any>[]} */ (
    planPayload.definition.steps
  );
  const declaredIndex = steps.findIndex(
    (step) => step.kind === 'signal' && step.id === signalId,
  );
  if (
    declaredIndex < 0 ||
    (cursor.disposition === WorkflowCursorDisposition.SIGNAL_WAITING &&
      currentWait?.signalId !== signalId)
  ) {
    return { accepts: false, rejectionReason: 'unexpected-signal' };
  }
  if (run.status !== RunStatus.RUNNING || declaredIndex <= cursor.stepIndex) {
    return { accepts: false, rejectionReason: 'late-signal' };
  }
  return { accepts: false, rejectionReason: 'early-signal' };
}

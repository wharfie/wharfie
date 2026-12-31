import { resolveManifestWorkflowStartBinding } from '../../execution/durable-workflow-host.js';
import { createWorkflowRunId } from '../../ledger/records/workflow-execution-contract.js';
import { startLocalDurableManifestWorkflow } from '../../service/resident-activity-worker.js';
import { createDurableWorkflowStartReceipt } from '../durable-operation-receipt.js';

/** @typedef {ReturnType<typeof import('../../execution/app-runs.js').resolveManifestActivityExecutionIdentity>} WorkflowIdentity */
/**
 * @typedef {(options: {execution: import('../../execution/app-runs.js').ManifestActivityExecution, workflowId: string, idempotencyKey: string, input: any, callerMetadata: Record<string, any>, actor?: {kind: string, id: string}}) => Promise<Readonly<Record<string, any>>> | Readonly<Record<string, any>>} DurableWorkflowStarter
 */

/**
 * Bind the receipt to the selected plan before admission. Foreground run
 * needs the run ID before invoking the application adapter.
 * @param {WorkflowIdentity} identity - Bound application.
 * @param {string} workflowId - Selected workflow.
 * @param {string} idempotencyKey - Stable admission identity.
 * @returns {{runId: string, appId: string, revisionId: string, workflowId: string, idempotencyKey: string, planId: string, definition: unknown}} - Exact receipt expectation.
 */
export function expectedWorkflowStart(identity, workflowId, idempotencyKey) {
  const workflow = resolveManifestWorkflowStartBinding({
    identity,
    workflowId,
  });
  const runId = createWorkflowRunId({ appId: identity.appId, idempotencyKey });
  return {
    runId,
    appId: identity.appId,
    revisionId: identity.revisionId,
    workflowId,
    idempotencyKey,
    planId: workflow.planId,
    definition: workflow.planPayload.definition,
  };
}

/**
 * Admit a named workflow and verify the redacted receipt against this revision.
 * @param {WorkflowIdentity} identity - Bound application.
 * @param {Parameters<DurableWorkflowStarter>[0]} request - Trusted admission request.
 * @param {DurableWorkflowStarter} [startWorkflow] - Local admission service.
 * @returns {Promise<Readonly<Record<string, any>>>} - Validated start receipt.
 */
export async function startWorkflowWithReceipt(
  identity,
  request,
  startWorkflow = startLocalDurableManifestWorkflow,
) {
  const { workflowId, idempotencyKey } = request;
  const expected = expectedWorkflowStart(identity, workflowId, idempotencyKey);
  const result = await startWorkflow(request);
  return createDurableWorkflowStartReceipt(result, expected);
}

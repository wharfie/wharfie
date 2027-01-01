import { RunStatus } from '../../ledger/execution-ledger.js';
import { cloneBoundedJsonObject } from '../../contracts/json-value.js';
import {
  resolveExecutionLedgerStoreConfiguration,
  withExecutionLedger,
} from '../../service/execution-ledger-store.js';
import {
  requireRunId,
  assertExpectedApp,
  inspectExecutionLedgerRun,
} from './inspection.js';
import {
  resolveRecoveryOperatorActor,
  withDirectOperatorMutationAuthority,
} from './mutation-authority.js';

/**
 * A local, source-free handoff. No owner routing, inferred head, or automatic
 * rebase: the exact reviewed decision must still match under exclusive ownership.
 * @param {{runId: string, decision: Record<string, any>, expectedAppId?: string, actor?: {kind: string, id: string}, configuration?: ReturnType<typeof resolveExecutionLedgerStoreConfiguration>}} options - Operator request.
 * @returns {Promise<{applied: boolean, view: Record<string, any>}>} - Verified post-decision state.
 */
export async function retireUnknownExecutionLedgerRun(options) {
  const configuration =
    options.configuration || resolveExecutionLedgerStoreConfiguration();
  if (configuration.adapterName !== 'lmdb') {
    throw new Error(
      'Workflow retirement requires exclusive local LMDB ownership.',
    );
  }
  const actor = resolveRecoveryOperatorActor(options.actor);
  const runId = requireRunId(options.runId, 'retire-unknown');
  const decision = cloneBoundedJsonObject(
    options.decision,
    4096,
    'retirement decision',
  );
  if (decision.runId !== runId) {
    throw new Error('Retirement decision does not match the requested run.');
  }
  const preflight = await inspectExecutionLedgerRun({
    runId,
    expectedAppId: options.expectedAppId,
    configuration,
  });
  if (!preflight || preflight.run.trigger.kind !== 'workflow') {
    throw new Error('Retirement requires an existing workflow run.');
  }
  return await withExecutionLedger(
    async (unboundLedger, context) =>
      await withDirectOperatorMutationAuthority({
        appId: preflight.run.appId,
        ledger: unboundLedger,
        context,
        handler: async (ledger) => {
          const result = await ledger.retireUnknownWorkflowActivity({
            actor,
            decision,
          });
          const view = await ledger.rebuildRun(runId);
          if (!view || view.run.status !== RunStatus.RETIRED_UNKNOWN) {
            throw new Error(
              'Retirement could not be verified. Reuse the same decision.',
            );
          }
          assertExpectedApp(view, preflight.run.appId);
          return { applied: result.applied, view };
        },
      }),
    { configuration },
  );
}

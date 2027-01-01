import { Command } from 'commander';
import {
  createExecutionLedgerEffectReconciliationOperatorView,
  formatExecutionLedgerOperatorRows,
} from '../execution-ledger-view.js';
import { requireRunId } from '../operations/inspection.js';
import {
  resolveEffectReconciliationId,
  resolveReconciliationReasonText,
} from '../operations/reconciliation-input.js';
import {
  requireEffectId,
  reconcileExecutionLedgerEffect,
} from '../operations/effect-reconciliation.js';

/**
 * @param {{reconciliationId: string, effectId: string, status: string, changed: boolean}} reconciliation - Safe effect reconciliation result.
 * @returns {string} - Human-readable destination-backed result.
 */
function effectReconciliationMessage(reconciliation) {
  if (reconciliation.changed) {
    return `Managed effect ${reconciliation.effectId} was durably reconciled as ${reconciliation.status} by ${reconciliation.reconciliationId}. The abandoned activity attempt remains blocked.`;
  }
  return `Managed-effect reconciliation ${reconciliation.reconciliationId} was already durable with status ${reconciliation.status}. The abandoned activity attempt remains blocked.`;
}

/**
 * Keep destination identifiers, physical store identity, retained evidence,
 * and private operator prose out of the public command failure channel. The
 * programmatic boundary still throws the original error to trusted callers.
 * @param {unknown} _error - Private reconciliation failure.
 * @returns {Error} - Stable public failure without private details.
 */
export function redactExecutionLedgerEffectReconciliationError(_error) {
  return new Error(
    'Managed-effect reconciliation could not report a safe result. No destination details are shown; retry with the same reconciliation ID after inspecting trusted local diagnostics.',
  );
}

/**
 * @param {import('./ports.js').LedgerCommandPorts & {requireLocalOwnership: boolean}} ports - Host bindings for reconcile-effect.
 * @returns {Command} - Fresh reconcile-effect command.
 */
export function createReconcileEffectCommand({
  output,
  resolveIdentity,
  requireLocalOwnership,
}) {
  return new Command('reconcile-effect')
    .description(
      'Resolve one uncertain managed effect from a permanent destination decision without loading app source',
    )
    .option('--run-id <runId>', 'Persisted execution-ledger run ID')
    .requiredOption(
      '--effect-id <effectId>',
      'Exact retained managed-effect ID within the run',
    )
    .requiredOption(
      '--reconciliation-id <reconciliationId>',
      'Required stable reconciliation ID; reuse it when retrying a lost response',
    )
    .option(
      '--confirm-runner-stopped',
      'Confirm that every prior runner for this run has stopped',
    )
    .option('--reason <text>', 'Optional private durable operator explanation')
    .option(
      '--json',
      'Write a redacted machine-readable effect reconciliation view',
    )
    .action(async (commandOptions) => {
      if (commandOptions.confirmRunnerStopped !== true) {
        output.failure(
          new Error(
            'reconcile-effect requires --confirm-runner-stopped before it can change durable state.',
          ),
        );
        process.exitCode = 1;
        return;
      }
      let runId;
      let effectId;
      let reconciliationId;
      let reasonText;
      try {
        runId = requireRunId(commandOptions.runId, 'reconcile-effect');
        effectId = requireEffectId(commandOptions.effectId);
        reconciliationId = resolveEffectReconciliationId(
          commandOptions.reconciliationId,
        );
        reasonText = resolveReconciliationReasonText(
          commandOptions.reason,
          'reconcile-effect',
        );
      } catch (error) {
        output.failure(error);
        process.exitCode = 1;
        return;
      }
      try {
        const identity = await resolveIdentity();
        const result = await reconcileExecutionLedgerEffect({
          runId,
          effectId,
          reconciliationId,
          ...(reasonText === undefined ? {} : { reason: reasonText }),
          expectedAppId: identity?.appId,
          requireLocalOwnership,
          ...(identity?.revisionId
            ? {
                actor: {
                  kind: 'packaged-operator',
                  id: identity.revisionId,
                },
              }
            : {}),
        });
        if (!result) {
          throw new Error(
            `No durable execution-ledger run exists; effect reconciliation refuses to create work: ${runId}`,
          );
        }
        if (commandOptions.json === true) {
          output.json(
            createExecutionLedgerEffectReconciliationOperatorView(
              result.reconciliation,
              result.view,
            ),
          );
          return;
        }
        output.table(formatExecutionLedgerOperatorRows(result.view));
        output.success(effectReconciliationMessage(result.reconciliation));
      } catch (error) {
        output.failure(redactExecutionLedgerEffectReconciliationError(error));
        process.exitCode = 1;
      }
    });
}

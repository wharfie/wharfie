import { Command } from 'commander';
import { resolveExecutionLedgerStoreConfiguration } from '../../service/execution-ledger-store.js';
import {
  createExecutionLedgerReconciliationOperatorView,
  formatExecutionLedgerOperatorRows,
} from '../execution-ledger-view.js';
import {
  requireRunId,
  inspectExecutionLedgerRun,
} from '../operations/inspection.js';
import {
  resolveReconciliationId,
  resolveReconciliationReasonText,
} from '../operations/reconciliation-input.js';
import { requireEvidenceFile } from '../reconciliation-evidence.js';
import { reconcileExecutionLedgerRun } from '../operations/run-reconciliation.js';

/**
 * @param {{reconciliationId?: string, changed: boolean}} reconciliation - Safe reconciliation result.
 * @returns {string} - Human-readable completed reconciliation message.
 */
function reconciliationMessage(reconciliation) {
  if (reconciliation.changed) {
    return `Reconciliation ${reconciliation.reconciliationId} was durably applied from verified evidence.`;
  }
  return `Reconciliation ${reconciliation.reconciliationId} was already durably applied.`;
}

/**
 * @param {import('./ports.js').LedgerCommandPorts & {requireLocalOwnership: boolean, readReconciliationEvidenceFile: (evidenceFile: string) => Promise<Record<string, any>>}} ports - Host bindings for reconcile.
 * @returns {Command} - Fresh reconcile command.
 */
export function createReconcileCommand({
  output,
  resolveIdentity,
  requireLocalOwnership,
  readReconciliationEvidenceFile,
}) {
  return new Command('reconcile')
    .description(
      'Resolve one blocked uncertain ledger run from a verified host transcript without loading app source',
    )
    .option('--run-id <runId>', 'Persisted execution-ledger run ID')
    .requiredOption(
      '--reconciliation-id <reconciliationId>',
      'Required stable reconciliation ID; reuse it when retrying a lost response',
    )
    .requiredOption(
      '--evidence-file <path>',
      'Required bounded JSON host transcript file; its contents are never echoed',
    )
    .option(
      '--confirm-runner-stopped',
      'Confirm that every prior runner for this run has stopped',
    )
    .option('--reason <text>', 'Optional private durable operator explanation')
    .option('--json', 'Write a redacted machine-readable reconciliation view')
    .action(async (commandOptions) => {
      try {
        const runId = requireRunId(commandOptions.runId, 'reconcile');
        if (commandOptions.confirmRunnerStopped !== true) {
          throw new Error(
            'reconcile requires --confirm-runner-stopped before it can change durable state.',
          );
        }
        const reconciliationId = resolveReconciliationId(
          commandOptions.reconciliationId,
        );
        const evidenceFile = requireEvidenceFile(commandOptions.evidenceFile);
        const reasonText = resolveReconciliationReasonText(
          commandOptions.reason,
        );
        const identity = await resolveIdentity();
        const configuration = resolveExecutionLedgerStoreConfiguration();

        // Establish exact existence and packaged app scope before opening a
        // potentially sensitive evidence file. `reconcileExecutionLedgerRun`
        // repeats this preflight before its mutation fence to close the race.
        const preflight = await inspectExecutionLedgerRun({
          runId,
          expectedAppId: identity?.appId,
          configuration,
        });
        if (!preflight) {
          throw new Error(
            `No durable execution-ledger run exists; reconciliation refuses to create work: ${runId}`,
          );
        }
        const evidence = await readReconciliationEvidenceFile(evidenceFile);
        const result = await reconcileExecutionLedgerRun({
          runId,
          reconciliationId,
          evidence,
          ...(reasonText === undefined ? {} : { reason: reasonText }),
          expectedAppId: identity?.appId,
          requireLocalOwnership,
          configuration,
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
            `No durable execution-ledger run exists; reconciliation refuses to create work: ${runId}`,
          );
        }
        if (commandOptions.json === true) {
          output.json(
            createExecutionLedgerReconciliationOperatorView(
              /** @type {{reconciliationId: string, changed: boolean}} */ (
                result.reconciliation
              ),
              result.view,
            ),
          );
          return;
        }
        output.table(formatExecutionLedgerOperatorRows(result.view));
        output.success(reconciliationMessage(result.reconciliation));
      } catch (error) {
        output.failure(error);
        process.exitCode = 1;
      }
    });
}

import { Command } from 'commander';
import {
  createExecutionLedgerRecoveryOperatorView,
  formatExecutionLedgerOperatorRows,
} from '../execution-ledger-view.js';
import { requireRunId } from '../operations/inspection.js';
import {
  MANAGED_EFFECT_SUCCESSOR_RECOVERY_ACTION,
  recoverExecutionLedgerRun,
} from '../operations/recovery.js';

/**
 * @param {string | Record<string, any>} action - Named recovery action or combined managed-effect recovery.
 * @returns {string} - Human-readable completed recovery message.
 */
function recoveryMessage(action) {
  if (typeof action === 'object' && Array.isArray(action?.managedEffects)) {
    const counts = action.managedEffects.reduce(
      (summary, effect) => {
        if (effect.action === 'cancelled-before-start') summary.cancelled += 1;
        if (effect.action === 'outcome-recovered') summary.recovered += 1;
        if (effect.action === 'outcome-uncertain') summary.uncertain += 1;
        return summary;
      },
      { cancelled: 0, recovered: 0, uncertain: 0 },
    );
    return `Settled ${action.managedEffects.length} managed effects atomically after runner exclusion (${counts.cancelled} cancelled before start, ${counts.recovered} recovered from permanent receipts, ${counts.uncertain} uncertain without receipts) and blocked the stopped attempt. No activity code was dispatched.`;
  }
  const recoveryAction =
    typeof action === 'object' && action ? action.action : action;
  if (recoveryAction === 'released-unstarted-claim') {
    return 'Released an unstarted claim. This command did not dispatch an activity.';
  }
  if (recoveryAction === 'marked-started-uncertain') {
    return 'Marked a begun attempt uncertain. This command did not dispatch an activity.';
  }
  if (recoveryAction === MANAGED_EFFECT_SUCCESSOR_RECOVERY_ACTION) {
    return 'Marked a started effect-only successor uncertain. This command did not dispatch the effect again; reconcile its destination before authorizing any later successor.';
  }
  return 'Verified durable recovery state. No recovery transition was needed.';
}

/**
 * @param {import('./ports.js').LedgerCommandPorts & {requireLocalOwnership: boolean}} ports - Host bindings for recover.
 * @returns {Command} - Fresh recover command.
 */
export function createRecoverCommand({
  output,
  resolveIdentity,
  requireLocalOwnership,
}) {
  return new Command('recover')
    .description('Reconcile one durable ledger run without loading app source')
    .option('--run-id <runId>', 'Persisted execution-ledger run ID')
    .option(
      '--confirm-runner-stopped',
      'Confirm that every prior runner for this run has stopped',
    )
    .option('--json', 'Write a redacted machine-readable recovery view')
    .action(async (commandOptions) => {
      try {
        const runId = requireRunId(commandOptions.runId, 'recover');
        if (commandOptions.confirmRunnerStopped !== true) {
          throw new Error(
            'recover requires --confirm-runner-stopped before it can change durable state.',
          );
        }
        const identity = await resolveIdentity();
        const result = await recoverExecutionLedgerRun({
          runId,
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
            `No durable execution-ledger run exists; recovery refuses to create work: ${runId}`,
          );
        }
        if (commandOptions.json === true) {
          output.json(
            createExecutionLedgerRecoveryOperatorView(
              /** @type {{action: string, changed: boolean}} */ (
                result.recovery
              ),
              result.view,
            ),
          );
          return;
        }
        output.table(formatExecutionLedgerOperatorRows(result.view));
        output.success(recoveryMessage(result.recovery));
      } catch (error) {
        output.failure(error);
        process.exitCode = 1;
      }
    });
}

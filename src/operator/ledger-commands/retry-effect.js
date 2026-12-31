import { Command } from 'commander';
import {
  createExecutionLedgerEffectSuccessorOperatorView,
  formatExecutionLedgerOperatorRows,
} from '../execution-ledger-view.js';
import { requireRunId } from '../operations/inspection.js';
import { resolveReconciliationReasonText } from '../operations/reconciliation-input.js';
import {
  requireSuccessorEffectId,
  requireSuccessorId,
  retryExecutionLedgerEffect,
} from '../operations/successor-retry.js';

/**
 * @param {{successorId: string, authorizationApplied: boolean, sourceEffectId: string, targetEffectId: string, targetDisposition: string}} successor - Safe successor result.
 * @returns {string} - Human-readable completed effect-only retry result.
 */
function effectSuccessorMessage(successor) {
  const authorization = successor.authorizationApplied
    ? `Managed effect ${successor.sourceEffectId} authorized successor ${successor.successorId}`
    : `Managed-effect successor ${successor.successorId} was already authorized`;
  return `${authorization}; framework-owned effect ${successor.targetEffectId} completed durably. The abandoned source activity remains blocked.`;
}

/**
 * Describe a safe non-completed target without implying that this command can
 * recover or redispatch a claimed successor attempt.
 * @param {{successorId: string, targetEffectId: string, targetDisposition: string}} successor - Safe successor result.
 * @param {Record<string, any>} targetView - Verified target run.
 * @returns {Error} - Public non-completed outcome.
 */
function effectSuccessorOutcomeError(successor, targetView) {
  if (successor.targetDisposition === 'failed') {
    return new Error(
      `Managed-effect successor ${successor.successorId} finished ${targetView.run.status}. Terminal details remain private durable evidence.`,
    );
  }
  if (successor.targetDisposition === 'blocked') {
    return new Error(
      `Managed-effect successor ${successor.successorId} is BLOCKED. This command did not recover or redispatch its uncertain target; inspect target run ${targetView.run.runId} before a separate recovery decision.`,
    );
  }
  return new Error(
    `Managed-effect successor ${successor.successorId} is already in progress. This command did not steal or recover target run ${targetView.run.runId}.`,
  );
}

/**
 * Keep source requests, destination identity, private reason prose, and both
 * attempts' fencing details out of the public retry failure channel.
 * @param {unknown} _error - Private successor failure.
 * @returns {Error} - Stable public failure.
 */
export function redactExecutionLedgerEffectSuccessorError(_error) {
  return new Error(
    'Managed-effect successor retry could not report a safe result. No request or destination details are shown; retry with the same successor ID after inspecting trusted local diagnostics.',
  );
}

/**
 * @param {import('./ports.js').LedgerCommandPorts & {retryEffect: typeof retryExecutionLedgerEffect}} ports - Host bindings for retry-effect.
 * @returns {Command} - Fresh retry-effect command.
 */
export function createRetryEffectCommand({
  output,
  resolveIdentity,
  retryEffect,
}) {
  return new Command('retry-effect')
    .description(
      'Run one fresh causally linked effect-only retry after a permanent not-applied decision',
    )
    .option('--run-id <runId>', 'Persisted source execution-ledger run ID')
    .requiredOption(
      '--effect-id <effectId>',
      'Exact not-applied source managed-effect ID',
    )
    .requiredOption(
      '--successor-id <successorId>',
      'Required stable successor ID; reuse it when retrying a lost response',
    )
    .option(
      '--confirm-runner-stopped',
      'Confirm that every prior runner for the source run has stopped',
    )
    .option('--reason <text>', 'Optional private durable operator explanation')
    .option(
      '--json',
      'Write a redacted machine-readable causal source/target view',
    )
    .action(async (commandOptions) => {
      if (commandOptions.confirmRunnerStopped !== true) {
        output.failure(
          new Error(
            'retry-effect requires --confirm-runner-stopped before it can authorize or execute new work.',
          ),
        );
        process.exitCode = 1;
        return;
      }
      let runId;
      let effectId;
      let successorId;
      let reasonText;
      try {
        runId = requireRunId(commandOptions.runId, 'retry-effect');
        effectId = requireSuccessorEffectId(commandOptions.effectId);
        successorId = requireSuccessorId(commandOptions.successorId);
        reasonText = resolveReconciliationReasonText(
          commandOptions.reason,
          'retry-effect',
        );
      } catch (error) {
        output.failure(error);
        process.exitCode = 1;
        return;
      }
      try {
        const identity = await resolveIdentity();
        const result = await retryEffect({
          runId,
          effectId,
          successorId,
          ...(reasonText === undefined ? {} : { reason: reasonText }),
          expectedAppId: identity?.appId,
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
            `No durable execution-ledger run exists; successor retry refuses to create work: ${runId}`,
          );
        }
        if (commandOptions.json === true) {
          output.json(
            createExecutionLedgerEffectSuccessorOperatorView(
              result.successor,
              result.sourceView,
              result.targetView,
            ),
          );
        } else {
          output.table([
            ...formatExecutionLedgerOperatorRows(result.sourceView).map(
              (row) => ({ role: 'source', ...row }),
            ),
            ...formatExecutionLedgerOperatorRows(result.targetView).map(
              (row) => ({
                role: 'target',
                ...row,
              }),
            ),
          ]);
        }
        if (result.successor.targetDisposition !== 'completed') {
          output.failure(
            effectSuccessorOutcomeError(result.successor, result.targetView),
          );
          process.exitCode = 1;
          return;
        }
        if (commandOptions.json !== true) {
          output.success(effectSuccessorMessage(result.successor));
        }
      } catch (error) {
        output.failure(redactExecutionLedgerEffectSuccessorError(error));
        process.exitCode = 1;
      }
    });
}

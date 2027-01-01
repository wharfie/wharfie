import { Command } from 'commander';
import { readOperatorJsonObjectFile } from '../../host/json/json-document-file.js';
import { normalizeWorkflowRetirement } from '../../ledger/execution-ledger.js';
import {
  createExecutionLedgerOperatorView,
  formatExecutionLedgerOperatorRows,
} from '../execution-ledger-view.js';
import { requireRunId } from '../operations/inspection.js';
import { retireUnknownExecutionLedgerRun } from '../operations/retirement.js';

/**
 * @param {import('./ports.js').LedgerCommandPorts} ports - Host bindings for retire-unknown.
 * @returns {Command} - Fresh retire-unknown command.
 */
export function createRetireUnknownCommand({ output, resolveIdentity }) {
  return new Command('retire-unknown')
    .description(
      'End scheduling for an uncertain workflow without declaring its outcome',
    )
    .option('--run-id <runId>', 'Exact inspected workflow run ID')
    .option('--decision-file <path>', 'Private JSON decision from the operator')
    .option(
      '--confirm-runner-stopped',
      'Confirm every prior runner has stopped',
    )
    .option(
      '--confirm-helpers-stopped',
      'Confirm all writing descendants have stopped',
    )
    .option(
      '--confirm-no-transcript',
      'Confirm no verified transcript is available',
    )
    .option('--json', 'Write a redacted machine-readable retirement view')
    .action(async (commandOptions) => {
      try {
        const runId = requireRunId(commandOptions.runId, 'retire-unknown');
        if (
          commandOptions.confirmRunnerStopped !== true ||
          commandOptions.confirmHelpersStopped !== true ||
          commandOptions.confirmNoTranscript !== true ||
          !commandOptions.decisionFile
        ) {
          throw new Error(
            'retire-unknown requires --decision-file, --confirm-runner-stopped, --confirm-helpers-stopped and --confirm-no-transcript.',
          );
        }
        const identity = await resolveIdentity();
        let decision;
        try {
          const record = await readOperatorJsonObjectFile(
            commandOptions.decisionFile,
            'retirement decision',
            { privateFile: true },
          );
          if (
            Object.keys(record).some((key) =>
              ['runnerStopped', 'helpersStopped', 'noTranscript'].includes(key),
            )
          ) {
            throw new Error(
              'Confirmations must be supplied on the command line.',
            );
          }
          decision = normalizeWorkflowRetirement({
            ...record,
            runnerStopped: true,
            helpersStopped: true,
            noTranscript: true,
          });
        } catch {
          throw new Error(
            'retire-unknown requires a private mode 0600 JSON decision file without confirmation flags.',
          );
        }
        const result = await retireUnknownExecutionLedgerRun({
          runId,
          decision,
          expectedAppId: identity?.appId,
          ...(identity?.revisionId
            ? { actor: { kind: 'packaged-operator', id: identity.revisionId } }
            : {}),
        });
        if (commandOptions.json === true) {
          output.json({
            applied: result.applied,
            view: createExecutionLedgerOperatorView(result.view),
          });
          return;
        }
        output.table(formatExecutionLedgerOperatorRows(result.view));
        output.success(
          'Scheduling retired. The physical outcome remains unknown.',
        );
      } catch (error) {
        output.failure(error);
        process.exitCode = 1;
      }
    });
}

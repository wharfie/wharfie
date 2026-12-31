import { Command } from 'commander';
import {
  createExecutionLedgerOperatorView,
  formatExecutionLedgerOperatorRows,
} from '../execution-ledger-view.js';
import { describeRunTiming, formatRunTimingRows } from '../execution-timing.js';
import {
  requireRunId,
  inspectExecutionLedgerRun,
} from '../operations/inspection.js';

/**
 * @param {import('./ports.js').LedgerCommandPorts} ports - Host bindings for inspect.
 * @returns {Command} - Fresh inspect command.
 */
export function createInspectCommand({ output, resolveIdentity }) {
  return new Command('inspect')
    .description('Inspect one verified durable ledger run by persisted run ID')
    .option('--run-id <runId>', 'Persisted execution-ledger run ID')
    .option('--timing', 'Separate queue, dispatch and execution time')
    .option('--json', 'Write a redacted machine-readable inspection view')
    .action(async (commandOptions) => {
      try {
        const runId = requireRunId(commandOptions.runId, 'inspect');
        const identity = await resolveIdentity();
        const view = await inspectExecutionLedgerRun({
          runId,
          expectedAppId: identity?.appId,
        });
        if (!view) {
          throw new Error(`No durable execution-ledger run exists: ${runId}`);
        }
        const report = createExecutionLedgerOperatorView(view);
        const timing = commandOptions.timing && describeRunTiming(report);
        if (commandOptions.json === true) {
          output.json(timing ? { ...report, timing } : report);
          return;
        }
        output.table(formatExecutionLedgerOperatorRows(view));
        if (timing) output.table(formatRunTimingRows(timing));
        output.success(
          `Verified durable run ${view.run.runId} with ${view.events.length} ledger events.`,
        );
      } catch (error) {
        output.failure(error);
        process.exitCode = 1;
      }
    });
}

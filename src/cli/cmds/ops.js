import { Command } from 'commander';

import { createCoordinatorAuthorityCommand } from '../../operator/coordinator-authority-command.js';
import { createDurableSubmitCommand } from '../../operator/durable-submit-command.js';
import { createDurableWorkerCommand } from '../../operator/durable-worker-command.js';
import { createDurableWorkflowSignalCommand } from '../../operator/durable-workflow-signal-command.js';
import { createDurableWorkflowStartCommand } from '../../operator/durable-workflow-start-command.js';
import { createExecutionLedgerActivityLogCommand } from '../../operator/execution-ledger-activity-log-command.js';
import { createExecutionLedgerOperatorCommands } from '../../operator/execution-ledger-operator.js';
import { createExecutionLedgerRunOutputCommand } from '../../operator/execution-ledger-run-output-command.js';
import { createLocalAdmissionCommand } from '../../operator/local-admission-command.js';
import { createOperatorStatusCommand } from '../../operator/operator-status-command.js';
import { createRunNowCommand } from '../../operator/run-now-command.js';
import {
  loadPreparedDurableCliModule,
  loadPreparedDurableExecution,
} from '../../packaging/revision/load-durable-execution.js';
import {
  displayFailure,
  displayInfo,
  displaySuccess,
} from '../output/basic.js';
import { createSourceExecutionLedgerHistoryCommand } from './ops_cmds/list.js';
import { createSourceDurableRunCommand } from './ops_cmds/run.js';

/**
 * Build one source durable-operations command group. Every invocation creates
 * new leaves because Commander reparents mutable command instances.
 * @returns {Command} - Fresh source operations command tree.
 */
export function createSourceOpsCommand() {
  const ledger = createExecutionLedgerOperatorCommands();
  const source = {
    loadExecution: loadPreparedDurableExecution,
    includeDirOption: true,
  };
  const output = { success: displaySuccess, failure: displayFailure };
  // Historical reads select the app explicitly, without executing authored code.
  const historical = { allowAppId: true };

  const ops = new Command('ops').description(
    'Durable execution-ledger operator commands',
  );
  for (const mode of /** @type {const} */ (['status', 'doctor'])) {
    ops.addCommand(
      Object.assign(createOperatorStatusCommand(source, mode), {
        skipPathSetup: true,
      }),
    );
  }
  return ops
    .addCommand(createSourceExecutionLedgerHistoryCommand())
    .addCommand(createExecutionLedgerActivityLogCommand(historical))
    .addCommand(createExecutionLedgerRunOutputCommand(historical))
    .addCommand(
      createCoordinatorAuthorityCommand({
        includeAppIdOption: true,
        resolveIdentity: ({ appId }) => ({ appId }),
      }),
    )
    .addCommand(ledger.inspectCommand)
    .addCommand(ledger.recoverCommand)
    .addCommand(ledger.retireUnknownCommand)
    .addCommand(ledger.reconcileCommand)
    .addCommand(ledger.reconcileEffectCommand)
    .addCommand(ledger.retryEffectCommand)
    .addCommand(ledger.cancelCommand)
    .addCommand(createDurableWorkflowSignalCommand({ output }))
    .addCommand(createSourceDurableRunCommand())
    .addCommand(createRunNowCommand(source))
    .addCommand(
      createDurableWorkflowStartCommand({
        ...source,
        loadCliModule: loadPreparedDurableCliModule,
        output,
      }),
    )
    .addCommand(createDurableSubmitCommand({ ...source, output }))
    .addCommand(createLocalAdmissionCommand(source))
    .addCommand(
      createDurableWorkerCommand({
        ...source,
        output: { ...output, info: displayInfo },
      }),
    );
}

import { Command } from 'commander';

import { createExecutionLedgerOperatorCommands } from '../../core/runtime/operator/execution-ledger-operator.js';
import { createLocalAdmissionCommand } from '../../core/runtime/operator/local-admission-command.js';
import { createOperatorStatusCommand } from '../../core/runtime/operator/operator-status-command.js';
import { createRunNowCommand } from '../../core/runtime/operator/run-now-command.js';
import { loadPreparedDurableExecution } from '../app/load-durable-execution.js';
import { createSourceCoordinatorAuthorityCommand } from './ops_cmds/coordinator.js';
import { createSourceExecutionLedgerHistoryCommand } from './ops_cmds/list.js';
import { createSourceExecutionLedgerActivityLogCommand } from './ops_cmds/logs.js';
import { createSourceExecutionLedgerRunOutputCommand } from './ops_cmds/output.js';
import { createSourceDurableRunCommand } from './ops_cmds/run.js';
import { createSourceDurableWorkflowSignalCommand } from './ops_cmds/signal.js';
import { createSourceDurableWorkflowStartCommand } from './ops_cmds/start.js';
import { createSourceDurableSubmitCommand } from './ops_cmds/submit.js';
import { createSourceDurableWorkerCommand } from './ops_cmds/worker.js';

/**
 * Build one source durable-operations command group. Every invocation creates
 * new leaves because Commander reparents mutable command instances.
 * @returns {Command} - Fresh source operations command tree.
 */
export function createSourceOpsCommand() {
  const {
    inspectCommand,
    recoverCommand,
    retireUnknownCommand,
    reconcileCommand,
    reconcileEffectCommand,
    retryEffectCommand,
    cancelCommand,
  } = createExecutionLedgerOperatorCommands();

  const ops = new Command('ops').description(
    'Durable execution-ledger operator commands',
  );
  for (const mode of /** @type {const} */ (['status', 'doctor'])) {
    ops.addCommand(
      Object.assign(
        createOperatorStatusCommand(
          {
            loadExecution: loadPreparedDurableExecution,
            includeDirOption: true,
          },
          mode,
        ),
        { skipPathSetup: true },
      ),
    );
  }
  return ops
    .addCommand(createSourceExecutionLedgerHistoryCommand())
    .addCommand(createSourceExecutionLedgerActivityLogCommand())
    .addCommand(createSourceExecutionLedgerRunOutputCommand())
    .addCommand(createSourceCoordinatorAuthorityCommand())
    .addCommand(inspectCommand)
    .addCommand(recoverCommand)
    .addCommand(retireUnknownCommand)
    .addCommand(reconcileCommand)
    .addCommand(reconcileEffectCommand)
    .addCommand(retryEffectCommand)
    .addCommand(cancelCommand)
    .addCommand(createSourceDurableWorkflowSignalCommand())
    .addCommand(createSourceDurableRunCommand())
    .addCommand(
      createRunNowCommand({
        loadExecution: loadPreparedDurableExecution,
        includeDirOption: true,
      }),
    )
    .addCommand(createSourceDurableWorkflowStartCommand())
    .addCommand(createSourceDurableSubmitCommand())
    .addCommand(
      createLocalAdmissionCommand({
        loadExecution: loadPreparedDurableExecution,
        includeDirOption: true,
      }),
    )
    .addCommand(createSourceDurableWorkerCommand());
}

import { Command } from 'commander';

import { createDurableRunCommand } from '../../operator/durable-run-command.js';
import { createDurableSubmitCommand } from '../../operator/durable-submit-command.js';
import { createDurableWorkerCommand } from '../../operator/durable-worker-command.js';
import { createDurableWorkflowRunCommand } from '../../operator/durable-workflow-run-command.js';
import { createDurableWorkflowSignalCommand } from '../../operator/durable-workflow-signal-command.js';
import { createDurableWorkflowStartCommand } from '../../operator/durable-workflow-start-command.js';
import { createExecutionLedgerActivityLogCommand } from '../../operator/execution-ledger-activity-log-command.js';
import { createExecutionLedgerHistoryCommand } from '../../operator/execution-ledger-history-command.js';
import { createExecutionLedgerOperatorCommands } from '../../operator/execution-ledger-operator.js';
import { createExecutionLedgerRunOutputCommand } from '../../operator/execution-ledger-run-output-command.js';
import { createLocalAdmissionCommand } from '../../operator/local-admission-command.js';
import { createRunNowCommand } from '../../operator/run-now-command.js';
import { createOperatorStatusCommand } from '../../operator/operator-status-command.js';
import { createSystemdUserServiceCommand } from '../../operator/systemd-user-service-command.js';
import { loadEmbeddedDurableExecution } from './lib/durable-execution.js';
import { readEmbeddedRevisionRuntimePair } from '../../host/embedded/revision-runtime-assets.js';
import { createPackagedCheckpointCommand } from './control_cmds/checkpoint.js';
import { createPackagedCoordinatorAuthorityCommand } from './control_cmds/coordinator.js';
import { createPackagedInputsCommand } from './control_cmds/inputs.js';
import { createPackagedManifestCommand } from './control_cmds/manifest.js';
import { createPackagedMetadataCommand } from './control_cmds/metadata.js';
import { createPackagedDeploymentCommand } from './control_cmds/deployment.js';

/**
 * @typedef PackagedHistoryOptions
 * @property {() => Promise<{appId: string, revisionId?: string}>} [resolveExpectedIdentity] - Verify the embedded identity on demand.
 * @property {(request: {appId: string, runId: string}) => unknown | Promise<unknown>} [readRunOutput] - Read one confirmed app-scoped snapshot.
 * @property {Partial<import('../../operator/execution-ledger-run-output-command.js').ExecutionLedgerRunOutputPort>} [runOutputOutput] - Sensitive output sink.
 */

/**
 * @typedef PackagedCoordinatorOptions
 * @property {typeof import('../../operator/coordinator-authority-command.js').inspectCoordinatorAuthority} [inspectCoordinatorAuthority] - Read current authority.
 * @property {typeof import('../../operator/coordinator-authority-command.js').takeoverCoordinatorAuthority} [takeoverCoordinatorAuthority] - Replace the inspected authority.
 * @property {typeof import('../../host/json/json-document-file.js').readOperatorJsonObjectFile} [readCoordinatorAuthorityInspectionFile] - Read bounded takeover evidence.
 * @property {Partial<import('../../operator/coordinator-authority-command.js').CoordinatorAuthorityCommandOutput>} [coordinatorAuthorityOutput] - Inspection and takeover output.
 */

/**
 * @typedef PackagedActivityOptions
 * @property {() => Promise<import('../../operator/durable-run-command.js').DurableRunExecutionHandle>} [loadDurableRunExecution] - Bind `activity run`.
 * @property {Partial<import('../../operator/durable-run-command.js').DurableRunCommandOutput>} [durableRunOutput] - Activity progress and receipt.
 * @property {typeof import('../../service/durable-activity-host.js').runLocalDurableManifestActivity} [runActivity] - Run one manual activity.
 * @property {() => Promise<import('../../operator/durable-submit-command.js').DurableSubmitExecutionHandle>} [loadDurableSubmitExecution] - Bind `submit`.
 * @property {Partial<import('../../operator/durable-submit-command.js').DurableSubmitCommandOutput>} [durableSubmitOutput] - Submission receipt.
 * @property {import('../../operator/durable-submit-command.js').ResidentActivitySubmit} [submitActivity] - Admit an activity for a resident.
 */

/**
 * @typedef PackagedWorkflowOptions
 * @property {() => Promise<import('../../operator/durable-workflow-run-command.js').DurableWorkflowRunExecutionHandle>} [loadDurableWorkflowRunExecution] - Override the start loader for foreground `run`.
 * @property {Partial<import('../../operator/durable-workflow-run-command.js').DurableWorkflowRunOutput>} [durableWorkflowRunOutput] - Named result and progress.
 * @property {import('../../operator/durable-workflow-run-command.js').DurableWorkflowForegroundWorker} [runForegroundWorker] - Drive only the selected run.
 * @property {(request: {appId: string, runId: string}) => unknown | Promise<unknown>} [readForegroundRunOutput] - Read the followed run's result.
 * @property {(request: {runId: string, expectedAppId: string}) => Record<string, any> | null | Promise<Record<string, any> | null>} [inspectForegroundRun] - Observe foreground progress.
 * @property {() => Promise<import('../../operator/durable-workflow-start-command.js').DurableWorkflowStartExecutionHandle>} [loadDurableWorkflowStartExecution] - Bind workflow admission.
 * @property {import('../../operator/durable-workflow-start-command.js').DurableWorkflowCliModuleLoader} [loadDeveloperCliModule] - Load the application argument adapter for the bound execution on demand.
 * @property {Partial<import('../../operator/durable-workflow-start-command.js').DurableWorkflowStartCommandOutput>} [durableWorkflowStartOutput] - Start receipt.
 * @property {import('../../operator/operations/workflow-start.js').DurableWorkflowStarter} [startWorkflow] - Admit the workflow.
 * @property {Partial<import('../../operator/durable-workflow-signal-command.js').DurableWorkflowSignalCommandOutput>} [durableWorkflowSignalOutput] - Delivery receipt.
 * @property {typeof import('../../operator/durable-workflow-signal-command.js').deliverLocalDurableWorkflowSignal} [deliverWorkflowSignal] - Deliver one workflow signal.
 */

/**
 * @typedef PackagedResidentOptions
 * @property {() => Promise<import('../../operator/durable-worker-command.js').DurableWorkerExecutionHandle>} [loadDurableWorkerExecution] - Bind resident operations and observations.
 * @property {Partial<import('../../operator/durable-worker-command.js').DurableWorkerCommandOutput>} [durableWorkerOutput] - Worker lifecycle output.
 * @property {import('../../operator/durable-worker-command.js').ResidentActivityWorkerRunner} [runResidentWorker] - Run the local resident.
 * @property {() => any | Promise<any>} [loadSystemdUserServiceOperator] - Load the service manager on demand.
 * @property {Partial<import('../../operator/systemd-user-service-command.js').SystemdUserServiceCommandOutput>} [systemdUserServiceOutput] - Installed service output.
 */

/** @typedef {PackagedHistoryOptions & PackagedCoordinatorOptions & PackagedActivityOptions & PackagedWorkflowOptions & PackagedResidentOptions & {processRef?: import('../../operator/durable-run-command.js').DurableRunProcess}} PackagedProgramOptions */

/**
 * Build a fresh packaged operator program. Identity is read lazily so help and
 * immutable metadata commands do not open application control state.
 * @param {PackagedProgramOptions} [options] - Packaged host bindings.
 * @returns {Command} - Packaged operator program.
 */
export function createProgram(options = {}) {
  const resolveExpectedIdentity =
    options.resolveExpectedIdentity ||
    (async () => {
      const pair = await readEmbeddedRevisionRuntimePair();
      return {
        appId: pair.runtime.appId,
        revisionId: pair.runtime.revisionId,
      };
    });
  const { processRef } = options;
  const ledger = createExecutionLedgerOperatorCommands({
    resolveExpectedIdentity,
    requireLocalOwnership: true,
  });

  // A confirmed read may target an older revision of this application.
  const resolveAppId = async () => (await resolveExpectedIdentity()).appId;
  const historical = { resolveAppId };
  const resident = {
    loadExecution:
      options.loadDurableWorkerExecution ?? loadEmbeddedDurableExecution,
    processRef,
  };
  const workflow = {
    loadExecution:
      options.loadDurableWorkflowStartExecution || loadEmbeddedDurableExecution,
    loadCliModule: options.loadDeveloperCliModule,
    startWorkflow: options.startWorkflow,
    processRef,
  };
  const activity = new Command('activity')
    .description('Expert durable activity commands')
    .addCommand(
      createDurableRunCommand({
        loadExecution:
          options.loadDurableRunExecution || loadEmbeddedDurableExecution,
        runActivity: options.runActivity,
        output: options.durableRunOutput,
        processRef,
      }),
    );

  return new Command()
    .name('wharfie')
    .description('Wharfie operator commands for this packaged application')
    .addCommand(createPackagedManifestCommand())
    .addCommand(createPackagedMetadataCommand())
    .addCommand(createPackagedInputsCommand())
    .addCommand(createOperatorStatusCommand(resident))
    .addCommand(createOperatorStatusCommand(resident, 'doctor'))
    .addCommand(
      createDurableWorkflowRunCommand({
        ...workflow,
        loadExecution:
          options.loadDurableWorkflowRunExecution || workflow.loadExecution,
        output: options.durableWorkflowRunOutput,
        runWorker: options.runForegroundWorker,
        readRunOutput: options.readForegroundRunOutput,
        inspectRun: options.inspectForegroundRun,
      }),
    )
    .addCommand(createRunNowCommand(resident))
    .addCommand(activity)
    .addCommand(
      createDurableWorkflowStartCommand({
        ...workflow,
        output: options.durableWorkflowStartOutput,
      }),
    )
    .addCommand(
      createDurableSubmitCommand({
        loadExecution:
          options.loadDurableSubmitExecution || loadEmbeddedDurableExecution,
        output: options.durableSubmitOutput,
        submit: options.submitActivity,
        processRef,
      }),
    )
    .addCommand(
      createDurableWorkerCommand({
        ...resident,
        output: options.durableWorkerOutput,
        runWorker: options.runResidentWorker,
      }),
    )
    .addCommand(createLocalAdmissionCommand(resident))
    .addCommand(
      createExecutionLedgerHistoryCommand({
        resolveIdentity: async () => ({ appId: await resolveAppId() }),
      }),
    )
    .addCommand(createExecutionLedgerActivityLogCommand(historical))
    .addCommand(
      createExecutionLedgerRunOutputCommand({
        ...historical,
        readOutput: options.readRunOutput,
        output: options.runOutputOutput,
      }),
    )
    .addCommand(
      createPackagedCheckpointCommand(
        'backup',
        resolveExpectedIdentity,
        processRef,
      ),
    )
    .addCommand(
      createPackagedCheckpointCommand(
        'restore',
        resolveExpectedIdentity,
        processRef,
      ),
    )
    .addCommand(
      createPackagedCoordinatorAuthorityCommand({
        resolveExpectedIdentity,
        inspectAuthority: options.inspectCoordinatorAuthority,
        takeoverAuthority: options.takeoverCoordinatorAuthority,
        readJsonObjectFile: options.readCoordinatorAuthorityInspectionFile,
        output: options.coordinatorAuthorityOutput,
        processRef,
      }),
    )
    .addCommand(ledger.inspectCommand)
    .addCommand(ledger.recoverCommand)
    .addCommand(ledger.retireUnknownCommand)
    .addCommand(ledger.reconcileCommand)
    .addCommand(ledger.reconcileEffectCommand)
    .addCommand(ledger.retryEffectCommand)
    .addCommand(ledger.cancelCommand)
    .addCommand(
      createDurableWorkflowSignalCommand({
        resolveExpectedIdentity,
        output: options.durableWorkflowSignalOutput,
        deliverSignal: options.deliverWorkflowSignal,
        processRef,
      }),
    )
    .addCommand(
      createSystemdUserServiceCommand({
        loadOperator: options.loadSystemdUserServiceOperator,
        output: options.systemdUserServiceOutput,
        processRef,
      }),
    )
    .addCommand(createPackagedDeploymentCommand({ processRef }));
}

/**
 * Run the deliberately small public operator surface embedded in an app SEA.
 * Runtime service bootstrap is selected through hidden environment state and
 * does not share this public argv namespace.
 * @param {string[]} [argv] - Node-style argv.
 * @param {{loadDeveloperCliModule?: () => Promise<Record<string, any> | null> | Record<string, any> | null, mcpCommand?: Command}} [options] - Packaged application seams.
 * @returns {Promise<void>} - Resolves when the command completes.
 */
async function entrypoint(argv = process.argv, options = {}) {
  const program = createProgram({
    loadDeveloperCliModule: options.loadDeveloperCliModule,
  });

  if (options.mcpCommand) program.addCommand(options.mcpCommand);
  if (!argv.slice(2).length) {
    program.outputHelp();
    return;
  }

  await program.parseAsync(argv);
}

export default entrypoint;

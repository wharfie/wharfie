import { Command } from 'commander';

import { createExecutionLedgerActivityLogCommand } from '../../operator/execution-ledger-activity-log-command.js';
import { createExecutionLedgerHistoryCommand } from '../../operator/execution-ledger-history-command.js';
import { createExecutionLedgerOperatorCommands } from '../../operator/execution-ledger-operator.js';
import { createExecutionLedgerRunOutputCommand } from '../../operator/execution-ledger-run-output-command.js';
import { createLocalAdmissionCommand } from '../../operator/local-admission-command.js';
import { createRunNowCommand } from '../../operator/run-now-command.js';
import { createOperatorStatusCommand } from '../../operator/operator-status-command.js';
import { loadEmbeddedDurableExecution } from './lib/durable-execution.js';
import { readEmbeddedRevisionRuntimePair } from '../../host/embedded/revision-runtime-assets.js';
import { createPackagedCheckpointCommand } from './control_cmds/checkpoint.js';
import { createPackagedCoordinatorAuthorityCommand } from './control_cmds/coordinator.js';
import { createPackagedDurableWorkflowRunCommand } from './control_cmds/foreground-run.js';
import { createPackagedInputsCommand } from './control_cmds/inputs.js';
import { createPackagedManifestCommand } from './control_cmds/manifest.js';
import { createPackagedMetadataCommand } from './control_cmds/metadata.js';
import { createPackagedDeploymentCommand } from './control_cmds/deployment.js';
import { createPackagedDurableRunCommand } from './control_cmds/run.js';
import { createPackagedSystemdUserServiceCommand } from './control_cmds/service.js';
import { createPackagedDurableWorkflowSignalCommand } from './control_cmds/signal.js';
import { createPackagedDurableWorkflowStartCommand } from './control_cmds/start.js';
import { createPackagedDurableSubmitCommand } from './control_cmds/submit.js';
import { createPackagedDurableWorkerCommand } from './control_cmds/worker.js';

/**
 * Build a fresh packaged operator program. Identity is read lazily so help and
 * immutable metadata commands do not open application control state.
 * @param {{resolveExpectedIdentity?: () => Promise<{appId: string, revisionId?: string}>, readRunOutput?: (request: {appId: string, runId: string}) => unknown | Promise<unknown>, runOutputOutput?: Partial<import('../../operator/execution-ledger-run-output-command.js').ExecutionLedgerRunOutputPort>, inspectCoordinatorAuthority?: typeof import('../../operator/coordinator-authority-command.js').inspectCoordinatorAuthority, takeoverCoordinatorAuthority?: typeof import('../../operator/coordinator-authority-command.js').takeoverCoordinatorAuthority, readCoordinatorAuthorityInspectionFile?: typeof import('../../host/json/json-document-file.js').readOperatorJsonObjectFile, coordinatorAuthorityOutput?: Partial<import('../../operator/coordinator-authority-command.js').CoordinatorAuthorityCommandOutput>, loadDurableRunExecution?: () => Promise<import('../../operator/durable-run-command.js').DurableRunExecutionHandle>, durableRunOutput?: Partial<import('../../operator/durable-run-command.js').DurableRunCommandOutput>, runActivity?: typeof import('../../service/durable-activity-host.js').runLocalDurableManifestActivity, loadDurableWorkflowRunExecution?: () => Promise<import('../../operator/durable-workflow-run-command.js').DurableWorkflowRunExecutionHandle>, durableWorkflowRunOutput?: Partial<import('../../operator/durable-workflow-run-command.js').DurableWorkflowRunOutput>, runForegroundWorker?: import('../../operator/durable-workflow-run-command.js').DurableWorkflowForegroundWorker, readForegroundRunOutput?: (request: {appId: string, runId: string}) => unknown | Promise<unknown>, inspectForegroundRun?: (request: {runId: string, expectedAppId: string}) => Record<string, any> | null | Promise<Record<string, any> | null>, loadDurableWorkflowStartExecution?: () => Promise<import('../../operator/durable-workflow-start-command.js').DurableWorkflowStartExecutionHandle>, loadDeveloperCliModule?: () => Promise<Record<string, any> | null> | Record<string, any> | null, durableWorkflowStartOutput?: Partial<import('../../operator/durable-workflow-start-command.js').DurableWorkflowStartCommandOutput>, startWorkflow?: import('../../operator/durable-workflow-start-command.js').DurableWorkflowStarter, durableWorkflowSignalOutput?: Partial<import('../../operator/durable-workflow-signal-command.js').DurableWorkflowSignalCommandOutput>, deliverWorkflowSignal?: typeof import('../../operator/durable-workflow-signal-command.js').deliverLocalDurableWorkflowSignal, loadDurableSubmitExecution?: () => Promise<import('../../operator/durable-submit-command.js').DurableSubmitExecutionHandle>, durableSubmitOutput?: Partial<import('../../operator/durable-submit-command.js').DurableSubmitCommandOutput>, submitActivity?: import('../../operator/durable-submit-command.js').ResidentActivitySubmit, loadDurableWorkerExecution?: () => Promise<import('../../operator/durable-worker-command.js').DurableWorkerExecutionHandle>, durableWorkerOutput?: Partial<import('../../operator/durable-worker-command.js').DurableWorkerCommandOutput>, runResidentWorker?: import('../../operator/durable-worker-command.js').ResidentActivityWorkerRunner, loadSystemdUserServiceOperator?: () => any | Promise<any>, systemdUserServiceOutput?: Partial<import('../../operator/systemd-user-service-command.js').SystemdUserServiceCommandOutput>, processRef?: import('../../operator/durable-run-command.js').DurableRunProcess}} [options] - Test or packaged identity and durable command providers.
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
  const {
    inspectCommand,
    recoverCommand,
    retireUnknownCommand,
    reconcileCommand,
    reconcileEffectCommand,
    retryEffectCommand,
    cancelCommand,
  } = createExecutionLedgerOperatorCommands({
    resolveExpectedIdentity,
    requireLocalOwnership: true,
  });
  const listCommand = createExecutionLedgerHistoryCommand({
    async resolveIdentity() {
      const identity = await resolveExpectedIdentity();
      return { appId: identity.appId };
    },
  });
  const logsCommand = createExecutionLedgerActivityLogCommand({
    async resolveAppId() {
      return (await resolveExpectedIdentity()).appId;
    },
  });
  const outputCommand = createExecutionLedgerRunOutputCommand({
    async resolveAppId() {
      return (await resolveExpectedIdentity()).appId;
    },
    ...(options.readRunOutput === undefined
      ? {}
      : { readOutput: options.readRunOutput }),
    ...(options.runOutputOutput === undefined
      ? {}
      : { output: options.runOutputOutput }),
  });
  const coordinatorCommand = createPackagedCoordinatorAuthorityCommand({
    resolveExpectedIdentity,
    ...(options.inspectCoordinatorAuthority === undefined
      ? {}
      : { inspectAuthority: options.inspectCoordinatorAuthority }),
    ...(options.takeoverCoordinatorAuthority === undefined
      ? {}
      : { takeoverAuthority: options.takeoverCoordinatorAuthority }),
    ...(options.readCoordinatorAuthorityInspectionFile === undefined
      ? {}
      : {
          readJsonObjectFile: options.readCoordinatorAuthorityInspectionFile,
        }),
    ...(options.coordinatorAuthorityOutput === undefined
      ? {}
      : { output: options.coordinatorAuthorityOutput }),
    ...(options.processRef === undefined
      ? {}
      : { processRef: options.processRef }),
  });
  const activityRunCommand = createPackagedDurableRunCommand({
    ...(options.loadDurableRunExecution === undefined
      ? {}
      : { loadExecution: options.loadDurableRunExecution }),
    ...(options.durableRunOutput === undefined
      ? {}
      : { output: options.durableRunOutput }),
    ...(options.runActivity === undefined
      ? {}
      : { runActivity: options.runActivity }),
    ...(options.processRef === undefined
      ? {}
      : { processRef: options.processRef }),
  });
  const activityCommand = new Command('activity')
    .description('Expert durable activity commands')
    .addCommand(activityRunCommand);
  const runCommand = createPackagedDurableWorkflowRunCommand({
    ...(options.loadDurableWorkflowRunExecution === undefined &&
    options.loadDurableWorkflowStartExecution === undefined
      ? {}
      : {
          loadExecution:
            options.loadDurableWorkflowRunExecution ||
            options.loadDurableWorkflowStartExecution,
        }),
    ...(options.loadDeveloperCliModule === undefined
      ? {}
      : { loadCliModule: options.loadDeveloperCliModule }),
    ...(options.durableWorkflowRunOutput === undefined
      ? {}
      : { output: options.durableWorkflowRunOutput }),
    ...(options.startWorkflow === undefined
      ? {}
      : { startWorkflow: options.startWorkflow }),
    ...(options.runForegroundWorker === undefined
      ? {}
      : { runWorker: options.runForegroundWorker }),
    ...(options.readForegroundRunOutput === undefined
      ? {}
      : { readRunOutput: options.readForegroundRunOutput }),
    ...(options.inspectForegroundRun === undefined
      ? {}
      : { inspectRun: options.inspectForegroundRun }),
    ...(options.processRef === undefined
      ? {}
      : { processRef: options.processRef }),
  });
  const submitCommand = createPackagedDurableSubmitCommand({
    ...(options.loadDurableSubmitExecution === undefined
      ? {}
      : { loadExecution: options.loadDurableSubmitExecution }),
    ...(options.durableSubmitOutput === undefined
      ? {}
      : { output: options.durableSubmitOutput }),
    ...(options.submitActivity === undefined
      ? {}
      : { submit: options.submitActivity }),
    ...(options.processRef === undefined
      ? {}
      : { processRef: options.processRef }),
  });
  const startCommand = createPackagedDurableWorkflowStartCommand({
    ...(options.loadDurableWorkflowStartExecution === undefined
      ? {}
      : { loadExecution: options.loadDurableWorkflowStartExecution }),
    ...(options.durableWorkflowStartOutput === undefined
      ? {}
      : { output: options.durableWorkflowStartOutput }),
    ...(options.loadDeveloperCliModule === undefined
      ? {}
      : { loadCliModule: options.loadDeveloperCliModule }),
    ...(options.startWorkflow === undefined
      ? {}
      : { startWorkflow: options.startWorkflow }),
    ...(options.processRef === undefined
      ? {}
      : { processRef: options.processRef }),
  });
  const workerCommand = createPackagedDurableWorkerCommand({
    ...(options.loadDurableWorkerExecution === undefined
      ? {}
      : { loadExecution: options.loadDurableWorkerExecution }),
    ...(options.durableWorkerOutput === undefined
      ? {}
      : { output: options.durableWorkerOutput }),
    ...(options.runResidentWorker === undefined
      ? {}
      : { runWorker: options.runResidentWorker }),
    ...(options.processRef === undefined
      ? {}
      : { processRef: options.processRef }),
  });
  const signalCommand = createPackagedDurableWorkflowSignalCommand({
    resolveExpectedIdentity,
    ...(options.durableWorkflowSignalOutput === undefined
      ? {}
      : { output: options.durableWorkflowSignalOutput }),
    ...(options.deliverWorkflowSignal === undefined
      ? {}
      : { deliverSignal: options.deliverWorkflowSignal }),
    ...(options.processRef === undefined
      ? {}
      : { processRef: options.processRef }),
  });
  const serviceCommand = createPackagedSystemdUserServiceCommand({
    ...(options.loadSystemdUserServiceOperator === undefined
      ? {}
      : { loadOperator: options.loadSystemdUserServiceOperator }),
    ...(options.systemdUserServiceOutput === undefined
      ? {}
      : { output: options.systemdUserServiceOutput }),
    ...(options.processRef === undefined
      ? {}
      : { processRef: options.processRef }),
  });
  const deploymentCommand = createPackagedDeploymentCommand({
    ...(options.processRef === undefined
      ? {}
      : { processRef: options.processRef }),
  });

  const observation = {
    loadExecution:
      options.loadDurableWorkerExecution ?? loadEmbeddedDurableExecution,
    processRef: options.processRef,
  };
  const program = new Command()
    .name('wharfie')
    .description('Wharfie operator commands for this packaged application')
    .addCommand(createPackagedManifestCommand())
    .addCommand(createPackagedMetadataCommand())
    .addCommand(createPackagedInputsCommand())
    .addCommand(createOperatorStatusCommand(observation))
    .addCommand(createOperatorStatusCommand(observation, 'doctor'))
    .addCommand(runCommand)
    .addCommand(createRunNowCommand(observation))
    .addCommand(activityCommand)
    .addCommand(startCommand)
    .addCommand(submitCommand)
    .addCommand(workerCommand)
    .addCommand(
      createLocalAdmissionCommand({
        loadExecution:
          options.loadDurableWorkerExecution ?? loadEmbeddedDurableExecution,
        processRef: options.processRef,
      }),
    )
    .addCommand(listCommand)
    .addCommand(logsCommand)
    .addCommand(outputCommand)
    .addCommand(
      createPackagedCheckpointCommand(
        'backup',
        resolveExpectedIdentity,
        options.processRef,
      ),
    )
    .addCommand(
      createPackagedCheckpointCommand(
        'restore',
        resolveExpectedIdentity,
        options.processRef,
      ),
    )
    .addCommand(coordinatorCommand)
    .addCommand(inspectCommand)
    .addCommand(recoverCommand)
    .addCommand(retireUnknownCommand)
    .addCommand(reconcileCommand)
    .addCommand(reconcileEffectCommand)
    .addCommand(retryEffectCommand)
    .addCommand(cancelCommand)
    .addCommand(signalCommand)
    .addCommand(serviceCommand)
    .addCommand(deploymentCommand);

  return program;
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
    ...(options.loadDeveloperCliModule === undefined
      ? {}
      : { loadDeveloperCliModule: options.loadDeveloperCliModule }),
  });

  if (options.mcpCommand) program.addCommand(options.mcpCommand);
  if (!argv.slice(2).length) {
    program.outputHelp();
    return;
  }

  await program.parseAsync(argv);
}

export default entrypoint;

import { randomUUID } from 'node:crypto';

import { Command } from 'commander';

import { parseLosslessJson } from '../execution/activities/native-json.js';

import { resolveManifestActivityExecutionIdentity } from '../execution/app-runs.js';
import { WORKFLOW_START_PAYLOAD_MAX_BYTES } from '../ledger/records/workflow-execution-contract.js';
import {
  cloneBoundedJsonObject,
  cloneBoundedJsonValue,
} from '../contracts/json-value.js';
import { startLocalDurableManifestWorkflow } from '../service/resident-activity-worker.js';
import { formatDurableWorkflowStartHumanRow } from './durable-operation-receipt.js';
import { startWorkflowWithReceipt } from './operations/workflow-start.js';
import { withOperatorStdoutReserved } from './reserved-stdout.js';
import { projectVerifiedDurableCliInput } from './workflow-cli-input.js';

export { projectVerifiedDurableCliInput };

/**
 * @typedef DurableWorkflowStartCommandOutput
 * @property {(value: Record<string, any>) => void} json - Write one redacted JSON receipt.
 * @property {(rows: Record<string, any>[]) => void} table - Write redacted table rows.
 * @property {(message: string) => void} success - Write accepted-run text.
 * @property {(error: unknown) => void} failure - Write a safe failure.
 */

/**
 * @typedef DurableWorkflowStartExecutionHandle
 * @property {import('../execution/app-runs.js').ManifestActivityExecution} execution - Prepared-source or embedded immutable execution descriptor.
 * @property {() => void | Promise<void>} [cleanup] - Release execution-scoped resources.
 */

/**
 * @typedef DurableWorkflowStartProcess
 * @property {() => string} [cwd] - Resolve the source CLI default directory.
 * @property {number | undefined} exitCode - Process exit status.
 */

/**
 * @typedef {(execution: import('../execution/app-runs.js').ManifestActivityExecution) => Promise<Record<string, any> | null> | Record<string, any> | null} DurableWorkflowCliModuleLoader
 */

/** @typedef {import('./operations/workflow-start.js').DurableWorkflowStarter} DurableWorkflowStarter */

/**
 * @param {Partial<DurableWorkflowStartCommandOutput> | undefined} provided - Optional host output hooks.
 * @returns {DurableWorkflowStartCommandOutput} - Complete output adapter.
 */
function resolveOutput(provided) {
  return {
    json:
      provided?.json ||
      ((value) => {
        console.log(JSON.stringify(value));
      }),
    table: provided?.table || ((rows) => console.table(rows)),
    success:
      provided?.success ||
      ((message) => {
        console.log('OK', message);
      }),
    failure:
      provided?.failure ||
      ((error) => {
        const message = error instanceof Error ? error.message : String(error);
        console.error(message);
      }),
  };
}

/**
 * @param {string | undefined} input - JSON option value.
 * @param {string} label - Human-readable option label.
 * @param {any} defaultValue - Value used for an absent or empty option.
 * @returns {any} - Parsed JSON value.
 */
function parseJsonInput(input, label, defaultValue) {
  if (typeof input !== 'string') return defaultValue;
  const trimmed = input.trim();
  return trimmed ? parseLosslessJson(trimmed, label) : defaultValue;
}

/**
 * @param {unknown} value - User-supplied idempotency identity.
 * @returns {string} - Stable or freshly generated request identity.
 */
function resolveIdempotencyKey(value) {
  if (value === undefined) return `manual-${randomUUID()}`;
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(
      '--idempotency-key must be a nonempty string when provided.',
    );
  }
  return value;
}

/**
 * Create the shared source or packaged workflow-start command. The loader is
 * the only host-specific seam; all mutation and response validation is shared.
 * @param {{loadExecution: (options: Record<string, any>) => Promise<DurableWorkflowStartExecutionHandle> | DurableWorkflowStartExecutionHandle, loadCliModule?: DurableWorkflowCliModuleLoader, includeDirOption?: boolean, output?: Partial<DurableWorkflowStartCommandOutput>, startWorkflow?: DurableWorkflowStarter, processRef?: DurableWorkflowStartProcess}} options - Host behavior.
 * @returns {Command} - Fresh workflow-start command.
 */
export function createDurableWorkflowStartCommand(options) {
  if (!options || typeof options.loadExecution !== 'function') {
    throw new TypeError(
      'createDurableWorkflowStartCommand requires loadExecution.',
    );
  }
  const includeDirOption = options.includeDirOption === true;
  const output = resolveOutput(options.output);
  const startWorkflow =
    options.startWorkflow || startLocalDurableManifestWorkflow;
  const processRef = options.processRef || process;
  const command = new Command('start').description(
    'Persist one durable app workflow for local resident execution',
  );
  command.argument(
    '[appArgs...]',
    'Application arguments for the declared durable CLI adapter',
  );
  if (includeDirOption) {
    const defaultDir =
      typeof processRef.cwd === 'function' ? processRef.cwd() : process.cwd();
    command.option(
      '--dir <dir>',
      'Directory containing wharfie.app.js or wharfie.app.json',
      defaultDir,
    );
  }
  command
    .option(
      '--workflow <workflowName>',
      'Expert override: workflow name (cannot be combined with app arguments)',
    )
    .option(
      '--idempotency-key <idempotencyKey>',
      'Stable retry identity; omit to create a new request',
    )
    .option(
      '--input <json>',
      'Expert override: workflow input JSON (cannot be combined with app arguments)',
    )
    .option('--caller-metadata <json>', 'Caller metadata JSON (default: {})')
    .option('--json', 'Write one stable redacted workflow-start receipt')
    .action(async (appArgs, commandOptions) => {
      /** @type {DurableWorkflowStartExecutionHandle | undefined} */
      let loaded;
      let actionFailed = false;
      /** @type {unknown} */
      let actionError;
      /** @type {Record<string, any> | undefined} */
      let receipt;
      try {
        const hasAppArgs = appArgs.length > 0;
        const hasWorkflowOverride = typeof commandOptions.workflow === 'string';
        const hasInputOverride = typeof commandOptions.input === 'string';
        if (hasAppArgs && (hasWorkflowOverride || hasInputOverride)) {
          throw new TypeError(
            'Application arguments cannot be combined with --workflow or --input.',
          );
        }
        const explicitInput = hasInputOverride
          ? cloneBoundedJsonValue(
              parseJsonInput(commandOptions.input, 'input', {}),
              WORKFLOW_START_PAYLOAD_MAX_BYTES,
              'Workflow start input',
            )
          : undefined;
        const idempotencyKey = resolveIdempotencyKey(
          commandOptions.idempotencyKey,
        );
        const parsedCallerMetadata = parseJsonInput(
          commandOptions.callerMetadata,
          'caller metadata',
          {},
        );
        if (
          !parsedCallerMetadata ||
          typeof parsedCallerMetadata !== 'object' ||
          Array.isArray(parsedCallerMetadata)
        ) {
          throw new Error('Caller metadata JSON must be an object.');
        }
        const callerMetadata = cloneBoundedJsonObject(
          parsedCallerMetadata,
          WORKFLOW_START_PAYLOAD_MAX_BYTES,
          'Workflow start caller metadata',
        );

        await withOperatorStdoutReserved(async () => {
          if (typeof startWorkflow !== 'function') {
            throw new TypeError(
              'The durable workflow start service is unavailable.',
            );
          }
          loaded = await options.loadExecution(commandOptions);
          if (
            !loaded ||
            typeof loaded !== 'object' ||
            Array.isArray(loaded) ||
            !loaded.execution
          ) {
            throw new TypeError(
              'Workflow start execution loader must return { execution, cleanup? }.',
            );
          }
          if (
            loaded.cleanup !== undefined &&
            typeof loaded.cleanup !== 'function'
          ) {
            throw new TypeError(
              'Workflow start execution cleanup must be a function when provided.',
            );
          }

          const identity = resolveManifestActivityExecutionIdentity(
            loaded.execution,
          );
          const durableCli = identity.manifest.cli?.durable;

          let workflowId = commandOptions.workflow;
          let input;
          if (!hasWorkflowOverride && !hasInputOverride) {
            if (!durableCli) {
              throw new TypeError(
                'This application does not declare cli.durable; use --workflow with an optional --input JSON override.',
              );
            }
            if (typeof options.loadCliModule !== 'function') {
              throw new TypeError(
                'The durable CLI adapter module loader is unavailable.',
              );
            }
            workflowId = durableCli.workflow;
            input = await projectVerifiedDurableCliInput({
              execution: loaded.execution,
              moduleLike: await options.loadCliModule(loaded.execution),
              exportName: durableCli.export,
              appArgs,
            });
          } else {
            workflowId = workflowId || durableCli?.workflow;
            if (!workflowId) {
              throw new TypeError(
                '--workflow is required when the application does not declare cli.durable.',
              );
            }
            input = hasInputOverride ? explicitInput : {};
          }

          receipt = await startWorkflowWithReceipt(
            identity,
            {
              execution: loaded.execution,
              workflowId,
              idempotencyKey,
              input,
              callerMetadata,
              actor: {
                kind: 'workflow-operator',
                id: identity.revisionId,
              },
            },
            startWorkflow,
          );
        });
      } catch (error) {
        actionFailed = true;
        actionError = error;
      } finally {
        const cleanup = loaded?.cleanup;
        if (typeof cleanup === 'function') {
          try {
            await withOperatorStdoutReserved(async () => {
              await cleanup();
            });
          } catch (cleanupError) {
            if (actionFailed) {
              actionError = new AggregateError(
                [actionError, cleanupError],
                'Durable workflow start and cleanup both failed.',
              );
            } else {
              actionFailed = true;
              actionError = cleanupError;
            }
          }
        }
      }
      if (receipt) {
        if (commandOptions.json === true) output.json(receipt);
        else {
          output.table([formatDurableWorkflowStartHumanRow(receipt)]);
          output.success(`Accepted durable workflow run ${receipt.runId}.`);
        }
      } else if (!actionFailed) {
        output.failure(
          new Error('Durable workflow start completed without a receipt.'),
        );
        processRef.exitCode = 1;
        return;
      }
      if (actionFailed) {
        output.failure(actionError);
        processRef.exitCode = 1;
      }
    });

  return command;
}

export default createDurableWorkflowStartCommand;

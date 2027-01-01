import { unwrapModuleNamespace } from '../host/module-namespace.js';
import { WORKFLOW_START_PAYLOAD_MAX_BYTES } from '../ledger/records/workflow-execution-contract.js';
import { cloneBoundedJsonValue } from '../contracts/json-value.js';

/**
 * Resolve the application-owned durable CLI projection without giving it
 * operator options, ambient argv, or mutable argument storage.
 * @param {{moduleLike: Record<string, any> | null, exportName: string, appArgs: string[]}} options - Adapter invocation.
 * @returns {Promise<any>} - Bounded JSON workflow input.
 */
async function projectDurableCliInput(options) {
  const moduleLike = unwrapModuleNamespace(options.moduleLike);
  const mapper = moduleLike?.[options.exportName];
  if (typeof mapper !== 'function') {
    throw new TypeError(
      `cli.durable.export '${options.exportName}' is not a callable export of cli.entrypoint.path.`,
    );
  }
  const projected = await mapper(Object.freeze([...options.appArgs]));
  return cloneBoundedJsonValue(
    projected,
    WORKFLOW_START_PAYLOAD_MAX_BYTES,
    'cli.durable adapter output',
  );
}

/**
 * Recheck a prepared source runtime after async application code returns.
 * Packaged executions are already bound to embedded runtime bytes.
 * @param {import('../execution/app-runs.js').ManifestActivityExecution} execution - Bound execution.
 * @returns {Promise<void>} - Resolves when the source runtime remains stable.
 */
async function verifyPreparedSourceRuntime(execution) {
  if (execution.kind === 'prepared-source') {
    await execution.prepared.verifyRuntime();
  }
}

/**
 * Project application arguments and retain both an adapter failure and a
 * concurrent prepared-runtime drift failure when they happen together.
 * @param {{execution: import('../execution/app-runs.js').ManifestActivityExecution, moduleLike: Record<string, any> | null, exportName: string, appArgs: string[]}} options - Adapter invocation.
 * @returns {Promise<any>} - Bounded JSON workflow input.
 */
export async function projectVerifiedDurableCliInput(options) {
  let projected;
  let projectionFailed = false;
  /** @type {unknown} */
  let projectionError;
  try {
    projected = await projectDurableCliInput(options);
  } catch (error) {
    projectionFailed = true;
    projectionError = error;
  }

  try {
    await verifyPreparedSourceRuntime(options.execution);
  } catch (verificationError) {
    if (projectionFailed) {
      throw new AggregateError(
        [projectionError, verificationError],
        'The durable CLI adapter and prepared runtime verification both failed.',
      );
    }
    throw verificationError;
  }
  if (projectionFailed) throw projectionError;
  return projected;
}

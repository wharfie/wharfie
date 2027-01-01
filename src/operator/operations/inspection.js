import { normalizeManagedEffectSuccessorAuthorization } from '../../ledger/records/managed-effect-successor-contract.js';
import {
  isMissingReadOnlyStore,
  resolveExecutionLedgerStoreConfiguration,
  withExecutionLedger,
} from '../../service/execution-ledger-store.js';

/** A packaged artifact was asked to operate outside its embedded app scope. */
export class ExecutionLedgerOperatorScopeError extends Error {
  /**
   * @param {string} runId - Requested exact run.
   * @param {string} expectedAppId - Embedded application authority.
   */
  constructor(runId, expectedAppId) {
    super(
      `Durable run ${runId} does not belong to packaged application '${expectedAppId}'.`,
    );
    this.name = 'ExecutionLedgerOperatorScopeError';
    this.runId = runId;
    this.expectedAppId = expectedAppId;
  }
}

/**
 * @param {unknown} value - Candidate durable run ID.
 * @param {'inspect'|'recover'|'retire-unknown'|'reconcile'|'reconcile-effect'|'retry-effect'|'cancel'} command - Operator command.
 * @returns {string} - Exact requested run ID.
 */
export function requireRunId(value, command) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${command} requires --run-id <runId>.`);
  }
  return value;
}

/**
 * @param {Record<string, any>} view - Verified run view.
 * @param {string | undefined} expectedAppId - Optional packaged app scope.
 * @returns {void}
 */
export function assertExpectedApp(view, expectedAppId) {
  if (expectedAppId !== undefined && view.run.appId !== expectedAppId) {
    throw new ExecutionLedgerOperatorScopeError(view.run.runId, expectedAppId);
  }
}

/**
 * Read and verify one exact run without loading application source.
 * @param {{runId: string, expectedAppId?: string, configuration?: ReturnType<typeof resolveExecutionLedgerStoreConfiguration>}} options - Exact inspection request.
 * @returns {Promise<Record<string, any> | null>} - Verified run or null.
 */
export async function inspectExecutionLedgerRun(options) {
  try {
    const view = await withExecutionLedger(
      async (ledger) => await ledger.rebuildRun(options.runId),
      { readOnly: true, configuration: options.configuration },
    );
    if (view) assertExpectedApp(view, options.expectedAppId);
    return view;
  } catch (error) {
    if (isMissingReadOnlyStore(error)) return null;
    throw error;
  }
}

/**
 * @param {Record<string, any>} view - Verified exact ledger run.
 * @returns {Record<string, any> | undefined} - The manual invocation when present.
 */
export function getManualInvocation(view) {
  return view.invocations.find(
    (/** @type {Record<string, any>} */ invocation) =>
      invocation.invocationId === 'manual',
  );
}

/**
 * Resolve the one framework-owned invocation that the source-free recovery
 * command may inspect. Manual runs retain the historical `manual` identity;
 * successor runs carry a fresh invocation ID in their verified trigger.
 * @param {Record<string, any>} view - Verified exact ledger run.
 * @returns {Record<string, any> | undefined} - Exact recoverable invocation.
 */
export function getRecoverableInvocation(view) {
  if (view.run.trigger?.kind !== 'effect-successor') {
    return getManualInvocation(view);
  }
  const authorization = normalizeManagedEffectSuccessorAuthorization(
    view.run.trigger,
  );
  return view.invocations.find(
    (/** @type {Record<string, any>} */ invocation) =>
      invocation.invocationId === authorization.target.invocationId,
  );
}

import { createCoordinatorQuiescenceBarrier } from '../../lib/db/tables/coordinator-quiescence-barrier.js';
import {
  ExecutionLedgerConflictError,
  assertExecutionLedgerPayloadStoreScope,
  extendExecutionLedgerTransactionFences,
} from '../../lib/db/tables/execution-ledger.js';
import {
  assertExactKeys,
  assertNonnegativeSafeInteger,
} from '../../lib/ledger/execution-ledger-contract.js';
import {
  assertWorkflowInvocationId,
  assertWorkflowRunId,
} from '../../lib/ledger/workflow-execution-contract.js';
import { resolveManifestActivityExecutionBinding } from '../app-runs.js';
import { resolveManifestWorkflowActivityBinding } from '../durable-workflow-host.js';
import { cloneJsonObject } from '../json-value.js';
import { runWorkflowLedgerActivity } from '../workflow-ledger-run.js';
import {
  activeGrantCheck,
  advanceNodeLease,
  assertPlacementAdmission,
  assignmentLease,
  consumedLeaseCheck,
  createTrustedNodeRegistry,
  grantId,
  nodeAttemptToken,
  validateGrant,
} from './registry.js';
import {
  TrustedNodeUnavailableError,
  connectTrustedNode,
  snapshotTrustedNodeCredentials,
  validateTrustedNodeEndpoint,
} from './transport.js';

const RECONNECT_MS = 1000;

/** @typedef {import('./registry.js').Control & {payloadStore: Parameters<typeof import('../../lib/db/tables/execution-ledger.js').createExecutionLedger>[0]['payloadStore']}} Context */

const ALLOWED_ACTIVATION_KEYS = new Set([
  'ledger',
  'execution',
  'runId',
  'workflowId',
  'planId',
  'invocationId',
  'activityId',
  'generation',
  'cursor',
  'actor',
  'admissionSignal',
  'signal',
  'ownerCancellation',
  'registerActiveWorkflowCancellationPort',
  'createFencingToken',
]);

/**
 * The runner re-reads the exact activation after every failed claim and throws
 * only while it is still runnable and unclaimed. A lost connection, alone or
 * after a moved run head, is then an outage. Any other cause stays an error.
 * @param {unknown} error - Failure from the ordinary workflow runner.
 * @returns {boolean} - Whether the worker left before anything was claimed.
 */
function isLostBeforeClaim(error) {
  return (
    error instanceof AggregateError &&
    error.errors.some(
      (cause) => cause instanceof TrustedNodeUnavailableError,
    ) &&
    error.errors.every(
      (cause) =>
        cause instanceof TrustedNodeUnavailableError ||
        cause instanceof ExecutionLedgerConflictError,
    )
  );
}

/**
 * Opt-in runWorkflowActivity port for runResidentActivityWorker. The ordinary
 * runner owns cursor checks, generation assignment, cancellation, uncertainty
 * and terminal retries. Only the physical Protocol v1 executor is remote.
 * @param {{control: Context, deploymentId: string, grant: import('./registry.js').Grant, credentials: import('./transport.js').Credentials, endpoint: import('./transport.js').Endpoint}} options - One explicitly selected placement.
 * @returns {import('../services/resident-activity-worker.js').ResidentWorkflowActivityPort} - Resident dispatch port.
 */
export function createTrustedWorkflowDispatch(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('createTrustedWorkflowDispatch requires options.');
  }
  assertExactKeys(
    options,
    ['control', 'deploymentId', 'grant', 'credentials', 'endpoint'],
    'trusted workflow dispatch',
  );
  const grant = validateGrant(options.grant);
  if (options.deploymentId !== grant.deploymentId)
    throw new Error('Trusted deployment mismatch.');
  const control = options.control;
  if (
    !control ||
    typeof control !== 'object' ||
    Array.isArray(control) ||
    !control.db ||
    typeof control.db.get !== 'function' ||
    typeof control.db.transactionWrite !== 'function' ||
    typeof control.tableName !== 'string' ||
    !control.tableName.trim() ||
    !control.payloadStore ||
    typeof control.payloadStore.putJson !== 'function' ||
    typeof control.payloadStore.readBytes !== 'function'
  ) {
    throw new TypeError(
      'createTrustedWorkflowDispatch requires a valid control store.',
    );
  }
  const db = control.db;
  const tableName = control.tableName.trim();
  const payloadStore = control.payloadStore;
  const endpoint = validateTrustedNodeEndpoint(options.endpoint, false);
  const credentials = snapshotTrustedNodeCredentials(
    options.credentials,
    grant.coordinatorPin,
    grant.workerPin,
  );
  const registry = createTrustedNodeRegistry({ db, tableName });
  return async (activation) => {
    if (
      !activation ||
      typeof activation !== 'object' ||
      Array.isArray(activation)
    ) {
      throw new TypeError('Trusted workflow dispatch requires options.');
    }
    for (const key of Reflect.ownKeys(activation)) {
      if (typeof key !== 'string' || !ALLOWED_ACTIVATION_KEYS.has(key)) {
        throw new TypeError(
          `Trusted workflow dispatch.${String(key)} is not supported.`,
        );
      }
    }
    const {
      execution,
      ledger,
      createFencingToken,
      runId,
      workflowId,
      planId,
      invocationId,
      activityId,
      generation: currentGeneration,
      admissionSignal,
      signal,
      ownerCancellation,
      registerActiveWorkflowCancellationPort,
    } = activation;
    const cursor =
      /** @type {{version: number, continuationId: string, stepId: string, stepIndex: number}} */ (
        cloneJsonObject(activation.cursor, 'Persisted workflow activity cursor')
      );
    assertWorkflowRunId(runId);
    assertWorkflowInvocationId(invocationId);
    assertNonnegativeSafeInteger(
      currentGeneration,
      'trusted workflow dispatch generation',
    );
    if (currentGeneration === Number.MAX_SAFE_INTEGER) {
      throw new RangeError('Workflow attempt generation overflow.');
    }
    assertExecutionLedgerPayloadStoreScope(ledger, db, tableName, payloadStore);
    const authority = ledger.getCoordinatorAuthority();
    const { identity, execution: local } =
      resolveManifestActivityExecutionBinding(execution);
    if (
      !authority ||
      authority.appId !== grant.appId ||
      identity.appId !== grant.appId ||
      identity.revisionId !== grant.revisionId ||
      activityId !== grant.activityId ||
      createFencingToken !== undefined ||
      (await registry.inspect(grant)) !== 'ACTIVE'
    )
      throw new Error('Trusted node is not authorized for this activation.');
    resolveManifestWorkflowActivityBinding({
      identity,
      workflowId,
      planId,
      activityId,
      cursor,
    });
    if (local.kind === 'prepared-source') await local.prepared.verifyRuntime();
    const { appId, revisionId } = identity;
    assertPlacementAdmission(
      grant,
      await createCoordinatorQuiescenceBarrier({ db, tableName }).get({
        appId,
      }),
    );
    const workOptions = {
      runId,
      appId,
      revisionId,
      workflowId,
      planId,
      invocationId,
      activityId,
      generation: currentGeneration,
      cursor,
      actor: { kind: 'trusted-node', id: grant.nodeId },
      ...(admissionSignal === undefined ? {} : { admissionSignal }),
      ...(signal === undefined ? {} : { signal }),
      ...(ownerCancellation === undefined ? {} : { ownerCancellation }),
      ...(registerActiveWorkflowCancellationPort === undefined
        ? {}
        : { registerActiveWorkflowCancellationPort }),
    };
    const placement = extendExecutionLedgerTransactionFences(ledger, {
      db,
      tableName,
      payloadStore,
      transactionFences: [activeGrantCheck(grant)],
    });
    /**
     * @param {Record<string, any>} outcome - Current durable workflow outcome.
     * @returns {Readonly<{appId: string, revisionId: string, workflowId: string, planId: string, activityName: string, runId: string, outcome: Record<string, any>}>} - Resident dispatch result.
     */
    const result = (outcome) =>
      Object.freeze({
        appId,
        revisionId,
        workflowId,
        planId,
        runId,
        activityName: activityId,
        outcome,
      });
    /**
     * A worker outage must not stop the coordinator, its schedules or its
     * command endpoint. Ask the resident to serve other work before retrying.
     * @param {Record<string, any>} outcome - Current durable workflow outcome.
     * @returns {Readonly<ReturnType<typeof result> & {retryAfterMs: number}>} - Deferred dispatch result.
     */
    const deferred = (outcome) =>
      Object.freeze({ ...result(outcome), retryAfterMs: RECONNECT_MS });
    // Nothing was claimed: report the unchanged activation through the
    // runner's closed gate.
    const unavailable = async () =>
      deferred(
        await runWorkflowLedgerActivity({
          ...workOptions,
          ledger,
          admissionSignal: AbortSignal.abort(),
          executeAttempt: async () => {
            throw new Error('Unavailable trusted node cannot execute.');
          },
        }),
      );
    const peer = admissionSignal?.aborted
      ? undefined
      : await connectTrustedNode(
          endpoint,
          credentials,
          grant,
          admissionSignal,
        ).catch((error) => {
          if (error instanceof TrustedNodeUnavailableError) return undefined;
          throw error;
        });
    if (!peer) return await unavailable();
    try {
      const generation = currentGeneration + 1;
      const challenge = peer.challenge;
      const fencingToken = nodeAttemptToken({
        grantId: grantId(grant),
        authority,
        generation,
        challenge,
        runId,
        invocationId,
      });
      /** @type {import('../../lib/db/tables/execution-ledger.js').ExecutionLedgerStore | undefined} */
      let delivery;
      let lostBeforeStart = false;
      const outcome = await runWorkflowLedgerActivity({
        ...workOptions,
        createFencingToken: () => fencingToken,
        ledger: {
          ...ledger,
          claimWorkflowActivity: (request) => {
            if (!peer.connected()) throw new TrustedNodeUnavailableError();
            return placement.claimWorkflowActivity(request);
          },
          markWorkflowActivityStarted: (request) => {
            if (!peer.connected()) {
              lostBeforeStart = true;
              throw new Error('Worker disconnected before start.');
            }
            return placement.markWorkflowActivityStarted(request);
          },
          appendActivityAttemptLog: (request) => {
            if (!delivery) throw new Error('No trusted delivery.');
            return delivery.appendActivityAttemptLog(request);
          },
          commitVerifiedWorkflowActivityTerminal: (request) => {
            if (!delivery) throw new Error('No trusted delivery.');
            return delivery.commitVerifiedWorkflowActivityTerminal(request);
          },
        },
        executeAttempt: async (
          start,
          { signal: attemptSignal, onComponentFrame },
        ) => {
          try {
            if (attemptSignal.aborted || !peer.connected()) {
              throw new Error('Trusted node session unavailable.');
            }
            const assignment = {
              authority,
              generation,
              challenge,
              start,
            };
            const lease = assignmentLease(grant, assignment);
            await advanceNodeLease({ db, tableName }, grant, lease, 'issue');
            delivery = extendExecutionLedgerTransactionFences(placement, {
              db,
              tableName,
              payloadStore,
              transactionFences: [consumedLeaseCheck(grant, lease)],
            });
            return await peer.execute(
              assignment,
              attemptSignal,
              onComponentFrame,
            );
          } catch {
            // Transport and provider errors can contain payloads or endpoints.
            throw new Error('Trusted node delivery could not be confirmed.');
          }
        },
      });
      // The runner released this claim. Pace the next generation too.
      return lostBeforeStart && outcome.disposition === 'runnable'
        ? deferred(outcome)
        : result(outcome);
    } catch (error) {
      // A revoked grant also refuses the claim as a conflict. Keep it fatal.
      if (
        !isLostBeforeClaim(error) ||
        (await registry.inspect(grant)) !== 'ACTIVE'
      ) {
        throw error;
      }
      return await unavailable();
    } finally {
      peer.close();
    }
  };
}

import { setTimeout as delay } from 'node:timers/promises';

import { createCoordinatorQuiescenceBarrier } from '../../lib/db/tables/coordinator-quiescence-barrier.js';
import {
  assertExecutionLedgerPayloadStoreScope,
  extendExecutionLedgerTransactionFences,
} from '../../lib/db/tables/execution-ledger.js';
import { resolveManifestActivityExecutionBinding } from '../app-runs.js';
import { resolveManifestWorkflowActivityBinding } from '../durable-workflow-host.js';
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
} from './transport.js';

const RECONNECT_MS = 1000;

/** @typedef {import('./registry.js').Control & {payloadStore: Parameters<typeof import('../../lib/db/tables/execution-ledger.js').createExecutionLedger>[0]['payloadStore']}} Context */

/**
 * Opt-in runWorkflowActivity port for runResidentActivityWorker. The ordinary
 * runner owns cursor checks, generation assignment, cancellation, uncertainty
 * and terminal retries. Only the physical Protocol v1 executor is remote.
 * @param {{control: Context, deploymentId: string, grant: import('./registry.js').Grant, credentials: import('./transport.js').Credentials, endpoint: import('./transport.js').Endpoint}} options - One explicitly selected placement.
 * @returns {typeof import('../durable-workflow-host.js').runPersistedDurableManifestWorkflowActivity} - Resident dispatch port.
 */
export function createTrustedWorkflowDispatch({
  control,
  deploymentId,
  grant: policy,
  credentials,
  endpoint,
}) {
  const grant = validateGrant(policy);
  if (deploymentId !== grant.deploymentId)
    throw new Error('Trusted deployment mismatch.');
  const { db, tableName, payloadStore } = control;
  const registry = createTrustedNodeRegistry({ db, tableName });
  return async ({ execution, ledger, createFencingToken, ...work }) => {
    assertExecutionLedgerPayloadStoreScope(ledger, db, tableName, payloadStore);
    const authority = ledger.getCoordinatorAuthority();
    const { identity, execution: local } =
      resolveManifestActivityExecutionBinding(execution);
    if (
      !authority ||
      authority.appId !== grant.appId ||
      identity.appId !== grant.appId ||
      identity.revisionId !== grant.revisionId ||
      work.activityId !== grant.activityId ||
      createFencingToken !== undefined ||
      (await registry.inspect(grant)) !== 'ACTIVE'
    )
      throw new Error('Trusted node is not authorized for this activation.');
    resolveManifestWorkflowActivityBinding({ identity, ...work });
    if (local.kind === 'prepared-source') await local.prepared.verifyRuntime();
    const { appId, revisionId } = identity;
    const { workflowId, planId, runId, invocationId, activityId } = work;
    assertPlacementAdmission(
      grant,
      await createCoordinatorQuiescenceBarrier({ db, tableName }).get({
        appId,
      }),
    );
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
    const peer = await connectTrustedNode(
      endpoint,
      credentials,
      grant,
      work.admissionSignal,
    ).catch((error) => {
      if (error instanceof TrustedNodeUnavailableError) return undefined;
      throw error;
    });
    if (!peer) {
      // A worker outage must not stop the coordinator, its schedules or its
      // command endpoint. Nothing was claimed: pace the resident's next look
      // and report the unchanged activation through the runner's closed gate.
      await delay(RECONNECT_MS, undefined, {
        signal: work.admissionSignal,
      }).catch(() => {});
      return result(
        await runWorkflowLedgerActivity({
          ...work,
          ledger,
          appId,
          revisionId,
          admissionSignal: AbortSignal.abort(),
          executeAttempt: async () => {
            throw new Error('Unavailable trusted node cannot execute.');
          },
        }),
      );
    }
    try {
      const generation = work.generation + 1;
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
      const outcome = await runWorkflowLedgerActivity({
        ...work,
        appId,
        revisionId,
        actor: { kind: 'trusted-node', id: grant.nodeId },
        createFencingToken: () => fencingToken,
        ledger: {
          ...ledger,
          claimWorkflowActivity: placement.claimWorkflowActivity,
          markWorkflowActivityStarted: (request) => {
            if (!peer.connected())
              throw new Error('Worker disconnected before start.');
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
        executeAttempt: async (start, { signal, onComponentFrame }) => {
          try {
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
            return await peer.execute(assignment, signal, onComponentFrame);
          } catch {
            // Transport and provider errors can contain payloads or endpoints.
            throw new Error('Trusted node delivery could not be confirmed.');
          }
        },
      });
      return result(outcome);
    } finally {
      peer.close();
    }
  };
}

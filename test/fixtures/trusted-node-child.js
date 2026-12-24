import { once } from 'node:events';
import { join } from 'node:path';
import { loadPreparedDurableExecution } from '../../src/cli/app/load-durable-execution.js';
import { createCoordinatorQuiescenceBarrier } from '../../src/core/lib/db/tables/coordinator-quiescence-barrier.js';
import { createDynamoDBCoordinatorAuthorityProtocol } from '../../src/core/lib/db/tables/dynamodb-coordinator-authority.js';
import { resolveManifestActivityExecutionIdentity } from '../../src/core/runtime/app-runs.js';
import { prepareApplicationStateReadiness } from '../../src/core/runtime/application-state-readiness.js';
import {
  publishApplicationStateSnapshot,
  transportApplicationStateSnapshot,
} from '../../src/core/runtime/application-state-snapshot-lmdb.js';
import { startDurableManifestWorkflow } from '../../src/core/runtime/durable-workflow-host.js';
import {
  withExecutionLedgerResidentCoordinatorAuthority,
  withReconstructedExecutionLedgerResidentAuthority,
} from '../../src/core/runtime/operator/execution-ledger-store.js';
import { createResidentReplacementInputReceipt } from '../../src/core/runtime/resident-replacement-input.js';
import { createTrustedNodeRegistry } from '../../src/core/runtime/trusted-nodes/registry.js';
import { openTrustedNode } from '../../src/core/runtime/trusted-nodes/transport.js';
import { createFilesystemApplicationStateSnapshotDistribution } from '../helpers/application-state-snapshot-filesystem-distribution.js';
import {
  appId,
  credentials,
  driveResident,
  fixtureId,
  host,
  minute,
  openControl,
} from '../helpers/trusted-node.js';

const root = process.cwd();
process.env.WHARFIE_DATA_ROOT = join(root, 'data');
const { mode, grant, external, port, replacementInput, partition } = JSON.parse(
  process.argv[2],
);
const send = (/** @type {object} */ message) => process.send?.(message);

/** @param {import('../../src/core/runtime/durable-activity-host.js').ManifestActivityExecution} execution */
async function worker(execution) {
  process.env.TRUSTED_NODE_TEST_ROOT = root;
  const server = await openTrustedNode({
    listen: { host, port: 0 },
    grant,
    credentials: credentials(root),
    execution,
    // A parent-side conditional provider capability. No coordinator files,
    // table handle, workflow body or provider credentials cross this port.
    async consume(lease) {
      const reply = /** @type {Promise<string>} */ (
        new Promise((resolve, reject) => {
          const receive = (/** @type {Record<string,any>} */ message) => {
            if (message.assignmentId !== lease.assignmentId) return;
            process.off('message', receive);
            if (typeof message.accepted !== 'string')
              reject(new Error('Lease refused.'));
            else resolve(message.accepted);
          };
          process.on('message', receive);
        })
      );
      send({ kind: 'redeem', lease });
      return await reply;
    },
  });
  send({ kind: 'online', port: server.port });
  await once(process, 'disconnect');
  await server.close();
}

/** @param {import('../../src/core/runtime/durable-activity-host.js').ManifestActivityExecution} execution */
async function coordinator(execution) {
  const currentRevisionId =
    resolveManifestActivityExecutionIdentity(execution).revisionId;
  if (currentRevisionId !== grant.revisionId)
    throw new Error('Wrong provisioned revision.');
  const primary = mode === 'primary';
  const snapshots = join(external, 'snapshots');
  /** @type {() => void} */
  let resumeRenewal = () => {};
  const paused = new Promise((resolve) => {
    resumeRenewal = () => resolve(undefined);
  });
  /** @type {(version: number) => void} */
  let markRenewed = () => {};
  const renewed = new Promise((resolve) => {
    markRenewed = resolve;
  });
  /** @type {undefined | (() => Promise<void>)} */
  let checkpoint;
  let matched = 0;
  const { context, ledger, state, configuration } = openControl(
    root,
    external,
    async (tx, write) => {
      const boundary = tx.putRequests?.some(
        ({ record }) =>
          record.record_type === 'execution_ledger_attempt_projection' &&
          record.status === (partition ? 'COMPLETED' : 'STARTED'),
      );
      if (!checkpoint || !boundary || ++matched !== 2) return await write();
      // Hold the actual second step's transaction outside the provider lock.
      await checkpoint();
      await once(process, 'message');
      try {
        await write();
        send({ kind: 'stale-committed' });
      } catch (error) {
        send({
          kind: 'stale-rejected',
          name: error instanceof Error ? error.name : '',
        });
      }
      await new Promise(() => {});
    },
  );
  const authority = configuration.residentCoordinatorAuthority;
  const options = {
    appId,
    context,
    ledger,
    configuration,
    coordinatorId: primary ? 'primary' : 'successor',
  };
  const dependencies = {
    validateTopology: async () => ({
      tableResourceId: authority.tableResourceId,
    }),
    /** @param {Parameters<typeof createDynamoDBCoordinatorAuthorityProtocol>[0]} input */
    createProtocol(input) {
      const protocol = createDynamoDBCoordinatorAuthorityProtocol(input);
      return {
        ...protocol,
        /** @param {Parameters<typeof protocol.renew>[0]} request */
        async renew(request) {
          const result = await protocol.renew(request);
          markRenewed(result.authority.recordVersion);
          // Model the partition only after real renewal returns and the
          // filesystem provider has finished releasing its lock.
          if (primary) await paused;
          return result;
        },
      };
    },
  };
  try {
    if (primary) {
      await withExecutionLedgerResidentCoordinatorAuthority(
        {
          ...options,
          handler: async (ledger, session) => {
            const coordinatorAuthority = session.coordinatorAuthority;
            await createTrustedNodeRegistry(context).enroll(
              grant,
              coordinatorAuthority,
            );
            const readiness = await prepareApplicationStateReadiness({
              appId,
              ledger,
              configuration: state,
              controlContext: context,
              signal: session.signal,
            });
            const { runId } = await startDurableManifestWorkflow({
              ledger,
              execution,
              workflowId: 'count',
              idempotencyKey: 'chain',
              input: { value: 40 },
            });
            const recordVersion = await renewed;
            checkpoint = async () => {
              const { barrier: closedBarrier } =
                await createCoordinatorQuiescenceBarrier(context).close({
                  authority: coordinatorAuthority,
                  requestId: 'proof-cut',
                  predecessor: null,
                });
              const storeId = readiness.store_id;
              const destination = {
                kind: 'application-state',
                version: 2,
                bindingId: 'primary',
                configuration: {
                  provider: 'lmdb',
                  storeId,
                  tableName: state.tableName,
                  namespace: appId,
                },
              };
              const applicationStateTransport =
                await publishApplicationStateSnapshot({
                  ledger,
                  appId,
                  configuration: state,
                  controlContext: context,
                  destination,
                  closedBarrier,
                  coordinatorAuthority,
                  transferId: fixtureId('wast1'),
                  distribution:
                    createFilesystemApplicationStateSnapshotDistribution({
                      root: snapshots,
                      identity: {
                        kind: 'wharfie.application-state-snapshot-distribution.v1',
                        storeId,
                        distributionId: fixtureId('wasd1'),
                      },
                    }),
                });
              const {
                profile,
                adapterName,
                region,
                tableName,
                tableResourceId,
              } = authority;
              const receipt = createResidentReplacementInputReceipt({
                appId,
                currentRevisionId,
                control: {
                  profile,
                  adapterName,
                  region,
                  tableName,
                  tableResourceId,
                },
                payloadStorage: {
                  ...context.payloadStore.storage,
                  distribution: context.payloadStore.distribution,
                },
                applicationStateDestination: destination,
                applicationStateTransport,
              });
              send({
                kind: 'checkpoint',
                receipt,
                recordVersion,
                runId,
                coordinatorAuthority,
              });
            };
            return driveResident({
              context,
              ledger,
              execution,
              grant,
              root,
              port,
              signal: session.signal,
              observedAt: minute,
              stopAfter: 2,
            }).finally(resumeRenewal);
          },
        },
        dependencies,
      );
      throw new Error('Primary finished before the selected failure.');
    }

    await withReconstructedExecutionLedgerResidentAuthority(
      {
        ...options,
        currentRevisionId,
        replacementInput,
        transportApplicationState: async (_ledger, session) =>
          transportApplicationStateSnapshot({
            configuration: state,
            controlContext: context,
            transport: session.replacementInput.applicationStateTransport,
            history: session.applicationStateHistory,
            closedBarrier: session.closedBarrier,
            coordinatorAuthority: session.coordinatorAuthority,
            signal: session.signal,
            distribution: createFilesystemApplicationStateSnapshotDistribution({
              root: snapshots,
              identity:
                session.replacementInput.applicationStateTransport.distribution,
            }),
          }),
        prepareApplicationState: async (ledger, session) =>
          prepareApplicationStateReadiness({
            ledger,
            appId,
            configuration: state,
            controlContext: context,
            signal: session.signal,
          }),
        handler: async (ledger, session) => {
          send({
            kind: 'takeover',
            recordVersion: await renewed,
            epoch: session.coordinatorAuthority.epoch,
            policies: session.reconstruction.policyCounts,
            transport: session.applicationStateTransport.status,
            readiness: session.applicationState.status,
          });
          await once(process, 'message');
          const result = await driveResident({
            context,
            ledger,
            execution,
            grant,
            root,
            port,
            signal: session.signal,
            observedAt: minute + 60_000,
            stopAfter: partition ? 2 : 3,
          });
          send({ kind: 'settled', ...result });
        },
      },
      dependencies,
    );
  } finally {
    await context.db.close();
  }
}

async function main() {
  const loaded = await loadPreparedDurableExecution({
    dir: join(root, 'app'),
    workflow: 'count',
  });
  try {
    if (mode === 'worker') await worker(loaded.execution);
    else await coordinator(loaded.execution);
  } finally {
    await loaded.cleanup?.();
  }
}

main()
  .catch((error) => {
    send({ kind: 'fatal', error: error.stack });
    process.exitCode = 1;
  })
  .finally(() => {
    if (process.connected) process.disconnect();
  });

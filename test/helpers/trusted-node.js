import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { APPLICATION_STATE_TABLE_NAME } from '../../src/core/lib/config/db.js';
import { createExecutionLedger } from '../../src/core/lib/db/tables/execution-ledger.js';
import {
  createLedgerServiceId,
  createLedgerServiceSessionId,
  createLedgerServiceOwnership,
} from '../../src/core/lib/db/tables/ledger-service-lifecycle.js';
import { createLocalExecutionPayloadStore } from '../../src/core/lib/payload-store/local.js';
import { createReplicatedExecutionPayloadStore } from '../../src/core/lib/payload-store/replicated.js';
import { createCanonicalJsonSha256Id } from '../../src/core/runtime/content-id.js';
import { runResidentActivityWorker } from '../../src/core/runtime/services/resident-activity-worker.js';
import { runResidentScheduleObserver } from '../../src/core/runtime/services/resident-schedule-observer.js';
import { createTrustedWorkflowDispatch } from '../../src/core/runtime/trusted-nodes/dispatch.js';
import { certificatePin } from '../../src/core/runtime/trusted-nodes/transport.js';
import { createFilesystemExecutionPayloadDistribution } from './execution-payload-filesystem-distribution.js';
import { createPersistentDynamoDBAuthorityTestClient } from './persistent-dynamodb-authority-test-client.js';

export const appId = 'trusted-counter';
export const tableName = 'trusted-node-proof';
export const host = '127.0.0.1';
export const minute = 1_680_000_000_000;
/** @typedef {import('../../src/core/runtime/trusted-nodes/registry.js').Grant} Grant */
/** @typedef {import('../../src/core/lib/db/base.js').TransactionWriteParams} Transaction */
/** @typedef {import('../../src/core/lib/db/tables/execution-ledger.js').ExecutionLedgerStore} Ledger */

/** @param {string} prefix */
export function fixtureId(prefix) {
  return createCanonicalJsonSha256Id({
    domain: `wharfie:test:trusted-node:${prefix}`,
    prefix,
    value: { appId },
  });
}

/** @param {string} root - Disposable fixture root for one TLS role. */
export function generateIdentity(root) {
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:P-256',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=localhost',
      '-addext',
      `subjectAltName=IP:${host}`,
      '-keyout',
      join(root, 'key.pem'),
      '-out',
      join(root, 'cert.pem'),
    ],
    { stdio: 'ignore' },
  );
  const key = readFileSync(join(root, 'key.pem'));
  const cert = readFileSync(join(root, 'cert.pem'));
  return { key, cert, pin: certificatePin(cert) };
}

/** @param {string} root */
export function credentials(root) {
  return {
    cert: readFileSync(join(root, 'cert.pem')),
    key: readFileSync(join(root, 'key.pem')),
    peerCert: readFileSync(join(root, 'peer.pem')),
  };
}

/**
 * Only the provider substitutes survive coordinator-root loss.
 * @param {string} root
 * @param {string} external
 * @param {(params: Transaction, write: () => Promise<void>) => Promise<void>} [intercept]
 */
export function openControl(root, external, intercept) {
  const controlPath = join(external, 'table');
  const provider = createPersistentDynamoDBAuthorityTestClient({
    path: controlPath,
  });
  const db = {
    ...provider,
    /** @param {Transaction} params */
    transactionWrite(params) {
      const write = () => provider.transactionWrite(params);
      return intercept ? intercept(params, write) : write();
    },
  };
  const payloadPath = join(root, 'payloads');
  const storeId = 'trusted-node-payloads';
  const payloadStore = createReplicatedExecutionPayloadStore({
    localStore: createLocalExecutionPayloadStore({
      path: payloadPath,
      storeId,
    }),
    distribution: createFilesystemExecutionPayloadDistribution({
      root: join(external, 'payloads'),
      identity: {
        kind: 'wharfie.execution-payload-distribution.v1',
        distributionId: fixtureId('wepd1'),
        storeId,
      },
    }),
  });
  const residentCoordinatorAuthority = {
    profile: /** @type {const} */ ('dynamodb-rvn-v1'),
    adapterName: /** @type {const} */ ('dynamodb'),
    tableName,
    region: 'us-east-2',
    tableResourceId: fixtureId('wdtr1'),
    renewalIntervalMs: 50,
    observationWindowMs: 150,
  };
  const context = {
    db,
    tableName,
    controlPath,
    payloadStore,
    readOnly: false,
    adapterName: residentCoordinatorAuthority.adapterName,
  };
  return {
    context,
    ledger: createExecutionLedger(context),
    configuration: {
      adapterName: context.adapterName,
      tableName,
      controlPath,
      payloadPath,
      payloadStoreId: storeId,
      sessionPath: join(root, 'session'),
      region: residentCoordinatorAuthority.region,
      residentCoordinatorAuthority,
    },
    state: /** @type {const} */ ({
      adapterName: 'lmdb',
      storePath: join(root, 'application'),
      tableName: APPLICATION_STATE_TABLE_NAME,
    }),
  };
}

/**
 * The schedule observer performs a real initial observation, then parks its
 * clock so no filesystem adapter lock is held at a kill boundary.
 * A held session can also expose the resident's real owner command handler.
 * Local dispatch is refused unless a test supplies its own manual runner.
 * @typedef {(command: string, requestId: string, request: Record<string, any>) => Promise<Record<string, any>>} OwnerCommand
 * @param {{context: ReturnType<typeof openControl>['context'], ledger: Ledger, execution: import('../../src/core/runtime/durable-activity-host.js').ManifestActivityExecution, grant: Grant, port: number, root: string, observedAt: number, signal?: AbortSignal, stopAfter: number, sessionId?: string, onCommands?: (send: OwnerCommand) => void, onDispatch?: (runId: string) => void, runActivity?: typeof import('../../src/core/runtime/durable-activity-host.js').runPersistedDurableManifestActivity}} options
 */
export async function driveResident({
  context,
  ledger,
  execution,
  grant,
  root,
  port,
  signal,
  observedAt,
  stopAfter,
  sessionId = createLedgerServiceSessionId(),
  onCommands,
  onDispatch,
  runActivity = async () => {
    throw new Error('Unexpected local dispatch.');
  },
}) {
  const serviceId = createLedgerServiceId({ appId });
  const owners = createLedgerServiceOwnership(context);
  // Only used after a known stop or a successful authority takeover.
  const { ownership } = await owners.claimOwnership({
    serviceId,
    sessionId,
    appId,
    ownerKind: 'resident',
    principalId: 'fixture',
    scopeId: 'trusted-proof',
    expected: await owners.getOwnership({ serviceId }),
  });
  const stop = new AbortController();
  const dispatch = createTrustedWorkflowDispatch({
    control: context,
    deploymentId: 'test-site',
    grant,
    credentials: credentials(root),
    endpoint: { host, port },
  });
  let count = 0;
  const deadline = AbortSignal.timeout(55_000);
  const commandSession = {
    serviceId,
    sessionId,
    sessionRoot: root,
    endpoint: 'disabled',
    ownerCommandEndpoint: 'disabled',
  };
  const result = await runResidentActivityWorker({
    ledger,
    execution,
    controlContext: context,
    owner: {
      serviceId,
      sessionId,
      ownership,
      commandSession,
    },
    signal: AbortSignal.any([
      deadline,
      stop.signal,
      ...(signal ? [signal] : []),
    ]),
    pollIntervalMs: 10,
    createCommandServer: async ({ handleCommand }) => {
      onCommands?.(async (command, requestId, request) =>
        handleCommand({ command, requestId, request }, commandSession),
      );
      return {
        endpoint: 'disabled',
        session: commandSession,
        close: async () => {},
      };
    },
    runScheduleObserver: async (options) =>
      runResidentScheduleObserver({
        ...options,
        now: () => observedAt,
        wait: async (signal) => {
          if (!signal.aborted)
            await new Promise((resolve) =>
              signal.addEventListener('abort', resolve, { once: true }),
            );
        },
      }),
    runActivity,
    runWorkflowActivity: async (work) => {
      onDispatch?.(work.runId);
      const result = await dispatch(work);
      if (
        signal &&
        !['completed', 'runnable'].includes(result.outcome.disposition)
      ) {
        throw new Error(
          `Unexpected workflow disposition ${result.outcome.disposition} after ${count} dispatches.`,
        );
      }
      if (++count === stopAfter) stop.abort();
      return result;
    },
  });
  if (deadline.aborted) {
    const runs = await ledger.listRuns({ appId, limit: 5 });
    throw new Error(
      `Timed out at ${count}/${stopAfter} dispatches. Runs: ${runs.items.map((run) => run.status).join(',')}.`,
    );
  }
  return result;
}

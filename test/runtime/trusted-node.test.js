import { describe, expect, test } from '@jest/globals';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { copyFileSync, existsSync, readFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer as createTlsServer } from 'node:tls';
import { fileURLToPath } from 'node:url';
import { loadPreparedDurableExecution } from '../../src/cli/app/load-durable-execution.js';
import {
  createCoordinatorAuthority,
  createCoordinatorAuthorityToken,
} from '../../src/core/lib/db/tables/coordinator-authority.js';
import { createCoordinatorQuiescenceBarrier } from '../../src/core/lib/db/tables/coordinator-quiescence-barrier.js';
import { createLedgerServiceSessionId } from '../../src/core/lib/db/tables/ledger-service-lifecycle.js';
import { createScheduleControl } from '../../src/core/lib/db/tables/schedule-control.js';
import { EXECUTION_LEDGER_ATTEMPT_LOG_ENTRY_SORT_KEY_PREFIX } from '../../src/core/lib/ledger/attempt-log.js';
import { admissionRequestId } from '../../src/core/lib/ledger/local-admission.js';
import { WORKFLOW_ACTIVITY_REQUEST_MAX_BYTES } from '../../src/core/lib/ledger/workflow-execution-contract.js';
import {
  ACTIVITY_PROTOCOL_NAME,
  ACTIVITY_PROTOCOL_VERSION,
} from '../../src/core/runtime/activity-protocol.js';
import {
  invokeManifestActivityAttemptWithStart,
  resolveManifestActivityExecutionIdentity,
} from '../../src/core/runtime/app-runs.js';
import { submitDurableManifestActivity } from '../../src/core/runtime/durable-activity-host.js';
import { startDurableManifestWorkflow } from '../../src/core/runtime/durable-workflow-host.js';
import { runManualLedgerActivity } from '../../src/core/runtime/manual-ledger-run.js';
import { EXECUTION_LEDGER_CANCEL_OWNER_COMMAND } from '../../src/core/runtime/operator/execution-ledger-operator.js';
import { LOCAL_ADMISSION_COMMAND } from '../../src/core/runtime/services/local-admission.js';
import { createTrustedWorkflowDispatch } from '../../src/core/runtime/trusted-nodes/dispatch.js';
import {
  advanceNodeLease,
  createTrustedNodeRegistry,
  grantId,
  nodeAttemptToken,
  trustedNodeCapabilities,
  validateGrant,
} from '../../src/core/runtime/trusted-nodes/registry.js';
import {
  connectTrustedNode,
  openTrustedNode,
} from '../../src/core/runtime/trusted-nodes/transport.js';
import {
  createIsolatedAuthoredAppFixture,
  cleanupIsolatedAuthoredAppFixtures,
} from '../helpers/isolated-authored-app.js';
import {
  spawnCrashChild,
  cleanupCrashChild,
  killCrashChild,
  waitForCrashChildExit,
  waitForCrashChildMessage,
} from '../helpers/real-sigkill-subprocess.js';
import {
  appId,
  credentials,
  driveResident,
  fixtureId,
  generateIdentity,
  host,
  minute,
  openControl,
} from '../helpers/trusted-node.js';

const childPath = fileURLToPath(
  new URL('../fixtures/trusted-node-child.js', import.meta.url),
);
const source = fileURLToPath(
  new URL('../fixtures/apps/trusted-node/', import.meta.url),
);
const unix = process.platform === 'win32' ? test.skip : test;
/** @typedef {ReturnType<typeof spawnCrashChild>} Child */
/** @typedef {import('../../src/core/runtime/trusted-nodes/registry.js').Lease} Lease */

/** @param {Child} child @param {string} kind */
function message(child, kind) {
  return waitForCrashChildMessage(
    child,
    (entry) => entry.kind === kind,
    kind,
    65_000,
  );
}

/**
 * A worker which completes mutual TLS, answers with a hello and never serves
 * an assignment. By default it then ends the connection.
 * @param {string} root
 * @param {import('../../src/core/runtime/trusted-nodes/registry.js').Grant} grant
 */
async function openHelloWorker(root, grant) {
  const { key, cert, peerCert } = credentials(root);
  const worker = {
    port: 0,
    /** @type {number[]} */
    connectedAt: [],
    /** @type {import('node:tls').TLSSocket | undefined} */
    socket: undefined,
    /** @type {(socket: import('node:tls').TLSSocket, hello: Record<string, any>) => void} */
    answer: (socket, hello) => {
      socket.end(`${JSON.stringify(hello)}\n`);
    },
    // The coordinator closes its own side only after it has seen this end.
    async hangUp() {
      if (!worker.socket) throw new Error('No coordinator connection.');
      const closed = once(worker.socket, 'close');
      worker.socket.end();
      await closed;
    },
    async close() {
      worker.socket?.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
  const server = createTlsServer(
    {
      key,
      cert,
      ca: peerCert,
      requestCert: true,
      rejectUnauthorized: true,
      minVersion: 'TLSv1.3',
    },
    (socket) => {
      worker.connectedAt.push(performance.now());
      worker.socket = socket;
      socket.on('error', () => socket.destroy());
      socket.resume();
      worker.answer(socket, {
        version: 1,
        challenge: randomBytes(32).toString('base64url'),
        grantId: grantId(grant),
        capabilities: trustedNodeCapabilities(),
      });
    },
  );
  server.listen(0, host);
  await once(server, 'listening');
  const address = /** @type {import('node:net').AddressInfo} */ (
    server.address()
  );
  worker.port = address.port;
  return worker;
}

/** @param {Parameters<typeof openControl>[2]} [intercept] */
async function fixture(intercept) {
  /** @type {Child[]} */
  const children = [];
  /** @type {ReturnType<typeof createIsolatedAuthoredAppFixture>[]} */
  const roots = [];
  const node = () => {
    const result = createIsolatedAuthoredAppFixture(source, {
      prefix: 'wharfie-trusted-',
    });
    roots.push(result);
    return result.root;
  };
  /** @type {Array<() => Promise<unknown> | void>} */
  const close = [];
  async function cleanup() {
    await Promise.all(children.map((child) => cleanupCrashChild(child)));
    try {
      await Promise.all(close.map((callback) => callback()));
    } finally {
      cleanupIsolatedAuthoredAppFixtures(roots);
    }
  }
  try {
    const external = node();
    const primary = node();
    const successor = node();
    const worker = node();
    const loaded = await loadPreparedDurableExecution({
      dir: join(external, 'app'),
      workflow: 'count',
    });
    close.push(() => loaded.cleanup?.());
    const { execution } = loaded;
    const { revisionId } = resolveManifestActivityExecutionIdentity(execution);
    const grant = {
      appId,
      revisionId,
      activityId: 'increment',
      deploymentId: 'test-site',
      nodeId: 'east',
      required: trustedNodeCapabilities(),
      workerPin: generateIdentity(worker).pin,
      coordinatorPin: generateIdentity(primary).pin,
    };
    copyFileSync(join(worker, 'cert.pem'), join(primary, 'peer.pem'));
    copyFileSync(join(primary, 'cert.pem'), join(worker, 'peer.pem'));
    // Independent provisioning, done BEFORE primary starts.
    for (const name of ['key.pem', 'cert.pem', 'peer.pem']) {
      copyFileSync(join(primary, name), join(successor, name));
    }
    const { context, ledger } = openControl(
      external,
      join(external, 'provider'),
      intercept,
    );
    close.push(() => context.db.close());
    const registry = createTrustedNodeRegistry(context);
    const authorities = createCoordinatorAuthority(context);
    async function acquire(coordinatorId = 'resident') {
      const result = await authorities.acquire({
        appId,
        coordinatorId,
        requestId: 'start',
      });
      const token = createCoordinatorAuthorityToken(result.authority);
      return { bound: ledger.bindCoordinatorAuthority(token), token };
    }
    /** @param {string} cwd @param {Record<string,any>} options */
    function spawn(cwd, options) {
      const handle = spawnCrashChild({
        childPath,
        cwd,
        options: { grant, ...options },
      });
      children.push(handle);
      return handle;
    }
    async function launchWorker(autoRedeem = true) {
      const child = spawn(worker, { mode: 'worker' });
      child.child.on(
        'message',
        async (/** @type {Record<string,any>} */ request) => {
          if (!autoRedeem || request.kind !== 'redeem') return;
          const lease = /** @type {Lease} */ (request.lease);
          const accepted = await advanceNodeLease(
            context,
            grant,
            lease,
            'consume',
          ).catch(() => false);
          if (child.child.connected)
            child.child.send({ assignmentId: lease.assignmentId, accepted });
        },
      );
      const { port } = await message(child, 'online');
      return { child, port };
    }
    const entries = () =>
      readFileSync(join(worker, 'entries'), 'utf8')
        .trim()
        .split('\n')
        .map(Number);
    return {
      grant,
      primary,
      successor,
      worker,
      node,
      cleanup,
      context,
      ledger,
      registry,
      authorities,
      execution,
      acquire,
      launchWorker,
      entries,
      /** @param {string} root @param {Record<string,any>} options */
      coordinator: (root, options) =>
        spawn(root, { external: join(external, 'provider'), ...options }),
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

describe('trusted workflow dispatch', () => {
  unix(
    'requires exclusive enrollment, real mutual TLS, exact placement and irreversible revocation',
    async () => {
      const f = await fixture();
      try {
        const { token } = await f.acquire();
        const { registry, grant, execution } = f;
        expect(await registry.inspect(grant)).toBe('ABSENT');
        await registry.enroll(grant, token);
        await expect(registry.enroll(grant, token)).rejects.toThrow();
        const other = f.node();
        const rotated = {
          ...grant,
          nodeId: 'west',
          workerPin: generateIdentity(other).pin,
        };
        await expect(
          registry.enroll({ ...rotated, deploymentId: 'foreign' }, token),
        ).rejects.toThrow();
        await expect(
          registry.inspect({ ...grant, revisionId: fixtureId('wrv1') }),
        ).rejects.toThrow('mismatch');
        expect(() =>
          validateGrant({
            ...grant,
            required: { ...grant.required, gpu: true },
          }),
        ).toThrow();
        const credentialsA = credentials(f.primary);
        const listen = { host, port: 0 };
        for (const wrong of [
          { ...grant, revisionId: fixtureId('wrv1') },
          {
            ...grant,
            required: {
              ...grant.required,
              platform: process.platform === 'darwin' ? 'linux' : 'darwin',
            },
          },
        ]) {
          await expect(
            openTrustedNode({
              grant: wrong,
              credentials: credentials(f.worker),
              listen,
              execution,
              consume: async () => {
                throw new Error('Unexpected lease redemption.');
              },
            }),
          ).rejects.toThrow('does not satisfy');
        }
        const { port } = await f.launchWorker();
        const endpoint = { host, port };
        expect(() =>
          createTrustedWorkflowDispatch({
            grant,
            deploymentId: 'other',
            endpoint,
            credentials: credentialsA,
            control: f.context,
          }),
        ).toThrow('deployment mismatch');
        // Both peers have locally consistent pins, but the worker does not trust
        // this client's leaf. The TLS handshake must reject it.
        copyFileSync(join(f.worker, 'cert.pem'), join(other, 'peer.pem'));
        await expect(
          connectTrustedNode(endpoint, credentials(other), {
            ...grant,
            coordinatorPin: rotated.workerPin,
          }),
        ).rejects.toThrow('authentication');
        await expect(
          connectTrustedNode(endpoint, credentialsA, {
            ...grant,
            activityId: 'other',
          }),
        ).rejects.toThrow('placement');
        await registry.revoke(grant, token);
        await expect(
          registry.enroll({ ...grant, nodeId: 'alias' }, token),
        ).rejects.toThrow();
        await expect(
          registry.enroll({ ...rotated, nodeId: grant.nodeId }, token),
        ).rejects.toThrow();
        await registry.enroll(rotated, token);
        expect(await registry.inspect(grant)).toBe('REVOKED');
        expect(await registry.inspect(rotated)).toBe('ACTIVE');
        expect(existsSync(join(f.worker, 'entries'))).toBe(false);
      } finally {
        await f.cleanup();
      }
    },
    90_000,
  );

  unix(
    'a broken transport after entry leaves the worker alive and fences replay on rejoin',
    async () => {
      const f = await fixture();
      /** @type {Set<import('node:net').Socket>} */
      const sockets = new Set();
      const link = createServer();
      /** @type {ReturnType<typeof driveResident> | undefined} */
      let running;
      try {
        const { bound, token } = await f.acquire();
        await f.registry.enroll(f.grant, token);
        const { child, port } = await f.launchWorker();
        // Relay sealed TLS records. Disconnect only this connection, leaving
        // the worker, the parent redemption channel and both identities intact.
        link.on('connection', (client) => {
          const server = connect(port, host);
          for (const socket of [client, server]) {
            sockets.add(socket);
            socket.on('error', () => socket.destroy());
            socket.once('close', () => {
              sockets.delete(socket);
              client.destroy();
              server.destroy();
            });
          }
          client.pipe(server).pipe(client);
        });
        link.listen(0, host);
        await once(link, 'listening');
        const address = link.address();
        if (!address || typeof address === 'string') {
          throw new Error('No port.');
        }
        const drive = {
          ledger: bound,
          context: f.context,
          execution: f.execution,
          grant: f.grant,
          root: f.primary,
          observedAt: minute,
        };
        const start = (/** @type {boolean} */ wait) =>
          startDurableManifestWorkflow({
            ledger: bound,
            execution: f.execution,
            workflowId: 'count',
            idempotencyKey: wait ? 'lost-link' : 'new-work',
            input: { value: wait ? 30 : 50, wait },
          });
        const interrupted = await start(true);
        const startedAt = performance.now();
        running = driveResident({
          ...drive,
          port: address.port,
          stopAfter: 1,
        });
        const premature = running.then(() => {
          throw new Error('Settled before the transport cut.');
        });
        const deadline = Date.now() + 15_000;
        const log = join(f.worker, 'entries');
        // Creation precedes the write. Wait for the complete physical record.
        do {
          await Promise.race([delay(25), premature]);
          if (existsSync(log) && readFileSync(log, 'utf8').endsWith('\n')) {
            break;
          }
        } while (Date.now() < deadline);
        expect(readFileSync(log, 'utf8')).toBe('30\n');
        expect(sockets.size).toBe(2);
        for (const socket of sockets) expect(socket.readyState).toBe('open');
        for (const socket of sockets) socket.destroy();
        await running;
        // The session's own 30-second timeout would also leave a blocked run.
        expect(performance.now() - startedAt).toBeLessThan(30_000);
        expect(child.exit).toBeUndefined();
        const blocked = {
          run: { status: 'BLOCKED' },
          invocations: [{ status: 'UNCERTAIN' }],
          attempts: [{ status: 'ABANDONED', generation: 1 }],
        };
        const rebuild = () => bound.rebuildRun(interrupted.runId);
        expect(await rebuild()).toMatchObject(blocked);
        expect(await start(true)).toMatchObject({
          runId: interrupted.runId,
          outcome: { applied: false },
        });
        expect(await rebuild()).toMatchObject(blocked);
        const fresh = await start(false);
        await driveResident({ ...drive, port, stopAfter: 2 });
        expect(f.entries()).toEqual([30, 50, 51]);
        const result = await bound.readRunOutput({ appId, runId: fresh.runId });
        expect(result).toMatchObject({
          snapshot: { status: 'COMPLETED' },
          outputs: [
            { value: { value: 51 } },
            { value: { value: 52, pid: child.child.pid } },
          ],
        });
        expect(await rebuild()).toMatchObject(blocked);
      } finally {
        for (const socket of sockets) socket.destroy();
        if (link.listening) await new Promise((resolve) => link.close(resolve));
        // A failed entry check can leave the resident using the fixture store.
        if (running) await Promise.allSettled([running]);
        await f.cleanup();
      }
    },
    90_000,
  );

  unix(
    'rejects replay while STARTED, blocks a killed worker, then completes fresh work on rejoin',
    async () => {
      /** @type {(() => Promise<void>) | undefined} */
      let beforeConsume;
      const f = await fixture(async (tx, write) => {
        if (
          beforeConsume &&
          tx.putRequests?.some(({ record }) => record.status === 'CONSUMED')
        ) {
          const close = beforeConsume;
          beforeConsume = undefined;
          await close();
        }
        await write();
      });
      try {
        const { bound, token } = await f.acquire();
        await f.registry.enroll(f.grant, token);
        const { child, port } = await f.launchWorker(false);
        const work = {
          ledger: bound,
          context: f.context,
          execution: f.execution,
          grant: f.grant,
          root: f.primary,
          observedAt: minute,
        };
        const start = (/** @type {boolean} */ wait) =>
          startDurableManifestWorkflow({
            ledger: bound,
            execution: f.execution,
            workflowId: 'count',
            idempotencyKey: wait ? 'interrupted' : 'fresh',
            input: { value: 10, wait },
          });
        const { runId } = await start(true);
        const interrupted = driveResident({ ...work, port, stopAfter: 1 });
        const premature = interrupted.then(() => {
          throw new Error('Unexpected settlement before entry.');
        });
        const { lease } = await Promise.race([
          message(child, 'redeem'),
          premature,
        ]);
        const consume = (/** @type {Lease} */ candidate) =>
          advanceNodeLease(f.context, f.grant, candidate, 'consume');
        // Substitute coordinates while the real lease is still ISSUED. Even
        // recomputing a well-formed token must not authorize the wrong attempt.
        const other = { ...lease, generation: lease.generation + 1 };
        await expect(
          consume({ ...other, fencingToken: nodeAttemptToken(other) }),
        ).rejects.toMatchObject({ name: 'ConditionalCheckFailedException' });
        await expect(
          consume({ ...lease, assignmentId: fixtureId('wtna1') }),
        ).rejects.toMatchObject({ name: 'ConditionalCheckFailedException' });
        // Recovery closes *after* the broker's read but before its write.
        // The worker must still have an unspent lease and no physical entry.
        const barrier = createCoordinatorQuiescenceBarrier(f.context);
        beforeConsume = async () => {
          await barrier.close({
            authority: token,
            predecessor: null,
            requestId: 'recovery-race',
          });
        };
        await expect(consume(lease)).rejects.toThrow(/recovery/);
        const closed = await barrier.get({ appId });
        if (closed?.state !== 'CLOSED')
          throw new Error('Missing recovery cut.');
        await barrier.reopen({
          authority: token,
          predecessor: closed,
          requestId: 'recovery-resolved',
        });
        expect(existsSync(join(f.worker, 'entries'))).toBe(false);
        const accepted = await consume(lease);
        await expect(consume(lease)).rejects.toMatchObject({
          name: 'ConditionalCheckFailedException',
        });
        child.child.send({ assignmentId: lease.assignmentId, accepted });
        const deadline = Date.now() + 15_000;
        while (
          !existsSync(join(f.worker, 'entries')) &&
          Date.now() < deadline
        ) {
          await Promise.race([delay(25), premature]);
        }
        expect(f.entries()).toEqual([10]);
        expect(await killCrashChild(child)).toMatchObject({
          signal: 'SIGKILL',
        });
        await interrupted;
        expect(await bound.rebuildRun(runId)).toMatchObject({
          run: { status: 'BLOCKED' },
          invocations: [{ status: 'UNCERTAIN' }],
          attempts: [{ status: 'ABANDONED', generation: 1 }],
        });
        const next = await f.launchWorker();
        const fresh = await start(false);
        await driveResident({ ...work, port: next.port, stopAfter: 2 });
        expect(f.entries()).toEqual([10, 10, 11]);
        const first = await message(next.child, 'redeem');
        expect(
          await bound.readActivityAttemptLogPage({
            appId,
            runId: fresh.runId,
            attemptId: first.lease.attemptId,
          }),
        ).toMatchObject({
          items: [{ level: 'info', message: 'Physical counter entry' }],
        });
        expect(
          await bound.readRunOutput({ appId, runId: fresh.runId }),
        ).toMatchObject({
          snapshot: { status: 'COMPLETED' },
          outputs: [
            { value: { value: 11 } },
            { value: { value: 12, pid: next.child.child.pid } },
          ],
        });
        expect((await bound.rebuildRun(runId))?.attempts).toHaveLength(1);
      } finally {
        await f.cleanup();
      }
    },
    90_000,
  );

  unix(
    'revocation racing a real remote terminal wins the transaction and blocks redispatch',
    async () => {
      let rejected = 0;
      /** @type {(() => Promise<void>) | undefined} */
      let revoke;
      const f = await fixture(async (tx, write) => {
        if (
          !tx.putRequests?.some(
            ({ record }) =>
              record.record_type === 'execution_ledger_attempt_projection' &&
              record.status === 'COMPLETED',
          )
        )
          return write();
        if (revoke) await revoke();
        revoke = undefined;
        await write().catch((error) => {
          if (error.name === 'ConditionalCheckFailedException') rejected++;
          throw error;
        });
      });
      try {
        const { bound, token } = await f.acquire();
        await f.registry.enroll(f.grant, token);
        const { port } = await f.launchWorker();
        const { runId } = await startDurableManifestWorkflow({
          ledger: bound,
          execution: f.execution,
          workflowId: 'count',
          idempotencyKey: 'revoked',
          input: { value: 5 },
        });
        revoke = () => f.registry.revoke(f.grant, token);
        const resident = {
          ledger: bound,
          context: f.context,
          execution: f.execution,
          grant: f.grant,
          root: f.primary,
          port,
          observedAt: minute,
          stopAfter: 1,
        };
        await driveResident(resident);
        expect(rejected).toBeGreaterThan(0);
        expect(await bound.rebuildRun(runId)).toMatchObject({
          run: { status: 'BLOCKED' },
          invocations: [{ status: 'UNCERTAIN' }],
        });
        const fresh = await startDurableManifestWorkflow({
          ledger: bound,
          execution: f.execution,
          workflowId: 'count',
          idempotencyKey: 'after-revoke',
          input: { value: 7 },
        });
        await expect(driveResident(resident)).rejects.toThrow('not authorized');
        expect((await bound.rebuildRun(fresh.runId))?.attempts).toEqual([]);
        expect(f.entries()).toEqual([5]);
      } finally {
        await f.cleanup();
      }
    },
    90_000,
  );

  unix(
    'an admission pause drains accepted remote work without losing its result',
    async () => {
      /** @type {(() => Promise<unknown>) | undefined} */
      let pause;
      const f = await fixture(async (tx, write) => {
        const terminal = tx.putRequests?.some(
          ({ record }) =>
            record.record_type === 'execution_ledger_attempt_projection' &&
            record.status === 'COMPLETED',
        );
        if (terminal && pause) {
          const close = pause;
          pause = undefined;
          await close();
        }
        await write();
      });
      try {
        const sessionId = createLedgerServiceSessionId();
        const { bound, token } = await f.acquire(sessionId);
        await f.registry.enroll(f.grant, token);
        const { port } = await f.launchWorker();
        const { runId } = await startDurableManifestWorkflow({
          ledger: bound,
          execution: f.execution,
          workflowId: 'count',
          idempotencyKey: 'paused',
          input: { value: 20 },
        });
        /** @type {Record<string, any> | undefined} */
        let paused;
        await driveResident({
          ledger: bound,
          context: f.context,
          execution: f.execution,
          grant: f.grant,
          root: f.primary,
          port,
          observedAt: minute,
          stopAfter: 2,
          sessionId,
          onCommands: (command) => {
            pause = async () => {
              const request = {
                action: /** @type {const} */ ('pause'),
                appId,
                revisionId: f.grant.revisionId,
                expectedVersion: 0,
              };
              paused = await command(
                LOCAL_ADMISSION_COMMAND,
                admissionRequestId(request),
                request,
              );
            };
          },
        });
        expect(paused).toMatchObject({ state: 'CLOSED', version: 1 });
        // The first terminal straddles the close. The second step is claimed,
        // redeemed and settled entirely within the paused generation.
        expect(await bound.readRunOutput({ appId, runId })).toMatchObject({
          snapshot: { status: 'COMPLETED' },
          outputs: [{ value: { value: 21 } }, { value: { value: 22 } }],
        });
        expect(f.entries()).toEqual([20, 21]);
      } finally {
        await f.cleanup();
      }
    },
    90_000,
  );

  unix(
    'an operator cancellation reaches the remote handler and settles CANCELLED',
    async () => {
      /** @type {() => void} */
      let markLogged = () => {};
      const logged = new Promise((resolve) => {
        markLogged = () => resolve(undefined);
      });
      // Cancel a handler that is only waiting. A log append racing the
      // cancellation can lose its attempt-version fence, as it can locally.
      const f = await fixture(async (tx, write) => {
        await write();
        if (
          tx.putRequests?.some(({ record }) =>
            String(record.sort_key).startsWith(
              EXECUTION_LEDGER_ATTEMPT_LOG_ENTRY_SORT_KEY_PREFIX,
            ),
          )
        )
          markLogged();
      });
      try {
        const { bound, token } = await f.acquire();
        await f.registry.enroll(f.grant, token);
        const { port } = await f.launchWorker();
        const { runId } = await startDurableManifestWorkflow({
          ledger: bound,
          execution: f.execution,
          workflowId: 'count',
          idempotencyKey: 'cancelled',
          input: { value: 30, wait: true },
        });
        /** @type {import('../helpers/trusted-node.js').OwnerCommand | undefined} */
        let command;
        const drained = driveResident({
          ledger: bound,
          context: f.context,
          execution: f.execution,
          grant: f.grant,
          root: f.primary,
          port,
          observedAt: minute,
          stopAfter: 1,
          onCommands: (send) => {
            command = send;
          },
        });
        await Promise.race([
          logged,
          drained.then(() => {
            throw new Error('Unexpected settlement before cancellation.');
          }),
        ]);
        expect(f.entries()).toEqual([30]);
        expect(
          await command?.(EXECUTION_LEDGER_CANCEL_OWNER_COMMAND, 'stop', {
            runId,
          }),
        ).toMatchObject({
          outcome: 'cancellation-requested',
          delivery: 'started',
        });
        await drained;
        expect(await bound.rebuildRun(runId)).toMatchObject({
          run: { status: 'CANCELLED' },
          invocations: [{ status: 'CANCELLED' }],
          attempts: [{ status: 'CANCELLED', generation: 1 }],
        });
        expect(f.entries()).toEqual([30]);
      } finally {
        await f.cleanup();
      }
    },
    90_000,
  );

  unix(
    'returns evidence for the largest input and output the workflow ledger admits',
    async () => {
      const f = await fixture();
      try {
        const { token } = await f.acquire();
        const { child, port } = await f.launchWorker(false);
        const peer = await connectTrustedNode(
          { host, port },
          credentials(f.primary),
          f.grant,
        );
        const padding = 'x'.repeat(WORKFLOW_ACTIVITY_REQUEST_MAX_BYTES - 1024);
        const runId = fixtureId('wfr');
        const invocationId = fixtureId('wfi');
        const fencingToken = nodeAttemptToken({
          authority: token,
          generation: 1,
          grantId: grantId(f.grant),
          runId,
          invocationId,
          challenge: peer.challenge,
        });
        const evidence = peer.execute(
          {
            authority: token,
            generation: 1,
            challenge: peer.challenge,
            start: {
              protocol: ACTIVITY_PROTOCOL_NAME,
              protocolVersion: ACTIVITY_PROTOCOL_VERSION,
              type: 'start',
              revisionId: f.grant.revisionId,
              activityId: f.grant.activityId,
              runId,
              invocationId,
              attemptId: fixtureId('wla'),
              fencingToken,
              input: { value: 50, padding },
              caller: { metadata: {} },
            },
          },
          new AbortController().signal,
          async () => {},
        );
        // Only the transport is under test; the lease has its own cases.
        const redeemed = message(child, 'redeem').then(({ lease }) => {
          const { assignmentId } = lease;
          child.child.send({ assignmentId, accepted: assignmentId });
        });
        const [{ status, terminal }] = await Promise.all([evidence, redeemed]);
        expect(status).toBe('completed');
        expect(terminal.result.value).toBe(51);
        expect(terminal.result.padding).toHaveLength(padding.length);
        expect(f.entries()).toEqual([50]);
      } finally {
        await f.cleanup();
      }
    },
    90_000,
  );

  unix(
    'keeps work queued while its worker is unreachable, and stops while connecting',
    async () => {
      const f = await fixture();
      // Accepts TCP but never answers the TLS handshake.
      const silent = createServer();
      try {
        silent.listen(0, host);
        await once(silent, 'listening');
        const address = /** @type {import('node:net').AddressInfo} */ (
          silent.address()
        );
        const { bound, token } = await f.acquire();
        await f.registry.enroll(f.grant, token);
        const { runId } = await startDurableManifestWorkflow({
          ledger: bound,
          execution: f.execution,
          workflowId: 'count',
          idempotencyKey: 'outage',
          input: { value: 60 },
        });
        const resident = {
          ledger: bound,
          context: f.context,
          execution: f.execution,
          grant: f.grant,
          root: f.primary,
          observedAt: minute,
        };
        const untouched = {
          run: { status: 'RUNNING' },
          invocations: [{ status: 'RUNNABLE' }],
          attempts: [],
        };

        const stop = new AbortController();
        const connecting = once(silent, 'connection');
        const stopping = driveResident({
          ...resident,
          port: address.port,
          signal: stop.signal,
          stopAfter: 1,
        });
        const [socket] = await connecting;
        const stoppedAt = Date.now();
        stop.abort();
        await stopping;
        // Well inside the 30-second session bound that used to hold shutdown.
        expect(Date.now() - stoppedAt).toBeLessThan(15_000);
        socket.destroy();
        expect(await bound.rebuildRun(runId)).toMatchObject(untouched);

        await new Promise((resolve) => silent.close(resolve));
        // The port is now closed. Two refused dispatches leave the resident
        // alive and the exact activation unclaimed.
        await driveResident({ ...resident, port: address.port, stopAfter: 2 });
        expect(await bound.rebuildRun(runId)).toMatchObject(untouched);

        const { port } = await f.launchWorker();
        await driveResident({ ...resident, port, stopAfter: 2 });
        expect(await bound.readRunOutput({ appId, runId })).toMatchObject({
          snapshot: { status: 'COMPLETED' },
          outputs: [{ value: { value: 61 } }, { value: { value: 62 } }],
        });
        expect(f.entries()).toEqual([60, 61]);
      } finally {
        silent.close();
        await f.cleanup();
      }
    },
    120_000,
  );

  unix(
    'keeps work queued when its worker disconnects between a valid hello and the claim',
    async () => {
      const f = await fixture();
      /** @type {Awaited<ReturnType<typeof openHelloWorker>> | undefined} */
      let worker;
      try {
        const { bound, token } = await f.acquire();
        await f.registry.enroll(f.grant, token);
        worker = await openHelloWorker(f.worker, f.grant);
        const { runId } = await startDurableManifestWorkflow({
          ledger: bound,
          execution: f.execution,
          workflowId: 'count',
          idempotencyKey: 'disconnected',
          input: { value: 70 },
        });
        const resident = {
          ledger: bound,
          context: f.context,
          execution: f.execution,
          grant: f.grant,
          root: f.primary,
          observedAt: minute,
        };
        // The resident survives the first connection to make a second one.
        await driveResident({ ...resident, port: worker.port, stopAfter: 2 });
        const [first, second, ...others] = worker.connectedAt;
        expect(others).toEqual([]);
        expect(second - first).toBeGreaterThan(900);
        expect(await bound.rebuildRun(runId)).toMatchObject({
          run: { status: 'RUNNING' },
          invocations: [{ status: 'RUNNABLE', generation: 0 }],
          attempts: [],
        });

        const { port } = await f.launchWorker();
        await driveResident({ ...resident, port, stopAfter: 2 });
        expect(await bound.rebuildRun(runId)).toMatchObject({
          run: { status: 'COMPLETED' },
          attempts: [
            { status: 'COMPLETED', generation: 1 },
            { status: 'COMPLETED', generation: 1 },
          ],
        });
        expect(f.entries()).toEqual([70, 71]);
      } finally {
        await worker?.close();
        await f.cleanup();
      }
    },
    90_000,
  );

  unix(
    'separates a lost connection from a refused claim, a claimed attempt and a refused worker',
    async () => {
      /** @type {((write: () => Promise<void>) => Promise<void>) | undefined} */
      let onClaim;
      const f = await fixture(async (tx, write) => {
        const claim = tx.putRequests?.some(
          ({ record }) =>
            record.record_type === 'execution_ledger_attempt_projection' &&
            record.status === 'CLAIMED',
        );
        if (!claim || !onClaim) return await write();
        const intercept = onClaim;
        onClaim = undefined;
        await intercept(write);
      });
      /** @type {Awaited<ReturnType<typeof openHelloWorker>> | undefined} */
      let opened;
      try {
        const { bound, token } = await f.acquire();
        await f.registry.enroll(f.grant, token);
        const worker = await openHelloWorker(f.worker, f.grant);
        opened = worker;
        const start = (/** @type {string} */ idempotencyKey) =>
          startDurableManifestWorkflow({
            ledger: bound,
            execution: f.execution,
            workflowId: 'count',
            idempotencyKey,
            input: { value: 1 },
          });
        const drive = (/** @type {number} */ stopAfter) =>
          driveResident({
            ledger: bound,
            context: f.context,
            execution: f.execution,
            grant: f.grant,
            root: f.primary,
            port: worker.port,
            observedAt: minute,
            stopAfter,
          });
        const { runId } = await start('boundary');
        const untouched = {
          run: { status: 'RUNNING' },
          invocations: [{ status: 'RUNNABLE', generation: 0 }],
          attempts: [],
        };

        // Without a valid hello the peer may have refused this identity.
        const endAfterHello = worker.answer;
        worker.answer = (socket) => socket.end();
        await expect(drive(1)).rejects.toThrow('authentication or placement');
        worker.answer = (socket, hello) =>
          endAfterHello(socket, { ...hello, grantId: fixtureId('wtng1') });
        await expect(drive(1)).rejects.toThrow('authentication or placement');
        expect(await bound.rebuildRun(runId)).toMatchObject(untouched);

        // The run head moved under the first claim, then the worker left.
        worker.answer = (socket, hello) => {
          socket.write(`${JSON.stringify(hello)}\n`);
        };
        onClaim = async () => {
          await worker.hangUp();
          throw Object.assign(new Error('Conflict.'), {
            name: 'ConditionalCheckFailedException',
          });
        };
        await drive(1);
        expect(onClaim).toBeUndefined();
        expect(await bound.rebuildRun(runId)).toMatchObject(untouched);

        // A recorded claim is released with its evidence, not forgotten. It
        // waits like any other lost connection before the next generation.
        onClaim = async (write) => {
          await write();
          await worker.hangUp();
        };
        worker.connectedAt.length = 0;
        const answer = worker.answer;
        worker.answer = (socket, hello) =>
          worker.connectedAt.length === 1
            ? answer(socket, hello)
            : endAfterHello(socket, hello);
        await drive(2);
        const [first, second] = worker.connectedAt;
        expect(second - first).toBeGreaterThan(900);
        expect(await bound.rebuildRun(runId)).toMatchObject({
          run: { status: 'RUNNING' },
          invocations: [{ status: 'RUNNABLE', generation: 1 }],
          attempts: [{ status: 'ABANDONED', generation: 1 }],
        });

        // Losing the worker must not hide that its grant refused the claim.
        worker.answer = answer;
        onClaim = async (write) => {
          await f.registry.revoke(f.grant, token);
          await worker.hangUp();
          await write();
        };
        await expect(drive(1)).rejects.toThrow('Could not claim');
        expect((await bound.rebuildRun(runId))?.attempts).toHaveLength(1);
        expect(existsSync(join(f.worker, 'entries'))).toBe(false);
      } finally {
        await opened?.close();
        await f.cleanup();
      }
    },
    90_000,
  );

  unix(
    'an unreachable worker holds back only its own queue and keeps being retried',
    async () => {
      const f = await fixture();
      const previousRoot = process.env.TRUSTED_NODE_TEST_ROOT;
      const closed = createServer();
      try {
        closed.listen(0, host);
        await once(closed, 'listening');
        const address = /** @type {import('node:net').AddressInfo} */ (
          closed.address()
        );
        await new Promise((resolve) => closed.close(resolve));
        const { bound, token } = await f.acquire();
        await f.registry.enroll(f.grant, token);
        const start = (/** @type {number} */ value) =>
          startDurableManifestWorkflow({
            ledger: bound,
            execution: f.execution,
            workflowId: 'count',
            idempotencyKey: `queued-${value}`,
            input: { value },
          });
        const oldest = await start(80);
        const sibling = await start(90);
        // Same activity, submitted last, but a manual run is always local.
        const input = { value: 5 };
        const actor = { kind: 'operator', id: 'fixture' };
        const manual = await submitDurableManifestActivity({
          ledger: bound,
          execution: f.execution,
          activityName: 'increment',
          idempotencyKey: 'later',
          input,
          actor,
        });
        /** @type {Array<{runId: string, at: number}>} */
        const dispatched = [];
        const onDispatch = (/** @type {string} */ runId) => {
          dispatched.push({ runId, at: performance.now() });
        };
        const resident = {
          ledger: bound,
          context: f.context,
          execution: f.execution,
          grant: f.grant,
          root: f.primary,
          observedAt: minute,
          onDispatch,
        };
        process.env.TRUSTED_NODE_TEST_ROOT = f.primary;
        await driveResident({
          ...resident,
          port: address.port,
          stopAfter: 3,
          // The ordinary manual runner and executor. Only the unused
          // application-state store is left out.
          runActivity: async ({ ledger, execution, runId, signal }) => {
            onDispatch(runId);
            const { revisionId } = f.grant;
            const activityName = 'increment';
            const outcome = await runManualLedgerActivity({
              ledger,
              runId,
              appId,
              revisionId,
              activityId: activityName,
              input,
              actor,
              ...(signal && { signal }),
              executeAttempt: async (startFrame, options) =>
                await invokeManifestActivityAttemptWithStart({
                  execution,
                  activityName,
                  startFrame,
                  ...options,
                }),
            });
            return { appId, revisionId, activityName, runId, outcome };
          },
        });
        expect(dispatched.map(({ runId }) => runId)).toEqual([
          oldest.runId,
          manual.runId,
          oldest.runId,
          oldest.runId,
        ]);
        // Every retry waits its turn, even with a 10ms resident poll.
        const [first, , second, third] = dispatched;
        expect(second.at - first.at).toBeGreaterThan(900);
        expect(third.at - second.at).toBeGreaterThan(900);
        expect(await bound.rebuildRun(manual.runId)).toMatchObject({
          run: { status: 'COMPLETED' },
          attempts: [{ status: 'COMPLETED', generation: 1 }],
        });
        expect(readFileSync(join(f.primary, 'entries'), 'utf8')).toBe('5\n');
        for (const { runId } of [oldest, sibling]) {
          expect(await bound.rebuildRun(runId)).toMatchObject({
            invocations: [{ status: 'RUNNABLE', generation: 0 }],
            attempts: [],
          });
        }

        const { port } = await f.launchWorker();
        await driveResident({ ...resident, port, stopAfter: 4 });
        for (const { runId } of [oldest, sibling]) {
          expect((await bound.rebuildRun(runId))?.run.status).toBe('COMPLETED');
        }
        expect(f.entries().sort((a, b) => a - b)).toEqual([80, 81, 90, 91]);
      } finally {
        if (previousRoot === undefined) {
          delete process.env.TRUSTED_NODE_TEST_ROOT;
        } else {
          process.env.TRUSTED_NODE_TEST_ROOT = previousRoot;
        }
        closed.close();
        await f.cleanup();
      }
    },
    120_000,
  );

  for (const partition of [false, true]) {
    unix(
      `${partition ? 'partition and stale terminal' : 'SIGKILL after claim'}: RVN takeover restores the schedule and only eligible workflow work`,
      async () => {
        const f = await fixture();
        try {
          const { child, port } = await f.launchWorker();
          const primary = f.coordinator(f.primary, {
            mode: 'primary',
            partition,
            port,
          });
          const cut = await message(primary, 'checkpoint');
          expect(cut.recordVersion).toBeGreaterThan(1);
          expect(f.entries()).toEqual(partition ? [40, 41] : [40]);
          if (!partition) {
            expect(await killCrashChild(primary)).toMatchObject({
              signal: 'SIGKILL',
            });
          }
          const successor = f.coordinator(f.successor, {
            mode: 'successor',
            partition,
            port,
            replacementInput: cut.receipt,
          });
          const takeover = await message(successor, 'takeover');
          expect(takeover).toMatchObject({
            epoch: cut.coordinatorAuthority.epoch + 1,
            policies: {
              [partition
                ? 'started-outcome-unknown'
                : 'recover-pre-start-claim']: 1,
            },
            transport: 'HYDRATED',
            readiness: 'ADOPTED',
          });
          expect(takeover.recordVersion).toBeGreaterThan(cut.recordVersion + 1);
          await expect(
            f.registry.revoke(f.grant, cut.coordinatorAuthority),
          ).rejects.toThrow();
          if (partition) {
            primary.child.send('rejoin');
            expect(await message(primary, 'stale-rejected')).toMatchObject({
              name: 'ConditionalCheckFailedException',
            });
            await killCrashChild(primary);
          }
          successor.child.send('admit');
          await message(successor, 'settled');
          expect(await waitForCrashChildExit(successor, 15_000)).toEqual({
            code: 0,
            signal: null,
          });
          const runs = await f.ledger.listRuns({ appId, limit: 10 });
          expect(runs.items).toHaveLength(2);
          const scheduled = runs.items.find((run) => run.runId !== cut.runId);
          const tick = await f.ledger.rebuildRun(scheduled?.runId);
          expect(tick).toMatchObject({
            run: {
              status: 'COMPLETED',
              trigger: { cause: { scheduledAt: minute + 60_000 } },
            },
            attempts: [
              { coordinatorEpoch: takeover.epoch },
              { coordinatorEpoch: takeover.epoch },
            ],
          });
          expect(
            await createScheduleControl(f.context).getCursor({
              appId,
              scheduleId: 'minute',
            }),
          ).toMatchObject({ horizon: minute + 60_000 });
          expect(
            await createCoordinatorQuiescenceBarrier(f.context).get({ appId }),
          ).toMatchObject({
            state: 'OPEN',
            authority: { epoch: takeover.epoch },
          });
          const retained = await f.ledger.rebuildRun(cut.runId);
          expect(retained?.run.status).toBe(
            partition ? 'BLOCKED' : 'COMPLETED',
          );
          expect(retained?.attempts).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                generation: 1,
                coordinatorEpoch: cut.coordinatorAuthority.epoch,
                status: 'COMPLETED',
              }),
              expect.objectContaining({
                generation: 1,
                coordinatorEpoch: cut.coordinatorAuthority.epoch,
                status: 'ABANDONED',
              }),
            ]),
          );
          if (!partition) {
            expect(retained?.attempts).toContainEqual(
              expect.objectContaining({
                generation: 2,
                coordinatorEpoch: takeover.epoch,
                status: 'COMPLETED',
              }),
            );
            expect(
              await f.ledger.readRunOutput({ appId, runId: cut.runId }),
            ).toMatchObject({
              outputs: [
                { value: { value: 41 } },
                { value: { value: 42, pid: child.child.pid } },
              ],
            });
          }
          expect(f.entries().sort((a, b) => a - b)).toEqual([40, 41, 100, 101]);
          expect(await f.authorities.get({ appId })).toMatchObject({
            status: 'RELEASED',
            epoch: takeover.epoch,
          });
        } finally {
          await f.cleanup();
        }
      },
      180_000,
    );
  }
});

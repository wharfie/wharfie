import { describe, expect, test } from '@jest/globals';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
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
import { resolveManifestActivityExecutionIdentity } from '../../src/core/runtime/app-runs.js';
import { startDurableManifestWorkflow } from '../../src/core/runtime/durable-workflow-host.js';
import { EXECUTION_LEDGER_CANCEL_OWNER_COMMAND } from '../../src/core/runtime/operator/execution-ledger-operator.js';
import { LOCAL_ADMISSION_COMMAND } from '../../src/core/runtime/services/local-admission.js';
import { createTrustedWorkflowDispatch } from '../../src/core/runtime/trusted-nodes/dispatch.js';
import {
  advanceNodeLease,
  createTrustedNodeRegistry,
  nodeAttemptToken,
  trustedNodeCapabilities,
  validateGrant,
} from '../../src/core/runtime/trusted-nodes/registry.js';
import {
  certificatePin,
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

/** @param {string} root */
function identity(root) {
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
  return certificatePin(readFileSync(join(root, 'cert.pem')));
}

/** @param {Child} child @param {string} kind */
function message(child, kind) {
  return waitForCrashChildMessage(
    child,
    (entry) => entry.kind === kind,
    kind,
    65_000,
  );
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
      workerPin: identity(worker),
      coordinatorPin: identity(primary),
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
          workerPin: identity(other),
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
              runId: 'run',
              invocationId: 'invocation',
              attemptId: 'attempt',
              fencingToken: 'fence',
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

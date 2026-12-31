import { describe, expect, test } from '@jest/globals';
import { join } from 'node:path';
import { connect as tlsConnect } from 'node:tls';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

import { loadPreparedDurableExecution } from '../../src/cli/app/load-durable-execution.js';
import createVanillaDB from '../../src/core/lib/db/adapters/vanilla.js';
import {
  createCoordinatorAuthority,
  createCoordinatorAuthorityToken,
} from '../../src/core/lib/db/tables/coordinator-authority.js';
import { createCoordinatorQuiescenceBarrier } from '../../src/core/lib/db/tables/coordinator-quiescence-barrier.js';
import { createExecutionLedger } from '../../src/core/lib/db/tables/execution-ledger.js';
import { createLocalExecutionPayloadStore } from '../../src/core/lib/payload-store/local.js';
import {
  ACTIVITY_PROTOCOL_NAME,
  ACTIVITY_PROTOCOL_VERSION,
} from '../../src/core/runtime/activity-protocol.js';
import { resolveManifestActivityExecutionIdentity } from '../../src/core/runtime/app-runs.js';
import { createCanonicalJsonSha256Id } from '../../src/core/runtime/content-id.js';
import { startDurableManifestWorkflow } from '../../src/core/runtime/durable-workflow-host.js';
import { createTrustedWorkflowDispatch } from '../../src/core/runtime/trusted-nodes/dispatch.js';
import {
  advanceNodeLease,
  assertPlacementAdmission,
  assignmentLease,
  consumedLeaseCheck,
  createTrustedNodeRegistry,
  grantId,
  nodeAttemptToken,
  trustedNodeCapabilities,
  validateGrant,
} from '../../src/core/runtime/trusted-nodes/registry.js';
import {
  certificatePin,
  connectTrustedNode,
  openTrustedNode,
  snapshotTrustedNodeCredentials,
  validateTrustedNodeEndpoint,
} from '../../src/core/runtime/trusted-nodes/transport.js';
import {
  cleanupIsolatedAuthoredAppFixtures,
  createIsolatedAuthoredAppFixture,
} from '../helpers/isolated-authored-app.js';
import { generateIdentity, host } from '../helpers/trusted-node.js';

const source = fileURLToPath(
  new URL('../fixtures/apps/trusted-node/', import.meta.url),
);
const tableName = 'trusted-node-hardening';
const unix = process.platform === 'win32' ? test.skip : test;

/** @param {string} prefix @param {string} label */
function makeId(prefix, label) {
  return createCanonicalJsonSha256Id({
    domain: `wharfie:test:hardening:${prefix}`,
    prefix,
    value: { label },
  });
}

describe('trusted node authorization, lease, dispatch, and transport hardening', () => {
  unix(
    'validates grants, certificates, endpoints, leases, and authority boundaries defensively',
    async () => {
      const dirA = createIsolatedAuthoredAppFixture(source, {
        prefix: 'wharfie-tn-hard-a-',
      });
      const dirB = createIsolatedAuthoredAppFixture(source, {
        prefix: 'wharfie-tn-hard-b-',
      });
      const db = createVanillaDB({ path: join(dirA.root, 'db') });
      try {
        const workerId = generateIdentity(dirA.root);
        const coordId = generateIdentity(dirB.root);
        const revisionId = makeId('wrv1', 'rev-1');
        const grant = {
          appId: 'trusted-counter',
          deploymentId: 'test-site',
          revisionId,
          activityId: 'increment',
          nodeId: 'east',
          workerPin: workerId.pin,
          coordinatorPin: coordId.pin,
          required: trustedNodeCapabilities(),
        };

        expect(() =>
          validateGrant({ ...grant, required: /** @type {any} */ (null) }),
        ).toThrow('placement must be a JSON object');

        // Reject multi-certificate PEM bundles so TLS `ca` cannot trust an unpinned second cert.
        const bundle = Buffer.concat([workerId.cert, coordId.cert]);
        expect(() => certificatePin(bundle)).toThrow('single leaf certificate');
        expect(() =>
          snapshotTrustedNodeCredentials(
            { key: coordId.key, cert: coordId.cert, peerCert: bundle },
            coordId.pin,
            workerId.pin,
          ),
        ).toThrow('single leaf certificate');
        expect(() =>
          certificatePin(/** @type {any} */ ('not-a-buffer')),
        ).toThrow('non-empty Buffer');

        // Endpoint validation rejects empty hosts and invalid ports instead of falling back to localhost.
        expect(() =>
          validateTrustedNodeEndpoint({ host: '', port: 443 }),
        ).toThrow('endpoint.host');
        expect(() =>
          validateTrustedNodeEndpoint({ host: ' 127.0.0.1 ', port: 443 }),
        ).toThrow('endpoint.host');
        expect(() =>
          validateTrustedNodeEndpoint({ host, port: 0 }, false),
        ).toThrow('endpoint.port');
        expect(validateTrustedNodeEndpoint({ host, port: 0 }, true)).toEqual({
          host,
          port: 0,
        });

        // connectTrustedNode validates both grant and endpoint before opening a socket.
        await expect(
          connectTrustedNode(
            { host: '', port: 443 },
            { key: coordId.key, cert: coordId.cert, peerCert: workerId.cert },
            grant,
          ),
        ).rejects.toThrow('endpoint.host');
        await expect(
          connectTrustedNode(
            { host, port: 443 },
            { key: coordId.key, cert: coordId.cert, peerCert: workerId.cert },
            { ...grant, workerPin: coordId.pin },
          ),
        ).rejects.toThrow('Unsupported trusted node');

        // Registry & lease validation reject invalid control handles and malformed authority/leases.
        expect(() =>
          createTrustedNodeRegistry(
            /** @type {any} */ ({ db, tableName: '  ' }),
          ),
        ).toThrow('tableName');
        const authorities = createCoordinatorAuthority({ db, tableName });
        const { authority: snapshot } = await authorities.acquire({
          appId: grant.appId,
          coordinatorId: 'coord',
          requestId: 'req-1',
        });
        const token = createCoordinatorAuthorityToken(snapshot);
        const { barrier: closedBarrier } =
          await createCoordinatorQuiescenceBarrier({ db, tableName }).close({
            authority: token,
            requestId: 'close-1',
            predecessor: null,
          });

        const runId = makeId('wfr', 'run-1');
        const invocationId = makeId('wfi', 'inv-1');
        const attemptId = makeId('wla', 'att-1');
        const challenge = makeId('wch', 'chal').slice(4);
        const fencingToken = nodeAttemptToken({
          authority: token,
          generation: 1,
          grantId: grantId(grant),
          runId,
          invocationId,
          challenge,
        });
        const validStart = {
          protocol: ACTIVITY_PROTOCOL_NAME,
          protocolVersion: ACTIVITY_PROTOCOL_VERSION,
          type: 'start',
          revisionId,
          activityId: 'increment',
          runId,
          invocationId,
          attemptId,
          fencingToken,
          input: { value: 1 },
          caller: { metadata: {} },
        };

        // Admission is checked against the control store, never a peer's input.
        expect(() => assertPlacementAdmission(grant, closedBarrier)).toThrow(
          /closed for coordinator recovery/,
        );
        expect(() =>
          assignmentLease(grant, {
            authority: token,
            ...{ barrier: null },
            generation: 1,
            challenge,
            start: validStart,
          }),
        ).toThrow(/node assignment/);
        expect(() =>
          assignmentLease(grant, {
            authority: /** @type {any} */ (snapshot),
            generation: 1,
            challenge,
            start: validStart,
          }),
        ).toThrow('authority token');
        expect(() =>
          assignmentLease(grant, {
            authority: token,
            generation: 1,
            challenge,
            start: {
              ...validStart,
              fencingToken: makeId('wtnf1', 'wrong-fence'),
            },
          }),
        ).toThrow('fencing token');

        const validLease = assignmentLease(grant, {
          authority: token,
          generation: 1,
          challenge,
          start: validStart,
        });
        expect(Object.isFrozen(validLease)).toBe(true);
        expect(() =>
          consumedLeaseCheck(grant, {
            ...validLease,
            fencingToken: makeId('wtnf1', 'tampered'),
          }),
        ).toThrow('Invalid trusted node lease');
        await expect(
          createTrustedNodeRegistry({ db, tableName }).enroll(
            grant,
            /** @type {any} */ (null),
          ),
        ).rejects.toThrow('coordinator authority');
      } finally {
        await db.close();
        cleanupIsolatedAuthoredAppFixtures([dirA, dirB]);
      }
    },
  );

  unix(
    'worker rejects mismatched wire fences before consume and drains active sessions on close',
    async () => {
      const fixture = createIsolatedAuthoredAppFixture(source, {
        prefix: 'wharfie-tn-worker-',
      });
      const coordDir = createIsolatedAuthoredAppFixture(source, {
        prefix: 'wharfie-tn-coord-',
      });
      const db = createVanillaDB({ path: join(fixture.root, 'db') });
      const payloadStore = createLocalExecutionPayloadStore({
        path: join(fixture.root, 'payloads'),
        storeId: 'hardening-worker',
      });
      const previousRoot = process.env.TRUSTED_NODE_TEST_ROOT;
      const loaded = await loadPreparedDurableExecution({
        dir: join(fixture.root, 'app'),
        workflow: 'count',
      });
      /** @type {{port: number, close: () => Promise<void>} | undefined} */
      let node;
      try {
        process.env.TRUSTED_NODE_TEST_ROOT = fixture.root;
        const { execution } = loaded;
        const { appId, revisionId } =
          resolveManifestActivityExecutionIdentity(execution);
        const workerId = generateIdentity(fixture.root);
        const coordId = generateIdentity(coordDir.root);
        const grant = {
          appId,
          deploymentId: 'test-site',
          revisionId,
          activityId: 'increment',
          nodeId: 'east',
          workerPin: workerId.pin,
          coordinatorPin: coordId.pin,
          required: trustedNodeCapabilities(),
        };

        const authorities = createCoordinatorAuthority({ db, tableName });
        const { authority } = await authorities.acquire({
          appId,
          coordinatorId: 'coord',
          requestId: 'acq-worker',
        });
        const token = createCoordinatorAuthorityToken(authority);
        await createTrustedNodeRegistry({ db, tableName }).enroll(grant, token);

        const ledger = createExecutionLedger({
          db,
          tableName,
          payloadStore,
          coordinatorAuthority: token,
        });

        let consumeCalls = 0;
        /** @type {() => void} */
        let markConsumed = () => {};
        const firstConsume = new Promise((resolve) => {
          markConsumed = () => resolve(undefined);
        });
        node = await openTrustedNode({
          listen: { host, port: 0 },
          grant,
          credentials: {
            key: workerId.key,
            cert: workerId.cert,
            peerCert: coordId.cert,
          },
          execution,
          consume: async (lease) => {
            consumeCalls += 1;
            markConsumed();
            return await advanceNodeLease(
              { db, tableName },
              grant,
              lease,
              'consume',
            );
          },
        });

        // Send a wire assignment with a tampered fencingToken directly over TLS:
        // the worker must reject it locally without ever invoking consume(lease).
        const socket = tlsConnect({
          host,
          port: node.port,
          key: coordId.key,
          cert: coordId.cert,
          ca: workerId.cert,
          rejectUnauthorized: true,
          minVersion: 'TLSv1.3',
        });
        try {
          await once(socket, 'secureConnect');
          const chunks = socket[Symbol.asyncIterator]();
          const first = await chunks.next();
          const hello = JSON.parse(first.value.toString('utf8').trim());
          socket.write(
            `${JSON.stringify({
              authority: token,
              generation: 1,
              challenge: hello.challenge,
              start: {
                protocol: ACTIVITY_PROTOCOL_NAME,
                protocolVersion: ACTIVITY_PROTOCOL_VERSION,
                type: 'start',
                revisionId,
                activityId: 'increment',
                runId: makeId('wfr', 'spoof-run'),
                invocationId: makeId('wfi', 'spoof-inv'),
                attemptId: makeId('wla', 'spoof-att'),
                fencingToken: makeId('wtnf1', 'spoof-fence'),
                input: { value: 99 },
                caller: { metadata: {} },
              },
            })}\n`,
          );
          await once(socket, 'close');
        } finally {
          socket.destroy();
        }
        expect(consumeCalls).toBe(0);

        // Verify dispatch guards: snapshots endpoint, rejects unsupported keys & invalid
        // generation before connecting, and skips TLS when admissionSignal is already aborted.
        const mutableEndpoint = { host, port: node.port };
        const dispatch = createTrustedWorkflowDispatch({
          control: { db, tableName, payloadStore },
          deploymentId: 'test-site',
          grant,
          credentials: {
            key: coordId.key,
            cert: coordId.cert,
            peerCert: workerId.cert,
          },
          endpoint: mutableEndpoint,
        });
        // Mutating caller's object after factory creation must not redirect dispatch.
        mutableEndpoint.port = 1;

        const started = await startDurableManifestWorkflow({
          ledger,
          execution,
          workflowId: 'count',
          idempotencyKey: 'guard-run',
          input: { value: 20 },
        });
        const view = await ledger.rebuildRun(started.runId);
        const cursor = view?.workflowCursor;
        const invocation = view?.invocations[0];
        if (!cursor || !invocation) {
          throw new Error('Expected runnable workflow.');
        }
        const baseActivation = {
          ledger,
          execution,
          runId: started.runId,
          workflowId: 'count',
          planId: started.planId,
          invocationId: invocation.invocationId,
          activityId: 'increment',
          generation: invocation.generation,
          cursor: {
            version: cursor.version,
            continuationId: cursor.continuationId,
            stepId: cursor.stepId,
            stepIndex: cursor.stepIndex,
          },
        };

        await expect(
          dispatch(
            /** @type {any} */ ({
              ...baseActivation,
              appId: 'spoofed-app',
            }),
          ),
        ).rejects.toThrow('not supported');

        await expect(
          dispatch({
            ...baseActivation,
            generation: -1,
          }),
        ).rejects.toThrow('nonnegative safe integer');

        // Pre-aborted admissionSignal returns reused without connecting or consuming a lease.
        const abortedAdmission = new AbortController();
        abortedAdmission.abort(new Error('shutting down'));
        const skipped = await dispatch({
          ...baseActivation,
          admissionSignal: abortedAdmission.signal,
        });
        expect(skipped.outcome).toMatchObject({
          disposition: 'runnable',
          reused: true,
          dispatched: false,
        });
        expect(consumeCalls).toBe(0);

        // Pre-aborted physical signal must not issue a lease before failing conservatively.
        const abortedAttempt = new AbortController();
        abortedAttempt.abort(new Error('already cancelled'));
        const cancelledBeforeIssue = await dispatch({
          ...baseActivation,
          signal: abortedAttempt.signal,
        });
        expect(cancelledBeforeIssue.outcome.disposition).toBe('blocked');
        expect(consumeCalls).toBe(0);
        const postAbortView = await ledger.rebuildRun(started.runId);
        const attemptId = postAbortView?.attempts[0]?.attemptId;
        const leaseRow = await db.get({
          tableName,
          keyName: 'run_id',
          keyValue: createCanonicalJsonSha256Id({
            domain: 'wharfie:trusted-node:wtnp1:v1',
            prefix: 'wtnp1',
            value: { appId },
          }),
          sortKeyName: 'sort_key',
          sortKeyValue: `dispatch:${attemptId}`,
        });
        expect(leaseRow).toBeUndefined();

        // Now verify normal execution succeeds despite the earlier endpoint mutation,
        // and verify openTrustedNode().close() awaits active in-flight sessions.
        const activeStart = await startDurableManifestWorkflow({
          ledger,
          execution,
          workflowId: 'count',
          idempotencyKey: 'wait-run',
          input: { value: 30, wait: true },
        });
        const waitView = await ledger.rebuildRun(activeStart.runId);
        const waitCursor = waitView?.workflowCursor;
        const waitInvocation = waitView?.invocations[0];
        if (!waitCursor || !waitInvocation) {
          throw new Error('Expected waiting runnable workflow.');
        }

        const inFlight = dispatch({
          ledger,
          execution,
          runId: activeStart.runId,
          workflowId: 'count',
          planId: activeStart.planId,
          invocationId: waitInvocation.invocationId,
          activityId: 'increment',
          generation: waitInvocation.generation,
          cursor: {
            version: waitCursor.version,
            continuationId: waitCursor.continuationId,
            stepId: waitCursor.stepId,
            stepIndex: waitCursor.stepIndex,
          },
        });
        await firstConsume;
        expect(consumeCalls).toBe(1);
        await node.close();
        node = undefined;
        const settled = await inFlight;
        expect(settled.outcome.disposition).toBe('blocked');
      } finally {
        if (previousRoot === undefined) {
          delete process.env.TRUSTED_NODE_TEST_ROOT;
        } else {
          process.env.TRUSTED_NODE_TEST_ROOT = previousRoot;
        }
        await node?.close();
        await loaded.cleanup?.();
        await db.close();
        cleanupIsolatedAuthoredAppFixtures([fixture, coordDir]);
      }
    },
    30_000,
  );
});

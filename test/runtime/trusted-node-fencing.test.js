import { describe, expect, test } from '@jest/globals';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadPreparedDurableExecution } from '../../src/cli/app/load-durable-execution.js';
import createVanillaDB from '../../src/core/lib/db/adapters/vanilla.js';
import { CONDITION_TYPE } from '../../src/core/lib/db/base.js';
import {
  createCoordinatorAuthority,
  createCoordinatorAuthorityFence,
  createCoordinatorAuthorityToken,
} from '../../src/core/lib/db/tables/coordinator-authority.js';
import {
  createExecutionLedger,
  extendExecutionLedgerTransactionFences,
} from '../../src/core/lib/db/tables/execution-ledger.js';
import { createLocalExecutionPayloadStore } from '../../src/core/lib/payload-store/local.js';
import { resolveManifestActivityExecutionIdentity } from '../../src/core/runtime/app-runs.js';
import { startDurableManifestWorkflow } from '../../src/core/runtime/durable-workflow-host.js';
import { createTrustedWorkflowDispatch } from '../../src/core/runtime/trusted-nodes/dispatch.js';
import {
  advanceNodeLease,
  createTrustedNodeRegistry,
  trustedNodeCapabilities,
} from '../../src/core/runtime/trusted-nodes/registry.js';
import {
  certificatePin,
  openTrustedNode,
} from '../../src/core/runtime/trusted-nodes/transport.js';
import {
  cleanupIsolatedAuthoredAppFixtures,
  createIsolatedAuthoredAppFixture,
} from '../helpers/isolated-authored-app.js';

const source = fileURLToPath(
  new URL('../fixtures/apps/trusted-node/', import.meta.url),
);
const host = '127.0.0.1';
const tableName = 'trusted-node-fencing';
const unix = process.platform === 'win32' ? test.skip : test;

/** @param {string} root */
function generateIdentity(root) {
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

describe('trusted node ledger fencing and scoped clock preservation', () => {
  test('validates transactionFences strictly at createExecutionLedger construction', async () => {
    const fixture = createIsolatedAuthoredAppFixture(source, {
      prefix: 'wharfie-tn-fence-',
    });
    const db = createVanillaDB({ path: join(fixture.root, 'db') });
    const payloadStore = createLocalExecutionPayloadStore({
      path: join(fixture.root, 'payloads'),
      storeId: 'fence-test',
    });
    try {
      const authorities = createCoordinatorAuthority({ db, tableName });
      const { authority } = await authorities.acquire({
        appId: 'trusted-counter',
        coordinatorId: 'coord',
        requestId: 'acq-1',
      });
      const token = createCoordinatorAuthorityToken(authority);
      const validFence = {
        keyName: 'run_id',
        keyValue: 'guard-pk',
        sortKeyName: 'sort_key',
        sortKeyValue: 'guard-sk',
        conditions: [
          { conditionType: CONDITION_TYPE.EXISTS, propertyName: 'sort_key' },
        ],
      };

      expect(() =>
        createExecutionLedger({
          db,
          tableName,
          payloadStore,
          transactionFences: [validFence],
        }),
      ).toThrow('Additional ledger fences require bound authority.');

      for (const badFences of [null, 'not-an-array', 42, validFence]) {
        expect(() =>
          createExecutionLedger({
            db,
            tableName,
            payloadStore,
            coordinatorAuthority: token,
            transactionFences: /** @type {any} */ (badFences),
          }),
        ).toThrow('transactionFences must be an array');
      }

      expect(() =>
        createExecutionLedger({
          db,
          tableName,
          payloadStore,
          coordinatorAuthority: token,
          transactionFences: [
            /** @type {any} */ ({
              keyName: 'run_id',
              keyValue: 'guard-pk',
              sortKeyName: 'sort_key',
              sortKeyValue: 'guard-sk',
              conditions: [],
            }),
          ],
        }),
      ).toThrow('conditions must not be empty');

      expect(() =>
        createExecutionLedger({
          db,
          tableName,
          payloadStore,
          coordinatorAuthority: token,
          transactionFences: [validFence, validFence],
        }),
      ).toThrow('cannot target an item more than once');

      expect(() =>
        createExecutionLedger({
          db,
          tableName,
          payloadStore,
          coordinatorAuthority: token,
          transactionFences: [createCoordinatorAuthorityFence(token)],
        }),
      ).toThrow('cannot target an item more than once');

      const unbound = createExecutionLedger({ db, tableName, payloadStore });
      expect(() =>
        extendExecutionLedgerTransactionFences(unbound, {
          db,
          tableName,
          payloadStore,
          transactionFences: [validFence],
        }),
      ).toThrow('authority-bound execution ledger');

      const bound = unbound.bindCoordinatorAuthority(token);
      expect(() =>
        extendExecutionLedgerTransactionFences(
          { ...bound },
          {
            db,
            tableName,
            payloadStore,
            transactionFences: [validFence],
          },
        ),
      ).toThrow('exact store');
    } finally {
      await db.close();
      cleanupIsolatedAuthoredAppFixtures([fixture]);
    }
  });

  unix(
    'preserves the bound ledger clock and existing transactionFences during trusted workflow dispatch',
    async () => {
      const fixture = createIsolatedAuthoredAppFixture(source, {
        prefix: 'wharfie-tn-clock-',
      });
      const workerDir = createIsolatedAuthoredAppFixture(source, {
        prefix: 'wharfie-tn-clock-worker-',
      });
      const db = createVanillaDB({ path: join(fixture.root, 'db') });
      const payloadStore = createLocalExecutionPayloadStore({
        path: join(fixture.root, 'payloads'),
        storeId: 'clock-test',
      });
      const previousRoot = process.env.TRUSTED_NODE_TEST_ROOT;
      const loaded = await loadPreparedDurableExecution({
        dir: join(fixture.root, 'app'),
        workflow: 'count',
      });
      /** @type {{port: number, close: () => Promise<void>} | undefined} */
      let node;
      try {
        process.env.TRUSTED_NODE_TEST_ROOT = workerDir.root;
        const { execution } = loaded;
        const { appId, revisionId } =
          resolveManifestActivityExecutionIdentity(execution);
        const workerId = generateIdentity(workerDir.root);
        const coordId = generateIdentity(fixture.root);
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

        let clock = Date.now() + 3_600_000;
        const authorities = createCoordinatorAuthority({
          db,
          tableName,
          now: () => clock,
        });
        const { authority } = await authorities.acquire({
          appId,
          coordinatorId: 'coord',
          requestId: 'acq-clock',
        });
        const token = createCoordinatorAuthorityToken(authority);
        await createTrustedNodeRegistry({ db, tableName }).enroll(grant, token);

        const baseLedger = createExecutionLedger({
          db,
          tableName,
          payloadStore,
          coordinatorAuthority: token,
          now: () => (clock += 10),
        });

        await db.put({
          tableName,
          keyName: 'run_id',
          sortKeyName: 'sort_key',
          record: { run_id: 'extra-fence', sort_key: 'state', open: true },
        });
        const extraFence = {
          keyName: 'run_id',
          keyValue: 'extra-fence',
          sortKeyName: 'sort_key',
          sortKeyValue: 'state',
          conditions: [
            {
              conditionType: CONDITION_TYPE.EQUALS,
              propertyName: 'open',
              propertyValue: true,
            },
          ],
        };
        const fencedLedger = extendExecutionLedgerTransactionFences(
          baseLedger,
          {
            db,
            tableName,
            payloadStore,
            transactionFences: [extraFence],
          },
        );

        const started = await startDurableManifestWorkflow({
          ledger: baseLedger,
          execution,
          workflowId: 'count',
          idempotencyKey: 'future-clock-run',
          input: { value: 40 },
        });
        const rebuilt = await baseLedger.rebuildRun(started.runId);
        const cursor = rebuilt?.workflowCursor;
        const invocation = rebuilt?.invocations[0];
        if (!cursor || !invocation) {
          throw new Error('Expected runnable workflow activation.');
        }

        node = await openTrustedNode({
          listen: { host, port: 0 },
          grant,
          credentials: {
            key: workerId.key,
            cert: workerId.cert,
            peerCert: coordId.cert,
          },
          execution,
          consume: (lease) =>
            advanceNodeLease({ db, tableName }, grant, lease, 'consume'),
        });

        const dispatch = createTrustedWorkflowDispatch({
          control: { db, tableName, payloadStore },
          deploymentId: 'test-site',
          grant,
          credentials: {
            key: coordId.key,
            cert: coordId.cert,
            peerCert: workerId.cert,
          },
          endpoint: { host, port: node.port },
        });

        // With the future ledger clock preserved, dispatch succeeds instead of
        // rejecting with "workflow claim observation precedes durable state".
        const firstStep = await dispatch({
          ledger: fencedLedger,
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
        });
        expect(firstStep.outcome.disposition).toBe('runnable');
        expect(
          await baseLedger.readRunOutput({ appId, runId: started.runId }),
        ).toMatchObject({
          outputs: [{ value: { value: 41 } }],
        });

        // Closing the extra fence carried on fencedLedger must still fence the
        // second step (proving existing transactionFences were stacked, not dropped).
        await db.put({
          tableName,
          keyName: 'run_id',
          sortKeyName: 'sort_key',
          record: { run_id: 'extra-fence', sort_key: 'state', open: false },
        });
        const afterFirst = await baseLedger.rebuildRun(started.runId);
        const secondCursor = afterFirst?.workflowCursor;
        const secondInvocation = afterFirst?.invocations.find(
          (item) => item.invocationId === secondCursor?.invocationId,
        );
        if (!secondCursor || !secondInvocation) {
          throw new Error('Expected second runnable workflow activation.');
        }
        await expect(
          dispatch({
            ledger: fencedLedger,
            execution,
            runId: started.runId,
            workflowId: 'count',
            planId: started.planId,
            invocationId: secondInvocation.invocationId,
            activityId: 'increment',
            generation: secondInvocation.generation,
            cursor: {
              version: secondCursor.version,
              continuationId: secondCursor.continuationId,
              stepId: secondCursor.stepId,
              stepIndex: secondCursor.stepIndex,
            },
          }),
        ).rejects.toThrow('Could not claim workflow activity');
      } finally {
        if (previousRoot === undefined) {
          delete process.env.TRUSTED_NODE_TEST_ROOT;
        } else {
          process.env.TRUSTED_NODE_TEST_ROOT = previousRoot;
        }
        await node?.close();
        await loaded.cleanup?.();
        await db.close();
        cleanupIsolatedAuthoredAppFixtures([fixture, workerDir]);
      }
    },
    30_000,
  );
});

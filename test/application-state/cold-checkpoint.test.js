/* eslint-env jest */
import { afterEach, beforeEach, expect, it, jest } from '@jest/globals';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { withLocalAppStorageLayout } from '../../src/core/lib/config/local-app-storage-context.js';
import { RESTORED_PAYLOAD_ID_FILE } from '../../src/core/lib/config/local-payload-identity.js';
import {
  LMDB_HOLDER_LOCK_FILE,
  tryAcquireLmdbHolderLock,
} from '../../src/core/lib/db/lmdb-holder-lock.js';
import {
  createApplicationStateBusinessKey,
  createApplicationStateTable,
} from '../../src/core/lib/db/tables/application-state.js';
import { createCoordinatorAuthority } from '../../src/core/lib/db/tables/coordinator-authority.js';
import { createCoordinatorQuiescenceBarrier } from '../../src/core/lib/db/tables/coordinator-quiescence-barrier.js';
import {
  LedgerServiceOwnerKind,
  createLedgerServiceId,
  createLedgerServiceLifecycle,
  createLedgerServiceOwnership,
  createLedgerServiceSessionId,
} from '../../src/core/lib/db/tables/ledger-service-lifecycle.js';
import {
  createLocalApplicationActivation,
  getLocalApplicationServiceStartFence,
} from '../../src/core/lib/db/tables/local-application-activation.js';
import { createWorkflowRunId } from '../../src/core/lib/ledger/workflow-execution-contract.js';
import { createProgram } from '../../src/core/resources/builds/actor-system-cli/index.js';
import { runNodeActivityAttempt } from '../../src/core/runtime/activity-attempt.js';
import { prepareApplicationStateReadiness } from '../../src/core/runtime/application-state-readiness.js';
import {
  resolveApplicationStateStoreConfiguration,
  withApplicationStateDB,
} from '../../src/core/runtime/application-state-store.js';
import {
  backupColdCheckpoint,
  restoreColdCheckpoint,
} from '../../src/core/runtime/cold-checkpoint.js';
import { createLocalAppStorageLayout } from '../../src/core/runtime/local-app-storage.js';
import {
  createScheduleControl,
  scheduleCursorFence,
} from '../../src/core/lib/db/tables/schedule-control.js';
import { createRunNowId } from '../../src/core/lib/ledger/run-now.js';
import { admissionRequestId } from '../../src/core/lib/ledger/local-admission.js';
import { changeLocalAdmission } from '../../src/core/runtime/services/local-admission.js';
import { createRunNowRequest } from '../../src/core/runtime/services/resident-run-now.js';
import { createResidentScheduleObserver } from '../../src/core/runtime/services/resident-schedule-observer.js';
import { createRunNowApp, MINUTE } from '../helpers/run-now-harness.js';
import {
  resolveExecutionLedgerStoreConfiguration,
  withExecutionLedger,
  withExecutionLedgerCoordinatorAuthority,
} from '../../src/core/runtime/operator/execution-ledger-store.js';
import { runWorkflowLedgerActivity } from '../../src/core/runtime/workflow-ledger-run.js';

const appId = 'cold-recovery';
const revisionId = `wrv1_${'A'.repeat(43)}`;
const identity = { appId, revisionId, artifactId: `waf1_${'A'.repeat(43)}` };
const actor = { kind: 'resident', id: appId };
const runId = createWorkflowRunId({ appId, idempotencyKey: 'retained' });
const originalEnv = { ...process.env };

// Real LMDB flushes and repeated archive checks can exceed Jest's 5s on CI.
jest.setTimeout(30000);

/** @type {string} */
let root;
/** @type {string} */
let file;
/** @param {string} name */
function layout(name) {
  return createLocalAppStorageLayout({ appId, dataRoot: join(root, name) });
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'wharfie-cold-')));
  file = join(root, 'cold.wharfie');
  process.env.WHARFIE_DATA_ROOT = layout('original').dataRoot;
});

afterEach(() => {
  jest.restoreAllMocks();
  process.env = { ...originalEnv };
  rmSync(root, { recursive: true, force: true });
});

async function seed() {
  return await withLocalAppStorageLayout(layout('original'), () =>
    withExecutionLedger((ledger, context) =>
      withExecutionLedgerCoordinatorAuthority({
        appId,
        coordinatorId: 'original-owner',
        ledger,
        context,
        async handler(bound, authority) {
          const readiness = await prepareApplicationStateReadiness({
            appId,
            ledger: bound,
            controlContext: context,
            configuration: resolveApplicationStateStoreConfiguration(),
          });
          await withApplicationStateDB(async (db, state) => {
            const table = createApplicationStateTable({
              db,
              tableName: state.tableName,
              coordinatorAuthority: authority,
            });
            await table.putIfAbsent({
              storeId: readiness.store_id,
              namespace: appId,
              key: 'answer',
              value: { answer: 42 },
              destinationEffectId: 'write-answer',
              contractDigest: `wac_${'A'.repeat(43)}`,
            });
          });
          const workflowId = 'work';
          const created = await bound.createWorkflowRun({
            runId,
            appId,
            revisionId,
            workflowId,
            actor,
            input: { message: 'sensitive-output' },
            transitionId: 'admit',
            callerMetadata: {},
            definition: {
              steps: [
                {
                  id: 'produce',
                  kind: 'activity',
                  activity: 'produce',
                  input: { kind: 'workflow-input' },
                },
                { id: 'wait', kind: 'timer', delayMs: 5000 },
              ],
            },
          });
          const { version, continuationId, stepId, stepIndex, planId } =
            created.workflowCursor;
          await runWorkflowLedgerActivity({
            ledger: bound,
            runId,
            appId,
            revisionId,
            workflowId,
            actor,
            planId,
            invocationId: created.invocation.invocationId,
            activityId: 'produce',
            generation: 0,
            cursor: { version, continuationId, stepId, stepIndex },
            executeAttempt: async (startFrame, options) =>
              await runNodeActivityAttempt({
                startFrame,
                ...options,
                handler(input, runtime) {
                  runtime.logger.info('sensitive-log');
                  return input;
                },
              }),
          });
          const view = await bound.rebuildRun(runId);
          if (!view?.timers.length)
            throw new Error('Expected a waiting timer.');
          return { view, epoch: authority.epoch, storeId: readiness.store_id };
        },
      }),
    ),
  );
}

function backup() {
  return backupColdCheckpoint({ layout: layout('original'), identity, file });
}

/** @param {string} manifestSha256 */
function restore(manifestSha256, target = 'fresh') {
  return restoreColdCheckpoint({
    layout: layout(target),
    identity,
    file,
    manifestSha256,
  });
}

/** @param {string[]} args */
async function command(args) {
  const log = jest.spyOn(console, 'log').mockImplementation(() => {});
  const error = jest.spyOn(console, 'error').mockImplementation(() => {});
  const processRef = {
    exitCode: undefined,
    once: jest.fn(),
    removeListener: jest.fn(),
  };
  try {
    await createProgram({
      resolveExpectedIdentity: async () => identity,
      processRef,
    }).parseAsync([...args, '--json'], { from: 'user' });
    return {
      status: processRef.exitCode ?? 0,
      stdout: log.mock.calls.flat().join(''),
      stderr: error.mock.calls.flat().join(''),
    };
  } finally {
    log.mockRestore();
    error.mockRestore();
  }
}

it('recovers after source loss, verifies outputs, logs and app state, then resumes the exact timer under fresh authority', async () => {
  const { view, epoch, storeId } = await seed();
  const original = layout('original');
  const target = layout('fresh');
  const secret = 'host-private-key-material';
  writeFileSync(join(original.controlPath, 'deployment-key'), secret);
  writeFileSync(join(original.payloadPath, 'sha256', 'orphan'), secret);
  writeFileSync(join(original.appRoot, 'service.json'), secret);
  const exported = await withLocalAppStorageLayout(original, () =>
    command([
      'backup',
      '--file',
      file,
      '--confirm-stopped',
      '--confirm-sensitive-output',
    ]),
  );
  expect(exported.stderr).toBe('');
  expect(exported.status).toBe(0);
  expect(exported.stdout).not.toMatch(
    /sensitive|host-private|payload-|applications\//,
  );
  expect(lstatSync(file).mode & 0o777).toBe(0o600);
  expect(readFileSync(file).includes(secret)).toBe(false);
  const receipt = JSON.parse(exported.stdout);
  expect(receipt).toMatchObject({
    kind: 'wharfie.application.backup',
    schemaVersion: 1,
    runs: 1,
    appId,
    revisionId,
    manifestSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
  });
  rmSync(original.dataRoot, { recursive: true });
  process.env.WHARFIE_DATA_ROOT = target.dataRoot;
  await withLocalAppStorageLayout(target, async () => {
    const restored = await command([
      'restore',
      '--file',
      file,
      '--confirm-source-fenced',
      '--manifest-sha256',
      receipt.manifestSha256,
    ]);
    expect(restored.stderr).toBe('');
    expect(JSON.parse(restored.stdout)).toEqual({
      ...receipt,
      kind: 'wharfie.application.restore',
    });
    expect(readdirSync(target.appRoot)).toEqual(['state']);
    expect(readdirSync(join(target.controlPath, 'lmdb'))).toEqual(['data.mdb']);
    expect(lstatSync(target.dataRoot).mode & 0o777).toBe(0o700);
    await withExecutionLedger(async (ledger, context) => {
      expect(
        await createCoordinatorAuthority(context).get({ appId }),
      ).toMatchObject({
        status: 'RELEASED',
        epoch,
      });
      expect(await ledger.rebuildRun(runId)).toEqual(view);
      expect(await ledger.readRunOutput({ appId, runId })).toMatchObject({
        outputs: [{ value: { message: 'sensitive-output' } }],
        terminal: null,
      });
      const logs = await ledger.readActivityAttemptLogPage({
        appId,
        runId,
        attemptId: view.attempts[0].attemptId,
      });
      expect(JSON.stringify(logs?.items)).toContain('sensitive-log');
      await withExecutionLedgerCoordinatorAuthority({
        appId,
        ledger,
        context,
        coordinatorId: 'new-owner',
        async handler(bound, authority) {
          expect(authority.epoch).toBeGreaterThan(epoch);
          const readiness = await prepareApplicationStateReadiness({
            appId,
            ledger: bound,
            controlContext: context,
            configuration: resolveApplicationStateStoreConfiguration(),
          });
          expect(readiness.store_id).toBe(storeId);
          await withApplicationStateDB(
            async (db, state) => {
              const table = createApplicationStateTable({
                db,
                tableName: state.tableName,
              });
              const key = createApplicationStateBusinessKey(appId, 'answer');
              expect(
                await table.readBusinessByPhysicalKey(
                  key.resourceId,
                  key.sortKey,
                ),
              ).toMatchObject({ value: { answer: 42 } });
            },
            { readOnly: true },
          );
          const { timerId, dueAt } = view.timers[0];
          expect(
            (
              await bound.listReadyWork({
                appId,
                revisionId,
                observedAt: dueAt,
                limit: 10,
              })
            ).items,
          ).toMatchObject([{ kind: 'TIMER', runId, timerId }]);
          await bound.fireWorkflowTimer({
            runId,
            timerId,
            observedAt: dueAt,
            actor,
          });
          expect(await bound.rebuildRun(runId)).toMatchObject({
            run: { status: 'COMPLETED' },
            attempts: view.attempts,
          });
        },
      });
    });
    const second = await backupColdCheckpoint({
      identity,
      layout: target,
      file: join(root, 'second'),
    });
    expect(second.runs).toBe(1);
    writeFileSync(
      join(target.payloadPath, RESTORED_PAYLOAD_ID_FILE),
      'invalid',
    );
    expect(() => resolveExecutionLedgerStoreConfiguration()).toThrow(
      /payload identity/,
    );
  });
});

it('recovers a completed run before any application-state store was needed', async () => {
  const output = await withLocalAppStorageLayout(layout('original'), () =>
    withExecutionLedger((ledger, context) =>
      withExecutionLedgerCoordinatorAuthority({
        appId,
        ledger,
        context,
        coordinatorId: 'one-shot',
        async handler(bound) {
          await bound.createWorkflowRun({
            runId,
            appId,
            revisionId,
            actor,
            transitionId: 'admit',
            workflowId: 'timer-only',
            input: {},
            callerMetadata: {},
            definition: { steps: [{ id: 'wait', kind: 'timer', delayMs: 10 }] },
          });
          const view = await bound.rebuildRun(runId);
          if (!view) throw new Error('Expected a retained run.');
          const { timerId, dueAt } = view.timers[0];
          await bound.fireWorkflowTimer({
            runId,
            timerId,
            observedAt: dueAt,
            actor,
          });
          return await bound.readRunOutput({ appId, runId });
        },
      }),
    ),
  );
  expect(output?.terminal?.type).toBe('completed');
  const receipt = await backup();
  rmSync(layout('original').dataRoot, { recursive: true });
  await restore(receipt.manifestSha256);
  const target = layout('fresh');
  expect(existsSync(target.applicationStatePath)).toBe(false);
  await withLocalAppStorageLayout(target, () =>
    withExecutionLedger(
      async (ledger) => {
        expect(await ledger.readRunOutput({ appId, runId })).toEqual(output);
      },
      { readOnly: true },
    ),
  );
});

it('backs up past a killed payload publisher and a never-used state directory, but no other alias', async () => {
  const source = layout('original');
  await withLocalAppStorageLayout(source, () =>
    withExecutionLedger((ledger, context) =>
      withExecutionLedgerCoordinatorAuthority({
        appId,
        ledger,
        context,
        coordinatorId: 'one-shot',
        async handler(bound) {
          await bound.createWorkflowRun({
            runId,
            appId,
            revisionId,
            actor,
            transitionId: 'admit',
            workflowId: 'timer-only',
            input: {},
            callerMetadata: {},
            definition: { steps: [{ id: 'wait', kind: 'timer', delayMs: 10 }] },
          });
        },
      }),
    ),
  );
  // `service` commands create this directory before any resident starts.
  mkdirSync(source.applicationStatePath, { mode: 0o700 });
  // Local publication links its temporary name, then a SIGKILL skips cleanup.
  const dir = join(source.payloadPath, 'sha256');
  const payload = join(dir, readdirSync(dir)[0]);
  linkSync(
    payload,
    join(
      dir,
      `.payload.4242.${'0'.repeat(8)}-0000-4000-8000-${'0'.repeat(12)}.tmp`,
    ),
  );
  const alias = join(dir, 'alias');
  linkSync(payload, alias);
  await expect(backup()).rejects.toThrow(/payload files without links/);
  unlinkSync(alias);
  const receipt = await backup();
  await restore(receipt.manifestSha256);
  const target = layout('fresh');
  expect(existsSync(target.applicationStatePath)).toBe(false);
  for (const name of readdirSync(join(target.payloadPath, 'sha256'))) {
    expect(name).not.toMatch(/tmp/);
    expect(lstatSync(join(target.payloadPath, 'sha256', name)).nlink).toBe(1);
  }
});

it('reports an oversized healthy store as a limit, not as corruption', async () => {
  await seed();
  const data = join(layout('original').controlPath, 'lmdb/data.mdb');
  truncateSync(data, 512 * 1024 ** 2 + 1);
  await expect(backup()).rejects.toThrow(/size limit exceeded/);
  expect(readdirSync(root)).toEqual(['original']);
});

it.each([true, false])(
  'checks the retained admission evidence before export (paused: %s)',
  async (paused) => {
    await withLocalAppStorageLayout(layout('original'), () =>
      withExecutionLedger((ledger, context) =>
        withExecutionLedgerCoordinatorAuthority({
          appId,
          ledger,
          context,
          coordinatorId: 'last-resident',
          async handler(_bound, authority) {
            const lifecycle = createLedgerServiceLifecycle(context);
            const serviceId = createLedgerServiceId({ appId });
            const sessionId = createLedgerServiceSessionId();
            const started = await lifecycle.start({
              ...identity,
              serviceId,
              sessionId,
            });
            const fence = {
              serviceId,
              sessionId,
              generation: started.lifecycle.generation,
            };
            await lifecycle.markReady(fence);
            // Simulate a lost companion watermark. Only a closed barrier
            // should still depend on it.
            const transition = (/** @type {string} */ requestId) =>
              createCoordinatorQuiescenceBarrier({
                ...context,
                localAdmission: {
                  requestId,
                  putRequests: [],
                  conditionChecks: [],
                },
              });
            const id = `local-admission:pause:${revisionId}:0:waw1_${'A'.repeat(43)}`;
            const closed = await transition(id).close({
              authority,
              requestId: id,
              predecessor: null,
            });
            if (!paused) {
              const requestId = `local-admission:resume:${revisionId}:1`;
              await transition(requestId).reopen({
                authority,
                requestId,
                predecessor: closed.barrier,
              });
            }
            await lifecycle.markStopping(fence);
            await lifecycle.markStopped(fence);
          },
        }),
      ),
    );
    if (paused) {
      await expect(backup()).rejects.toThrow(/watermark/);
      expect(existsSync(file)).toBe(false);
      return;
    }
    await expect(
      backupColdCheckpoint({
        layout: layout('original'),
        file,
        identity: { ...identity, artifactId: `waf1_${'B'.repeat(42)}A` },
      }),
    ).rejects.toThrow(/selected executable/);
    const receipt = await backup();
    expect(await restore(receipt.manifestSha256)).toEqual(receipt);
  },
);

it('names the rollback executable that a restored managed service still needs', async () => {
  await seed();
  const previous = { revisionId, artifactId: `waf1_${'B'.repeat(42)}A` };
  const selected = { revisionId, artifactId: identity.artifactId };
  await withLocalAppStorageLayout(layout('original'), () =>
    withExecutionLedger(async (_, context) => {
      const activation = createLocalApplicationActivation(context);
      /** @param {Record<string, any>} begun */
      const settle = async (begun) => {
        const { transitionId } = begun.activation.transition;
        const request = { appId, transitionId };
        await activation.markQuiescent(request);
        await activation.markSelected({ ...request, destination: 'target' });
        await activation.markActivating(request);
        await activation.completeActivation(request);
      };
      await settle(await activation.beginInstall({ appId, target: previous }));
      await settle(
        await activation.beginChange({
          appId,
          action: 'update',
          source: previous,
          target: selected,
        }),
      );
    }),
  );
  await expect(
    backupColdCheckpoint({
      layout: layout('original'),
      file,
      identity: { ...identity, artifactId: previous.artifactId },
    }),
  ).rejects.toThrow(/selected executable/);
  const receipt = await backup();
  expect(receipt.rollbackArtifactId).toBe(previous.artifactId);
  expect(await restore(receipt.manifestSha256)).toEqual(receipt);
  // The retained selection admits only the exact service, so an anonymous
  // foreground `worker` cannot stand in for `service install`.
  await withLocalAppStorageLayout(layout('fresh'), () =>
    withExecutionLedger(
      async (_, context) => {
        await expect(
          getLocalApplicationServiceStartFence({
            ...context,
            appId,
            revisionId,
          }),
        ).rejects.toThrow(/admission is closed for service-start/);
        await expect(
          getLocalApplicationServiceStartFence({
            ...context,
            appId,
            ...selected,
          }),
        ).resolves.toBeDefined();
      },
      { readOnly: true },
    ),
  );
});

it('requires all explicit confirmations and an explicit destination', async () => {
  for (const action of ['backup', 'restore']) {
    const leaf = createProgram().commands.find(
      (item) => item.name() === action,
    );
    expect(leaf?.options.filter((o) => o.mandatory).map((o) => o.long)).toEqual(
      action === 'backup'
        ? ['--file', '--confirm-stopped', '--confirm-sensitive-output']
        : ['--file', '--manifest-sha256', '--confirm-source-fenced'],
    );
  }
  delete process.env.WHARFIE_DATA_ROOT;
  const result = await withLocalAppStorageLayout(layout('fresh'), () =>
    command([
      'restore',
      '--file',
      file,
      '--manifest-sha256',
      'x',
      '--confirm-source-fenced',
    ]),
  );
  expect(result).toEqual({
    status: 1,
    stdout: '',
    stderr: expect.stringMatching(/WHARFIE_DATA_ROOT/),
  });
  expect(readdirSync(root)).toEqual([]);
});

it('refuses either busy environment, stale ACTIVE authority and in-flight installation', async () => {
  await seed();
  const source = layout('original');
  await expect(
    backupColdCheckpoint({
      layout: source,
      file,
      identity: { ...identity, revisionId: `wrv1_${'B'.repeat(43)}` },
    }),
  ).rejects.toThrow(/different revision/);
  for (const path of [source.controlPath, source.applicationStatePath]) {
    const lock = tryAcquireLmdbHolderLock(join(path, 'lmdb'), {
      exclusive: false,
      readOnly: true,
    });
    try {
      await expect(backup()).rejects.toThrow(/busy/);
    } finally {
      lock?.release();
    }
  }
  const acquired = await withLocalAppStorageLayout(source, () =>
    withExecutionLedger(async (_, context) =>
      createCoordinatorAuthority(context).acquire({
        appId,
        requestId: 'abrupt-stop',
        coordinatorId: 'missing-owner',
      }),
    ),
  );
  await expect(backup()).rejects.toThrow(/RELEASED/);
  await withLocalAppStorageLayout(source, () =>
    withExecutionLedger(async (_, context) => {
      await createCoordinatorAuthority(context).release({
        authority: acquired.authority,
        requestId: 'release',
      });
      await createLocalApplicationActivation(context).beginInstall({
        appId,
        target: { revisionId, artifactId: identity.artifactId },
      });
    }),
  );
  await expect(backup()).rejects.toThrow(/activation/);
  expect(existsSync(file)).toBe(false);
});

it('refuses links into the store or its holder lock and never publishes inside the data root', async () => {
  await seed();
  const source = layout('original');
  await expect(
    backupColdCheckpoint({
      identity,
      layout: source,
      file: join(source.dataRoot, 'backup'),
    }),
  ).rejects.toThrow(/outside/);
  const link = join(root, 'other');
  for (const name of ['data.mdb', LMDB_HOLDER_LOCK_FILE]) {
    const original = join(source.controlPath, 'lmdb', name);
    linkSync(original, link);
    await expect(backup()).rejects.toThrow();
    unlinkSync(link);
    renameSync(original, link);
    symlinkSync(link, original);
    await expect(backup()).rejects.toThrow();
    unlinkSync(original);
    renameSync(link, original);
  }
  expect(existsSync(file)).toBe(false);
});

it('refuses missing pinned state and missing, linked or corrupted payloads', async () => {
  await seed();
  const source = layout('original');
  const saved = join(root, 'saved');
  renameSync(source.applicationStatePath, saved);
  await expect(backup()).rejects.toThrow(/missing/);
  symlinkSync(saved, source.applicationStatePath);
  await expect(backup()).rejects.toThrow(/directory/);
  unlinkSync(source.applicationStatePath);
  renameSync(saved, source.applicationStatePath);
  const dir = join(source.payloadPath, 'sha256');
  const path = join(dir, readdirSync(dir)[0]);
  renameSync(path, saved);
  await expect(backup()).rejects.toThrow();
  linkSync(saved, path);
  await expect(backup()).rejects.toThrow();
  unlinkSync(path);
  symlinkSync(saved, path);
  await expect(backup()).rejects.toThrow();
  unlinkSync(path);
  writeFileSync(path, 'wrong');
  await expect(backup()).rejects.toThrow();
  expect(existsSync(file)).toBe(false);
});

it('refuses overwrite, symlink ancestors and a different application, revision or binary', async () => {
  await seed();
  const { manifestSha256 } = await backup();
  const bytes = readFileSync(file);
  await expect(backup()).rejects.toThrow(/exists/);
  expect(readFileSync(file)).toEqual(bytes);
  for (const changed of [
    { appId: 'other' },
    { revisionId: 'other' },
    { artifactId: 'other' },
  ]) {
    await expect(
      restoreColdCheckpoint({
        identity: { ...identity, ...changed },
        layout: layout('fresh'),
        file,
        manifestSha256,
      }),
    ).rejects.toThrow(/exact application/);
  }
  mkdirSync(layout('fresh').dataRoot);
  await expect(restore(manifestSha256)).rejects.toThrow(/exists/);
  symlinkSync(layout('fresh').dataRoot, join(root, 'link'));
  await expect(restore(manifestSha256, 'link/escape')).rejects.toThrow(
    /absolute/,
  );
  expect(readdirSync(layout('fresh').dataRoot)).toEqual([]);
  renameSync(file, `${file}.original`);
  symlinkSync(`${file}.original`, file);
  await expect(restore(manifestSha256, 'new')).rejects.toThrow(/regular file/);
});

it('rejects corrupt data, oversized or noncanonical manifests and truncation before publication', async () => {
  await seed();
  const { manifestSha256 } = await backup();
  const bytes = readFileSync(file);
  const start = bytes.length - 4 - bytes.readUInt32BE(bytes.length - 4);
  const manifest = JSON.parse(bytes.subarray(start, -4).toString());
  await expect(restore('0'.repeat(64))).rejects.toThrow(/corrupt/);
  for (const index of [0, manifest.control.size, start - 1, start]) {
    const changed = Buffer.from(bytes);
    changed[index] ^= 1;
    writeFileSync(file, changed);
    await expect(restore(manifestSha256)).rejects.toThrow(/corrupt/);
  }
  writeFileSync(file, bytes.subarray(1));
  await expect(restore(manifestSha256)).rejects.toThrow(/corrupt/);
  writeFileSync(file, Buffer.alloc(4, 255));
  await expect(restore(manifestSha256)).rejects.toThrow(/corrupt/);
  for (const change of [
    { extra: '../escape' },
    { schemaVersion: 2 },
    { payloads: [{ size: 1, digest: '../escape' }] },
    { control: { ...manifest.control, size: 2 ** 31 } },
    { payloads: [...manifest.payloads].reverse() },
  ]) {
    const forged = Buffer.from(JSON.stringify({ ...manifest, ...change }));
    const trailer = Buffer.alloc(4);
    trailer.writeUInt32BE(forged.length);
    writeFileSync(
      file,
      Buffer.concat([bytes.subarray(0, start), forged, trailer]),
    );
    await expect(
      restore(createHash('sha256').update(forged).digest('hex')),
    ).rejects.toThrow(/corrupt/);
  }
  // A self-consistent index and receipt are not enough: a reachable
  // payload omitted from *both* must still fail the staged ledger rebuild.
  const omitted = manifest.payloads.pop();
  const incomplete = Buffer.from(JSON.stringify(manifest));
  const trailer = Buffer.alloc(4);
  trailer.writeUInt32BE(incomplete.length);
  writeFileSync(
    file,
    Buffer.concat([
      bytes.subarray(0, start - omitted.size),
      incomplete,
      trailer,
    ]),
  );
  await expect(
    restore(createHash('sha256').update(incomplete).digest('hex')),
  ).rejects.toThrow();
  expect(readdirSync(root).sort()).toEqual(['cold.wharfie', 'original']);
});

it.each(['before', 'after'])(
  'survives process death %s the publication rename without publishing partial stores',
  async (cut) => {
    const { view } = await seed();
    const { manifestSha256 } = await backup();
    const target = layout('interrupted');
    const child = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const request = JSON.parse(process.argv[1]);
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (to !== request.layout.dataRoot + '/applications') return rename(from, to);
      if (process.argv[2] === 'after') rename(from, to);
      process.kill(process.pid, 'SIGKILL');
    };
    syncBuiltinESMExports();
    const {restoreColdCheckpoint} = await import('./src/core/runtime/cold-checkpoint.js');
    await restoreColdCheckpoint(request);
  `,
        JSON.stringify({ layout: target, identity, file, manifestSha256 }),
        cut,
      ],
      {
        env: {
          ...process.env,
          WHARFIE_DATA_ROOT: target.dataRoot,
          NODE_NO_WARNINGS: '1',
        },
        timeout: 20000,
        encoding: 'utf8',
      },
    );
    expect(child.stderr).toBe('');
    expect(child.signal).toBe('SIGKILL');
    await expect(restore(manifestSha256, 'interrupted')).rejects.toThrow(
      /exists/,
    );
    if (cut === 'before') {
      expect(readdirSync(target.dataRoot)).toEqual([]);
      await restore(manifestSha256);
    }
    await withLocalAppStorageLayout(
      cut === 'before' ? layout('fresh') : target,
      () =>
        withExecutionLedger(
          async (ledger) => {
            expect(await ledger.rebuildRun(runId)).toEqual(view);
          },
          { readOnly: true },
        ),
    );
  },
);

it.each([true, false])(
  'verifies joined run-now evidence across backup/restore (paused: %s)',
  async (paused) => {
    const runNowApp = createRunNowApp({
      schedules: { refresh: { cron: '10 * * * *' } },
      waitMs: 24 * 60 * MINUTE,
    });
    const schedAppId = runNowApp.execution.manifest.app.id;
    const schedRevId = runNowApp.revisionId;
    const schedIdentity = {
      appId: schedAppId,
      revisionId: schedRevId,
      artifactId: `waf1_${'A'.repeat(43)}`,
    };
    const schedBinding = runNowApp.bindings.refresh;
    const origLayout = createLocalAppStorageLayout({
      appId: schedAppId,
      dataRoot: join(root, 'sched-orig'),
    });
    const restoredLayout = createLocalAppStorageLayout({
      appId: schedAppId,
      dataRoot: join(root, 'sched-restored'),
    });
    const schedFile = join(root, 'sched.wharfie');
    const reqId = createRunNowId(schedAppId, 'backup-key');
    const sessionId = createLedgerServiceSessionId();
    /** @type {string} */
    let holdPartition = '';

    await withLocalAppStorageLayout(origLayout, () =>
      withExecutionLedger((ledger, context) =>
        withExecutionLedgerCoordinatorAuthority({
          appId: schedAppId,
          coordinatorId: sessionId,
          ledger,
          context,
          async handler(bound) {
            const serviceId = createLedgerServiceId({ appId: schedAppId });
            const lifecycle = createLedgerServiceLifecycle(context);
            const ownershipStore = createLedgerServiceOwnership(context);
            const { ownership } = await ownershipStore.claimOwnership({
              serviceId,
              appId: schedAppId,
              scopeId: 'local',
              principalId: 'operator',
              sessionId,
              ownerKind: LedgerServiceOwnerKind.RESIDENT,
              expected: null,
              claimedAt: 10,
            });
            const started = await lifecycle.start({
              ...schedIdentity,
              serviceId,
              sessionId,
            });
            const fence = {
              serviceId,
              sessionId,
              generation: started.lifecycle.generation,
            };
            await lifecycle.markReady(fence);
            const observer = createResidentScheduleObserver({
              ledger: bound,
              ownership,
              execution: runNowApp.execution,
              controlContext: context,
            });
            await observer.observe({ observedAt: 2 * MINUTE });
            await observer.runNow({
              request: createRunNowRequest(schedBinding, reqId),
              observedAt: 3 * MINUTE,
            });
            await observer.observe({ observedAt: 10 * MINUTE });
            const pauseReq = {
              appId: schedAppId,
              revisionId: schedRevId,
              action: /** @type {const} */ ('pause'),
              expectedVersion: 0,
            };
            if (paused) {
              await changeLocalAdmission({
                ledger: bound,
                controlContext: context,
                execution: runNowApp.execution,
                ownership,
                request: pauseReq,
                requestId: admissionRequestId(pauseReq),
                now: () => 11 * MINUTE,
              });
            }
            const cursor = await createScheduleControl(context).getCursor({
              appId: schedAppId,
              scheduleId: 'refresh',
            });
            if (!cursor) throw new Error('Expected schedule cursor.');
            expect(cursor).toMatchObject({
              activationBoundary: 10 * MINUTE,
              horizon: 10 * MINUTE,
            });
            holdPartition = scheduleCursorFence(cursor).keyValue;
            const hold =
              await createScheduleControl(context).getRunNowHold(cursor);
            expect(hold).toEqual({ requestId: reqId, joined: true });
            await ownershipStore.releaseOwnership({
              serviceId: ownership.serviceId,
              scopeId: ownership.scopeId,
              principalId: ownership.principalId,
              sessionId: ownership.sessionId,
              generation: ownership.generation,
            });
            await lifecycle.markStopping(fence);
            await lifecycle.markStopped(fence);
          },
        }),
      ),
    );

    // Clean backup and restore succeeds and retains the joined hold and request.
    const backed = await backupColdCheckpoint({
      layout: origLayout,
      identity: schedIdentity,
      file: schedFile,
    });
    await restoreColdCheckpoint({
      layout: restoredLayout,
      identity: schedIdentity,
      file: schedFile,
      manifestSha256: backed.manifestSha256,
    });
    await withLocalAppStorageLayout(restoredLayout, () =>
      withExecutionLedger(
        async (_ledger, context) => {
          const control = createScheduleControl(context);
          const cursor = await control.getCursor({
            appId: schedAppId,
            scheduleId: 'refresh',
          });
          if (!cursor) throw new Error('Expected restored schedule cursor.');
          expect(await control.getRunNowHold(cursor)).toEqual({
            requestId: reqId,
            joined: true,
          });
        },
        { readOnly: true },
      ),
    );

    // The manual run has no calendar cause, even after a minute joined it.
    /** @type {any} */
    let savedReq;
    await withLocalAppStorageLayout(origLayout, () =>
      withExecutionLedger(async (_ledger, context) => {
        savedReq = await context.db.get({
          tableName: context.tableName,
          keyName: 'run_id',
          keyValue: reqId,
          sortKeyName: 'sort_key',
          sortKeyValue: 'schedule-control/v1/run-now-request',
          consistentRead: true,
        });
        await context.db.remove({
          tableName: context.tableName,
          keyName: 'run_id',
          keyValue: reqId,
          sortKeyName: 'sort_key',
          sortKeyValue: 'schedule-control/v1/run-now-request',
        });
      }),
    );
    await expect(
      backupColdCheckpoint({
        layout: origLayout,
        identity: schedIdentity,
        file: join(root, 'bad-req.wharfie'),
      }),
    ).rejects.toThrow(/paused schedule|request record/i);

    // Restoring the request and deleting the hold row must also refuse backup.
    await withLocalAppStorageLayout(origLayout, () =>
      withExecutionLedger(async (_ledger, context) => {
        await context.db.put({
          tableName: context.tableName,
          keyName: 'run_id',
          sortKeyName: 'sort_key',
          record: savedReq,
        });
        await context.db.remove({
          tableName: context.tableName,
          keyName: 'run_id',
          keyValue: holdPartition,
          sortKeyName: 'sort_key',
          sortKeyValue: 'schedule-control/v1/run-now-hold',
        });
      }),
    );
    await expect(
      backupColdCheckpoint({
        layout: origLayout,
        identity: schedIdentity,
        file: join(root, 'bad-hold.wharfie'),
      }),
    ).rejects.toThrow(/paused schedule|retained schedule|hold record/i);
  },
);

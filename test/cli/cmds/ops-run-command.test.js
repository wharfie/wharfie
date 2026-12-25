/* eslint-env jest */
/* eslint-disable jsdoc/require-jsdoc */

import { afterEach, describe, expect, it } from '@jest/globals';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { compileApplicationRevision } from '../../../src/cli/app/compile-application-revision.js';
import { loadApp } from '../../../src/cli/app/load-app.js';
import createVanillaDB from '../../../src/core/lib/db/adapters/vanilla.js';
import {
  APPLICATION_STATE_TABLE_NAME,
  createControlDBClient,
  resolveExecutionPayloadStoreId,
} from '../../../src/core/lib/config/db.js';
import {
  AttemptStatus,
  EffectStatus,
  InvocationStatus,
  RunStatus,
  createExecutionLedger,
} from '../../../src/core/lib/db/tables/execution-ledger.js';
import createLMDB from '../../../src/core/lib/db/adapters/lmdb.js';
import {
  createApplicationStateBusinessKey,
  createApplicationStateTable,
} from '../../../src/core/lib/db/tables/application-state.js';
import { createLedgerServiceOwnership } from '../../../src/core/lib/db/tables/ledger-service-lifecycle.js';
import { createLocalExecutionPayloadStore } from '../../../src/core/lib/payload-store/local.js';
import { APPLICATION_STATE_EFFECT_EVIDENCE_VERIFIERS } from '../../../src/core/runtime/effects/application-state.js';
import { acquireLocalStoreHost } from '../../../src/core/runtime/local-store-host.js';
import {
  MANUAL_LEDGER_INVOCATION_ID,
  createManualLedgerRunId,
} from '../../../src/core/runtime/manual-ledger-run.js';
import { acquireLocalLedgerServiceSession } from '../../../src/core/runtime/services/ledger-service.js';
import {
  cleanupIsolatedAuthoredAppFixtures,
  createIsolatedAuthoredAppFixture,
} from '../../helpers/isolated-authored-app.js';
import { removeOwnedTempRoot } from '../../run-jest.js';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(testDir, '../../..');
const binPath = path.join(repoRoot, 'bin', 'wharfie');
const authoredHelloWorldDir = path.join(
  repoRoot,
  'test',
  'fixtures',
  'apps',
  'authored-hello-world',
);
/** @type {Array<ReturnType<typeof createIsolatedAuthoredAppFixture>>} */
const authoredAppFixtures = [];

afterEach(() => {
  cleanupIsolatedAuthoredAppFixtures(authoredAppFixtures);
});

/** @returns {string} - Fresh copy of the tracked authored application. */
function createHelloWorldDirectory() {
  const fixture = createIsolatedAuthoredAppFixture(authoredHelloWorldDir, {
    prefix: 'wharfie-ops-run-app-',
  });
  authoredAppFixtures.push(fixture);
  return fixture.appDir;
}

/**
 * @param {string} dbPath - Shared local control-store root.
 * @returns {ReturnType<typeof createLocalExecutionPayloadStore>} - Matching CLI payload store.
 */
function createPayloadStore(dbPath) {
  const payloadPath = path.join(dbPath, 'execution-payloads');
  return createLocalExecutionPayloadStore({
    path: payloadPath,
    storeId: resolveExecutionPayloadStoreId(payloadPath),
  });
}

/**
 * @param {string[]} args - CLI arguments.
 * @param {Record<string, string | undefined>} env - Child environment.
 * @param {number} [timeout] - Optional command deadline in milliseconds.
 * @returns {import('node:child_process').SpawnSyncReturns<string>} - Child result.
 */
function runCli(args, env, timeout = 30_000) {
  return /** @type {import('node:child_process').SpawnSyncReturns<string>} */ (
    spawnSync(process.execPath, [binPath, ...args], {
      cwd: repoRoot,
      encoding: 'utf8',
      env,
      ...(timeout === undefined ? {} : { timeout, killSignal: 'SIGKILL' }),
    })
  );
}

/**
 * Start the public source CLI without blocking the test process.
 * @param {string[]} args - CLI arguments.
 * @param {Record<string, string | undefined>} env - Child environment.
 */
function startCli(args, env) {
  const child = spawn(process.execPath, [binPath, ...args], {
    cwd: repoRoot,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (!child.stdout || !child.stderr) {
    child.kill('SIGKILL');
    throw new Error('The source CLI child did not expose stdout and stderr.');
  }
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => {
    stdout += String(chunk);
  });
  child.stderr.on('data', (chunk) => {
    stderr += String(chunk);
  });
  const output = () => ({ stdout, stderr });
  const exited = once(child, 'close').then(([code, signal]) => ({
    code,
    signal,
    ...output(),
  }));
  // Keep a spawn error observed until the test explicitly awaits exited.
  exited.catch(() => undefined);
  return { child, exited, output };
}

/**
 * @param {ReturnType<typeof startCli>} runner
 * @param {number} timeoutMs
 * @param {string} label
 */
async function waitForExit(runner, timeoutMs, label) {
  const controller = new AbortController();
  try {
    const exit = await Promise.race([
      runner.exited,
      delay(timeoutMs, undefined, { signal: controller.signal }).catch(
        () => undefined,
      ),
    ]);
    if (exit) return exit;
    throw new Error(
      `Timed out waiting ${timeoutMs}ms for ${label} (pid ${runner.child.pid}): ${JSON.stringify(runner.output())}`,
    );
  } finally {
    controller.abort();
  }
}

/**
 * Run the public source CLI asynchronously so an in-process store host stays
 * responsive and a hung child is always killed and reaped inside its bound.
 * @param {string[]} args - CLI arguments.
 * @param {Record<string, string | undefined>} env - Child environment.
 * @param {number} [timeoutMs] - Command deadline in milliseconds.
 */
async function runCliAsync(args, env, timeoutMs = 20_000) {
  const runner = startCli(args, env);
  try {
    return await waitForExit(runner, timeoutMs, `wharfie ${args.join(' ')}`);
  } catch (error) {
    if (runner.child.exitCode === null && runner.child.signalCode === null) {
      runner.child.kill('SIGKILL');
    }
    await waitForExit(runner, 5_000, 'timed-out CLI cleanup').catch(
      () => undefined,
    );
    throw error;
  }
}

/**
 * @param {ReturnType<typeof startCli>} runner
 * @param {string} label
 */
async function assertRunnerAlive(runner, label) {
  if (runner.child.exitCode === null && runner.child.signalCode === null) {
    return;
  }
  const exit = await runner.exited;
  throw new Error(`ops run exited before ${label}: ${JSON.stringify(exit)}`);
}

/**
 * STARTED authorizes dispatch before the handler can listen for cancellation.
 * Wait for that listener without opening the live owner's LMDB environment.
 * @param {ReturnType<typeof startCli>} runner
 * @param {string} readyPath
 * @param {string} runId
 * @param {number} [timeoutMs]
 */
async function waitForCancellationListener(
  runner,
  readyPath,
  runId,
  timeoutMs = 25_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(readyPath)) {
    await assertRunnerAlive(
      runner,
      `the cancellation listener was ready for ${runId}`,
    );
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new Error(
        `Timed out waiting for the cancellation listener for ${runId} (pid ${runner.child.pid}): ${JSON.stringify(runner.output())}`,
      );
    }
    const controller = new AbortController();
    let exit;
    try {
      exit = await Promise.race([
        runner.exited,
        delay(Math.min(25, remaining), undefined, {
          signal: controller.signal,
        }).catch(() => undefined),
      ]);
    } finally {
      controller.abort();
    }
    if (exit) {
      throw new Error(
        `ops run exited before the cancellation listener was ready for ${runId}: ${JSON.stringify(exit)}`,
      );
    }
  }
  await assertRunnerAlive(
    runner,
    `cancellation could be sent for ${runId} after listener readiness`,
  );
}

/**
 * @param {string[]} args
 * @param {Record<string, string | undefined>} env
 * @param {ReturnType<typeof startCli>} [runner]
 * @param {number} [timeoutMs]
 */
async function runOperatorJson(args, env, runner, timeoutMs = 20_000) {
  let result;
  try {
    result = await runCliAsync(['ops', ...args, '--json'], env, timeoutMs);
  } catch (error) {
    if (runner) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(
        `${detail} (runner pid=${runner.child.pid}, exitCode=${runner.child.exitCode}, signalCode=${runner.child.signalCode}, output=${JSON.stringify(runner.output())})`,
      );
    }
    throw error;
  }
  if (result.code !== 0 || result.signal !== null) {
    const runnerDetail = runner
      ? ` (runner pid=${runner.child.pid}, exitCode=${runner.child.exitCode}, signalCode=${runner.child.signalCode}, output=${JSON.stringify(runner.output())})`
      : '';
    throw new Error(
      `ops ${args.join(' ')} failed (code=${result.code}, signal=${result.signal}): ${result.stderr} ${result.stdout}${runnerDetail}`,
    );
  }
  expect(result.stderr).toBe('');
  return JSON.parse(result.stdout);
}

/**
 * Host one local control store like a live resident so child CLI invocations
 * never open a second native LMDB environment beside the test's writable handle.
 * @param {string} dbPath
 */
async function openHostedControlDb(dbPath) {
  const host = await acquireLocalStoreHost({ storePath: dbPath });
  /** @type {import('../../../src/core/lib/db/base.js').DBClient | undefined} */
  let db;
  async function close() {
    /** @type {unknown[]} */
    const errors = [];
    try {
      await host?.stopServing();
    } catch (error) {
      errors.push(error);
    }
    try {
      await db?.close();
    } catch (error) {
      errors.push(error);
    }
    try {
      await host?.release();
    } catch (error) {
      errors.push(error);
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) {
      throw new AggregateError(errors, 'Hosted control-store cleanup failed.');
    }
  }
  try {
    db = await createControlDBClient('lmdb', { path: dbPath });
    host?.serve(() =>
      createControlDBClient('lmdb', { path: dbPath, readOnly: true }),
    );
    return { db, close };
  } catch (error) {
    await close();
    throw error;
  }
}

describe('wharfie ops run', () => {
  it('exposes idempotency-key terminology without the legacy operation ID flag', () => {
    const env = { ...process.env, NODE_ENV: 'development' };
    const help = runCli(['ops', 'run', '--help'], env);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('--idempotency-key <idempotencyKey>');
    expect(help.stdout).not.toContain('--operation-id');

    const legacy = runCli(
      ['ops', 'run', '--operation-id', 'legacy-operation-id'],
      env,
    );
    expect(legacy.status).toBe(1);
    expect(legacy.stderr).toMatch(/unknown option.*operation-id/i);
  });

  it('refuses to claim work while the application resident session is active', async () => {
    const helloWorldDir = createHelloWorldDirectory();
    const dbPath = mkdtempSync(
      path.join(os.tmpdir(), 'wharfie-ops-run-owner-'),
    );
    const tableName = 'execution-ledger-owner-test';
    const appId = 'hello-world-demo';
    const idempotencyKey = 'blocked-by-resident-service';
    const runId = createManualLedgerRunId({ appId, idempotencyKey });
    const sessionRoot = path.join(dbPath, 'ledger-service-sessions');
    const applicationStatePath = path.join(dbPath, 'application-state');
    /** @type {Awaited<ReturnType<typeof openHostedControlDb>> | undefined} */
    let hosted;
    /** @type {Awaited<ReturnType<typeof acquireLocalLedgerServiceSession>> | undefined} */
    let owner;
    try {
      hosted = await openHostedControlDb(dbPath);
      const ownership = createLedgerServiceOwnership({
        db: hosted.db,
        tableName,
      });
      owner = await acquireLocalLedgerServiceSession({
        appId,
        ownership,
        ownerKind: 'resident',
        sessionRoot,
      });
      const result = await runCliAsync(
        [
          'ops',
          'run',
          '--activity',
          'echo-event',
          '--idempotency-key',
          idempotencyKey,
          '--dir',
          helloWorldDir,
        ],
        {
          ...process.env,
          NODE_ENV: 'development',
          WHARFIE_EXECUTION_LEDGER_TABLE: tableName,
          WHARFIE_ARTIFACT_BUCKET: 'service-bucket',
          WHARFIE_DB_ADAPTER: 'lmdb',
          WHARFIE_DB_PATH: dbPath,
          WHARFIE_CONTROL_ADAPTER: 'lmdb',
          WHARFIE_CONTROL_PATH: dbPath,
          WHARFIE_EXECUTION_PAYLOAD_PATH: path.join(
            dbPath,
            'execution-payloads',
          ),
          WHARFIE_LEDGER_SERVICE_SESSION_PATH: sessionRoot,
          WHARFIE_APPLICATION_STATE_ADAPTER: 'lmdb',
          WHARFIE_APPLICATION_STATE_PATH: applicationStatePath,
        },
      );

      expect(result.code).toBe(1);
      expect(result.signal).toBeNull();
      expect(result.stderr).toContain(
        'Local service session is already active',
      );
      expect(existsSync(applicationStatePath)).toBe(false);

      await expect(
        createExecutionLedger({
          db: hosted.db,
          tableName,
          payloadStore: createPayloadStore(dbPath),
        }).rebuildRun(runId),
      ).resolves.toBeNull();
    } finally {
      try {
        await owner?.release();
      } finally {
        try {
          await hosted?.close();
        } finally {
          rmSync(dbPath, { recursive: true, force: true });
        }
      }
    }
  }, 30000);

  it('refuses to alias application state onto the execution-control root', () => {
    const helloWorldDir = createHelloWorldDirectory();
    const dbPath = mkdtempSync(
      path.join(os.tmpdir(), 'wharfie-ops-run-store-alias-'),
    );
    try {
      const result = runCli(
        [
          'ops',
          'run',
          '--activity',
          'echo-event',
          '--idempotency-key',
          'aliased-local-stores',
          '--dir',
          helloWorldDir,
        ],
        {
          ...process.env,
          NODE_ENV: 'development',
          WHARFIE_ARTIFACT_BUCKET: 'service-bucket',
          WHARFIE_CONTROL_ADAPTER: 'vanilla',
          WHARFIE_CONTROL_PATH: dbPath,
          WHARFIE_EXECUTION_PAYLOAD_PATH: path.join(
            dbPath,
            'execution-payloads',
          ),
          WHARFIE_APPLICATION_STATE_ADAPTER: 'lmdb',
          WHARFIE_APPLICATION_STATE_PATH: path.join(dbPath, 'child', '..'),
        },
      );
      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(/must use distinct local roots/i);
      expect(existsSync(path.join(dbPath, 'lmdb'))).toBe(false);
    } finally {
      rmSync(dbPath, { recursive: true, force: true });
    }
  });

  it.each([
    ['explicit', 'development'],
    ['ambient test default', 'test'],
  ])(
    'rejects %s vanilla application state without materializing its root',
    (selection, nodeEnv) => {
      const helloWorldDir = createHelloWorldDirectory();
      const dbPath = mkdtempSync(
        path.join(os.tmpdir(), 'wharfie-ops-run-vanilla-app-state-'),
      );
      const applicationStatePath = path.join(dbPath, 'application-state');
      try {
        /** @type {Record<string, string | undefined>} */
        const env = {
          ...process.env,
          NODE_ENV: nodeEnv,
          WHARFIE_ARTIFACT_BUCKET: 'service-bucket',
          WHARFIE_CONTROL_ADAPTER: 'vanilla',
          WHARFIE_CONTROL_PATH: dbPath,
          WHARFIE_EXECUTION_PAYLOAD_PATH: path.join(
            dbPath,
            'execution-payloads',
          ),
          WHARFIE_APPLICATION_STATE_PATH: applicationStatePath,
        };
        if (selection === 'explicit') {
          env.WHARFIE_APPLICATION_STATE_ADAPTER = 'vanilla';
        } else {
          delete env.WHARFIE_APPLICATION_STATE_ADAPTER;
        }

        const result = runCli(
          [
            'ops',
            'run',
            '--activity',
            'echo-event',
            '--idempotency-key',
            `vanilla-app-state-${selection.replaceAll(' ', '-')}`,
            '--dir',
            helloWorldDir,
          ],
          env,
        );
        expect(result.status).toBe(1);
        expect(result.stderr).toMatch(
          /requires the LMDB application-state adapter/i,
        );
        expect(existsSync(applicationStatePath)).toBe(false);
      } finally {
        rmSync(dbPath, { recursive: true, force: true });
      }
    },
  );

  it('executes an app activity through the append-only ledger and deduplicates an exact retry', async () => {
    const helloWorldDir = createHelloWorldDirectory();
    const dbPath = mkdtempSync(path.join(os.tmpdir(), 'wharfie-ops-run-'));
    const tableName = 'execution-ledger-test';
    const appId = 'hello-world-demo';
    const idempotencyKey = 'op-1';
    const runId = createManualLedgerRunId({ appId, idempotencyKey });
    /** @type {import('../../../src/core/lib/db/base.js').DBClient | undefined} */
    let inspectDb;

    try {
      const loadedApp = await loadApp({ dir: helloWorldDir });
      const expectedRevision = await compileApplicationRevision({
        appDir: loadedApp.appDir,
        manifest: loadedApp.manifest,
      });
      const args = [
        'ops',
        'run',
        '--activity',
        'echo-event',
        '--idempotency-key',
        idempotencyKey,
        '--dir',
        helloWorldDir,
        '--input',
        '{"who":"ops-run"}',
        '--caller-metadata',
        '{"requestId":"ops-request","resources":{"note":"ordinary metadata"}}',
      ];
      const env = {
        ...process.env,
        NODE_ENV: 'development',
        WHARFIE_EXECUTION_LEDGER_TABLE: tableName,
        WHARFIE_ARTIFACT_BUCKET: 'service-bucket',
        WHARFIE_DB_ADAPTER: 'vanilla',
        WHARFIE_DB_PATH: dbPath,
        WHARFIE_CONTROL_ADAPTER: 'vanilla',
        WHARFIE_CONTROL_PATH: dbPath,
        WHARFIE_EXECUTION_PAYLOAD_PATH: path.join(dbPath, 'execution-payloads'),
        WHARFIE_APPLICATION_STATE_ADAPTER: 'lmdb',
        WHARFIE_APPLICATION_STATE_PATH: path.join(dbPath, 'application-state'),
      };
      const first = runCli(args, env);

      expect(first.status).toBe(0);
      expect(first.stderr).toBe('');
      expect(first.stdout).toContain(
        `app ${appId}, run ${runId}@${expectedRevision.revisionId}`,
      );
      expect(first.stdout).toContain('idempotency_key');
      expect(first.stdout).not.toContain('operation_id');
      expect(first.stdout).toContain(runId);
      expect(first.stdout).toContain("'COMPLETED'");
      expect(first.stdout).toContain(
        'Executed durable activity through attempt 1',
      );

      inspectDb = createVanillaDB({ path: dbPath });
      const ledger = createExecutionLedger({
        db: inspectDb,
        tableName,
        payloadStore: createPayloadStore(dbPath),
      });
      const firstView = await ledger.rebuildRun(runId);
      expect(firstView).not.toBeNull();
      if (!firstView) throw new Error('Expected durable manual run');
      expect(firstView.run).toMatchObject({
        runId,
        appId,
        revisionId: expectedRevision.revisionId,
        status: RunStatus.COMPLETED,
        version: 4,
      });
      expect(firstView.invocations).toEqual([
        expect.objectContaining({
          invocationId: MANUAL_LEDGER_INVOCATION_ID,
          activityId: 'echo-event',
          status: InvocationStatus.COMPLETED,
          requestRef: expect.objectContaining({
            payloadSchema: 'wharfie.execution.activity-request.v1',
          }),
        }),
      ]);
      expect(firstView.attempts).toEqual([
        expect.objectContaining({
          status: AttemptStatus.COMPLETED,
          generation: 1,
          terminal: expect.objectContaining({
            type: 'completed',
          }),
          evidenceRef: expect.objectContaining({
            payloadSchema: 'wharfie.execution.activity-evidence.v1',
          }),
        }),
      ]);
      expect(JSON.stringify(firstView)).not.toContain('ops-request');
      expect(JSON.stringify(firstView)).not.toContain('ordinary metadata');
      expect(JSON.stringify(firstView)).not.toContain('hello ops-run');
      expect(
        firstView.events.map(
          (/** @type {Record<string, any>} */ event) => event.type,
        ),
      ).toEqual([
        'manual-run-created',
        'attempt-claimed',
        'attempt-started',
        'attempt-terminal',
      ]);

      await inspectDb.close();
      inspectDb = undefined;
      const retry = runCli([...args, '--json'], env);
      expect(retry.status).toBe(0);
      expect(retry.stderr).toBe('');
      expect(JSON.parse(retry.stdout.trim())).toEqual({
        schemaVersion: 1,
        kind: 'wharfie.execution-ledger.activity-run',
        appId,
        runId,
        revisionId: expectedRevision.revisionId,
        activityId: 'echo-event',
        idempotencyKey,
        disposition: 'completed',
        reused: true,
        runStatus: RunStatus.COMPLETED,
        invocationStatus: InvocationStatus.COMPLETED,
        attempt: {
          generation: 1,
          status: AttemptStatus.COMPLETED,
        },
      });
      expect(retry.stdout).not.toMatch(/ops-request|ordinary metadata/);

      inspectDb = createVanillaDB({ path: dbPath });
      const retryView = await createExecutionLedger({
        db: inspectDb,
        tableName,
        payloadStore: createPayloadStore(dbPath),
      }).rebuildRun(runId);
      expect(retryView?.events).toHaveLength(4);
      expect(retryView?.attempts).toHaveLength(1);
    } finally {
      await inspectDb?.close?.();
      rmSync(dbPath, { recursive: true, force: true });
    }
  }, 20000);

  it.each(['vanilla', 'lmdb'])(
    'persists and replays a managed application-state effect with %s control state',
    async (controlAdapter) => {
      const appDir = mkdtempSync(
        path.join(os.tmpdir(), 'wharfie-ops-run-effect-app-'),
      );
      const dbPath = mkdtempSync(
        path.join(os.tmpdir(), 'wharfie-ops-run-effect-db-'),
      );
      const applicationStatePath = path.join(dbPath, 'application-state');
      const tableName = `managed-effect-${controlAdapter}`;
      const appId = `managed-effect-${controlAdapter}-demo`;
      const idempotencyKey = 'persist-one-value';
      const runId = createManualLedgerRunId({ appId, idempotencyKey });
      const appApiUrl = pathToFileURL(
        path.join(repoRoot, 'src', 'app.js'),
      ).href;
      /** @type {import('../../../src/core/lib/db/base.js').DBClient | undefined} */
      let controlDb;
      /** @type {import('../../../src/core/lib/db/base.js').DBClient | undefined} */
      let applicationStateDb;

      try {
        writeFileSync(
          path.join(appDir, 'package.json'),
          `${JSON.stringify({ private: true, type: 'module' })}\n`,
        );
        writeFileSync(
          path.join(appDir, 'cli.js'),
          'export async function main() {}\n',
        );
        writeFileSync(
          path.join(appDir, 'activity.js'),
          `export async function persist(input, runtime) {
            const stored = await runtime.effects.request({
              effectId: 'persist-value',
              capability: 'application-state',
              operation: 'put-if-absent',
              input: { key: input.key, value: input.value },
              requestedReplayProperties: ['idempotent', 'transactional'],
            });
            return { stored };
          }\n`,
        );
        writeFileSync(
          path.join(appDir, 'wharfie.app.js'),
          `import { defineApp } from ${JSON.stringify(appApiUrl)};
           export default defineApp({
             schemaVersion: 4,
             app: { id: ${JSON.stringify(appId)} },
             cli: {
               entrypoint: {
                 kind: 'node',
                 path: './cli.js',
                 export: 'main',
               },
             },
             targets: [
               {
                 nodeVersion: '24.13.1',
                 platform: 'darwin',
                 architecture: 'arm64',
               },
               {
                 nodeVersion: '24.13.1',
                 platform: 'linux',
                 architecture: 'x64',
                 libc: 'glibc',
               },
             ],
             activities: {
               persist: {
                 entrypoint: {
                   kind: 'node',
                   path: './activity.js',
                   export: 'persist',
                 },
               },
             },
           });\n`,
        );

        const args = [
          'ops',
          'run',
          '--activity',
          'persist',
          '--idempotency-key',
          idempotencyKey,
          '--dir',
          appDir,
          '--input',
          '{"key":"operator-choice","value":{"answer":42}}',
        ];
        const env = {
          ...process.env,
          NODE_ENV: 'development',
          WHARFIE_EXECUTION_LEDGER_TABLE: tableName,
          WHARFIE_ARTIFACT_BUCKET: 'service-bucket',
          WHARFIE_CONTROL_ADAPTER: controlAdapter,
          WHARFIE_CONTROL_PATH: dbPath,
          WHARFIE_EXECUTION_PAYLOAD_PATH: path.join(
            dbPath,
            'execution-payloads',
          ),
          WHARFIE_LEDGER_SERVICE_SESSION_PATH: path.join(
            dbPath,
            'ledger-service-sessions',
          ),
          WHARFIE_APPLICATION_STATE_ADAPTER: 'lmdb',
          WHARFIE_APPLICATION_STATE_PATH: applicationStatePath,
        };

        const first = runCli(args, env);
        expect(first.status).toBe(0);
        expect(first.stderr).toBe('');
        expect(first.stdout).toContain("'COMPLETED'");

        controlDb =
          controlAdapter === 'lmdb'
            ? createLMDB({ path: dbPath, readOnly: true })
            : createVanillaDB({ path: dbPath, readOnly: true });
        const ledger = createExecutionLedger({
          db: controlDb,
          tableName,
          payloadStore: createPayloadStore(dbPath),
          effectEvidenceVerifiers: [
            ...APPLICATION_STATE_EFFECT_EVIDENCE_VERIFIERS,
          ],
        });
        const firstView = await ledger.rebuildRun(runId);
        expect(firstView).not.toBeNull();
        if (!firstView) throw new Error('Expected managed-effect run');
        expect(firstView.run).toMatchObject({
          runId,
          appId,
          status: RunStatus.COMPLETED,
          version: 7,
        });
        expect(firstView.effects).toEqual([
          expect.objectContaining({
            effectId: 'persist-value',
            status: EffectStatus.COMPLETED,
            requestedReplayProperties: ['idempotent', 'transactional'],
            substantiatedReplayProperties: ['idempotent', 'transactional'],
            destination: expect.objectContaining({
              kind: 'application-state',
              configuration: expect.objectContaining({
                namespace: appId,
                tableName: APPLICATION_STATE_TABLE_NAME,
              }),
            }),
          }),
        ]);
        expect(
          firstView.events.map(
            (/** @type {Record<string, any>} */ event) => event.type,
          ),
        ).toEqual([
          'manual-run-created',
          'attempt-claimed',
          'attempt-started',
          'effect-requested',
          'effect-started',
          'effect-completed',
          'attempt-terminal',
        ]);
        const effect = firstView.effects[0];
        await controlDb.close();
        controlDb = undefined;

        applicationStateDb = createLMDB({
          path: applicationStatePath,
          readOnly: true,
        });
        const applicationState = createApplicationStateTable({
          db: applicationStateDb,
          tableName: APPLICATION_STATE_TABLE_NAME,
        });
        const businessKey = createApplicationStateBusinessKey(
          appId,
          'operator-choice',
        );
        const firstBusiness = await applicationState.readBusinessByPhysicalKey(
          businessKey.resourceId,
          businessKey.sortKey,
        );
        const firstReceipt = await applicationState.readReceipt(
          effect.destinationEffectId,
        );
        expect(firstBusiness).toMatchObject({
          namespace: appId,
          logical_key: 'operator-choice',
          value: { answer: 42 },
          created_by_destination_effect_id: effect.destinationEffectId,
        });
        expect(firstReceipt).toMatchObject({
          destination_effect_id: effect.destinationEffectId,
          business_record_digest: firstBusiness?.record_digest,
          outcome_code: 'inserted',
          inserted: true,
        });
        await applicationStateDb.close();
        applicationStateDb = undefined;
        rmSync(applicationStatePath, { recursive: true, force: true });
        expect(existsSync(applicationStatePath)).toBe(false);

        const retry = runCli(args, env);
        expect(retry.status).toBe(0);
        expect(retry.stderr).toBe('');
        expect(retry.stdout).toContain('attempt 1');
        expect(existsSync(applicationStatePath)).toBe(false);

        controlDb =
          controlAdapter === 'lmdb'
            ? createLMDB({ path: dbPath, readOnly: true })
            : createVanillaDB({ path: dbPath, readOnly: true });
        const retryView = await createExecutionLedger({
          db: controlDb,
          tableName,
          payloadStore: createPayloadStore(dbPath),
          effectEvidenceVerifiers: [
            ...APPLICATION_STATE_EFFECT_EVIDENCE_VERIFIERS,
          ],
        }).rebuildRun(runId);
        expect(retryView?.events).toHaveLength(7);
        expect(retryView?.effects).toHaveLength(1);
        await controlDb.close();
        controlDb = undefined;
      } finally {
        await controlDb?.close?.();
        await applicationStateDb?.close?.();
        try {
          removeOwnedTempRoot(appDir, { recursive: true, force: true });
        } finally {
          removeOwnedTempRoot(dbPath, { recursive: true, force: true });
        }
      }
    },
    60_000,
  );

  it('cancels a live source-owned attempt through the public owner command', async () => {
    const appDir = mkdtempSync(
      path.join(os.tmpdir(), 'wharfie-ops-run-cancel-app-'),
    );
    const dbPath = mkdtempSync(
      path.join(os.tmpdir(), 'wharfie-ops-run-cancel-db-'),
    );
    const tableName = 'source-owner-cancellation';
    const appId = 'source-owner-cancellation-demo';
    const idempotencyKey = 'wait-for-owner-cancellation';
    const requestId = 'source-cli-cancel-request';
    const runId = createManualLedgerRunId({ appId, idempotencyKey });
    const readyPath = path.join(dbPath, 'listener-ready');
    const abortedPath = path.join(dbPath, 'observed-abort');
    const appApiUrl = pathToFileURL(path.join(repoRoot, 'src', 'app.js')).href;
    const sessionPath = path.join(dbPath, 'ledger-service-sessions');
    const applicationStatePath = path.join(dbPath, 'application-state');
    const env = {
      ...process.env,
      NODE_ENV: 'development',
      WHARFIE_EXECUTION_LEDGER_TABLE: tableName,
      WHARFIE_ARTIFACT_BUCKET: 'service-bucket',
      WHARFIE_DB_ADAPTER: 'lmdb',
      WHARFIE_DB_PATH: dbPath,
      WHARFIE_CONTROL_ADAPTER: 'lmdb',
      WHARFIE_CONTROL_PATH: dbPath,
      WHARFIE_EXECUTION_PAYLOAD_PATH: path.join(dbPath, 'execution-payloads'),
      WHARFIE_LEDGER_SERVICE_SESSION_PATH: sessionPath,
      WHARFIE_APPLICATION_STATE_ADAPTER: 'lmdb',
      WHARFIE_APPLICATION_STATE_PATH: applicationStatePath,
    };
    /** @type {ReturnType<typeof startCli> | undefined} */
    let runner;

    try {
      writeFileSync(
        path.join(appDir, 'package.json'),
        `${JSON.stringify({ private: true, type: 'module' })}\n`,
      );
      writeFileSync(
        path.join(appDir, 'cli.js'),
        'export async function main() {}\n',
      );
      writeFileSync(
        path.join(appDir, 'activity.js'),
        `import { writeFileSync } from 'node:fs';
        export async function waitForCancellation(input, runtime) {
          runtime.signal.throwIfAborted();
          await new Promise((resolve) => {
            runtime.signal.addEventListener('abort', resolve, { once: true });
            writeFileSync(input.readyPath, '', { flag: 'wx' });
          });
          writeFileSync(
            input.abortedPath,
            JSON.stringify({
              attemptId: runtime.invocation.attemptId,
              aborted: runtime.signal.aborted,
              code: runtime.signal.reason?.code ?? null,
            }),
            { flag: 'wx' },
          );
          return { observedCancellation: true };
        }\n`,
      );
      writeFileSync(
        path.join(appDir, 'wharfie.app.js'),
        `import { defineApp } from ${JSON.stringify(appApiUrl)};
         export default defineApp({
           schemaVersion: 4,
           app: { id: ${JSON.stringify(appId)} },
           cli: {
             entrypoint: {
               kind: 'node',
               path: './cli.js',
               export: 'main',
             },
           },
           targets: [
             {
               nodeVersion: '24.13.1',
               platform: 'darwin',
               architecture: 'arm64',
             },
             {
               nodeVersion: '24.13.1',
               platform: 'linux',
               architecture: 'x64',
               libc: 'glibc',
             },
           ],
           activities: {
             wait: {
               entrypoint: {
                 kind: 'node',
                 path: './activity.js',
                 export: 'waitForCancellation',
               },
             },
           },
         });\n`,
      );

      runner = startCli(
        [
          'ops',
          'run',
          '--activity',
          'wait',
          '--idempotency-key',
          idempotencyKey,
          '--dir',
          appDir,
          '--input',
          JSON.stringify({ readyPath, abortedPath }),
        ],
        env,
      );
      await waitForCancellationListener(runner, readyPath, runId);

      // Inspect through the foreground store host, once the handler is waiting.
      const started = await runOperatorJson(
        ['inspect', '--run-id', runId],
        env,
        runner,
      );
      expect(started).toMatchObject({
        integrity: { verified: true },
        run: { runId, appId, status: RunStatus.RUNNING },
        invocations: [{ activityId: 'wait', status: InvocationStatus.RUNNING }],
        attempts: [
          {
            attemptId: expect.any(String),
            generation: 1,
            status: AttemptStatus.STARTED,
          },
        ],
        history: [
          { type: 'manual-run-created' },
          { type: 'attempt-claimed' },
          { type: 'attempt-started' },
        ],
      });
      const attemptId = started.attempts[0].attemptId;

      const cancellationResponse = await runOperatorJson(
        ['cancel', '--run-id', runId, '--request-id', requestId],
        env,
        runner,
      );
      expect(cancellationResponse).toEqual({
        schemaVersion: 1,
        kind: 'wharfie.execution-ledger.cancel',
        runId,
        requestId,
        outcome: 'cancellation-requested',
        delivery: 'started',
        runStatus: RunStatus.RUNNING,
        invocationStatus: InvocationStatus.RUNNING,
      });

      const completed = await waitForExit(
        runner,
        15_000,
        'ops run cancellation shutdown',
      );
      expect(completed).toMatchObject({
        code: 1,
        signal: null,
        stderr: expect.stringContaining(`finished ${RunStatus.CANCELLED}`),
      });
      expect(JSON.parse(readFileSync(abortedPath, 'utf8'))).toEqual({
        attemptId,
        aborted: true,
        code: 'operator-cancel-requested',
      });

      const db = await createControlDBClient('lmdb', {
        path: dbPath,
        readOnly: true,
      });
      try {
        const view = await createExecutionLedger({
          db,
          tableName,
          payloadStore: createPayloadStore(dbPath),
        }).rebuildRun(runId);
        expect(view).toMatchObject({
          run: {
            status: RunStatus.CANCELLED,
            cancellationRequest: { requestId },
          },
          invocations: [
            {
              status: InvocationStatus.CANCELLED,
              cancellationRequest: { requestId },
            },
          ],
          attempts: [
            {
              attemptId,
              status: AttemptStatus.CANCELLED,
              cancellationRequest: { requestId },
              terminal: { type: 'cancelled' },
            },
          ],
          events: [
            { type: 'manual-run-created' },
            { type: 'attempt-claimed' },
            { type: 'attempt-started' },
            {
              type: 'manual-cancellation-requested',
              transition_id: expect.stringMatching(/^wlc_[A-Za-z0-9_-]{43}$/),
            },
            { type: 'attempt-terminal' },
          ],
        });
      } finally {
        await db.close();
      }
    } finally {
      if (runner?.child.exitCode === null && runner.child.signalCode === null) {
        runner.child.kill('SIGKILL');
      }
      if (runner) {
        await waitForExit(runner, 5_000, 'ops run cleanup').catch(
          () => undefined,
        );
      }
      try {
        removeOwnedTempRoot(dbPath, { recursive: true, force: true });
      } finally {
        // A killed runner can strand a read-only prepared source revision.
        removeOwnedTempRoot(appDir, { recursive: true, force: true });
      }
    }
  }, 90_000);

  it('rejects reusing an idempotency key for a changed immutable revision', async () => {
    const appDir = mkdtempSync(
      path.join(os.tmpdir(), 'wharfie-ops-run-revision-app-'),
    );
    const dbPath = mkdtempSync(
      path.join(os.tmpdir(), 'wharfie-ops-run-revision-db-'),
    );
    const tableName = 'revision-fence-ledger';
    const appId = 'revision-fence-cli';
    const idempotencyKey = 'stable-provider-operation';
    const runId = createManualLedgerRunId({ appId, idempotencyKey });
    const appApiUrl = pathToFileURL(path.join(repoRoot, 'src', 'app.js')).href;
    /** @type {import('../../../src/core/lib/db/base.js').DBClient | undefined} */
    let inspectDb;

    /** @param {string} marker - Source behavior marker. */
    const writeActivity = (marker) => {
      writeFileSync(
        path.join(appDir, 'activity.js'),
        `export async function work(input, runtime) {
          return {
            marker: ${JSON.stringify(marker)},
            revisionId: runtime.invocation.revisionId,
            value: input.value,
          };
        }\n`,
      );
    };

    try {
      writeFileSync(
        path.join(appDir, 'package.json'),
        `${JSON.stringify({ private: true, type: 'module' })}\n`,
      );
      writeFileSync(
        path.join(appDir, 'wharfie.app.js'),
        `import { defineApp } from ${JSON.stringify(appApiUrl)};
         export default defineApp({
           schemaVersion: 4,
           app: { id: ${JSON.stringify(appId)} },
           cli: {
             entrypoint: {
               kind: 'node',
               path: './activity.js',
               export: 'work',
             },
           },
           targets: [{
             nodeVersion: '24.13.1',
             platform: 'linux',
             architecture: 'x64',
             libc: 'glibc',
           }],
           activities: {
             work: {
               entrypoint: {
                 kind: 'node',
                 path: './activity.js',
                 export: 'work',
               },
             },
           },
         });\n`,
      );
      writeActivity('v1');

      const firstLoadedApp = await loadApp({ dir: appDir });
      const firstRevision = await compileApplicationRevision({
        appDir: firstLoadedApp.appDir,
        manifest: firstLoadedApp.manifest,
      });
      const env = {
        ...process.env,
        NODE_ENV: 'development',
        WHARFIE_EXECUTION_LEDGER_TABLE: tableName,
        WHARFIE_ARTIFACT_BUCKET: 'service-bucket',
        WHARFIE_DB_ADAPTER: 'vanilla',
        WHARFIE_DB_PATH: dbPath,
        WHARFIE_CONTROL_ADAPTER: 'vanilla',
        WHARFIE_CONTROL_PATH: dbPath,
        WHARFIE_EXECUTION_PAYLOAD_PATH: path.join(dbPath, 'execution-payloads'),
        WHARFIE_APPLICATION_STATE_ADAPTER: 'lmdb',
        WHARFIE_APPLICATION_STATE_PATH: path.join(dbPath, 'application-state'),
      };
      const args = [
        'ops',
        'run',
        '--activity',
        'work',
        '--idempotency-key',
        idempotencyKey,
        '--dir',
        appDir,
        '--input',
        '{"value":1}',
      ];
      const first = runCli(args, env);

      expect(first.status).toBe(0);
      expect(first.stderr).toBe('');
      expect(first.stdout).toContain(firstRevision.revisionId);

      writeActivity('v2');
      const secondLoadedApp = await loadApp({ dir: appDir });
      const secondRevision = await compileApplicationRevision({
        appDir: secondLoadedApp.appDir,
        manifest: secondLoadedApp.manifest,
      });
      expect(secondRevision.revisionId).not.toBe(firstRevision.revisionId);

      const second = runCli(args, env);
      expect(second.status).toBe(1);
      expect(second.stderr).toContain(
        'Execution ledger run conflicts with existing work',
      );

      inspectDb = createVanillaDB({ path: dbPath });
      const view = await createExecutionLedger({
        db: inspectDb,
        tableName,
        payloadStore: createPayloadStore(dbPath),
      }).rebuildRun(runId);
      expect(view?.run).toMatchObject({
        revisionId: firstRevision.revisionId,
        status: RunStatus.COMPLETED,
      });
      expect(view?.attempts).toEqual([
        expect.objectContaining({
          status: AttemptStatus.COMPLETED,
          terminal: expect.objectContaining({
            type: 'completed',
          }),
          evidenceRef: expect.objectContaining({
            payloadSchema: 'wharfie.execution.activity-evidence.v1',
          }),
        }),
      ]);
      expect(view?.events).toHaveLength(4);
    } finally {
      await inspectDb?.close?.();
      try {
        removeOwnedTempRoot(appDir, { recursive: true, force: true });
      } finally {
        removeOwnedTempRoot(dbPath, { recursive: true, force: true });
      }
    }
  }, 60_000);
});

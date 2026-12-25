/* eslint-env jest */
/* eslint-disable jsdoc/require-jsdoc */

import { afterEach, describe, expect, it } from '@jest/globals';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import {
  AttemptStatus,
  InvocationStatus,
  RunStatus,
} from '../../../src/core/lib/db/tables/execution-ledger.js';
import { findLocalStoreHost } from '../../../src/core/runtime/local-store-host.js';
import { createManualLedgerRunId } from '../../../src/core/runtime/manual-ledger-run.js';
import {
  cleanupIsolatedAuthoredAppFixtures,
  createIsolatedAuthoredAppFixture,
} from '../../helpers/isolated-authored-app.js';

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
const itOnUnix = process.platform === 'win32' ? it.skip : it;
/** @type {Array<ReturnType<typeof createIsolatedAuthoredAppFixture>>} */
const authoredAppFixtures = [];

afterEach(() => {
  cleanupIsolatedAuthoredAppFixtures(authoredAppFixtures);
});

/** @returns {string} - Fresh copy of the tracked authored application. */
function createHelloWorldDirectory() {
  const fixture = createIsolatedAuthoredAppFixture(authoredHelloWorldDir, {
    prefix: 'wharfie-ops-resident-app-',
  });
  authoredAppFixtures.push(fixture);
  return fixture.appDir;
}

/**
 * @param {string[]} args - Source CLI arguments.
 * @param {Record<string, string | undefined>} env - Isolated child environment.
 * @param {number} [timeout] - Command deadline in milliseconds.
 * @returns {import('node:child_process').SpawnSyncReturns<string>} - Completed CLI result.
 */
function runCli(args, env, timeout = 20_000) {
  return /** @type {import('node:child_process').SpawnSyncReturns<string>} */ (
    spawnSync(process.execPath, [binPath, ...args], {
      cwd: repoRoot,
      encoding: 'utf8',
      env,
      timeout,
      killSignal: 'SIGKILL',
    })
  );
}

/**
 * @typedef LiveCli
 * @property {import('node:child_process').ChildProcess} child - Running source CLI process.
 * @property {Promise<{code: number | null, signal: NodeJS.Signals | null, stdout: string, stderr: string}>} exited - Captured process completion.
 * @property {() => {stdout: string, stderr: string}} output - Current captured output.
 */

/**
 * @param {string[]} args - Source CLI arguments.
 * @param {Record<string, string | undefined>} env - Isolated child environment.
 * @returns {LiveCli} - Running process and its bounded-observation handles.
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
  const exited = once(child, 'close').then(([code, signal]) => ({
    code,
    signal,
    stdout,
    stderr,
  }));
  exited.catch(() => undefined);
  return {
    child,
    exited,
    output: () => ({ stdout, stderr }),
  };
}

/**
 * @param {string} output - CLI stdout.
 * @param {string} label - Failure context.
 * @returns {Record<string, any>} - Parsed object row.
 */
function parseJsonRow(output, label) {
  const lines = output
    .trim()
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  for (const line of lines) {
    try {
      const value = JSON.parse(line);
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        return value;
      }
    } catch {
      // Continue so incidental process output cannot hide the expected row.
    }
  }
  throw new Error(`${label} did not write a JSON object: ${output}`);
}

/**
 * @param {Record<string, string | undefined>} env - Isolated child environment.
 * @param {string} runId - Exact durable run identity.
 * @param {number} [timeoutMs] - Command deadline in milliseconds.
 * @returns {Record<string, any>} - Redacted verified operator view.
 */
function inspectRun(env, runId, timeoutMs = 20_000) {
  const result = runCli(
    ['ops', 'inspect', '--run-id', runId, '--json'],
    env,
    timeoutMs,
  );
  if (result.error || result.status !== 0) {
    throw new Error(
      `ops inspect failed (status=${result.status}, signal=${result.signal}, error=${result.error?.message || 'none'}): ${result.stderr || result.stdout}`,
    );
  }
  return parseJsonRow(result.stdout, 'ops inspect');
}

/**
 * Wait for the resident's store host before invoking ops inspect so startup
 * never races a native read-only LMDB open.
 * @param {{controlPath: string, env: Record<string, string | undefined>, runId: string, worker: LiveCli, timeoutMs?: number}} options - Terminal-run wait controls.
 * @returns {Promise<Record<string, any>>} - Completed verified operator view.
 */
async function waitForCompletedRun(options) {
  const deadline = Date.now() + (options.timeoutMs || 30_000);
  const assertWorkerAlive = () => {
    if (
      options.worker.child.exitCode !== null ||
      options.worker.child.signalCode !== null
    ) {
      const output = options.worker.output();
      throw new Error(
        `Resident worker exited before completion: exitCode=${options.worker.child.exitCode} signalCode=${options.worker.child.signalCode || 'none'} ${output.stderr || output.stdout}`,
      );
    }
  };
  const sleepOrExit = async (/** @type {number} */ ms) => {
    const controller = new AbortController();
    try {
      const exit = await Promise.race([
        options.worker.exited,
        delay(ms, undefined, { signal: controller.signal }).catch(
          () => undefined,
        ),
      ]);
      if (exit) {
        throw new Error(
          `Resident worker exited before completion: exitCode=${exit.code} signalCode=${exit.signal || 'none'} ${exit.stderr || exit.stdout}`,
        );
      }
    } finally {
      controller.abort();
    }
  };
  while (Date.now() < deadline) {
    assertWorkerAlive();
    if (
      (await findLocalStoreHost({ storePath: options.controlPath })) !==
      undefined
    ) {
      break;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await sleepOrExit(Math.min(25, remaining));
  }
  while (Date.now() < deadline) {
    assertWorkerAlive();
    const remaining = Math.max(1, deadline - Date.now());
    const view = inspectRun(
      options.env,
      options.runId,
      Math.min(remaining, 20_000),
    );
    if (
      view.run?.status === RunStatus.COMPLETED &&
      view.invocations?.some(
        (/** @type {Record<string, any>} */ invocation) =>
          invocation.status === InvocationStatus.COMPLETED,
      ) &&
      view.attempts?.some(
        (/** @type {Record<string, any>} */ attempt) =>
          attempt.status === AttemptStatus.COMPLETED,
      )
    ) {
      return view;
    }
    const sleepMs = Math.min(50, Math.max(0, deadline - Date.now()));
    if (sleepMs <= 0) break;
    await sleepOrExit(sleepMs);
  }
  throw new Error(
    `Timed out waiting for ${options.runId} to complete (pid ${options.worker.child.pid}): ${JSON.stringify(options.worker.output())}`,
  );
}

/**
 * @param {LiveCli} live - Running child.
 * @param {number} timeoutMs - Maximum graceful-exit wait.
 * @returns {Promise<{code: number | null, signal: NodeJS.Signals | null, stdout: string, stderr: string}>} - Captured completion.
 */
async function waitForExit(live, timeoutMs) {
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  try {
    return await Promise.race([
      live.exited,
      new Promise((_resolve, reject) => {
        timer = setTimeout(
          () =>
            reject(new Error('Timed out waiting for the CLI child to exit.')),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

describe('wharfie ops resident worker', () => {
  itOnUnix(
    'carries an offline source submission through durable completion and graceful SIGTERM',
    async () => {
      const root = mkdtempSync(
        path.join(os.tmpdir(), 'wharfie-ops-resident-e2e-'),
      );
      const helloWorldDir = createHelloWorldDirectory();
      const controlPath = path.join(root, 'control');
      const tableName = 'source-resident-worker-e2e';
      const idempotencyKey = 'offline-source-resident-e2e';
      const runId = createManualLedgerRunId({
        appId: 'hello-world-demo',
        idempotencyKey,
      });
      const env = {
        ...process.env,
        NODE_ENV: 'development',
        NO_COLOR: '1',
        WHARFIE_ARTIFACT_BUCKET: 'service-bucket',
        WHARFIE_DB_ADAPTER: 'lmdb',
        WHARFIE_DB_PATH: path.join(root, 'general'),
        WHARFIE_CONTROL_ADAPTER: 'lmdb',
        WHARFIE_CONTROL_PATH: controlPath,
        WHARFIE_EXECUTION_LEDGER_TABLE: tableName,
        WHARFIE_EXECUTION_PAYLOAD_PATH: path.join(root, 'payloads'),
        WHARFIE_LEDGER_SERVICE_SESSION_PATH: path.join(root, 'sessions'),
        WHARFIE_APPLICATION_STATE_ADAPTER: 'lmdb',
        WHARFIE_APPLICATION_STATE_PATH: path.join(root, 'application-state'),
      };
      /** @type {LiveCli | undefined} */
      let worker;

      try {
        const submitted = runCli(
          [
            'ops',
            'submit',
            '--dir',
            helloWorldDir,
            '--activity',
            'echo-event',
            '--idempotency-key',
            idempotencyKey,
            '--input',
            '{"who":"submit-payload-private"}',
            '--caller-metadata',
            '{"requestId":"submit-metadata-private"}',
            '--json',
          ],
          env,
        );
        expect(submitted.status).toBe(0);
        expect(submitted.stderr).toBe('');
        const accepted = parseJsonRow(submitted.stdout, 'ops submit');
        expect(accepted).toEqual({
          schemaVersion: 1,
          kind: 'wharfie.execution-ledger.activity-submit',
          appId: 'hello-world-demo',
          runId,
          revisionId: expect.stringMatching(/^wrv1_[A-Za-z0-9_-]{43}$/),
          activityId: 'echo-event',
          idempotencyKey,
          reused: false,
          runStatus: RunStatus.RUNNING,
          invocationStatus: InvocationStatus.RUNNABLE,
        });
        expect(submitted.stdout).not.toMatch(
          /submit-payload-private|submit-metadata-private/,
        );

        const runnable = inspectRun(env, runId);
        expect(runnable).toMatchObject({
          integrity: { verified: true },
          run: {
            runId,
            appId: 'hello-world-demo',
            revisionId: accepted.revisionId,
            status: RunStatus.RUNNING,
          },
          invocations: [
            expect.objectContaining({
              invocationId: 'manual',
              activityId: 'echo-event',
              status: InvocationStatus.RUNNABLE,
              generation: 0,
            }),
          ],
          attempts: [],
        });

        worker = startCli(['ops', 'worker', '--dir', helloWorldDir], env);
        const completed = await waitForCompletedRun({
          controlPath,
          env,
          runId,
          worker,
        });
        expect(completed).toMatchObject({
          integrity: { verified: true },
          run: {
            runId,
            revisionId: accepted.revisionId,
            status: RunStatus.COMPLETED,
          },
          invocations: [
            expect.objectContaining({
              invocationId: 'manual',
              activityId: 'echo-event',
              status: InvocationStatus.COMPLETED,
              generation: 1,
            }),
          ],
          attempts: [
            expect.objectContaining({
              invocationId: 'manual',
              status: AttemptStatus.COMPLETED,
              generation: 1,
            }),
          ],
        });

        expect(worker.child.kill('SIGTERM')).toBe(true);
        const stopped = await waitForExit(worker, 15_000);
        expect(stopped).toMatchObject({ code: 0, signal: null, stderr: '' });
        expect(stopped.stdout).toContain(
          'Starting resident activity worker for app hello-world-demo@',
        );
        expect(stopped.stdout).toContain(
          'Resident activity worker drained and stopped.',
        );
      } finally {
        if (
          worker &&
          worker.child.exitCode === null &&
          worker.child.signalCode === null
        ) {
          worker.child.kill('SIGKILL');
        }
        await worker?.exited.catch(() => undefined);
        rmSync(root, { recursive: true, force: true });
      }
    },
    60_000,
  );
});

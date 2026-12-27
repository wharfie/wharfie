/* eslint-env jest */

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from '@jest/globals';
import { ChildProcess, execFile, spawnSync } from 'node:child_process';
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inspect, promisify } from 'node:util';

import { startActivityHelper } from '../../src/core/lib/code-execution/activity-helper.js';
import worker from '../../src/core/lib/code-execution/worker.js';
import WharfieFunction, {
  ActivityAttemptTransportError,
} from '../../src/core/resources/builds/function.js';
import { getActivityAttemptProtocolSymbol } from '../../src/core/runtime/activity-attempt.js';
import {
  ACTIVITY_PROTOCOL_NAME,
  ACTIVITY_PROTOCOL_VERSION,
} from '../../src/core/runtime/activity-protocol.js';
import { transportDiagnosticFields } from '../../src/core/runtime/activity-transport-diagnostic.js';
import { localActivityWorkerGuard } from '../../src/core/runtime/activity-worker-guard.js';

// A lost status used to surface only when this budget expired, as 'timeout'.
// Tests distinguish the reported reason and status, never the elapsed time.
const TIMEOUT_MS = 10_000;
const TEST_TIMEOUT_MS = 30_000;

/** @type {string} */
let root;

beforeEach(async () => {
  root = await fsp.mkdtemp(path.join(os.tmpdir(), 'activity-helper-'));
});

afterEach(async () => {
  jest.restoreAllMocks();
  await worker._clearSandboxCache();
  await fsp.rm(root, { force: true, recursive: true });
});

/**
 * Observe the private pipes of real helpers. The public result deliberately
 * reduces every nonzero status to one reason, so it cannot show which status
 * the supervisor reported.
 * @param {(child: ChildProcess) => void} [onSpawn] - Adjust a launched child.
 * @returns {{status: string}} - Raw bytes from the status pipe.
 */
function observeSpawn(onSpawn) {
  const seen = { status: '' };
  const { prototype } = /** @type {any} */ (ChildProcess);
  const spawn = prototype.spawn;
  jest.spyOn(prototype, 'spawn').mockImplementation(
    /** @this {ChildProcess} */
    function (...args) {
      const result = Reflect.apply(spawn, this, args);
      this.stdio[3]?.on('data', (chunk) => {
        seen.status += chunk;
      });
      onSpawn?.(this);
      return result;
    },
  );
  return seen;
}

/**
 * @param {string} program - Node program run in the private directory.
 * @param {Record<string, any>} [overrides] - Helper request overrides.
 */
function startProgram(program, overrides = {}) {
  return startActivityHelper(
    {
      executable: process.execPath,
      args: ['-e', program],
      env: {},
      timeoutMs: TIMEOUT_MS,
      ...overrides,
    },
    root,
  );
}

/** @param {string} name - File created by a helper. */
async function waitForFile(name) {
  const file = path.join(root, name);
  const until = performance.now() + TIMEOUT_MS;
  for (;;) {
    try {
      return await fsp.readFile(file, 'utf8');
    } catch (error) {
      const code = /** @type {NodeJS.ErrnoException} */ (error).code;
      if (code !== 'ENOENT' || performance.now() >= until) throw error;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
}

/** @param {string} name - File holding the PID of a helper process. */
async function expectGone(name) {
  const pid = Number(await fsp.readFile(path.join(root, name), 'utf8'));
  expect(pid).toBeGreaterThan(1);
  expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
}

describe('activity helper launch failure', () => {
  it(
    'survives descriptor exhaustion and can launch again afterwards',
    async () => {
      const module = new URL(
        '../../src/core/lib/code-execution/activity-helper.js',
        import.meta.url,
      );
      const script = `
        import { closeSync, openSync } from 'node:fs';
        const { startActivityHelper } = await import(${JSON.stringify(module.href)});
        const launch = () => startActivityHelper(
          { executable: '/bin/echo', args: ['alive'], env: {}, timeoutMs: ${TIMEOUT_MS} },
          ${JSON.stringify(root)},
        );
        const held = [];
        let exhausted;
        try {
          for (;;) held.push(openSync('/dev/null', 'r'));
        } catch (error) {
          exhausted = error.code;
        }
        let failure;
        try {
          launch();
        } catch (error) {
          failure = { message: error.message, code: error.code ?? null };
        }
        // The operating system error arrives on a later tick.
        await new Promise((resolve) => setImmediate(resolve));
        for (const fd of held) closeSync(fd);
        console.log(JSON.stringify({ exhausted, failure, next: await launch().closed }));
      `;
      // An unhandled child error would exit nonzero and reject here.
      const { stdout, stderr } = await promisify(execFile)('/bin/sh', [
        '-c',
        'ulimit -n 128 && exec "$@"',
        'sh',
        process.execPath,
        '--input-type=module',
        '-e',
        script,
      ]);
      expect(JSON.parse(stdout)).toEqual({
        exhausted: 'EMFILE',
        failure: { message: 'Activity helper launch failed.', code: null },
        next: { ok: true, stdout: 'alive\n' },
      });
      expect(stderr).not.toContain('EMFILE');
    },
    TEST_TIMEOUT_MS,
  );

  it('reports only helper-launch-failed and keeps the coordinator open', async () => {
    const name = 'helper-without-pipes';
    const symbol = getActivityAttemptProtocolSymbol(name);
    const codeString = `
      const execute = ({ transport }) => transport.runHelper({
        executable: '/bin/echo', args: [], env: {}, timeoutMs: ${TIMEOUT_MS},
      });
      execute.supportsHelpers = true;
      globalThis[Symbol.for(${JSON.stringify(symbol)})] = execute;
    `;
    const emitted = jest.fn();
    // Node's own behavior for EMFILE and ENFILE: no stdio, then an event.
    jest
      .spyOn(/** @type {any} */ (ChildProcess).prototype, 'spawn')
      .mockImplementationOnce(
        /** @this {ChildProcess} */
        function () {
          process.nextTick(() => {
            emitted();
            this.emit(
              'error',
              Object.assign(new Error('private-os-detail'), { code: 'EMFILE' }),
            );
          });
        },
      );
    const guard = new AbortController();
    const before = worker._getOwnedSandboxRoots();
    const error = await localActivityWorkerGuard
      .run(guard, () =>
        WharfieFunction.runPreparedActivityAttempt(
          name,
          { codeString },
          {
            protocol: ACTIVITY_PROTOCOL_NAME,
            protocolVersion: ACTIVITY_PROTOCOL_VERSION,
            type: 'start',
            revisionId: `wrv1_${'A'.repeat(43)}`,
            activityId: name,
            runId: 'run-1',
            invocationId: 'invocation-1',
            attemptId: 'attempt-1',
            fencingToken: 'fence-1',
            input: {},
            caller: { metadata: {} },
          },
        ),
      )
      .catch((cause) => cause);

    expect(emitted).toHaveBeenCalledTimes(1);
    expect(error).toBeInstanceOf(ActivityAttemptTransportError);
    expect(transportDiagnosticFields(error).diagnostic).toEqual({
      schemaVersion: 1,
      category: 'helper-launch-failed',
      stage: 'execution',
      startFrame: 'sent',
      terminalFrame: 'none',
      elapsedMs: expect.any(Number),
    });
    expect(inspect(error, { depth: null })).not.toMatch(
      /private-os-detail|EMFILE/,
    );
    // Nothing was launched, so there is no lost process to fence.
    expect(guard.signal.aborted).toBe(false);
    expect(worker._getOwnedSandboxRoots()).toEqual(before);
  });
});

describe('activity helper status', () => {
  it('preserves an environment entry named like the shell read variable', async () => {
    const value = 'literal $1=value with spaces';
    const helper = startProgram(
      `process.stdout.write(JSON.stringify([process.env.item, process.env.OTHER, process.argv.slice(1)]))`,
      { env: { item: value, OTHER: 'after' } },
    );
    await expect(helper.closed).resolves.toEqual({
      ok: true,
      stdout: JSON.stringify([value, 'after', []]),
    });
  });

  it.each([
    [0, { ok: true, stdout: 'cleaned' }],
    [7, { ok: false, reason: 'failed' }],
  ])(
    'reports real status %i from a command that sends TERM to its own group',
    async (code, expected) => {
      const seen = observeSpawn();
      const helper = startProgram(`
        const alive = setInterval(() => {}, 1000);
        process.on('SIGTERM', () => {
          process.exitCode = ${code};
          process.stdout.write('cleaned');
          clearInterval(alive);
        });
        process.kill(0, 'SIGTERM');
      `);
      await expect(helper.closed).resolves.toEqual(expected);
      expect(seen.status).toBe(`${code}\n`);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'reports a command ended by its own group TERM as a failure',
    async () => {
      const seen = observeSpawn();
      const helper = startProgram(`
        setInterval(() => {}, 1000);
        process.kill(0, 'SIGTERM');
      `);
      await expect(helper.closed).resolves.toEqual({
        ok: false,
        reason: 'failed',
      });
      // 128 + SIGTERM. This also shows that the command did not inherit an
      // ignored TERM from its supervisor.
      expect(seen.status).toBe('143\n');
    },
    TEST_TIMEOUT_MS,
  );

  it.each(['UID', 'PPID'])(
    'settles when the shell may refuse to export %s',
    async (key) => {
      // Shells differ: bash marks these names readonly, dash does not.
      const refused =
        spawnSync('/bin/sh', [
          '-c',
          'export "$1" || exit 1',
          'sh',
          `${key}=12345`,
        ]).status !== 0;
      const seen = observeSpawn();
      const helper = startProgram(
        `require('node:fs').writeFileSync('launched', '');
         process.stdout.write(process.env.${key});`,
        { env: { [key]: '12345' } },
      );
      await expect(helper.closed).resolves.toEqual(
        refused
          ? { ok: false, reason: 'failed' }
          : { ok: true, stdout: '12345' },
      );
      // The status of a refusal belongs to the shell. It only has to arrive.
      expect(seen.status).toMatch(refused ? /^[1-9][0-9]*\n$/ : /^0\n$/);
      expect(await fsp.readdir(root)).toEqual(refused ? [] : ['launched']);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'settles without launching when the environment is cut short',
    async () => {
      // The same early exit as a refused export, under every shell.
      const seen = observeSpawn((child) => {
        const environment = /** @type {import('node:stream').Writable} */ (
          child.stdio[4]
        );
        const end = environment.end.bind(environment);
        jest
          .spyOn(environment, 'end')
          .mockImplementation(() => end('VALUE=incomplete\n'));
      });
      const helper = startProgram(
        "require('node:fs').writeFileSync('launched', '')",
        { env: { VALUE: 'complete' } },
      );
      await expect(helper.closed).resolves.toEqual({
        ok: false,
        reason: 'failed',
      });
      expect(seen.status).toBe('125\n');
      expect(await fsp.readdir(root)).toEqual([]);
    },
    TEST_TIMEOUT_MS,
  );
});

describe('activity helper containment', () => {
  it.each([
    ['keeps the result of a command that ended', 'ended'],
    ['reports a command timeout', 'timeout'],
    ['gives up sooner after an interruption', 'running'],
    ['gives up sooner if interrupted during that wait', 'probing'],
  ])(
    '%s when its group takes ten seconds to disappear',
    async (_label, mode) => {
      const kill = process.kill;
      const now = performance.now.bind(performance);
      let probes = 0;
      let elapsed = 0;
      jest.spyOn(performance, 'now').mockImplementation(() => now() + elapsed);
      jest.spyOn(process, 'kill').mockImplementation((pid, signal) => {
        // The first probe authorizes the launch. The second follows the stop.
        if (pid < 0 && ++probes === 2) {
          if (mode === 'probing') helper.stop();
          elapsed = 10_000;
          throw Object.assign(new Error('exiting'), { code: 'EPERM' });
        }
        return kill(pid, signal);
      });
      const helper = startProgram(
        mode === 'running' || mode === 'timeout'
          ? `setInterval(() => {}, 1000);
             require('node:fs').writeFileSync('running', String(process.pid));`
          : `process.stdout.write('done');`,
        { timeoutMs: mode === 'timeout' ? 500 : TEST_TIMEOUT_MS },
      );
      const closed = helper.closed.catch((error) => error.message);
      if (mode === 'running') {
        await waitForFile('running');
        helper.stop();
      }
      await expect(closed).resolves.toEqual(
        mode === 'ended'
          ? { ok: true, stdout: 'done' }
          : mode === 'timeout'
            ? { ok: false, reason: 'timeout' }
            : 'Activity helper group exit unconfirmed.',
      );
      expect(probes).toBeGreaterThanOrEqual(2);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'brings the close limit forward if interrupted before the leader exits',
    async () => {
      const start = globalThis.setTimeout;
      /** @type {number[]} */
      const limits = [];
      jest.spyOn(globalThis, 'setTimeout').mockImplementation(
        /** @type {any} */ (
          (/** @type {() => void} */ callback, /** @type {number} */ ms) => {
            limits.push(ms);
            if (ms === 60_000) queueMicrotask(() => helper.stop());
            return start(callback, ms);
          }
        ),
      );
      const helper = startProgram(`process.stdout.write('done');`);
      await expect(helper.closed).resolves.toEqual({
        ok: false,
        reason: 'interrupted',
      });
      expect(limits.filter((ms) => ms === 60_000 || ms === 5_000)).toEqual([
        60_000, 5_000,
      ]);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'uses the five-second shutdown limit when beforeStart fails',
    async () => {
      const start = globalThis.setTimeout;
      /** @type {number[]} */
      const limits = [];
      jest.spyOn(globalThis, 'setTimeout').mockImplementation(
        /** @type {any} */ (
          (/** @type {() => void} */ callback, /** @type {number} */ ms) => {
            limits.push(ms);
            return start(callback, ms);
          }
        ),
      );
      const helper = startActivityHelper(
        {
          executable: process.execPath,
          args: ['-e', `process.stdout.write('done');`],
          env: {},
          timeoutMs: TEST_TIMEOUT_MS,
        },
        root,
        async () => {
          throw new Error('pin failed');
        },
      );
      await expect(helper.closed).rejects.toThrow(
        'Helper supervision could not be established.',
      );
      expect(limits.filter((ms) => ms === 60_000 || ms === 5_000)).toEqual([
        5_000,
      ]);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'reaps a TERM-resistant descendant after the command signals its group',
    async () => {
      const descendant = `
        process.on('SIGTERM', () => {});
        setInterval(() => {}, 1000);
        require('node:fs').writeFileSync('descendant', String(process.pid));
      `;
      const helper = startProgram(`
        const { existsSync } = require('node:fs');
        require('node:child_process').spawn(
          process.execPath, ['-e', ${JSON.stringify(descendant)}], { stdio: 'ignore' },
        );
        process.on('SIGTERM', () => process.exit(0));
        setInterval(() => {
          if (existsSync('descendant')) process.kill(0, 'SIGTERM');
        }, 10);
      `);
      await expect(helper.closed).resolves.toEqual({ ok: true, stdout: '' });
      await expectGone('descendant');
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'does not turn a clean exit after a stop into success',
    async () => {
      const helper = startProgram(`
        process.on('SIGTERM', () => process.exit(0));
        setInterval(() => {}, 1000);
        require('node:fs').writeFileSync('running', String(process.pid));
      `);
      await waitForFile('running');
      helper.stop();
      await expect(helper.closed).resolves.toEqual({
        ok: false,
        reason: 'interrupted',
      });
      await expectGone('running');
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'keeps the budget of a command that survives its own group TERM',
    async () => {
      const helper = startProgram('', {
        executable: '/bin/sh',
        args: ['-c', 'trap "" TERM; kill -TERM 0; while :; do :; done'],
        timeoutMs: 500,
      });
      await expect(helper.closed).resolves.toEqual({
        ok: false,
        reason: 'timeout',
      });
    },
    TEST_TIMEOUT_MS,
  );

  it.each(['USR1', 'HUP', 'ALRM'])(
    'survives a command signalling its own group with %s and reaps it on timeout',
    async (signal) => {
      const helper = startProgram('', {
        executable: '/bin/sh',
        args: [
          '-c',
          `trap "" ${signal}; printf '%d' "$$" > running; kill -${signal} 0; /bin/sleep 30`,
        ],
        timeoutMs: 500,
      });
      await expect(helper.closed).resolves.toEqual({
        ok: false,
        reason: 'timeout',
      });
      await expectGone('running');
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'reaps a command whose process group is suspended with SIGSTOP',
    async () => {
      const helper = startProgram('', {
        executable: '/bin/sh',
        args: [
          '-c',
          'printf "%d" "$$" > stopped; kill -STOP 0; printf resumed > resumed',
        ],
        timeoutMs: 500,
      });
      await expect(helper.closed).resolves.toEqual({
        ok: false,
        reason: 'timeout',
      });
      await expectGone('stopped');
      await expect(fsp.stat(path.join(root, 'resumed'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
    },
    TEST_TIMEOUT_MS,
  );
});

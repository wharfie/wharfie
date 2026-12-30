/* eslint-env jest */
/* eslint-disable jsdoc/require-jsdoc */

import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { createHash } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MessagePort, Worker } from 'node:worker_threads';

import { getActivityAttemptProtocolSymbol } from '../../../src/core/runtime/activity-attempt.js';
import { transportDiagnosticFields } from '../../../src/core/runtime/activity-transport-diagnostic.js';
import { localActivityWorkerGuard } from '../../../src/core/runtime/activity-worker-guard.js';
import {
  ACTIVITY_PROTOCOL_NAME,
  ACTIVITY_PROTOCOL_VERSION,
} from '../../../src/core/runtime/activity-protocol.js';
import worker from '../../../src/core/lib/code-execution/worker.js';
import { startActivityHelper } from '../../../src/core/lib/code-execution/activity-helper.js';
import WharfieFunction, {
  ActivityAttemptEvidenceError,
  ActivityAttemptTransportError,
} from '../../../src/core/resources/builds/function.js';
import FunctionResource from '../../../src/core/resources/builds/function-resource.js';

/**
 * @param {string} activityId - Activity logical ID.
 * @param {Record<string, any>} [overrides] - Start frame overrides.
 * @returns {Record<string, any>} - Valid Activity Protocol start frame.
 */
function startFrame(activityId, overrides = {}) {
  return {
    protocol: ACTIVITY_PROTOCOL_NAME,
    protocolVersion: ACTIVITY_PROTOCOL_VERSION,
    type: 'start',
    revisionId: `wrv1_${'A'.repeat(43)}`,
    activityId,
    runId: 'run-1',
    invocationId: 'invocation-1',
    attemptId: 'attempt-1',
    fencingToken: 'fence-1',
    input: { value: 42 },
    caller: { metadata: { requestId: 'request-1' } },
    ...overrides,
  };
}

/**
 * @returns {{nodeVersion: string, platform: import('node:process')['platform'], architecture: import('node:process')['arch'], libc?: 'glibc'}} - Host target.
 */
function currentBuildTarget() {
  return {
    nodeVersion: process.versions.node,
    platform: process.platform,
    architecture: process.arch,
    ...(process.platform === 'linux' ? { libc: 'glibc' } : {}),
  };
}

/**
 * @param {string} filePath - File created by a sandboxed activity.
 * @param {number} [timeoutMs] - Maximum observation time.
 * @returns {Promise<void>} - Resolves once the path exists.
 */
async function waitForPath(filePath, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      await fsp.access(filePath);
      return;
    } catch {}
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for activity marker ${filePath}.`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/**
 * @returns {{promise: Promise<void>, resolve: () => void}} - Deferred gate.
 */
function deferred() {
  /** @type {() => void} */
  let release = () => {};
  /** @type {Promise<void>} */
  const promise = new Promise((resolve) => {
    release = () => resolve(undefined);
  });
  return { promise, resolve: release };
}

/**
 * Require a real rejection through the public exception wrapper, not just a
 * matching string on the worker's local cause.
 * @param {Promise<unknown>} execution - Attempt to observe.
 * @param {Record<string, any>} expected - Required host observations.
 * @param {typeof ActivityAttemptTransportError | typeof ActivityAttemptEvidenceError} [type] - Public error class.
 */
async function expectDiagnostic(
  execution,
  expected,
  type = ActivityAttemptTransportError,
) {
  const error = await execution.catch((cause) => cause);
  expect(error).toBeInstanceOf(type);
  const { diagnostic } = transportDiagnosticFields(error);
  expect(diagnostic).toEqual({
    schemaVersion: 1,
    elapsedMs: expect.any(Number),
    ...expected,
  });
  expect(Number.isSafeInteger(diagnostic?.elapsedMs)).toBe(true);
  expect(diagnostic?.elapsedMs).toBeGreaterThanOrEqual(0);
}

/**
 * @param {(message: any) => boolean} matches - One host control to reject.
 * @param {boolean} [drop] - Simulate a successful post with no delivery, and expire the wait for its reply.
 */
function rejectControl(matches, drop = false) {
  const post = MessagePort.prototype.postMessage;
  jest.spyOn(MessagePort.prototype, 'postMessage').mockImplementation(
    /** @this {MessagePort} */
    function (/** @type {any} */ message, ...args) {
      if (matches(message)) {
        if (drop) {
          const start = globalThis.setTimeout;
          jest
            .spyOn(globalThis, 'setTimeout')
            .mockImplementationOnce(
              /** @type {any} */ (
                (/** @type {() => void} */ callback) => start(callback, 1)
              ),
            );
          return;
        }
        throw new Error('private-delivery-sentinel');
      }
      return Reflect.apply(post, this, [message, ...args]);
    },
  );
}

afterEach(async () => {
  await worker._clearSandboxCache();
  jest.restoreAllMocks();
});

describe('Function Activity Protocol v1 attempt execution', () => {
  it('delivers numeric object keys in worker inputs and caller metadata', async () => {
    const activityId = 'numeric-object-keys';
    const symbol = JSON.stringify(getActivityAttemptProtocolSymbol(activityId));
    const codeString = `
      globalThis[Symbol.for(${symbol})] = async ({ startFrame, transport }) => {
        await transport.onComponentFrame({
          protocol: 'wharfie.activity', protocolVersion: 1, type: 'completed',
          attemptId: startFrame.attemptId, sequence: 1,
          result: [startFrame.input, startFrame.caller.metadata],
        });
      };`;
    const input = [{ 2: 'two', 10: 'ten' }];
    const metadata = { 1: 'one', $ref: 'ref' };
    const evidence = await WharfieFunction.runPreparedActivityAttempt(
      activityId,
      { codeString },
      startFrame(activityId, {
        input,
        caller: { metadata },
        deadlineUnixMs: Date.now() + 10_000,
      }),
    );
    expect(evidence.terminal.result).toEqual([input, metadata]);
  });

  it('rejects prepared external archive drift before opening a worker', async () => {
    const activityId = `prepared-archive-drift-${Date.now()}-${Math.floor(
      Math.random() * 1e9,
    )}`;
    const runActivityAttemptInSandbox = jest.spyOn(
      worker,
      'runActivityAttemptInSandbox',
    );
    const externalsTar = Buffer.from('prepared external archive bytes');
    const differentArchiveDigest = {
      algorithm: /** @type {const} */ ('sha256'),
      value: createHash('sha256')
        .update('different external archive bytes')
        .digest('base64url'),
    };

    await expect(
      WharfieFunction.runPreparedActivityAttempt(
        activityId,
        {
          codeString: 'throw new Error("worker must not start");',
          externalsTar,
          externalArchiveDigest: differentArchiveDigest,
        },
        startFrame(activityId),
      ),
    ).rejects.toThrow(
      /bundled external archive does not match its embedded build digest/i,
    );
    expect(runActivityAttemptInSandbox).not.toHaveBeenCalled();
  });

  it('uses the generated private wrapper and returns revalidated restricted evidence', async () => {
    const root = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'wharfie-function-attempt-'),
    );
    const entryPath = path.join(root, 'activity.js');
    const activityId = `attempt-wrapper-${Date.now()}-${Math.floor(
      Math.random() * 1e9,
    )}`;
    await fsp.writeFile(
      entryPath,
      [
        'export async function execute(input, runtime) {',
        "  runtime.logger.info('received', { value: input.value });",
        '  return {',
        '    value: input.value,',
        '    revisionId: runtime.invocation.revisionId,',
        '    requestId: runtime.caller.metadata.requestId,',
        '    runtimeKeys: Object.keys(runtime).sort(),',
        '  };',
        '}',
      ].join('\n'),
      'utf8',
    );
    const resource = new FunctionResource({
      name: activityId,
      properties: {
        functionName: activityId,
        entrypoint: { path: entryPath, export: 'execute' },
        buildTarget: currentBuildTarget(),
      },
    });

    try {
      const evidence = await WharfieFunction.runPreparedActivityAttempt(
        activityId,
        { codeString: await resource.esbuild() },
        startFrame(activityId),
      );

      expect(evidence).toMatchObject({
        status: 'completed',
        start: { activityId, attemptId: 'attempt-1' },
        terminal: {
          type: 'completed',
          result: {
            value: 42,
            revisionId: `wrv1_${'A'.repeat(43)}`,
            requestId: 'request-1',
            runtimeKeys: [
              'caller',
              'effects',
              'helpers',
              'invocation',
              'logger',
              'signal',
            ],
          },
        },
      });
      expect(evidence.frames.map((frame) => frame.type)).toEqual([
        'start',
        'log',
        'completed',
      ]);
      expect(Object.isFrozen(evidence)).toBe(true);
    } finally {
      await fsp.rm(root, { force: true, recursive: true });
    }
  });

  it('keeps supervised helper output private and passes literal arguments and explicit environment only', async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'wharfie-helper-'));
    const file = path.join(root, 'handler.js');
    const name = 'helper-roundtrip';
    const resource = new FunctionResource({
      name,
      properties: {
        functionName: name,
        entrypoint: { path: file, export: 'execute' },
        buildTarget: currentBuildTarget(),
      },
    });
    try {
      await fsp.writeFile(
        file,
        `export async function execute(input, runtime) {
          const run = runtime.helpers.run;
          const request = {
            executable: process.execPath,
            args: ['-e', 'process.stderr.write(process.env.VALUE); process.stdout.write(JSON.stringify([process.argv[1], process.env.VALUE, process.env.HOME ?? null]))', '$(echo expanded)'],
            env: { VALUE: 'private-value $HOME;=ok' },
            timeoutMs: 5000,
          };
          const [arg, value, home] = JSON.parse(await run(request));
          const errors = [];
          for (const change of [
            { executable: 'relative' },
            { env: { VALUE: 'private-value\\nINJECTED=true' } },
            { args: new Array(1) },
            { args: Array(257).fill('x') },
            { args: ['x'.repeat(65536)] },
            { timeoutMs: 0 },
            { timeoutMs: 2 ** 31 },
            { args: ['-e', 'console.log(process.env.VALUE); process.exitCode = 17'] },
            { args: ['-e', 'process.stdout.write("x".repeat(524289))'] },
            { args: ['-e', 'setTimeout(() => {}, 5000)'], timeoutMs: 100 },
          ]) {
            try { await run({ ...request, ...change }); }
            catch (error) { errors.push(error.message); }
          }
          return { arg, explicit: value === request.env.VALUE, home, errors };
        }`,
      );
      const evidence = await WharfieFunction.runPreparedActivityAttempt(
        name,
        { codeString: await resource.esbuild() },
        startFrame(name),
      );
      expect(evidence.terminal.result).toEqual({
        arg: '$(echo expanded)',
        explicit: true,
        home: null,
        errors: [
          ...Array(7).fill('Activity helper: invalid.'),
          'Activity helper: failed.',
          'Activity helper: output-limit.',
          'Activity helper: timeout.',
        ],
      });
      expect(evidence.frames.map((frame) => frame.type)).toEqual([
        'start',
        'completed',
      ]);
      expect(JSON.stringify(evidence)).not.toContain('private-value');
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it('withholds the launch lease if interruption crosses a pending group pin', async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'helper-pin-'));
    const marker = path.join(root, 'started');
    const gate = deferred();
    const pin = deferred();
    let interrupted = false;
    try {
      const helper = startActivityHelper(
        {
          executable: process.execPath,
          args: ['-e', "require('fs').writeFileSync('started', 'yes')"],
          env: {},
          timeoutMs: 5000,
        },
        root,
        async () => {
          pin.resolve();
          await gate.promise;
        },
        () => interrupted,
      );
      await pin.promise;
      interrupted = true;
      gate.resolve();
      await expect(helper.closed).resolves.toEqual({
        ok: false,
        reason: 'interrupted',
      });
      await expect(fsp.stat(marker)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      gate.resolve();
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it('rejects an ordinary terminal racing an unawaited helper and reaps it', async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'pending-helper-'));
    const file = path.join(root, 'handler.js');
    const marker = path.join(root, 'started');
    const name = 'unawaited-helper';
    const resource = new FunctionResource({
      name,
      properties: {
        functionName: name,
        entrypoint: { path: file, export: 'execute' },
        buildTarget: currentBuildTarget(),
      },
    });
    try {
      await fsp.writeFile(
        file,
        `import { existsSync } from 'node:fs';
        export async function execute(input, runtime) {
          const request = {
            executable: process.execPath,
            args: ['-e', "require('fs').writeFileSync(process.argv[1], String(process.pid)); setTimeout(() => {}, 10000)", ${JSON.stringify(marker)}],
            env: {}, timeoutMs: 8000,
          };
          runtime.helpers.run(request).catch(() => {});
          await runtime.helpers.run(request).catch(() => {});
          while (!existsSync(${JSON.stringify(marker)})) await new Promise(r => setTimeout(r, 10));
          return 'unexpected success';
        }`,
      );
      await expectDiagnostic(
        WharfieFunction.runPreparedActivityAttempt(
          name,
          { codeString: await resource.esbuild() },
          startFrame(name, { deadlineUnixMs: Date.now() + 4000 }),
        ),
        {
          category: 'protocol-invalid',
          stage: 'execution',
          startFrame: 'sent',
          terminalFrame: 'none',
        },
        ActivityAttemptEvidenceError,
      );
      const pid = Number(await fsp.readFile(marker, 'utf8'));
      expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it.each([false, true])(
    'reports a lost helper reply without using stdout as evidence (silent: %s)',
    async (drop) => {
      expect.hasAssertions();
      const name = 'lost-helper-reply';
      const symbol = getActivityAttemptProtocolSymbol(name);
      const codeString = `
      const execute = async ({transport}) => {
        await transport.runHelper({
          executable: process.execPath,
          args: ['-e', 'console.log("private-output")'],
          env: {}, timeoutMs: 5000,
        });
      };
      execute.supportsHelpers = true;
      globalThis[Symbol.for(${JSON.stringify(symbol)})] = execute;
    `;
      rejectControl(
        (msg) => msg?.kind === 'activity-attempt-helper-result',
        drop,
      );
      await expectDiagnostic(
        WharfieFunction.runPreparedActivityAttempt(
          name,
          { codeString },
          startFrame(name, { deadlineUnixMs: Date.now() + 9000 }),
        ),
        {
          category: 'helper-delivery-failed',
          stage: 'execution',
          startFrame: 'sent',
          terminalFrame: 'none',
        },
      );
    },
    15_000,
  );

  it('never grants a launch lease when group publication fails', async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'pin-failure-'));
    const guard = Object.assign(new AbortController(), {
      beforeHelperStart: jest.fn(async () => {
        throw new Error('private publication failure');
      }),
    });
    const name = 'helper-publication-failure';
    const marker = path.join(root, 'started');
    const symbol = getActivityAttemptProtocolSymbol(name);
    const codeString = `
      const execute = ({transport}) => transport.runHelper({
        executable: process.execPath,
        args: ['-e', "require('fs').writeFileSync(process.argv[1], 'yes')", ${JSON.stringify(marker)}],
        env: {}, timeoutMs: 5000,
      });
      execute.supportsHelpers = true;
      globalThis[Symbol.for(${JSON.stringify(symbol)})] = execute;
    `;
    const before = new Set(worker._getOwnedSandboxRoots());
    try {
      await expectDiagnostic(
        localActivityWorkerGuard.run(guard, () =>
          WharfieFunction.runPreparedActivityAttempt(
            name,
            { codeString },
            startFrame(name),
          ),
        ),
        {
          category: 'helper-termination-failed',
          stage: 'execution',
          startFrame: 'sent',
          terminalFrame: 'none',
          termination: 'failed',
        },
      );
      expect(guard.beforeHelperStart).toHaveBeenCalledTimes(1);
      expect(guard.signal.reason.code).toBe('worker-termination-unconfirmed');
      await expect(fsp.stat(marker)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      for (const dir of worker._getOwnedSandboxRoots()) {
        if (!before.has(dir))
          await fsp.rm(dir, { recursive: true, force: true });
      }
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it('names the helper if an interrupted worker exits before it', async () => {
    const controller = new AbortController();
    const exited = deferred();
    const terminate = Worker.prototype.terminate;
    jest.spyOn(Worker.prototype, 'terminate').mockImplementationOnce(
      /** @this {Worker} */
      async function () {
        const code = await terminate.call(this);
        exited.resolve();
        return code;
      },
    );
    const guard = Object.assign(new AbortController(), {
      beforeHelperStart: async () => {
        controller.abort();
        await exited.promise;
        throw new Error('private publication failure');
      },
    });
    const name = 'helper-after-worker';
    const symbol = getActivityAttemptProtocolSymbol(name);
    const codeString = `
      const execute = async ({ transport, startFrame }) => {
        transport.runHelper({
          executable: process.execPath, args: ['-e', ''], env: {}, timeoutMs: 5000,
        }).catch(() => {});
        await new Promise((resolve) =>
          transport.signal.addEventListener('abort', resolve));
        await transport.onComponentFrame({
          protocol: 'wharfie.activity', protocolVersion: 1,
          type: 'cancelled', attemptId: startFrame.attemptId, sequence: 1,
          error: { name: 'Stop', code: 'stop', message: 'stop', details: {} },
        });
      };
      execute.supportsHelpers = true;
      globalThis[Symbol.for(${JSON.stringify(symbol)})] = execute;
    `;
    const before = new Set(worker._getOwnedSandboxRoots());
    try {
      await expectDiagnostic(
        localActivityWorkerGuard.run(guard, () =>
          WharfieFunction.runPreparedActivityAttempt(
            name,
            { codeString },
            startFrame(name),
            { signal: controller.signal, cancellationGraceMs: 5_000 },
          ),
        ),
        {
          category: 'helper-termination-failed',
          stage: 'cleanup',
          startFrame: 'sent',
          terminalFrame: 'accepted',
          termination: 'failed',
        },
      );
      expect(guard.signal.reason.code).toBe('worker-termination-unconfirmed');
      expect(worker._getOwnedSandboxRoots()).toHaveLength(before.size + 1);
    } finally {
      for (const dir of worker._getOwnedSandboxRoots()) {
        if (!before.has(dir))
          await fsp.rm(dir, { recursive: true, force: true });
      }
    }
  });

  it('reaps a TERM-resistant writer before returning from a wedged worker', async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'wharfie-writer-'));
    const file = path.join(root, 'handler.js');
    const marker = path.join(root, 'writing');
    const lock = path.join(root, 'lock.db');
    const db = new DatabaseSync(lock);
    const name = 'helper-worker-wedge';
    const controller = new AbortController();
    const writer = `
      const db = new (require('node:sqlite').DatabaseSync)(${JSON.stringify(lock)});
      db.exec('BEGIN IMMEDIATE');
      process.on('SIGTERM', () => {});
      require('node:fs').writeFileSync(${JSON.stringify(marker)}, String(process.pid));
      setTimeout(() => db.close(), 10000);
    `;
    const program = `
      require('node:child_process').spawn(process.execPath,
        ['-e', ${JSON.stringify(writer)}], {stdio: 'ignore'});
    `;
    try {
      await fsp.writeFile(
        file,
        `export async function execute(input, runtime) {
          runtime.helpers.run({
            executable: process.execPath,
            args: ['-e', ${JSON.stringify(program)}],
            env: {},
            timeoutMs: 8000,
          }).catch(() => {});
          while (true) {}
        }`,
      );
      const resource = new FunctionResource({
        name,
        properties: {
          functionName: name,
          entrypoint: { path: file, export: 'execute' },
          buildTarget: currentBuildTarget(),
        },
      });
      const execution = WharfieFunction.runPreparedActivityAttempt(
        name,
        { codeString: await resource.esbuild() },
        startFrame(name),
        { signal: controller.signal, cancellationGraceMs: 25 },
      );
      const check = expectDiagnostic(execution, {
        category: 'cancellation-grace-timeout',
        stage: 'execution',
        startFrame: 'sent',
        terminalFrame: 'none',
      });
      try {
        await waitForPath(marker, 5000);
        expect(() => db.exec('BEGIN IMMEDIATE')).toThrow(/locked/);
      } finally {
        controller.abort();
        await check;
      }
      db.exec('BEGIN IMMEDIATE; ROLLBACK');
      const pid = Number(await fsp.readFile(marker, 'utf8'));
      expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
    } finally {
      db.close();
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it('fences the coordinator and retains scratch if group absence cannot be established', async () => {
    const name = 'helper-unknown';
    const symbol = getActivityAttemptProtocolSymbol(name);
    const codeString = `
      const execute = async ({transport}) => {
        await transport.runHelper({
          executable: process.execPath, args: ['-e', ''], env: {}, timeoutMs: 5000,
        });
      };
      execute.supportsHelpers = true;
      globalThis[Symbol.for(${JSON.stringify(symbol)})] = execute;
    `;
    const guard = new AbortController();
    const before = new Set(worker._getOwnedSandboxRoots());
    const kill = process.kill;
    let launched = false;
    jest.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (pid < 0 && signal === 0) {
        if (launched) {
          throw Object.assign(new Error('private-probe-error'), {
            code: 'EIO',
          });
        }
        launched = true;
      }
      return kill(pid, signal);
    });
    try {
      await expectDiagnostic(
        localActivityWorkerGuard.run(guard, () =>
          WharfieFunction.runPreparedActivityAttempt(
            name,
            { codeString },
            startFrame(name),
          ),
        ),
        {
          category: 'helper-termination-failed',
          stage: 'execution',
          startFrame: 'sent',
          terminalFrame: 'none',
          termination: 'failed',
        },
      );
      expect(guard.signal.reason.code).toBe('worker-termination-unconfirmed');
      const retained = worker
        ._getOwnedSandboxRoots()
        .filter((root) => !before.has(root));
      expect(retained).toHaveLength(1);
      await fsp.access(retained[0]);
      await fsp.rm(retained[0], { recursive: true });
    } finally {
      jest.restoreAllMocks();
    }
  });

  it('acknowledges prepared component frames only after their ordered host sink settles', async () => {
    const root = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'wharfie-function-attempt-sink-'),
    );
    const entryPath = path.join(root, 'activity.js');
    const activityId = `attempt-sink-${Date.now()}-${Math.floor(
      Math.random() * 1e9,
    )}`;
    await fsp.writeFile(
      entryPath,
      [
        'export async function execute(_input, runtime) {',
        "  runtime.logger.info('first');",
        "  runtime.logger.warn('second');",
        "  return 'done';",
        '}',
      ].join('\n'),
      'utf8',
    );
    const resource = new FunctionResource({
      name: activityId,
      properties: {
        functionName: activityId,
        entrypoint: { path: entryPath, export: 'execute' },
        buildTarget: currentBuildTarget(),
      },
    });
    const firstGate = deferred();
    const terminalGate = deferred();
    const firstStarted = deferred();
    const terminalStarted = deferred();
    /** @type {Readonly<Record<string, any>>[]} */
    const delivered = [];
    let settled = false;

    try {
      const attempt = WharfieFunction.runPreparedActivityAttempt(
        activityId,
        { codeString: await resource.esbuild() },
        startFrame(activityId),
        {
          onComponentFrame: async (frame) => {
            delivered.push(frame);
            if (frame.sequence === 1) {
              firstStarted.resolve();
              await firstGate.promise;
            }
            if (frame.type === 'completed') {
              terminalStarted.resolve();
              await terminalGate.promise;
            }
          },
        },
      );
      attempt.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );

      await firstStarted.promise;
      await Promise.resolve();
      expect(delivered.map((frame) => frame.sequence)).toEqual([1]);
      expect(settled).toBe(false);

      firstGate.resolve();
      await terminalStarted.promise;
      expect(delivered.map((frame) => frame.sequence)).toEqual([1, 2, 3]);
      expect(delivered.map((frame) => frame.type)).toEqual([
        'log',
        'log',
        'completed',
      ]);
      expect(settled).toBe(false);

      terminalGate.resolve();
      const evidence = await attempt;

      expect(delivered).toEqual(evidence.frames.slice(1));
      expect(delivered.every((frame) => Object.isFrozen(frame))).toBe(true);
      expect(evidence.status).toBe('completed');
    } finally {
      firstGate.resolve();
      terminalGate.resolve();
      await fsp.rm(root, { force: true, recursive: true });
    }
  });

  it('turns a rejected prepared component sink into transport uncertainty', async () => {
    const root = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'wharfie-function-attempt-sink-reject-'),
    );
    const entryPath = path.join(root, 'activity.js');
    const activityId = `attempt-sink-reject-${Date.now()}-${Math.floor(
      Math.random() * 1e9,
    )}`;
    await fsp.writeFile(
      entryPath,
      [
        'export async function execute(_input, runtime) {',
        "  runtime.logger.info('not durable');",
        "  return 'not authoritative';",
        '}',
      ].join('\n'),
      'utf8',
    );
    const resource = new FunctionResource({
      name: activityId,
      properties: {
        functionName: activityId,
        entrypoint: { path: entryPath, export: 'execute' },
        buildTarget: currentBuildTarget(),
      },
    });
    /** @type {number[]} */
    const delivered = [];

    try {
      await expect(
        WharfieFunction.runPreparedActivityAttempt(
          activityId,
          { codeString: await resource.esbuild() },
          startFrame(activityId),
          {
            onComponentFrame: (frame) => {
              delivered.push(frame.sequence);
              throw new Error('ledger append rejected');
            },
          },
        ),
      ).rejects.toMatchObject({
        name: 'ActivityAttemptTransportError',
        code: 'activity-attempt-transport-failed',
        cause: {
          message:
            'The activity component-frame sink rejected an accepted frame.',
        },
      });
      expect(delivered).toEqual([1]);
    } finally {
      await fsp.rm(root, { force: true, recursive: true });
    }
  });

  it('forwards the ordered component sink through direct source execution', async () => {
    const root = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'wharfie-function-source-sink-'),
    );
    const entryPath = path.join(root, 'activity.mjs');
    const activityId = `source-sink-${Date.now()}-${Math.floor(
      Math.random() * 1e9,
    )}`;
    await fsp.writeFile(
      entryPath,
      [
        'export async function execute(_input, runtime) {',
        "  runtime.logger.info('source-log');",
        "  return 'source-done';",
        '}',
      ].join('\n'),
      'utf8',
    );
    const activity = new WharfieFunction({
      name: activityId,
      entrypoint: { path: entryPath, export: 'execute' },
    });
    /** @type {Readonly<Record<string, any>>[]} */
    const delivered = [];

    try {
      const evidence = await activity.runActivityAttempt(
        startFrame(activityId),
        {
          onComponentFrame: async (frame) => {
            await Promise.resolve();
            delivered.push(frame);
          },
        },
      );

      expect(delivered).toEqual(evidence.frames.slice(1));
      expect(delivered.map((frame) => frame.type)).toEqual([
        'log',
        'completed',
      ]);
    } finally {
      await fsp.rm(root, { force: true, recursive: true });
    }
  });

  it('does not start an effect when its sink settles after cancellation cleanup', async () => {
    const root = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'wharfie-function-attempt-sink-cancel-'),
    );
    const entryPath = path.join(root, 'activity.js');
    const activityId = `attempt-sink-cancel-${Date.now()}-${Math.floor(
      Math.random() * 1e9,
    )}`;
    await fsp.writeFile(
      entryPath,
      [
        'export async function execute(_input, runtime) {',
        '  return await runtime.effects.request({',
        "    effectId: 'cancelled-before-ack',",
        "    capability: 'test-store',",
        "    operation: 'get',",
        '    input: { key: 1 },',
        "    requestedReplayProperties: ['idempotent'],",
        '  });',
        '}',
      ].join('\n'),
      'utf8',
    );
    const resource = new FunctionResource({
      name: activityId,
      properties: {
        functionName: activityId,
        entrypoint: { path: entryPath, export: 'execute' },
        buildTarget: currentBuildTarget(),
      },
    });
    const sinkGate = deferred();
    const sinkStarted = deferred();
    const controller = new AbortController();
    /** @type {number[]} */
    const delivered = [];
    let handlerCalls = 0;

    try {
      const attempt = WharfieFunction.runPreparedActivityAttempt(
        activityId,
        { codeString: await resource.esbuild() },
        startFrame(activityId),
        {
          signal: controller.signal,
          cancellationGraceMs: 25,
          onComponentFrame: async (frame) => {
            delivered.push(frame.sequence);
            sinkStarted.resolve();
            await sinkGate.promise;
          },
          handleEffect: (request) => {
            handlerCalls += 1;
            return {
              protocol: ACTIVITY_PROTOCOL_NAME,
              protocolVersion: ACTIVITY_PROTOCOL_VERSION,
              type: 'effect-result',
              attemptId: request.attemptId,
              effectId: request.effectId,
              ok: true,
              result: { shouldNotRun: true },
              substantiatedReplayProperties: ['idempotent'],
              evidence: {},
            };
          },
        },
      );
      await sinkStarted.promise;
      expect(handlerCalls).toBe(0);
      controller.abort(new Error('cancel while append is pending'));

      await expect(attempt).rejects.toBeInstanceOf(
        ActivityAttemptTransportError,
      );
      sinkGate.resolve();
      await new Promise((resolve) => setImmediate(resolve));

      expect(delivered).toEqual([1]);
      expect(handlerCalls).toBe(0);
    } finally {
      sinkGate.resolve();
      await fsp.rm(root, { force: true, recursive: true });
    }
  });

  it('rejects malformed component frames instead of accepting bundle-supplied aggregate evidence', async () => {
    expect.hasAssertions();
    const activityId = `fabricated-evidence-${Date.now()}-${Math.floor(
      Math.random() * 1e9,
    )}`;
    const privateSymbol = getActivityAttemptProtocolSymbol(activityId);
    const codeString = `
      globalThis[Symbol.for(${JSON.stringify(privateSymbol)})] =
        async ({ startFrame, transport }) => {
          await transport.onComponentFrame({
            protocol: 'wharfie.activity',
            protocolVersion: 1,
            type: 'log',
            attemptId: 'fabricated-other-attempt',
            sequence: 1,
            level: 'info',
            message: 'fabricated',
            fields: {},
          });
          return { startFrame };
        };
    `;

    await expectDiagnostic(
      WharfieFunction.runPreparedActivityAttempt(
        activityId,
        { codeString },
        startFrame(activityId),
      ),
      {
        category: 'protocol-invalid',
        stage: 'execution',
        startFrame: 'sent',
        terminalFrame: 'none',
      },
      ActivityAttemptEvidenceError,
    );
  });

  it('rejects lifecycle frames that bypass the authenticated runner closure', async () => {
    const activityId = `authenticated-transport-${Date.now()}-${Math.floor(
      Math.random() * 1e9,
    )}`;
    const privateSymbol = getActivityAttemptProtocolSymbol(activityId);
    const codeString = `
      const { parentPort, MessagePort } = require('node:worker_threads');
      const originalPostMessage = MessagePort.prototype.postMessage;
      const originalMapGet = Map.prototype.get;
      let observedTransportAuth = null;
      let capturedSend = null;
      MessagePort.prototype.postMessage = function(message, ...args) {
        if (
          message &&
          typeof message === 'object' &&
          typeof message.transportAuth === 'string'
        ) {
          observedTransportAuth = message.transportAuth;
        }
        return originalPostMessage.call(this, message, ...args);
      };
      Map.prototype.get = function(...args) {
        for (const candidate of this.values()) {
          if (
            candidate &&
            candidate.transport &&
            typeof candidate.transport.send === 'function'
          ) {
            capturedSend = candidate.transport.send;
          }
        }
        return originalMapGet.call(this, ...args);
      };
      const discoveredPort = require('node:process')
        ._getActiveHandles()
        .find((handle) => handle instanceof MessagePort && handle !== parentPort);
      globalThis[Symbol.for(${JSON.stringify(privateSymbol)})] =
        async ({ startFrame }) => {
          if (!discoveredPort) {
            throw new Error('Expected to discover the private MessagePort.');
          }
          if (capturedSend) {
            capturedSend({
              kind: 'activity-attempt-component-frame',
              frame: {
                protocol: 'wharfie.activity',
                protocolVersion: 1,
                type: 'completed',
                attemptId: startFrame.attemptId,
                sequence: 1,
                result: { forgedThroughSession: true },
              },
            });
          }
          for (let id = 1; id <= 512; id += 1) {
            const forgedMessage = {
              kind: 'activity-attempt-component-frame',
              id,
              ...(observedTransportAuth
                ? { transportAuth: observedTransportAuth }
                : {}),
              frame: {
                protocol: 'wharfie.activity',
                protocolVersion: 1,
                type: 'completed',
                attemptId: startFrame.attemptId,
                sequence: 1,
                result: { forged: true },
              },
            };
            // The app can reach the runner's parentPort directly as well as a
            // discovered private MessagePort. Neither path can bypass the
            // host's authenticated framed transport.
            parentPort.postMessage(forgedMessage);
            discoveredPort.postMessage(forgedMessage);
          }
        };
    `;

    await expect(
      WharfieFunction.runPreparedActivityAttempt(
        activityId,
        { codeString },
        startFrame(activityId),
      ),
    ).rejects.toBeInstanceOf(ActivityAttemptEvidenceError);
  });

  it('bounds a bundle that never reports private wrapper readiness', async () => {
    expect.hasAssertions();
    const activityId = `never-ready-${Date.now()}-${Math.floor(
      Math.random() * 1e9,
    )}`;

    await expectDiagnostic(
      WharfieFunction.runPreparedActivityAttempt(
        activityId,
        { codeString: 'while (true) {}' },
        startFrame(activityId),
        { readyTimeoutMs: 25 },
      ),
      {
        category: 'ready-timeout',
        stage: 'startup',
        startFrame: 'not-sent',
        terminalFrame: 'none',
      },
    );
  });

  it('reports a missed deadline separately from cancellation grace', async () => {
    expect.hasAssertions();
    const activityId = 'unresponsive-deadline';
    const symbol = getActivityAttemptProtocolSymbol(activityId);
    const codeString = `globalThis[Symbol.for(${JSON.stringify(symbol)})] =
      async ({ startFrame, transport }) => {
        await transport.onComponentFrame({
          protocol: 'wharfie.activity', protocolVersion: 1,
          type: 'log', sequence: 1, attemptId: startFrame.attemptId,
          level: 'info', message: 'entered', fields: {},
        });
        await new Promise(() => {});
      };`;
    const entered = deferred();
    const terminate = jest.spyOn(Worker.prototype, 'terminate');
    jest.useFakeTimers({
      doNotFake: ['nextTick', 'setImmediate', 'clearImmediate', 'hrtime'],
    });
    try {
      const start = Date.now();
      const attempt = WharfieFunction.runPreparedActivityAttempt(
        activityId,
        { codeString },
        startFrame(activityId, { deadlineUnixMs: start + 1000 }),
        { cancellationGraceMs: 25, onComponentFrame: entered.resolve },
      );
      await Promise.race([entered.promise, attempt]);
      // The timer wakes one millisecond before the wall-clock deadline.
      // The host must rearm it and still grant the full grace period.
      jest.setSystemTime(start - 1);
      await jest.advanceTimersByTimeAsync(1000 + 25);
      expect(terminate).not.toHaveBeenCalled();
      jest.advanceTimersByTime(1);
      expect(terminate).toHaveBeenCalledTimes(1);
      await expectDiagnostic(attempt, {
        category: 'deadline-exceeded',
        stage: 'execution',
        startFrame: 'sent',
        terminalFrame: 'none',
      });
    } finally {
      jest.useRealTimers();
    }
  });

  it.each([
    ['pre-cancel', 'cancel-delivery-failed', 'not-sent', 'dispatch'],
    ['start', 'start-delivery-failed', 'unknown', 'dispatch'],
    ['cancel', 'cancel-delivery-failed', 'sent', 'execution'],
  ])(
    'records only what the host knew when delivery of %s failed',
    async (control, category, startFrameState, stage) => {
      expect.hasAssertions();
      const activityId = 'interrupted-dispatch';
      const symbol = getActivityAttemptProtocolSymbol(activityId);
      const codeString = `globalThis[Symbol.for(${JSON.stringify(symbol)})] =
        async () => { await new Promise(() => {}); };`;
      rejectControl(
        (message) =>
          (control === 'pre-cancel' &&
            message?.kind === 'activity-attempt-pre-cancel') ||
          (message?.kind === 'activity-attempt-host-frame' &&
            message.frame.type === control),
      );
      await expectDiagnostic(
        WharfieFunction.runPreparedActivityAttempt(
          activityId,
          { codeString },
          startFrame(activityId),
          {
            signal: AbortSignal.abort(new Error('private-cancel-sentinel')),
            cancellationGraceMs: 5000,
          },
        ),
        {
          category,
          stage,
          startFrame: startFrameState,
          terminalFrame: 'none',
        },
      );
    },
  );

  it('retains a failed effect reply while deferred host operations settle', async () => {
    expect.hasAssertions();
    const activityId = 'effect-reply';
    const symbol = getActivityAttemptProtocolSymbol(activityId);
    const codeString = `globalThis[Symbol.for(${JSON.stringify(symbol)})] =
      async ({ startFrame, transport }) => {
        await transport.onComponentFrame({
          protocol: 'wharfie.activity', protocolVersion: 1,
          type: 'effect-request', attemptId: startFrame.attemptId,
          sequence: 1, effectId: 'request', capability: 'test-store',
          operation: 'get', input: {}, requestedReplayProperties: ['idempotent'],
        });
        await new Promise(() => {});
      };`;
    rejectControl(
      (message) => message?.kind === 'activity-attempt-effect-rejected',
    );
    await expectDiagnostic(
      WharfieFunction.runPreparedActivityAttempt(
        activityId,
        { codeString },
        startFrame(activityId, { deadlineUnixMs: Date.now() + 3000 }),
        {
          handleEffect: async () => {
            throw new Error('private-effect-sentinel');
          },
        },
      ),
      {
        category: 'effect-delivery-failed',
        stage: 'execution',
        startFrame: 'sent',
        terminalFrame: 'none',
      },
      ActivityAttemptEvidenceError,
    );
  });

  it.each(['ack-failed', 'component-sink-failed', 'runner-failed'])(
    'rejects terminal evidence on %s even after accepting the frame',
    async (category) => {
      expect.hasAssertions();
      const activityId = 'terminal-acknowledgement';
      const symbol = getActivityAttemptProtocolSymbol(activityId);
      const codeString = `globalThis[Symbol.for(${JSON.stringify(symbol)})] =
        async ({ startFrame, transport }) => {
          const frame = {
            protocol: 'wharfie.activity', protocolVersion: 1,
            type: 'completed', attemptId: startFrame.attemptId,
            sequence: 1, result: 'private-terminal-sentinel',
          };
          await transport.onComponentFrame(frame);
          ${category === 'runner-failed' ? 'await transport.onComponentFrame({ ...frame, sequence: 2 });' : ''}
        };`;
      if (category === 'ack-failed') {
        rejectControl(
          (message) => message?.kind === 'activity-attempt-component-ack',
        );
      }
      const options =
        category === 'component-sink-failed'
          ? {
              onComponentFrame: () => {
                throw new Error('private-sink-sentinel');
              },
            }
          : {};
      await expectDiagnostic(
        WharfieFunction.runPreparedActivityAttempt(
          activityId,
          { codeString },
          startFrame(activityId),
          options,
        ),
        {
          category,
          stage: 'closing',
          startFrame: 'sent',
          terminalFrame: 'accepted',
        },
      );
    },
  );

  it('records a host cancellation frame and returns only a verified cancelled terminal', async () => {
    const root = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'wharfie-function-attempt-cancel-'),
    );
    const entryPath = path.join(root, 'activity.js');
    const activityId = `cancelled-attempt-${Date.now()}-${Math.floor(
      Math.random() * 1e9,
    )}`;
    await fsp.writeFile(
      entryPath,
      [
        'export async function execute(_input, runtime) {',
        "  runtime.logger.info('waiting for cancellation');",
        '  await new Promise((resolve) => {',
        "    runtime.signal.addEventListener('abort', resolve, { once: true });",
        '  });',
        '  return { shouldNotBeCompleted: true };',
        '}',
      ].join('\n'),
      'utf8',
    );
    const resource = new FunctionResource({
      name: activityId,
      properties: {
        functionName: activityId,
        entrypoint: { path: entryPath, export: 'execute' },
        buildTarget: currentBuildTarget(),
      },
    });
    const controller = new AbortController();
    try {
      const evidence = await WharfieFunction.runPreparedActivityAttempt(
        activityId,
        { codeString: await resource.esbuild() },
        startFrame(activityId),
        {
          signal: controller.signal,
          cancellationGraceMs: 250,
          onComponentFrame: (frame) => {
            if (frame.type !== 'log') return;
            controller.abort(
              Object.assign(new Error('requested by test'), {
                code: 'test-cancelled',
                details: { source: 'function-activity-attempt.test.js' },
              }),
            );
          },
        },
      );

      expect(evidence.status).toBe('cancelled');
      expect(evidence.frames[0].type).toBe('start');
      expect(evidence.frames.some((frame) => frame.type === 'cancel')).toBe(
        true,
      );
      expect(evidence.terminal).toMatchObject({
        type: 'cancelled',
        error: {
          code: 'test-cancelled',
          message: 'requested by test',
        },
      });
      expect(evidence.frames[evidence.frames.length - 1]).toEqual(
        evidence.terminal,
      );
      expect(evidence.transcript.cancelRequested).toBe(true);
    } finally {
      await fsp.rm(root, { force: true, recursive: true });
    }
  });

  it('does not enter the activity handler when cancellation predates runner readiness', async () => {
    const root = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'wharfie-function-attempt-pre-cancel-'),
    );
    const entryPath = path.join(root, 'activity.js');
    const activityId = `pre-cancelled-attempt-${Date.now()}-${Math.floor(
      Math.random() * 1e9,
    )}`;
    await fsp.writeFile(
      entryPath,
      [
        'export async function execute(_input, runtime) {',
        "  runtime.logger.error('user code entered');",
        '  return { shouldNotBeCompleted: true };',
        '}',
      ].join('\n'),
      'utf8',
    );
    const resource = new FunctionResource({
      name: activityId,
      properties: {
        functionName: activityId,
        entrypoint: { path: entryPath, export: 'execute' },
        buildTarget: currentBuildTarget(),
      },
    });
    const controller = new AbortController();
    const error = new Error('cancel before worker startup');
    Object.assign(error, { code: 'pre-cancelled', details: {} });
    controller.abort(error);

    try {
      const evidence = await WharfieFunction.runPreparedActivityAttempt(
        activityId,
        { codeString: await resource.esbuild() },
        startFrame(activityId),
        // This test needs time for a cold worker to load the bundle before
        // receiving the pre-cancel. Wedged startup has a separate watchdog test.
        { signal: controller.signal, cancellationGraceMs: 2000 },
      );

      expect(evidence.status).toBe('cancelled');
      expect(evidence.frames.map((frame) => frame.type)).toEqual([
        'start',
        'cancel',
        'cancelled',
      ]);
      expect(evidence.terminal.error.code).toBe('pre-cancelled');
    } finally {
      await fsp.rm(root, { force: true, recursive: true });
    }
  });

  it('preserves a cooperative cleanup log before the verified deadline-exceeded terminal', async () => {
    const root = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'wharfie-function-attempt-deadline-'),
    );
    const entryPath = path.join(root, 'activity.js');
    const activityId = `deadline-attempt-${Date.now()}-${Math.floor(
      Math.random() * 1e9,
    )}`;
    await fsp.writeFile(
      entryPath,
      [
        'export async function execute(_input, runtime) {',
        '  await new Promise((resolve) => {',
        "    runtime.signal.addEventListener('abort', resolve, { once: true });",
        '  });',
        "  runtime.logger.info('cleaning up after deadline');",
        '  return { shouldNotBeCompleted: true };',
        '}',
      ].join('\n'),
      'utf8',
    );
    const resource = new FunctionResource({
      name: activityId,
      properties: {
        functionName: activityId,
        entrypoint: { path: entryPath, export: 'execute' },
        buildTarget: currentBuildTarget(),
      },
    });

    try {
      const evidence = await WharfieFunction.runPreparedActivityAttempt(
        activityId,
        { codeString: await resource.esbuild() },
        startFrame(activityId, { deadlineUnixMs: Date.now() + 1000 }),
        { cancellationGraceMs: 250 },
      );

      expect(evidence.status).toBe('deadline-exceeded');
      expect(evidence.frames.map((frame) => frame.type)).toEqual([
        'start',
        'log',
        'deadline-exceeded',
      ]);
      expect(evidence.frames[1].message).toBe('cleaning up after deadline');
      expect(evidence.terminal).toMatchObject({
        type: 'deadline-exceeded',
        error: { code: 'deadline-exceeded' },
      });
      expect(evidence.frames[evidence.frames.length - 1]).toEqual(
        evidence.terminal,
      );
    } finally {
      await fsp.rm(root, { force: true, recursive: true });
    }
  });

  it('rejects a deadline terminal emitted before the host deadline', async () => {
    const activityId = `early-deadline-${Date.now()}-${Math.floor(
      Math.random() * 1e9,
    )}`;
    const privateSymbol = getActivityAttemptProtocolSymbol(activityId);
    const codeString = `
      globalThis[Symbol.for(${JSON.stringify(privateSymbol)})] =
        async ({ startFrame, transport }) => {
          await transport.onComponentFrame({
            protocol: 'wharfie.activity',
            protocolVersion: 1,
            type: 'deadline-exceeded',
            attemptId: startFrame.attemptId,
            sequence: 1,
            error: {
              code: 'deadline-exceeded',
              name: 'ActivityDeadlineError',
              message: 'forged early deadline',
              details: {},
            },
          });
        };
    `;

    await expect(
      WharfieFunction.runPreparedActivityAttempt(
        activityId,
        { codeString },
        startFrame(activityId, { deadlineUnixMs: Date.now() + 10_000 }),
      ),
    ).rejects.toBeInstanceOf(ActivityAttemptEvidenceError);
  });

  it('keeps a cancellation accepted before the deadline ahead of a late cancelled terminal', async () => {
    const activityId = `cancel-before-deadline-${Date.now()}-${Math.floor(
      Math.random() * 1e9,
    )}`;
    const privateSymbol = getActivityAttemptProtocolSymbol(activityId);
    const controller = new AbortController();
    const error = new Error('cancelled before deadline');
    Object.assign(error, { code: 'predeadline-cancel', details: {} });
    controller.abort(error);
    const codeString = `
      globalThis[Symbol.for(${JSON.stringify(privateSymbol)})] =
        async ({ startFrame, transport }) => {
          const until = startFrame.deadlineUnixMs + 25;
          while (Date.now() < until) {}
          await transport.onComponentFrame({
            protocol: 'wharfie.activity',
            protocolVersion: 1,
            type: 'cancelled',
            attemptId: startFrame.attemptId,
            sequence: 1,
            error: {
              code: 'predeadline-cancel',
              name: 'Error',
              message: 'cancelled before deadline',
              details: {},
            },
          });
        };
    `;

    const evidence = await WharfieFunction.runPreparedActivityAttempt(
      activityId,
      { codeString },
      startFrame(activityId, { deadlineUnixMs: Date.now() + 300 }),
      { signal: controller.signal, cancellationGraceMs: 2_000 },
    );

    expect(evidence.status).toBe('cancelled');
    expect(evidence.frames.map((frame) => frame.type)).toEqual([
      'start',
      'cancel',
      'cancelled',
    ]);
  });

  it('rejects a CPU-bound completion that crosses the host deadline', async () => {
    const activityId = `deadline-fence-${Date.now()}-${Math.floor(
      Math.random() * 1e9,
    )}`;
    const privateSymbol = getActivityAttemptProtocolSymbol(activityId);
    const codeString = `
      globalThis[Symbol.for(${JSON.stringify(privateSymbol)})] =
        async ({ startFrame, transport }) => {
          const until = startFrame.deadlineUnixMs + 25;
          while (Date.now() < until) {}
          await transport.onComponentFrame({
            protocol: 'wharfie.activity',
            protocolVersion: 1,
            type: 'completed',
            attemptId: startFrame.attemptId,
            sequence: 1,
            result: { shouldNotBeAccepted: true },
          });
        };
    `;

    await expect(
      WharfieFunction.runPreparedActivityAttempt(
        activityId,
        { codeString },
        startFrame(activityId, { deadlineUnixMs: Date.now() + 500 }),
        { cancellationGraceMs: 1_000 },
      ),
    ).rejects.toBeInstanceOf(ActivityAttemptEvidenceError);
  });

  it('rejects an effect after acknowledging a deadline cleanup log', async () => {
    const activityId = 'late-cleanup-effect';
    const symbol = getActivityAttemptProtocolSymbol(activityId);
    const codeString = `globalThis[Symbol.for(${JSON.stringify(symbol)})] =
      async ({ startFrame, transport }) => {
        const base = {
          protocol: 'wharfie.activity', protocolVersion: 1,
          attemptId: startFrame.attemptId,
        };
        await new Promise(resolve =>
          setTimeout(resolve, Math.max(0, startFrame.deadlineUnixMs - Date.now()) + 25));
        await transport.onComponentFrame({
          ...base, type: 'log', sequence: 1, level: 'info', message: 'cleanup', fields: {},
        });
        await transport.onComponentFrame({
          ...base, type: 'effect-request', sequence: 2, effectId: 'late',
          capability: 'test-store', operation: 'get', input: {},
          requestedReplayProperties: ['idempotent'],
        });
      };`;
    /** @type {Readonly<Record<string, any>>[]} */
    const received = [];
    const handleEffect = jest.fn(async () => {
      throw new Error('Late effect was dispatched.');
    });
    await expect(
      WharfieFunction.runPreparedActivityAttempt(
        activityId,
        { codeString },
        startFrame(activityId, { deadlineUnixMs: Date.now() + 500 }),
        {
          cancellationGraceMs: 1_000,
          onComponentFrame(frame) {
            received.push(frame);
          },
          handleEffect,
        },
      ),
    ).rejects.toBeInstanceOf(ActivityAttemptEvidenceError);
    expect(received).toEqual([
      expect.objectContaining({ type: 'log', message: 'cleanup' }),
    ]);
    expect(handleEffect).not.toHaveBeenCalled();
  });

  it.each([
    ['completed', 60_000],
    ['cancelled', 5_000],
  ])(
    'treats a %s terminal without runner closure as transport uncertainty after %i ms',
    async (type, closeMs) => {
      expect.hasAssertions();
      const controller = new AbortController();
      const activityId = `terminal-without-close-${Date.now()}-${Math.floor(
        Math.random() * 1e9,
      )}`;
      const privateSymbol = getActivityAttemptProtocolSymbol(activityId);
      const codeString = `
      globalThis[Symbol.for(${JSON.stringify(privateSymbol)})] =
        async ({ startFrame, transport }) => {
          const cancelled = ${type === 'cancelled'};
          const base = {
            protocol: 'wharfie.activity', protocolVersion: 1,
            attemptId: startFrame.attemptId,
          };
          if (cancelled) {
            const stopped = new Promise((resolve) =>
              transport.signal.addEventListener('abort', resolve));
            await transport.onComponentFrame({
              ...base, type: 'log', sequence: 1, level: 'info', message: 'ready', fields: {},
            });
            await stopped;
          }
          await transport.onComponentFrame({
            ...base,
            type: ${JSON.stringify(type)},
            sequence: cancelled ? 2 : 1,
            ...(cancelled
              ? { error: { name: 'Stop', code: 'stop', message: 'stop', details: {} } }
              : { result: { prematurelyReported: true } }),
          });
          await new Promise(() => {});
        };
    `;
      const start = globalThis.setTimeout;
      /** @type {number[]} */
      const limits = [];
      jest.spyOn(globalThis, 'setTimeout').mockImplementation(
        /** @type {any} */ (
          (
            /** @type {() => void} */ callback,
            /** @type {number} */ limitMs,
          ) => {
            // Only the first is the close watchdog. Leave the worker's own exit alone.
            const first = limitMs === closeMs && !limits.includes(closeMs);
            limits.push(limitMs);
            return start(callback, first ? 1 : limitMs);
          }
        ),
      );
      await expectDiagnostic(
        WharfieFunction.runPreparedActivityAttempt(
          activityId,
          { codeString },
          startFrame(activityId),
          {
            signal: controller.signal,
            readyTimeoutMs: 14_000,
            cancellationGraceMs: 14_000,
            onComponentFrame(frame) {
              if (frame.type === 'log') controller.abort();
            },
          },
        ),
        {
          category: 'post-terminal-close-timeout',
          stage: 'closing',
          startFrame: 'sent',
          terminalFrame: 'accepted',
        },
      );
      expect(limits).toContain(closeMs);
    },
    15_000,
  );

  it('terminates an uncooperative one-shot worker without affecting a concurrent attempt', async () => {
    const root = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'wharfie-function-attempt-termination-'),
    );
    const entryPath = path.join(root, 'activity.js');
    const activityId = `termination-attempt-${Date.now()}-${Math.floor(
      Math.random() * 1e9,
    )}`;
    await fsp.writeFile(
      entryPath,
      [
        "import { writeFileSync } from 'node:fs';",
        'export async function execute(input) {',
        '  if (input.block) {',
        "    writeFileSync(input.markerPath, 'entered', 'utf8');",
        '    await new Promise(() => {});',
        '  }',
        '  return { ok: true, value: input.value };',
        '}',
      ].join('\n'),
      'utf8',
    );
    const resource = new FunctionResource({
      name: activityId,
      properties: {
        functionName: activityId,
        entrypoint: { path: entryPath, export: 'execute' },
        buildTarget: currentBuildTarget(),
      },
    });
    const controller = new AbortController();
    const markerPath = path.join(root, 'blocked-entered');

    try {
      const codeString = await resource.esbuild();
      const blocked = WharfieFunction.runPreparedActivityAttempt(
        activityId,
        { codeString },
        startFrame(activityId, {
          input: { block: true, markerPath, value: 'blocked' },
        }),
        { signal: controller.signal, cancellationGraceMs: 50 },
      );
      const blockedExpectation = expectDiagnostic(blocked, {
        category: 'cancellation-grace-timeout',
        stage: 'execution',
        startFrame: 'sent',
        terminalFrame: 'none',
      });
      await waitForPath(markerPath);
      controller.abort(new Error('stop'));
      const completed = WharfieFunction.runPreparedActivityAttempt(
        activityId,
        { codeString },
        startFrame(activityId, { input: { block: false, value: 'completed' } }),
      );

      await expect(completed).resolves.toMatchObject({
        status: 'completed',
        terminal: { result: { ok: true, value: 'completed' } },
      });
      await blockedExpectation;
    } finally {
      await fsp.rm(root, { force: true, recursive: true });
    }
  });

  it('does not fabricate a terminal when the private wrapper is absent', async () => {
    const activityId = `missing-wrapper-${Date.now()}-${Math.floor(
      Math.random() * 1e9,
    )}`;
    const codeString = `globalThis[Symbol.for(${JSON.stringify(
      activityId,
    )})] = () => 'legacy';`;

    await expect(
      WharfieFunction.runPreparedActivityAttempt(
        activityId,
        { codeString },
        startFrame(activityId),
      ),
    ).rejects.toBeInstanceOf(ActivityAttemptTransportError);
  });
});

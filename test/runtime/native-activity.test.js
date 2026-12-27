/* eslint-env jest */
/* eslint jest/expect-expect: ["warn", { "assertFunctionNames": ["expect", "expectGone", "expectUncertain"] }] */

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from '@jest/globals';
import { spawn } from 'node:child_process';
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inspect } from 'node:util';

import { runNativeActivity } from '../../src/core/lib/code-execution/native-activity.js';
import { NativeActivityWire } from '../../src/core/lib/code-execution/native-activity-wire.js';
import worker from '../../src/core/lib/code-execution/worker.js';
import createVanillaDB from '../../src/core/lib/db/adapters/vanilla.js';
import { createExecutionLedger } from '../../src/core/lib/db/tables/execution-ledger.js';
import { build } from '../../src/core/lib/esbuild.js';
import { createWorkflowRunId } from '../../src/core/lib/ledger/workflow-execution-contract.js';
import { createLocalExecutionPayloadStore } from '../../src/core/lib/payload-store/local.js';
import FunctionResource from '../../src/core/resources/builds/function-resource.js';
import WharfieFunction, {
  ActivityAttemptEvidenceError,
  ActivityAttemptTransportError,
} from '../../src/core/resources/builds/function.js';
import {
  ACTIVITY_PROTOCOL_NAME,
  ACTIVITY_PROTOCOL_VERSION,
} from '../../src/core/runtime/activity-protocol.js';
import { transportDiagnosticFields } from '../../src/core/runtime/activity-transport-diagnostic.js';
import { localActivityWorkerGuard } from '../../src/core/runtime/activity-worker-guard.js';
import { createExecutionLedgerOperatorView } from '../../src/core/runtime/operator/execution-ledger-view.js';
import { runWorkflowLedgerActivity } from '../../src/core/runtime/workflow-ledger-run.js';

const NAME = 'native-example';
// Generous enough that a loaded machine does not decide the outcome. Tests
// of an ignored interruption choose a short grace instead.
const GRACE_MS = 10_000;

// Every case runs real processes, some with a deliberate wait.
jest.setTimeout(30_000);

/** @type {string} */
let shared;
/** @type {string} */
let program;
/** @type {Record<string, string>} */
const bundles = {};
/** @type {string} */
let dir;

/**
 * Build what a generated package contains: a standalone transport module, and
 * an ordinary activity that imports it.
 * @param {string} name - Bundle name.
 * @param {string} body - Handler body.
 */
async function bundle(name, body) {
  const file = path.join(shared, `${name}.mjs`);
  await fsp.writeFile(
    file,
    `import { readFileSync } from 'node:fs';
     import { runNativeActivity } from './transport.mjs';
     const executable = ${JSON.stringify(program)};
     export async function execute(input, runtime) { ${body} }`,
  );
  bundles[name] = await new FunctionResource({
    name: NAME,
    properties: {
      functionName: NAME,
      entrypoint: { path: file, export: 'execute' },
      buildTarget: {
        nodeVersion: process.versions.node,
        platform: process.platform,
        architecture: process.arch,
        ...(process.platform === 'linux' ? { libc: 'glibc' } : {}),
      },
    },
  }).esbuild();
}

beforeAll(async () => {
  shared = await fsp.realpath(
    await fsp.mkdtemp(path.join(os.tmpdir(), 'native-activity-')),
  );
  program = path.join(shared, 'program');
  const guest = await fsp.readFile(
    new URL('../fixtures/native-activity-guest.cjs', import.meta.url),
  );
  await fsp.writeFile(
    program,
    Buffer.concat([Buffer.from(`#!${process.execPath}\n`), guest]),
    { mode: 0o500 },
  );
  const root = path.resolve(
    import.meta.dirname,
    '../../src/core/lib/code-execution',
  );
  const { outputFiles, metafile } = await build({
    absWorkingDir: root,
    entryPoints: ['native-activity.js'],
    bundle: true,
    write: false,
    metafile: true,
    platform: 'node',
    format: 'esm',
    minify: true,
  });
  expect(Object.keys(metafile?.inputs ?? {}).sort()).toEqual([
    'native-activity.js',
    'native-json.js',
  ]);
  await fsp.writeFile(
    path.join(shared, 'transport.mjs'),
    outputFiles?.[0].contents ?? '',
  );
  const run = 'runNativeActivity({ executable, input, runtime })';
  await bundle('run', `return await ${run};`);
  await bundle('swallow', `return await ${run}.catch(() => 'fine');`);
  await bundle('rewrite', `await ${run}; return 'different';`);
  await bundle('abandon', `${run}.catch(() => {}); return 'done';`);
  await bundle('wedge', `${run}.catch(() => {}); while (true) {}`);
  await bundle(
    'throw',
    `setInterval(() => {
       let running = '';
       try { running = readFileSync(input.dir + '/descendant', 'utf8'); } catch {}
       if (running) throw new Error('uncaught');
     }, 10);
     return await ${run};`,
  );
  await bundle(
    'path',
    `return await runNativeActivity({ executable: input.executable, input, runtime });`,
  );
  await bundle(
    'plain',
    `throw Object.assign(new Error(input.error.message), input.error);`,
  );
  await bundle(
    'helper',
    `return await runtime.helpers.run({ executable: '/bin/echo', args: ['ok'], env: {}, timeoutMs: 5000 });`,
  );
});

afterAll(async () => {
  await fsp.rm(shared, { force: true, recursive: true });
});

beforeEach(async () => {
  dir = await fsp.mkdtemp(path.join(shared, 'case-'));
});

afterEach(async () => {
  await worker._clearSandboxCache();
  await fsp.rm(dir, { force: true, recursive: true });
});

/**
 * @param {Record<string, any>} input - Guest instructions.
 * @param {Record<string, any>} [overrides] - Start frame fields.
 */
function startFrame(input, overrides = {}) {
  return {
    protocol: ACTIVITY_PROTOCOL_NAME,
    protocolVersion: ACTIVITY_PROTOCOL_VERSION,
    type: 'start',
    revisionId: `wrv1_${'A'.repeat(43)}`,
    activityId: NAME,
    runId: 'run-1',
    invocationId: 'invocation-1',
    attemptId: 'attempt-1',
    fencingToken: 'private-fence',
    input: { dir, ...input },
    caller: { metadata: { request: 'request-1' } },
    ...overrides,
  };
}

/**
 * @param {Record<string, any>} input - Guest instructions.
 * @param {{bundle?: string, start?: Record<string, any>} & Record<string, any>} [options] - Bundle, start fields and host options.
 */
function run(input, { bundle: name = 'run', start = {}, ...options } = {}) {
  return WharfieFunction.runPreparedActivityAttempt(
    NAME,
    { codeString: bundles[name] },
    startFrame(input, start),
    { cancellationGraceMs: GRACE_MS, ...options },
  );
}

/**
 * Require a transport failure: no terminal, and no private detail.
 * @param {Promise<unknown>} execution - Attempt.
 * @param {string} category - Host observation.
 */
async function expectUncertain(execution, category) {
  const error = await execution.then(
    (value) => {
      throw new Error(`Unexpected outcome: ${inspect(value, { depth: 5 })}`);
    },
    (cause) => cause,
  );
  expect(error).toBeInstanceOf(
    category === 'protocol-invalid'
      ? ActivityAttemptEvidenceError
      : ActivityAttemptTransportError,
  );
  expect(transportDiagnosticFields(error).diagnostic).toMatchObject({
    category,
    startFrame: 'sent',
    terminalFrame: 'none',
  });
  /** @type {string[]} */
  const messages = [];
  for (let cause = error; cause instanceof Error; cause = cause.cause) {
    messages.push(cause.message, String(cause.stack).split('\n')[0]);
  }
  expect(messages.join('\n')).not.toMatch(/private|program'|native-activity-/);
  expect(messages.join('\n')).not.toContain(shared);
}

/** @param {string} name - File holding a process ID. */
async function readPid(name) {
  const until = performance.now() + 10_000;
  for (;;) {
    const text = await fsp
      .readFile(path.join(dir, name), 'utf8')
      .catch(() => '');
    if (text) return Number(text);
    if (performance.now() >= until) throw new Error(`No ${name} process.`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** @param {number} pid - Process that must already be gone. */
function expectGone(pid) {
  expect(pid).toBeGreaterThan(1);
  expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
}

/** @returns {Promise<number[]>} - A running guest and its descendant. */
async function running() {
  return [await readPid('guest'), await readPid('descendant')];
}

describe('native activity outcomes', () => {
  it('returns a result and ordered logs with only the mode in the environment', async () => {
    /** @type {any[]} */
    const delivered = [];
    const evidence = await run(
      { mode: 'echo', value: { text: 'λ 😀', n: 1e-7, list: [null, true] } },
      {
        onComponentFrame: async (/** @type {any} */ frame) => {
          await new Promise((resolve) => setTimeout(resolve, 20));
          delivered.push(frame);
        },
      },
    );
    const { cwd, env, ...result } = evidence.terminal.result;
    expect(result).toEqual({
      value: { text: 'λ 😀', n: 1e-7, list: [null, true] },
      caller: { metadata: { request: 'request-1' } },
      args: 0,
      mode: 'activity',
    });
    // CoreFoundation may add its own text-encoding variable on macOS.
    expect(
      env.filter((/** @type {string} */ key) => !key.startsWith('__CF')),
    ).toEqual(['WHARFIE_NATIVE_MODE']);
    // The working directory was the attempt's private scratch.
    await expect(fsp.stat(cwd)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(delivered).toEqual(evidence.frames.slice(1));
    expect(delivered).toMatchObject([
      { sequence: 1, level: 'info', message: 'first', fields: { n: 1.5 } },
      { sequence: 2, level: 'warn', message: 'second', fields: {} },
      { sequence: 3, type: 'completed' },
    ]);
    expect(JSON.stringify(evidence)).not.toContain('private-stderr');
  });

  it('carries large frames in both directions', async () => {
    const value = 'é'.repeat(450_000);
    const evidence = await run({ mode: 'echo', value });
    expect(evidence.terminal.result.value).toBe(value);
  });

  it.each([
    ['a structured error', { code: 'missing-file', name: 'InputError' }],
    ['an oversized message', { message: 'm'.repeat(20_000) }],
    ['oversized details', { details: { text: 'd'.repeat(70_000) } }],
  ])(
    'reports %s exactly like a thrown Node error',
    async (_label, overrides) => {
      const error = {
        code: 'guest-failed',
        name: 'GuestError',
        message: 'The example input is missing.',
        details: { attempt: 1 },
        ...overrides,
      };
      const native = await run({ mode: 'fail', error });
      const node = await run({ error }, { bundle: 'plain' });
      expect(native.status).toBe('failed');
      expect(native.terminal).toEqual(node.terminal);
      expect(JSON.stringify(native)).not.toContain('private-stderr');
    },
  );

  it('preserves a protocol failure reported by the program', async () => {
    const error = {
      code: 'handler-panicked',
      name: 'GuestError',
      message: 'The handler panicked.',
      details: {},
    };
    const evidence = await run({
      mode: 'fail',
      type: 'protocol-failed',
      error,
    });
    expect(evidence.status).toBe('protocol-failed');
    expect(evidence.terminal.error).toEqual(error);
  });

  it('ends a descendant before reporting a completed program', async () => {
    const evidence = await run({ mode: 'orphan' });
    expect(evidence.terminal.result).toBe('done');
    expectGone(await readPid('descendant'));
  });

  it('leaves ordinary helpers unchanged', async () => {
    const evidence = await run({}, { bundle: 'helper' });
    expect(evidence.terminal.result).toBe('ok\n');
  });
});

describe('native activity interruption', () => {
  it.each(['normal', 'cancelled'])(
    'uses the %s exit limit while confirming a slow native process group',
    async (mode) => {
      const controller = new AbortController();
      const kill = process.kill;
      const now = performance.now.bind(performance);
      const before = new Set(worker._getOwnedSandboxRoots());
      let probes = 0;
      let elapsed = 0;
      jest.spyOn(performance, 'now').mockImplementation(() => now() + elapsed);
      jest.spyOn(process, 'kill').mockImplementation((pid, signal) => {
        // The first probe authorizes launch. Interrupt on the first exit
        // probe, after the guest has answered but before the host can commit.
        if (pid < 0 && signal === 0 && ++probes === 2) {
          if (mode === 'cancelled') controller.abort();
          elapsed = 10_000;
          throw Object.assign(new Error('exiting'), { code: 'EPERM' });
        }
        return kill(pid, signal);
      });
      try {
        const execution = run(
          { mode: 'echo', value: 'done' },
          { signal: controller.signal },
        );
        if (mode === 'cancelled') {
          await expectUncertain(execution, 'helper-termination-failed');
        } else {
          expect((await execution).terminal.result.value).toBe('done');
        }
        expect(probes).toBeGreaterThanOrEqual(2);
      } finally {
        jest.restoreAllMocks();
        for (const root of worker._getOwnedSandboxRoots()) {
          if (!before.has(root)) {
            await fsp.rm(root, { recursive: true, force: true });
          }
        }
      }
    },
  );

  it.each(['cancelled', 'completed', 'failed'])(
    'reports cancelled when the program answers a cancellation with %s',
    async (answer) => {
      const controller = new AbortController();
      const execution = run(
        { mode: 'wait', answer },
        { signal: controller.signal },
      );
      const pids = await running();
      controller.abort(new Error('private operator reason'));
      const evidence = await execution;
      expect(evidence.frames.map(({ type }) => type)).toEqual([
        'start',
        'cancel',
        'log',
        'cancelled',
      ]);
      // The program learns of the cancellation, not of the operator's reason.
      expect(evidence.frames[2]).toMatchObject({
        message: 'cleanup',
        fields: { code: 'cancel-requested', message: 'Activity cancelled.' },
      });
      pids.forEach(expectGone);
    },
  );

  it('bounds only the answer, not the shutdown, by the cancellation grace', async () => {
    const controller = new AbortController();
    const execution = run(
      { mode: 'wait', answer: 'cancelled', exitAfterMs: 3_000 },
      { signal: controller.signal, cancellationGraceMs: 2_000 },
    );
    const pids = await running();
    controller.abort();
    expect((await execution).status).toBe('cancelled');
    pids.forEach(expectGone);
  });

  it('reports cancelled when a cancellation follows the terminal', async () => {
    const controller = new AbortController();
    const execution = run(
      { mode: 'linger', exitAfterMs: 1_000 },
      { signal: controller.signal },
    );
    const pid = await readPid('guest');
    controller.abort();
    expect((await execution).status).toBe('cancelled');
    expectGone(pid);
  });

  it('reports deadline-exceeded when the deadline passes during shutdown', async () => {
    const evidence = await run(
      { mode: 'linger', exitAfterMs: 4_000 },
      { start: { deadlineUnixMs: Date.now() + 3_000 } },
    );
    expect(evidence.status).toBe('deadline-exceeded');
    expectGone(await readPid('guest'));
  });

  it('accepts deadline evidence from a program that reads its own deadline', async () => {
    const evidence = await run(
      { mode: 'deadline' },
      { start: { deadlineUnixMs: Date.now() + 3_000 } },
    );
    expect(evidence.status).toBe('deadline-exceeded');
    expect(evidence.terminal.error.code).toBe('deadline-exceeded');
    expectGone(await readPid('guest'));
  });

  it('preserves protocol-failed evidence emitted after the deadline', async () => {
    const evidence = await run(
      { mode: 'deadline', answer: 'protocol-failed' },
      { start: { deadlineUnixMs: Date.now() + 3_000 } },
    );
    expect(evidence.status).toBe('protocol-failed');
    expect(evidence.terminal.error).toMatchObject({
      code: 'guest',
      name: 'Guest',
      message: 'protocol-failed',
      details: {},
    });
    expectGone(await readPid('guest'));
  });

  it('rejects deadline evidence before the deadline', async () => {
    const error = { code: 'early', name: 'Early', message: '', details: {} };
    await expectUncertain(
      run(
        { mode: 'raw', output: [{ type: 'deadline-exceeded', error }] },
        { start: { deadlineUnixMs: Date.now() + 60_000 } },
      ),
      'protocol-invalid',
    );
  });

  it('ends a program and its descendant that ignore a cancellation', async () => {
    const controller = new AbortController();
    const execution = run(
      { mode: 'hang' },
      { signal: controller.signal, cancellationGraceMs: 50 },
    );
    const pids = await running();
    controller.abort();
    await expectUncertain(execution, 'cancellation-grace-timeout');
    pids.forEach(expectGone);
  });

  it('ends a program and its descendant that ignore the deadline', async () => {
    const execution = run(
      { mode: 'hang' },
      {
        start: { deadlineUnixMs: Date.now() + 5_000 },
        cancellationGraceMs: 50,
      },
    );
    const check = expectUncertain(execution, 'deadline-exceeded');
    const pids = await running();
    await check;
    pids.forEach(expectGone);
  });

  it('never launches a program cancelled during supervisor registration', async () => {
    const controller = new AbortController();
    const guard = Object.assign(new AbortController(), {
      beforeHelperStart: async () => controller.abort(),
    });
    const evidence = await localActivityWorkerGuard.run(guard, () =>
      run({ mode: 'hang' }, { signal: controller.signal }),
    );
    expect(evidence.status).toBe('cancelled');
    expect(await fsp.readdir(dir)).toEqual([]);
    expect(guard.signal.aborted).toBe(false);
  });

  it('never launches a program replaced during supervisor registration', async () => {
    const executable = path.join(dir, 'program');
    await fsp.copyFile(program, executable);
    const guard = Object.assign(new AbortController(), {
      beforeHelperStart: async () => {
        await fsp.rm(executable);
        await fsp.copyFile(program, executable);
      },
    });
    await expectUncertain(
      localActivityWorkerGuard.run(guard, () =>
        run({ mode: 'echo', executable }, { bundle: 'path' }),
      ),
      'helper-launch-failed',
    );
  });
});

describe('native activity without a verified outcome', () => {
  const completed = { type: 'completed', result: 'done' };
  const log = { type: 'log', level: 'info', message: 'log', fields: {} };
  const effect = {
    type: 'effect-request',
    effectId: 'effect-1',
    capability: 'example-store',
    operation: 'put',
    input: {},
    requestedReplayProperties: ['idempotent'],
  };

  it.each([
    ['exits without a terminal', { output: [] }],
    ['crashes after a log', { output: [log], status: 3 }],
    ['is killed before its terminal', { output: [log], signal: 'SIGKILL' }],
    ['exits nonzero after its terminal', { output: [completed], status: 3 }],
    [
      'is killed after its terminal',
      { output: [completed], signal: 'SIGKILL' },
    ],
    ['stops inside a length', { output: [{ hex: '0000' }] }],
    ['stops inside a frame', { output: [{ ...completed, trim: 1 }] }],
  ])('refuses a program that %s', async (_label, input) => {
    await expectUncertain(
      run({ mode: 'raw', ...input }),
      'native-program-failed',
    );
  });

  it.each([
    ['a byte after its terminal', [completed, { hex: '00' }]],
    ['two terminals', [completed, completed]],
    ['a log after its terminal', [completed, log]],
    ['an empty frame', [{ hex: '00000000' }]],
    ['an oversized frame', [{ hex: '00100001' }]],
    ['text instead of a frame', [{ hex: '7b7d0a' }, { hex: '0a' }]],
    ['invalid UTF-8', [{ hex: '0000000322ff22' }]],
    ['another attempt', [{ ...completed, attemptId: 'attempt-2' }]],
    ['a skipped sequence', [{ ...completed, sequence: 2 }]],
    ['a repeated sequence', [log, { ...completed, sequence: 1 }]],
    ['another protocol version', [{ ...completed, protocolVersion: 2 }]],
    ['an unknown frame type', [{ ...completed, type: 'progress' }]],
    ['an unknown field', [{ ...completed, note: 'private' }]],
    ['a host frame', [{ type: 'cancel' }]],
    ['a cancellation nobody requested', [{ type: 'cancelled' }]],
    ['a managed effect', [effect]],
    [
      'a repeated key',
      [{ hex: '0000000d' }, { hex: '7b2261223a312c2261223a327d' }],
    ],
    ['more logs than an attempt retains', Array(258).fill(log)],
  ])('refuses a program that sends %s', async (_label, output) => {
    const error = { code: 'guest', name: 'Guest', message: '', details: {} };
    await expectUncertain(
      run({
        mode: 'raw',
        output: output.map((item) =>
          'type' in item && item.type === 'cancelled'
            ? { ...item, error }
            : item,
        ),
      }),
      'protocol-invalid',
    );
  });

  it('bounds a program that stays alive after its terminal', async () => {
    await expectUncertain(run({ mode: 'linger' }), 'native-program-failed');
    expectGone(await readPid('guest'));
  });

  it.each(['swallow', 'rewrite'])(
    'refuses a wrapper that would %s the outcome',
    async (name) => {
      const error = { code: 'guest', name: 'Guest', message: '', details: {} };
      await expectUncertain(
        run(
          name === 'swallow'
            ? { mode: 'fail', error }
            : { mode: 'raw', output: [completed] },
          { bundle: name },
        ),
        'protocol-invalid',
      );
    },
  );

  it('keeps supervising the program of a wrapper that returned early', async () => {
    const controller = new AbortController();
    const execution = run(
      { mode: 'hang' },
      {
        bundle: 'abandon',
        signal: controller.signal,
        cancellationGraceMs: 50,
      },
    );
    const pids = await running();
    controller.abort();
    await expectUncertain(execution, 'cancellation-grace-timeout');
    pids.forEach(expectGone);
  });
});

describe('native activity host loss', () => {
  it('ends the program when its worker is wedged', async () => {
    const controller = new AbortController();
    const execution = run(
      { mode: 'hang' },
      {
        bundle: 'wedge',
        signal: controller.signal,
        cancellationGraceMs: 50,
      },
    );
    const pids = await running();
    controller.abort();
    await expectUncertain(execution, 'cancellation-grace-timeout');
    pids.forEach(expectGone);
  });

  it('ends the program when its worker throws', async () => {
    const check = expectUncertain(
      run({ mode: 'hang' }, { bundle: 'throw' }),
      'worker-error',
    );
    const pids = await running();
    await check;
    pids.forEach(expectGone);
  });

  it('ends the program when its worker is terminated', async () => {
    const check = expectUncertain(run({ mode: 'hang' }), 'worker-terminated');
    const pids = await running();
    await worker._destroyWorker();
    await check;
    pids.forEach(expectGone);
  });

  it('ends the program and its descendant when the host is killed', async () => {
    const file = path.join(dir, 'bundle.js');
    await fsp.writeFile(file, bundles.run);
    const temp = path.join(dir, 'temp');
    await fsp.mkdir(temp);
    const host = spawn(
      process.execPath,
      [
        path.resolve(
          import.meta.dirname,
          '../fixtures/native-activity-host-child.js',
        ),
        NAME,
        file,
        JSON.stringify(startFrame({ mode: 'hang' })),
      ],
      { stdio: 'ignore', env: { ...process.env, TMPDIR: temp } },
    );
    const closed = new Promise((resolve) => host.once('close', resolve));
    const pids = await running();
    host.kill('SIGKILL');
    await closed;
    const until = performance.now() + 5_000;
    for (const pid of pids) {
      while (performance.now() < until) {
        try {
          process.kill(pid, 0);
        } catch {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expectGone(pid);
    }
  });
});

describe('native activity in a durable workflow', () => {
  const REVISION_ID = startFrame({}).revisionId;
  const error = {
    code: 'missing-file',
    name: 'InputError',
    message: 'The example input is missing.',
    details: {},
  };

  /** @param {Record<string, any>} input - Guest instructions. */
  async function runDurably(input) {
    const db = createVanillaDB({ path: path.join(dir, 'control') });
    try {
      const ledger = createExecutionLedger({
        db,
        tableName: 'native-activity',
        payloadStore: createLocalExecutionPayloadStore({
          path: path.join(dir, 'payloads'),
          storeId: 'native-activity',
        }),
      });
      const runId = createWorkflowRunId({
        appId: 'native-app',
        idempotencyKey: 'once',
      });
      const actor = { kind: 'resident-workflow', id: 'native-activity-test' };
      const created = await ledger.createWorkflowRun({
        runId,
        appId: 'native-app',
        revisionId: REVISION_ID,
        workflowId: 'native-workflow',
        definition: /** @type {any} */ ({
          steps: [
            {
              id: 'work',
              kind: 'activity',
              activity: NAME,
              input: { kind: 'workflow-input' },
            },
          ],
        }),
        input: { dir, ...input },
        callerMetadata: {},
        transitionId: 'create',
        actor,
      });
      const { planId, version, continuationId, stepId, stepIndex } =
        created.workflowCursor;
      const { invocationId, activityId, generation } = created.invocation;
      let dispatched = 0;
      const options = /** @type {any} */ ({
        ledger,
        runId,
        appId: 'native-app',
        revisionId: REVISION_ID,
        workflowId: 'native-workflow',
        planId,
        invocationId,
        activityId,
        generation,
        cursor: { version, continuationId, stepId, stepIndex },
        actor,
        createFencingToken: () => 'fence',
        executeAttempt: (/** @type {any} */ start, /** @type {any} */ host) => {
          dispatched++;
          return WharfieFunction.runPreparedActivityAttempt(
            NAME,
            { codeString: bundles.run },
            start,
            host,
          );
        },
      });
      const { disposition } = await runWorkflowLedgerActivity(options);
      // A second pass must find nothing it may start again.
      await runWorkflowLedgerActivity(options);
      expect(dispatched).toBe(1);
      const ready = await ledger.listReadyWork({
        appId: 'native-app',
        revisionId: REVISION_ID,
        observedAt: Number.MAX_SAFE_INTEGER,
        limit: 10,
      });
      expect(ready.items).toEqual([]);
      const rebuilt = await ledger.rebuildRun(runId);
      if (!rebuilt) throw new Error('Expected a retained workflow.');
      return {
        disposition,
        attempt: createExecutionLedgerOperatorView(rebuilt).attempts[0],
        output: await ledger.readRunOutput({ appId: 'native-app', runId }),
      };
    } finally {
      await db.close();
    }
  }

  it('commits the result of a completed program', async () => {
    const { disposition, attempt, output } = await runDurably({
      mode: 'echo',
      value: 'durable',
    });
    expect(disposition).toBe('completed');
    expect(attempt.diagnostic).toBeUndefined();
    expect(output).toMatchObject({
      outputs: [{ value: { value: 'durable' } }],
    });
  });

  it('shows an operator the error of a failed program', async () => {
    const { disposition, output } = await runDurably({ mode: 'fail', error });
    expect(disposition).toBe('failed');
    expect(output).toMatchObject({ terminal: { type: 'failed', error } });
  });

  it.each([
    ['native-program-failed', { output: [], status: 3 }],
    ['protocol-invalid', { output: [{ hex: '00000000' }] }],
  ])('blocks without a retry after %s', async (category, input) => {
    const result = await runDurably({ mode: 'raw', ...input });
    expect(result.disposition).toBe('blocked');
    expect(result.attempt).toMatchObject({
      status: 'ABANDONED',
      diagnostic: { category, startFrame: 'sent', terminalFrame: 'none' },
    });
  });
});

describe('native activity framing', () => {
  /** @param {Record<string, any>} body - Component frame body. */
  const encode = (body) => {
    const payload = Buffer.from(
      JSON.stringify({
        protocol: ACTIVITY_PROTOCOL_NAME,
        protocolVersion: ACTIVITY_PROTOCOL_VERSION,
        attemptId: 'attempt-1',
        ...body,
      }),
    );
    const header = Buffer.alloc(4);
    header.writeUInt32BE(payload.length);
    return Buffer.concat([header, payload]);
  };
  const message = 'λ 😀';
  const bytes = Buffer.concat([
    encode({ type: 'log', sequence: 1, level: 'info', message, fields: {} }),
    encode({ type: 'completed', sequence: 2, result: message }),
  ]);

  it.each([1, 3, 7, bytes.length])(
    'decodes frames split every %i bytes',
    (size) => {
      /** @type {any[]} */
      const logs = [];
      const wire = new NativeActivityWire(program, startFrame({}), (frame) => {
        logs.push(frame);
      });
      const start = wire.launch();
      expect(start.readUInt32BE()).toBe(start.length - 4);
      expect(JSON.parse(start.subarray(4).toString())).toEqual(startFrame({}));
      for (let at = 0; at < bytes.length; at += size) {
        wire.receive(bytes.subarray(at, at + size));
      }
      expect(logs).toMatchObject([{ message }]);
      expect(wire.cancel()).toBeNull();
      expect(wire.settle(true, false)).toEqual({
        type: 'completed',
        result: message,
      });
      expect(() => wire.receive(Buffer.of(0))).toThrow(/after/);
    },
  );

  it('allows 8 MiB of log payloads plus a 1 MiB terminal with 4-byte framing headers', () => {
    const wire = new NativeActivityWire(program, startFrame({}), () => {});
    wire.launch();
    const overhead =
      encode({
        type: 'log',
        sequence: 16,
        level: 'info',
        message: '',
        fields: {},
      }).length - 4;
    const perLog = 512 * 1024 - overhead;
    for (let sequence = 1; sequence <= 16; sequence += 1) {
      const padding = sequence < 10 ? 1 : 0;
      wire.receive(
        encode({
          type: 'log',
          sequence,
          level: 'info',
          message: 'x'.repeat(perLog + padding),
          fields: {},
        }),
      );
    }
    const terminalOverhead =
      encode({ type: 'completed', sequence: 17, result: '' }).length - 4;
    const result = 'y'.repeat(1024 * 1024 - terminalOverhead);
    wire.receive(encode({ type: 'completed', sequence: 17, result }));
    expect(wire.settle(true, false)).toEqual({ type: 'completed', result });
  });
});

describe('native activity admission', () => {
  it('fails in the handler without a prepared worker', async () => {
    await expect(
      runNativeActivity({
        executable: program,
        input: {},
        runtime: { caller: { metadata: {} } },
      }),
    ).rejects.toMatchObject({ code: 'native-activity-unavailable' });
  });

  it('fails before launch for a number that JSON readers could round', async () => {
    const evidence = await run({ mode: 'hang', value: 1e300 });
    expect(evidence.terminal).toMatchObject({
      type: 'failed',
      error: { code: 'native-activity-input-unsupported' },
    });
    expect(await fsp.readdir(dir)).toEqual([]);
  });

  it.each([
    ['a relative path', async () => 'program'],
    ['a missing file', async () => path.join(dir, 'missing')],
    [
      'an env assignment',
      async () => {
        const parent = path.join(dir, 'name=value');
        await fsp.mkdir(parent, { mode: 0o700 });
        await fsp.copyFile(program, path.join(parent, 'program'));
        return path.join(parent, 'program');
      },
    ],
    [
      'a symbolic link',
      async () => {
        await fsp.symlink(program, path.join(dir, 'link'));
        return path.join(dir, 'link');
      },
    ],
    [
      'a second hard link',
      async () => {
        await fsp.copyFile(program, path.join(dir, 'program'));
        await fsp.link(path.join(dir, 'program'), path.join(dir, 'link'));
        return path.join(dir, 'link');
      },
    ],
    [
      'a shared directory',
      async () => {
        const parent = path.join(dir, 'shared');
        await fsp.mkdir(parent);
        await fsp.chmod(parent, 0o755);
        await fsp.copyFile(program, path.join(parent, 'program'));
        return path.join(parent, 'program');
      },
    ],
    [
      'a world-writable non-sticky ancestor directory',
      async () => {
        const ancestor = path.join(dir, 'world');
        const parent = path.join(ancestor, 'private');
        await fsp.mkdir(ancestor);
        await fsp.chmod(ancestor, 0o777);
        await fsp.mkdir(parent, { mode: 0o700 });
        await fsp.copyFile(program, path.join(parent, 'program'));
        return path.join(parent, 'program');
      },
    ],
    [
      'a symbolic link in an ancestor directory',
      async () => {
        const real = path.join(dir, 'real-ancestor');
        const link = path.join(dir, 'link-ancestor');
        const parent = path.join(real, 'private');
        await fsp.mkdir(real, { mode: 0o700 });
        await fsp.mkdir(parent, { mode: 0o700 });
        await fsp.copyFile(program, path.join(parent, 'program'));
        await fsp.symlink(real, link);
        return path.join(link, 'private', 'program');
      },
    ],
    [
      'a file without execute permission',
      async () => {
        await fsp.writeFile(path.join(dir, 'program'), '', { mode: 0o600 });
        return path.join(dir, 'program');
      },
    ],
  ])('refuses %s as the program', async (_label, prepare) => {
    await expectUncertain(
      run({ mode: 'hang', executable: await prepare() }, { bundle: 'path' }),
      'helper-launch-failed',
    );
    expect(await fsp.readdir(dir)).not.toContain('guest');
  });
});

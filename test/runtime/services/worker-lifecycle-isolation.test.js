/* eslint-env jest */
/* eslint-disable jsdoc/require-jsdoc */

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from '@jest/globals';
import { createHash } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import * as threads from 'node:worker_threads';
import { brotliCompressSync } from 'node:zlib';
import { c } from 'tar';

import { DEPENDENCY_LOCK_INPUT_FORMAT } from '../../../src/core/runtime/application-revision.js';
import { sortCanonicalJsonValue } from '../../../src/core/runtime/canonical-order.js';
import { FUNCTION_ASSET_SCHEMA_VERSION } from '../../../src/core/resources/builds/lib/function-asset.js';
import { getActivityAttemptProtocolSymbol } from '../../../src/core/runtime/activity-attempt.js';
import {
  ACTIVITY_PROTOCOL_NAME,
  ACTIVITY_PROTOCOL_VERSION,
} from '../../../src/core/runtime/activity-protocol.js';

const NODE_SEA_IMPORT = '../../../src/core/lib/node-sea.js';
const FUNCTION_IMPORT = '../../../src/core/resources/builds/function.js';
const WORKER_IMPORT = '../../../src/core/lib/code-execution/worker.js';
const TEST_TIMEOUT_MS = 15_000;

/** @type {Map<string, any>} */
const seaAssets = new Map();

jest.unstable_mockModule(NODE_SEA_IMPORT, () => ({
  getAsset: async (/** @type {string} */ name) => {
    const asset = seaAssets.get(name);
    if (!asset) {
      throw new Error(`Unexpected asset request: ${name}`);
    }
    return Buffer.from(JSON.stringify(sortCanonicalJsonValue(asset)), 'utf8');
  },
  isSea: () => true,
}));

/**
 * @param {ReadableStream<Uint8Array>} stream - Archive stream from tar.
 * @returns {Promise<Buffer>} - Archive bytes.
 */
async function readTarStream(stream) {
  return Buffer.from(await new Response(stream).arrayBuffer());
}

/**
 * @param {string} prefix
 * @returns {string}
 */
function makeName(prefix) {
  return `${prefix}-${Date.now()}-${Math.floor(Math.random() * 1e9)}`;
}

/**
 * Stand in for a slow host at the next wait the worker host starts.
 * @param {(limitMs: number) => number} shorten - Maps its limit to real time.
 */
function shortenNextTimer(shorten) {
  const start = globalThis.setTimeout;
  jest
    .spyOn(globalThis, 'setTimeout')
    .mockImplementationOnce(
      /** @type {any} */ (
        (/** @type {() => void} */ callback, /** @type {number} */ limitMs) =>
          start(callback, shorten(limitMs))
      ),
    );
}

function deferred() {
  /** @type {(value: void) => void} */
  let accept;
  /** @type {(reason: Error) => void} */
  let refuse;
  const promise = new Promise((resolve, reject) => {
    accept = resolve;
    refuse = reject;
  });
  return {
    promise,
    resolve: () => accept(),
    reject: (/** @type {Error} */ reason) => refuse(reason),
  };
}

function startFrame(
  /** @type {string} */ activityId,
  /** @type {string} */ attemptId = 'attempt-1',
) {
  return {
    protocol: ACTIVITY_PROTOCOL_NAME,
    protocolVersion: ACTIVITY_PROTOCOL_VERSION,
    type: 'start',
    revisionId: `wrv1_${'A'.repeat(43)}`,
    activityId,
    runId: `run-${attemptId}`,
    invocationId: `invocation-${attemptId}`,
    attemptId,
    fencingToken: `fence-${attemptId}`,
    input: {},
    caller: { metadata: {} },
  };
}

/** @param {string | Buffer} value */
function digest(value) {
  return {
    algorithm: 'sha256',
    value: createHash('sha256').update(value).digest('base64url'),
  };
}

/**
 * @param {string} name
 * @param {string} label
 * @returns {{schemaVersion: 4, activity: string, target: {nodeVersion: string, platform: NodeJS.Platform, architecture: string, libc?: string}, externals: never[], codeBundle: string, externalsTar: string, externalDependencyReceipt: null}}
 */
function createFunctionAsset(name, label) {
  const entrypointSymbol = getActivityAttemptProtocolSymbol(name);
  const codeString = `
    globalThis[Symbol.for(${JSON.stringify(entrypointSymbol)})] =
      async ({ startFrame, transport }) => {
        await transport.onComponentFrame({
          protocol: 'wharfie.activity',
          protocolVersion: 1,
          type: 'completed',
          attemptId: startFrame.attemptId,
          sequence: 1,
          result: ${JSON.stringify(label)},
        });
      };
  `;

  return {
    schemaVersion: FUNCTION_ASSET_SCHEMA_VERSION,
    activity: name,
    target: {
      nodeVersion: process.versions.node,
      platform: process.platform,
      architecture: process.arch,
      ...(process.platform === 'linux' ? { libc: 'glibc' } : {}),
    },
    externals: [],
    codeBundle: brotliCompressSync(Buffer.from(codeString, 'utf8')).toString(
      'base64',
    ),
    externalsTar: '',
    externalDependencyReceipt: null,
  };
}

/**
 * @param {string} activity
 * @param {ReturnType<typeof digest>} archiveDigest
 */
function createExternalReceipt(activity, archiveDigest) {
  return {
    dependencyLockInput: {
      format: DEPENDENCY_LOCK_INPUT_FORMAT,
      digest: digest('worker lifecycle dependency lock'),
    },
    closureDigest: digest(`worker lifecycle closure ${activity}`),
    archiveDigest,
  };
}

async function createIdentityExternalsTar(/** @type {string} */ identity) {
  const tmpRoot = await fsp.mkdtemp(
    path.join(os.tmpdir(), 'wharfie-worker-external-identity-'),
  );
  const packageDir = path.join(
    tmpRoot,
    'node_modules',
    'wharfie-test-identity',
  );

  try {
    await fsp.mkdir(packageDir, { recursive: true });
    await fsp.writeFile(
      path.join(packageDir, 'package.json'),
      JSON.stringify({
        name: 'wharfie-test-identity',
        version: '1.0.0',
        main: 'index.js',
      }),
      'utf8',
    );
    await fsp.writeFile(
      path.join(packageDir, 'index.js'),
      `exports.identity = ${JSON.stringify(identity)};\n`,
      'utf8',
    );

    return await readTarStream(
      c(
        {
          cwd: tmpRoot,
          gzip: true,
          noMtime: true,
          portable: true,
        },
        ['.'],
      ),
    );
  } finally {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
}

beforeEach(() => {
  seaAssets.clear();
  jest.resetModules();
});

afterEach(async () => {
  const { default: sandboxWorker } = await import(WORKER_IMPORT);
  await sandboxWorker._destroyWorker();
  await sandboxWorker._clearSandboxCache();
  jest.restoreAllMocks();
  jest.resetModules();
});

describe('sandbox worker lifecycle isolation', () => {
  it.each([
    ['Worker', 'worker-start-failed'],
    ['MessageChannel', 'transport-open-failed'],
  ])(
    'keeps the first failure if %s and cleanup both fail',
    async (boundary, category) => {
      const activityName = makeName('startup-failure');
      seaAssets.set(
        activityName,
        createFunctionAsset(activityName, 'unreachable'),
      );
      const remove = jest.fn(async (/** @type {string} */ root) => {
        await fsp.rm(root, { recursive: true, force: true });
        throw new Error('private-cleanup-sentinel');
      });
      jest.unstable_mockModule('node:fs/promises', () => ({
        ...fsp,
        default: fsp,
        rm: remove,
      }));
      jest.unstable_mockModule('node:worker_threads', () => ({
        ...threads,
        [boundary]: class {
          constructor() {
            throw new Error('private-bootstrap-sentinel');
          }
        },
      }));
      const logged = jest.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const { default: WharfieFunction } = await import(FUNCTION_IMPORT);
        const { transportDiagnosticFields } =
          await import('../../../src/core/runtime/activity-transport-diagnostic.js');
        const error = await WharfieFunction.runActivityAttempt(
          activityName,
          startFrame(activityName),
        ).catch((/** @type {unknown} */ cause) => cause);
        expect(transportDiagnosticFields(error).diagnostic).toEqual({
          schemaVersion: 1,
          category,
          stage: 'setup',
          startFrame: 'not-sent',
          terminalFrame: 'none',
          elapsedMs: expect.any(Number),
        });
        expect(remove).toHaveBeenCalledTimes(1);
        expect(logged).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(logged.mock.calls)).not.toMatch(
          /private-.*-sentinel/,
        );
      } finally {
        jest.unstable_unmockModule('node:worker_threads');
        jest.unstable_unmockModule('node:fs/promises');
      }
    },
  );

  it('returns the closed evidence and warns once when scratch removal fails', async () => {
    const activityName = makeName('worker-cleanup');
    seaAssets.set(
      activityName,
      createFunctionAsset(activityName, 'private-result'),
    );
    const remove = jest.fn(async (/** @type {string} */ root) => {
      await fsp.rm(root, { recursive: true, force: true });
      throw new Error(`private-cleanup-sentinel: ${root}`);
    });
    jest.unstable_mockModule('node:fs/promises', () => ({
      ...fsp,
      default: fsp,
      rm: remove,
    }));
    const logged = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { default: WharfieFunction } = await import(FUNCTION_IMPORT);
      const result = await WharfieFunction.runActivityAttempt(
        activityName,
        startFrame(activityName),
      );
      expect(result).toMatchObject({
        status: 'completed',
        terminal: { type: 'completed', result: 'private-result' },
        transcript: { terminalType: 'completed' },
      });
      expect(remove).toHaveBeenCalledTimes(1);
      expect(logged.mock.calls).toEqual([
        ['[worker:cleanup] Could not remove the private activity sandbox.'],
      ]);
      const { default: sandboxWorker } = await import(WORKER_IMPORT);
      expect(sandboxWorker._getOwnedSandboxRoots()).toEqual([]);
    } finally {
      jest.unstable_unmockModule('node:fs/promises');
    }
  });

  it(
    'bounds a stuck scratch removal and observes its late rejection just once',
    async () => {
      const activityName = makeName('slow-removal');
      seaAssets.set(activityName, createFunctionAsset(activityName, 'done'));
      const removal = deferred();
      const remove = jest.fn(async (/** @type {string} */ root) => {
        await fsp.rm(root, { recursive: true, force: true });
        return removal.promise;
      });
      jest.unstable_mockModule('node:fs/promises', () => ({
        ...fsp,
        default: fsp,
        rm: remove,
      }));
      const logged = jest.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const { default: WharfieFunction } = await import(FUNCTION_IMPORT);
        const { default: sandboxWorker } = await import(WORKER_IMPORT);
        await expect(
          WharfieFunction.runActivityAttempt(
            activityName,
            startFrame(activityName),
          ),
        ).resolves.toMatchObject({ status: 'completed' });
        expect(sandboxWorker._getOwnedSandboxRoots()).toEqual([]);
        removal.reject(new Error('late-private-removal-error'));
        await sandboxWorker._clearSandboxCache();
        expect(remove).toHaveBeenCalledTimes(1);
        expect(logged.mock.calls).toEqual([
          ['[worker:cleanup] Could not remove the private activity sandbox.'],
        ]);
      } finally {
        removal.resolve();
        jest.unstable_unmockModule('node:fs/promises');
      }
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'clears a live worker without rethrowing or duplicating its scratch failure',
    async () => {
      const activityName = makeName('clear-in-flight');
      seaAssets.set(activityName, createFunctionAsset(activityName, 'done'));
      const remove = jest.fn(async (/** @type {string} */ root) => {
        await fsp.rm(root, { recursive: true, force: true });
        throw new Error('private-removal-failure');
      });
      jest.unstable_mockModule('node:fs/promises', () => ({
        ...fsp,
        default: fsp,
        rm: remove,
      }));
      const logged = jest.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const { default: WharfieFunction } = await import(FUNCTION_IMPORT);
        const { default: sandboxWorker } = await import(WORKER_IMPORT);
        const { transportDiagnosticFields } =
          await import('../../../src/core/runtime/activity-transport-diagnostic.js');
        const entered = deferred();
        const result = WharfieFunction.runActivityAttempt(
          activityName,
          startFrame(activityName),
          {
            onComponentFrame() {
              entered.resolve();
              return new Promise(() => {});
            },
          },
        ).catch((/** @type {unknown} */ error) =>
          transportDiagnosticFields(error),
        );
        await entered.promise;
        await Promise.all([
          sandboxWorker._clearSandboxCache(),
          sandboxWorker._clearSandboxCache(),
        ]);
        await expect(result).resolves.toMatchObject({
          diagnostic: {
            category: 'worker-terminated',
            terminalFrame: 'accepted',
          },
        });
        expect(remove).toHaveBeenCalledTimes(1);
        expect(logged).toHaveBeenCalledTimes(1);
        expect(sandboxWorker._getOwnedSandboxRoots()).toEqual([]);
      } finally {
        jest.unstable_unmockModule('node:fs/promises');
      }
    },
    TEST_TIMEOUT_MS,
  );

  it('uses the observed exit if the termination reply is lost after exit', async () => {
    const name = makeName('lost-termination-reply');
    seaAssets.set(name, createFunctionAsset(name, 'done'));
    const { default: WharfieFunction } = await import(FUNCTION_IMPORT);
    const { default: sandboxWorker } = await import(WORKER_IMPORT);
    const terminate = threads.Worker.prototype.terminate;
    jest.spyOn(threads.Worker.prototype, 'terminate').mockImplementationOnce(
      /** @this {threads.Worker} */
      async function () {
        await terminate.call(this);
        throw new Error('private-termination-sentinel');
      },
    );
    await expect(
      WharfieFunction.runActivityAttempt(name, startFrame(name)),
    ).resolves.toMatchObject({ status: 'completed' });
    expect(sandboxWorker._getOwnedSandboxRoots()).toEqual([]);
  });

  it.each([
    ['keeps a completed result', false],
    ['stops waiting after a deadline', true],
  ])(
    '%s when the worker takes more than five seconds to exit',
    async (_label, hang) => {
      const name = makeName('slow-exit');
      const asset = createFunctionAsset(name, 'done');
      if (hang) {
        asset.codeBundle = brotliCompressSync(
          `globalThis[Symbol.for(${JSON.stringify(
            getActivityAttemptProtocolSymbol(name),
          )})] = () => new Promise(() => {});`,
        ).toString('base64');
      }
      seaAssets.set(name, asset);
      const { default: WharfieFunction } = await import(FUNCTION_IMPORT);
      const { transportDiagnosticFields } =
        await import('../../../src/core/runtime/activity-transport-diagnostic.js');
      const terminate = threads.Worker.prototype.terminate;
      /** @type {Promise<number> | undefined} */
      let stopped;
      jest.spyOn(threads.Worker.prototype, 'terminate').mockImplementationOnce(
        /** @this {threads.Worker} */
        function () {
          // Only a longer limit outlasts this worker.
          shortenNextTimer((limitMs) => (limitMs > 5_000 ? limitMs : 1));
          stopped = delay(250).then(() => terminate.call(this));
          return stopped;
        },
      );
      const outcome = await WharfieFunction.runActivityAttempt(name, {
        ...startFrame(name),
        ...(hang ? { deadlineUnixMs: Date.now() + 100 } : {}),
      }).catch((/** @type {unknown} */ cause) => cause);
      if (hang) {
        expect(transportDiagnosticFields(outcome).diagnostic).toMatchObject({
          category: 'deadline-exceeded',
          termination: 'timeout',
        });
      } else {
        expect(outcome).toMatchObject({ status: 'completed' });
      }
      await stopped;
    },
    TEST_TIMEOUT_MS,
  );

  it.each(['reject', 'resolve-without-exit', 'timeout'])(
    'withholds closed evidence and scratch until the worker actually exits (%s)',
    async (mode) => {
      const activityName = makeName('failed-termination');
      seaAssets.set(
        activityName,
        createFunctionAsset(activityName, 'private-result'),
      );
      const { default: WharfieFunction } = await import(FUNCTION_IMPORT);
      const { default: sandboxWorker } = await import(WORKER_IMPORT);
      const { transportDiagnosticFields } =
        await import('../../../src/core/runtime/activity-transport-diagnostic.js');
      const terminate = threads.Worker.prototype.terminate;
      /** @type {threads.Worker[]} */
      const workers = [];
      jest.spyOn(threads.Worker.prototype, 'terminate').mockImplementationOnce(
        /** @this {threads.Worker} */
        async function () {
          workers.push(this);
          if (mode === 'timeout') {
            shortenNextTimer(() => 1);
            return new Promise(() => {});
          }
          if (mode === 'reject')
            throw new Error('private-termination-sentinel');
          return 1;
        },
      );
      try {
        const error = await WharfieFunction.runActivityAttempt(
          activityName,
          startFrame(activityName),
        ).catch((/** @type {unknown} */ cause) => cause);
        expect(transportDiagnosticFields(error).diagnostic).toEqual({
          schemaVersion: 1,
          category:
            mode === 'timeout'
              ? 'worker-termination-timeout'
              : 'worker-termination-failed',
          stage: 'cleanup',
          startFrame: 'sent',
          terminalFrame: 'accepted',
          elapsedMs: expect.any(Number),
        });
        expect(workers).toHaveLength(1);
        const roots = sandboxWorker._getOwnedSandboxRoots();
        expect(roots).toHaveLength(1);
        await sandboxWorker._clearSandboxCache();
        expect((await fsp.stat(roots[0])).isDirectory()).toBe(true);
      } finally {
        for (const worker of workers) await terminate.call(worker);
      }
    },
    TEST_TIMEOUT_MS,
  );

  it.each([
    [
      'an archive whose bytes do not match its digest',
      {
        externals: [{ name: 'wharfie-test-identity', version: '1.0.0' }],
        externalsTar: Buffer.from('tampered archive bytes').toString('base64'),
        externalDependencyReceipt: createExternalReceipt(
          'invalid-external-archive',
          digest('different archive bytes'),
        ),
      },
      /does not match the exact embedded archive bytes/i,
    ],
    [
      'archive bytes without a digest',
      {
        externals: [{ name: 'wharfie-test-identity', version: '1.0.0' }],
        externalsTar: Buffer.from('archive without digest').toString('base64'),
        externalDependencyReceipt: null,
      },
      /receipt is required for nonempty external archive bytes/i,
    ],
    [
      'an archive digest without bytes',
      {
        externalsTar: '',
        externalDependencyReceipt: createExternalReceipt(
          'invalid-external-archive',
          digest('absent archive'),
        ),
      },
      /receipt requires nonempty external archive bytes/i,
    ],
  ])(
    'rejects %s before invoking a worker',
    async (_label, overrides, error) => {
      const activityName = makeName('invalid-external-archive');
      seaAssets.set(activityName, {
        ...createFunctionAsset(activityName, 'invalid-archive'),
        ...overrides,
      });
      const { default: sandboxWorker } = await import(WORKER_IMPORT);
      const runActivityAttemptInSandbox = jest.spyOn(
        sandboxWorker,
        'runActivityAttemptInSandbox',
      );
      const { default: WharfieFunction } = await import(FUNCTION_IMPORT);

      await expect(
        WharfieFunction.runActivityAttempt(
          activityName,
          startFrame(activityName),
        ),
      ).rejects.toThrow(error);
      expect(runActivityAttemptInSandbox).not.toHaveBeenCalled();
    },
  );

  it(
    'isolates the same activity code by external bundle content',
    async () => {
      const activityName = makeName('external-bundle-revision');
      const entrypointSymbol = getActivityAttemptProtocolSymbol(activityName);
      const codeString = `
        const externalIdentity = require('wharfie-test-identity');
        globalThis[Symbol.for(${JSON.stringify(entrypointSymbol)})] =
          async ({ startFrame, transport }) => {
            await transport.onComponentFrame({
              protocol: 'wharfie.activity',
              protocolVersion: 1,
              type: 'completed',
              attemptId: startFrame.attemptId,
              sequence: 1,
              result: externalIdentity.identity,
            });
          };
      `;
      const [firstExternals, secondExternals] = await Promise.all([
        createIdentityExternalsTar('first-bundle'),
        createIdentityExternalsTar('second-bundle'),
      ]);
      const createAsset = (/** @type {Buffer} */ externalsTar) => ({
        schemaVersion: FUNCTION_ASSET_SCHEMA_VERSION,
        activity: activityName,
        target: {
          nodeVersion: process.versions.node,
          platform: process.platform,
          architecture: process.arch,
          ...(process.platform === 'linux' ? { libc: 'glibc' } : {}),
        },
        externals: [{ name: 'wharfie-test-identity', version: '1.0.0' }],
        codeBundle: brotliCompressSync(
          Buffer.from(codeString, 'utf8'),
        ).toString('base64'),
        externalsTar: externalsTar.toString('base64'),
        externalDependencyReceipt: createExternalReceipt(
          activityName,
          digest(externalsTar),
        ),
      });

      seaAssets.set(activityName, createAsset(firstExternals));
      const { default: WharfieFunction } = await import(FUNCTION_IMPORT);
      const firstRun = WharfieFunction.runActivityAttempt(
        activityName,
        startFrame(activityName, 'attempt-first'),
      );

      seaAssets.set(activityName, createAsset(secondExternals));
      const secondRun = WharfieFunction.runActivityAttempt(
        activityName,
        startFrame(activityName, 'attempt-second'),
      );

      const results = await Promise.all([firstRun, secondRun]);
      expect(results.map((result) => result.terminal.result)).toEqual([
        'first-bundle',
        'second-bundle',
      ]);
    },
    TEST_TIMEOUT_MS,
  );
});

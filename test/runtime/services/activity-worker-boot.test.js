/* eslint-env jest */
/* eslint-disable jsdoc/require-jsdoc */

import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as threads from 'node:worker_threads';

import { getActivityAttemptProtocolSymbol } from '../../../src/core/runtime/activity-attempt.js';
import {
  ACTIVITY_PROTOCOL_NAME,
  ACTIVITY_PROTOCOL_VERSION,
} from '../../../src/core/runtime/activity-protocol.js';

const WORKER_IMPORT = '../../../src/core/lib/code-execution/worker.js';
const GUARD_IMPORT = '../../../src/core/runtime/activity-worker-guard.js';
const ACTIVITY_ID = 'boot-order';
/** @type {string[]} */
const roots = [];

/** A bundle whose module body leaves a mark before any handler is called. */
function markedBundle() {
  const root = mkdtempSync(join(tmpdir(), 'wharfie-worker-boot-'));
  roots.push(root);
  const mark = join(root, 'evaluated');
  return {
    mark,
    entrypointSymbol: getActivityAttemptProtocolSymbol(ACTIVITY_ID),
    codeString: `
      require('node:fs').appendFileSync(${JSON.stringify(mark)}, 'x');
      globalThis[Symbol.for(${JSON.stringify(
        getActivityAttemptProtocolSymbol(ACTIVITY_ID),
      )})] = async ({ startFrame, transport }) => {
        await transport.onComponentFrame({
          protocol: 'wharfie.activity',
          protocolVersion: 1,
          type: 'completed',
          attemptId: startFrame.attemptId,
          sequence: 1,
          result: 'done',
        });
      };
    `,
  };
}

const START = {
  protocol: ACTIVITY_PROTOCOL_NAME,
  protocolVersion: ACTIVITY_PROTOCOL_VERSION,
  type: 'start',
  revisionId: `wrv1_${'A'.repeat(43)}`,
  activityId: ACTIVITY_ID,
  runId: 'run-boot',
  invocationId: 'invocation-boot',
  attemptId: 'attempt-boot',
  fencingToken: 'fence-boot',
  input: {},
  caller: { metadata: {} },
};

afterEach(async () => {
  const { default: worker } = await import(WORKER_IMPORT);
  await worker._clearSandboxCache();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true });
  jest.resetModules();
});

describe('activity worker startup before dispatch', () => {
  it('starts the runner without evaluating the bundle, then runs one attempt on it', async () => {
    const { default: worker } = await import(WORKER_IMPORT);
    const { mark, codeString, entrypointSymbol } = markedBundle();
    const booted = await worker.bootActivityWorker(ACTIVITY_ID, codeString);
    expect(worker._getOwnedSandboxRoots()).toHaveLength(1);
    expect(existsSync(mark)).toBe(false);

    const run = () =>
      worker.runActivityAttemptInSandbox(ACTIVITY_ID, codeString, START, {
        entrypointSymbol,
        booted,
      });
    await expect(run()).resolves.toMatchObject({
      status: 'completed',
      terminal: { result: 'done' },
    });
    expect(readFileSync(mark, 'utf8')).toBe('x');
    // The worker is one-shot. A second attempt cannot inherit it.
    await expect(run()).rejects.toThrow('belongs to one attempt');
    await booted.release();
    expect(worker._getOwnedSandboxRoots()).toEqual([]);
    expect(readFileSync(mark, 'utf8')).toBe('x');
  });

  it('releases an unused worker and its scratch without evaluating the bundle', async () => {
    const { default: worker } = await import(WORKER_IMPORT);
    const { mark, codeString } = markedBundle();
    const booted = await worker.bootActivityWorker(ACTIVITY_ID, codeString);
    await booted.release();
    await booted.release();
    expect(worker._getOwnedSandboxRoots()).toEqual([]);
    expect(existsSync(mark)).toBe(false);
  });

  it('keeps the five-second ready limit for attempts without preboot', async () => {
    const { default: worker } = await import(WORKER_IMPORT);
    const { codeString, entrypointSymbol } = markedBundle();
    const slowBundle = `
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 6000);
      ${codeString}
    `;
    await expect(
      worker.runActivityAttemptInSandbox(ACTIVITY_ID, slowBundle, START, {
        entrypointSymbol,
      }),
    ).rejects.toThrow('did not become ready within 5000ms');
  }, 15_000);

  it('replaces an idle worker that exited before its attempt', async () => {
    const { default: worker } = await import(WORKER_IMPORT);
    const { mark, codeString, entrypointSymbol } = markedBundle();
    const booted = await worker.bootActivityWorker(ACTIVITY_ID, codeString);
    await worker._destroyWorker();
    await expect(
      worker.runActivityAttemptInSandbox(ACTIVITY_ID, codeString, START, {
        entrypointSymbol,
        booted,
      }),
    ).resolves.toMatchObject({ status: 'completed' });
    expect(readFileSync(mark, 'utf8')).toBe('x');
  });

  it('replaces an idle worker between its error and exit events', async () => {
    /** @type {threads.Worker[]} */
    const started = [];
    jest.unstable_mockModule('node:worker_threads', () => ({
      ...threads,
      Worker: class extends threads.Worker {
        constructor(
          /** @type {URL} */ url,
          /** @type {threads.WorkerOptions} */ options,
        ) {
          super(url, options);
          started.push(this);
        }
      },
    }));
    try {
      const { default: worker } = await import(WORKER_IMPORT);
      const { mark, codeString, entrypointSymbol } = markedBundle();
      const booted = await worker.bootActivityWorker(ACTIVITY_ID, codeString);
      // Deliver the uncaught error now, with exit still pending.
      const exit = started[0].terminate();
      started[0].emit('error', new Error('idle worker failed'));
      await expect(
        worker.runActivityAttemptInSandbox(ACTIVITY_ID, codeString, START, {
          entrypointSymbol,
          booted,
        }),
      ).resolves.toMatchObject({ status: 'completed' });
      await exit;
      expect(started).toHaveLength(2);
      expect(readFileSync(mark, 'utf8')).toBe('x');
    } finally {
      jest.unstable_unmockModule('node:worker_threads');
    }
  });

  it('sends no code to a booted worker after its coordinator closes', async () => {
    const { default: worker } = await import(WORKER_IMPORT);
    const { localActivityWorkerGuard } = await import(GUARD_IMPORT);
    const { mark, codeString, entrypointSymbol } = markedBundle();
    const guard = new AbortController();
    await localActivityWorkerGuard.run(guard, async () => {
      const booted = await worker.bootActivityWorker(ACTIVITY_ID, codeString);
      guard.abort(new Error('coordinator closed'));
      await expect(
        worker.runActivityAttemptInSandbox(ACTIVITY_ID, codeString, START, {
          entrypointSymbol,
          booted,
        }),
      ).rejects.toThrow('Activity worker startup failed.');
      await booted.release();
    });
    expect(worker._getOwnedSandboxRoots()).toEqual([]);
    expect(existsSync(mark)).toBe(false);
  });

  it('stops waiting for a silent runner when the host stops', async () => {
    const stop = new AbortController();
    class SilentWorker extends EventEmitter {
      stdout = { resume() {} };
      stderr = { resume() {} };
      constructor() {
        super();
        // Stop only after the caller has begun to wait.
        setTimeout(() => stop.abort(new Error('shutdown')), 20);
      }

      async terminate() {
        this.emit('exit', 0);
      }
    }
    jest.resetModules();
    jest.unstable_mockModule('node:worker_threads', () => ({
      ...threads,
      Worker: SilentWorker,
    }));
    try {
      const { default: worker } = await import(WORKER_IMPORT);
      const { ActivityWorkerStartError } = await import(GUARD_IMPORT);
      await expect(
        worker.bootActivityWorker(ACTIVITY_ID, markedBundle().codeString, {
          signal: stop.signal,
        }),
      ).rejects.toBeInstanceOf(ActivityWorkerStartError);
      expect(worker._getOwnedSandboxRoots()).toEqual([]);
    } finally {
      jest.unstable_unmockModule('node:worker_threads');
    }
  }, 10_000);

  it('stops waiting when the host stops', async () => {
    const { default: worker } = await import(WORKER_IMPORT);
    const { ActivityWorkerStartError } = await import(GUARD_IMPORT);
    const { mark, codeString } = markedBundle();
    const stop = new AbortController();
    const boot = worker.bootActivityWorker(ACTIVITY_ID, codeString, {
      signal: stop.signal,
    });
    stop.abort(new Error('shutdown'));
    await expect(boot).rejects.toBeInstanceOf(ActivityWorkerStartError);
    expect(worker._getOwnedSandboxRoots()).toEqual([]);
    expect(existsSync(mark)).toBe(false);
  });

  it('withholds the bundle from a stalled runner and keeps the owner usable', async () => {
    /** @type {unknown[]} */
    const sent = [];
    class StalledWorker extends EventEmitter {
      stdout = { resume() {} };
      stderr = { resume() {} };
      postMessage(/** @type {unknown} */ message) {
        sent.push(message);
      }

      terminate() {
        return new Promise(() => {});
      }

      unref() {}
    }
    jest.resetModules();
    jest.unstable_mockModule('node:worker_threads', () => ({
      ...threads,
      Worker: StalledWorker,
    }));
    try {
      const { default: worker } = await import(WORKER_IMPORT);
      const { ActivityWorkerStartError, localActivityWorkerGuard } =
        await import(GUARD_IMPORT);
      const guard = new AbortController();
      await expect(
        localActivityWorkerGuard.run(guard, () =>
          worker.bootActivityWorker(ACTIVITY_ID, markedBundle().codeString, {
            bootTimeoutMs: 20,
          }),
        ),
      ).rejects.toBeInstanceOf(ActivityWorkerStartError);
      expect(sent).toEqual([]);
      // An unconfirmed exit closes the owner only if app code might survive it.
      expect(guard.signal.aborted).toBe(false);
      // The runner never learned the scratch path. Unlimited retries must
      // not accumulate an extracted archive per unconfirmed exit.
      expect(worker._getOwnedSandboxRoots()).toEqual([]);
    } finally {
      jest.unstable_unmockModule('node:worker_threads');
    }
  }, 15_000);
});

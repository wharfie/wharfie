/* eslint-env jest */

import { afterEach, describe, expect, it } from '@jest/globals';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import worker from '../../src/core/lib/code-execution/worker.js';
import WharfieFunction from '../../src/core/resources/builds/function.js';
import FunctionResource from '../../src/core/resources/builds/function-resource.js';
import {
  ACTIVITY_PROTOCOL_NAME,
  ACTIVITY_PROTOCOL_VERSION,
} from '../../src/core/runtime/activity-protocol.js';
import {
  createBatchDirectory,
  progress,
  removeBatchDirectories,
} from '../helpers/batch.js';
import {
  cleanupIsolatedAuthoredAppFixtures,
  createIsolatedAuthoredAppFixture,
} from '../helpers/isolated-authored-app.js';

const APP = fileURLToPath(
  new URL('../fixtures/apps/resumable-batch', import.meta.url),
);
/** @type {Array<ReturnType<typeof createIsolatedAuthoredAppFixture>>} */
const fixtures = [];

/**
 * @param {string} root
 * @returns {string[]} - One operation ID per effect.
 */
const effects = (root) =>
  existsSync(path.join(root, 'effects'))
    ? readFileSync(path.join(root, 'effects'), 'utf8').trim().split('\n')
    : [];

afterEach(async () => {
  delete process.env.BATCH_FIXTURE_ROOT;
  await worker._clearSandboxCache();
  cleanupIsolatedAuthoredAppFixtures(fixtures);
  removeBatchDirectories();
});

describe('a resumable batch inside an activity', () => {
  it('recovers after its process is killed between the commit and its record', async () => {
    const root = createBatchDirectory();
    const fixture = createIsolatedAuthoredAppFixture(APP);
    fixtures.push(fixture);
    /** @param {string[]} args */
    const start = (...args) => {
      const child = spawn(
        process.execPath,
        [
          '--input-type=module',
          '--eval',
          "import { main } from './cli.js'; await main(['', '', ...process.argv.slice(1)]);",
          ...args,
        ],
        {
          cwd: fixture.appDir,
          env: {
            ...process.env,
            HOME: fixture.root,
            TMPDIR: fixture.root,
            BATCH_FIXTURE_ROOT: root,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      let output = '';
      let errors = '';
      child.stdout.on('data', (chunk) => (output += chunk));
      child.stderr.on('data', (chunk) => (errors += chunk));
      const closed = once(child, 'close').then(([code, signal]) => ({
        code,
        signal,
        output,
        errors,
      }));
      return { child, closed };
    };

    const killed = start('hold');
    const deadline = Date.now() + 45_000;
    while (effects(root).length === 0) {
      if (killed.child.exitCode !== null || Date.now() > deadline) {
        killed.child.kill('SIGKILL');
        throw new Error(`No effect: ${(await killed.closed).errors}`);
      }
      await delay(20);
    }
    killed.child.kill('SIGKILL');
    expect(await killed.closed).toMatchObject({ signal: 'SIGKILL' });
    expect(effects(root)).toHaveLength(1);

    const resumed = await start().closed;
    expect(resumed).toMatchObject({ code: 0, errors: '' });
    expect(JSON.parse(resumed.output)).toEqual(
      progress('exhausted', {
        visited: 2,
        attempted: 1,
        completed: 2,
        recovered: 1,
      }),
    );
    expect(resumed.output).not.toContain('private');
    expect(new Set(effects(root)).size).toBe(2);
    expect(effects(root)).toHaveLength(2);
  }, 90_000);

  it('runs from a sealed bundle, and a stopped worker frees its queue', async () => {
    const root = createBatchDirectory();
    process.env.BATCH_FIXTURE_ROOT = root;
    const activityId = 'advance-sealed';
    const resource = new FunctionResource({
      name: activityId,
      properties: {
        functionName: activityId,
        entrypoint: { path: path.join(APP, 'activity.js'), export: 'advance' },
        buildTarget: {
          nodeVersion: process.versions.node,
          platform: process.platform,
          architecture: process.arch,
          ...(process.platform === 'linux' ? { libc: 'glibc' } : {}),
        },
      },
    });
    const codeString = await resource.esbuild();
    let attempts = 0;
    /** @param {Record<string, string>} input */
    const attempt = async (input) => {
      const evidence = await WharfieFunction.runPreparedActivityAttempt(
        activityId,
        { codeString },
        {
          protocol: ACTIVITY_PROTOCOL_NAME,
          protocolVersion: ACTIVITY_PROTOCOL_VERSION,
          type: 'start',
          revisionId: `wrv1_${'A'.repeat(43)}`,
          activityId,
          runId: 'run-1',
          invocationId: 'invocation-1',
          attemptId: `attempt-${++attempts}`,
          fencingToken: 'fence-1',
          input,
          caller: { metadata: {} },
        },
      );
      expect(JSON.stringify(evidence)).not.toContain('private');
      return evidence;
    };
    /** @param {Record<string, string>} input */
    const run = async (input) => {
      const evidence = await attempt(input);
      expect(evidence.status).toBe('completed');
      return evidence.terminal.result;
    };

    // The worker is stopped while its callback is unsettled. Ending the thread
    // also ends its lock, so the next attempt in this process can continue.
    await expect(run({ mode: 'stuck' })).resolves.toEqual(
      progress('unsettled', {
        visited: 1,
        attempted: 1,
        uncertain: 1,
        timedOut: 1,
      }),
    );
    await expect(run({})).resolves.toEqual(
      progress('exhausted', { visited: 2, attempted: 2, completed: 2 }),
    );
    await expect(run({})).resolves.toEqual(
      progress('exhausted', { visited: 2, skipped: 2 }),
    );
    expect(effects(root)).toHaveLength(2);

    // A rejected pass is recorded without the application's own error.
    const { reason, ...counts } = progress('exhausted');
    await expect(attempt({ mode: 'broken' })).resolves.toMatchObject({
      status: 'failed',
      terminal: {
        error: {
          code: 'batch-selection-failed',
          name: 'BatchError',
          message: 'The batch could not select its next item.',
          details: counts,
        },
      },
    });
  }, 60_000);
});

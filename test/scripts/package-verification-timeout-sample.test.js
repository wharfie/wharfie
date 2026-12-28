/* eslint-env jest */
/* eslint-disable jsdoc/require-jsdoc */

import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, jest, test } from '@jest/globals';

import { runCommand } from '../../scripts/package-verification.js';
import {
  getCommandFailure,
  startTimeoutSampler,
} from '../../scripts/validation-failure.js';

const describeOnUnix = process.platform === 'win32' ? describe.skip : describe;

/** @type {string[]} */
const roots = [];
afterEach(() => {
  jest.restoreAllMocks();
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

describeOnUnix('a bounded command that times out', () => {
  test('keeps only the stuck command without argv and returns promptly', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'wharfie-timeout-sample-'));
    roots.push(root);
    const samples = path.join(root, 'validation-failures', 'samples');
    const pidPath = path.join(root, 'pid');
    const hang = 'setInterval(() => {}, 1000)';
    const sibling = spawn(process.execPath, ['-e', hang, 'private-sibling'], {
      stdio: 'ignore',
    });
    const started = performance.now();
    let failure;
    try {
      runCommand(
        process.execPath,
        [
          '-e',
          `require('node:fs').writeFileSync(process.argv[1], String(process.pid)); ${hang}`,
          pidPath,
          'private-target',
        ],
        {
          timeoutMs: 12_000,
          killSignal: 'SIGKILL',
          capture: true,
          sampleDirectory: samples,
        },
      );
    } catch (error) {
      failure = error;
    } finally {
      sibling.kill('SIGKILL');
    }
    expect(performance.now() - started).toBeLessThan(20_000);
    expect(failure).toMatchObject({ code: 'ETIMEDOUT' });
    expect(getCommandFailure(failure)).toMatchObject({
      status: null,
      signal: 'SIGKILL',
    });
    const sample = getCommandFailure(failure)?.sample;
    expect(sample).toMatch(/^command-sample-[0-9a-f-]{36}\.txt$/);
    const text = readFileSync(path.join(samples, String(sample)), 'utf8');
    // The stuck child was recorded while it was still alive.
    expect(text.match(/^=== pid \d+$/gm)).toEqual([
      `=== pid ${readFileSync(pidPath, 'utf8')}`,
    ]);
    expect(text).not.toContain('private-sibling');
    expect(text).not.toContain('private-target');
    expect(text).toMatch(/=== pid \d+\n\s*\d+\s+\d+\s+\S+/);
    expect(text).toMatch(
      process.platform === 'linux' ? /-- task \d+/ : /=== sample of pid \d+/,
    );
  }, 60_000);

  test('bounds the wait and hard-kills the group even if the sampler is still asleep', () => {
    const kill = jest.spyOn(process, 'kill');
    const sampler = startTimeoutSampler(30_000);
    const started = performance.now();
    expect(sampler?.settle(process.pid)).toBeUndefined();
    expect(performance.now() - started).toBeLessThan(4_000);
    expect(kill.mock.calls).toEqual([[expect.any(Number), 'SIGKILL']]);
    expect(kill.mock.calls[0][0]).toBeLessThan(-1);
  }, 10_000);

  test('stops the sampler if spawn throws before returning a child result', () => {
    const kill = jest.spyOn(process, 'kill');
    expect(() =>
      runCommand(process.execPath, ['\0'], {
        timeoutMs: 12_000,
        killSignal: 'SIGKILL',
      }),
    ).toThrow(expect.objectContaining({ code: 'ERR_INVALID_ARG_VALUE' }));
    expect(kill.mock.calls).toEqual([[expect.any(Number), 'SIGKILL']]);
    expect(kill.mock.calls[0][0]).toBeLessThan(-1);
  });

  test('a command that finishes in time leaves no sample', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'wharfie-timeout-sample-'));
    roots.push(root);
    const samples = path.join(root, 'validation-failures', 'samples');
    runCommand(process.execPath, ['-e', ''], {
      timeoutMs: 12_000,
      killSignal: 'SIGKILL',
      sampleDirectory: samples,
    });
    expect(existsSync(samples)).toBe(false);
    expect(readdirSync(root)).toEqual([]);
  }, 30_000);
});

/* eslint-env jest */
/* eslint-disable jsdoc/require-jsdoc */

import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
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
    const childPidPath = path.join(root, 'child-pid');
    const hang = 'setTimeout(() => {}, 30_000)';
    // The descendant exits at EOF when the target dies. On Linux the process
    // title also exercises the task name, which can contain private argv.
    const target = `
      const { writeFileSync } = require('node:fs');
      const child = require('node:child_process').spawn(
        process.execPath, ['-e', 'process.stdin.resume()', 'private-descendant'],
        { stdio: ['pipe', 'ignore', 'ignore'] },
      );
      writeFileSync(process.argv[2], String(child.pid));
      writeFileSync(process.argv[1], String(process.pid));
      process.title = 'private-target';
      new (require('node:worker_threads').Worker)('${hang}', {
        eval: true, name: process.argv[4],
      });
      ${hang}`;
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
          target,
          pidPath,
          childPidPath,
          'private-target',
          'private-worker',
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
    expect(text).not.toContain('private-worker');
    expect(text).not.toContain('private-descendant');
    expect(text).toMatch(
      new RegExp(
        `^\\s*${readFileSync(childPidPath, 'utf8')}\\s+${readFileSync(pidPath, 'utf8')}\\s`,
        'm',
      ),
    );
    expect(text).toMatch(/=== pid \d+\n\s*\d+\s+\d+\s+\S+/);
    expect(text).toMatch(
      process.platform === 'linux'
        ? /-- task \d+/
        : /=== sample of pid \d+\n +\d+ Thread_\d+\n.*\[0x[0-9a-f]{1,16}(?:,0x[0-9a-f]{1,16}){0,15}(?:,\.\.\.)?\]/i,
    );
  }, 60_000);

  test('keeps macOS stack addresses without raw titles, thread names or injected lines', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'wharfie-timeout-sample-'));
    roots.push(root);
    const directory = path.join(root, 'validation-failures', 'samples');
    const sampler = startTimeoutSampler(60_000, {
      directory,
      stagingParent: root,
    });
    const staging = path.join(root, readdirSync(root)[0]);
    const file = path.join(staging, '42');
    writeFileSync(file, 'state\n');
    writeFileSync(
      `${file}.stack`,
      [
        'Process: npm run private-title',
        'Call graph:',
        '    10 Thread_123   DispatchQueue_1: private-queue',
        '    + 10 uv_run  (in node) + 408  [0x1234]',
        '    10 Thread_456: private-argument',
        'private-continuation',
        '',
        '      10 private-symbol  (in private-image) + 8  [0x5678]',
        '        10 kevent  (in libsystem_kernel.dylib) + 8  [0x9abc]',
        'Binary Images:',
        '/private/path',
      ].join('\n'),
    );
    writeFileSync(`${file}.done`, '');
    const sample = sampler?.settle(42);
    expect(readFileSync(path.join(directory, String(sample)), 'utf8')).toBe(
      [
        'state',
        '=== sample of pid 42',
        '    10 Thread_123',
        '    + 10 uv_run [0x1234]',
        '    10 Thread_456',
        '      10 [0x5678]',
        '        10 kevent [0x9abc]',
        '',
      ].join('\n'),
    );
    expect(existsSync(staging)).toBe(false);
  });

  test('keeps macOS frames that merge several addresses and drops malformed lists', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'wharfie-timeout-sample-'));
    roots.push(root);
    const directory = path.join(root, 'validation-failures', 'samples');
    const sampler = startTimeoutSampler(60_000, {
      directory,
      stagingParent: root,
    });
    const staging = path.join(root, readdirSync(root)[0]);
    const file = path.join(staging, '42');
    const many = Array.from(
      { length: 40 },
      (_, index) => `0x${(0x104a00000 + index * 4).toString(16)}`,
    );
    const merged = '(in libsystem_kernel.dylib) + 8,4';
    writeFileSync(file, 'state\n');
    writeFileSync(
      `${file}.stack`,
      [
        'Analysis of sampling node (pid 42) every 1 millisecond',
        'Process:         node [42]',
        'Path:            /private/bin/node',
        '',
        'Call graph:',
        '    1702 Thread_8812345   DispatchQueue_1: com.apple.main-thread  (serial)',
        '    + 1702 start  (in dyld) + 6992  [0x195e1ab98]',
        '    +   1702 private::Run(char const*)  (in node) + 408,392  [0x1049ffbb8,0x1049ffba8]',
        '    +     1700 uv__io_poll  (in node) + 1004,960,...  [0x104a1c3ec,0x104a1c3c0,...]',
        `    +     ! 1700 kevent  ${merged}  [0x19636f760,0x19636f75c]`,
        `    +     1 read  ${merged}  [0xF,0x0123456789abcdef]`,
        `    +     2 private_many  (in node) + 0,4,...  [${many.join(',')}]`,
        `    +     3 read  ${merged}  [${many.join(',')},private-address]`,
        `    +     3 read  ${merged}  [0x1,private-address]`,
        `    +     3 read  ${merged}  [0x1,/private/file.js]`,
        `    +     3 read  ${merged}  [0x1,0x12345678901234567]`,
        `    +     3 read  ${merged}  [0x1,0xprivate]`,
        `    +     3 read  ${merged}  [0x1, 0x2]`,
        `    +     3 read  ${merged}  [0x1,,0x2]`,
        `    +     3 read  ${merged}  [0x1,]`,
        `    +     3 read  ${merged}  [0x1,..]`,
        `    +     3 read  ${merged}  [0x1,...,0x2]`,
        `    +     3 read  ${merged}  [...]`,
        `    +     3 read  ${merged}  []`,
        `    +     3 read  ${merged}  [0x1,0x2`,
        `    +     3 read  ${merged}  [0x1,0x2] private-suffix`,
        '    +     private_uncounted  (in node) + 8,4  [0x1,0x2]',
        '',
        'Total number in stack (recursive counted multiple, when >=5):',
        '        5 private_total  (in node) + 8,4  [0x3,0x4]',
        'Binary Images:',
        '       0x1048f0000 -        0x108000000 +node (0) /private/bin/node',
      ].join('\n'),
    );
    writeFileSync(`${file}.done`, '');
    const sample = sampler?.settle(42);
    const text = readFileSync(path.join(directory, String(sample)), 'utf8');
    expect(text).toBe(
      [
        'state',
        '=== sample of pid 42',
        '    1702 Thread_8812345',
        '    + 1702 [0x195e1ab98]',
        '    +   1702 [0x1049ffbb8,0x1049ffba8]',
        '    +     1700 [0x104a1c3ec,0x104a1c3c0,...]',
        '    +     ! 1700 [0x19636f760,0x19636f75c]',
        '    +     1 [0xF,0x0123456789abcdef]',
        `    +     2 [${many.slice(0, 16).join(',')},...]`,
        '',
      ].join('\n'),
    );
    expect(text).not.toMatch(/private|dylib|node/);
  });

  test('keeps a late stack and ignores another PID’s completion marker', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'wharfie-timeout-sample-'));
    roots.push(root);
    const directory = path.join(root, 'validation-failures', 'samples');
    // The real sampler stays asleep while a temporary writer simulates a
    // stack arriving after the target has already timed out.
    const sampler = startTimeoutSampler(60_000, {
      directory,
      stagingParent: root,
    });
    const staging = path.join(root, readdirSync(root)[0]);
    const file = path.join(staging, '42');
    writeFileSync(file, 'state\n');
    writeFileSync(path.join(staging, '43.done'), '');
    spawn(
      '/bin/sh',
      ['-c', 'sleep 2; echo stack >> "$1"; : > "$1.done"', 'writer', file],
      { stdio: 'ignore' },
    );
    const sample = sampler?.settle(42);
    expect(readFileSync(path.join(directory, String(sample)), 'utf8')).toBe(
      'state\nstack\n',
    );
    expect(existsSync(staging)).toBe(false);
  }, 10_000);

  test('bounds the wait and hard-kills the group even if the sampler is still asleep', () => {
    const kill = jest.spyOn(process, 'kill');
    const sampler = startTimeoutSampler(30_000);
    const started = performance.now();
    expect(sampler?.settle(process.pid)).toBeUndefined();
    expect(sampler?.settle(process.pid)).toBeUndefined();
    expect(performance.now() - started).toBeLessThan(4_000);
    expect(kill.mock.calls).toEqual([[expect.any(Number), 'SIGKILL']]);
    expect(kill.mock.calls[0][0]).toBeLessThan(-1);
  }, 10_000);

  test('cleans up the sampler even if the destination is unavailable', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'wharfie-timeout-sample-'));
    roots.push(root);
    const kill = jest.spyOn(process, 'kill');
    const sampler = startTimeoutSampler(60_000, {
      directory: path.join(root, 'blocked', 'samples'),
      stagingParent: root,
    });
    const staging = path.join(root, readdirSync(root)[0]);
    writeFileSync(path.join(staging, '42'), 'state');
    writeFileSync(path.join(staging, '42.done'), '');
    writeFileSync(path.join(root, 'blocked'), 'keep');
    expect(sampler?.settle(42)).toBeUndefined();
    expect(kill.mock.calls).toEqual([[expect.any(Number), 'SIGKILL']]);
    expect(kill.mock.calls[0][0]).toBeLessThan(-1);
    expect(readdirSync(root)).toEqual(['blocked']);
  });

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

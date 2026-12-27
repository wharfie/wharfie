import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  copyFileSync,
  mkdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { program, scratch } from './host.mjs';

test('a relocated Rust package resumes with its first observation intact', async (t) => {
  const root = scratch(t);
  const source = path.join(root, 'source');
  mkdirSync(source);
  copyFileSync(
    program('steady-file-rs', 'release'),
    path.join(source, 'program'),
  );
  writeFileSync(
    path.join(source, 'wharfie.app.json'),
    execFileSync(program('steady-file-manifest', 'release')),
  );
  const receipt = JSON.parse(
    execFileSync(
      process.execPath,
      [
        path.resolve(import.meta.dirname, '../../../bin/wharfie'),
        'app',
        'package',
        source,
        '--output-dir',
        path.join(root, 'dist'),
        '--json',
      ],
      { cwd: root, encoding: 'utf8', timeout: 90_000, killSignal: 'SIGKILL' },
    ),
  );
  const app = path.join(root, 'file check');
  renameSync(receipt.artifacts[0].path, app);
  rmSync(source, { recursive: true });

  const options = {
    cwd: root,
    env: {
      HOME: root,
      PATH: '',
      TMPDIR: root,
      WHARFIE_DATA_ROOT: path.join(root, 'state'),
    },
    timeout: 90_000,
    killSignal: 'SIGKILL',
  };
  const file = path.join(root, 'a file');
  writeFileSync(file, 'before');
  const local = JSON.parse(execFileSync(app, ['a file'], options));
  assert.equal(local.stable, true);
  assert.equal(local.path, file);

  // Let the mapper resolve a relative path. Release the foreground host only
  // after capture has committed, then change the file while no host is alive.
  const args = ['wharfie', 'run', '--name', 'check', '--', 'a file'];
  const first = spawn(app, args, options);
  let output = '';
  for (const stream of [first.stdout, first.stderr]) {
    stream.setEncoding('utf8').on('data', (chunk) => {
      output += chunk;
      if (!first.killed && output.includes('durable timer')) {
        first.kill('SIGTERM');
      }
    });
  }
  assert.deepEqual(await once(first, 'close'), [143, null], output);
  const { items } = JSON.parse(
    execFileSync(app, ['wharfie', 'list', '--json'], options),
  );
  assert.equal(items.length, 1);
  const id = ['--run-id', items[0].runId, '--json'];
  const inspect = () =>
    JSON.parse(execFileSync(app, ['wharfie', 'inspect', ...id], options));
  const paused = inspect();
  assert.equal(paused.workflowCursor.disposition, 'TIMER_WAITING');
  assert.equal(paused.attempts.length, 1);

  writeFileSync(file, 'changed');
  execFileSync(app, args, options);
  rmSync(file);
  execFileSync(app, args, options);

  const history = inspect();
  assert.equal(history.run.status, 'COMPLETED');
  assert.equal(history.timers.length, 1);
  assert.equal(history.timers[0].timerId, paused.timers[0].timerId);
  assert.equal(history.timers[0].dueAt, paused.timers[0].dueAt);
  assert.equal(history.timers[0].status, 'FIRED');
  assert.equal(history.attempts.length, 2);
  // Inspection orders attempts by ID, not by step.
  const [baseline] = paused.attempts;
  assert.deepEqual(
    history.attempts.find((a) => a.attemptId === baseline.attemptId),
    baseline,
  );
  const { terminal } = JSON.parse(
    execFileSync(
      app,
      ['wharfie', 'output', ...id, '--confirm-sensitive-output'],
      options,
    ),
  );
  assert.equal(terminal.result.stable, false);
  assert.deepEqual(terminal.result.baseline, local.baseline);
  assert.equal(terminal.result.current.bytes, 7);
});

import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import * as activities from '../../../examples/steady-file/activities.js';
import { toDurableInput } from '../../../examples/steady-file/cli.js';
import steadyFile from '../../../examples/steady-file/wharfie.app.js';
import { validateAppManifest } from '../../../src/core/runtime/app-manifest.js';
import { getHostBuildTarget } from '../../../src/core/runtime/host-build-target.js';
import {
  attempt,
  launch,
  parseStrict,
  program,
  scratch,
  startFrame,
} from './host.mjs';

const APP = 'steady-file-rs';
const JS_CLI = path.resolve(
  import.meta.dirname,
  '../../../examples/steady-file/local.js',
);

/**
 * Run a CLI as a person would, with no mode variable.
 * @param {string} command - Executable.
 * @param {string[]} args - Arguments.
 * @param {string} cwd - Working directory.
 * @param {NodeJS.ProcessEnv} [env] - Additional environment.
 * @returns {{status: number | null, stdout: string, stderr: string}} - Result.
 */
function run(command, args, cwd, env = {}) {
  const { status, stdout, stderr } = spawnSync(command, args, {
    cwd,
    env: { ...process.env, ...env },
    encoding: 'utf8',
  });
  return { status, stdout, stderr };
}

/**
 * @param {string} activityId - Activity of the example.
 * @param {unknown} input - Its input.
 * @param {string} [name] - Executable.
 * @returns {Promise<any>} - Result of a completed attempt.
 */
async function invoke(activityId, input, name = APP) {
  const { terminal } = await attempt(name, startFrame(activityId, input));
  assert.equal(terminal.type, 'completed', JSON.stringify(terminal));
  return terminal.result;
}

test('the CLI prints what the JavaScript example prints', (t) => {
  const cwd = scratch(t);
  writeFileSync(path.join(cwd, 'a file'), 'x'.repeat(200_000));
  writeFileSync(path.join(cwd, 'é'), '');
  for (const file of ['a file', './é', path.join(cwd, 'a file')]) {
    const rust = run(program(APP), [file], cwd);
    assert.deepEqual(rust, run(process.execPath, [JS_CLI, file], cwd));
    assert.equal(rust.status, 0);
    assert.equal(JSON.parse(rust.stdout).stable, true);
  }
});

test('the CLI keeps `..`, which a symbolic link can redirect', async (t) => {
  const cwd = scratch(t);
  mkdirSync(path.join(cwd, 'real/directory'), { recursive: true });
  symlinkSync('real/directory', path.join(cwd, 'link'));
  writeFileSync(path.join(cwd, 'real/file'), 'the file that this names');
  writeFileSync(path.join(cwd, 'file'), 'another file');
  const { status, stdout } = run(program(APP), ['link/../file'], cwd);
  assert.equal(status, 0);
  const { path: observed, current } = JSON.parse(stdout);
  assert.equal(observed, `${cwd}/link/../file`);
  const { sha256 } = await activities.capture({ path: `${cwd}/real/file` });
  assert.equal(current.sha256, sha256);
});

test('the CLI exits 2 when the file changed', async (t) => {
  const file = path.join(scratch(t), 'growing');
  writeFileSync(file, 'x');
  // Keep appending from another process, whatever delays this one. The CLI
  // watches for only 250 ms, so a busy machine may still need another try.
  const append = 'while printf x >> "$0"; do sleep 0.02; done';
  const writer = spawn('/bin/sh', ['-c', append, file]);
  let status, stdout;
  try {
    for (let tries = 0; !status && tries < 20; tries += 1) {
      ({ status, stdout } = await launch(APP, [file]).exited);
    }
  } finally {
    writer.kill();
    await once(writer, 'exit');
  }
  assert.equal(status, 2);
  assert.equal(JSON.parse(String(stdout)).stable, false);
});

test('the CLI reports help, usage and read errors', (t) => {
  const cwd = scratch(t);
  const usage = 'Usage: steady-file-rs <file>\n';
  for (const flag of ['-h', '--help']) {
    assert.deepEqual(run(program(APP), [flag], cwd), {
      status: 0,
      stdout: usage,
      stderr: '',
    });
  }
  for (const args of [[], [''], ['a', 'b']]) {
    assert.deepEqual(run(program(APP), args, cwd), {
      status: 1,
      stdout: '',
      stderr: usage,
    });
  }
  const missing = run(program(APP), ['private-name'], cwd);
  assert.equal(missing.status, 1);
  assert.equal(missing.stderr, 'Could not read the file: entity not found.\n');
});

test('the mapper makes the same input as the JavaScript example', (t) => {
  const cwd = scratch(t);
  const previous = process.cwd();
  process.chdir(cwd);
  t.after(() => process.chdir(previous));
  const map = { WHARFIE_NATIVE_MODE: 'map' };
  for (const file of ['missing', './a b', '/x/é', '-v']) {
    const { status, stdout } = run(program(APP), [file], cwd, map);
    assert.equal(status, 0);
    assert.deepEqual(parseStrict(Buffer.from(stdout)), toDurableInput([file]));
  }
  for (const args of [[], [''], ['--help'], ['a', 'b']]) {
    assert.throws(() => toDurableInput(args));
    const { status, stdout, stderr } = run(program(APP), args, cwd, map);
    assert.equal(status, 1);
    assert.equal(stdout, '');
    assert.equal(stderr, 'Usage: steady-file-rs <file>\n');
  }
});

test('capture and verify agree with the JavaScript activities', async (t) => {
  const file = path.join(scratch(t), 'artifact');
  writeFileSync(file, 'x'.repeat(70_000));
  const baseline = await invoke('capture', { path: file });
  assert.deepEqual(baseline, await activities.capture({ path: file }));
  const stable = await invoke('verify', baseline);
  assert.equal(stable.stable, true);
  assert.deepEqual(stable, await activities.verify(baseline));

  // The same length, so only the content differs.
  writeFileSync(file, 'y'.repeat(70_000));
  const changed = await invoke('verify', baseline);
  assert.equal(changed.stable, false);
  assert.deepEqual(changed, await activities.verify(baseline));

  const unstable = { ...(await activities.capture({ path: file })) };
  unstable.readStable = false;
  assert.equal((await invoke('verify', unstable)).stable, false);
});

test('the activities refuse other inputs and special files', async (t) => {
  const directory = scratch(t);
  const file = path.join(directory, 'artifact');
  const fifo = path.join(directory, 'fifo');
  const folder = path.join(directory, 'folder');
  writeFileSync(file, 'x');
  mkdirSync(folder);
  execFileSync('mkfifo', [fifo]);
  const baseline = await activities.capture({ path: file });
  for (const [activity, input, code] of [
    ['capture', { path: 'relative' }, 'invalid-path'],
    ['capture', { path: path.join(directory, 'gone') }, 'file-read-failed'],
    ['capture', { path: folder }, 'invalid-file'],
    ['capture', { path: fifo }, 'invalid-file'],
    ['capture', { path: file, extra: 1 }, 'invalid-input'],
    ['verify', { path: file }, 'invalid-input'],
    ['verify', { ...baseline, bytes: 0.5 }, 'invalid-input'],
    ['verify', { ...baseline, sha256: 'A'.repeat(64) }, 'invalid-digest'],
  ]) {
    const start = startFrame(/** @type {string} */ (activity), input);
    const { terminal } = await attempt(APP, start);
    assert.equal(terminal.type, 'failed');
    assert.equal(terminal.error.code, code);
    assert.ok(!JSON.stringify(terminal).includes(directory));
  }
});

test('a JavaScript capture can feed the read-only verifier', async (t) => {
  const file = path.join(scratch(t), 'artifact');
  writeFileSync(file, 'contents');
  const captured = await activities.capture({ path: file });
  for (const input of [captured, { path: file, sha256: captured.sha256 }]) {
    const result = await invoke('verify-digest', input, 'verify-digest');
    assert.deepEqual(result, { matches: true, bytes: 8 });
  }
  appendFileSync(file, '!');
  const result = await invoke('verify-digest', captured, 'verify-digest');
  assert.deepEqual(result, { matches: false, bytes: 9 });
});

test('the generated manifest describes the same workflow', () => {
  const text = execFileSync(program('steady-file-manifest'));
  const manifest = parseStrict(text);
  const { nodeVersion, ...target } = getHostBuildTarget();
  const native = { kind: 'native', path: './program' };
  assert.deepEqual(manifest, {
    kind: 'wharfie.native-app',
    schemaVersion: 1,
    app: { id: 'steady-file-rs' },
    target,
    cli: { entrypoint: native, durable: { workflow: 'verify-stable' } },
    activities: {
      capture: { entrypoint: native },
      verify: { entrypoint: native },
    },
    workflows: steadyFile.workflows,
  });
  // Everything that the two manifest formats share must be valid.
  const entrypoint = { kind: 'node', path: 'program.js', export: 'main' };
  validateAppManifest({
    schemaVersion: 4,
    app: manifest.app,
    targets: [{ nodeVersion, ...target }],
    cli: { entrypoint, durable: { ...manifest.cli.durable, export: 'map' } },
    activities: { capture: { entrypoint }, verify: { entrypoint } },
    workflows: manifest.workflows,
  });
});

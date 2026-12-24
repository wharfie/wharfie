import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';

import {
  createPackageTarball,
  NPM_COMMAND,
  runCommand,
} from './package-verification.js';

// Exercise the installed bin and the generated manifests, not checkout imports.
const packed = createPackageTarball();
try {
  const root = realpathSync(mkdtempSync(path.join(packed.directory, 'proof-')));
  const cwd = path.join(root, 'consumer');
  mkdirSync(cwd);
  const env = {
    HOME: root,
    TMPDIR: root,
    WHARFIE_DATA_ROOT: path.join(root, 'data'),
    PATH: process.env.PATH,
  };
  const command = {
    cwd,
    env,
    capture: true,
    timeoutMs: 240_000,
    killSignal: /** @type {const} */ ('SIGKILL'),
  };
  writeFileSync(
    path.join(cwd, 'package.json'),
    JSON.stringify({ name: 'label-maker', type: 'module', bin: 'cli.ts' }),
  );
  writeFileSync(
    path.join(cwd, 'cli.ts'),
    `if (process.env.INIT_PROBE) throw new Error('init imported the CLI');
export function toDurableInput(args: readonly string[]) {
  return { name: args.join(' ') };
}
export function makeLabel(input: { name: string }) {
  return 'Label: ' + input.name;
}
export function main(argv = process.argv) {
  process.stdout.write(makeLabel(toDurableInput(argv.slice(2))) + '\\n');
}
if (import.meta.main) main();
`,
  );
  // The same guarded module must work as the npm bin and run once packaged.
  assert.equal(
    runCommand(process.execPath, ['cli.ts', 'Ada'], command).stdout,
    'Label: Ada\n',
  );
  runCommand(
    NPM_COMMAND,
    [
      'install',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      '--save-dev',
      packed.tarballPath,
    ],
    command,
  );
  const cli = path.join(cwd, 'node_modules', '.bin', 'wharfie');
  assert.ok(realpathSync(cli).startsWith(`${cwd}${path.sep}`));
  const manifest = path.join(cwd, 'wharfie.app.js');
  const binaries = [];
  for (const durable of [false, true]) {
    const init = [
      'app',
      'init',
      ...(durable ? ['--durable', 'makeLabel'] : []),
    ];
    const probe = { ...command, env: { ...env, INIT_PROBE: '1' } };
    const preview = runCommand(cli, [...init, '--print'], probe);
    if (durable) renameSync(manifest, path.join(root, 'original.js'));
    runCommand(cli, init, probe);
    assert.equal(readFileSync(manifest, 'utf8'), preview.stdout);
    const app = JSON.parse(
      runCommand(cli, ['app', 'manifest', '.'], command).stdout,
    );
    assert.equal(app.cli.entrypoint.path, 'cli.ts');
    assert.equal(app.cli.durable?.workflow, durable ? 'task' : undefined);
    const packaged = runCommand(
      cli,
      ['app', 'package', '.', '--json'],
      command,
    );
    assert.doesNotMatch(packaged.stderr, /empty-import-meta/u);
    const receipt = JSON.parse(packaged.stdout);
    const binary = path.join(root, durable ? 'durable' : 'plain');
    renameSync(receipt.artifacts[0].path, binary);
    binaries.push(binary);
  }

  renameSync(cwd, path.join(root, 'hidden-builder'));
  const run = {
    ...command,
    cwd: root,
    env: { ...env, PATH: '' },
    timeoutMs: 60_000,
  };
  for (const binary of binaries) {
    const ordinary = runCommand(binary, ['--name', 'Ada Lovelace'], run);
    assert.equal(ordinary.stdout, 'Label: --name Ada Lovelace\n');
  }
  const args = ['wharfie', 'run', '--name', 'first-run', '--', 'Ada'];
  const first = runCommand(binaries[1], args, run);
  assert.match(first.stdout, /task — committed/u);
  assert.match(first.stdout, /Label: Ada/u);
  const replay = runCommand(binaries[1], args, run);
  assert.match(replay.stdout, /task — retained; not run again/u);
  assert.match(replay.stdout, /Label: Ada/u);
  process.stdout.write(
    'Verified installed app init, both relocated CLIs and named workflow replay.\n',
  );
} finally {
  packed.cleanup();
}

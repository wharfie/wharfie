import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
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
  const entry = path.join(cwd, 'cli.ts');
  const source = `import { readFileSync } from 'node:fs';
if (process.env.INIT_PROBE) throw new Error('init imported the CLI');
export function toDurableInput(args: readonly string[]) {
  return { name: args.join(' ') };
}
export function makeLabel(input: { name: string }) {
  return 'Label: ' + input.name;
}
export function main(argv = process.argv) {
  if (argv[2] === '--stdin') {
    process.stdout.write('stdin: ' + readFileSync(0, 'utf8'));
    return;
  }
  process.stdout.write(makeLabel(toDurableInput(argv.slice(2))) + '\\n');
}
`;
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
  writeFileSync(
    entry,
    `${source}if (import.meta.url.endsWith(process.argv[1])) main();\n`,
  );
  assert.throws(() => runCommand(cli, ['app', 'init'], command), /extra time/u);
  const urlGuard = `import { pathToFileURL } from 'node:url';
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();`;
  const examples = [
    { name: 'plain', durable: false, guard: urlGuard },
    { name: 'durable', durable: true, guard: 'if (import.meta.main) main();' },
    { name: 'durable-url', durable: true, guard: urlGuard },
  ];
  for (const { name, durable, guard } of examples) {
    writeFileSync(entry, `${source}${guard}\n`);
    assert.equal(
      runCommand(process.execPath, ['cli.ts', 'Ada'], command).stdout,
      'Label: Ada\n',
    );
    const init = [
      'app',
      'init',
      ...(durable ? ['--durable', 'makeLabel'] : []),
    ];
    const probe = { ...command, env: { ...env, INIT_PROBE: '1' } };
    const preview = runCommand(cli, [...init, '--print'], probe);
    if (durable) renameSync(manifest, path.join(root, `before-${name}.js`));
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
    renameSync(receipt.artifacts[0].path, path.join(root, name));
  }

  renameSync(cwd, path.join(root, 'hidden-builder'));
  const run = {
    ...command,
    cwd: root,
    env: { ...env, PATH: '' },
    timeoutMs: 60_000,
  };
  for (const { name, durable } of examples) {
    const binary = path.join(root, name);
    for (const launcher of [binary, `./${name}`, name]) {
      const ordinary = runCommand(launcher, ['--name', 'Ada Lovelace'], {
        ...run,
        env: { ...run.env, PATH: launcher === name ? root : '' },
      });
      assert.equal(ordinary.stdout, 'Label: --name Ada Lovelace\n', launcher);
    }
    const piped = spawnSync(binary, ['--stdin'], {
      cwd: root,
      env: run.env,
      input: 'Zoë €\n',
      encoding: 'utf8',
      timeout: run.timeoutMs,
      killSignal: run.killSignal,
    });
    assert.equal(piped.status, 0, piped.stderr);
    assert.equal(piped.stdout, 'stdin: Zoë €\n');
    if (!durable) continue;
    // A real activity worker may import the entry with no process.argv[1].
    // Use a fresh name so each revision must execute before it can replay.
    const args = ['wharfie', 'run', '--name', `first-${name}`, '--', 'Ada'];
    const first = runCommand(binary, args, run);
    assert.match(first.stdout, /task — committed/u);
    assert.match(first.stdout, /Label: Ada/u);
    const replay = runCommand(binary, args, run);
    assert.match(replay.stdout, /task — retained; not run again/u);
    assert.match(replay.stdout, /Label: Ada/u);
  }
  process.stdout.write(
    'Verified installed app init, relocated CLIs and named workflow replay with both startup guards.\n',
  );
} finally {
  packed.cleanup();
}

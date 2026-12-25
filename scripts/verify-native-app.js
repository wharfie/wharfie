import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';

import {
  createPackageTarball,
  NPM_COMMAND,
  REPO_ROOT,
  runCommand,
} from './package-verification.js';

const PROGRAM_SOURCE = path.join(
  REPO_ROOT,
  'test/fixtures/apps/native-program/program.c',
);
// The CLI, mapping and Node activities need no transport. Native activities
// join this proof as soon as the module that speaks their protocol is present.
const NATIVE_ACTIVITIES = existsSync(
  path.join(REPO_ROOT, 'src/core/lib/code-execution/native-activity.js'),
);
const target = {
  platform: process.platform,
  architecture: process.arch,
  ...(process.platform === 'linux' ? { libc: 'glibc' } : {}),
};

/**
 * @param {string} name - Executable inside the application.
 * @returns {{entrypoint: {kind: string, path: string}}} - Native definition.
 */
function native(name) {
  return { entrypoint: { kind: 'native', path: `./bin/${name}` } };
}

// Exercise the installed bin and a relocated executable, not checkout imports.
const packed = createPackageTarball();
try {
  const root = realpathSync(mkdtempSync(path.join(packed.directory, 'proof-')));
  const app = path.join(root, 'builder');
  mkdirSync(path.join(app, 'bin'), { recursive: true });
  const env = {
    HOME: root,
    TMPDIR: root,
    WHARFIE_DATA_ROOT: path.join(root, 'data'),
    PATH: process.env.PATH,
  };
  const command = {
    cwd: app,
    env,
    capture: true,
    timeoutMs: 240_000,
    killSignal: /** @type {const} */ ('SIGKILL'),
  };
  for (const variant of ['one', 'two']) {
    runCommand(
      'cc',
      [
        '-O1',
        `-DVARIANT="${variant}"`,
        '-o',
        path.join(app, 'bin', variant),
        PROGRAM_SOURCE,
      ],
      command,
    );
  }
  writeFileSync(
    path.join(app, 'finish.ts'),
    `import { label } from './label.ts';
export const finish = async (input: unknown) => ({ label, input });
`,
  );
  writeFileSync(
    path.join(app, 'label.ts'),
    "export const label: string = 'finished';\n",
  );
  const steps = [
    ...(NATIVE_ACTIVITIES ? ['first', 'second'] : []),
    'finish',
  ].map((activity, index, names) => ({
    id: activity,
    kind: 'activity',
    activity,
    input:
      index === 0
        ? { kind: 'workflow-input' }
        : { kind: 'step-output', step: names[index - 1] },
  }));
  writeFileSync(
    path.join(app, 'wharfie.app.json'),
    JSON.stringify({
      kind: 'wharfie.native-app',
      schemaVersion: 1,
      app: { id: 'native-proof' },
      target,
      cli: { ...native('one'), durable: { workflow: 'proof' } },
      activities: {
        ...(NATIVE_ACTIVITIES
          ? { first: native('one'), second: native('two') }
          : {}),
        finish: {
          entrypoint: { kind: 'node', path: './finish.ts', export: 'finish' },
        },
      },
      workflows: { proof: { steps } },
    }),
  );

  // Install the builder beside the application, which has no package.json.
  const tools = path.join(root, 'tools');
  mkdirSync(tools);
  writeFileSync(path.join(tools, 'package.json'), '{"private":true}');
  runCommand(
    NPM_COMMAND,
    [
      'install',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      packed.tarballPath,
    ],
    { ...command, cwd: tools },
  );
  const cli = path.join(tools, 'node_modules', '.bin', 'wharfie');
  const files = readdirSync(app).sort();
  const manifest = JSON.parse(
    runCommand(cli, ['app', 'manifest', '.'], command).stdout,
  );
  assert.equal(manifest.schemaVersion, 4);
  const receipt = JSON.parse(
    runCommand(
      cli,
      ['app', 'package', '.', '--output-dir', path.join(root, 'out'), '--json'],
      command,
    ).stdout,
  );
  assert.equal(receipt.artifactCount, 1);
  assert.deepEqual(readdirSync(app).sort(), files);

  const recipient = path.join(root, 'recipient folder');
  const temporary = path.join(recipient, 'tmp');
  mkdirSync(temporary, { recursive: true });
  const executable = path.join(recipient, 'native-proof');
  renameSync(receipt.artifacts[0].path, executable);
  renameSync(app, path.join(root, 'hidden-builder'));
  renameSync(tools, path.join(root, 'hidden-tools'));

  const run = {
    ...command,
    cwd: recipient,
    env: { ...env, TMPDIR: temporary, PATH: '' },
    timeoutMs: 60_000,
  };
  const args = ['two words', '', 'λ', '--', '--help'];
  assert.deepEqual(JSON.parse(runCommand(executable, args, run).stdout), {
    variant: 'one',
    args,
    cwd: recipient,
    mode: null,
  });
  const options = { cwd: recipient, env: run.env, timeout: 60_000 };
  const input = Buffer.from([0, 255, 10, 1]);
  const copied = spawnSync(executable, ['cat'], { ...options, input });
  assert.ok(copied.stdout.equals(input));
  assert.equal(copied.stderr.toString(), 'done\n');
  assert.equal(spawnSync(executable, ['exit', '7'], options).status, 7);
  assert.equal(
    spawnSync(executable, ['raise', '15'], options).signal,
    'SIGTERM',
  );

  const durable = ['wharfie', 'run', '--name', 'first', '--', 'Ada'];
  const first = runCommand(executable, durable, run);
  assert.match(first.stdout, /finish — committed/u);
  assert.match(first.stdout, /"label":"finished"/u);
  assert.match(
    first.stdout,
    NATIVE_ACTIVITIES
      ? /"activity":"second","variant":"two"/u
      : /"args":\["Ada"\].*"mode":"map"/u,
  );
  const replay = runCommand(executable, durable, run);
  assert.match(replay.stdout, /finish — retained; not run again/u);

  const refused = spawnSync(
    executable,
    ['wharfie', 'run', '--name', 'refused', '--', 'map-usage'],
    { ...options, encoding: 'utf8' },
  );
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /usage: program <name>/u);
  const list = runCommand(executable, ['wharfie', 'list', '--json'], run);
  assert.equal(JSON.parse(list.stdout).items.length, 1);
  assert.deepEqual(
    readdirSync(temporary, { recursive: true })
      .map(String)
      .filter((name) => name.includes('wharfie-native-')),
    [],
  );
  process.stdout.write(
    `Verified a relocated native application: CLI, durable mapping, ${
      NATIVE_ACTIVITIES ? 'two native programs and a' : 'and a'
    } Node activity.${NATIVE_ACTIVITIES ? '' : ' Native activities were not checked because native-activity.js is missing.'}\n`,
  );
} finally {
  packed.cleanup();
}

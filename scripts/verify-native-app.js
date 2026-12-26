import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import {
  createPackageTarball,
  NPM_COMMAND,
  REPO_ROOT,
  runCommand,
} from './package-verification.js';

const TIMER_MS = 5_000;
const PROGRAM_SOURCE = path.join(
  REPO_ROOT,
  'test/fixtures/apps/native-program/program.c',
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
  /**
   * @param {string} activity - Activity and step name.
   * @param {string} [previous] - Step whose output it receives.
   * @returns {Record<string, any>} - Workflow step.
   */
  const step = (activity, previous) => ({
    id: activity,
    kind: 'activity',
    activity,
    input: previous
      ? { kind: 'step-output', step: previous }
      : { kind: 'workflow-input' },
  });
  writeFileSync(
    path.join(app, 'wharfie.app.json'),
    JSON.stringify({
      kind: 'wharfie.native-app',
      schemaVersion: 1,
      app: { id: 'native-proof' },
      target,
      cli: { ...native('one'), durable: { workflow: 'proof' } },
      activities: {
        first: native('one'),
        second: native('two'),
        finish: {
          entrypoint: { kind: 'node', path: './finish.ts', export: 'finish' },
        },
      },
      workflows: {
        proof: {
          steps: [
            step('first'),
            { id: 'pause', kind: 'timer', delayMs: TIMER_MS },
            step('second', 'first'),
            step('finish', 'second'),
          ],
        },
      },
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

  /**
   * Give each scenario its own durable state, so one unresolved outcome does
   * not hold back the next.
   * @param {string} name - Scenario.
   * @returns {{marker: string, attempts: () => string[], env: Record<string, string | undefined>}} - Private state and evidence of started programs.
   */
  const scenario = (name) => {
    const marker = path.join(recipient, `${name}.started`);
    return {
      marker,
      attempts: () =>
        existsSync(marker)
          ? readFileSync(marker, 'utf8').trim().split('\n')
          : [],
      env: { ...run.env, WHARFIE_DATA_ROOT: path.join(root, `data-${name}`) },
    };
  };
  /**
   * @param {string} name - Stable run name.
   * @param {string[]} appArgs - Application arguments.
   * @returns {string[]} - Foreground run command.
   */
  const foreground = (name, ...appArgs) => [
    'wharfie',
    'run',
    '--name',
    name,
    '--',
    ...appArgs,
  ];
  /**
   * @param {string[]} commandArgs - Executable arguments.
   * @param {Record<string, string | undefined>} environment - Process environment.
   * @returns {import('node:child_process').SpawnSyncReturns<string>} - Finished process.
   */
  const invoke = (commandArgs, environment) =>
    spawnSync(executable, commandArgs, {
      cwd: recipient,
      env: environment,
      encoding: 'utf8',
      timeout: 120_000,
      killSignal: 'SIGKILL',
    });
  /**
   * @param {string[]} commandArgs - Executable arguments.
   * @param {Record<string, string | undefined>} environment - Process environment.
   * @returns {{child: import('node:child_process').ChildProcess, closed: Promise<any[]>, ended: () => any[] | null, output: () => string}} - Running process.
   */
  const start = (commandArgs, environment) => {
    const child = spawn(executable, commandArgs, {
      cwd: recipient,
      env: environment,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 120_000,
      killSignal: 'SIGKILL',
    });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8').on('data', (chunk) => (output += chunk));
    }
    /** @type {any[] | null} */
    let ended = null;
    const closed = once(child, 'close').then((result) => (ended = result));
    return { child, closed, ended: () => ended, output: () => output };
  };
  /**
   * @param {string} description - Awaited condition.
   * @param {() => boolean} condition - Observation.
   * @param {{ended: () => any[] | null, output: () => string}} [host] - Process that meets the condition. Its exit ends the wait.
   * @returns {Promise<void>}
   */
  const until = async (description, condition, host) => {
    const deadline = Date.now() + 90_000;
    while (!condition()) {
      const ended = host?.ended() ?? null;
      assert.ok(
        ended === null && Date.now() < deadline,
        `${ended === null ? 'Timed out' : `The application ended (${ended.join(', ')})`} waiting for ${description}.\n${host?.output() ?? ''}`,
      );
      await delay(25);
    }
  };
  /** @returns {string[]} - Extracted programs left in the temporary directory. */
  const extracted = () =>
    readdirSync(temporary, { recursive: true })
      .map(String)
      .filter((name) => name.includes('wharfie-native-'));
  /** @returns {string[]} - Processes started from this proof's directories. */
  const processes = () =>
    spawnSync('ps', ['-axo', 'pid=,args='], { encoding: 'utf8' })
      .stdout.split('\n')
      .filter((line) => line.includes(recipient) || line.includes(temporary));
  /** Require that a scenario left neither a program nor a process. */
  const assertClean = async () => {
    await until('processes to exit', () => processes().length === 0);
    assert.deepEqual(extracted(), []);
  };
  /**
   * @param {string} runId - Durable run.
   * @param {Record<string, string | undefined>} environment - Process environment.
   * @returns {Record<string, any>} - Verified inspection.
   */
  const inspect = (runId, environment) => {
    const result = invoke(
      ['wharfie', 'inspect', '--run-id', runId, '--json'],
      environment,
    );
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  /**
   * @param {string} output - Foreground output.
   * @returns {string} - Durable run ID.
   */
  const runIdOf = (output) => {
    const [, runId] = /\((wfr_[A-Za-z0-9_-]+)\)/u.exec(output) ?? [];
    assert.ok(runId, output);
    return runId;
  };

  // Stop between two native activities, then resume without repeating one.
  const resumed = scenario('resumed');
  const resumable = foreground('resumed', 'Ada', resumed.marker);
  const interrupted = start(resumable, resumed.env);
  await until(
    'the timer',
    () => interrupted.output().includes('durable timer'),
    interrupted,
  );
  interrupted.child.kill('SIGTERM');
  assert.deepEqual(await interrupted.closed, [143, null]);
  const resumedId = runIdOf(interrupted.output());
  await assertClean();
  assert.equal(resumed.attempts().length, 1);
  const paused = inspect(resumedId, resumed.env);
  assert.equal(paused.workflowCursor.disposition, 'TIMER_WAITING');
  const completed = invoke(resumable, resumed.env);
  assert.equal(completed.status, 0, completed.stderr);
  assert.match(completed.stdout, /first — retained; not run again/u);
  assert.match(completed.stdout, /"label":"finished"/u);
  assert.match(completed.stdout, /"activity":"second","variant":"two"/u);
  assert.equal(resumed.attempts().length, 1);
  assert.equal(inspect(resumedId, resumed.env).attempts.length, 3);
  const replay = invoke(resumable, resumed.env);
  assert.match(replay.stdout, /finish — retained; not run again/u);
  const logs = invoke(
    [
      'wharfie',
      'logs',
      '--run-id',
      resumedId,
      '--attempt-id',
      paused.attempts[0].attemptId,
      '--confirm-sensitive-output',
      '--json',
    ],
    resumed.env,
  );
  assert.match(logs.stdout, /"Working"/u, logs.stderr);
  await assertClean();

  // A failure the program reports is final, and operators can read it.
  const failed = scenario('failed');
  const failure = invoke(
    foreground('failed', 'activity-fail', failed.marker),
    failed.env,
  );
  assert.equal(failure.status, 1);
  const failureId = runIdOf(failure.stdout);
  assert.equal(inspect(failureId, failed.env).run.status, 'FAILED');
  const failureOutput = invoke(
    [
      'wharfie',
      'output',
      '--run-id',
      failureId,
      '--confirm-sensitive-output',
      '--json',
    ],
    failed.env,
  );
  assert.match(failureOutput.stdout, /"code":\s*"missing-name"/u);
  await assertClean();

  // A crash proves nothing about the work, so it blocks and is not repeated.
  const crashed = scenario('crashed');
  const crashCommand = foreground('crashed', 'activity-crash', crashed.marker);
  const crash = invoke(crashCommand, crashed.env);
  assert.equal(crash.status, 1);
  assert.equal(invoke(crashCommand, crashed.env).status, 1);
  assert.equal(crashed.attempts().length, 1);
  const blocked = inspect(runIdOf(crash.stdout), crashed.env);
  assert.equal(blocked.run.status, 'BLOCKED');
  assert.equal(
    blocked.attempts[0].diagnostic.category,
    'native-program-failed',
  );
  await assertClean();

  // The program answers a cancellation itself.
  const cancelled = scenario('cancelled');
  const waiting = start(
    foreground('cancelled', 'activity-wait', cancelled.marker),
    cancelled.env,
  );
  await until(
    'the waiting program',
    () => cancelled.attempts().length === 1,
    waiting,
  );
  const cancelledId = runIdOf(waiting.output());
  const request = invoke(
    [
      'wharfie',
      'cancel',
      '--run-id',
      cancelledId,
      '--request-id',
      'stop-1',
      '--json',
    ],
    cancelled.env,
  );
  assert.equal(request.status, 0, request.stderr);
  await waiting.closed;
  const stopped = inspect(cancelledId, cancelled.env);
  assert.equal(stopped.run.status, 'CANCELLED', waiting.output());
  await assertClean();

  // SIGKILL leaves only the documented copy. The supervisor ends the program.
  const killed = scenario('killed');
  const host = start(
    foreground('killed', 'activity-wait', killed.marker),
    killed.env,
  );
  await until(
    'the waiting program',
    () => killed.attempts().length === 1,
    host,
  );
  host.child.kill('SIGKILL');
  await until('the supervised program to exit', () => processes().length === 0);
  assert.equal(
    extracted().filter((name) => name.endsWith('program')).length,
    1,
  );

  const refused = scenario('refused');
  const mapping = invoke(foreground('refused', 'map-usage'), refused.env);
  assert.equal(mapping.status, 1);
  assert.match(mapping.stderr, /usage: program <name>/u);
  const list = invoke(['wharfie', 'list', '--json'], refused.env);
  assert.deepEqual(JSON.parse(list.stdout).items, []);
  process.stdout.write(
    'Verified a relocated native application: CLI, mapping, two native programs and a Node activity across a timer, failure, crash, cancellation and host loss.\n',
  );
} finally {
  packed.cleanup();
}

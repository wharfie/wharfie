import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import {
  prepareMacOSLoginAgent,
  renderMacOSLoginAgent,
} from './macos-login-agent.js';

/** @typedef {{binary: string, record: string, revisionId: string, artifactId: string}} Release */

const PREFLIGHT = fileURLToPath(
  new URL('./macos-upgrade-preflight.js', import.meta.url),
);
const label = 'io.wharfie.upgrade-proof';

/**
 * Upgrade, roll back and upgrade again with two real packages and the
 * preflight between each existing step. The reference launcher and supervisor
 * run in this process tree. Nothing is loaded into launchd, and no schedule
 * runs at login.
 * @param {{root: string, initial: Release, upgrade: Release}} input - Two packaged builds with their records.
 */
export async function verifyMacOSUpgrade({ root, initial, upgrade }) {
  const at = (/** @type {string[]} */ ...names) => join(root, ...names);
  for (const name of ['deploy', 'home', 'data', 'app', 'app/tmp', 'output'])
    mkdirSync(at(name), { mode: 0o700 });
  const profile = {
    directory: at('deploy'),
    appId: 'checkpoint-worker',
    label,
    executableName: 'Example Worker',
    home: at('home'),
    dataRoot: at('data'),
    appRoot: at('app'),
    appRootVariable: 'CHECKPOINT_FIXTURE_ROOT',
    artifactIds: [initial.artifactId, upgrade.artifactId],
    accessCheck: ['check-access'],
  };
  const { launcher, binary } = prepareMacOSLoginAgent({
    ...profile,
    artifactIds: [initial.artifactId],
  });
  const write = (/** @type {string} */ name, /** @type {string} */ text) => {
    writeFileSync(at('output', name), text, { mode: 0o600 });
    return at('output', name);
  };
  /** @param {Release} release - Select by rename, as an operator would. */
  const select = (release) => {
    copyFileSync(
      release.binary,
      at('deploy', 'staged'),
      constants.COPYFILE_FICLONE,
    );
    chmodSync(at('deploy', 'staged'), 0o700);
    renameSync(at('deploy', 'staged'), binary);
  };
  /**
   * @param {string[]} args - Launcher arguments.
   * @param {number} [expected] - Exit status.
   * @param {Record<string, string>} [env] - Simulated launchd context.
   * @returns {string} - Captured output.
   */
  const launch = (args, expected = 0, env = {}) => {
    const { status, stdout, stderr } = spawnSync(
      '/bin/sh',
      [launcher, ...args],
      { cwd: root, env, encoding: 'utf8', timeout: 120_000 },
    );
    assert.equal(status, expected, `launch.sh ${args.join(' ')}: ${stderr}`);
    return stdout;
  };
  const ops = (/** @type {string[]} */ ...args) =>
    JSON.parse(launch(['ops', ...args, '--json']));
  const status = () => ops('admission', 'status');
  // launchd names a job through this variable. Only the name is simulated.
  const access = () =>
    launch(['access'], 0, { XPC_SERVICE_NAME: `${label}.access` });
  const until = async (
    /** @type {string} */ step,
    /** @type {() => boolean} */ predicate,
  ) => {
    const deadline = Date.now() + 180_000;
    while (!predicate()) {
      assert.ok(Date.now() < deadline, `Timed out: ${step}`);
      await delay(500);
    }
  };

  /**
   * @param {Release} release - Expected serving release.
   * @returns {Promise<() => Promise<void>>} - Drains and stops this worker.
   */
  const start = async (release) => {
    const existing = new Set(readdirSync(at('deploy')));
    const parent = spawn('/bin/sh', [launcher, 'worker'], {
      cwd: root,
      env: {},
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let log = '';
    parent.stderr.on('data', (chunk) => (log += chunk));
    const closed = once(parent, 'close');
    const kill = () => parent.kill('SIGTERM');
    process.once('exit', kill);
    // Reading the store directly would exclude the worker that opens it. The
    // enrollment file appears once the worker serves these reads itself.
    await until('private enrollment', () => {
      assert.equal(parent.exitCode, null, `Worker exited: ${log}`);
      return readdirSync(at('deploy')).some(
        (name) =>
          !existing.has(name) &&
          name.startsWith('session.') &&
          existsSync(at('deploy', name, 'worker.json')),
      );
    });
    await until('worker ready', () => {
      assert.equal(parent.exitCode, null, `Worker exited: ${log}`);
      const { lifecycle } = status();
      return (
        lifecycle?.status === 'READY' &&
        lifecycle.revisionId === release.revisionId
      );
    });
    return async () => {
      kill();
      assert.deepEqual(await closed, [0, null], log);
      process.removeListener('exit', kill);
    };
  };
  // A deliberate stop or pause needs attention, so doctor exits 2 for both.
  const capture = (healthy = false) => [
    '--doctor',
    write('doctor.json', launch(['capture', 'doctor'], healthy ? 0 : 2)),
    '--admission',
    write('admission.json', launch(['capture', 'admission', '--timing'])),
  ];
  /**
   * @param {string} step - Preflight step.
   * @param {string[]} args - Captured evidence.
   * @param {string[] | null} expected - Exact refusals, or null for any.
   * @returns {Record<string, any>} - Report.
   */
  const preflight = (step, args, expected = []) => {
    const { status: code, stdout } = spawnSync(
      process.execPath,
      [PREFLIGHT, step, '--plan', at('output', 'plan.json'), ...args, '--json'],
      { env: {}, encoding: 'utf8', timeout: 300_000 },
    );
    const report = JSON.parse(stdout);
    if (expected)
      assert.deepEqual(
        report.issues.map((/** @type {Record<string, any>} */ row) => row.code),
        expected,
      );
    assert.equal(code, expected?.length === 0 ? 0 : 2);
    assert.ok(!stdout.includes(root) && !stdout.includes(label));
    return report;
  };

  /**
   * @param {Release} from - Serving release.
   * @param {Release} to - Replacement.
   * @param {() => Promise<void>} stop - Stops the serving worker.
   * @returns {Promise<() => Promise<void>>} - Stops the replacement.
   */
  const transfer = async (from, to, stop) => {
    const side = (/** @type {Release} */ release) => ({
      executable: release.binary,
      record: release.record,
      permissions: ['fixture-library'],
    });
    write(
      'plan.json',
      JSON.stringify({
        schemaVersion: 1,
        kind: 'wharfie.macos-upgrade-plan',
        profile,
        installed: side(from),
        candidate: side(to),
        helpers: [],
        otherJobs: [],
        acceptedResets: ['probe'],
      }),
    );
    access();
    const review = preflight('review', []);
    assert.equal(review.permissions[0].installed.status, 'granted');
    // A live calendar can run or change between the two captures.
    preflight('replace', capture(true), null);
    const { version } = status();
    ops('admission', 'pause', '--if-version', String(version));
    await until('drain', () => status().quiescence.quiescent);
    await stop();
    const cleared = preflight('replace', capture());
    const after = ['--after', write('replace.json', JSON.stringify(cleared))];

    select(to);
    rmSync(answer(to), { force: true });
    const stopCandidate = await start(to);
    // The launcher dates its reads in whole seconds. Even a fast startup
    // must produce evidence unambiguously after the clearance.
    await until(
      'capture clock',
      () => Math.floor(Date.now() / 1000) * 1000 > cleared.observedAt,
    );
    const unanswered = preflight(
      'handoff',
      [...capture(), ...after],
      ['permission-unconfirmed'],
    );
    assert.ok(unanswered.startup.startupMs >= 0);
    writeFileSync(at('app', 'deny-access'), '');
    access();
    preflight('handoff', [...capture(), ...after], ['permission-lost']);
    rmSync(at('app', 'deny-access'));
    access();
    const ready = preflight('handoff', [...capture(), ...after]);
    const [{ argv }] = ready.nextActions;
    assert.equal(JSON.parse(launch(argv)).state, 'OPEN');
    const open = status();
    assert.equal(open.selectedRevisionId, to.revisionId);
    assert.ok(
      open.schedules.every(
        (/** @type {Record<string, any>} */ row) => row.binding === 'current',
      ),
    );
    console.log(
      'transfer',
      `${from.revisionId} -> ${to.revisionId}`,
      `startup ${ready.startup.startupMs} ms`,
    );
    return stopCandidate;
  };
  const answer = (/** @type {Release} */ { artifactId }) =>
    at(
      'deploy',
      `access.${Buffer.from(artifactId.slice('waf1_'.length), 'base64url').toString('hex')}.json`,
    );

  select(initial);
  let stop = await start(initial);
  try {
    // The first worker creates its stores. Pin both on the two-release
    // launcher before the first upgrade and keep those pins for rollback.
    const { script, storeBindingId } = renderMacOSLoginAgent(profile);
    assert.ok(storeBindingId);
    writeFileSync(`${launcher}.next`, script, { flag: 'wx', mode: 0o700 });
    renameSync(`${launcher}.next`, launcher);
    // Let a real calendar minute supply admission and phase evidence.
    await until('calendar run', () => {
      const { last } = status().schedules[0];
      return (
        !!last &&
        ops('inspect', '--run-id', last.runId).run.status === 'COMPLETED'
      );
    });
    const { runId } = status().schedules[0].last;
    const { timing } = ops('inspect', '--run-id', runId, '--timing');
    assert.equal(timing.attempts.length, 1);
    assert.equal(timing.attempts[0].outcome, 'verified');
    console.log(
      'timing',
      `admission ${timing.admissionDelayMs} ms, queue ${timing.attempts[0].queueMs} ms, dispatch ${timing.attempts[0].dispatchMs} ms, attempt ${timing.attempts[0].attemptMs} ms`,
    );
    stop = await transfer(initial, upgrade, stop);
    stop = await transfer(upgrade, initial, stop);
    // The candidate's own calendar history is retained from the first round.
    stop = await transfer(initial, upgrade, stop);
  } finally {
    await stop();
  }
  const digest = createHash('sha256').update(readFileSync(binary));
  assert.equal(`waf1_${digest.digest('base64url')}`, upgrade.artifactId);
  console.log(
    'preflight',
    'real packages upgraded, rolled back and upgraded again; live, unpaused, unanswered and denied states refused',
  );
}

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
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
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { createControlDBClient } from '../src/core/lib/config/db.js';
import {
  createLedgerServiceId,
  createLedgerServiceOwnership,
  createLedgerServiceSessionId,
} from '../src/core/lib/db/tables/ledger-service-lifecycle.js';
import { createScheduleControl } from '../src/core/lib/db/tables/schedule-control.js';
import { createScheduleOccurrenceId } from '../src/core/lib/ledger/schedule-occurrence.js';
import { createLocalAppStorageLayout } from '../src/core/runtime/local-app-storage.js';
import { readMacOSLoginSession } from '../src/core/runtime/services/macos-login-session.js';
import {
  prepareMacOSLoginAgent,
  renderMacOSLoginAgent,
} from './macos-login-agent.js';

/** @typedef {{binary: string, revisionId: string, artifactId: string}} Artifact */
const appId = 'checkpoint-worker';
const scheduleId = 'minute';
const period = 120_000;

/**
 * Set up a second, entirely new store as if the first observer stopped
 * between activation and admission. Only the horizon is synthetic. No
 * forged login, edited history, worker test hook or changed host clock.
 * @param {string} dataRoot - New disposable store.
 * @param {Record<string, any>} cursor - Exact binding from the first trial.
 * @returns {Promise<number>} - Exclusive activation boundary.
 */
async function seedCalendar(dataRoot, cursor) {
  const layout = createLocalAppStorageLayout({ appId, dataRoot });
  assert.ok(!existsSync(layout.controlPath));
  const db = await createControlDBClient('lmdb', { path: layout.controlPath });
  try {
    const context = { db, tableName: layout.executionLedgerTable };
    const owners = createLedgerServiceOwnership(context);
    const serviceId = createLedgerServiceId({ appId });
    const sessionId = createLedgerServiceSessionId();
    const scope = {
      serviceId,
      sessionId,
      scopeId: 'calendar-fixture',
      principalId: 'fixture',
    };
    const observedAt = Math.floor(Date.now() / period) * period - 3 * period;
    const { ownership } = await owners.claimOwnership({
      ...scope,
      appId,
      ownerKind: 'resident',
      expected: null,
      claimedAt: observedAt,
    });
    await createScheduleControl(context).activate({
      appId,
      scheduleId,
      revisionId: cursor.revisionId,
      definitionId: cursor.definitionId,
      owner: ownership,
      observedAt,
    });
    await owners.releaseOwnership({
      ...scope,
      generation: ownership.generation,
    });
    return observedAt;
  } finally {
    await db.close();
  }
}

/**
 * Compare actual designated requirements, never the app's assertion about
 * itself. Do not include certificate names or launchd reports in diagnostics.
 * @param {string} binary - Stable deployment path.
 * @param {string} [identityHash] - Exact operator pin.
 * @returns {string} - Digest of the designated requirement.
 */
function signature(binary, identityHash) {
  const required =
    identityHash === undefined
      ? []
      : [
          `-R=identifier "io.wharfie.app.${appId}" and certificate leaf = H"${identityHash}"`,
        ];
  const verify = spawnSync(
    '/usr/bin/codesign',
    ['--verify', '--strict', ...required, binary],
    { timeout: 15000 },
  );
  assert.equal(verify.status, 0, 'Signing requirement failed');
  const display = spawnSync('/usr/bin/codesign', ['-d', '-r-', binary], {
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(display.status, 0);
  // codesign marks a synthesized designated requirement (including the
  // ad-hoc cdhash form) with "# ". Compare the actual expression.
  const requirements = [
    ...`${display.stdout}\n${display.stderr}`.matchAll(
      /^(?:# )?designated => (.+)$/gm,
    ),
  ];
  assert.equal(
    requirements.length,
    1,
    'Expected exactly one designated requirement',
  );
  return createHash('sha256').update(requirements[0][1]).digest('hex');
}

/* eslint-disable jsdoc/require-returns -- Infer the local trial's closure signatures. */
/**
 * Run a random, ephemeral LaunchAgent in the current Aqua domain. The plist
 * is never installed into a login directory or shared with a production job.
 * @param {string} root - Private empty deployment.
 * @param {Artifact} initial - Exact release for the first enrollment.
 * @param {string} [identityHash] - Signing proof requested by the operator.
 */
function trial(root, initial, identityHash) {
  /* eslint-enable jsdoc/require-returns */
  const label = `io.wharfie.checkpoint.${randomUUID()}`;
  const domain = `gui/${process.geteuid?.()}`;
  const target = `${domain}/${label}`;
  const dataRoot = join(root, 'data');
  const appRoot = join(root, 'application');
  const home = join(root, 'home');
  for (const path of [root, home, dataRoot, appRoot, join(appRoot, 'tmp')]) {
    mkdirSync(path, { mode: 0o700 });
  }
  const profile = {
    directory: root,
    label,
    home,
    dataRoot,
    appRoot,
    appId,
    appRootVariable: 'CHECKPOINT_FIXTURE_ROOT',
    artifactIds: [initial.artifactId],
    identityHash,
  };
  const { launcher, plist, binary } = prepareMacOSLoginAgent(profile);
  assert.equal(spawnSync('/usr/bin/plutil', ['-lint', plist]).status, 0);
  /** @param {Artifact} upgrade - Second release for upgrade and rollback. */
  function allowUpgrade(upgrade) {
    // A fresh login has no stores. Bind both releases to the ones created
    // by the first enrollment, after that job has drained and unloaded.
    const { script, storeBindingId } = renderMacOSLoginAgent({
      ...profile,
      artifactIds: [initial.artifactId, upgrade.artifactId],
    });
    assert.ok(storeBindingId);
    writeFileSync(`${launcher}.next`, script, { flag: 'wx', mode: 0o700 });
    renameSync(`${launcher}.next`, launcher);
  }
  /**
   * @param {Artifact} artifact - Already verified package.
   * @returns {string} - Digest of the selected requirement.
   */
  function select(artifact) {
    const stage = join(root, 'staged');
    copyFileSync(artifact.binary, stage);
    chmodSync(stage, 0o700);
    renameSync(stage, binary);
    assert.equal(
      `waf1_${createHash('sha256').update(readFileSync(binary)).digest('base64url')}`,
      artifact.artifactId,
    );
    return signature(binary, identityHash);
  }
  /**
   * @param {string[]} args - Wrapper arguments.
   * @param {Record<string,string>} [env] - Deliberate binding conflicts.
   * @param {number} [expected] - Expected status.
   * @returns {Record<string, any>} - Redacted response.
   */
  function invoke(args, env = {}, expected = 0) {
    const result = spawnSync('/bin/sh', [launcher, ...args], {
      env,
      cwd: root,
      encoding: 'utf8',
      timeout: 20000,
      killSignal: 'SIGKILL',
    });
    assert.equal(
      result.status,
      expected,
      `Unexpected status for ${args[0]} ${args[1] ?? ''}: ${result.status}`,
    );
    assert.ok(!/wls1_|loginSessionId/.test(result.stdout + result.stderr));
    if (expected !== 0) {
      assert.match(result.stderr, /recovery-required/);
      return {};
    }
    return JSON.parse(result.stdout);
  }
  const ops = (/** @type {string[]} */ ...args) =>
    invoke(['ops', ...args, '--json']);
  const status = () => ops('admission', 'status');
  const inspect = (/** @type {string} */ id) => ops('inspect', '--run-id', id);
  /**
   * @param {string[]} args - Fixed, private launchd query or scoped action.
   * @returns {string} - Private launchd response.
   */
  function launchctl(...args) {
    const result = spawnSync('/bin/launchctl', args, {
      encoding: 'utf8',
      timeout: 15000,
      killSignal: 'SIGKILL',
    });
    assert.equal(
      result.status,
      0,
      `launchctl ${args[0]} failed (${result.status})`,
    );
    return result.stdout;
  }
  /**
   * @param {string} step - Public phase label.
   * @param {()=>boolean} predicate - Checked state.
   * @param {number} [budget] - Time bound.
   */
  async function until(step, predicate, budget = 35000) {
    const deadline = Date.now() + budget;
    while (!predicate()) {
      assert.ok(Date.now() < deadline, `Timed out: ${step}`);
      await delay(350);
    }
  }
  /**
   * @param {Artifact} artifact - Expected resident revision.
   * @param {(session:string)=>Promise<void>} work - Bounded worker checks.
   * @param {()=>Promise<void>} [onDrain] - Check a live attempt while the parent forwards TERM.
   */
  async function run(artifact, work, onDrain) {
    const existing = new Set(readdirSync(root));
    const newSession = () =>
      readdirSync(root).find(
        (name) => !existing.has(name) && name.startsWith('session.'),
      );
    const unload = () => launchctl('bootout', target);
    launchctl('bootstrap', domain, plist);
    process.once('exit', unload);
    try {
      await until('private enrollment', () => {
        const exit = /^\s*last exit code = (\d+)$/m.exec(
          launchctl('print', target),
        );
        assert.ok(!exit, `Agent exited before enrollment: ${exit?.[1]}`);
        const session = newSession();
        return !!session && existsSync(join(root, session, 'worker.json'));
      });
      const session = join(
        root,
        /** @type {string} */ (newSession()),
        'worker.json',
      );
      await until('ready', () => status().lifecycle?.status === 'READY');
      assert.equal(status().lifecycle.revisionId, artifact.revisionId);
      await work(session);
      launchctl('kill', 'SIGTERM', target);
      await onDrain?.();
      await until(
        'agent drain',
        () => /^\s*last exit code = 0$/m.test(launchctl('print', target)),
        95000,
      );
    } finally {
      process.removeListener('exit', unload);
      unload();
    }
    assert.equal(
      ops('coordinator', 'inspect').observedAuthority.status,
      'RELEASED',
    );
    assert.equal(status().lifecycle?.status, 'STOPPED');
    for (const log of ['worker.out', 'worker.err']) {
      assert.ok(
        !/wls1_|loginSessionId/.test(readFileSync(join(root, log), 'utf8')),
      );
    }
  }
  /** @returns {Promise<void>} - Stop new admissions and verify the drain. */
  async function pause() {
    const result = ops(
      'admission',
      'pause',
      '--if-version',
      String(status().version),
    );
    assert.equal(result.state, 'CLOSED');
    await until('quiescence', () => status().quiescence.quiescent);
  }
  /** @param {Artifact} from - Reviewed predecessor. */
  async function transfer(from) {
    const before = status();
    assert.equal(before.state, 'CLOSED');
    assert.deepEqual(before.resetSchedules, []);
    assert.equal(before.pausedRevisionId, from.revisionId);
    assert.equal(
      ops(
        'admission',
        'handoff',
        '--if-version',
        String(before.version),
        '--from-revision',
        from.revisionId,
      ).state,
      'OPEN',
    );
    await until(
      'current calendar',
      () => status().schedules[0].binding === 'current',
    );
  }
  /** @returns {Record<string, any>[]} - Complete, verified history of this short trial. */
  function history() {
    const list = ops('list');
    assert.ok(!list.nextCursor);
    return list.items.map((item) => inspect(item.runId));
  }
  /**
   * A private supervisor record identifies our disposable worker. Never
   * signal a PID supplied by an external store, report or unrelated job.
   * @param {string} session - This agent's newly-created private witness.
   * @returns {{pid: number, authority: {epoch: number}}} - Live direct child.
   */
  function worker(session) {
    const previous = JSON.parse(readFileSync(session, 'utf8')).record;
    assert.ok(Number.isSafeInteger(previous.pid) && previous.pid > 1);
    const parent = Number(
      /^\s*pid = (\d+)$/m.exec(launchctl('print', target))?.[1],
    );
    const child = spawnSync(
      '/bin/ps',
      ['-p', String(previous.pid), '-o', 'ppid='],
      { encoding: 'utf8', timeout: 5000 },
    );
    assert.ok(
      parent > 1 && child.status === 0 && Number(child.stdout) === parent,
    );
    return previous;
  }
  /** @param {string} session - This agent's newly-created private witness. */
  async function replace(session) {
    assert.equal(status().state, 'CLOSED');
    const previous = worker(session);
    process.kill(previous.pid, 'SIGKILL');
    await until(
      'replacement witness',
      () =>
        JSON.parse(readFileSync(session, 'utf8')).record.pid !== previous.pid,
    );
    await until(
      'replacement ready',
      () => status().lifecycle?.status === 'READY',
    );
    assert.equal(worker(session).authority.epoch, previous.authority.epoch + 1);
    assert.equal(status().state, 'CLOSED');
  }
  /**
   * Stop only the disposable resident, leaving the Mac and the parent awake.
   * Cross two real due times with no observer polls. No job should be in
   * progress: this tests missed observations, not activity timeouts.
   * @param {string} session - Current supervisor witness.
   * @param {number} last - Just-observed real calendar minute.
   */
  async function suspendAcrossTicks(session, last) {
    await until('idle before suspension', () => status().quiescence.quiescent);
    const before = status();
    assert.equal(before.schedules[0].next, last + period);
    const prior = worker(session);
    const resumeAt = last + 2 * period + 250;
    const wait = resumeAt - Date.now();
    assert.ok(wait > period + 5000 && wait <= 2 * period + 250);
    process.kill(prior.pid, 'SIGSTOP');
    try {
      await delay(wait);
    } finally {
      assert.equal(worker(session).pid, prior.pid);
      process.kill(prior.pid, 'SIGCONT');
    }
    await until(
      'catch-up after suspension',
      () => status().schedules[0].last?.scheduledAt >= last + 2 * period,
    );
    await pause();
    const after = status();
    const receipt = after.schedules[0].last;
    assert.equal(worker(session).authority.epoch, prior.authority.epoch);
    assert.equal(
      after.quiescence.scannedRunCount,
      before.quiescence.scannedRunCount + 1,
    );
    assert.equal(receipt.scheduledAt, last + 2 * period);
    assert.deepEqual(receipt.skipped, {
      count: 1,
      firstScheduledAtMs: last + period,
      lastScheduledAtMs: last + period,
    });
    const caughtUp = inspect(receipt.runId);
    assert.equal(caughtUp.run.status, 'COMPLETED');
    assert.equal(caughtUp.run.trigger.cause.loginMode, undefined);
    assert.equal(caughtUp.attempts.length, 1);
    assert.ok(caughtUp.attempts[0].startedAt >= resumeAt);
  }
  /** Verify the domain commit independently of the terminal for every run. */
  function verifyPages() {
    const runs = history();
    assert.ok(runs.length > 0);
    for (const run of runs) {
      assert.equal(run.run.status, 'COMPLETED');
      assert.equal(run.attempts.length, 1);
    }
    const db = new DatabaseSync(join(appRoot, 'progress.db'), {
      readOnly: true,
    });
    try {
      assert.deepEqual(
        db
          .prepare('SELECT cursor, mode FROM pages ORDER BY cursor')
          .all()
          .map((row) => [row.cursor, row.mode]),
        runs.map((_, i) => [2 * (i + 1), 'tick']),
      );
      assert.equal(
        db.prepare('SELECT count(*) AS n FROM items').get()?.n,
        2 * runs.length,
      );
    } finally {
      db.close();
    }
  }
  return {
    binary,
    dataRoot,
    appRoot,
    allowUpgrade,
    select,
    invoke,
    status,
    history,
    run,
    pause,
    transfer,
    replace,
    suspendAcrossTicks,
    verifyPages,
    until,
  };
}

/**
 * @param {{root: string, initial: Artifact, upgrade: Artifact, identityHash?: string, minuteCursor:(root:string)=>Promise<Record<string,any>>}} input - Two real relocated builds.
 */
export async function verifyMacOSLogin({
  root,
  initial,
  upgrade,
  identityHash,
  minuteCursor,
}) {
  const session = readMacOSLoginSession();
  assert.notEqual(initial.revisionId, upgrade.revisionId);
  assert.notEqual(initial.artifactId, upgrade.artifactId);
  console.log(
    process.version,
    process.platform,
    process.arch,
    initial.revisionId,
    initial.artifactId,
    upgrade.revisionId,
    upgrade.artifactId,
  );
  const first = trial(join(root, 'login'), initial, identityHash);
  const original = first.select(initial);
  for (const key of ['HOME', 'WHARFIE_DATA_ROOT', 'CHECKPOINT_FIXTURE_ROOT']) {
    first.invoke(
      ['ops', 'list', '--json'],
      { [key]: join(root, 'unrelated') },
      78,
    );
  }
  assert.ok(!existsSync(join(root, 'unrelated')));
  await first.run(initial, async (profile) => {
    await first.pause();
    const runs = first.history();
    const login = runs.filter((view) => view.run.trigger.cause.loginMode);
    assert.equal(login.length, 1);
    assert.equal(login[0].run.trigger.cause.loginMode, 'only');
    assert.equal(login[0].run.status, 'COMPLETED');
    assert.equal(login[0].attempts.length, 1);
    await first.replace(profile);
    assert.deepEqual(first.history(), runs);
  });
  const cursor = await minuteCursor(first.dataRoot);
  assert.ok(cursor.loginOccurrenceId);
  console.log(
    'login-only, mismatched roots, agent drain and supervised replacement verified',
  );
  // A failed update cannot start a new scheduler or reset the closed barrier.
  first.allowUpgrade(upgrade);
  const invalid = join(root, 'invalid');
  writeFileSync(invalid, 'invalid executable', { mode: 0o700 });
  renameSync(invalid, first.binary);
  first.invoke(['worker'], {}, 78);
  copyFileSync('/usr/bin/true', invalid);
  chmodSync(invalid, 0o700);
  renameSync(invalid, first.binary);
  first.invoke(['worker'], {}, 78);
  const upgraded = first.select(upgrade);
  if (identityHash) assert.equal(original, upgraded);
  else assert.notEqual(original, upgraded);
  await first.run(upgrade, async () => {
    await first.transfer(initial);
    await first.pause();
  });
  assert.equal(first.select(initial), original);
  await first.run(initial, async (profile) => {
    await first.transfer(upgrade);
    const schedule = first.status().schedules[0];
    assert.equal(schedule.timeZone, 'Pacific/Chatham');
    assert.equal(schedule.runAtLogin, true);
    assert.equal(schedule.next % period, 0);
    assert.ok(Number.isSafeInteger(schedule.next));
    if (Date.now() < schedule.next) await delay(schedule.next - Date.now());
    await first.until(
      'real Chatham minute',
      () => first.status().schedules[0].last?.scheduledAt >= schedule.next,
      35000,
    );
    await first.suspendAcrossTicks(profile, schedule.next);
    const runs = first.history();
    assert.equal(
      runs.filter((item) => item.run.trigger.cause.loginMode).length,
      1,
    );
    const clock = runs.find(
      (item) => item.run.trigger.cause.scheduledAt === schedule.next,
    );
    assert.equal(clock?.run.status, 'COMPLETED');
    assert.equal(clock?.run.trigger.cause.loginMode, undefined);
    assert.equal(clock?.attempts.length, 1);
    assert.ok(clock?.attempts[0].startedAt >= schedule.next);
  });
  first.verifyPages();
  console.log(
    'failed update, upgrade, rollback, real Chatham tick, two suspended ticks coalesced;',
    identityHash
      ? 'pinned designated requirement preserved'
      : 'ad-hoc requirements differ; certificate continuity untested',
  );
  const second = trial(join(root, 'catch-up'), initial, identityHash);
  assert.equal(second.select(initial), original);
  const boundary = await seedCalendar(second.dataRoot, cursor);
  // Simulate the shutdown signal at logout without logging the user out.
  // Hold an active page until the *worker* acknowledges the parent's TERM.
  const gate = join(second.appRoot, 'hold-tick');
  writeFileSync(gate, '', { flag: 'wx' });
  await second.run(
    initial,
    async () => {
      await second.until('active login page', () =>
        existsSync(join(second.appRoot, 'tick-start')),
      );
      assert.equal(second.status().quiescence.nonterminalRunCount, 1);
    },
    async () => {
      try {
        await second.until(
          'in-flight shutdown',
          () => second.status().lifecycle?.status === 'STOPPING',
          15000,
        );
        assert.equal(second.history()[0].run.status, 'RUNNING');
      } finally {
        rmSync(gate);
      }
    },
  );
  const runs = second.history();
  assert.equal(runs.length, 1);
  second.verifyPages();
  const { run, attempts } = runs[0];
  const { scheduledAt, loginMode, occurrenceId } = run.trigger.cause;
  assert.equal(loginMode, 'catch-up');
  assert.equal(scheduledAt, Math.floor(run.createdAt / period) * period);
  assert.equal(
    occurrenceId,
    createScheduleOccurrenceId({ appId, scheduleId, scheduledAt }),
  );
  assert.equal(run.status, 'COMPLETED');
  assert.equal(run.cancellationRequest, undefined);
  assert.equal(attempts.length, 1);
  const last = second.status().schedules[0].last;
  assert.equal(last.runId, run.runId);
  assert.equal(last.skipped.count, (scheduledAt - boundary) / period - 1);
  assert.ok(
    readMacOSLoginSession() === session,
    'Aqua login changed during trial',
  );
  console.log(
    'missed calendar satisfied login once; real GUI session and mid-pass TERM, synthetic activation boundary',
  );
}

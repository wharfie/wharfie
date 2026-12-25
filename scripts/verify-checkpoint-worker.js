import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { createControlDBClient } from '../src/core/lib/config/db.js';
import {
  LocalStoreBusyError,
  readLmdbHolderRecord,
  tryAcquireLmdbHolderLock,
} from '../src/core/lib/db/lmdb-holder-lock.js';
import { createScheduleControl } from '../src/core/lib/db/tables/schedule-control.js';
import { createWorkflowRunId } from '../src/core/lib/ledger/workflow-execution-contract.js';
import { createLocalAppStorageLayout } from '../src/core/runtime/local-app-storage.js';
import { createIsolatedAuthoredAppFixture } from '../test/helpers/isolated-authored-app.js';
import { createPackageSeaCoordinatorHandoff } from './package-sea-coordinator-handoff.js';
import { parsePackageSeaReceipt } from './package-sea-verification.js';
import { REPO_ROOT, runCommand } from './package-verification.js';
import { verifyMacOSLogin } from './macos-login-proof.js';
import { verifyMacOSUpgrade } from './macos-upgrade-proof.js';

/**
 * Read the exact durable cursor between worker lifetimes. Open read-only and
 * release the native handle before starting any process that can mutate it.
 * @param {string} dataRoot - Isolated packaged application data root.
 * @returns {Promise<Record<string, any>>} - Previously activated cursor.
 */
async function minuteCursor(dataRoot) {
  const appId = 'checkpoint-worker';
  const layout = createLocalAppStorageLayout({ appId, dataRoot });
  const db = await createControlDBClient('lmdb', {
    path: layout.controlPath,
    readOnly: true,
  });
  try {
    const cursor = await createScheduleControl({
      db,
      tableName: layout.executionLedgerTable,
    }).getCursor({ appId, scheduleId: 'minute' });
    assert.ok(cursor);
    return cursor;
  } finally {
    await db.close();
  }
}

/**
 * @param {string} root - Private relocation directory.
 * @param {boolean} [upgrade] - Add an independent scheduled probe to the isolated copy.
 * @param {{identityHash?: string}} [login] - Instead build a GUI calendar trial.
 * @returns {{binary: string, record: string, revisionId: string, artifactId: string}} - Checked target.
 */
function build(root, upgrade = false, login) {
  const fixture = createIsolatedAuthoredAppFixture(
    join(REPO_ROOT, 'test/fixtures/apps/checkpoint-worker'),
  );
  try {
    if (login) {
      const manifest = join(fixture.appDir, 'wharfie.app.js');
      copyFileSync(manifest, join(fixture.appDir, 'original.js'));
      // Odd Chatham minutes are even UTC minutes in both summer and winter.
      // Change the workflow inventory without resetting the reviewed calendar.
      const minutes = Array.from({ length: 30 }, (_, i) => 2 * i + 1).join(',');
      writeFileSync(
        manifest,
        `import app from './original.js';
export default {
  ...app,
  ${upgrade ? 'workflows: { ...app.workflows, probe: app.workflows.audit },' : ''}
  schedules: { minute: {
    ...app.schedules.minute, timeZone: 'Pacific/Chatham',
    cron: '${minutes} * * * *', runAtLogin: true,
  }},
};\n`,
      );
    } else if (upgrade) {
      const manifest = join(fixture.appDir, 'wharfie.app.js');
      copyFileSync(manifest, join(fixture.appDir, 'original.js'));
      writeFileSync(
        manifest,
        `import app from './original.js';
export default {
  ...app,
  schedules: { ...app.schedules, probe: {
    ...app.schedules.minute, workflow: 'audit', input: { mode: 'probe' },
  }},
};\n`,
      );
    }
    const target = `node${process.versions.node}-${process.platform}-${process.arch}${process.platform === 'linux' ? '-glibc' : ''}`;
    const receipt = parsePackageSeaReceipt(
      runCommand(
        process.execPath,
        [
          join(REPO_ROOT, 'bin/wharfie'),
          'app',
          'package',
          fixture.appDir,
          '--target',
          target,
          ...(login?.identityHash === undefined
            ? []
            : ['--macos-signing-identity', login.identityHash]),
          '--output-dir',
          join(fixture.root, 'dist'),
          '--json',
          '--no-pretty',
        ],
        { cwd: fixture.appDir, capture: true },
      ).stdout,
    );
    assert.equal(receipt.artifacts.length, 1);
    const [artifact] = receipt.artifacts;
    const binary = join(root, upgrade ? 'upgraded' : 'relocated');
    copyFileSync(artifact.path, binary);
    chmodSync(binary, 0o700);
    const record = `${binary}.artifact.json`;
    copyFileSync(artifact.recordPath, record);
    const digest = createHash('sha256')
      .update(readFileSync(binary))
      .digest('base64url');
    assert.equal(digest, artifact.byteDigest.value);
    return {
      binary,
      record,
      revisionId: receipt.revisionId,
      artifactId: artifact.artifactId,
    };
  } finally {
    fixture.cleanup();
  }
}

/**
 * @param {string} root - Relocation directory.
 * @param {ReturnType<typeof build>} artifact - Verified standalone executable.
 * @param {'pause'|'drain'|'exit'|'cleanup'|'locked'|'expiry'|'stuck'|'helper-expiry'|'helper-cancel'|'helper-drain'|'helper-kill'} mode - One isolated worker lifetime.
 */
async function exercise(root, artifact, mode) {
  const cwd = join(root, mode);
  const secret = `private-page-${randomUUID()}`;
  const env = {
    HOME: cwd,
    TMPDIR: join(cwd, 'tmp'),
    PATH: join(cwd, 'empty-bin'),
    TZ: 'UTC',
    WHARFIE_DATA_ROOT: join(cwd, 'state'),
    CHECKPOINT_FIXTURE_ROOT: cwd,
    CHECKPOINT_FIXTURE_SECRET: secret,
  };
  mkdirSync(env.TMPDIR, { recursive: true, mode: 0o700 });
  mkdirSync(env.PATH);
  /**
   * @param {...string} args - Public CLI arguments.
   * @returns {Record<string, any>} - One JSON response.
   */
  function json(...args) {
    const { stdout, stderr } = runCommand(artifact.binary, args, {
      cwd,
      env,
      capture: true,
      timeoutMs: 20_000,
      killSignal: 'SIGKILL',
    });
    assert.equal((stdout + stderr).includes(secret), false);
    return JSON.parse(stdout);
  }
  if (mode === 'pause') {
    assert.deepEqual(json(), { count: 2 });
    const manual = json(
      'wharfie',
      'activity',
      'run',
      '--activity',
      'advance',
      '--input',
      '{"mode":"direct"}',
      '--idempotency-key',
      'direct',
      '--json',
    );
    assert.equal(manual.runStatus, 'COMPLETED');
  }
  const helper = mode.startsWith('helper-');
  const timed =
    mode === 'expiry' || mode === 'stuck' || mode === 'helper-expiry';
  const start = (key = mode) =>
    json(
      'wharfie',
      'start',
      '--workflow',
      timed ? 'bounded' : 'page',
      '--input',
      JSON.stringify({ mode: key }),
      '--idempotency-key',
      key,
      '--json',
    );
  const named = start();
  assert.equal(named.revisionId, artifact.revisionId);
  const inspect = (/** @type {string} */ runId) =>
    json('wharfie', 'inspect', '--run-id', runId, '--json');
  let lock =
    mode === 'locked' ? new DatabaseSync(join(cwd, 'busy.db')) : undefined;
  lock?.exec('BEGIN IMMEDIATE');
  const worker = spawn(artifact.binary, ['wharfie', 'worker'], {
    cwd,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  for (const stream of [worker.stdout, worker.stderr]) {
    stream.on('data', (chunk) => {
      log += chunk;
    });
  }
  const closed = once(worker, 'close');
  /**
   * @param {() => boolean} condition - Public state or fixture marker.
   * @param {number} [timeoutMs] - Maximum wait for this observation.
   */
  async function until(condition, timeoutMs = 90_000) {
    const deadline = Date.now() + timeoutMs;
    while (!condition()) {
      assert.equal(
        worker.exitCode,
        null,
        `Worker stopped early during ${mode}`,
      );
      assert.equal(worker.signalCode, null);
      assert.ok(Date.now() < deadline, `Timed out during ${mode}`);
      await delay(500);
    }
  }
  const entered = join(cwd, 'entered');
  const writer = join(cwd, 'writer');
  const authority = () =>
    json('wharfie', 'coordinator', 'inspect', '--json').observedAuthority;
  let tickId;
  let queuedRunId;
  try {
    let group;
    let prior;
    if (helper) {
      await until(() => existsSync(writer), 15_000);
      const pid = readFileSync(writer, 'utf8');
      const ps = spawnSync('/bin/ps', ['-o', 'pgid=', '-p', pid], {
        encoding: 'utf8',
      });
      assert.equal(ps.status, 0);
      group = Number(ps.stdout.trim());
      assert.ok(Number.isSafeInteger(group) && group > 1);
      assert.notEqual(group, worker.pid);
      assert.notEqual(group, Number(pid));
      const db = new DatabaseSync(join(cwd, 'helper.db'));
      try {
        assert.throws(() => db.exec('BEGIN IMMEDIATE'), /locked/);
      } finally {
        db.close();
      }
      if (mode === 'helper-kill') {
        prior = authority();
        assert.equal(prior.status, 'ACTIVE');
      } else if (mode !== 'helper-drain') {
        if (mode === 'helper-cancel') {
          const request = json(
            'wharfie',
            'cancel',
            '--run-id',
            named.runId,
            '--request-id',
            'stop-helper',
            '--json',
          );
          assert.equal(request.delivery, 'started');
        }
        await until(() => inspect(named.runId).run.status !== 'RUNNING');
      }
    } else if (mode === 'exit' || mode === 'cleanup' || timed) {
      await until(() => inspect(named.runId).run.status !== 'RUNNING');
    } else {
      await until(() => existsSync(entered));
      const sandbox = realpathSync(readFileSync(entered, 'utf8'));
      assert.equal(basename(dirname(sandbox)), 'vms');
      assert.equal(statSync(sandbox).mode & 0o777, 0o700);
      if (mode === 'locked') {
        queuedRunId = start('pause').runId;
        const request = json(
          'wharfie',
          'cancel',
          '--run-id',
          named.runId,
          '--request-id',
          'stop-locked',
          '--json',
        );
        assert.equal(request.delivery, 'started');
        // The resident must report failure while the native call is still
        // blocked. Node itself can wait for that thread during process exit.
        await until(
          () => log.includes('Activity worker exit unconfirmed'),
          20_000,
        );
        assert.equal(existsSync(sandbox), true);
        lock?.close();
        lock = undefined;
      } else if (mode === 'pause') {
        // Controlled process suspension and scratch loss, not host sleep.
        assert.ok(sandbox.startsWith(`${realpathSync(env.TMPDIR)}/`));
        assert.ok(worker.kill('SIGSTOP'));
        try {
          const contender = spawnSync(artifact.binary, ['wharfie', 'worker'], {
            cwd,
            env,
            encoding: 'utf8',
            timeout: 30_000,
            killSignal: 'SIGKILL',
          });
          assert.equal(contender.status, 78);
          assert.match(contender.stderr, /recovery-required/);
          assert.equal(
            (contender.stdout + contender.stderr).includes(secret),
            false,
          );
          rmSync(sandbox, { recursive: true });
          writeFileSync(join(cwd, 'resume'), '');
          await delay(1000);
        } finally {
          worker.kill('SIGCONT');
        }
        await until(() => {
          const { items } = json('wharfie', 'list', '--json');
          const tick = items.find(
            (item) =>
              item.runId !== named.runId &&
              item.kind === 'workflow' &&
              item.status === 'COMPLETED',
          );
          tickId = tick?.runId;
          return Boolean(tickId);
        });
      }
    }
    const killed = mode === 'helper-kill';
    if (mode !== 'locked')
      assert.ok(worker.kill(killed ? 'SIGKILL' : 'SIGTERM'));
    const [code, signal] = await Promise.race([
      closed,
      delay(50_000, undefined, { ref: false }).then(() => {
        throw new Error(`Worker shutdown timed out during ${mode}`);
      }),
    ]);
    assert.equal(signal, killed ? 'SIGKILL' : null);
    assert.equal(code, killed ? null : mode === 'locked' ? 78 : 0);
    if (helper) {
      // A live host must already have proved exit. On SIGKILL the independent
      // lease watcher still needs its own grace and escalation interval.
      const limit = performance.now() + (killed ? 5000 : 0);
      for (;;) {
        try {
          process.kill(-group, 0);
        } catch (error) {
          const errno = /** @type {NodeJS.ErrnoException} */ (error).code;
          if (errno === 'ESRCH') break;
          assert.equal(errno, 'EPERM');
        }
        assert.ok(performance.now() < limit, 'Helper group survived shutdown');
        await delay(20);
      }
      assert.equal(readFileSync(join(cwd, 'term'), 'utf8'), 'received');
      const db = new DatabaseSync(join(cwd, 'helper.db'));
      try {
        db.exec('BEGIN IMMEDIATE; ROLLBACK');
      } finally {
        db.close();
      }
      if (killed) {
        // The lock and group checks precede inspected takeover. Losing the
        // resident alone never grants permission to run a replacement.
        assert.equal(authority().authorityId, prior.authorityId);
        createPackageSeaCoordinatorHandoff().afterSigkill({
          artifactPath: artifact.binary,
          appId: 'checkpoint-worker',
          cwd,
          env,
          label: 'helper group exit and lock release',
          exit: { code, signal },
          ownership: { appId: prior.appId, sessionId: prior.coordinatorId },
        });
        json(
          'wharfie',
          'recover',
          '--run-id',
          named.runId,
          '--confirm-runner-stopped',
          '--json',
        );
      }
    }
  } finally {
    lock?.close();
    if (worker.exitCode === null && worker.signalCode === null)
      worker.kill('SIGKILL');
    await closed;
    const marker = join(cwd, 'guarded-path');
    if (mode === 'cleanup' && existsSync(marker)) {
      const guarded = readFileSync(marker, 'utf8');
      assert.ok(
        existsSync(guarded),
        'Cleanup must really fail; run as a non-root user.',
      );
      const directory = realpathSync(guarded);
      assert.ok(directory.startsWith(`${realpathSync(env.TMPDIR)}/`));
      assert.equal(basename(dirname(dirname(directory))), 'vms');
      assert.equal(basename(directory), 'guarded');
      chmodSync(directory, 0o700);
      assert.equal(log.includes(guarded), false);
    }
  }
  assert.equal(log.includes(secret), false);
  const view = inspect(named.runId);
  assert.equal(view.attempts.length, 1);
  const [attempt] = view.attempts;
  if (mode === 'locked') {
    assert.equal(view.run.cancellationRequest.requestId, 'stop-locked');
    assert.equal(view.run.status, 'BLOCKED');
    assert.equal(attempt.status, 'ABANDONED');
    assert.equal(attempt.diagnostic.category, 'cancellation-grace-timeout');
    assert.equal(attempt.diagnostic.termination, 'timeout');
    assert.equal(attempt.diagnostic.interruption, undefined);
    assert.equal(attempt.diagnostic.terminalFrame, 'none');
    const retained = authority();
    assert.equal(retained.status, 'ACTIVE');
    const replacement = spawnSync(artifact.binary, ['wharfie', 'worker'], {
      cwd,
      env,
      encoding: 'utf8',
      timeout: 15_000,
      killSignal: 'SIGKILL',
    });
    assert.equal(
      replacement.status,
      78,
      `Replacement exit: ${replacement.status}, signal: ${replacement.signal}, error: ${replacement.error?.name}`,
    );
    assert.match(replacement.stderr, /recovery-required/);
    assert.match(replacement.stderr, /coordinator inspect --json/);
    assert.equal(
      (replacement.stdout + replacement.stderr).includes(secret),
      false,
    );
    assert.deepEqual(authority(), retained);
    assert.deepEqual(inspect(named.runId), view);
    assert.deepEqual(inspect(queuedRunId).attempts, []);
    assert.equal(existsSync(join(cwd, 'progress.db')), false);
    console.log(
      mode,
      view.run.status,
      attempt.diagnostic,
      'replacement refused',
    );
    return;
  }
  if (mode === 'helper-cancel') {
    assert.equal(view.run.cancellationRequest.requestId, 'stop-helper');
  } else {
    assert.equal(view.run.cancellationRequest, undefined);
  }
  if (helper) {
    assert.equal(view.invocations.length, 1);
    if (mode === 'helper-expiry') {
      assert.equal(view.run.status, 'FAILED');
      assert.equal(view.invocations[0].terminalType, 'deadline-exceeded');
    } else if (mode === 'helper-cancel') {
      assert.equal(view.run.status, 'CANCELLED');
      assert.equal(attempt.status, 'CANCELLED');
    } else {
      assert.equal(view.run.status, 'BLOCKED');
      assert.equal(attempt.status, 'ABANDONED');
      if (mode === 'helper-drain') {
        assert.equal(attempt.diagnostic.interruption, 'resident-drain');
      } else {
        assert.equal(
          attempt.diagnostic.category,
          'resident-restart-after-start',
        );
        const decisionPath = join(cwd, 'decision.json');
        const uncertainty = view.history.find(
          (event) => event.type === 'workflow-activity-became-uncertain',
        );
        const decision = {
          runId: named.runId,
          requestId: 'verified-exclusion',
          expectedVersion: view.run.version,
          attemptId: attempt.attemptId,
          uncertaintyEventId: uncertainty.uncertaintyEventId,
          effectCheckRef: `check-${secret}`,
          reason: `stopped-${secret}`,
        };
        writeFileSync(decisionPath, JSON.stringify(decision), { mode: 0o600 });
        const retire = [
          'wharfie',
          'retire-unknown',
          '--run-id',
          named.runId,
          '--decision-file',
          decisionPath,
          '--confirm-runner-stopped',
          '--confirm-no-transcript',
          '--json',
        ];
        const missing = spawnSync(artifact.binary, retire, {
          cwd,
          env,
          encoding: 'utf8',
          timeout: 20_000,
        });
        assert.equal(missing.status, 1);
        assert.match(missing.stderr, /--confirm-helpers-stopped/);
        assert.equal((missing.stdout + missing.stderr).includes(secret), false);
        assert.deepEqual(inspect(named.runId), view);
        retire.push('--confirm-helpers-stopped');
        const alias = join(cwd, 'alias.json');
        symlinkSync(decisionPath, alias);
        for (const file of [alias, decisionPath]) {
          if (file === decisionPath) chmodSync(file, 0o644);
          const unsafe = spawnSync(
            artifact.binary,
            retire.map((arg) => (arg === decisionPath ? file : arg)),
            { cwd, env, encoding: 'utf8', timeout: 20_000 },
          );
          assert.equal(unsafe.status, 1);
          assert.match(unsafe.stderr, /private mode 0600/);
          assert.equal((unsafe.stdout + unsafe.stderr).includes(secret), false);
        }
        assert.deepEqual(inspect(named.runId), view);
        chmodSync(decisionPath, 0o600);
        const retired = json(...retire);
        assert.equal(retired.applied, true);
        assert.equal(retired.view.run.status, 'RETIRED_UNKNOWN');
        assert.equal(retired.view.run.retirement.requestId, decision.requestId);
        assert.deepEqual(retired.view.attempts, view.attempts);
        assert.deepEqual(retired.view.workflowCursor, view.workflowCursor);
        assert.deepEqual(json(...retire), { ...retired, applied: false });
        assert.deepEqual(inspect(named.runId), retired.view);
        assert.equal(start().runStatus, 'RETIRED_UNKNOWN');
        const afterRetirement = [
          'wharfie',
          'cancel',
          '--run-id',
          named.runId,
          '--request-id',
          'cancel-after-retirement',
        ];
        const cancel = json(...afterRetirement, '--json');
        assert.equal(cancel.outcome, 'outcome-uncertain');
        assert.equal(cancel.delivery, 'not-required');
        const human = runCommand(artifact.binary, afterRetirement, {
          cwd,
          env,
          capture: true,
          timeoutMs: 20_000,
          killSignal: 'SIGKILL',
        });
        assert.equal((human.stdout + human.stderr).includes(secret), false);
        assert.match(
          human.stdout + human.stderr,
          /retired with an unknown outcome/,
        );
        assert.deepEqual(inspect(named.runId), retired.view);
        const output = json(
          'wharfie',
          'output',
          '--run-id',
          named.runId,
          '--confirm-sensitive-output',
          '--json',
        );
        assert.equal(output.terminal, null);
        assert.deepEqual(output.outputs, []);
        console.log('retire-unknown', 'verified handoff and receipt replay');
      }
    }
  } else if (timed) {
    assert.equal(attempt.deadlineUnixMs, attempt.startedAt + 4000);
    assert.equal(
      readFileSync(join(cwd, 'deadline'), 'utf8'),
      String(attempt.deadlineUnixMs),
    );
    assert.equal(view.invocations.length, 1);
    const output = json(
      'wharfie',
      'output',
      '--run-id',
      named.runId,
      '--confirm-sensitive-output',
      '--json',
    );
    assert.deepEqual(output.outputs, []);
    if (mode === 'expiry') {
      assert.equal(view.run.status, 'FAILED');
      assert.equal(attempt.status, 'FAILED');
      assert.equal(attempt.diagnostic, undefined);
      assert.equal(view.invocations[0].terminalType, 'deadline-exceeded');
      assert.equal(output.terminal.type, 'deadline-exceeded');
      const logs = json(
        'wharfie',
        'logs',
        '--run-id',
        named.runId,
        '--attempt-id',
        attempt.attemptId,
        '--confirm-sensitive-output',
        '--json',
      );
      assert.equal(logs.items.length, 1);
      assert.equal(logs.items[0].message, 'deadline cleanup');
      assert.equal(
        output.terminal.error.details.deadlineUnixMs,
        attempt.deadlineUnixMs,
      );
    } else {
      assert.equal(view.run.status, 'BLOCKED');
      assert.equal(attempt.status, 'ABANDONED');
      assert.equal(attempt.diagnostic.category, 'deadline-exceeded');
      assert.equal(attempt.diagnostic.startFrame, 'sent');
      assert.equal(attempt.diagnostic.terminalFrame, 'none');
      assert.equal(view.invocations[0].terminalType, undefined);
      assert.equal(output.terminal, null);
    }
  } else if (mode === 'cleanup') {
    assert.equal(log.split('[worker:cleanup]').length - 1, 1);
    assert.equal(
      view.run.status,
      'COMPLETED',
      `Scratch removal lost the terminal: ${attempt.diagnostic?.category}`,
    );
    assert.equal(attempt.status, 'COMPLETED');
    assert.equal(
      view.history.filter(
        (event) => event.type === 'workflow-activity-succeeded',
      ).length,
      1,
    );
  } else if (mode === 'pause') {
    assert.equal(view.run.status, 'COMPLETED');
    const scheduled = inspect(tickId);
    assert.equal(scheduled.run.trigger.cause.scheduleId, 'minute');
    assert.equal(scheduled.attempts.length, 1);
    assert.equal(scheduled.run.status, 'COMPLETED');
    assert.equal(readFileSync(join(cwd, 'supervised-page'), 'utf8'), 'yes');
  } else {
    assert.equal(view.run.status, 'BLOCKED');
    assert.equal(attempt.status, 'ABANDONED');
    assert.ok(attempt.diagnostic, `Missing ${mode} transport diagnostic`);
    assert.equal(attempt.diagnostic.startFrame, 'sent');
    assert.equal(attempt.diagnostic.terminalFrame, 'none');
    if (mode === 'drain') {
      assert.equal(attempt.diagnostic.category, 'cancellation-grace-timeout');
      assert.equal(attempt.diagnostic.interruption, 'resident-drain');
    } else {
      assert.equal(attempt.diagnostic.category, 'worker-exit');
      assert.equal(attempt.diagnostic.exitClass, 'nonzero');
    }
  }
  assert.equal(start().reused, true);
  assert.deepEqual(inspect(named.runId).attempts, view.attempts);
  if (mode === 'exit') {
    // Reopen after the writer exited post-COMMIT. Queue a conflicting slot
    // first, then lose an audit and require the next read-only slot to pass.
    const nextWriter = start('cleanup');
    const audit = (/** @type {string} */ key) =>
      json(
        'wharfie',
        'start',
        '--workflow',
        'audit',
        '--input',
        JSON.stringify({ mode: key }),
        '--idempotency-key',
        key,
        '--json',
      );
    const lostAudit = audit('lost-audit');
    const nextAudit = audit('next-audit');
    // Wait for an actual missed minute. Neither the fenced writer nor the
    // runnable, unrelated audit may be driven by a named foreground run.
    const cursor = await minuteCursor(env.WHARFIE_DATA_ROOT);
    const dueAt = cursor.horizon + 60_000;
    assert.ok(dueAt <= Date.now() + 60_000);
    if (dueAt > Date.now()) await delay(dueAt - Date.now() + 50);
    assert.ok(Date.now() >= dueAt);
    // `start` is a different actor. Replay the identical foreground request.
    const foreground = (name = 'foreground-audit') => {
      const { stdout, stderr } = runCommand(
        artifact.binary,
        ['wharfie', 'run', '--name', name],
        { cwd, env, capture: true, timeoutMs: 30_000, killSignal: 'SIGKILL' },
      );
      assert.equal((stdout + stderr).includes(secret), false);
      assert.ok(stdout.includes(`Completed ${name}`));
      return stdout + stderr;
    };
    const runId = createWorkflowRunId({
      appId: 'checkpoint-worker',
      idempotencyKey: 'foreground-audit',
    });
    assert.ok(foreground().includes(runId));
    const retained = inspect(runId);
    assert.equal(retained.run.status, 'COMPLETED');
    assert.equal(retained.attempts.length, 1);
    assert.match(foreground(), /Resuming foreground-audit/);
    assert.deepEqual(inspect(runId), retained);
    assert.deepEqual(await minuteCursor(env.WHARFIE_DATA_ROOT), cursor);
    assert.deepEqual(inspect(nextWriter.runId).attempts, []);
    assert.deepEqual(inspect(lostAudit.runId).attempts, []);
    assert.deepEqual(inspect(nextAudit.runId).attempts, []);
    console.log('foreground', 'due cursor and unrelated queue preserved');
    const replacement = spawn(artifact.binary, ['wharfie', 'worker'], {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stopped = once(replacement, 'close');
    let diagnostics = '';
    for (const stream of [replacement.stdout, replacement.stderr]) {
      stream.on('data', (chunk) => {
        diagnostics += chunk;
      });
    }
    try {
      const limit = Date.now() + 30_000;
      while (inspect(nextAudit.runId).run.status === 'RUNNING') {
        assert.equal(replacement.exitCode, null);
        assert.ok(Date.now() < limit, 'Independent audit starved');
        await delay(250);
      }
      assert.equal(inspect(lostAudit.runId).run.status, 'BLOCKED');
      assert.equal(inspect(nextAudit.runId).run.status, 'COMPLETED');
      const resident = authority();
      assert.equal(resident.status, 'ACTIVE');
      const followed = createWorkflowRunId({
        appId: 'checkpoint-worker',
        idempotencyKey: 'resident-audit',
      });
      assert.ok(foreground('resident-audit').includes(followed));
      assert.equal(inspect(followed).attempts.length, 1);
      assert.equal(authority().authorityId, resident.authorityId);
      assert.deepEqual(inspect(nextWriter.runId).attempts, []);
      assert.deepEqual(inspect(named.runId), view);
      assert.ok(replacement.kill('SIGTERM'));
      assert.deepEqual(await stopped, [0, null]);
    } finally {
      if (replacement.exitCode === null && replacement.signalCode === null)
        replacement.kill('SIGKILL');
      await stopped;
    }
    assert.equal(diagnostics.includes(secret), false);
    const manual = spawnSync(
      artifact.binary,
      [
        'wharfie',
        'activity',
        'run',
        '--activity',
        'advance',
        '--input',
        '{"mode":"direct"}',
        '--idempotency-key',
        'conflicting-foreground',
        '--json',
      ],
      { cwd, env, encoding: 'utf8', timeout: 20_000 },
    );
    assert.equal(manual.status, 1);
    assert.match(manual.stderr, /unresolved writer/i);
    assert.equal((manual.stderr + manual.stdout).includes(secret), false);
    console.log(
      'next-slot',
      'writers fenced, independent and foreground audits completed under the same resident',
    );
  }
  if (mode !== 'drain' && !timed && !helper) {
    const db = new DatabaseSync(join(cwd, 'progress.db'), { readOnly: true });
    try {
      const pages = db.prepare('SELECT * FROM pages ORDER BY cursor').all();
      assert.deepEqual(
        pages.map((page) => page.cursor),
        pages.map((_, i) => (i + 1) * 2),
      );
      for (const expected of mode === 'pause'
        ? ['cli', 'direct', 'pause', 'tick']
        : [mode]) {
        assert.equal(pages.filter((page) => page.mode === expected).length, 1);
      }
      assert.equal(
        db
          .prepare('SELECT count(*) AS n FROM items WHERE body LIKE ?')
          .get(`${secret}:%`).n,
        pages.length * 2,
      );
    } finally {
      db.close();
    }
  }
  console.log(
    mode,
    view.run.status,
    attempt.diagnostic ||
      view.invocations[0].terminalType ||
      (helper
        ? 'group gone, lock available'
        : mode === 'cleanup'
          ? 'verified terminal and cleanup warning'
          : 'real tick and checkpoint verified'),
  );
}

/**
 * Pause during a live attempt, drain accepted work, and restart with a real
 * missed UTC minute. Verify the operator commands using only the moved app.
 * @param {string} root - Isolated temporary volume.
 * @param {ReturnType<typeof build>} artifact - Relocated binary.
 */
async function exerciseAdmission(root, artifact) {
  let binary = artifact.binary;
  const cwd = join(root, 'admission');
  const env = {
    HOME: cwd,
    TMPDIR: join(cwd, 'tmp'),
    PATH: join(cwd, 'empty-bin'),
    WHARFIE_DATA_ROOT: join(cwd, 'state'),
    CHECKPOINT_FIXTURE_ROOT: cwd,
    CHECKPOINT_FIXTURE_SECRET: `private-${randomUUID()}`,
  };
  mkdirSync(cwd, { mode: 0o700 });
  mkdirSync(env.TMPDIR);
  mkdirSync(env.PATH);
  /**
   * @param {string[]} args - Public operator arguments.
   * @param {number} [expected] - Expected exit status.
   * @returns {Record<string, any>} - Parsed public response on success.
   */
  function command(args, expected = 0) {
    const { status, stdout, stderr } = spawnSync(
      binary,
      ['wharfie', ...args, '--json'],
      { cwd, env, encoding: 'utf8', timeout: 20_000, killSignal: 'SIGKILL' },
    );
    assert.equal(
      (stdout + stderr).includes(env.CHECKPOINT_FIXTURE_SECRET),
      false,
    );
    assert.equal(status, expected, `${args[0]}: ${stderr}`);
    return expected === 0 ? JSON.parse(stdout) : {};
  }
  const start = (/** @type {string} */ mode, expected = 0) =>
    command(
      [
        'start',
        '--workflow',
        'page',
        '--input',
        JSON.stringify({ mode }),
        '--idempotency-key',
        mode,
      ],
      expected,
    );
  const inspect = (/** @type {string} */ runId) =>
    command(['inspect', '--run-id', runId]);
  const status = () => command(['admission', 'status']);
  const pause = ['admission', 'pause', '--if-version', '0'];
  const resume = ['admission', 'resume', '--if-version', '1'];
  const active = start('pause');
  const queued = start('direct');
  const initial = status();
  assert.equal(initial.version, 0);
  assert.equal(initial.selectedRevisionId, null);
  command(pause, 1);
  /** @param {() => Promise<void>} check - Verify this lifetime. */
  async function withWorker(check) {
    const worker = spawn(binary, ['wharfie', 'worker'], {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let log = '';
    const closed = once(worker, 'close');
    for (const stream of [worker.stdout, worker.stderr]) {
      stream.on('data', (chunk) => {
        log += chunk;
      });
    }
    try {
      await check();
      assert.ok(worker.kill('SIGTERM'));
      assert.deepEqual(await closed, [0, null]);
      assert.equal(log.includes(env.CHECKPOINT_FIXTURE_SECRET), false);
    } finally {
      if (worker.exitCode === null && worker.signalCode === null)
        worker.kill('SIGKILL');
      await closed;
    }
  }
  /** @param {() => boolean} predicate - Public state or fixture marker. */
  async function until(predicate) {
    const deadline = Date.now() + 30_000;
    while (!predicate()) {
      assert.ok(Date.now() < deadline, 'Admission verification timed out');
      await delay(250);
    }
  }
  await withWorker(async () => {
    await until(() => existsSync(join(cwd, 'entered')));
    const closed = command(pause);
    assert.equal(closed.state, 'CLOSED');
    assert.equal(closed.version, 1);
    assert.deepEqual(command(pause), closed);
    assert.ok(status().quiescence.blockerCount >= 2);
    assert.equal(start('direct').reused, true);
    assert.equal(inspect(queued.runId).attempts.length, 0);
    start('refused', 1);
    command(
      ['submit', '--activity', 'advance', '--idempotency-key', 'refused'],
      1,
    );
    writeFileSync(join(cwd, 'resume'), '');
    await until(() => status().quiescence.quiescent);
    for (const item of [active, queued]) {
      const run = inspect(item.runId);
      assert.equal(run.run.status, 'COMPLETED');
      assert.equal(run.attempts.length, 1);
    }
  });
  const stopped = status();
  assert.equal(stopped.state, 'CLOSED');
  assert.equal(stopped.pausedRevisionId, artifact.revisionId);
  assert.equal(stopped.selectedRevisionId, null);
  start('offline-refused', 1);
  command(resume, 1);
  const { horizon } = stopped.schedules[0];
  assert.ok(Number.isSafeInteger(horizon) && horizon <= Date.now());
  if (horizon + 60_000 > Date.now()) await delay(horizon + 60_100 - Date.now());
  await withWorker(async () => {
    await until(() => status().lifecycle?.status === 'READY');
    const current = status();
    assert.equal(current.state, 'CLOSED');
    assert.equal(current.version, 1);
    assert.equal(current.schedules[0].horizon, horizon);
    assert.ok(current.schedules[0].due > horizon);
    assert.equal(
      current.quiescence.scannedRunCount,
      stopped.quiescence.scannedRunCount,
    );
    const opened = command(resume);
    assert.equal(opened.state, 'OPEN');
    assert.equal(opened.version, 3);
    assert.deepEqual(command(resume), opened);
    assert.equal(status().selectedRevisionId, artifact.revisionId);
    command(pause, 1);
    await until(() => status().schedules[0].last?.scheduledAt > horizon);
    const { last, next } = status().schedules[0];
    assert.equal(
      last.skipped?.count ?? 0,
      (last.scheduledAt - horizon) / 60_000 - 1,
    );
    assert.ok(next > last.scheduledAt);
    await until(() => inspect(last.runId).run.status === 'COMPLETED');
    assert.equal(inspect(last.runId).attempts.length, 1);
    assert.equal(start('refused').reused, false);
    assert.equal(
      command(['admission', 'pause', '--if-version', '3']).version,
      4,
    );
    await until(() => status().quiescence.quiescent);
  });
  console.log(
    'admission',
    'pause, drain, replay, restart and catch-up verified',
  );
  const watermark = status().schedules[0].horizon;
  const upgrade = build(root, true);
  assert.notEqual(upgrade.revisionId, artifact.revisionId);
  console.log('upgrade', upgrade.revisionId, upgrade.artifactId);
  binary = upgrade.binary;
  const gate = join(cwd, 'hold-tick');
  writeFileSync(gate, '');
  const due = watermark + 60_000;
  if (Date.now() < due) await delay(due - Date.now() + 100);
  const ready = () => status().lifecycle?.status === 'READY';
  /**
   * @param {string} source - Exact previously selected revision.
   * @param {number} version - Paused generation.
   */
  function handoff(source, version) {
    const before = status();
    assert.equal(before.pausedRevisionId, source);
    assert.deepEqual(before.resetSchedules, ['probe']);
    const args = [
      'admission',
      'handoff',
      '--if-version',
      String(version),
      '--from-revision',
      source,
    ];
    command(args, 1);
    assert.equal(status().state, 'CLOSED');
    const accepted = [...args, '--reset-schedule', 'probe'];
    const changed = command(accepted);
    assert.equal(changed.state, 'OPEN');
    assert.equal(changed.version, version + 2);
    assert.deepEqual(command(accepted), changed);
    assert.equal(status().selectedRevisionId, changed.revisionId);
  }
  await withWorker(async () => {
    await until(ready);
    assert.equal(status().schedules[0].binding, 'transferable');
    handoff(artifact.revisionId, 4);
    await until(() => existsSync(join(cwd, 'tick-start')));
    const began = Number(readFileSync(join(cwd, 'tick-start'), 'utf8'));
    const activeTick = status().schedules[0].last;
    assert.ok(activeTick.scheduledAt >= due);
    assert.equal(
      activeTick.skipped?.count ?? 0,
      (activeTick.scheduledAt - due) / 60_000,
    );
    // Hold the real activity for more than two full periods; the next
    // independent run has a 150 s scheduled-minute-to-start budget.
    await delay(121_000);
    const during = status();
    assert.ok(Date.now() - began > 120_000);
    assert.equal(during.quiescence.nonterminalRunCount, 2);
    const [slow, fast] = during.schedules;
    assert.deepEqual(slow.last, activeTick);
    assert.ok(slow.earlierDueCount >= 1);
    assert.equal(fast.scheduleId, 'probe');
    assert.deepEqual(inspect(fast.last.runId).attempts, []);
    rmSync(gate);
    await until(() => inspect(fast.last.runId).run.status === 'COMPLETED');
    const latency =
      inspect(fast.last.runId).attempts[0].startedAt - fast.last.scheduledAt;
    assert.ok(
      latency >= 0 && latency <= 150_000,
      `Probe delayed ${latency} ms`,
    );
    await until(() => status().schedules[0].horizon > slow.horizon);
    assert.equal(
      command(['admission', 'pause', '--if-version', '6']).version,
      7,
    );
    await until(() => status().quiescence.quiescent);
    const latest = status().schedules[0].last;
    assert.ok(latest.scheduledAt >= slow.due);
    assert.equal(
      latest.skipped.count,
      (latest.scheduledAt - slow.horizon) / 60_000 - 1,
    );
    assert.equal(inspect(latest.runId).run.status, 'COMPLETED');
    console.log(
      'coalesced',
      latest.skipped.count,
      'skipped, probe delay ms',
      latency,
    );
  });
  const prior = status().schedules[0].horizon;
  binary = artifact.binary;
  if (Date.now() < prior + 60_000) await delay(prior + 60_100 - Date.now());
  await withWorker(async () => {
    await until(ready);
    handoff(upgrade.revisionId, 7);
    await until(() => status().schedules[0].last?.scheduledAt > prior);
    const { last } = status().schedules[0];
    await until(() => inspect(last.runId).run.status === 'COMPLETED');
    assert.equal(inspect(last.runId).attempts.length, 1);
    assert.equal(inspect(last.runId).run.revisionId, artifact.revisionId);
  });
  binary = upgrade.binary;
  const obsolete = status();
  assert.equal(obsolete.revisionId, upgrade.revisionId);
  assert.equal(obsolete.selectedRevisionId, artifact.revisionId);
  start('obsolete-revision', 1);
  console.log('rollback', 'restored the old revision, excluded stale starts');
}

/**
 * The verifier is the stable parent. Stop the helper supervisor independently
 * of its resident to hold the group open past host death. No replacement may
 * acquire until the original group has disappeared.
 * @param {string} root - Isolated temporary volume.
 * @param {ReturnType<typeof build>} artifact - Relocated binary.
 */
async function exerciseSupervision(root, artifact) {
  const cwd = join(root, 'supervision');
  const profile = join(cwd, 'supervisor.json');
  const env = {
    HOME: cwd,
    TMPDIR: join(cwd, 'tmp'),
    PATH: join(cwd, 'empty-bin'),
    WHARFIE_DATA_ROOT: join(cwd, 'state'),
    CHECKPOINT_FIXTURE_ROOT: cwd,
    CHECKPOINT_FIXTURE_SECRET: `private-${randomUUID()}`,
  };
  mkdirSync(cwd, { mode: 0o700 });
  mkdirSync(env.TMPDIR);
  mkdirSync(env.PATH);
  /**
   * @param {...string} args - Operator command.
   * @returns {Record<string, any>} - Verified operator response.
   */
  function json(...args) {
    const { stdout, stderr } = runCommand(
      artifact.binary,
      ['wharfie', ...args, '--json'],
      {
        cwd,
        env,
        capture: true,
        timeoutMs: 20_000,
        killSignal: 'SIGKILL',
      },
    );
    assert.equal(
      (stdout + stderr).includes(env.CHECKPOINT_FIXTURE_SECRET),
      false,
    );
    return JSON.parse(stdout);
  }
  const authority = () => json('coordinator', 'inspect').observedAuthority;
  const start = (/** @type {string} */ mode) =>
    json(
      'start',
      '--workflow',
      'page',
      '--idempotency-key',
      mode,
      '--input',
      JSON.stringify({ mode }),
    ).runId;
  const inspect = (/** @type {string} */ runId) =>
    json('inspect', '--run-id', runId);
  const runId = start('helper-kill');
  const queued = start('cleanup');
  const args = ['wharfie', 'worker', '--supervised', profile];
  const children = new Set();
  let output = '';
  /**
   * @param {string[]} argv - Packaged resident arguments.
   * @returns {{child: import('node:child_process').ChildProcess, closed: Promise<any[]>}} - Process and exit observation.
   */
  function launch(argv) {
    const child = spawn(artifact.binary, argv, {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.add(child);
    for (const stream of [child.stdout, child.stderr]) {
      stream.on('data', (chunk) => {
        output += chunk;
      });
    }
    const closed = once(child, 'close');
    child.once('close', () => children.delete(child));
    return { child, closed };
  }
  /** @param {() => boolean} predicate - External proof. */
  async function until(predicate) {
    const until = Date.now() + 35_000;
    while (!predicate()) {
      assert.ok(Date.now() < until, 'Timed out waiting for supervised worker');
      await delay(100);
    }
  }
  /** @param {string[]} argv - Refused replacement. */
  function refused(argv) {
    const result = spawnSync(artifact.binary, argv, {
      cwd,
      env,
      encoding: 'utf8',
      timeout: 15_000,
      killSignal: 'SIGKILL',
    });
    assert.equal(
      result.status,
      78,
      `Expected recovery-required: ${result.status}`,
    );
    assert.match(result.stderr, /recovery-required/);
    assert.equal(
      (result.stdout + result.stderr).includes(env.CHECKPOINT_FIXTURE_SECRET),
      false,
    );
  }
  const writer = join(cwd, 'writer');
  let suspended = 0;
  try {
    refused(args);
    const first = launch(['wharfie', 'worker', '--enroll-supervisor', profile]);
    await until(() => existsSync(writer) || first.child.exitCode !== null);
    assert.equal(
      first.child.exitCode,
      null,
      'Supervised worker did not enroll',
    );
    assert.equal(statSync(profile).mode & 0o777, 0o600);
    const prior = authority();
    assert.equal(prior.status, 'ACTIVE');
    const retained = readFileSync(profile, 'utf8');
    const { record } = JSON.parse(retained);
    assert.equal(record.pid, first.child.pid);
    assert.deepEqual(record.authority, prior);
    assert.equal(retained.includes(env.CHECKPOINT_FIXTURE_SECRET), false);
    const ps = spawnSync(
      '/bin/ps',
      ['-o', 'pgid=', '-p', readFileSync(writer, 'utf8')],
      { encoding: 'utf8' },
    );
    const group = Number(ps.stdout.trim());
    assert.ok(
      Number.isSafeInteger(group) && group > 1 && group !== first.child.pid,
    );
    assert.equal(record.group, group);
    assert.ok(first.child.kill('SIGSTOP'));
    try {
      refused(args);
    } finally {
      first.child.kill('SIGCONT');
    }
    process.kill(group, 'SIGSTOP');
    suspended = group;
    assert.ok(first.child.kill('SIGKILL'));
    assert.deepEqual(await first.closed, [null, 'SIGKILL']);
    refused(args);
    assert.deepEqual(authority(), prior);
    assert.deepEqual(inspect(queued).attempts, []);
    // Removing the group and recomputing a valid file checksum must not
    // release the pin while a writer still holds the real destination.
    const locked = new DatabaseSync(join(cwd, 'helper.db'));
    try {
      assert.throws(() => locked.exec('BEGIN IMMEDIATE'), /locked/);
      const edited = { ...record, group: null };
      const checksum = createHash('sha256')
        .update(JSON.stringify(edited))
        .digest('hex');
      writeFileSync(profile, JSON.stringify({ record: edited, checksum }));
      refused(args);
      assert.deepEqual(authority(), prior);
      assert.throws(() => locked.exec('BEGIN IMMEDIATE'), /locked/);
    } finally {
      writeFileSync(profile, retained);
      locked.close();
    }
    const copy = join(cwd, 'copy.json');
    copyFileSync(profile, copy);
    refused([...args.slice(0, -1), copy]);
    assert.deepEqual(authority(), prior);
    // Keep the lease watcher stopped until one replacement holds the store
    // and the competing process has been refused.
    const contenders = [launch(args), launch(args)];
    await until(() => contenders.some(({ child }) => child.exitCode !== null));
    const loser = contenders.find(({ child }) => child.exitCode !== null);
    const winner = contenders.find(({ child }) => child.exitCode === null);
    assert.ok(loser && winner);
    assert.deepEqual(await loser.closed, [78, null]);
    const { controlPath } = createLocalAppStorageLayout({
      appId: 'checkpoint-worker',
      dataRoot: env.WHARFIE_DATA_ROOT,
    });
    const store = join(controlPath, 'lmdb');
    // Host endpoint contention can refuse the other process before the
    // winner opens LMDB. Wait for its record, then prove actual exclusion.
    assert.ok(winner.child.pid);
    await until(() => {
      assert.equal(winner.child.exitCode, null);
      assert.equal(winner.child.signalCode, null);
      return readLmdbHolderRecord(store)?.pid === winner.child.pid;
    });
    assert.throws(
      () =>
        tryAcquireLmdbHolderLock(store, {
          exclusive: false,
          readOnly: true,
        })?.release(),
      LocalStoreBusyError,
    );
    assert.equal(readFileSync(profile, 'utf8'), retained);
    process.kill(group, 'SIGCONT');
    suspended = 0;
    await until(
      () =>
        JSON.parse(readFileSync(profile, 'utf8')).record.pid ===
        winner.child.pid,
    );
    await until(() => inspect(runId).run.status === 'BLOCKED');
    assert.throws(() => process.kill(-group, 0), { code: 'ESRCH' });
    const db = new DatabaseSync(join(cwd, 'helper.db'));
    try {
      db.exec('BEGIN IMMEDIATE; ROLLBACK');
    } finally {
      db.close();
    }
    const replacement = authority();
    assert.equal(replacement.status, 'ACTIVE');
    assert.equal(replacement.epoch, prior.epoch + 1);
    assert.notEqual(replacement.coordinatorId, prior.coordinatorId);
    assert.equal(inspect(runId).attempts.length, 1);
    assert.deepEqual(inspect(queued).attempts, []);
    assert.ok(winner.child.kill('SIGTERM'));
    assert.deepEqual(await winner.closed, [0, null]);
    assert.equal(authority().status, 'RELEASED');
    refused(['wharfie', 'worker', '--enroll-supervisor', profile]);
    const finalProfile = readFileSync(profile, 'utf8');
    try {
      writeFileSync(profile, retained);
      refused(args);
      assert.equal(authority().epoch, replacement.epoch);
    } finally {
      writeFileSync(profile, finalProfile);
    }
    const clean = launch(args);
    await until(() => {
      const binding = JSON.parse(readFileSync(profile, 'utf8')).record;
      return binding.pid === clean.child.pid || clean.child.exitCode !== null;
    });
    assert.equal(clean.child.exitCode, null);
    assert.equal(authority().epoch, replacement.epoch + 1);
    assert.deepEqual(inspect(queued).attempts, []);
    assert.ok(clean.child.kill('SIGTERM'));
    assert.deepEqual(await clean.closed, [0, null]);
    assert.equal(authority().status, 'RELEASED');
    assert.equal(output.includes(env.CHECKPOINT_FIXTURE_SECRET), false);
    console.log(
      'supervised',
      'paused owner, orphan and stale profiles refused; one replacement, clean restart, no redispatch',
    );
  } finally {
    if (suspended) process.kill(suspended, 'SIGCONT');
    for (const child of children) child.kill('SIGKILL');
    await Promise.all([...children].map((child) => once(child, 'close')));
  }
}

/** @param {string} root - Disposable fixture directory. */
async function verify(root) {
  const { values } = parseArgs({
    options: {
      'macos-login': { type: 'boolean' },
      'macos-upgrade': { type: 'boolean' },
      'macos-signing-identity': { type: 'string' },
    },
  });
  const identityHash = values['macos-signing-identity'];
  if (values['macos-login']) {
    assert.equal(process.platform, 'darwin', 'Requires a signed-in Mac.');
    if (identityHash !== undefined)
      assert.match(identityHash, /^[a-f0-9]{40}$/i);
    const initial = build(root, false, { identityHash });
    const upgrade = build(root, true, { identityHash });
    await verifyMacOSLogin({
      root,
      initial,
      upgrade,
      identityHash,
      minuteCursor,
    });
    return;
  }
  assert.equal(
    identityHash,
    undefined,
    'Use a signing pin with --macos-login.',
  );
  if (values['macos-upgrade']) {
    assert.equal(process.platform, 'darwin', 'Requires macOS.');
    const initial = build(root);
    await verifyMacOSUpgrade({ root, initial, upgrade: build(root, true) });
    return;
  }
  const artifact = build(root);
  console.log(
    process.version,
    process.platform,
    process.arch,
    artifact.revisionId,
    artifact.artifactId,
  );
  await exerciseSupervision(root, artifact);
  await exerciseAdmission(root, artifact);
  for (const mode of /** @type {const} */ ([
    'helper-expiry',
    'helper-cancel',
    'helper-kill',
    'helper-drain',
    'expiry',
    'stuck',
    'locked',
    'exit',
    'cleanup',
    'drain',
    'pause',
  ])) {
    await exercise(root, artifact, mode);
  }
}

const root = realpathSync(mkdtempSync(join(tmpdir(), 'wharfie-checkpoint-')));
try {
  await verify(root);
} finally {
  rmSync(root, { recursive: true, force: true });
}

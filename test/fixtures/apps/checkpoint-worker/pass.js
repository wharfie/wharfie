import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { exit } from 'node:process';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';

/** @returns {{mode: string}} - One read-only, named foreground audit. */
export function toDurableInput() {
  return { mode: 'foreground-audit' };
}

/**
 * A fresh read-only slot must obtain exclusion and observe exactly the first
 * page. Never use the old attempt's survival or exit code as domain evidence.
 * @param {{mode: string}} input - Synthetic crash or inspection.
 * @returns {{count: number}} - Checked rows.
 */
export function audit({ mode }) {
  const root = process.env.CHECKPOINT_FIXTURE_ROOT;
  if (!root) throw new Error('Missing checkpoint fixture root.');
  if (mode === 'probe') {
    if (!existsSync(join(root, 'progress.db')))
      throw new Error('Missing store.');
    return { count: 1 };
  }
  const db = new DatabaseSync(join(root, 'progress.db'));
  try {
    db.exec('BEGIN IMMEDIATE');
    if (mode === 'lost-audit') exit(17);
    const count = db.prepare('SELECT count(*) AS n FROM items').get()?.n;
    if (count !== 2) throw new Error('Unexpected checkpoint contents.');
    return { count };
  } finally {
    db.close();
  }
}

/**
 * Read one bounded page from the relocated executable's helper. Keep a larger
 * synthetic backlog than one observation and publish the cursor with the rows.
 * @param {{mode: string}} input - Scenario selected by the verifier.
 * @param {import('../../../../src/app.js').ActivityRuntime} [runtime] - Authored activity context.
 * @returns {Promise<{count: number}>} - Public counters only.
 */
export async function advance({ mode }, runtime) {
  const root = process.env.CHECKPOINT_FIXTURE_ROOT;
  if (!root) throw new Error('Missing checkpoint fixture root.');
  if (mode.startsWith('helper-')) {
    if (!runtime?.helpers) throw new Error('Helper supervision unavailable.');
    await runtime.helpers.run({
      executable: process.execPath,
      args: ['hold-lock'],
      env: {
        HOME: root,
        TMPDIR: join(root, 'tmp'),
        CHECKPOINT_FIXTURE_ROOT: root,
        CHECKPOINT_FIXTURE_SECRET: process.env.CHECKPOINT_FIXTURE_SECRET || '',
      },
      timeoutMs: 60_000,
    });
    throw new Error('Helper returned before interruption.');
  }
  if (mode === 'expiry' || mode === 'stuck') {
    if (!runtime?.invocation.deadlineUnixMs) {
      throw new Error('Missing deadline.');
    }
    writeFileSync(
      join(root, 'deadline'),
      String(runtime.invocation.deadlineUnixMs),
      {
        flag: 'wx',
        mode: 0o600,
      },
    );
    // Only the cooperative variant can close its transcript before grace ends.
    try {
      await delay(
        60_000,
        undefined,
        mode === 'expiry' ? { signal: runtime.signal } : {},
      );
    } finally {
      if (runtime.signal.aborted) runtime.logger.info('deadline cleanup');
    }
    throw new Error('Deadline did not stop this pass.');
  }
  if (mode === 'locked') {
    // A second process holds the write lock. SQLite's busy handler sleeps in
    // native code where a JavaScript abort cannot interrupt the worker.
    const busy = new DatabaseSync(join(root, 'busy.db'));
    try {
      busy.exec('PRAGMA busy_timeout = 45000');
      writeFileSync(join(root, 'entered'), process.cwd(), {
        flag: 'wx',
        mode: 0o600,
      });
      busy.exec('BEGIN IMMEDIATE');
      throw new Error('Lock returned before worker termination.');
    } finally {
      busy.close();
    }
  }
  if (mode === 'tick' && existsSync(join(root, 'hold-tick'))) {
    writeFileSync(join(root, 'tick-start'), String(Date.now()), { flag: 'wx' });
    const limit = Date.now() + 180_000;
    while (existsSync(join(root, 'hold-tick'))) {
      if (Date.now() >= limit) throw new Error('Slow schedule test expired.');
      await delay(100);
    }
  }
  if (mode === 'drain' || mode === 'pause') {
    writeFileSync(join(root, 'entered'), process.cwd(), {
      flag: 'wx',
      mode: 0o600,
    });
    // No helper is left running while testing forced drain.
    if (mode === 'drain') await delay(60_000);
    while (!existsSync(join(root, 'resume'))) await delay(25);
  }
  const db = new DatabaseSync(join(root, 'progress.db'));
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS pages (cursor INTEGER PRIMARY KEY, mode TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS items (id INTEGER PRIMARY KEY, body TEXT NOT NULL);
    `);
    const cursor = Number(
      db.prepare('SELECT coalesce(max(cursor), 0) AS n FROM pages').get()?.n,
    );
    const args = ['emit-page', String(cursor)];
    // Exercise the successful private return path in the scheduled worker.
    // The ordinary CLI and the scratch-loss control have no usable sandbox.
    const page = JSON.parse(
      mode === 'tick' && runtime?.helpers
        ? await runtime.helpers.run({
            executable: process.execPath,
            args,
            env: {
              HOME: root,
              TMPDIR: join(root, 'tmp'),
              CHECKPOINT_FIXTURE_SECRET:
                process.env.CHECKPOINT_FIXTURE_SECRET || '',
              SUPERVISED_PAGE: root,
            },
            timeoutMs: 10_000,
          })
        : execFileSync(process.execPath, args, {
            encoding: 'utf8',
            timeout: 10_000,
            maxBuffer: 512 * 1024,
            stdio: ['ignore', 'pipe', 'pipe'],
          }),
    );
    db.exec('BEGIN IMMEDIATE');
    const insert = db.prepare('INSERT INTO items VALUES (?, ?)');
    for (const row of page) insert.run(row.id, row.body);
    db.prepare('INSERT INTO pages VALUES (?, ?)').run(
      cursor + page.length,
      mode,
    );
    db.exec('COMMIT');
    // A real worker exit after a domain commit, before a protocol terminal.
    if (mode === 'exit') exit(17);
    if (mode === 'cleanup') {
      // Force a real EACCES during host cleanup, after this handler has
      // returned its result. The verifier restores access after worker exit.
      const guarded = join(process.cwd(), 'guarded');
      mkdirSync(guarded, { mode: 0o700 });
      writeFileSync(join(guarded, 'probe'), 'synthetic');
      writeFileSync(join(root, 'guarded-path'), guarded, {
        flag: 'wx',
        mode: 0o600,
      });
      chmodSync(guarded, 0o500);
    }
    return { count: page.length };
  } finally {
    db.close();
  }
}

/**
 * @param {string[]} [argv] - Packaged CLI arguments.
 * @returns {Promise<void>}
 */
export async function main(argv = process.argv) {
  if (argv[2] === 'hold-lock' || argv[2] === 'lock-writer') {
    const root = process.env.CHECKPOINT_FIXTURE_ROOT;
    if (!root) throw new Error('Missing helper fixture root.');
    if (argv[2] === 'hold-lock') {
      const writer = spawn(process.execPath, ['lock-writer'], {
        stdio: 'inherit',
      });
      process.on('SIGTERM', () => {});
      await new Promise((resolve) => writer.once('exit', resolve));
      return;
    }
    const db = new DatabaseSync(join(root, 'helper.db'));
    try {
      db.exec('BEGIN IMMEDIATE');
      process.on('SIGTERM', () => {
        writeFileSync(join(root, 'term'), 'received');
      });
      process.stdout.write(String(process.env.CHECKPOINT_FIXTURE_SECRET));
      process.stderr.write(String(process.env.CHECKPOINT_FIXTURE_SECRET));
      writeFileSync(join(root, 'writer'), String(process.pid), { flag: 'wx' });
      // Ignore TERM to require escalation. A finite fallback also bounds a
      // broken verifier on a runtime without proper process-group cleanup.
      await delay(70_000);
    } finally {
      db.close();
    }
    return;
  }
  if (argv[2] === 'check-access') {
    // Stands in for a read-only probe of a protected macOS resource.
    const denied = join(
      process.env.CHECKPOINT_FIXTURE_ROOT ?? '',
      'deny-access',
    );
    const status = existsSync(denied) ? 'denied' : 'granted';
    process.stdout.write(JSON.stringify({ 'fixture-library': status }));
    return;
  }
  if (argv[2] === 'emit-page') {
    if (process.env.SUPERVISED_PAGE) {
      writeFileSync(
        join(process.env.SUPERVISED_PAGE, 'supervised-page'),
        'yes',
      );
    }
    const offset = Number(argv[3]);
    const body = `${process.env.CHECKPOINT_FIXTURE_SECRET}:${'x'.repeat(64 * 1024)}`;
    process.stdout.write(
      JSON.stringify([1, 2].map((n) => ({ id: offset + n, body }))),
    );
    return;
  }
  process.stdout.write(`${JSON.stringify(await advance({ mode: 'cli' }))}\n`);
}

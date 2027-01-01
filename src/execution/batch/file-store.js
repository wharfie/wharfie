import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  rmSync,
} from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { loadSqlite } from '../../storage/lmdb-holder-lock.js';
import { BatchError } from './errors.js';

/**
 * @typedef {import('./types.js').BatchCheckpoint} Checkpoint
 * @typedef {import('./types.js').BatchLease} Lease
 * @typedef {import('node:sqlite').DatabaseSync} Database
 */

const FORMAT = 'wharfie.batch-store.v2';
const SIDECAR_SUFFIXES = ['-journal', '-wal', '-shm'];
// SQLite primary result codes, the low byte of an extended code.
const SQLITE_ERROR = 1;
const SQLITE_BUSY = 5;
const SQLITE_CORRUPT = 11;
const SQLITE_NOTADB = 26;

/**
 * @param {unknown} error - Candidate SQLite error.
 * @returns {number | undefined} - Primary SQLite result code.
 */
function sqliteCode(error) {
  const code = /** @type {{errcode?: unknown} | null} */ (error)?.errcode;
  return typeof code === 'number' ? code & 0xff : undefined;
}

/**
 * @param {unknown} error - Store failure.
 * @returns {BatchError} - Failure with a stable category.
 */
function asStoreError(error) {
  if (error instanceof BatchError) return error;
  // SQLITE_ERROR means the file is a database without this store's tables.
  const damaged = [SQLITE_ERROR, SQLITE_CORRUPT, SQLITE_NOTADB].includes(
    sqliteCode(error) ?? -1,
  );
  return new BatchError(
    damaged ? 'batch-store-corrupt' : 'batch-store-failed',
    error,
  );
}

/**
 * SQLite checks its own page structure, not the values inside a page.
 * @param {unknown[]} fields - Exact stored values.
 * @returns {string} - Checksum stored beside them.
 */
function digest(...fields) {
  return createHash('sha256')
    .update(JSON.stringify([FORMAT, ...fields]))
    .digest('hex');
}

/**
 * @param {import('node:crypto').Hash} keys - Checkpoint keys in insertion order.
 * @param {Uint8Array} bytes - Exact key bytes, even if damaged.
 * @returns {import('node:crypto').Hash} - The same hash with one length-prefixed key appended.
 */
function appendKey(keys, bytes) {
  return keys.update(`${bytes.length}:`).update(bytes);
}

/**
 * @param {string} queue - Queue identity.
 * @param {unknown} after - Last key written.
 * @param {import('node:crypto').Hash} [keys] - All checkpoint keys, empty for a new queue.
 * @returns {string} - Checksum of the cursor and checkpoint membership.
 */
function queueDigest(queue, after, keys = createHash('sha256')) {
  return digest(queue, after, keys.copy().digest('hex'));
}

/**
 * @param {string} path - Directory or file, never followed if it is a link.
 * @param {'directory' | 'file'} kind - Required type.
 * @returns {boolean} - Whether it exists. It is private if it does.
 */
function existsPrivately(path, kind) {
  const stats = lstatSync(path, { throwIfNoEntry: false });
  if (!stats) return false;
  if (
    !(kind === 'directory' ? stats.isDirectory() : stats.isFile()) ||
    stats.uid !== process.geteuid?.() ||
    (stats.mode & 0o077) !== 0
  ) {
    throw new BatchError('batch-store-unsafe');
  }
  return true;
}

/**
 * @param {string} file - Existing private database file.
 * @returns {Database} - Connection that fails instead of waiting for a lock.
 */
function open(file) {
  const { DatabaseSync } = loadSqlite();
  const url = pathToFileURL(file);
  url.searchParams.set('mode', 'rw');
  const db = new DatabaseSync(url, { timeout: 0 });
  try {
    // Flush every commit, on macOS past the drive's own cache as well.
    db.exec('PRAGMA synchronous = EXTRA; PRAGMA fullfsync = ON;');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/**
 * Publish a complete, empty queue file under its final name in one step. An
 * empty or half-written file there is therefore always damage, never a queue
 * that may start over. `link` keeps an existing file, so of two processes that
 * create the queue at once, both go on to use the first one's.
 * @param {string} directory - Private directory.
 * @param {string} file - Final queue file.
 * @param {string} queue - Exact queue identity.
 * @returns {void}
 */
function create(directory, file, queue) {
  const draft = `${file}.${randomUUID()}.new`;
  closeSync(openSync(draft, 'wx', 0o600));
  try {
    const db = open(draft);
    try {
      db.exec(`
        BEGIN;
        CREATE TABLE queue (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          name TEXT NOT NULL,
          after TEXT,
          digest TEXT NOT NULL
        ) STRICT;
        CREATE TABLE checkpoints (
          key TEXT PRIMARY KEY,
          workId TEXT NOT NULL,
          revision INTEGER NOT NULL,
          state TEXT NOT NULL,
          digest TEXT NOT NULL
        ) STRICT;
      `);
      db.prepare('INSERT INTO queue VALUES (1, ?, NULL, ?)').run(
        queue,
        queueDigest(queue, null),
      );
      db.exec('COMMIT');
    } finally {
      db.close();
    }
    linkSync(draft, file);
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'EEXIST') {
      throw error;
    }
  } finally {
    rmSync(draft, { force: true });
  }
  const descriptor = openSync(directory, 'r');
  try {
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

/**
 * Take the queue's lock and check the file before trusting anything in it.
 *
 * In EXCLUSIVE locking mode SQLite keeps its kernel file lock between commits.
 * Each checkpoint is therefore durable on its own while no other process can
 * open the queue, and the kernel drops the lock whenever this process ends.
 * @param {Database} db - Private connection, closed on release or failure.
 * @param {string} queue - Exact queue identity.
 * @returns {Lease} - Exclusive access that never expires.
 */
function hold(db, queue) {
  // A no-op write proves the file was opened read-write and took the write
  // lock: SQLite silently opens read-only files (such as 0400) read-only,
  // where an empty BEGIN EXCLUSIVE; COMMIT; succeeds without locking.
  db.exec(
    'PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; UPDATE queue SET name = name WHERE 0; COMMIT;',
  );
  const check = db.prepare('PRAGMA integrity_check(1)').get();
  const head = db.prepare('SELECT name, after, digest FROM queue').get();
  if (check?.integrity_check !== 'ok' || head?.name !== queue) {
    throw new BatchError('batch-store-corrupt');
  }

  // A missing row has no checksum left to check. Scan keys once per lease,
  // then extend the hash only on insert. Updates must preserve rowid order.
  let keys = createHash('sha256');
  const scan = db.prepare(
    'SELECT CAST(key AS BLOB) AS bytes FROM checkpoints ORDER BY rowid',
  );
  for (const row of scan.iterate()) {
    appendKey(keys, /** @type {Uint8Array} */ (row.bytes));
  }
  if (head.digest !== queueDigest(queue, head.after, keys)) {
    throw new BatchError('batch-store-corrupt');
  }

  const select = db.prepare(
    'SELECT workId, revision, state, digest FROM checkpoints WHERE key = ?',
  );
  const replace = db.prepare(`
    INSERT INTO checkpoints VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET
      workId = excluded.workId, revision = excluded.revision,
      state = excluded.state, digest = excluded.digest
  `);
  const advance = db.prepare('UPDATE queue SET after = ?, digest = ?');

  /**
   * @param {string} key - Item key.
   * @returns {Checkpoint | null} - Checked checkpoint.
   */
  const read = (key) => {
    const row = select.get(key);
    if (!row) return null;
    const { workId, revision, state } =
      /** @type {Pick<Checkpoint, 'workId' | 'revision' | 'state'>} */ (
        /** @type {unknown} */ (row)
      );
    if (row.digest !== digest(queue, key, workId, revision, state)) {
      throw new BatchError('batch-store-corrupt');
    }
    return { queue, key, workId, revision, state };
  };

  return {
    after: /** @type {string | null} */ (head.after),
    read(key) {
      try {
        return read(key);
      } catch (error) {
        throw asStoreError(error);
      }
    },
    compareAndSet(expectedRevision, next) {
      const { key, workId, revision, state } = next;
      try {
        if (
          next.queue !== queue ||
          (read(key)?.revision ?? null) !== expectedRevision
        ) {
          return false;
        }
        const nextKeys =
          expectedRevision === null
            ? appendKey(keys.copy(), Buffer.from(key))
            : keys;
        db.exec('BEGIN');
        replace.run(
          key,
          workId,
          revision,
          state,
          digest(queue, key, workId, revision, state),
        );
        advance.run(key, queueDigest(queue, key, nextKeys));
        db.exec('COMMIT');
        keys = nextKeys;
        return true;
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK');
        throw asStoreError(error);
      }
    },
    release: () => db.close(),
  };
}

/**
 * Keep each queue in its own SQLite file inside an existing private directory
 * on a local POSIX filesystem. Nothing is touched until a queue is acquired.
 * @param {string} directory - Absolute path of a directory only its owner can access.
 * @returns {import('./types.js').BatchStore} - Store for any number of queues.
 */
export function createFileBatchStore(directory) {
  if (typeof directory !== 'string' || !isAbsolute(directory)) {
    throw new TypeError('createFileBatchStore requires an absolute path.');
  }
  const root = resolve(directory);
  return Object.freeze({
    /**
     * @param {string} queue - Exact queue identity.
     * @returns {Lease | null} - Exclusive access, or null while it is held.
     */
    acquire(queue) {
      const name = createHash('sha256').update(queue).digest('hex');
      const file = join(root, `batch-${name}.sqlite`);
      /** @type {Database | undefined} */
      let db;
      try {
        if (!existsPrivately(root, 'directory')) {
          throw new BatchError('batch-store-unsafe');
        }
        // Look at the sidecars first: one can only appear after its database.
        const sidecars = SIDECAR_SUFFIXES.filter((suffix) =>
          existsPrivately(file + suffix, 'file'),
        );
        if (!existsPrivately(file, 'file')) {
          // SQLite would replay a leftover journal into a new database.
          if (sidecars.length > 0) throw new BatchError('batch-store-corrupt');
          create(root, file, queue);
        }
        db = open(file);
        return hold(db, queue);
      } catch (error) {
        db?.close();
        if (sqliteCode(error) === SQLITE_BUSY) return null;
        throw asStoreError(error);
      }
    },
  });
}

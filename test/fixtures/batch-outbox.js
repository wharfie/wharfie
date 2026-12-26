import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

/**
 * A second kind of consumer: an outbox in the application's own database,
 * which also holds its batch checkpoints. No Wharfie file store is involved.
 *
 * The holder row outlives a crash, because this application cannot prove from
 * inside the database that its holder died. `takeOver` is for an operator or a
 * single-instance startup that knows it did.
 * @param {string} file - Application database.
 */
export function openOutbox(file) {
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY, digest TEXT NOT NULL, sent INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    CREATE TABLE IF NOT EXISTS batches (
      queue TEXT PRIMARY KEY, holder TEXT, after TEXT
    ) STRICT;
    CREATE TABLE IF NOT EXISTS batch_items (
      queue TEXT NOT NULL, key TEXT NOT NULL, workId TEXT NOT NULL,
      revision INTEGER NOT NULL, state TEXT NOT NULL,
      PRIMARY KEY (queue, key)
    ) STRICT;
  `);

  /**
   * @param {string} queue - Queue to hold.
   * @param {boolean} force - Replace an existing holder.
   * @returns {import('../../src/app.js').BatchLease | null} - Lease, or null while held.
   */
  function hold(queue, force) {
    const holder = randomUUID();
    const row = db
      .prepare(
        `INSERT INTO batches (queue, holder) VALUES (?, ?)
         ON CONFLICT (queue) DO UPDATE SET holder = excluded.holder
         WHERE holder IS NULL OR ?
         RETURNING after`,
      )
      .get(queue, holder, force ? 1 : 0);
    if (!row) return null;
    return {
      after: /** @type {string | null} */ (row.after),
      read: (key) =>
        /** @type {any} */ (
          db
            .prepare('SELECT * FROM batch_items WHERE queue = ? AND key = ?')
            .get(queue, key)
        ) ?? null,
      compareAndSet(expectedRevision, next) {
        db.exec('BEGIN IMMEDIATE');
        try {
          const moved = db
            .prepare(
              `UPDATE batches SET after = ? WHERE queue = ? AND holder = ?
               AND (SELECT revision FROM batch_items WHERE queue = ? AND key = ?) IS ?`,
            )
            .run(next.key, queue, holder, queue, next.key, expectedRevision);
          if (moved.changes === 1) {
            db.prepare(
              'INSERT OR REPLACE INTO batch_items VALUES (?, ?, ?, ?, ?)',
            ).run(queue, next.key, next.workId, next.revision, next.state);
          }
          db.exec('COMMIT');
          return moved.changes === 1;
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
      },
      release() {
        db.prepare(
          'UPDATE batches SET holder = NULL WHERE queue = ? AND holder = ?',
        ).run(queue, holder);
      },
    };
  }

  return {
    db,
    /** @type {import('../../src/app.js').BatchStore} */
    store: { acquire: (queue) => hold(queue, false) },
    /** @param {string} queue - Queue whose holder is known to be dead. */
    takeOver: (queue) => hold(queue, true)?.release(),
    /** @type {import('../../src/app.js').ResumableBatchOptions['next']} */
    next: ({ after }) =>
      /** @type {any} */ (
        db
          .prepare(
            `SELECT id AS key, digest AS workId FROM messages
             WHERE sent = 0 AND id > ? ORDER BY id LIMIT 1`,
          )
          .get(after ?? '')
      ) ?? null,
  };
}

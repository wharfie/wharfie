/* eslint-env jest */

import { afterAll, describe, expect, it } from '@jest/globals';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync,
  linkSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { createFileBatchStore, runResumableBatch } from '../../src/app.js';
import {
  createBatchDirectory,
  createDestination,
  progress,
  removeBatchDirectories,
  selectFrom,
} from '../helpers/batch.js';

/** @typedef {import('../../src/app.js').BatchCheckpoint} Checkpoint */

const QUEUE = 'reports';

/**
 * @param {Partial<Checkpoint>} [fields]
 * @returns {Checkpoint}
 */
const checkpoint = (fields = {}) => ({
  queue: QUEUE,
  key: 'a',
  workId: '1',
  revision: 1,
  state: 'started',
  ...fields,
});

/**
 * @param {string} directory
 * @returns {Promise<import('../../src/app.js').BatchLease>}
 */
async function acquire(directory) {
  const lease = await createFileBatchStore(directory).acquire(QUEUE);
  if (!lease) throw new Error('The queue is unexpectedly busy.');
  return lease;
}

/**
 * @returns {Promise<{directory: string, file: string}>} - A queue with one started item.
 */
async function createStartedQueue() {
  const directory = createBatchDirectory();
  const lease = await acquire(directory);
  await lease.compareAndSet(null, checkpoint());
  await lease.release();
  return { directory, file: path.join(directory, readdirSync(directory)[0]) };
}

/**
 * @param {string} directory
 * @returns {ReturnType<typeof runResumableBatch>} - A pass that must not reach its effect.
 */
const run = (directory) =>
  runResumableBatch({
    store: createFileBatchStore(directory),
    queue: QUEUE,
    maxItems: 10,
    totalBudgetMs: 5_000,
    itemBudgetMs: 5_000,
    next: selectFrom({ a: '1' }),
    perform: () => {
      throw new Error('The effect must not run.');
    },
  });

afterAll(removeBatchDirectories);

describe('createFileBatchStore', () => {
  it('replaces a checkpoint only at the expected revision', async () => {
    const directory = createBatchDirectory();
    const lease = await acquire(directory);
    expect(lease.after).toBeNull();
    expect(await lease.read('a')).toBeNull();
    expect(await lease.compareAndSet(1, checkpoint({ revision: 2 }))).toBe(
      false,
    );
    expect(await lease.compareAndSet(null, checkpoint())).toBe(true);
    expect(await lease.compareAndSet(null, checkpoint())).toBe(false);
    expect(
      await lease.compareAndSet(
        1,
        checkpoint({ revision: 2, queue: 'invoices' }),
      ),
    ).toBe(false);
    expect(await lease.read('a')).toEqual(checkpoint());

    const completed = checkpoint({ revision: 2, state: 'completed' });
    expect(await lease.compareAndSet(1, completed)).toBe(true);
    expect(await lease.compareAndSet(null, checkpoint({ key: 'b' }))).toBe(
      true,
    );
    await lease.release();

    const reopened = await acquire(directory);
    expect(reopened.after).toBe('b');
    expect(await reopened.read('a')).toEqual(completed);
    await reopened.release();
  });

  it('creates files only its owner can access and leaves no drafts', async () => {
    const { directory, file } = await createStartedQueue();
    expect(readdirSync(directory)).toHaveLength(1);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(path.basename(file)).not.toContain(QUEUE);
  });

  it('excludes a second holder in the same process', async () => {
    const directory = createBatchDirectory();
    const lease = await acquire(directory);
    await expect(run(directory)).resolves.toEqual(progress('busy'));
    expect(await createFileBatchStore(directory).acquire('other')).not.toBe(
      null,
    );
    await lease.release();
  });

  it('excludes another process until that process dies, however it dies', async () => {
    const { directory } = await createStartedQueue();
    const holder = spawn(
      process.execPath,
      [
        '--input-type=module',
        '--eval',
        `import { createFileBatchStore } from ${JSON.stringify(
          new URL('../../src/app.js', import.meta.url).href,
        )};
        globalThis.lease = createFileBatchStore(process.argv[1]).acquire(${JSON.stringify(QUEUE)});
        process.stdout.write(globalThis.lease ? 'held' : 'busy');
        setInterval(() => {}, 1000);`,
        directory,
      ],
      { stdio: ['ignore', 'pipe', 'inherit'] },
    );
    const exited = once(holder, 'exit');
    try {
      const [output] = await once(holder.stdout, 'data');
      expect(String(output)).toBe('held');
      await expect(run(directory)).resolves.toEqual(progress('busy'));
    } finally {
      holder.kill('SIGKILL');
      await exited;
    }
    // No stale lock to clear, and the dead holder's intent is still ambiguous.
    await expect(run(directory)).resolves.toEqual(
      progress('exhausted', { visited: 1, blocked: 1 }),
    );
  });

  it('refuses a directory that is linked, shared or missing', async () => {
    const { directory } = await createStartedQueue();
    const link = path.join(createBatchDirectory(), 'link');
    symlinkSync(directory, link);
    const shared = createBatchDirectory();
    chmodSync(shared, 0o750);

    for (const unsafe of [link, shared, path.join(directory, 'missing')]) {
      await expect(run(unsafe)).rejects.toMatchObject({
        code: 'batch-store-unsafe',
      });
    }
    expect(readdirSync(shared)).toEqual([]);
    expect(() => createFileBatchStore('relative')).toThrow('absolute path');
  });

  it('refuses a linked or shared queue file or journal', async () => {
    const linked = await createStartedQueue();
    const target = path.join(createBatchDirectory(), 'target');
    renameSync(linked.file, target);
    symlinkSync(target, linked.file);

    const dangling = await createStartedQueue();
    rmSync(dangling.file);
    symlinkSync(path.join(dangling.directory, 'nowhere'), dangling.file);

    const shared = await createStartedQueue();
    chmodSync(shared.file, 0o644);

    const journal = await createStartedQueue();
    symlinkSync(target, `${journal.file}-journal`);

    for (const { directory } of [linked, dangling, shared, journal]) {
      await expect(run(directory)).rejects.toMatchObject({
        code: 'batch-store-unsafe',
      });
    }
  });

  it('refuses a damaged queue instead of starting it over', async () => {
    /** @type {Array<(file: string) => void>} */
    const damage = [
      (file) => truncateSync(file, 0),
      (file) => truncateSync(file, 4096),
      (file) => writeFileSync(file, 'not a database'),
      (file) => {
        const bytes = readFileSync(file);
        bytes.fill(0xff, 4096, 8192);
        writeFileSync(file, bytes);
      },
      // From here on SQLite itself finds nothing wrong with the file.
      (file) => edit(file, "UPDATE checkpoints SET state = 'unstarted'"),
      (file) => edit(file, 'UPDATE queue SET after = NULL'),
      (file) => edit(file, 'DROP TABLE checkpoints'),
      (file) => edit(file, 'DELETE FROM queue'),
      // A journal without its database would be replayed into a new one.
      (file) => renameSync(file, `${file}-journal`),
    ];
    for (const apply of damage) {
      const { directory, file } = await createStartedQueue();
      apply(file);
      const before = readdirSync(directory);
      await expect(run(directory)).rejects.toMatchObject({
        code: 'batch-store-corrupt',
        details: { visited: 0, attempted: 0 },
      });
      expect(readdirSync(directory)).toEqual(before);
    }
  });

  it.each([
    "DELETE FROM checkpoints WHERE key = 'a'",
    "UPDATE checkpoints SET key = 'c' WHERE key = 'a'",
    "UPDATE checkpoints SET key = key || char(0) WHERE key = 'a'",
  ])('refuses a missing or misplaced completed checkpoint: %s', async (sql) => {
    const directory = createBatchDirectory();
    const destination = createDestination();
    const options = {
      store: createFileBatchStore(directory),
      queue: QUEUE,
      maxItems: 10,
      totalBudgetMs: 5_000,
      itemBudgetMs: 5_000,
      next: selectFrom({ a: '1', b: '1' }),
      perform: destination.perform,
    };
    await expect(runResumableBatch(options)).resolves.toMatchObject({
      completed: 2,
    });

    // SQLite still sees a valid database, and the cursor still points at b.
    edit(path.join(directory, readdirSync(directory)[0]), sql);
    await expect(runResumableBatch(options)).rejects.toMatchObject({
      code: 'batch-store-corrupt',
      details: { visited: 0, attempted: 0 },
    });
    expect(destination.keys).toEqual(['a', 'b']);
  });

  it('does not deny earlier effects when it finds damage later in a pass', async () => {
    const { directory, file } = await createStartedQueue();
    edit(file, "UPDATE checkpoints SET state = 'unstarted'");
    let effects = 0;
    const error = await runResumableBatch({
      store: createFileBatchStore(directory),
      queue: QUEUE,
      maxItems: 10,
      totalBudgetMs: 60_000,
      itemBudgetMs: 60_000,
      // The pass starts after `a`, so it reaches the damaged record second.
      next: selectFrom({ a: '1', b: '1' }),
      perform: () => {
        effects++;
      },
    }).catch((rejection) => rejection);

    expect(error).toMatchObject({
      code: 'batch-store-corrupt',
      message:
        'The batch checkpoint store is damaged. The pass stopped without replacing it.',
      details: { visited: 1, attempted: 1, completed: 1 },
    });
    expect(effects).toBe(1);
  });

  it('does not use the file of another queue', async () => {
    const { directory, file } = await createStartedQueue();
    const other = createFileBatchStore(directory);
    await (await other.acquire('invoices'))?.release();
    const otherFile = readdirSync(directory)
      .map((name) => path.join(directory, name))
      .find((candidate) => candidate !== file);
    rmSync(file);
    linkSync(String(otherFile), file);

    await expect(run(directory)).rejects.toMatchObject({
      code: 'batch-store-corrupt',
    });
  });

  it('ends the pass when a commit fails', async () => {
    const { directory } = await createStartedQueue();
    const store = createFileBatchStore(directory);
    let effects = 0;
    await expect(
      runResumableBatch({
        store: {
          async acquire(queue) {
            const lease = await store.acquire(queue);
            if (!lease) return null;
            return {
              ...lease,
              compareAndSet: (expected, next) =>
                next.state === 'completed'
                  ? Promise.reject(new Error('disk full at /private/example'))
                  : lease.compareAndSet(expected, next),
            };
          },
        },
        queue: QUEUE,
        maxItems: 10,
        totalBudgetMs: 5_000,
        itemBudgetMs: 5_000,
        next: selectFrom({ b: '1', c: '1' }),
        perform: () => {
          effects++;
        },
      }),
    ).rejects.toMatchObject({
      code: 'batch-store-failed',
      message: 'The batch checkpoint store failed.',
      details: { visited: 1, attempted: 1, completed: 0 },
    });
    expect(effects).toBe(1);

    const lease = await acquire(directory);
    expect(await lease.read('b')).toMatchObject({ state: 'started' });
    await lease.release();
  });

  // Root ignores file modes, so SQLite would open this file for writing.
  (process.geteuid?.() === 0 ? it.skip : it)(
    'refuses a read-only queue file instead of acquiring without a lock',
    async () => {
      const { directory, file } = await createStartedQueue();
      chmodSync(file, 0o400);
      try {
        expect(() => createFileBatchStore(directory).acquire(QUEUE)).toThrow(
          expect.objectContaining({ code: 'batch-store-failed' }),
        );
        await expect(
          runResumableBatch({
            store: createFileBatchStore(directory),
            queue: QUEUE,
            maxItems: 10,
            totalBudgetMs: 5_000,
            itemBudgetMs: 5_000,
            next: () => null,
            perform: () => {
              throw new Error('The effect must not run.');
            },
          }),
        ).rejects.toMatchObject({
          code: 'batch-store-failed',
          details: { visited: 0 },
        });
      } finally {
        chmodSync(file, 0o600);
      }
    },
  );
});

/**
 * @param {string} file
 * @param {string} sql
 */
function edit(file, sql) {
  const db = new DatabaseSync(file);
  db.exec(sql);
  db.close();
}

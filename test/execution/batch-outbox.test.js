/* eslint-env jest */

import { afterAll, describe, expect, it } from '@jest/globals';
import path from 'node:path';

import { runResumableBatch } from '../../src/app.js';
import { openOutbox } from '../fixtures/batch-outbox.js';
import {
  createBatchDirectory,
  createDestination,
  progress,
  removeBatchDirectories,
} from '../helpers/batch.js';

const LIMITS = {
  queue: 'outbox',
  maxItems: 10,
  totalBudgetMs: 10_000,
  itemBudgetMs: 5_000,
};

/** @param {string[]} ids - Messages waiting to be sent. */
function createOutbox(...ids) {
  const outbox = openOutbox(path.join(createBatchDirectory(), 'app.sqlite'));
  const add = outbox.db.prepare(
    'INSERT INTO messages (id, digest) VALUES (?, ?)',
  );
  for (const id of ids) add.run(id, 'v1');
  return outbox;
}

afterAll(removeBatchDirectories);

describe('a queue that keeps its checkpoints in its own database', () => {
  it('drains, takes new messages and resumes', async () => {
    const outbox = createOutbox('m1', 'm2');
    const destination = createDestination();
    const options = {
      ...LIMITS,
      store: outbox.store,
      next: outbox.next,
      perform: destination.perform,
      verify: destination.verify,
    };

    await expect(runResumableBatch(options)).resolves.toEqual(
      progress('exhausted', { visited: 2, attempted: 2, completed: 2 }),
    );
    // The application marks its own rows, so finished ones are not selected.
    outbox.db.exec(`UPDATE messages SET sent = 1 WHERE id IN (
      SELECT key FROM batch_items WHERE state = 'completed'
    )`);
    outbox.db.exec("INSERT INTO messages (id, digest) VALUES ('m0', 'v1')");
    await expect(runResumableBatch(options)).resolves.toEqual(
      progress('exhausted', { visited: 1, attempted: 1, completed: 1 }),
    );
    expect(destination.keys).toEqual(['m1', 'm2', 'm0']);
    outbox.db.close();
  });

  it('refuses the checkpoints of a holder that was replaced', async () => {
    const outbox = createOutbox('m1', 'm2');
    const destination = createDestination();
    const options = {
      ...LIMITS,
      store: outbox.store,
      next: outbox.next,
      verify: destination.verify,
    };

    await expect(
      runResumableBatch({
        ...options,
        perform: async (item) => {
          destination.perform(item);
          await expect(
            runResumableBatch({ ...options, perform: destination.perform }),
          ).resolves.toEqual(progress('busy'));
          outbox.takeOver(LIMITS.queue);
        },
      }),
    ).resolves.toEqual(
      progress('store-conflict', { visited: 1, attempted: 1, uncertain: 1 }),
    );
    expect(destination.keys).toEqual(['m1']);

    await expect(
      runResumableBatch({ ...options, perform: destination.perform }),
    ).resolves.toEqual(
      progress('exhausted', {
        visited: 2,
        attempted: 1,
        completed: 2,
        recovered: 1,
      }),
    );
    expect(destination.keys).toEqual(['m1', 'm2']);
    outbox.db.close();
  });

  it('counts an item as uncertain when its outcome is refused', async () => {
    const outbox = createOutbox('m1');
    await expect(
      runResumableBatch({
        ...LIMITS,
        store: outbox.store,
        next: outbox.next,
        verify: () => {
          outbox.takeOver(LIMITS.queue);
          return 'unknown';
        },
        perform: () => {
          throw new Error('The effect must not run.');
        },
      }),
    ).resolves.toEqual(
      progress('store-conflict', { visited: 1, uncertain: 1 }),
    );
    outbox.db.close();
  });

  it('starts nothing when the intent is refused', async () => {
    const outbox = createOutbox('m1');
    await expect(
      runResumableBatch({
        ...LIMITS,
        store: outbox.store,
        next: (cursor) => {
          outbox.takeOver(LIMITS.queue);
          return outbox.next(cursor);
        },
        perform: () => {
          throw new Error('The effect must not run.');
        },
      }),
    ).resolves.toEqual(progress('store-conflict'));
    outbox.db.close();
  });
});

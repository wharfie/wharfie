import { setTimeout as delay } from 'node:timers/promises';

import { createControlDBClient } from '../../src/core/lib/config/db.js';
import {
  acquireLocalStoreHost,
  connectLocalStoreHost,
  LocalStoreHostReadError,
} from '../../src/core/runtime/local-store-host.js';

/** @typedef {import('../../src/core/lib/db/base.js').DBClient} DBClient */

/**
 * Own the writable store in this process and serve preflight reads from child
 * commands through the same store host as the resident.
 * @param {string} storePath
 */
export async function openHostedControlDb(storePath) {
  const host = await acquireLocalStoreHost({ storePath });
  /** @type {DBClient | undefined} */
  let db;
  async function close() {
    try {
      await host?.stopServing();
    } finally {
      try {
        await db?.close();
      } finally {
        await host?.release();
      }
    }
  }
  try {
    db = await createControlDBClient('lmdb', { path: storePath });
    host?.serve(() =>
      createControlDBClient('lmdb', { path: storePath, readOnly: true }),
    );
    return { db, close };
  } catch (error) {
    await close();
    throw error;
  }
}

/**
 * Wait for a child-owned store, then reuse one read-only connection. An
 * absent endpoint during startup is never permission to open LMDB natively.
 * @template T
 * @param {object} options
 * @param {string} options.storePath
 * @param {{child: import('node:child_process').ChildProcess, exited: Promise<unknown>, output: () => unknown}} options.worker
 * @param {number} options.timeoutMs
 * @param {string} options.label
 * @param {(db: DBClient) => Promise<T>} options.read
 * @param {(state: T) => boolean} options.ready
 * @returns {Promise<T>}
 */
export async function waitForHostedState({
  storePath,
  worker,
  timeoutMs,
  label,
  read,
  ready,
}) {
  const { child, exited, output } = worker;
  const deadline = Date.now() + timeoutMs;
  const describe = () =>
    `pid=${child.pid} exitCode=${child.exitCode} signalCode=${child.signalCode} ${JSON.stringify(output())}`;
  /** @type {DBClient | undefined} */
  let db;
  let finished = false;
  async function observe() {
    for (;;) {
      if (finished) break;
      if (!db) {
        const remaining = Math.max(1, deadline - Date.now());
        db = await connectLocalStoreHost({
          storePath,
          timeoutMs: remaining,
          responseTimeoutMs: remaining,
          callTimeoutMs: remaining,
          readDeadlineMs: remaining,
        });
        if (finished) {
          // A handshake may complete after the child or deadline won the race.
          await db?.close();
          break;
        }
      }
      if (db) {
        const state = await read(db);
        if (ready(state)) return state;
      }
      await delay(25);
    }
    throw new Error(`Observation of ${label} ended.`);
  }
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  try {
    return await Promise.race([
      observe(),
      exited.then(() => {
        throw new Error(`Worker exited before ${label}: ${describe()}`);
      }),
      new Promise((_resolve, reject) => {
        timer = setTimeout(
          () =>
            reject(new Error(`Timed out waiting for ${label}: ${describe()}`)),
          timeoutMs,
        );
      }),
    ]);
  } catch (cause) {
    if (!(cause instanceof LocalStoreHostReadError)) throw cause;
    // A dying child can drop the socket before its exit and stderr arrive.
    await Promise.race([exited.catch(() => undefined), delay(500)]);
    throw new Error(`Could not observe ${label}: ${describe()}`, { cause });
  } finally {
    finished = true;
    clearTimeout(timer);
    await db?.close();
  }
}

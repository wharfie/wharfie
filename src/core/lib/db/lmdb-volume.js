import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { readLmdbHolderLockIdentity } from './lmdb-holder-lock.js';

/**
 * @typedef {Readonly<Record<string, string>>} Layout
 * @typedef {{check: () => void, observe: () => void, held: (root: string, client: object) => void}} VolumeGuard
 */

/**
 * Preserve the fixed-order digest used by existing supervisor witnesses.
 * @param {unknown} value - Physical identity.
 * @returns {string} - Private comparison token.
 */
function digest(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

/**
 * @param {string} file - Private directory or regular file.
 * @param {boolean} directory - Whether this must be a directory.
 * @returns {string[]} - Canonical path, device and inode.
 */
export function privatePathIdentity(file, directory) {
  const stats = lstatSync(file, { bigint: true });
  if (
    stats.uid !== BigInt(process.geteuid?.() ?? -1) ||
    (stats.mode & 0o077n) !== 0n ||
    (directory ? !stats.isDirectory() : !stats.isFile() || stats.nlink !== 1n)
  )
    throw new Error('Expected a private local store path.');
  return [realpathSync(file), String(stats.dev), String(stats.ino)];
}

/**
 * The launcher and supervisor must pin the same physical objects. Never
 * reopen a holder lock here, even while verifying a live environment.
 * @param {Layout} layout - Packaged application roots.
 * @returns {{volume: string, stores: {root: string[], data: string[], lock: Readonly<string[]>}[]}} - Private pins and their opaque witness.
 */
export function readLocalStoreVolume(layout) {
  const stores = [layout.controlPath, layout.applicationStatePath].map(
    (path) => {
      const root = join(path, 'lmdb');
      const directory = privatePathIdentity(root, true);
      return {
        root: directory,
        data: privatePathIdentity(join(root, 'data.mdb'), false),
        lock: readLmdbHolderLockIdentity(directory[0]),
      };
    },
  );
  const volume = digest(
    stores.map(({ root, data, lock }) =>
      digest([digest(root), digest(data), digest(lock)]),
    ),
  );
  return { stores, volume };
}

/** @type {AsyncLocalStorage<Map<string, VolumeGuard>>} */
const reviews = new AsyncLocalStorage();

/**
 * @param {string} root - Exact native environment root.
 * @returns {VolumeGuard | undefined} - Only a reviewed worker's own two stores.
 */
export function reviewedLmdbVolume(root) {
  return reviews.getStore()?.get(root);
}

/**
 * One enrollment or supervised restart. Application state is closed after
 * adoption, so remember that this startup actually checked both writable
 * environments under their holder locks, not just the paths left afterwards.
 */
export class LmdbVolumeReview {
  #control = new WeakSet();
  #inspected = false;
  #applicationHeld = false;
  #bindings;
  #check;

  /**
   * @param {Layout} layout - Exact control and application-state locations.
   * @param {string} expected - Volume from the reviewed launcher.
   */
  constructor(layout, expected) {
    const control = join(layout.controlPath, 'lmdb');
    const application = join(layout.applicationStatePath, 'lmdb');
    let valid = true;
    // A mismatch poisons this review even if a path is later restored.
    const observe = () => {
      try {
        valid &&= readLocalStoreVolume(layout).volume === expected;
      } catch {
        valid = false;
      }
    };
    const check = () => {
      observe();
      if (!valid)
        throw new Error('Local supervisor volume proof is unavailable.');
    };
    check();
    this.#check = check;
    /** @type {VolumeGuard} */
    const guard = {
      check,
      observe,
      held: (root, client) => {
        if (root === control) this.#control.add(client);
        if (this.#inspected && root === application)
          this.#applicationHeld = true;
      },
    };
    this.#bindings = new Map([
      [control, guard],
      [application, guard],
    ]);
  }

  /**
   * @template T
   * @param {() => T} handler - Open and serve the local stores.
   * @returns {T} - Result in this invocation's native open scope.
   */
  run(handler) {
    return reviews.run(this.#bindings, handler);
  }

  /** @param {object} client - Exact writable control facade under inspection. */
  inspect(client) {
    if (!this.#control.has(client) || this.#inspected)
      throw new Error('Local supervisor control proof is unavailable.');
    this.#check();
    this.#inspected = true;
  }

  /** Fence witness publication and work on both verified acquisitions. */
  verify() {
    if (!this.#applicationHeld)
      throw new Error('Local supervisor application proof is unavailable.');
    this.#check();
  }
}

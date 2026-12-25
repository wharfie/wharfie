import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from 'node:fs';
import { isAbsolute } from 'node:path';
import { check } from './issues.js';

const MAX_READ = 8 * 1024 * 1024;

/**
 * @typedef {{secret?: boolean, system?: boolean}} FilePolicy
 * `secret` rejects any access by other users. `system` also accepts root.
 */

/**
 * @param {number} fd - Held regular file.
 * @param {number} position - Absolute offset.
 * @param {number} length - Bounded byte count.
 * @returns {Buffer} - Exact bytes.
 */
export function readAt(fd, position, length) {
  check(length >= 0 && length <= MAX_READ, 'file-unverified');
  const buffer = Buffer.alloc(length);
  for (let read = 0; read < length; ) {
    const size = readSync(fd, buffer, read, length - read, position + read);
    check(size > 0, 'changed-during-check');
    read += size;
  }
  return buffer;
}

/**
 * @param {import('node:fs').BigIntStats} left - Earlier observation.
 * @param {import('node:fs').BigIntStats} right - Later observation.
 * @returns {boolean} - Whether the same file still holds the same bytes.
 */
function same(left, right) {
  return /** @type {const} */ ([
    'dev',
    'ino',
    'uid',
    'mode',
    'size',
    'mtimeNs',
    'ctimeNs',
  ]).every((key) => left[key] === right[key]);
}

/**
 * Read explicit local files and remember their physical identity. A final
 * check then covers every input used by one report.
 */
export class FileReader {
  constructor() {
    /** @type {Map<string, import('node:fs').BigIntStats>} */
    this.seen = new Map();
  }

  /**
   * @param {string} path - Explicit path from the plan or profile.
   * @param {FilePolicy} [policy] - Required ownership.
   * @returns {import('node:fs').BigIntStats} - Verified identity.
   */
  observe(path, { secret = false, system = false } = {}) {
    check(
      typeof path === 'string' &&
        isAbsolute(path) &&
        !/\p{Cc}/u.test(path) &&
        realpathSync(path) === path,
      'file-unverified',
    );
    const stats = lstatSync(path, { bigint: true });
    check(
      stats.isFile() &&
        (Number(stats.uid) === process.geteuid?.() ||
          (system && stats.uid === 0n)) &&
        (stats.mode & (secret ? 0o077n : 0o022n)) === 0n,
      'file-unverified',
    );
    const earlier = this.seen.get(path);
    check(!earlier || same(earlier, stats), 'changed-during-check');
    this.seen.set(path, stats);
    return stats;
  }

  /**
   * @template T
   * @param {string} path - Explicit path.
   * @param {FilePolicy} policy - Required ownership.
   * @param {(fd: number, size: number) => T} read - Bounded reads.
   * @returns {T} - Result for stable bytes.
   */
  open(path, policy, read) {
    const stats = this.observe(path, policy);
    const fd = openSync(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      check(
        same(stats, fstatSync(fd, { bigint: true })),
        'changed-during-check',
      );
      return read(fd, Number(stats.size));
    } finally {
      closeSync(fd);
    }
  }

  /**
   * @param {string} path - Explicit path.
   * @param {FilePolicy} [policy] - Required ownership.
   * @returns {Buffer} - Complete small file.
   */
  bytes(path, policy = {}) {
    return this.open(path, policy, (fd, size) => readAt(fd, 0, size));
  }

  /**
   * @param {string} path - Explicit path.
   * @param {FilePolicy} [policy] - Required ownership.
   * @returns {Record<string, any>} - One JSON object.
   */
  json(path, policy = {}) {
    const value = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(
        this.bytes(path, policy),
      ),
    );
    check(
      value && typeof value === 'object' && !Array.isArray(value),
      'file-unverified',
    );
    return value;
  }

  /** @returns {boolean} - Whether every input still has its first identity. */
  unchanged() {
    try {
      return [...this.seen].every(([path, stats]) =>
        same(stats, lstatSync(path, { bigint: true })),
      );
    } catch {
      return false;
    }
  }
}

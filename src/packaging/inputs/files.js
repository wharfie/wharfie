import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from 'node:fs';
import path from 'node:path';

const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_LOCK_BYTES = 32 * 1024 * 1024;
const MAX_TOTAL_BYTES = 16 * 1024 * 1024;

/**
 * @param {string | Buffer} bytes - Exact contents.
 * @returns {string} - Lowercase hex digest, as printed by shasum -a 256.
 */
export function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * Read one project file through a descriptor that cannot follow a final link
 * or block on a pipe. The canonical path must equal the declared one, which
 * rejects linked parents and a name whose case differs from the disk. That
 * name would resolve on macOS and fail on Linux.
 * @param {string} root - Canonical project root.
 * @param {string} file - Validated relative path.
 * @param {number} limit - Maximum byte length.
 * @returns {Buffer} - Stable bytes.
 */
function readStable(root, file, limit) {
  const absolute = path.join(root, file);
  const fd = openSync(
    absolute,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.size > BigInt(limit)) throw new Error();
    const bytes = Buffer.alloc(Number(before.size));
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (count === 0) throw new Error();
      offset += count;
    }
    for (const after of [
      fstatSync(fd, { bigint: true }),
      lstatSync(absolute, { bigint: true }),
    ]) {
      if (
        after.dev !== before.dev ||
        after.ino !== before.ino ||
        after.size !== before.size ||
        after.mtimeNs !== before.mtimeNs ||
        after.ctimeNs !== before.ctimeNs
      ) {
        throw new Error();
      }
    }
    if (realpathSync.native(absolute) !== absolute) throw new Error();
    return bytes;
  } finally {
    closeSync(fd);
  }
}

/**
 * Hold every project byte that preparation used, so that all of them can be
 * compared again before a manifest is published.
 */
export class ProjectFiles {
  /** @param {string} root - Canonical project root. */
  constructor(root) {
    this.root = root;
    this.total = 0;
    /** @type {Map<string, {limit: number, digest: string}>} */
    this.read = new Map();
  }

  /**
   * @param {string} file - Validated relative path.
   * @param {number} limit - Maximum byte length.
   * @returns {Buffer} - Stable bytes.
   */
  load(file, limit) {
    let bytes;
    try {
      bytes = readStable(this.root, file, limit);
    } catch {
      throw new Error(
        `Cannot use ${file}. Expected a regular file up to ${limit / 1024 / 1024} MiB that nothing is changing, at its exact on-disk path, without symbolic links.`,
      );
    }
    this.read.set(file, { limit, digest: sha256(bytes) });
    return bytes;
  }

  /**
   * @param {string} file - Declared source or asset.
   * @returns {Buffer} - Stable bytes, counted against the combined limit.
   */
  input(file) {
    const bytes = this.load(file, MAX_FILE_BYTES);
    this.total += bytes.length;
    if (this.total > MAX_TOTAL_BYTES) {
      throw new Error('Declared sources and assets exceed 16 MiB combined.');
    }
    return bytes;
  }

  /**
   * @param {string} file - Project metadata file.
   * @returns {Record<string, any>} - Parsed object.
   */
  json(file) {
    const bytes = this.load(file, MAX_LOCK_BYTES);
    let value;
    try {
      value = JSON.parse(bytes.toString('utf8'));
    } catch {
      // Parser messages quote the file. Report only its name.
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(`Expected ${file} to contain one JSON object.`);
    }
    return value;
  }

  /** Reject an edit that landed after its file was read. */
  recheck() {
    for (const [file, { limit, digest }] of [...this.read]) {
      if (sha256(this.load(file, limit)) !== digest) {
        throw new Error(`${file} changed during preparation. Try again.`);
      }
    }
  }
}

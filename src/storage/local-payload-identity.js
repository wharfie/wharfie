import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
} from 'node:fs';
import { join, resolve } from 'node:path';

// References in immutable history include the logical store ID. A restored
// packaged store retains that ID, never the original machine's physical path.
export const RESTORED_PAYLOAD_ID_FILE = '.wharfie-payload-id-v1';

/**
 * @param {string} storeId - Original packaged store identity.
 * @returns {string} - Fixed-size, checksummed local pin.
 */
export function encodeRestoredPayloadId(storeId) {
  if (typeof storeId !== 'string' || !/^payload-[a-f0-9]{55}$/.test(storeId)) {
    throw new Error('Invalid restored payload identity.');
  }
  return `${storeId}\n${createHash('sha256').update(storeId).digest('hex')}\n`;
}

/**
 * @param {string} payloadPath - Canonical local payload root.
 * @param {boolean} [packaged] - Only a packaged app can own a restore pin.
 * @returns {string} - Exact logical store ID, independent of later moves.
 */
export function localPayloadStoreId(payloadPath, packaged = true) {
  if (packaged) {
    const pin = join(payloadPath, RESTORED_PAYLOAD_ID_FILE);
    const entry = lstatSync(pin, { throwIfNoEntry: false });
    if (entry) {
      // Do not even open a hard link: closing a descriptor for a holder
      // lock in this process would release its POSIX lock.
      if (!entry.isFile() || entry.nlink !== 1)
        throw new Error('Unsafe restored payload identity.');
      const fd = openSync(
        pin,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        const stat = fstatSync(fd);
        const bytes = Buffer.alloc(129);
        if (
          !stat.isFile() ||
          entry.dev !== stat.dev ||
          entry.ino !== stat.ino ||
          stat.uid !== process.geteuid?.() ||
          stat.nlink !== 1 ||
          (stat.mode & 0o077) !== 0 ||
          stat.size !== bytes.length ||
          readSync(fd, bytes) !== bytes.length
        ) {
          throw new Error('Unsafe restored payload identity.');
        }
        const id = bytes.toString('utf8', 0, 63);
        if (!bytes.equals(Buffer.from(encodeRestoredPayloadId(id)))) {
          throw new Error('Corrupt restored payload identity.');
        }
        return id;
      } finally {
        closeSync(fd);
      }
    }
  }
  const digest = createHash('sha256')
    .update(resolve(payloadPath))
    .digest('hex');
  return `payload-${digest.slice(0, 55)}`;
}

import { createHash } from 'node:crypto';
import { constants, lstatSync, promises as fsp } from 'node:fs';
import {
  matchesPrivateBuildFile,
  ownsPrivateBuildFile,
} from '../../bundle/private-build-file.js';

/**
 * @param {string} filePath - Original SEA or private codesign output.
 * @returns {import('node:fs').BigIntStats} - Single-owner regular file.
 */
export function signingFileIdentity(filePath) {
  const file = lstatSync(filePath, { bigint: true, throwIfNoEntry: false });
  if (!file?.isFile() || file.nlink !== 1n) {
    throw new Error(
      'SEA executable changed during macOS signing: expected a private regular file.',
    );
  }
  return file;
}

/**
 * Check the pathname synchronously at the command and commit boundaries.
 * @param {string} filePath - Private SEA path.
 * @param {import('node:fs').BigIntStats} expected - Observed file.
 */
export function assertSigningFile(filePath, expected) {
  if (!ownsPrivateBuildFile(filePath, expected, true)) {
    throw new Error('SEA executable changed during macOS signing.');
  }
}

/**
 * Read only the observed size through a checked descriptor. Stream the digest
 * so only the authenticated input needs a full in-memory copy for staging.
 * @param {string} filePath - Private SEA path.
 * @param {import('node:fs').BigIntStats} expected - Observed file.
 * @param {Buffer} [destination] - Optional exact-size buffer for unsigned bytes.
 * @returns {Promise<string>} - SHA-256 of the observed bytes.
 */
export async function digestSigningFile(filePath, expected, destination) {
  assertSigningFile(filePath, expected);
  const size = Number(expected.size);
  if (
    !Number.isSafeInteger(size) ||
    (destination && destination.length !== size)
  ) {
    throw new Error('Invalid SEA executable size during macOS signing.');
  }
  const handle = await fsp
    .open(
      filePath,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    )
    .catch((error) => {
      if (['ENOENT', 'ELOOP', 'ENOTDIR', 'ENXIO'].includes(error.code)) {
        throw new Error('SEA executable changed during macOS signing.', {
          cause: error,
        });
      }
      throw error;
    });
  const hash = createHash('sha256');
  try {
    const before = await handle.stat({ bigint: true });
    if (!matchesPrivateBuildFile(before, expected, true)) {
      throw new Error('SEA executable changed during macOS signing.');
    }
    const chunk = Buffer.allocUnsafe(Math.min(size, 1024 * 1024));
    let offset = 0;
    while (offset < size) {
      const length = Math.min(chunk.length, size - offset);
      const { bytesRead } = await handle.read(chunk, 0, length, offset);
      if (!bytesRead) {
        throw new Error('SEA executable changed during macOS signing.');
      }
      hash.update(chunk.subarray(0, bytesRead));
      if (destination) chunk.copy(destination, offset, 0, bytesRead);
      offset += bytesRead;
    }
    const after = await handle.stat({ bigint: true });
    if (!matchesPrivateBuildFile(after, expected, true)) {
      throw new Error('SEA executable changed during macOS signing.');
    }
  } finally {
    await handle.close();
  }
  assertSigningFile(filePath, expected);
  return hash.digest('base64url');
}

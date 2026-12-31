import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { constants as fsConstants, promises as fsp } from 'node:fs';
import path from 'node:path';

import { RUNTIME_INPUT_FORMAT } from './identity-config.mjs';

const ALWAYS_EXCLUDED_DIRECTORY_NAMES = new Set(['.git', 'node_modules']);

/**
 * @typedef Sha256Digest
 * @property {'sha256'} algorithm - Digest algorithm name.
 * @property {string} value - Unpadded base64url SHA-256 digest.
 */

/**
 * @typedef RuntimeFileDescriptor
 * @property {string} path - Canonical POSIX root-relative path.
 * @property {number} size - Exact byte count.
 * @property {Sha256Digest} digest - Exact content SHA-256 digest.
 */

/**
 * @typedef RuntimeTreeSnapshot
 * @property {string} root - Resolved root path inspected.
 * @property {RuntimeFileDescriptor[]} files - Sorted runtime file descriptors.
 * @property {{ format: string, digest: Sha256Digest }} runtimeInput - Independently computed wharfie-runtime-v1 descriptor.
 * @property {number} binMode - POSIX mode bits of `bin/wharfie`.
 * @property {boolean} binExecutable - Whether any executable bit is set on `bin/wharfie`.
 * @property {string[]} presentExcludedDocs - Configured runtime docs present on disk and excluded from hashing.
 */

/**
 * Compare strings strictly by UTF-16 code unit, matching `canonical-order.js`.
 * @param {string} left - First string.
 * @param {string} right - Second string.
 * @returns {number} - Comparator result.
 */
export function compareCanonicalStrings(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Recursively sort plain object keys by canonical code-unit order.
 * @param {any} value - JSON-compatible value.
 * @returns {any} - Canonically sorted clone.
 */
export function sortCanonicalJsonValue(value) {
  if (Array.isArray(value)) {
    return value.map((item) => sortCanonicalJsonValue(item));
  }
  if (value === null || typeof value !== 'object') return value;

  /** @type {Record<string, any>} */
  const sorted = Object.create(null);
  for (const key of Object.keys(value).sort(compareCanonicalStrings)) {
    sorted[key] = sortCanonicalJsonValue(value[key]);
  }
  return sorted;
}

/**
 * Compute unpadded base64url SHA-256 of bytes or UTF-8 string.
 * @param {string | Buffer | Uint8Array} value - Input payload.
 * @returns {string} - 43-character canonical base64url digest.
 */
export function sha256Base64Url(value) {
  const buffer = typeof value === 'string' ? Buffer.from(value, 'utf8') : value;
  return createHash('sha256').update(buffer).digest('base64url');
}

/**
 * @param {string} parentPath - Candidate parent path.
 * @param {string} candidatePath - Candidate descendant path.
 * @returns {boolean} - Whether candidate stays within parent.
 */
function isWithin(parentPath, candidatePath) {
  const rel = path.relative(parentPath, candidatePath);
  return (
    rel === '' ||
    (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel))
  );
}

/**
 * Read a non-symlink regular file cleanly via `O_NOFOLLOW`.
 * @param {string} filePath - Absolute file path.
 * @param {string} logicalPath - Display path.
 * @returns {Promise<Buffer>} - File bytes.
 */
async function readRegularFileNoFollow(filePath, logicalPath) {
  const noFollow =
    typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
  const handle = await fsp.open(filePath, fsConstants.O_RDONLY | noFollow);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new TypeError(
        `Runtime path '${logicalPath}' must be a regular file.`,
      );
    }
    const bytes = Buffer.allocUnsafe(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const read = await handle.read(bytes, offset, stat.size - offset, offset);
      if (read.bytesRead === 0) {
        throw new Error(
          `Runtime file '${logicalPath}' shrank while being read.`,
        );
      }
      offset += read.bytesRead;
    }
    return bytes;
  } finally {
    await handle.close();
  }
}

/**
 * Compute the canonical `wharfie-runtime-v1` input descriptor from a sorted
 * runtime file descriptor list.
 * @param {RuntimeFileDescriptor[]} files - Sorted file descriptors.
 * @returns {{ format: string, digest: Sha256Digest }} - Runtime input descriptor.
 */
export function computeRuntimeInputFromDescriptors(files) {
  const canonicalJson = JSON.stringify(
    sortCanonicalJsonValue({
      format: RUNTIME_INPUT_FORMAT,
      files,
    }),
  );
  return {
    format: RUNTIME_INPUT_FORMAT,
    digest: {
      algorithm: 'sha256',
      value: sha256Base64Url(canonicalJson),
    },
  };
}

/**
 * Independently collect every runtime file descriptor hashed by
 * `createRuntimeInput()`, mirroring the compiler's exact inclusion rules and
 * symlink rejection while recording `bin/wharfie` mode bits and excluded docs.
 * @param {string} runtimeRoot - Candidate Wharfie package root.
 * @param {{ excludedRuntimeDocPaths: string[], forbiddenRuntimePrefixes?: string[] }} options - Inclusion rules.
 * @returns {Promise<RuntimeTreeSnapshot>} - Runtime descriptors and digest.
 */
export async function describeRuntimeFiles(runtimeRoot, options) {
  const root = path.resolve(runtimeRoot);
  const rootStat = await fsp.lstat(root);
  if (!rootStat.isDirectory()) {
    throw new TypeError(`Runtime root '${root}' must be a directory.`);
  }
  const realRoot = await fsp.realpath(root);
  const excludedDocs = new Set(options.excludedRuntimeDocPaths);
  const forbiddenPrefixes = options.forbiddenRuntimePrefixes || [];

  /** @type {RuntimeFileDescriptor[]} */
  const files = [];
  /** @type {string[]} */
  const presentExcludedDocs = [];
  /** @type {number | null} */
  let binMode = null;

  /**
   * @param {string} logicalPath - POSIX path.
   * @param {'file' | 'directory'} kind - Entry kind.
   * @returns {boolean} - Whether path participates in runtime identity.
   */
  function includePath(logicalPath, kind) {
    if (logicalPath === 'package.json' && kind === 'file') return true;
    if (kind === 'file' && excludedDocs.has(logicalPath)) {
      presentExcludedDocs.push(logicalPath);
      return false;
    }
    if (logicalPath === 'src' || logicalPath.startsWith('src/')) return true;
    if (logicalPath === 'bin' && kind === 'directory') return true;
    if (logicalPath === 'bin/wharfie' && kind === 'file') return true;
    return false;
  }

  /**
   * @param {string} directoryPath - Absolute directory path.
   * @param {string} relativeDirectory - Native relative path.
   * @returns {Promise<void>}
   */
  async function walk(directoryPath, relativeDirectory) {
    const entries = await fsp.readdir(directoryPath, { withFileTypes: true });
    entries.sort((left, right) =>
      compareCanonicalStrings(left.name, right.name),
    );

    for (const entry of entries) {
      const relativePath = relativeDirectory
        ? path.join(relativeDirectory, entry.name)
        : entry.name;
      const logicalPath = relativePath.split(path.sep).join('/');
      const absolutePath = path.join(directoryPath, entry.name);
      const stats = await fsp.lstat(absolutePath);

      if (stats.isSymbolicLink()) {
        throw new TypeError(
          `Runtime path '${logicalPath}' must not be a symbolic link.`,
        );
      }

      if (stats.isDirectory()) {
        if (ALWAYS_EXCLUDED_DIRECTORY_NAMES.has(entry.name)) continue;
        if (!includePath(logicalPath, 'directory')) continue;
        const realDirectory = await fsp.realpath(absolutePath);
        if (!isWithin(realRoot, realDirectory)) {
          throw new TypeError(
            `Runtime directory '${logicalPath}' escapes its root.`,
          );
        }
        await walk(absolutePath, relativePath);
        continue;
      }

      if (!stats.isFile()) {
        if (
          relativeDirectory !== '' ||
          logicalPath === 'package.json' ||
          logicalPath === 'bin/wharfie'
        ) {
          throw new TypeError(
            `Runtime path '${logicalPath}' must be a regular file or directory.`,
          );
        }
        continue;
      }

      if (!includePath(logicalPath, 'file')) continue;

      for (const prefix of forbiddenPrefixes) {
        if (logicalPath.startsWith(prefix)) {
          throw new Error(
            `Runtime descriptor set unexpectedly included forbidden path '${logicalPath}'.`,
          );
        }
      }

      if (logicalPath === 'bin/wharfie') {
        binMode = stats.mode & 0o777;
      }

      const bytes = await readRegularFileNoFollow(absolutePath, logicalPath);
      files.push({
        path: logicalPath,
        size: bytes.byteLength,
        digest: {
          algorithm: 'sha256',
          value: sha256Base64Url(bytes),
        },
      });
    }
  }

  await walk(root, '');
  files.sort((left, right) => compareCanonicalStrings(left.path, right.path));
  presentExcludedDocs.sort(compareCanonicalStrings);

  if (files.length === 0) {
    throw new TypeError(
      `Wharfie runtime root '${root}' does not contain package runtime files.`,
    );
  }
  if (binMode === null) {
    throw new Error(`Wharfie runtime root '${root}' is missing 'bin/wharfie'.`);
  }

  return {
    root,
    files,
    runtimeInput: computeRuntimeInputFromDescriptors(files),
    binMode,
    binExecutable: (binMode & 0o111) !== 0,
    presentExcludedDocs,
  };
}

/**
 * Compute a structured diff between two sorted runtime file descriptor arrays.
 * @param {RuntimeFileDescriptor[]} left - Baseline descriptor list.
 * @param {RuntimeFileDescriptor[]} right - Comparison descriptor list.
 * @returns {{ identical: boolean, added: RuntimeFileDescriptor[], removed: RuntimeFileDescriptor[], changed: Array<{ path: string, left: RuntimeFileDescriptor, right: RuntimeFileDescriptor }> }} - Descriptor diff.
 */
export function diffRuntimeDescriptors(left, right) {
  const leftMap = new Map(left.map((entry) => [entry.path, entry]));
  const rightMap = new Map(right.map((entry) => [entry.path, entry]));

  /** @type {RuntimeFileDescriptor[]} */
  const added = [];
  /** @type {RuntimeFileDescriptor[]} */
  const removed = [];
  /** @type {Array<{ path: string, left: RuntimeFileDescriptor, right: RuntimeFileDescriptor }>} */
  const changed = [];

  for (const [entryPath, leftEntry] of leftMap.entries()) {
    const rightEntry = rightMap.get(entryPath);
    if (!rightEntry) {
      removed.push(leftEntry);
      continue;
    }
    if (
      leftEntry.size !== rightEntry.size ||
      leftEntry.digest.algorithm !== rightEntry.digest.algorithm ||
      leftEntry.digest.value !== rightEntry.digest.value
    ) {
      changed.push({ path: entryPath, left: leftEntry, right: rightEntry });
    }
  }

  for (const [entryPath, rightEntry] of rightMap.entries()) {
    if (!leftMap.has(entryPath)) {
      added.push(rightEntry);
    }
  }

  added.sort((a, b) => compareCanonicalStrings(a.path, b.path));
  removed.sort((a, b) => compareCanonicalStrings(a.path, b.path));
  changed.sort((a, b) => compareCanonicalStrings(a.path, b.path));

  return {
    identical:
      added.length === 0 && removed.length === 0 && changed.length === 0,
    added,
    removed,
    changed,
  };
}

/**
 * Assert two runtime descriptor sets match exactly, with concise path diffs on
 * mismatch (e.g., an unshipped `src/` file missing from `package.json#files`).
 * @param {string} leftLabel - Baseline label.
 * @param {RuntimeFileDescriptor[]} left - Baseline descriptors.
 * @param {string} rightLabel - Comparison label.
 * @param {RuntimeFileDescriptor[]} right - Comparison descriptors.
 * @returns {void}
 */
export function assertRuntimeDescriptorsEqual(
  leftLabel,
  left,
  rightLabel,
  right,
) {
  const diff = diffRuntimeDescriptors(left, right);
  if (!diff.identical) {
    const lines = [
      `Runtime file descriptors diverged between ${leftLabel} and ${rightLabel}:`,
    ];
    if (diff.removed.length > 0) {
      lines.push(
        `  Only in ${leftLabel} (${diff.removed.length}): ${diff.removed
          .slice(0, 20)
          .map((item) => item.path)
          .join(', ')}`,
      );
    }
    if (diff.added.length > 0) {
      lines.push(
        `  Only in ${rightLabel} (${diff.added.length}): ${diff.added
          .slice(0, 20)
          .map((item) => item.path)
          .join(', ')}`,
      );
    }
    if (diff.changed.length > 0) {
      lines.push(
        `  Different bytes (${diff.changed.length}): ${diff.changed
          .slice(0, 20)
          .map((item) => item.path)
          .join(', ')}`,
      );
    }
    assert.fail(lines.join('\n'));
  }
}

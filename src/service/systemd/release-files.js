import { createHash } from 'node:crypto';
import { constants as fsConstants, promises as fsp } from 'node:fs';
import path from 'node:path';

import { assertApplicationRevisionId } from '../../contracts/application-revision.js';
import { assertArtifactId } from '../../contracts/artifact-record.js';
import { inspectArtifactBytes } from '../../host/packaged-artifact.js';
import { getBuildTargetId } from '../../contracts/build-target.js';
import {
  createSystemdUserServiceRelease,
  createSystemdUserServiceUnit,
  validateSystemdUserServiceRelease,
} from './systemd-user-service.js';
import {
  SYSTEMD_USER_SERVICE_RELEASE_PRUNE_MAX_ARTIFACT_BYTES,
  SYSTEMD_USER_SERVICE_RELEASE_PRUNE_MAX_DIRECTORY_ENTRIES,
  parseSystemdUserServiceReleasePruneTombstoneName,
} from './systemd-user-service-release-prune.js';

export const UNINSTALL_MARKER_KIND =
  'wharfie.systemd-user-service.uninstall-marker';
export const UNINSTALL_MARKER_SCHEMA_VERSION = 2;
const MAX_SERVICE_RECORD_BYTES = 64 * 1024;
export const ATOMIC_PUBLICATION_TOKEN_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * @param {unknown} error - Candidate filesystem error.
 * @param {string} code - Expected code.
 * @returns {boolean} - Whether code matches.
 */
export function hasCode(error, code) {
  return (
    error !== null &&
    typeof error === 'object' &&
    'code' in error &&
    String(error.code) === code
  );
}

/**
 * Sync a directory entry after an atomic rename or link replacement.
 * @param {typeof import('node:fs').promises} fsOps - Filesystem implementation.
 * @param {string} directory - Directory to sync.
 * @returns {Promise<void>} - Resolves after sync.
 */
export async function syncDirectory(fsOps, directory) {
  const handle = await fsOps.open(directory, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/**
 * Read at most one fixed number of directory entries without materializing an
 * unbounded namespace in memory.
 * @param {typeof import('node:fs').promises} fsOps - Filesystem implementation.
 * @param {string} directory - Exact directory to enumerate.
 * @param {number} maximum - Inclusive entry limit.
 * @param {string} label - Safe boundary label.
 * @returns {Promise<string[]>} - Canonically sorted basenames.
 */
export async function readBoundedDirectoryNames(
  fsOps,
  directory,
  maximum,
  label,
) {
  const opened = await fsOps.opendir(directory);
  /** @type {string[]} */
  const names = [];
  try {
    while (true) {
      const entry = await opened.read();
      if (entry === null) break;
      names.push(entry.name);
      if (names.length > maximum) {
        throw new Error(`${label} exceeds its entry limit.`);
      }
    }
  } finally {
    await opened.close().catch((error) => {
      if (!hasCode(error, 'ERR_DIR_CLOSED')) throw error;
    });
  }
  return names.sort();
}

/**
 * @param {import('node:fs').Stats} stats - Opened or lstat filesystem state.
 * @param {'file'|'directory'} kind - Required concrete type.
 * @param {string} label - Safe boundary label.
 * @param {number | undefined} expectedUid - Required owner when supplied.
 * @returns {void} - Returns for a private, owned concrete object.
 */
export function assertManagedStats(stats, kind, label, expectedUid) {
  const matches = kind === 'file' ? stats.isFile() : stats.isDirectory();
  if (!matches || stats.isSymbolicLink()) {
    throw new Error(`${label} must be a real ${kind}.`);
  }
  if (
    expectedUid !== undefined &&
    typeof stats.uid === 'number' &&
    stats.uid !== expectedUid
  ) {
    throw new Error(`${label} must be owned by the service user.`);
  }
  if ((stats.mode & 0o022) !== 0) {
    throw new Error(`${label} must not be writable by group or other users.`);
  }
}

/**
 * @param {typeof import('node:fs').promises} fsOps - Filesystem implementation.
 * @param {string} targetPath - Managed path.
 * @param {'file'|'directory'} kind - Required concrete type.
 * @param {string} label - Safe boundary label.
 * @param {number} [expectedUid] - Required owner.
 * @returns {Promise<import('node:fs').Stats>} - Non-link filesystem state.
 */
export async function assertRealPath(
  fsOps,
  targetPath,
  kind,
  label,
  expectedUid,
) {
  const stats = await fsOps.lstat(targetPath);
  assertManagedStats(stats, kind, label, expectedUid);
  return stats;
}

/**
 * Read one bounded managed record through a no-follow file descriptor. The
 * descriptor, rather than a second pathname lookup, owns the bytes parsed.
 * @param {{fsOps: typeof import('node:fs').promises, filePath: string, label: string, uid: number, maxBytes?: number}} options - Record boundary.
 * @returns {Promise<string>} - Stable UTF-8 contents.
 */
export async function readManagedTextFile(options) {
  const handle = await options.fsOps.open(
    options.filePath,
    fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0),
  );
  try {
    const before = await handle.stat();
    assertManagedStats(before, 'file', options.label, options.uid);
    const maximum = options.maxBytes || MAX_SERVICE_RECORD_BYTES;
    if (before.size > maximum) {
      throw new Error(`${options.label} exceeds its byte limit.`);
    }
    const contents = await handle.readFile({ encoding: 'utf8' });
    const after = await handle.stat();
    if (
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs ||
      Buffer.byteLength(contents, 'utf8') > maximum
    ) {
      throw new Error(`${options.label} changed while it was being read.`);
    }
    return contents;
  } finally {
    await handle.close();
  }
}

/**
 * Create and validate one managed directory only after its parent has already
 * been validated by the caller.
 * @param {typeof import('node:fs').promises} fsOps - Filesystem implementation.
 * @param {string} directory - Directory to create or reuse.
 * @param {string} label - Boundary label.
 * @param {number} uid - Required owner.
 * @returns {Promise<void>} - Resolves for a private real directory.
 */
export async function ensureManagedDirectory(fsOps, directory, label, uid) {
  await fsOps.mkdir(directory, { recursive: true, mode: 0o700 });
  const stats = await fsOps.lstat(directory);
  if (!stats.isDirectory() || stats.isSymbolicLink()) {
    throw new Error(`${label} must be a real directory.`);
  }
  if (typeof stats.uid === 'number' && stats.uid !== uid) {
    throw new Error(`${label} must be owned by the service user.`);
  }
  if ((stats.mode & 0o077) !== 0) {
    await fsOps.chmod(directory, 0o700);
  }
  await assertRealPath(fsOps, directory, 'directory', label, uid);
}

/**
 * Create or validate one account-owned shared directory without changing the
 * permissions of an existing path. Wharfie owns its unit file, not the
 * account's shared XDG/systemd directory policy.
 * @param {typeof import('node:fs').promises} fsOps - Filesystem implementation.
 * @param {string} directory - Shared directory to create or reuse.
 * @param {string} label - Boundary label.
 * @param {number} uid - Required owner.
 * @returns {Promise<void>} - Resolves for a real, non-writable shared directory.
 */
export async function ensureSharedDirectory(fsOps, directory, label, uid) {
  try {
    await fsOps.mkdir(directory, { recursive: true, mode: 0o700 });
  } catch (error) {
    if (!hasCode(error, 'EEXIST')) throw error;
  }
  await assertRealPath(fsOps, directory, 'directory', label, uid);
}

/**
 * Establish the exact app-owned data tree component by component so a managed
 * ancestor cannot redirect later reads or writes through a symbolic link.
 * @param {typeof import('node:fs').promises} fsOps - Filesystem implementation.
 * @param {Readonly<Record<string, string>>} layout - Derived layout.
 * @param {number} uid - Required filesystem owner.
 * @returns {Promise<void>} - Resolves after the service root is safe.
 */
export async function ensureManagedServiceRoot(fsOps, layout, uid) {
  await ensureManagedDirectory(
    fsOps,
    layout.dataRoot,
    'Wharfie data root',
    uid,
  );
  const applicationsRoot = path.dirname(layout.serviceRoot);
  await ensureManagedDirectory(
    fsOps,
    applicationsRoot,
    'Wharfie applications root',
    uid,
  );
  await ensureManagedDirectory(
    fsOps,
    layout.serviceRoot,
    'Systemd user-service root',
    uid,
  );
}

/**
 * Validate an existing app-owned data tree without creating it.
 * @param {typeof import('node:fs').promises} fsOps - Filesystem implementation.
 * @param {Readonly<Record<string, string>>} layout - Derived layout.
 * @param {number} uid - Required filesystem owner.
 * @returns {Promise<boolean>} - Whether the complete service root exists.
 */
export async function hasManagedServiceRoot(fsOps, layout, uid) {
  try {
    await fsOps.lstat(layout.serviceRoot);
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return false;
    throw error;
  }
  const directories = [
    [layout.dataRoot, 'Wharfie data root'],
    [path.dirname(layout.serviceRoot), 'Wharfie applications root'],
    [layout.serviceRoot, 'Systemd user-service root'],
  ];
  for (const [directory, label] of directories) {
    try {
      await assertRealPath(fsOps, directory, 'directory', label, uid);
    } catch (error) {
      if (hasCode(error, 'ENOENT')) return false;
      throw error;
    }
  }
  return true;
}

/**
 * @param {typeof import('node:fs').promises} fsOps - Filesystem implementation.
 * @param {string} targetPath - Exact path to inspect.
 * @returns {Promise<import('node:fs').Stats | null>} - lstat result or absence.
 */
export async function lstatIfPresent(fsOps, targetPath) {
  try {
    return await fsOps.lstat(targetPath);
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return null;
    throw error;
  }
}

/**
 * Atomically publish a small file without following an existing destination
 * symlink during the write.
 * @param {{fsOps: typeof import('node:fs').promises, filePath: string, contents: string, mode: number, token: string, uid: number}} options - Publication inputs.
 * @returns {Promise<void>} - Resolves after file and parent sync.
 */
export async function writeFileAtomic(options) {
  const parent = path.dirname(options.filePath);
  const temporary = path.join(
    parent,
    `.${path.basename(options.filePath)}.${options.token}.tmp`,
  );
  await options.fsOps.mkdir(parent, { recursive: true, mode: 0o700 });
  await assertRealPath(
    options.fsOps,
    parent,
    'directory',
    'Managed publication directory',
    options.uid,
  );
  let handle;
  try {
    handle = await options.fsOps.open(
      temporary,
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY,
      options.mode,
    );
    await handle.writeFile(options.contents, 'utf8');
    await handle.sync();
    await handle.close();
    handle = undefined;
    await options.fsOps.rename(temporary, options.filePath);
    await assertRealPath(
      options.fsOps,
      options.filePath,
      'file',
      'Managed published file',
      options.uid,
    );
    await syncDirectory(options.fsOps, parent);
  } catch (error) {
    await handle?.close().catch(() => undefined);
    await options.fsOps.unlink(temporary).catch(() => undefined);
    throw error;
  }
}

/**
 * Atomically select one immutable release using a relative same-directory
 * symlink. `rename` replaces an earlier symlink without an absent window.
 * @param {{fsOps: typeof import('node:fs').promises, layout: Readonly<Record<string, string>>, artifactId: string, token: string}} options - Selection inputs.
 * @returns {Promise<void>} - Resolves after the parent directory is synced.
 */
export async function selectRelease(options) {
  const releaseDirectory = path.join(
    options.layout.releasesRoot,
    options.artifactId,
  );
  const relative = path.relative(options.layout.serviceRoot, releaseDirectory);
  const temporary = path.join(
    options.layout.serviceRoot,
    `.current.${options.token}.tmp`,
  );
  try {
    await options.fsOps.symlink(relative, temporary, 'dir');
    await options.fsOps.rename(temporary, options.layout.currentLink);
    await syncDirectory(options.fsOps, options.layout.serviceRoot);
  } catch (error) {
    await options.fsOps.unlink(temporary).catch(() => undefined);
    throw error;
  }
}

/**
 * @param {Readonly<Record<string, any>>} left - Byte observation.
 * @param {Readonly<Record<string, any>>} right - Byte observation.
 * @returns {boolean} - Exact byte identity match.
 */
export function hasSameArtifactBytes(left, right) {
  return (
    left.artifactId === right.artifactId &&
    left.size === right.size &&
    left.byteDigest?.algorithm === right.byteDigest?.algorithm &&
    left.byteDigest?.value === right.byteDigest?.value
  );
}

/**
 * @param {Readonly<Record<string, any>> | null | undefined} release - Release record or reference.
 * @param {Readonly<Record<string, any>> | null | undefined} reference - Exact activation reference.
 * @returns {boolean} - Whether both identities name the same immutable release.
 */
export function hasSameReleaseReference(release, reference) {
  return (
    release === reference ||
    (release !== null &&
      release !== undefined &&
      reference !== null &&
      reference !== undefined &&
      release.artifactId === reference.artifactId &&
      release.revisionId === reference.revisionId)
  );
}

/**
 * @param {string} releasesRoot - Exact release namespace root.
 * @param {string} releaseDirectory - Candidate direct child.
 * @returns {void} - Returns only for one canonical direct child path.
 */
function assertReleaseDirectoryPath(releasesRoot, releaseDirectory) {
  if (
    !path.isAbsolute(releaseDirectory) ||
    path.normalize(releaseDirectory) !== releaseDirectory ||
    path.dirname(releaseDirectory) !== releasesRoot ||
    path.basename(releaseDirectory) === '.' ||
    path.basename(releaseDirectory) === '..'
  ) {
    throw new Error(
      'Systemd user-service release directory is outside its fixed namespace.',
    );
  }
}

/**
 * Require the complete immutable two-file release shape before reading or
 * deleting it.
 * @param {{fsOps: typeof import('node:fs').promises, releaseDirectory: string, uid: number}} options - Exact directory boundary.
 * @returns {Promise<void>} - Resolves only for `app` plus `release.json`.
 */
async function assertExactImmutableReleaseContents(options) {
  const names = await readBoundedDirectoryNames(
    options.fsOps,
    options.releaseDirectory,
    2,
    'Systemd user-service release directory',
  );
  if (names.length !== 2 || names[0] !== 'app' || names[1] !== 'release.json') {
    throw new Error(
      'Systemd user-service release directory must contain exactly app and release.json.',
    );
  }
  for (const name of names) {
    const stats = await assertRealPath(
      options.fsOps,
      path.join(options.releaseDirectory, name),
      'file',
      `Systemd user-service release ${name}`,
      options.uid,
    );
    if (typeof stats.nlink === 'number' && stats.nlink !== 1) {
      throw new Error(
        `Systemd user-service release ${name} must have one filesystem link.`,
      );
    }
  }
}

/**
 * Read and validate one immutable release receipt from a canonical directory
 * or an authenticated same-root prune tombstone.
 * @param {{fsOps: typeof import('node:fs').promises, layout: Readonly<Record<string, string>>, uid: number, target?: unknown, artifactId: string, revisionId?: string, releaseDirectory?: string, maximumArtifactBytes?: number}} options - Receipt boundary.
 * @returns {Promise<Readonly<Record<string, any>>>} - Validated release record.
 */
async function readImmutableReleaseRecord(options) {
  assertArtifactId(options.artifactId, 'systemd release artifactId');
  if (options.revisionId !== undefined) {
    assertApplicationRevisionId(
      options.revisionId,
      'systemd release revisionId',
    );
  }
  const canonicalReleaseDirectory = path.join(
    options.layout.releasesRoot,
    options.artifactId,
  );
  const releaseDirectory =
    options.releaseDirectory || canonicalReleaseDirectory;
  assertReleaseDirectoryPath(options.layout.releasesRoot, releaseDirectory);
  const releasePath = path.join(releaseDirectory, 'release.json');
  const canonicalArtifactPath = path.join(canonicalReleaseDirectory, 'app');
  await assertRealPath(
    options.fsOps,
    options.layout.releasesRoot,
    'directory',
    'Systemd user-service releases root',
    options.uid,
  );
  await assertRealPath(
    options.fsOps,
    releaseDirectory,
    'directory',
    'Systemd user-service release directory',
    options.uid,
  );
  const releaseStats = await assertRealPath(
    options.fsOps,
    releasePath,
    'file',
    'Systemd user-service release receipt',
    options.uid,
  );
  if (typeof releaseStats.nlink === 'number' && releaseStats.nlink !== 1) {
    throw new Error(
      'Systemd user-service release receipt must have one filesystem link.',
    );
  }
  const release = validateSystemdUserServiceRelease(
    JSON.parse(
      await readManagedTextFile({
        fsOps: options.fsOps,
        filePath: releasePath,
        label: 'Systemd user-service release receipt',
        uid: options.uid,
      }),
    ),
  );
  if (
    release.appId !== options.layout.appId ||
    release.artifactId !== options.artifactId ||
    (options.revisionId !== undefined &&
      release.revisionId !== options.revisionId) ||
    release.artifactPath !== canonicalArtifactPath ||
    (options.target !== undefined &&
      getBuildTargetId(release.target) !== getBuildTargetId(options.target))
  ) {
    throw new Error(
      'Systemd user-service immutable release disagrees with its reference.',
    );
  }
  const maximumArtifactBytes =
    options.maximumArtifactBytes ?? Number.MAX_SAFE_INTEGER;
  if (
    !Number.isSafeInteger(maximumArtifactBytes) ||
    maximumArtifactBytes < 0 ||
    release.size > maximumArtifactBytes
  ) {
    throw new Error(
      'Systemd user-service immutable release exceeds the artifact-byte limit.',
    );
  }
  return release;
}

/**
 * Read and verify one immutable release directory by content identity. The
 * optional revision fence lets the selected-link reader discover its own
 * revision while activation recovery requires an exact stored reference. A
 * physical directory override is accepted only for an authenticated
 * same-root prune tombstone; the receipt must still name its canonical path.
 * @param {{fsOps: typeof import('node:fs').promises, layout: Readonly<Record<string, string>>, inspectBytes: typeof import('../../host/packaged-artifact.js').inspectArtifactBytes, uid: number, target?: unknown, artifactId: string, revisionId?: string, releaseDirectory?: string, maximumArtifactBytes?: number}} options - Immutable release boundary.
 * @returns {Promise<Readonly<Record<string, any>>>} - Verified release.
 */
export async function readImmutableRelease(options) {
  const releaseDirectory =
    options.releaseDirectory ||
    path.join(options.layout.releasesRoot, options.artifactId);
  const releaseArtifactPath = path.join(releaseDirectory, 'app');
  const release = await readImmutableReleaseRecord(options);
  await assertExactImmutableReleaseContents({
    fsOps: options.fsOps,
    releaseDirectory,
    uid: options.uid,
  });
  await assertRealPath(
    options.fsOps,
    releaseArtifactPath,
    'file',
    'Systemd user-service release artifact',
    options.uid,
  );
  const observed = await options.inspectBytes(releaseArtifactPath);
  if (!hasSameArtifactBytes(observed, release)) {
    throw new Error(
      'Systemd user-service immutable release bytes failed verification.',
    );
  }
  return release;
}

/**
 * Resolve an exact durable activation reference to verified immutable bytes.
 * @param {{fsOps?: typeof import('node:fs').promises, layout: Readonly<Record<string, string>>, inspectBytes?: typeof import('../../host/packaged-artifact.js').inspectArtifactBytes, uid: number, target: unknown, reference: Readonly<{artifactId: string, revisionId: string}>}} options - Exact release lookup.
 * @returns {Promise<Readonly<Record<string, any>>>} - Verified release.
 */
export async function readReleaseByReference(options) {
  if (
    !options.reference ||
    typeof options.reference !== 'object' ||
    Array.isArray(options.reference) ||
    Object.keys(options.reference).length !== 2 ||
    !Object.prototype.hasOwnProperty.call(options.reference, 'artifactId') ||
    !Object.prototype.hasOwnProperty.call(options.reference, 'revisionId')
  ) {
    throw new TypeError(
      'Systemd user-service release reference must contain only artifactId and revisionId.',
    );
  }
  return await readImmutableRelease({
    ...options,
    fsOps: options.fsOps || fsp,
    inspectBytes: options.inspectBytes || inspectArtifactBytes,
    artifactId: options.reference.artifactId,
    revisionId: options.reference.revisionId,
  });
}

/**
 * Read and verify the optional immutable release selected by `current` without
 * relying on an installation receipt. This is the only authority that lets an
 * orphan cleanup remove the selector or retain an identity tombstone.
 * @param {{fsOps: typeof import('node:fs').promises, layout: Readonly<Record<string, string>>, inspectBytes: typeof import('../../host/packaged-artifact.js').inspectArtifactBytes, uid: number, target: unknown}} options - Managed selection boundary.
 * @returns {Promise<Readonly<Record<string, any>> | null>} - Verified selected release or null.
 */
export async function readSelectedRelease(options) {
  if (
    !(await hasManagedServiceRoot(options.fsOps, options.layout, options.uid))
  ) {
    return null;
  }
  let before;
  try {
    before = await options.fsOps.lstat(options.layout.currentLink);
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return null;
    throw error;
  }
  if (!before.isSymbolicLink()) {
    throw new Error(
      'Systemd user-service current selection must be a symbolic link.',
    );
  }
  if (typeof before.uid === 'number' && before.uid !== options.uid) {
    throw new Error(
      'Systemd user-service current selection must be owned by the service user.',
    );
  }
  const selected = await options.fsOps.readlink(options.layout.currentLink);
  const after = await options.fsOps.lstat(options.layout.currentLink);
  if (
    !after.isSymbolicLink() ||
    before.dev !== after.dev ||
    before.ino !== after.ino ||
    before.mtimeMs !== after.mtimeMs ||
    before.ctimeMs !== after.ctimeMs
  ) {
    throw new Error(
      'Systemd user-service current selection changed while it was being read.',
    );
  }
  if (
    path.isAbsolute(selected) ||
    path.dirname(selected) !== 'releases' ||
    path.basename(selected) === '.' ||
    path.basename(selected) === '..'
  ) {
    throw new Error('Systemd user-service current selection is invalid.');
  }
  const artifactId = path.basename(selected);
  const releaseDirectory = path.join(options.layout.releasesRoot, artifactId);
  if (
    selected !== path.relative(options.layout.serviceRoot, releaseDirectory)
  ) {
    throw new Error('Systemd user-service current selection is invalid.');
  }
  return await readImmutableRelease({
    ...options,
    artifactId,
  });
}

/**
 * @param {string} name - Candidate canonical release-directory basename.
 * @returns {string | null} - Exact artifact ID or null.
 */
function parseReleaseDirectoryArtifactId(name) {
  try {
    assertArtifactId(name, 'systemd release directory artifactId');
    return name;
  } catch {
    return null;
  }
}

/**
 * Parse only Wharfie's private unpublished release-stage namespace.
 * @param {string} name - Candidate direct-child basename.
 * @returns {Readonly<{artifactId: string, token: string}> | null} - Exact identity or null.
 */
function parseReleaseStageTemporaryName(name) {
  if (typeof name !== 'string') return null;
  const parts = name.split('.');
  if (
    parts.length !== 4 ||
    parts[0] !== '' ||
    parts[3] !== 'tmp' ||
    !ATOMIC_PUBLICATION_TOKEN_PATTERN.test(parts[2])
  ) {
    return null;
  }
  try {
    assertArtifactId(parts[1], 'systemd user-service release-stage artifactId');
  } catch {
    return null;
  }
  return Object.freeze({ artifactId: parts[1], token: parts[2] });
}

/**
 * Authenticate one unpublished stage directory left by interrupted
 * publication. Publication creates app before release.json. Recovery removes
 * release.json before app, so complete, app-only, and empty are the only
 * reachable states; receipt-only state fails closed.
 * @param {{fsOps: typeof import('node:fs').promises, layout: Readonly<Record<string, string>>, uid: number, name: string}} options - Stage-temp boundary.
 * @returns {Promise<Readonly<Record<string, any>>>} - Authenticated temp state.
 */
async function inspectReleaseStageTemporary(options) {
  const identity = parseReleaseStageTemporaryName(options.name);
  if (!identity) {
    throw new Error(
      'Systemd user-service release-stage temporary name is malformed.',
    );
  }
  const directory = path.join(options.layout.releasesRoot, options.name);
  assertReleaseDirectoryPath(options.layout.releasesRoot, directory);
  const directoryStats = await assertRealPath(
    options.fsOps,
    directory,
    'directory',
    'Systemd user-service release-stage temporary directory',
    options.uid,
  );
  if ((directoryStats.mode & 0o077) !== 0) {
    throw new Error(
      'Systemd user-service release-stage temporary directory must be private.',
    );
  }
  const names = await readBoundedDirectoryNames(
    options.fsOps,
    directory,
    2,
    'Systemd user-service release-stage temporary directory',
  );
  const hasArtifact = names.includes('app');
  const hasReceipt = names.includes('release.json');
  if (
    names.some((name) => name !== 'app' && name !== 'release.json') ||
    (hasReceipt && !hasArtifact)
  ) {
    throw new Error(
      'Systemd user-service release-stage temporary directory has an unsupported partial state.',
    );
  }
  for (const name of names) {
    const stats = await options.fsOps.lstat(path.join(directory, name));
    if (
      !stats.isFile() ||
      stats.isSymbolicLink() ||
      (typeof stats.uid === 'number' && stats.uid !== options.uid)
    ) {
      throw new Error(
        `Systemd user-service release-stage ${name} must be an owned real file.`,
      );
    }
    if (typeof stats.nlink === 'number' && stats.nlink !== 1) {
      throw new Error(
        `Systemd user-service release-stage ${name} must have one filesystem link.`,
      );
    }
  }
  return Object.freeze({
    ...identity,
    directory,
    hasArtifact,
    hasReceipt,
  });
}

/**
 * Validate one complete or partially removed deterministic prune tombstone.
 * The deletion order is fixed as app, release.json, then the empty directory,
 * so `release.json` alone and an empty directory are the only recoverable
 * partial states.
 * @param {{fsOps: typeof import('node:fs').promises, layout: Readonly<Record<string, string>>, inspectBytes: typeof import('../../host/packaged-artifact.js').inspectArtifactBytes, uid: number, target?: unknown, name: string, maximumArtifactBytes: number}} options - Tombstone boundary.
 * @returns {Promise<Readonly<Record<string, any>>>} - Authenticated tombstone state.
 */
async function inspectReleasePruneTombstone(options) {
  const identity = parseSystemdUserServiceReleasePruneTombstoneName(
    options.name,
  );
  if (!identity || identity.artifactBytes > options.maximumArtifactBytes) {
    throw new Error(
      'Systemd user-service release-prune tombstone is malformed or exceeds the artifact-byte limit.',
    );
  }
  const directory = path.join(options.layout.releasesRoot, options.name);
  assertReleaseDirectoryPath(options.layout.releasesRoot, directory);
  await assertRealPath(
    options.fsOps,
    directory,
    'directory',
    'Systemd user-service release-prune tombstone',
    options.uid,
  );
  const names = await readBoundedDirectoryNames(
    options.fsOps,
    directory,
    2,
    'Systemd user-service release-prune tombstone',
  );
  const hasArtifact = names.includes('app');
  const hasReceipt = names.includes('release.json');
  if (
    names.some((name) => name !== 'app' && name !== 'release.json') ||
    (hasArtifact && !hasReceipt)
  ) {
    throw new Error(
      'Systemd user-service release-prune tombstone has an unsupported partial state.',
    );
  }
  let release = null;
  if (hasReceipt) {
    release = await readImmutableReleaseRecord({
      fsOps: options.fsOps,
      layout: options.layout,
      uid: options.uid,
      target: options.target,
      artifactId: identity.artifactId,
      revisionId: identity.revisionId,
      releaseDirectory: directory,
      maximumArtifactBytes: options.maximumArtifactBytes,
    });
    if (release.size !== identity.artifactBytes) {
      throw new Error(
        'Systemd user-service release-prune tombstone disagrees with its encoded artifact size.',
      );
    }
  }
  if (hasArtifact) {
    release = await readImmutableRelease({
      fsOps: options.fsOps,
      layout: options.layout,
      inspectBytes: options.inspectBytes,
      uid: options.uid,
      target: options.target,
      artifactId: identity.artifactId,
      revisionId: identity.revisionId,
      releaseDirectory: directory,
      maximumArtifactBytes: options.maximumArtifactBytes,
    });
  }
  return Object.freeze({
    ...identity,
    directory,
    hasArtifact,
    hasReceipt,
    release,
  });
}

/**
 * Preflight the complete bounded release namespace before any deletion.
 * Unknown entries and every malformed canonical or recovery directory abort
 * the whole operation.
 * @param {{fsOps: typeof import('node:fs').promises, layout: Readonly<Record<string, string>>, inspectBytes: typeof import('../../host/packaged-artifact.js').inspectArtifactBytes, uid: number}} options - Namespace boundary.
 * @returns {Promise<Readonly<{releases: Readonly<Array<Readonly<Record<string, any>>>>, tombstones: Readonly<Array<Readonly<Record<string, any>>>>, stagingTemps: Readonly<Array<Readonly<Record<string, any>>>>, artifactBytes: number}>>} - Verified census.
 */
export async function inspectReleasePruneNamespace(options) {
  await assertRealPath(
    options.fsOps,
    options.layout.releasesRoot,
    'directory',
    'Systemd user-service releases root',
    options.uid,
  );
  const names = await readBoundedDirectoryNames(
    options.fsOps,
    options.layout.releasesRoot,
    SYSTEMD_USER_SERVICE_RELEASE_PRUNE_MAX_DIRECTORY_ENTRIES,
    'Systemd user-service releases root',
  );
  /** @type {Readonly<Record<string, any>>[]} */
  const releases = [];
  /** @type {Readonly<Record<string, any>>[]} */
  const tombstones = [];
  /** @type {Readonly<Record<string, any>>[]} */
  const stagingTemps = [];
  const claimedArtifactIds = new Set();
  let artifactBytes = 0;
  for (const name of names) {
    const remaining =
      SYSTEMD_USER_SERVICE_RELEASE_PRUNE_MAX_ARTIFACT_BYTES - artifactBytes;
    const stageTemporary = parseReleaseStageTemporaryName(name);
    if (stageTemporary) {
      stagingTemps.push(
        await inspectReleaseStageTemporary({
          fsOps: options.fsOps,
          layout: options.layout,
          uid: options.uid,
          name,
        }),
      );
      continue;
    }
    const tombstone = parseSystemdUserServiceReleasePruneTombstoneName(name);
    if (tombstone) {
      if (claimedArtifactIds.has(tombstone.artifactId)) {
        throw new Error(
          'Systemd user-service release namespace contains a duplicate artifact ID.',
        );
      }
      const inspected = await inspectReleasePruneTombstone({
        ...options,
        name,
        maximumArtifactBytes: remaining,
      });
      artifactBytes += inspected.artifactBytes;
      tombstones.push(inspected);
      claimedArtifactIds.add(inspected.artifactId);
      continue;
    }
    const artifactId = parseReleaseDirectoryArtifactId(name);
    if (!artifactId) {
      throw new Error(
        'Systemd user-service releases root contains an unrecognized entry.',
      );
    }
    if (claimedArtifactIds.has(artifactId)) {
      throw new Error(
        'Systemd user-service release namespace contains a duplicate artifact ID.',
      );
    }
    const release = await readImmutableRelease({
      ...options,
      artifactId,
      maximumArtifactBytes: remaining,
    });
    artifactBytes += release.size;
    releases.push(release);
    claimedArtifactIds.add(release.artifactId);
  }
  return Object.freeze({
    releases: Object.freeze(releases),
    tombstones: Object.freeze(tombstones),
    stagingTemps: Object.freeze(stagingTemps),
    artifactBytes,
  });
}

/**
 * Remove one authenticated unpublished stage directory in the sole
 * crash-recoverable order: receipt -> app -> directory.
 * @param {{fsOps: typeof import('node:fs').promises, layout: Readonly<Record<string, string>>, uid: number, name: string}} options - Exact stage-temp boundary.
 * @returns {Promise<void>} - Resolves after namespace removal is durable.
 */
export async function removeReleaseStageTemporary(options) {
  const inspected = await inspectReleaseStageTemporary(options);
  if (inspected.hasReceipt) {
    await options.fsOps.unlink(path.join(inspected.directory, 'release.json'));
    await syncDirectory(options.fsOps, inspected.directory);
  }
  if (inspected.hasArtifact) {
    await options.fsOps.unlink(path.join(inspected.directory, 'app'));
    await syncDirectory(options.fsOps, inspected.directory);
  }
  await options.fsOps.rmdir(inspected.directory);
  await syncDirectory(options.fsOps, options.layout.releasesRoot);
}

/**
 * Finish one already authenticated tombstone using the sole supported
 * app -> receipt -> directory deletion order.
 * @param {{fsOps: typeof import('node:fs').promises, layout: Readonly<Record<string, string>>, inspectBytes: typeof import('../../host/packaged-artifact.js').inspectArtifactBytes, uid: number, target?: unknown, name: string}} options - Exact tombstone boundary.
 * @returns {Promise<void>} - Resolves after the namespace removal is durable.
 */
export async function removeReleasePruneTombstone(options) {
  const inspected = await inspectReleasePruneTombstone({
    ...options,
    maximumArtifactBytes: SYSTEMD_USER_SERVICE_RELEASE_PRUNE_MAX_ARTIFACT_BYTES,
  });
  if (inspected.hasArtifact) {
    await options.fsOps.unlink(path.join(inspected.directory, 'app'));
    await syncDirectory(options.fsOps, inspected.directory);
  }
  if (inspected.hasReceipt) {
    await options.fsOps.unlink(path.join(inspected.directory, 'release.json'));
    await syncDirectory(options.fsOps, inspected.directory);
  }
  await options.fsOps.rmdir(inspected.directory);
  await syncDirectory(options.fsOps, options.layout.releasesRoot);
}

/**
 * Validate the private phase marker that makes destructive manager-wiring
 * removal retryable. The marker is published only after systemd confirms the
 * unit is disabled and inactive.
 * @param {unknown} value - Parsed marker.
 * @param {{appId: string, unitName: string, uid: number, layout: Readonly<Record<string, string>>, artifactId?: string, revisionId?: string}} expected - Exact installation binding.
 * @returns {Readonly<Record<string, any>>} - Exact marker.
 */
export function validateUninstallMarker(value, expected) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Systemd user-service uninstall marker is malformed.');
  }
  const marker = /** @type {Record<string, any>} */ (value);
  const keys = [
    'schemaVersion',
    'kind',
    'appId',
    'unitName',
    'uid',
    'layout',
    'unitDigest',
    'receiptState',
    'release',
  ];
  const release = marker.release;
  const releaseKeys = ['artifactId', 'revisionId'];
  const validRelease =
    release === null ||
    (release &&
      typeof release === 'object' &&
      !Array.isArray(release) &&
      Object.keys(release).length === releaseKeys.length &&
      releaseKeys.every((key) =>
        Object.prototype.hasOwnProperty.call(release, key),
      ) &&
      typeof release.artifactId === 'string' &&
      release.artifactId.length > 0 &&
      typeof release.revisionId === 'string' &&
      release.revisionId.length > 0);
  const layoutKeys = Object.keys(expected.layout);
  const validLayout =
    marker.layout &&
    typeof marker.layout === 'object' &&
    !Array.isArray(marker.layout) &&
    Object.keys(marker.layout).length === layoutKeys.length &&
    layoutKeys.every(
      (key) =>
        Object.prototype.hasOwnProperty.call(marker.layout, key) &&
        marker.layout[key] === expected.layout[key],
    );
  const expectedUnitDigest = createHash('sha256')
    .update(createSystemdUserServiceUnit({ layout: expected.layout }), 'utf8')
    .digest('base64url');
  if (
    Object.keys(marker).length !== keys.length ||
    keys.some((key) => !Object.prototype.hasOwnProperty.call(marker, key)) ||
    marker.schemaVersion !== UNINSTALL_MARKER_SCHEMA_VERSION ||
    marker.kind !== UNINSTALL_MARKER_KIND ||
    marker.appId !== expected.appId ||
    marker.unitName !== expected.unitName ||
    marker.uid !== expected.uid ||
    !validLayout ||
    marker.unitDigest !== expectedUnitDigest ||
    !['missing', 'installed', 'uninstalled'].includes(marker.receiptState) ||
    !validRelease ||
    (expected.artifactId !== undefined &&
      release?.artifactId !== expected.artifactId) ||
    (expected.revisionId !== undefined &&
      release?.revisionId !== expected.revisionId)
  ) {
    throw new Error(
      'Systemd user-service uninstall marker disagrees with the installation.',
    );
  }
  return Object.freeze({
    ...marker,
    layout: Object.freeze({ ...marker.layout }),
    release: release === null ? null : Object.freeze({ ...release }),
  });
}

/**
 * Stage exact current executable bytes in an immutable content-addressed
 * release. Existing releases are rehashed before reuse.
 * @param {{fsOps: typeof import('node:fs').promises, layout: Readonly<Record<string, string>>, uid: number, artifactPath: string, artifact: Readonly<Record<string, any>>, pair: import('../../host/embedded/revision-runtime-assets.js').EmbeddedRevisionRuntimePair, installedAt: number, token: string, inspectBytes: typeof import('../../host/packaged-artifact.js').inspectArtifactBytes}} options - Release inputs.
 * @returns {Promise<Readonly<Record<string, any>>>} - Verified release record.
 */
export async function stageRelease(options) {
  if (
    typeof options.token !== 'string' ||
    !ATOMIC_PUBLICATION_TOKEN_PATTERN.test(options.token)
  ) {
    throw new Error(
      'Systemd user-service release-stage publication token is invalid.',
    );
  }
  await options.fsOps.mkdir(options.layout.releasesRoot, {
    recursive: true,
    mode: 0o700,
  });
  await assertRealPath(
    options.fsOps,
    options.layout.releasesRoot,
    'directory',
    'Systemd user-service releases root',
    options.uid,
  );

  const namespace = await inspectReleasePruneNamespace({
    fsOps: options.fsOps,
    layout: options.layout,
    inspectBytes: options.inspectBytes,
    uid: options.uid,
  });
  for (const stagingTemporary of namespace.stagingTemps) {
    await removeReleaseStageTemporary({
      fsOps: options.fsOps,
      layout: options.layout,
      uid: options.uid,
      name: path.basename(stagingTemporary.directory),
    });
  }

  const releaseDirectory = path.join(
    options.layout.releasesRoot,
    options.artifact.artifactId,
  );
  const releaseArtifactPath = path.join(releaseDirectory, 'app');
  const existing = namespace.releases.find(
    (release) => release.artifactId === options.artifact.artifactId,
  );
  if (existing) {
    if (
      existing.appId !== options.pair.runtime.appId ||
      existing.revisionId !== options.pair.runtime.revisionId ||
      existing.artifactPath !== releaseArtifactPath ||
      getBuildTargetId(existing.target) !==
        getBuildTargetId(options.pair.runtime.target) ||
      !hasSameArtifactBytes(existing, options.artifact)
    ) {
      throw new Error(
        'Existing systemd user-service release does not match the packaged artifact.',
      );
    }
    return existing;
  }
  if (
    namespace.tombstones.some(
      (tombstone) => tombstone.artifactId === options.artifact.artifactId,
    )
  ) {
    throw new Error(
      'Systemd user-service release artifact has an interrupted prune tombstone; run service prune before staging it again.',
    );
  }
  if (
    namespace.releases.length + namespace.tombstones.length >=
    SYSTEMD_USER_SERVICE_RELEASE_PRUNE_MAX_DIRECTORY_ENTRIES
  ) {
    throw new Error(
      'Systemd user-service release namespace is full; run service prune before staging another release.',
    );
  }
  if (
    !Number.isSafeInteger(options.artifact.size) ||
    options.artifact.size < 0 ||
    options.artifact.size >
      SYSTEMD_USER_SERVICE_RELEASE_PRUNE_MAX_ARTIFACT_BYTES -
        namespace.artifactBytes
  ) {
    throw new Error(
      'Systemd user-service release namespace would exceed its logical artifact-byte limit; run service prune before staging another release.',
    );
  }
  const temporaryDirectory = path.join(
    options.layout.releasesRoot,
    `.${options.artifact.artifactId}.${options.token}.tmp`,
  );
  let temporaryCreated = false;
  try {
    await options.fsOps.mkdir(temporaryDirectory, { mode: 0o700 });
    temporaryCreated = true;
    const temporaryArtifact = path.join(temporaryDirectory, 'app');
    await options.fsOps.copyFile(
      options.artifactPath,
      temporaryArtifact,
      fsConstants.COPYFILE_EXCL,
    );
    await options.fsOps.chmod(temporaryArtifact, 0o500);
    await assertRealPath(
      options.fsOps,
      temporaryArtifact,
      'file',
      'Staged systemd user-service artifact',
      options.uid,
    );
    const copied = await options.inspectBytes(temporaryArtifact);
    if (!hasSameArtifactBytes(copied, options.artifact)) {
      throw new Error(
        'Packaged artifact changed while its service release was staged.',
      );
    }
    const release = createSystemdUserServiceRelease({
      appId: options.pair.runtime.appId,
      artifactId: copied.artifactId,
      revisionId: options.pair.runtime.revisionId,
      byteDigest: copied.byteDigest,
      size: copied.size,
      target: options.pair.runtime.target,
      installedAt: options.installedAt,
      artifactPath: releaseArtifactPath,
    });
    const releaseRecord = path.join(temporaryDirectory, 'release.json');
    const recordHandle = await options.fsOps.open(
      releaseRecord,
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY,
      0o400,
    );
    try {
      await recordHandle.writeFile(`${JSON.stringify(release, null, 2)}\n`);
      await recordHandle.sync();
    } finally {
      await recordHandle.close();
    }
    const artifactHandle = await options.fsOps.open(temporaryArtifact, 'r');
    try {
      await artifactHandle.sync();
    } finally {
      await artifactHandle.close();
    }
    // Commit the staged directory entries before publishing the directory
    // itself into the content-addressed release namespace.
    await syncDirectory(options.fsOps, temporaryDirectory);
    await options.fsOps.rename(temporaryDirectory, releaseDirectory);
    temporaryCreated = false;
    await syncDirectory(options.fsOps, options.layout.releasesRoot);
    return release;
  } catch (error) {
    if (temporaryCreated) {
      await removeReleaseStageTemporary({
        fsOps: options.fsOps,
        layout: options.layout,
        uid: options.uid,
        name: path.basename(temporaryDirectory),
      }).catch(() => undefined);
    }
    throw error;
  }
}

/**
 * @param {Readonly<Record<string, string>>} expected - Expected layout.
 * @param {Readonly<Record<string, string>>} actual - Persisted layout.
 * @returns {void} - Returns when every derived path matches.
 */
export function assertSameLayout(expected, actual) {
  for (const [key, value] of Object.entries(expected)) {
    if (actual[key] !== value) {
      throw new Error(
        `Installed systemd user-service layout differs at ${key}.`,
      );
    }
  }
}

/**
 * @param {Readonly<Record<string, any>>} left - Release record.
 * @param {Readonly<Record<string, any>>} right - Release record.
 * @returns {boolean} - Whether records are byte-for-byte equivalent JSON.
 */
export function hasSameReleaseRecord(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

/**
 * Publication renames the selector first, then the receipt. Before the
 * SELECTED commit, either rename can already be durable. Compare full
 * immutable records, not just membership in the authorized release set.
 * @param {Readonly<Record<string, any>> | null} installation - Validated receipt.
 * @param {Readonly<Record<string, any>> | null} selected - Verified physical selector.
 * @param {Readonly<Record<string, any>>} source - Verified original B.
 * @param {Readonly<Record<string, any>>} target - Verified retained A.
 * @returns {'source'|'selector'|'receipt'|null} - Last verified publication step.
 */
export function rollbackPublication(installation, selected, source, target) {
  if (
    installation?.state !== 'installed' ||
    !installation.previous ||
    !selected
  )
    return null;
  const atTarget = hasSameReleaseRecord(selected, target);
  if (
    hasSameReleaseRecord(installation.current, source) &&
    hasSameReleaseRecord(installation.previous, target)
  ) {
    if (atTarget) return 'selector';
    if (hasSameReleaseRecord(selected, source)) return 'source';
  }
  if (
    atTarget &&
    hasSameReleaseRecord(installation.current, target) &&
    hasSameReleaseRecord(installation.previous, source)
  )
    return 'receipt';
  return null;
}

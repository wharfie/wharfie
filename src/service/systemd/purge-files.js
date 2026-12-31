import path from 'node:path';

import {
  ATOMIC_PUBLICATION_TOKEN_PATTERN,
  hasCode,
  syncDirectory,
  readBoundedDirectoryNames,
  assertManagedStats,
  assertRealPath,
  readManagedTextFile,
  lstatIfPresent,
} from './release-files.js';

export const PURGE_RETRY_REMEDIATION =
  'Retry service purge with the same --confirm-data-loss application ID.';
const SERVICE_PURGE_TOMBSTONE_PREFIX = '.wharfie-service-purge-v1.';
export const SERVICE_PURGE_MARKER_NAME = '.purging.json';
const SERVICE_PURGE_MARKER_KIND = 'wharfie.systemd-user-service.purge-marker';
const SERVICE_PURGE_MARKER_SCHEMA_VERSION = 1;
const SERVICE_PURGE_TOP_LEVEL_ENTRIES = new Set([
  'installation.json',
  'releases',
  'state',
]);
const SERVICE_PURGE_REMOVAL_BATCH_SIZE = 64;
const SERVICE_PURGE_ERRORS = new WeakSet();

/**
 * @param {string} code - Stable local purge failure code.
 * @param {string} message - Secret-free failure text.
 * @param {unknown} [cause] - Internal cause.
 * @param {string} [remediation] - Exact static retry guidance.
 * @returns {Error} - Tagged operation error.
 */
export function createServicePurgeError(code, message, cause, remediation) {
  const error = new Error(message, cause === undefined ? {} : { cause });
  error.name = 'SystemdUserServicePurgeError';
  Object.assign(error, {
    code,
    ...(remediation ? { remediation } : {}),
  });
  SERVICE_PURGE_ERRORS.add(error);
  return error;
}

/**
 * @param {unknown} error - Candidate already-sanitized purge failure.
 * @returns {boolean} - Whether the failure was created by this module.
 */
export function isServicePurgeError(error) {
  return error instanceof Error && SERVICE_PURGE_ERRORS.has(error);
}

/**
 * Derive the one reserved retry tombstone beside the app root. The logical app
 * ID has already passed the layout's strict validator.
 * @param {Readonly<Record<string, string>>} layout - Fixed service layout.
 * @returns {string} - Canonical direct-child tombstone path.
 */
function createServicePurgeTombstonePath(layout) {
  return path.join(
    path.dirname(layout.serviceRoot),
    `${SERVICE_PURGE_TOMBSTONE_PREFIX}${layout.appId}`,
  );
}

/**
 * Inspect only the derived app root and its reserved purge tombstone. When
 * either exists, every ancestor is required to remain a private, owned real
 * directory before rename or recursive removal is possible.
 * @param {typeof import('node:fs').promises} fsOps - Filesystem implementation.
 * @param {Readonly<Record<string, string>>} layout - Fixed service layout.
 * @param {number} uid - Required filesystem owner.
 * @returns {Promise<Readonly<{applicationRoot: import('node:fs').Stats | null, tombstonePath: string, tombstone: import('node:fs').Stats | null}>>} - Exact purge namespace state.
 */
export async function inspectServicePurgeRoots(fsOps, layout, uid) {
  const tombstonePath = createServicePurgeTombstonePath(layout);
  const [applicationRoot, tombstone] = await Promise.all([
    lstatIfPresent(fsOps, layout.serviceRoot),
    lstatIfPresent(fsOps, tombstonePath),
  ]);
  if (applicationRoot !== null && tombstone !== null) {
    throw createServicePurgeError(
      'systemd-user-service-purge-state-conflict',
      'Systemd user-service purge found both the application root and its retry tombstone.',
      undefined,
      PURGE_RETRY_REMEDIATION,
    );
  }
  if (applicationRoot !== null || tombstone !== null) {
    const applicationsRoot = path.dirname(layout.serviceRoot);
    await assertRealPath(
      fsOps,
      layout.dataRoot,
      'directory',
      'Wharfie data root',
      uid,
    );
    await assertRealPath(
      fsOps,
      applicationsRoot,
      'directory',
      'Wharfie applications root',
      uid,
    );
    if (applicationRoot !== null) {
      assertManagedStats(
        applicationRoot,
        'directory',
        'Systemd user-service root',
        uid,
      );
    }
    if (tombstone !== null) {
      assertManagedStats(
        tombstone,
        'directory',
        'Systemd user-service purge tombstone',
        uid,
      );
    }
  }
  return Object.freeze({
    applicationRoot,
    tombstonePath,
    tombstone,
  });
}

/**
 * Create the exact marker that authenticates an interrupted app-root purge.
 * @param {{pair: import('../../host/embedded/revision-runtime-assets.js').EmbeddedRevisionRuntimePair, layout: Readonly<Record<string, string>>, uid: number}} context - Fixed application context.
 * @returns {Readonly<Record<string, any>>} - Persistable purge marker.
 */
export function createServicePurgeMarker(context) {
  return Object.freeze({
    schemaVersion: SERVICE_PURGE_MARKER_SCHEMA_VERSION,
    kind: SERVICE_PURGE_MARKER_KIND,
    appId: context.pair.runtime.appId,
    unitName: context.layout.unitName,
    uid: context.uid,
    serviceRoot: context.layout.serviceRoot,
    tombstonePath: createServicePurgeTombstonePath(context.layout),
  });
}

/**
 * Require one exact derived purge marker before an interrupted tombstone may
 * be removed.
 * @param {unknown} value - Candidate marker.
 * @param {{pair: import('../../host/embedded/revision-runtime-assets.js').EmbeddedRevisionRuntimePair, layout: Readonly<Record<string, string>>, uid: number}} context - Fixed application context.
 * @returns {Readonly<Record<string, any>>} - Validated marker.
 */
function validateServicePurgeMarker(value, context) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Systemd user-service purge marker is malformed.');
  }
  const marker = /** @type {Record<string, any>} */ (value);
  const expected = createServicePurgeMarker(context);
  const expectedKeys = Object.keys(expected);
  if (
    Object.keys(marker).length !== expectedKeys.length ||
    expectedKeys.some(
      (key) =>
        !Object.prototype.hasOwnProperty.call(marker, key) ||
        marker[key] !== expected[key],
    )
  ) {
    throw new Error(
      'Systemd user-service purge marker disagrees with the application.',
    );
  }
  return expected;
}

/**
 * @param {{fsOps: typeof import('node:fs').promises, root: string, context: {pair: import('../../host/embedded/revision-runtime-assets.js').EmbeddedRevisionRuntimePair, layout: Readonly<Record<string, string>>, uid: number}, filesystemUid: number}} options - Marker location and authority.
 * @returns {Promise<Readonly<Record<string, any>> | null>} - Exact marker or absence.
 */
export async function readServicePurgeMarker(options) {
  try {
    const raw = await readManagedTextFile({
      fsOps: options.fsOps,
      filePath: path.join(options.root, SERVICE_PURGE_MARKER_NAME),
      label: 'Systemd user-service purge marker',
      uid: options.filesystemUid,
    });
    return validateServicePurgeMarker(JSON.parse(raw), options.context);
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return null;
    throw error;
  }
}

/**
 * Require the app/tombstone root to contain only the three canonical managed
 * areas plus the authenticated marker.
 * @param {typeof import('node:fs').promises} fsOps - Filesystem implementation.
 * @param {string} root - App root or isolated tombstone.
 * @returns {Promise<string[]>} - Sorted top-level names.
 */
export async function inspectServicePurgeTopLevel(fsOps, root) {
  const names = await readBoundedDirectoryNames(
    fsOps,
    root,
    SERVICE_PURGE_TOP_LEVEL_ENTRIES.size + 1,
    'Systemd user-service purge root',
  );
  if (
    names.some(
      (name) =>
        name !== SERVICE_PURGE_MARKER_NAME &&
        !SERVICE_PURGE_TOP_LEVEL_ENTRIES.has(name),
    )
  ) {
    throw new Error(
      'Systemd user-service purge root contains an unsupported entry.',
    );
  }
  return names;
}

/**
 * Remove private atomic-publication residue for the purge marker. The
 * operation lock makes every matching temporary stale.
 * @param {{fsOps: typeof import('node:fs').promises, root: string, uid: number}} options - Managed app root.
 * @returns {Promise<void>} - Resolves after matching residue is absent.
 */
export async function removeStaleServicePurgeMarkerTemps(options) {
  const prefix = `.${SERVICE_PURGE_MARKER_NAME}.`;
  const suffix = '.tmp';
  let removed = false;
  for (const entry of await options.fsOps.readdir(options.root)) {
    if (!entry.startsWith(prefix) || !entry.endsWith(suffix)) continue;
    const token = entry.slice(prefix.length, -suffix.length);
    if (!ATOMIC_PUBLICATION_TOKEN_PATTERN.test(token)) continue;
    const temporary = path.join(options.root, entry);
    await assertRealPath(
      options.fsOps,
      temporary,
      'file',
      'Stale systemd user-service purge-marker publication',
      options.uid,
    );
    await options.fsOps.unlink(temporary);
    removed = true;
  }
  if (removed) await syncDirectory(options.fsOps, options.root);
}

/**
 * Recursively remove one already-isolated, owned tree entry without following
 * symbolic links. Every concrete descendant must remain on the tombstone
 * filesystem and owned by the service account.
 * @param {{fsOps: typeof import('node:fs').promises, entryPath: string, rootDevice: number, uid: number}} options - Isolated tree entry.
 * @returns {Promise<void>} - Resolves after the entry is durably absent.
 */
async function removeOwnedPurgeTreeEntry(options) {
  const stats = await options.fsOps.lstat(options.entryPath);
  if (typeof stats.uid === 'number' && stats.uid !== options.uid) {
    throw new Error(
      'Systemd user-service purge found content owned by another user.',
    );
  }
  if (typeof stats.dev === 'number' && stats.dev !== options.rootDevice) {
    throw new Error(
      'Systemd user-service purge refuses a cross-filesystem entry.',
    );
  }
  if (stats.isSymbolicLink()) {
    await options.fsOps.unlink(options.entryPath);
    await syncDirectory(options.fsOps, path.dirname(options.entryPath));
    return;
  }
  if (stats.isFile()) {
    assertManagedStats(
      stats,
      'file',
      'Systemd user-service purge file',
      options.uid,
    );
    await options.fsOps.unlink(options.entryPath);
    await syncDirectory(options.fsOps, path.dirname(options.entryPath));
    return;
  }
  if (!stats.isDirectory()) {
    throw new Error(
      'Systemd user-service purge found an unsupported filesystem entry.',
    );
  }
  assertManagedStats(
    stats,
    'directory',
    'Systemd user-service purge directory',
    options.uid,
  );
  while (true) {
    const opened = await options.fsOps.opendir(options.entryPath);
    /** @type {string[]} */
    const names = [];
    try {
      while (names.length < SERVICE_PURGE_REMOVAL_BATCH_SIZE) {
        const entry = await opened.read();
        if (entry === null) break;
        names.push(entry.name);
      }
    } finally {
      await opened.close().catch((error) => {
        if (!hasCode(error, 'ERR_DIR_CLOSED')) throw error;
      });
    }
    if (names.length === 0) break;
    for (const name of names) {
      await removeOwnedPurgeTreeEntry({
        ...options,
        entryPath: path.join(options.entryPath, name),
      });
    }
  }
  await syncDirectory(options.fsOps, options.entryPath);
  await options.fsOps.rmdir(options.entryPath);
  await syncDirectory(options.fsOps, path.dirname(options.entryPath));
}

/**
 * Finish removal of one authenticated isolated app root. The marker remains
 * until every other known top-level entry is absent, making retry authority
 * independent of partially deleted application state.
 * @param {{fsOps: typeof import('node:fs').promises, tombstonePath: string, context: {pair: import('../../host/embedded/revision-runtime-assets.js').EmbeddedRevisionRuntimePair, layout: Readonly<Record<string, string>>, uid: number}, filesystemUid: number, rootDevice: number}} options - Authenticated tombstone.
 * @returns {Promise<void>} - Resolves after the exact app tombstone is absent.
 */
export async function removeServicePurgeTombstone(options) {
  const marker = await readServicePurgeMarker({
    fsOps: options.fsOps,
    root: options.tombstonePath,
    context: options.context,
    filesystemUid: options.filesystemUid,
  });
  if (!marker) {
    throw new Error(
      'Systemd user-service purge tombstone lacks its authenticated marker.',
    );
  }
  const names = await inspectServicePurgeTopLevel(
    options.fsOps,
    options.tombstonePath,
  );
  for (const name of names) {
    if (name === SERVICE_PURGE_MARKER_NAME) continue;
    await removeOwnedPurgeTreeEntry({
      fsOps: options.fsOps,
      entryPath: path.join(options.tombstonePath, name),
      rootDevice: options.rootDevice,
      uid: options.filesystemUid,
    });
  }
  const finalNames = await inspectServicePurgeTopLevel(
    options.fsOps,
    options.tombstonePath,
  );
  if (finalNames.length !== 1 || finalNames[0] !== SERVICE_PURGE_MARKER_NAME) {
    throw new Error(
      'Systemd user-service purge tombstone did not converge to its marker.',
    );
  }
  await readServicePurgeMarker({
    fsOps: options.fsOps,
    root: options.tombstonePath,
    context: options.context,
    filesystemUid: options.filesystemUid,
  });
  await options.fsOps.unlink(
    path.join(options.tombstonePath, SERVICE_PURGE_MARKER_NAME),
  );
  await syncDirectory(options.fsOps, options.tombstonePath);
  await options.fsOps.rmdir(options.tombstonePath);
  await syncDirectory(
    options.fsOps,
    path.dirname(options.context.layout.serviceRoot),
  );
}

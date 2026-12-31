import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import {
  encodeRestoredPayloadId,
  RESTORED_PAYLOAD_ID_FILE,
} from '../storage/local-payload-identity.js';
import {
  LocalStoreBusyError,
  acquireColdLmdbHolderLock,
} from '../storage/lmdb-holder-lock.js';
import { APPLICATION_STATE_SNAPSHOT_MAX_BYTES } from './application-state-snapshot.js';
import {
  CheckpointRefusal,
  MAX_CHECKPOINT_PAYLOADS,
  checkPayloadFile,
  verifyColdHistory,
} from './cold-checkpoint-history.js';
import { EXECUTION_PAYLOAD_MAX_BYTES } from '../contracts/execution-payload.js';
import { createLocalAppStorageLayout } from '../host/local-app-storage.js';

// One uncompressed stream: control, optional state, sorted payloads, canonical
// JSON manifest, uint32 BE manifest length. No archive-provided path or mode.
const MAX_MANIFEST = 4 * 1024 * 1024;
const MAX_ARCHIVE = 8 * 1024 ** 3;
const MAX_STORE = APPLICATION_STATE_SNAPSHOT_MAX_BYTES;
const READ_FLAGS =
  constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

/**
 * @typedef {import('./cold-checkpoint-history.js').CheckpointIdentity} Identity
 * @typedef {import('./cold-checkpoint-history.js').Layout} Layout
 * @typedef {{size: number, digest: string}} Part
 * @typedef {{createdAt: number, payloadStoreId: string, control: Part, state: Part | null, payloads: Part[]}} Contents
 * @typedef {{identity: Identity, layout: Layout, file: string}} Request
 * @typedef {{manifestSha256: string, createdAt: number, runs: number, rollbackArtifactId: string | null}} Receipt
 */

/** @returns {never} - Redacted integrity refusal. */
function invalid() {
  throw new CheckpointRefusal('Invalid, incomplete or corrupt checkpoint.');
}

/** @returns {never} - A healthy source that version 1 cannot carry. */
function tooLarge() {
  throw new CheckpointRefusal('Checkpoint size limit exceeded.');
}

/**
 * @param {string} path - Operator-selected path.
 * @returns {void} - Require a real, operator-controlled parent.
 */
function checkParent(path) {
  const parent = dirname(path);
  const stats = lstatSync(parent);
  if (
    !['linux', 'darwin'].includes(process.platform) ||
    resolve(path) !== path ||
    /[\r\n]/.test(path) ||
    realpathSync.native(parent) !== parent ||
    !stats.isDirectory() ||
    stats.uid !== process.geteuid?.() ||
    (stats.mode & 0o022) !== 0
  ) {
    throw new CheckpointRefusal(
      'Use an absolute physical path under a directory you own and others cannot write.',
    );
  }
}

/**
 * @param {string} path - Prospective publication.
 * @returns {void} - Refuse even empty directories and dangling links.
 */
function requireAbsent(path) {
  if (lstatSync(path, { throwIfNoEntry: false })) {
    throw new CheckpointRefusal(
      'Destination already exists. Choose a fresh path.',
    );
  }
}

/**
 * @param {string} path - Existing source directory, if any.
 * @returns {boolean} - Whether present.
 */
function directory(path) {
  const stats = lstatSync(path, { throwIfNoEntry: false });
  if (!stats) return false;
  if (
    !stats.isDirectory() ||
    stats.uid !== process.geteuid?.() ||
    (stats.mode & 0o022) !== 0 ||
    realpathSync.native(path) !== path
  ) {
    throw new CheckpointRefusal(
      'Expected a real, owner-controlled source directory.',
    );
  }
  return true;
}

/**
 * @param {import('node:fs').Stats} stats - Local file observation.
 * @returns {void} - Reject devices, FIFOs, links and foreign files.
 */
function checkFile(stats) {
  if (
    !stats.isFile() ||
    stats.nlink !== 1 ||
    stats.uid !== process.geteuid?.()
  ) {
    throw new CheckpointRefusal(
      'Expected an owned regular file without links.',
    );
  }
}

/**
 * @param {string} file - Source file.
 * @param {number} max - Inclusive size bound.
 * @param {(stats: import('node:fs').Stats) => void} [check] - File policy.
 * @returns {{fd: number, size: number}} - Checked, held descriptor.
 */
function openSource(file, max, check = checkFile) {
  const entry = lstatSync(file);
  check(entry);
  const fd = openSync(file, READ_FLAGS);
  try {
    const stats = fstatSync(fd);
    check(stats);
    if (stats.dev !== entry.dev || stats.ino !== entry.ino || !stats.size)
      invalid();
    if (stats.size > max) tooLarge();
    return { fd, size: stats.size };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

/**
 * @param {string} path - Physical directory.
 * @returns {void} - Flush child entries before publication.
 */
function syncDirectory(path) {
  const fd = openSync(path, READ_FLAGS | constants.O_DIRECTORY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * @param {string} store - Existing, dedicated local store.
 * @returns {{release: () => void}} - Exclusive holder through export.
 */
function hold(store) {
  const root = join(store, 'lmdb');
  if (!directory(root)) {
    throw new CheckpointRefusal('Require an existing, closed local store.');
  }
  checkFile(lstatSync(join(root, 'data.mdb')));
  return acquireColdLmdbHolderLock(root);
}

/**
 * Only the data files travel. Keep every scratch holder and native lock in
 * these disposable directories, outside the tree we will publish.
 * @param {Layout} layout - App scope and payload path.
 * @param {string} stage - Private scratch directory.
 * @returns {Layout} - Locations for read-only verification.
 */
function verificationLayout(layout, stage) {
  return {
    ...layout,
    controlPath: join(stage, 'control'),
    applicationStatePath: join(stage, 'application-state'),
  };
}

/**
 * @param {string} store - Exclusively held source.
 * @param {string} scratch - Private verification store.
 */
function copyStore(store, scratch) {
  mkdirSync(join(scratch, 'lmdb'), { recursive: true, mode: 0o700 });
  const source = openSource(join(store, 'lmdb/data.mdb'), MAX_STORE);
  try {
    const target = openSync(join(scratch, 'lmdb/data.mdb'), 'wx', 0o600);
    try {
      copy(source.fd, 0, source.size, target);
    } finally {
      closeSync(target);
    }
  } finally {
    closeSync(source.fd);
  }
}

/**
 * @param {number} fd - Private source descriptor.
 * @param {number} offset - Absolute read position.
 * @param {number} size - Bounded length.
 * @returns {Buffer} - Exact bytes or fail on truncation.
 */
function read(fd, offset, size) {
  const bytes = Buffer.allocUnsafe(size);
  for (let i = 0; i < size; ) {
    const count = readSync(fd, bytes, i, size - i, offset + i);
    if (!count) invalid();
    i += count;
  }
  return bytes;
}

/**
 * @param {number} source - Input descriptor.
 * @param {number} offset - Absolute starting position.
 * @param {number} size - Validated part length.
 * @param {number} target - Exclusively created destination.
 * @returns {Part} - Digest over precisely the bytes written.
 */
function copy(source, offset, size, target) {
  const hash = createHash('sha256');
  for (let i = 0; i < size; ) {
    const chunk = read(source, offset + i, Math.min(size - i, 256 * 1024));
    writeFileSync(target, chunk);
    hash.update(chunk);
    i += chunk.length;
  }
  return { size, digest: hash.digest('base64url') };
}

/**
 * @param {Identity} identity - Embedded identity plus measured executable.
 * @param {Contents} contents - Observed parts.
 * @returns {Buffer} - The one accepted wire encoding, including key order.
 */
function encode(identity, contents) {
  const bytes = Buffer.from(
    JSON.stringify({
      kind: 'wharfie.cold-checkpoint',
      schemaVersion: 1,
      appId: identity.appId,
      revisionId: identity.revisionId,
      artifactId: identity.artifactId,
      createdAt: contents.createdAt,
      payloadStoreId: contents.payloadStoreId,
      control: contents.control,
      state: contents.state,
      payloads: contents.payloads,
    }),
  );
  if (bytes.length > MAX_MANIFEST) tooLarge();
  return bytes;
}

/**
 * @param {number} fd - Empty private archive.
 * @param {Request} request - Exact source scope.
 * @param {boolean} hasState - Whether the application volume exists.
 * @returns {Promise<Receipt>} - Public export evidence.
 */
async function writeArchive(fd, { identity, layout }, hasState) {
  const { payloadStoreId, payloads, ...evidence } = await verifyColdHistory(
    layout,
    identity,
    hasState,
  );
  const createdAt = Date.now();
  let total = 0;
  /**
   * @param {string} file - Exact source.
   * @param {number} max - Maximum length.
   * @param {(stats: import('node:fs').Stats) => void} [check] - File policy.
   * @returns {Part} - Emitted descriptor.
   */
  function append(file, max, check) {
    const source = openSource(file, max, check);
    try {
      total += source.size;
      if (total > MAX_ARCHIVE) tooLarge();
      return copy(source.fd, 0, source.size, fd);
    } finally {
      closeSync(source.fd);
    }
  }
  const manifest = encode(identity, {
    createdAt,
    payloadStoreId,
    control: append(join(layout.controlPath, 'lmdb/data.mdb'), MAX_STORE),
    state: hasState
      ? append(join(layout.applicationStatePath, 'lmdb/data.mdb'), MAX_STORE)
      : null,
    payloads: payloads.map((digest) => {
      const file = join(layout.payloadPath, 'sha256', digest);
      const part = append(file, EXECUTION_PAYLOAD_MAX_BYTES, (stats) =>
        checkPayloadFile(file, stats),
      );
      if (part.digest !== digest) invalid();
      return part;
    }),
  });
  if (total + manifest.length + 4 > MAX_ARCHIVE) tooLarge();
  const trailer = Buffer.alloc(4);
  trailer.writeUInt32BE(manifest.length);
  writeFileSync(fd, manifest);
  writeFileSync(fd, trailer);
  fsyncSync(fd);
  return {
    manifestSha256: createHash('sha256').update(manifest).digest('hex'),
    createdAt,
    ...evidence,
  };
}

/**
 * @param {Request} request - Packaged application and no-clobber output file.
 * @returns {ReturnType<typeof writeArchive>} - Retain the digest independently.
 */
export async function backupColdCheckpoint(request) {
  const { file, layout } = request;
  checkParent(file);
  requireAbsent(file);
  if (
    file.startsWith(resolve(layout.dataRoot) + sep) ||
    ![
      layout.dataRoot,
      dirname(layout.appRoot),
      layout.appRoot,
      layout.stateRoot,
      layout.controlPath,
    ].every(directory)
  ) {
    throw new CheckpointRefusal(
      'Use an existing source and a backup outside the data root.',
    );
  }
  let control;
  let state;
  let stage;
  try {
    control = hold(layout.controlPath);
    // Service management creates this directory before first use. Without an
    // LMDB root nothing was stored; retained evidence still rejects a loss.
    const hasState =
      directory(layout.applicationStatePath) &&
      directory(join(layout.applicationStatePath, 'lmdb'));
    if (hasState) state = hold(layout.applicationStatePath);
    if (directory(layout.payloadPath))
      directory(join(layout.payloadPath, 'sha256'));
    stage = mkdtempSync(join(dirname(file), '.wharfie-backup-'));
    const scratch = verificationLayout(layout, stage);
    copyStore(layout.controlPath, scratch.controlPath);
    if (hasState)
      copyStore(layout.applicationStatePath, scratch.applicationStatePath);
    const temporary = join(stage, 'archive');
    const fd = openSync(temporary, 'wx', 0o600);
    let result;
    try {
      result = await writeArchive(
        fd,
        { ...request, layout: scratch },
        hasState,
      );
    } finally {
      closeSync(fd);
    }
    linkSync(temporary, file);
    return result;
  } catch (error) {
    if (error instanceof LocalStoreBusyError) {
      throw new CheckpointRefusal(
        'Store busy. Stop all readers and writers before backup.',
      );
    }
    throw error;
  } finally {
    try {
      if (stage) {
        rmSync(stage, { recursive: true, force: true });
        syncDirectory(dirname(file));
      }
    } finally {
      try {
        state?.release();
      } finally {
        control?.release();
      }
    }
  }
}

/**
 * Authenticate the bounded index against the separately retained receipt
 * before accepting any lengths or opening any native database.
 * @param {{fd: number, size: number}} source - Pinned archive.
 * @param {Identity} identity - Exact invoking executable.
 * @param {string} digest - Trusted manifest SHA-256.
 * @returns {Contents} - Canonical, fully accounted-for sections.
 */
function readManifest({ fd, size }, identity, digest) {
  if (size < 4) invalid();
  const length = read(fd, size - 4, 4).readUInt32BE();
  if (!length || length > MAX_MANIFEST || length + 4 >= size) invalid();
  const bytes = read(fd, size - 4 - length, length);
  if (createHash('sha256').update(bytes).digest('hex') !== digest) invalid();
  const value = JSON.parse(bytes.toString('utf8'));
  if (
    value?.appId !== identity.appId ||
    value.revisionId !== identity.revisionId ||
    value.artifactId !== identity.artifactId
  ) {
    throw new CheckpointRefusal(
      'Restore requires the exact application, revision and executable.',
    );
  }
  const { createdAt, payloadStoreId, payloads } = value;
  if (
    !Number.isSafeInteger(createdAt) ||
    createdAt < 1 ||
    !Array.isArray(payloads) ||
    payloads.length > MAX_CHECKPOINT_PAYLOADS
  )
    invalid();
  encodeRestoredPayloadId(payloadStoreId);
  let total = length + 4;
  /**
   * @param {Part} part - Untrusted part.
   * @param {number} max - Size limit.
   * @returns {Part} - Canonical descriptor.
   */
  function checked(part, max) {
    if (
      !Number.isSafeInteger(part?.size) ||
      part.size < 1 ||
      part.size > max ||
      typeof part.digest !== 'string' ||
      !/^[A-Za-z0-9_-]{43}$/.test(part.digest)
    )
      invalid();
    total += part.size;
    return { size: part.size, digest: part.digest };
  }
  let previous = '';
  const contents = {
    createdAt,
    payloadStoreId,
    control: checked(value.control, MAX_STORE),
    state: value.state === null ? null : checked(value.state, MAX_STORE),
    payloads: payloads.map((part) => {
      const payload = checked(part, EXECUTION_PAYLOAD_MAX_BYTES);
      if (previous >= payload.digest) invalid();
      previous = payload.digest;
      return payload;
    }),
  };
  if (total !== size || !encode(identity, contents).equals(bytes)) invalid();
  return contents;
}

/**
 * @param {number} fd - Pinned archive.
 * @param {Contents} contents - Verified index.
 * @param {Layout} layout - New private tree.
 * @returns {void} - All data files are fsynced and match the receipt.
 */
function unpack(fd, contents, layout) {
  let offset = 0;
  /**
   * @param {string} file - Allowlisted destination.
   * @param {Part} part - Exact section.
   */
  function extract(file, part) {
    const target = openSync(file, 'wx', 0o600);
    try {
      if (copy(fd, offset, part.size, target).digest !== part.digest) invalid();
      fsyncSync(target);
      offset += part.size;
    } finally {
      closeSync(target);
    }
  }
  const payloads = join(layout.payloadPath, 'sha256');
  const mkdir = (/** @type {string} */ path) =>
    mkdirSync(path, { recursive: true, mode: 0o700 });
  mkdir(join(layout.controlPath, 'lmdb'));
  extract(join(layout.controlPath, 'lmdb/data.mdb'), contents.control);
  if (contents.state) {
    mkdir(join(layout.applicationStatePath, 'lmdb'));
    extract(join(layout.applicationStatePath, 'lmdb/data.mdb'), contents.state);
  }
  mkdir(payloads);
  for (const part of contents.payloads)
    extract(join(payloads, part.digest), part);
  writeFileSync(
    join(layout.payloadPath, RESTORED_PAYLOAD_ID_FILE),
    encodeRestoredPayloadId(contents.payloadStoreId),
    {
      flag: 'wx',
      mode: 0o600,
      flush: true,
    },
  );
}

/**
 * Reserve a never-used root with mkdir only after verifying a complete private
 * tree. One rename publishes all stores together; never merge or auto-resume
 * an interrupted attempt (even an empty reservation).
 * @param {Request & {manifestSha256: string}} request - Fresh explicit root and trusted export receipt.
 * @returns {Promise<Receipt>} - Restored, still stopped.
 */
export async function restoreColdCheckpoint(request) {
  const { identity, layout, file, manifestSha256 } = request;
  const { dataRoot } = layout;
  checkParent(file);
  checkParent(dataRoot);
  requireAbsent(dataRoot);
  const source = openSource(file, MAX_ARCHIVE);
  let stage;
  try {
    const contents = readManifest(source, identity, manifestSha256);
    stage = mkdtempSync(join(dirname(dataRoot), '.wharfie-restore-'));
    const staged = createLocalAppStorageLayout({
      dataRoot: stage,
      appId: identity.appId,
    });
    const scratch = verificationLayout(staged, stage);
    unpack(source.fd, contents, scratch);
    const { payloads, runs, rollbackArtifactId } = await verifyColdHistory(
      scratch,
      identity,
      !!contents.state,
    );
    if (
      payloads.length !== contents.payloads.length ||
      payloads.some((digest, i) => digest !== contents.payloads[i].digest)
    )
      invalid();
    syncDirectory(join(staged.payloadPath, 'sha256'));
    syncDirectory(staged.payloadPath);
    const stores = ['controlPath'];
    if (contents.state) stores.push('applicationStatePath');
    for (const key of stores) {
      const path = staged[key];
      mkdirSync(join(path, 'lmdb'), { recursive: true, mode: 0o700 });
      renameSync(
        join(scratch[key], 'lmdb/data.mdb'),
        join(path, 'lmdb/data.mdb'),
      );
      syncDirectory(join(path, 'lmdb'));
      syncDirectory(path);
    }
    syncDirectory(staged.stateRoot);
    syncDirectory(staged.appRoot);
    syncDirectory(dirname(staged.appRoot));
    syncDirectory(stage);
    mkdirSync(dataRoot, { mode: 0o700 });
    renameSync(dirname(staged.appRoot), dirname(layout.appRoot));
    syncDirectory(dataRoot);
    syncDirectory(dirname(dataRoot));
    return {
      manifestSha256,
      createdAt: contents.createdAt,
      runs,
      rollbackArtifactId,
    };
  } finally {
    closeSync(source.fd);
    if (stage) rmSync(stage, { recursive: true, force: true });
  }
}

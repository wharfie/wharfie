import {
  closeSync,
  constants as fsConstants,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import paths from '../paths.js';
import { getLmdbModule } from '../../host/lmdb-module.js';
import {
  LocalStoreBusyError,
  LocalStoreLockError,
  assertMayCreateLocalStore,
  probeExistingLmdbHolderLock,
  tryAcquireLmdbHolderLock,
} from '../lmdb-holder-lock.js';
import { reviewedLmdbVolume } from '../lmdb-volume.js';
import {
  CONDITION_TYPE,
  DB_ADAPTER_NAMES,
  brandDBClient,
  recordMatchesCondition,
  transactionRequestKey,
  transactionRequestUpdates,
  validateTransactionWrite,
} from '../base.js';
import {
  assertPortablePageAscii,
  assertTightQuery,
  assertTightQueryPage,
} from '../utils.js';

const NO_SORT = '__no_sort__';
const SEP = '\u001f';

/**
 * Node-lmdb's root `close()` closes its whole native environment, including
 * every named table opened from it. A local-store reader can therefore not
 * open and close an independent root for the same local volume while a
 * resident writer is live in this process. Keep compatible facades on one
 * root and close physical resources only after the final facade releases.
 *
 * A writable facade may host a read-only facade because this adapter enforces
 * read-only mutation guards itself. The inverse is deliberately refused: an
 * existing native read-only environment must never become a writer.
 *
 * With `holderLock`, the root also holds the volume's holder lock (see
 * lmdb-holder-lock.js) from before its native open until after its native
 * close: shared when read-only, exclusive when writable.
 * @typedef {{env: any, openedReadOnly: boolean, references: number, closing: boolean, closeFailed?: boolean, tables: Map<string, any>, lock?: {release: () => void}, review?: import('../lmdb-volume.js').VolumeGuard}} SharedLmdbEnvironment
 */

/** @type {Map<string, SharedLmdbEnvironment>} */
const sharedLmdbEnvironments = new Map();

/**
 * Initial memory map for every native environment: address space, not disk.
 * Without a map size, lmdb-js 3.x starts at 128 KiB and remaps as the data
 * file grows, and its bundled LMDB keeps every outgrown map until close for
 * lingering readers (mdb.c, mdb_env_set_mapsize). A long-lived resident then
 * maps data.mdb several times, and its RSS counts each touched page once per
 * map (#198). With one map the file-backed RSS matches the file. Without
 * writemap, Linux and macOS never extend data.mdb to this size; a store that
 * outgrows it still grows the map on demand, and a larger existing file opens.
 */
export const LMDB_MAP_SIZE_BYTES = 0x40000000; // 1 GiB

/** A read-only lookup cannot find an existing LMDB volume or named table. */
export class LMDBReadOnlyStoreNotFoundError extends Error {
  /**
   * @param {string} message - Safe operator-facing diagnostic.
   * @param {boolean} [volumeAbsent] - Only true for a missing volume under a reachable directory.
   */
  constructor(message, volumeAbsent = false) {
    super(message);
    this.name = 'LMDBReadOnlyStoreNotFoundError';
    this.code = 'WHARFIE_READ_ONLY_STORE_NOT_FOUND';
    this.volumeAbsent = volumeAbsent;
  }
}

/**
 * ENOENT at the volume can also mean a broken symlink higher in its path.
 * Walk back through missing components and require a reachable directory.
 * @param {string} volume - Absolute LMDB volume path.
 * @returns {boolean} - Whether an absent volume has a valid ancestor.
 */
function hasReachableParent(volume) {
  let path = dirname(volume);
  for (;;) {
    let entry;
    try {
      entry = lstatSync(path);
    } catch (error) {
      const parent = dirname(path);
      if (
        /** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT' ||
        parent === path
      )
        return false;
      path = parent;
      continue;
    }
    if (!entry.isSymbolicLink()) return entry.isDirectory();
    try {
      return statSync(path).isDirectory();
    } catch {
      return false;
    }
  }
}

/**
 * LMDB requests native files with mode 0664. A parent default ACL can preserve
 * those group permissions despite umask 077, so create missing files with an
 * explicit 0600 request before native open. Existing files are never truncated
 * or have their modes changed; symbolic links are refused rather than followed.
 * @param {string} file - Exact data.mdb or lock.mdb path below the local volume.
 * @returns {void} - A regular file exists, privately created when missing.
 */
function createPrivateLmdbFile(file) {
  let descriptor;
  try {
    descriptor = openSync(
      file,
      fsConstants.O_WRONLY |
        fsConstants.O_CREAT |
        fsConstants.O_EXCL |
        fsConstants.O_NOFOLLOW,
      0o600,
    );
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'EEXIST')
      throw error;
    const stats = lstatSync(file);
    if (!stats.isFile() || stats.isSymbolicLink()) {
      throw new Error(
        'LMDB native files must be non-symbolic-link regular files.',
      );
    }
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

/**
 * Acquire this process's sole compatible root environment for one canonical
 * LMDB volume.
 * @param {string} dbRoot - Canonical local LMDB directory.
 * @param {boolean} readOnly - Whether this facade must remain read-only.
 * @param {boolean} holderLock - Whether the root must hold the holder lock.
 * @param {boolean} [existingOnly] - Never create the data file for a published ledger.
 * @returns {SharedLmdbEnvironment} - Shared root and named-table registry.
 */
function acquireSharedLmdbEnvironment(
  dbRoot,
  readOnly,
  holderLock,
  existingOnly = false,
) {
  const review = reviewedLmdbVolume(dbRoot);
  const existing = sharedLmdbEnvironments.get(dbRoot);
  if (existing) {
    // A matching pathname cannot vouch for an already-open native handle.
    if (review && existing.review !== review)
      throw new Error('The open local store has no matching volume proof.');
    // Both conflicts are inside this process and end when its own read or
    // close finishes, so they are busy, not fatal: a caller that waits for a
    // holder (db.js) waits for these too.
    if (existing.closeFailed) {
      // Waiting cannot help: the environment may still be open, and this
      // process keeps the store's lock for it until it exits.
      throw new LocalStoreLockError(
        `An earlier close of the LMDB environment for '${dbRoot}' failed in this process, so it may still be open and this process still holds the store's lock. Restart this process to use the store again.`,
      );
    }
    if (existing.closing) {
      throw new LocalStoreBusyError(
        `Cannot open an LMDB facade while the prior environment is closing for '${dbRoot}'. Retry after close completes.`,
      );
    }
    if (!readOnly && existing.openedReadOnly) {
      throw new LocalStoreBusyError(
        `Cannot open a writable LMDB facade while a read-only environment is live for '${dbRoot}'. Close the read-only facade first.`,
      );
    }
    if (holderLock && !existing.lock) {
      existing.lock = tryAcquireLmdbHolderLock(dbRoot, {
        exclusive: !existing.openedReadOnly,
        readOnly: existing.openedReadOnly,
      });
    }
    existing.references += 1;
    return existing;
  }

  // Disable event-turn batching to reduce the chance of background commit
  // scheduling keeping Jest or a short-lived operator process alive.
  const lmdb = getLmdbModule();
  const previousUmask =
    process.platform !== 'win32' ? process.umask(0o077) : null;
  let env;
  /** @type {{release: () => void} | undefined} */
  let lock;
  try {
    if (holderLock) {
      lock = tryAcquireLmdbHolderLock(dbRoot, {
        exclusive: !readOnly,
        readOnly,
      });
    }
    if (process.platform !== 'win32') {
      // Read-only observers may recreate a missing native lock file, but must
      // not create a data file or turn an empty directory into a local volume.
      if (!readOnly && !existingOnly)
        createPrivateLmdbFile(join(dbRoot, 'data.mdb'));
      try {
        createPrivateLmdbFile(join(dbRoot, 'lock.mdb'));
      } catch (error) {
        // Native LMDB permits a read-only environment without a lock file on
        // a non-writable directory/filesystem. Preserve that exact fallback;
        // native open still decides whether the existing volume is readable.
        if (
          !readOnly ||
          !['EACCES', 'EROFS'].includes(
            /** @type {NodeJS.ErrnoException} */ (error).code || '',
          )
        )
          throw error;
      }
    }
    if (review) {
      if (!lock) throw new Error('The reviewed local store must be locked.');
      review.check();
    }
    env = lmdb.open({
      path: dbRoot,
      readOnly,
      eventTurnBatching: false,
      commitDelay: 0,
      mapSize: LMDB_MAP_SIZE_BYTES,
      // Encoding defaults to msgpack; we store plain JSON-ish objects.
    });
    // Remember a swap across native open immediately. Defer refusal to the
    // first access so normal facade cleanup closes LMDB before the lock.
    review?.observe();
  } catch (error) {
    lock?.release();
    throw error;
  } finally {
    if (previousUmask !== null) process.umask(previousUmask);
  }
  /** @type {SharedLmdbEnvironment} */
  const shared = {
    env,
    openedReadOnly: readOnly,
    references: 1,
    closing: false,
    tables: new Map(),
    ...(lock ? { lock } : {}),
    ...(review ? { review } : {}),
  };
  sharedLmdbEnvironments.set(dbRoot, shared);
  return shared;
}

/**
 * Release one facade and physically close native resources only after the
 * final compatible facade is gone.
 * @param {string} dbRoot - Canonical local LMDB directory.
 * @param {SharedLmdbEnvironment} shared - Held root environment.
 * @returns {Promise<void>} - Resolves once the final close finishes.
 */
async function releaseSharedLmdbEnvironment(dbRoot, shared) {
  shared.references -= 1;
  if (shared.references > 0) return;
  if (shared.references < 0) {
    throw new Error(`LMDB environment reference underflow for '${dbRoot}'.`);
  }
  shared.closing = true;
  let closed = false;
  try {
    try {
      // If anything in the future uses async writes, make sure they're fully
      // committed/flushed before named tables or their root are closed.
      if (shared.env?.committed) await shared.env.committed;
      if (shared.env?.flushed) await shared.env.flushed;
      for (const table of shared.tables.values()) {
        if (table && typeof table.close === 'function') await table.close();
      }
      shared.tables.clear();
    } finally {
      // The root close runs even if a flush or table close failed.
      if (typeof shared.env?.close === 'function') await shared.env.close();
      closed = true;
    }
  } finally {
    // Only after the native close completed: a holder may open as soon as
    // this releases. If the close failed, the environment may still be open,
    // so this process keeps the lock, and the entry (marked as a failed
    // close, so later opens here are refused), until it exits.
    if (!closed) shared.closeFailed = true;
    if (closed) {
      shared.lock?.release();
      if (sharedLmdbEnvironments.get(dbRoot) === shared) {
        sharedLmdbEnvironments.delete(dbRoot);
      }
    }
  }
}

/**
 * @param {string | undefined} path - Facade path, as passed to createLMDB.
 * @returns {string} - Canonical local LMDB directory.
 */
function resolveLmdbRoot(path) {
  return resolve(path ? join(path, 'lmdb') : join(paths.data, 'lmdb'));
}

/**
 * Report whether this process already holds the native environment for a
 * local volume. Another facade on it only adds a reference, so it can never
 * open or close the native environment underneath a writer.
 * @param {string} [path] - Facade path, as passed to createLMDB.
 * @returns {boolean} - Whether a live shared environment exists.
 */
export function hasOpenLmdbEnvironment(path) {
  const shared = sharedLmdbEnvironments.get(resolveLmdbRoot(path));
  return shared !== undefined && !shared.closing;
}

/**
 * Build only the empty ledger table in a private directory. No caller can
 * write records until the closed volume has been published. After a crash
 * an unpublished directory is never adopted, repaired or mistaken for data.
 * @param {string} gate - Locked initialization directory beside the volume.
 * @param {string} dbRoot - Absent destination.
 * @param {string} tableName - Exact configured ledger table.
 * @returns {Promise<void>} - Published before the first live native open.
 */
async function publishEmptyLedger(gate, dbRoot, tableName) {
  const stage = mkdtempSync(join(gate, 'new-'));
  let published = false;
  try {
    const shared = acquireSharedLmdbEnvironment(stage, false, false);
    try {
      const table = shared.env.openDB({ name: tableName, create: true });
      if (!table) throw new Error(`LMDB could not open table '${tableName}'.`);
      shared.tables.set(tableName, table);
    } finally {
      await releaseSharedLmdbEnvironment(stage, shared);
    }
    // rename can replace an empty directory. Check again under the creation
    // lock; even an empty volume appearing here must be treated as existing.
    if (lstatSync(dbRoot, { throwIfNoEntry: false })) {
      throw new LocalStoreBusyError(
        'The local control volume appeared during initialization.',
      );
    }
    renameSync(stage, dbRoot);
    published = true;
  } finally {
    if (!published) rmSync(stage, { recursive: true, force: true });
  }
}

/**
 * A missing volume has no holder lock yet. Serialize first opens on a
 * separate, kernel-released lock until the real volume can take over. Busy
 * goes through the same bounded, abortable retry as a live store holder.
 * @param {{path:string, readOnly:boolean, holderLock:boolean}} options - Native control open.
 * @param {string} [ledgerTable] - First table, for a ledger writer.
 * @returns {Promise<import('../base.js').DBClient>} - Held native facade.
 */
export async function openControlLmdb(options, ledgerTable) {
  const dbRoot = resolveLmdbRoot(options.path);
  const gate = join(dirname(dbRoot), '.lmdb-init');
  if (options.readOnly) {
    try {
      return createLMDB(options);
    } catch (error) {
      if (!(error instanceof LMDBReadOnlyStoreNotFoundError)) throw error;
      // A reader must never create a gate. Also respect older writers that
      // hold the real lock while preparing data.mdb in place.
      const root = error.volumeAbsent ? gate : dbRoot;
      if (!probeExistingLmdbHolderLock(root)) throw error;
      return createLMDB(options);
    }
  }
  const open = () =>
    createLMDB({ ...options, existingOnly: ledgerTable !== undefined });
  // A reviewed deployment must never take the initialization path.
  if (reviewedLmdbVolume(dbRoot)) return open();
  let existing;
  try {
    existing = lstatSync(dbRoot, { throwIfNoEntry: false });
  } catch (error) {
    // The volume probe can encounter an unsearchable parent before the
    // creation check gets a chance to explain who owns it.
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'EACCES')
      assertMayCreateLocalStore(dbRoot);
    throw error;
  }
  if (existing) return open();
  assertMayCreateLocalStore(dbRoot);
  mkdirSync(gate, { recursive: true, mode: 0o700 });
  const lock = tryAcquireLmdbHolderLock(gate, {
    exclusive: true,
    readOnly: false,
  });
  try {
    if (
      ledgerTable !== undefined &&
      !lstatSync(dbRoot, { throwIfNoEntry: false })
    ) {
      await publishEmptyLedger(gate, dbRoot, ledgerTable);
    }
    return open();
  } finally {
    lock?.release();
  }
}

/**
 * @typedef CreateLMDBDBOptions
 * @property {string} [path] - Path to the database file. Defaults to `./data/database.json`. [db_path]
 * @property {boolean} [readOnly] - Open an existing local volume without creating tables or accepting writes.
 * @property {boolean} [existingOnly] - Require the published data file and tables even when writable.
 * @property {boolean} [holderLock] - Hold the volume's holder lock for the native environment's lifetime; throws LocalStoreBusyError instead of opening beside a conflicting holder.
 */

/**
 * LMDB-backed local DB adapter implementing DBClient.
 *
 * Key goals for the contract tests:
 * - Immutability: callers can never mutate stored state via returned objects
 * - No hanging Jest runs: avoid async/batched LMDB writes that keep timers/handles alive
 *
 * Implementation choices:
 * - Use synchronous mutations (putSync/removeSync) and avoid queued async puts/removes
 * - Avoid transactionSync for reads (no readOnly flag exists); reads are synchronous already
 * - close() awaits DB/env close to release native resources
 * @param {CreateLMDBDBOptions} [options] - options.
 * @returns {import('../base.js').DBClient} - Result.
 */
export default function createLMDB(options = {}) {
  const dbRoot = resolveLmdbRoot(options.path);
  const readOnly = options.readOnly === true;
  let review = reviewedLmdbVolume(dbRoot);
  review?.check();
  const existingOnly = readOnly || options.existingOnly === true || !!review;
  if (existingOnly) {
    let stats;
    try {
      stats = lstatSync(dbRoot);
    } catch (error) {
      const detail = error instanceof Error ? ` ${error.message}` : '';
      throw new LMDBReadOnlyStoreNotFoundError(
        `LMDB read-only local volume does not exist at '${dbRoot}'.${detail}`,
        /** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT' &&
          hasReachableParent(dbRoot),
      );
    }
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new Error(
        `LMDB read-only local volume must be a non-symbolic-link directory: '${dbRoot}'.`,
      );
    }
    let data;
    try {
      data = lstatSync(join(dbRoot, 'data.mdb'));
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT')
        throw error;
      throw new LMDBReadOnlyStoreNotFoundError(
        'LMDB read-only local volume does not contain an existing data file.',
      );
    }
    if (!data.isFile() || data.isSymbolicLink() || data.size === 0) {
      throw new LMDBReadOnlyStoreNotFoundError(
        'LMDB read-only local volume requires a nonempty regular data file.',
      );
    }
  } else {
    // A writable local store is durable application state, not a shared cache.
    // Pin every newly created path component private even when the caller's
    // login shell uses a group-writable umask. Packaged work admitted before
    // service installation must remain acceptable to the service manager's
    // ownership and permission checks.
    // A store is created only by the user who owns its directory tree (see
    // lmdb-holder-lock.js), so this check runs before anything is created.
    if (options.holderLock === true) assertMayCreateLocalStore(dbRoot);
    mkdirSync(dbRoot, { recursive: true, mode: 0o700 });
  }

  const shared = acquireSharedLmdbEnvironment(
    dbRoot,
    readOnly,
    options.holderLock === true,
    existingOnly,
  );
  const env = shared.env;
  const tables = shared.tables;
  let closed = false;
  /** @type {Promise<void> | undefined} */
  let closePromise;

  /** @returns {void} */
  function assertOpen() {
    if (closed) throw new Error('LMDB client is closed.');
    // Recheck under the holder lock after native open, before the first
    // table access. The caller now owns a facade it can close on refusal.
    if (review) {
      review.check();
      if (!readOnly) review.held(dbRoot, client);
      review = undefined;
    }
  }

  /** @returns {void} */
  function assertWritable() {
    assertOpen();
    if (readOnly) throw new Error('LMDB client is read-only.');
  }

  /**
   * @param {string} tableName - tableName.
   * @returns {any} - Result.
   */
  function ensureTable(tableName) {
    assertOpen();
    let t = tables.get(tableName);
    if (!t) {
      const opened = env.openDB({ name: tableName, create: !existingOnly });
      if (!opened) {
        if (existingOnly) {
          throw new LMDBReadOnlyStoreNotFoundError(
            `LMDB read-only table '${tableName}' is not ready in the existing local volume.`,
          );
        }
        throw new Error(`LMDB could not open table '${tableName}'.`);
      }
      t = opened;
      tables.set(tableName, t);
    }
    return t;
  }

  /**
   * @param {import("../base.js").DBRecord} v - v.
   * @returns {import("../base.js").DBRecord} - Result.
   */
  function deepClone(v) {
    // if (v === undefined || v === null) return v;

    // Prefer structuredClone when available, with a safe fallback for plain objects.
    if (typeof structuredClone === 'function') {
      try {
        return structuredClone(v);
      } catch {
        // fall through
      }
    }

    return JSON.parse(JSON.stringify(v));
  }

  /**
   * @param {null | undefined} v - v.
   * @param {string} label - label.
   * @returns {string} - Result.
   */
  function requireValue(v, label) {
    if (v === undefined || v === null) throw new Error(`${label} is required`);
    return String(v);
  }

  /**
   * @param {import("../base.js").DeleteRequest | import("../base.js").GetParams} params - params.
   */
  function assertSortPair(params) {
    const hasName = params.sortKeyName !== undefined;
    const hasValue = params.sortKeyValue !== undefined;
    if (hasName !== hasValue) {
      throw new Error('sortKeyName and sortKeyValue must be provided together');
    }
  }

  /**
   * @param {string} keyName - keyName.
   * @param {import("../base.js").DBRecord} record - record.
   * @returns {string} - Result.
   */
  function pkTokenFromRecord(keyName, record) {
    return `${keyName}=${requireValue(record?.[keyName], `record.${keyName}`)}`;
  }

  /**
   * @param {string | number | undefined} sortKeyName - sortKeyName.
   * @param {import("../base.js").DBRecord} record - record.
   * @returns {string} - Result.
   */
  function skTokenFromRecord(sortKeyName, record) {
    if (!sortKeyName) return NO_SORT;
    return `${sortKeyName}=${requireValue(record?.[sortKeyName], `record.${sortKeyName}`)}`;
  }

  /**
   * @param {import('../base.js').KeyCondition} pk - condition.
   * @returns {string} - Result.
   */
  function pkTokenFromCondition(pk) {
    return `${pk.propertyName}=${String(pk.propertyValue)}`;
  }

  /**
   * @param {import('../base.js').KeyCondition} sk - condition.
   * @returns {string} - Result.
   */
  function skPrefixFromCondition(sk) {
    return `${sk.propertyName}=${String(sk.propertyValue)}`;
  }

  /**
   * @param {string} pkTok - pkTok.
   * @param {string} skTok - skTok.
   * @returns {string} - Result.
   */
  function makeKey(pkTok, skTok) {
    return `${pkTok}${SEP}${skTok}`;
  }

  /**
   * @param {string} pkTok - pkTok.
   * @returns {string} - Result.
   */
  function makePrefix(pkTok) {
    return `${pkTok}${SEP}`;
  }

  /**
   * @param {string | any[]} path - path.
   */
  function assertNonEmptyPath(path) {
    if (!Array.isArray(path) || path.length === 0) {
      throw new Error('UpdateDefinition.property must be a non-empty string[]');
    }
  }

  /**
   * @param {import('../base.js').DBRecord} record - record.
   * @param {string[]} path - path.
   * @param {any} value - value.
   * @returns {void} - Result.
   */
  function setPath(record, path, value) {
    /** @type {any} */
    let cur = record;
    for (let i = 0; i < path.length - 1; i++) {
      const seg = path[i];
      if (
        !Object.prototype.hasOwnProperty.call(cur, seg) ||
        cur[seg] === null ||
        typeof cur[seg] !== 'object' ||
        Array.isArray(cur[seg])
      ) {
        throw new Error(`Invalid update path: ${path.join('.')}`);
      }
      cur = cur[seg];
    }
    Object.defineProperty(cur, path[path.length - 1], {
      configurable: true,
      enumerable: true,
      value,
      writable: true,
    });
  }

  /**
   * Query records by PRIMARY (+ optional SORT), with optional non-key filters.
   * @param {import('../base.js').QueryParams} params - params.
   * @returns {Promise<import('../base.js').DBRecord[]>} - Result.
   */
  async function query(params) {
    const { pk, sk, filters } = assertTightQuery(params);
    const table = ensureTable(params.tableName);
    const pkTok = pkTokenFromCondition(pk);

    // SK EQUALS -> direct get (fast)
    if (sk && sk.conditionType === CONDITION_TYPE.EQUALS) {
      const skTok = skPrefixFromCondition(sk);
      const row = table.get(makeKey(pkTok, skTok));
      if (!row) return [];
      if (
        filters.length &&
        !filters.every((c) => recordMatchesCondition(row, c))
      )
        return [];
      return row ? [deepClone(row)] : [];
    }

    /** @type {import('../base.js').DBRecord[]} */
    const out = [];

    const basePrefix = makePrefix(pkTok);
    const scanPrefix =
      sk && sk.conditionType === CONDITION_TYPE.BEGINS_WITH
        ? `${basePrefix}${skPrefixFromCondition(sk)}`
        : basePrefix;

    // As in queryPage, U+FFFF is not an upper bound for a Unicode suffix.
    for (const { key, value } of table.getRange({ start: scanPrefix })) {
      if (!key.startsWith(scanPrefix)) break;
      if (filters.length === 0) {
        out.push(deepClone(value));
      } else {
        if (filters.every((c) => recordMatchesCondition(value, c)))
          out.push(deepClone(value));
      }
    }

    return out;
  }

  /**
   * Read one bounded, lexically ordered page under a sort-key prefix. This is
   * intentionally separate from query(): callers that need history cannot
   * accidentally materialize an unbounded partition first.
   * @param {import('../base.js').QueryPageParams} params - Page request.
   * @returns {import('../base.js').QueryPageReturn} - Bounded page.
   */
  async function queryPage(params) {
    const { pk, sk, limit, startAfter } = assertTightQueryPage(params);
    const table = ensureTable(params.tableName);
    const pkTok = pkTokenFromCondition(pk);
    const basePrefix = makePrefix(pkTok);
    const scanPrefix = `${basePrefix}${skPrefixFromCondition(sk)}`;
    const startKey =
      startAfter === undefined
        ? scanPrefix
        : makeKey(pkTok, `${sk.propertyName}=${startAfter}`);
    /** @type {import('../base.js').DBRecord[]} */
    const items = [];
    let hasNext = false;
    let lastSortKey;

    // Do not invent an end sentinel: a generic Unicode suffix can sort after
    // U+FFFF. The portable page contract constrains its keys to ASCII, and a
    // prefix break keeps this iterator exact even if older rows are wider.
    for (const { key, value } of table.getRange({ start: startKey })) {
      if (!key.startsWith(scanPrefix)) break;
      if (startAfter !== undefined && key === startKey) continue;
      if (items.length === limit) {
        hasNext = true;
        break;
      }
      const tokenPrefix = `${sk.propertyName}=`;
      const physicalSortToken = key.slice(basePrefix.length);
      const sortKey = assertPortablePageAscii(
        physicalSortToken.slice(tokenPrefix.length),
        'queryPage stored sort key',
      );
      if (!value || value[sk.propertyName] !== sortKey) {
        throw new Error(
          'queryPage stored record sort key does not match its physical key',
        );
      }
      items.push(deepClone(value));
      lastSortKey = sortKey;
    }

    return {
      items,
      ...(hasNext && items.length > 0 ? { nextStartAfter: lastSortKey } : {}),
    };
  }

  /**
   * Put (insert/overwrite) an item.
   * @param {import('../base.js').PutParams} params - params.
   */
  async function put(params) {
    assertWritable();
    const table = ensureTable(params.tableName);
    const record = params.record;
    if (!record || typeof record !== 'object')
      throw new Error('record is required');

    const pkTok = pkTokenFromRecord(params.keyName, record);
    const skTok = skTokenFromRecord(params.sortKeyName, record);

    // Store a copy to guarantee callers can't mutate what gets stored after put().
    const stored = deepClone(record);

    table.putSync(makeKey(pkTok, skTok), stored);
  }

  /**
   * Get an item by key (immutable return).
   * @param {import('../base.js').GetParams} params - params.
   * @returns {Promise<import('../base.js').DBRecord | undefined>} - Result.
   */
  async function get(params) {
    assertSortPair(params);
    const table = ensureTable(params.tableName);

    const pkTok = `${params.keyName}=${String(params.keyValue)}`;
    const skTok = params.sortKeyName
      ? `${params.sortKeyName}=${String(params.sortKeyValue)}`
      : NO_SORT;
    const k = makeKey(pkTok, skTok);

    const row = table.get(k);
    return row ? deepClone(row) : undefined;
  }

  /**
   * Update fields on an item by key.
   * @param {import('../base.js').UpdateParams} params - params.
   */
  async function update(params) {
    assertWritable();
    assertSortPair(params);
    const table = ensureTable(params.tableName);

    const pkTok = `${params.keyName}=${String(params.keyValue)}`;
    const skTok = params.sortKeyName
      ? `${params.sortKeyName}=${String(params.sortKeyValue)}`
      : NO_SORT;
    const k = makeKey(pkTok, skTok);

    // Use a write transaction for read+check+write consistency.
    table.transactionSync(() => {
      const existing = table.get(k);
      if (!existing) return;

      if (params.conditions?.length) {
        for (const c of params.conditions) {
          if (!recordMatchesCondition(existing, c)) {
            const err = new Error('ConditionalCheckFailedException');
            err.name = 'ConditionalCheckFailedException';
            throw err;
          }
        }
      }

      /** @type {import('../base.js').UpdateDefinition[]} */
      const updates =
        params.updates && params.updates.length > 0
          ? params.updates
          : Object.entries(params.record || {})
              .filter(([, v]) => v !== undefined)
              .filter(
                ([kk]) => kk !== params.keyName && kk !== params.sortKeyName,
              )
              .map(([kk, v]) => ({ property: [kk], propertyValue: v }));

      if (!updates.length) return;

      // Immutability: clone before patch (copy-on-write).
      const next = deepClone(existing);

      for (const u of updates) {
        assertNonEmptyPath(u.property);
        setPath(next, u.property, u.propertyValue);
      }

      table.putSync(k, next);
    });
  }

  /**
   * Remove (delete) an item by key.
   * @param {import('../base.js').RemoveParams} params - params.
   */
  async function remove(params) {
    assertWritable();
    assertSortPair(params);
    const table = ensureTable(params.tableName);

    const pkTok = `${params.keyName}=${String(params.keyValue)}`;
    const skTok = params.sortKeyName
      ? `${params.sortKeyName}=${String(params.sortKeyValue)}`
      : NO_SORT;

    table.removeSync(makeKey(pkTok, skTok));
  }

  /**
   * BatchWrite of deletes and puts (single write transaction).
   * @param {import('../base.js').BatchWriteParams} params - params.
   */
  async function batchWrite(params) {
    assertWritable();
    const table = ensureTable(params.tableName);

    const deleteRequests = Array.isArray(params.deleteRequests)
      ? params.deleteRequests
      : [];
    const putRequests = Array.isArray(params.putRequests)
      ? params.putRequests
      : [];

    table.transactionSync(() => {
      for (const del of deleteRequests) {
        assertSortPair(del);
        const pkTok = `${del.keyName}=${String(del.keyValue)}`;
        const skTok = del.sortKeyName
          ? `${del.sortKeyName}=${String(del.sortKeyValue)}`
          : NO_SORT;
        table.removeSync(makeKey(pkTok, skTok));
      }

      for (const putReq of putRequests.filter(
        (v) => v !== undefined && v !== null,
      )) {
        const record = putReq.record;
        if (!record || typeof record !== 'object')
          throw new Error('putRequests[].record is required');
        if (typeof putReq.keyName !== 'string' || putReq.keyName.length === 0) {
          throw new Error('putRequests[].keyName is required');
        }

        const pkTok = pkTokenFromRecord(putReq.keyName, record);
        const skTok = skTokenFromRecord(putReq.sortKeyName, record);

        table.putSync(makeKey(pkTok, skTok), deepClone(record));
      }
    });
  }

  /**
   * Atomically condition-check and mutate distinct items in one table.
   * @param {import('../base.js').TransactionWriteParams} params - params.
   */
  async function transactionWrite(params) {
    assertWritable();
    const requests = validateTransactionWrite(params);
    const table = ensureTable(params.tableName);

    /**
     * @param {ReturnType<typeof transactionRequestKey>} key - Exact item key.
     * @returns {string} - LMDB key.
     */
    const dbKey = (key) =>
      makeKey(
        `${key.keyName}=${key.keyValue}`,
        key.sortKeyName ? `${key.sortKeyName}=${key.sortKeyValue}` : NO_SORT,
      );

    table.transactionSync(() => {
      const groups = /** @type {Array<[any[], boolean]>} */ ([
        [requests.conditionChecks, false],
        [requests.putRequests, true],
        [requests.updateRequests, false],
        [requests.deleteRequests, false],
      ]);

      // Read and check all conditions before applying any mutation.
      for (const [group, putRequest] of groups) {
        for (const request of group) {
          const key = transactionRequestKey(request, '', putRequest);
          const existing = table.get(dbKey(key));
          if (
            !(request.conditions || []).every(
              (/** @type {import('../base.js').KeyCondition} */ condition) =>
                recordMatchesCondition(existing, condition),
            )
          ) {
            const error = new Error('ConditionalCheckFailedException');
            error.name = 'ConditionalCheckFailedException';
            throw error;
          }
        }
      }

      for (const request of requests.deleteRequests) {
        const key = transactionRequestKey(request, '', false);
        table.removeSync(dbKey(key));
      }

      for (const request of requests.putRequests) {
        const key = transactionRequestKey(request, '', true);
        table.putSync(dbKey(key), deepClone(request.record));
      }

      for (const request of requests.updateRequests) {
        const key = transactionRequestKey(request, '', false);
        const existing = table.get(dbKey(key));
        const next = existing
          ? deepClone(existing)
          : {
              [key.keyName]: key.keyValue,
              ...(key.sortKeyName
                ? { [key.sortKeyName]: key.sortKeyValue }
                : {}),
            };
        const updates = transactionRequestUpdates(request);
        for (const update of updates) {
          assertNonEmptyPath(update.property);
          setPath(next, update.property, update.propertyValue);
        }
        table.putSync(dbKey(key), next);
      }
    });
  }

  /**
   * Release this facade. The shared root stays live until every compatible
   * local facade closes, so an inspector cannot tear down a resident writer.
   * @returns {Promise<void>} - Resolves once this facade releases its root.
   */
  function close() {
    if (!closePromise) {
      closed = true;
      closePromise = releaseSharedLmdbEnvironment(dbRoot, shared);
    }
    return closePromise;
  }

  const client = brandDBClient(
    {
      query,
      queryPage,
      batchWrite,
      transactionWrite,
      update,
      put,
      get,
      remove,
      close,
    },
    DB_ADAPTER_NAMES.LMDB,
  );
  return client;
}

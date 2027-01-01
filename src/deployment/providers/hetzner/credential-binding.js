/* eslint-disable jsdoc/valid-types, jsdoc/require-param, jsdoc/require-returns, jsdoc/require-returns-description -- TypeScript assertion signatures and compact private helpers are not understood cleanly by the current JSDoc lint parser. */

import { constants as fsConstants } from 'node:fs';
import fs, {
  link,
  lstat,
  mkdir,
  opendir,
  rmdir,
  unlink,
} from 'node:fs/promises';
import {
  createHmac,
  randomBytes as nodeRandomBytes,
  timingSafeEqual,
} from 'node:crypto';
import path from 'node:path';

import { sortCanonicalJsonValue } from '../../../contracts/canonical-order.js';
import {
  assertDomainSeparatedSha256Id,
  assertSha256Base64Url,
  createCanonicalJsonSha256Id,
} from '../../../contracts/content-id.js';
import { assertSingleNodeDeploymentInstanceId } from '../../single-node-deployment-identity.js';

export const HETZNER_CREDENTIAL_BINDING_SCHEMA_VERSION = 1;
export const HETZNER_CREDENTIAL_BINDING_KIND = 'hetznerCredentialBinding';
export const HETZNER_CREDENTIAL_BINDING_EVIDENCE_KIND =
  'hetznerCredentialBindingEvidence';
export const HETZNER_CREDENTIAL_BINDING_ID_DOMAIN =
  'wharfie:hetzner-credential-binding:v1';
export const HETZNER_CREDENTIAL_BINDING_ID_PREFIX = 'whcb1';
export const HETZNER_CREDENTIAL_BINDING_FILE_NAME = 'binding.json';
export const HETZNER_CREDENTIAL_TOKEN_MAX_BYTES = 4096;

const PRIVATE_DIRECTORY_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;
const SALT_BYTE_LENGTH = 32;
const BINDING_FILE_MAX_BYTES = 2048;
// Independent first writers may each have a candidate awaiting fsync.
const MAX_PUBLICATION_ENTRIES = 65;
const MAX_PUBLICATION_SCANS = 12;
const PREWRITE_GRACE_SCANS = 6;
const TEMPORARY_NAME =
  /^\.binding\.[1-9]\d{0,9}\.(?:0|[1-9]\d{0,15})\.(whcb1_[A-Za-z0-9_-]{43})\.tmp$/u;
const OPTIONS_ROOT_KEYS = new Set(['root']);
const OPTIONS_RANDOM_KEYS = new Set(['root', 'randomBytes']);
const ENSURE_KEYS = new Set(['deploymentInstanceId', 'token']);
const REQUIRE_KEYS = new Set(['deploymentInstanceId', 'token']);
const EVIDENCE_KEYS = new Set([
  'schemaVersion',
  'kind',
  'deploymentInstanceId',
  'bindingId',
]);
const BINDING_PAYLOAD_KEYS = new Set([
  'schemaVersion',
  'kind',
  'deploymentInstanceId',
  'salt',
  'verifier',
]);
const BINDING_DOCUMENT_KEYS = new Set([...BINDING_PAYLOAD_KEYS, 'bindingId']);

let publicationSequence = 0;

/**
 * Stored credential-binding state is malformed or has an unsafe filesystem
 * envelope.
 */
export class HetznerCredentialBindingInvalidError extends Error {
  constructor() {
    super('Hetzner credential binding state is invalid.');
    this.name = 'HetznerCredentialBindingInvalidError';
    this.code = 'WHARFIE_HETZNER_CREDENTIAL_BINDING_INVALID';
  }
}

/** The requested deployment has no previously established credential binding. */
export class HetznerCredentialBindingMissingError extends Error {
  constructor() {
    super('Hetzner credential binding state is missing.');
    this.name = 'HetznerCredentialBindingMissingError';
    this.code = 'WHARFIE_HETZNER_CREDENTIAL_BINDING_MISSING';
  }
}

/**
 * The supplied credential is not the credential first bound to this
 * deployment.
 */
export class HetznerCredentialBindingMismatchError extends Error {
  constructor() {
    super(
      'Hetzner credential rotation is unsupported for this deployment preview.',
    );
    this.name = 'HetznerCredentialBindingMismatchError';
    this.code = 'WHARFIE_HETZNER_CREDENTIAL_BINDING_MISMATCH';
  }
}

/** @param {unknown} value @returns {value is Record<string, any>} */
function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * Reject inherited, accessor-backed, hidden, symbol, missing, and extra input.
 * @param {unknown} value - Candidate object.
 * @param {Set<string>} keys - Exact required keys.
 * @param {string} valuePath - Safe input label.
 * @returns {Record<string, any>} - Original exact data object.
 */
function exactDataObject(value, keys, valuePath) {
  if (!isPlainObject(value)) {
    throw new TypeError(`${valuePath} must be one exact object.`);
  }
  const ownKeys = Reflect.ownKeys(value);
  if (
    ownKeys.length !== keys.size ||
    ownKeys.some((key) => typeof key !== 'string' || !keys.has(key))
  ) {
    throw new TypeError(`${valuePath} must contain only its exact fields.`);
  }
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (
      !descriptor ||
      !descriptor.enumerable ||
      !Object.hasOwn(descriptor, 'value')
    ) {
      throw new TypeError(`${valuePath}.${key} must be an enumerable value.`);
    }
  }
  return value;
}

/** @param {unknown} error @param {string} code @returns {boolean} */
function hasCode(error, code) {
  return (
    error !== null &&
    typeof error === 'object' &&
    /** @type {{code?: unknown}} */ (error).code === code
  );
}

/**
 * @param {unknown} value - Candidate absolute root.
 * @returns {string} - Canonical root.
 */
function validateRoot(value) {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.includes('\0') ||
    value.includes('\n') ||
    value.includes('\r') ||
    !path.isAbsolute(value) ||
    path.normalize(value) !== value
  ) {
    throw new TypeError(
      'hetznerCredentialBinding.root must be one canonical absolute path.',
    );
  }
  return value;
}

/**
 * @param {string} value - Candidate token.
 * @returns {boolean} - Whether the UTF-16 string has controls or lone surrogates.
 */
function hasInvalidTokenCodeUnit(value) {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next < 0xdc00 || next > 0xdfff) return true;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/**
 * Validate exact token bytes without ever rendering them.
 * @param {unknown} value - Candidate token.
 * @returns {string} - Exact token.
 */
function validateToken(value) {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.trim() !== value ||
    hasInvalidTokenCodeUnit(value) ||
    Buffer.byteLength(value, 'utf8') > HETZNER_CREDENTIAL_TOKEN_MAX_BYTES
  ) {
    throw new TypeError(
      'Hetzner credential must be nonempty, trimmed, control-free UTF-8 not exceeding 4096 bytes.',
    );
  }
  return value;
}

/**
 * @param {import('node:fs').Stats} stats - Filesystem state.
 * @param {'file'|'directory'} kind - Required concrete type.
 * @param {number} expectedUid - Required process owner.
 * @param {number} exactMode - Exact permission bits.
 * @param {number} [maximumFileLinks] - Maximum accepted file links.
 * @returns {void}
 */
function assertPrivateStats(
  stats,
  kind,
  expectedUid,
  exactMode,
  maximumFileLinks = 1,
) {
  const correctKind = kind === 'file' ? stats.isFile() : stats.isDirectory();
  if (
    !correctKind ||
    stats.isSymbolicLink() ||
    !Number.isSafeInteger(stats.uid) ||
    stats.uid !== expectedUid ||
    (stats.mode & 0o7777) !== exactMode ||
    (kind === 'file' &&
      (!Number.isSafeInteger(stats.nlink) ||
        stats.nlink < 1 ||
        stats.nlink > maximumFileLinks))
  ) {
    throw new HetznerCredentialBindingInvalidError();
  }
}

/**
 * Validate an existing owner-controlled ancestor. It need not be private, but
 * another account must not be able to replace its direct children.
 * @param {string} directory - Existing parent directory.
 * @param {number} expectedUid - Required process owner.
 * @returns {Promise<void>}
 */
async function assertTrustedParent(directory, expectedUid) {
  let stats;
  try {
    stats = await lstat(directory);
  } catch {
    throw new HetznerCredentialBindingInvalidError();
  }
  if (
    !stats.isDirectory() ||
    stats.isSymbolicLink() ||
    !Number.isSafeInteger(stats.uid) ||
    stats.uid !== expectedUid ||
    (stats.mode & 0o022) !== 0
  ) {
    throw new HetznerCredentialBindingInvalidError();
  }
}

/**
 * Sync one authenticated directory.
 * @param {string} directory - Directory to sync.
 * @param {number} expectedUid - Required process owner.
 * @returns {Promise<void>}
 */
async function syncDirectory(directory, expectedUid) {
  const handle = await fs.open(
    directory,
    fsConstants.O_RDONLY |
      (fsConstants.O_DIRECTORY || 0) |
      (fsConstants.O_NOFOLLOW || 0),
  );
  try {
    assertPrivateStats(
      await handle.stat(),
      'directory',
      expectedUid,
      PRIVATE_DIRECTORY_MODE,
    );
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/**
 * Create one direct child and authenticate its exact private envelope.
 * @param {string} directory - Direct child directory.
 * @param {number} expectedUid - Required process owner.
 * @returns {Promise<void>}
 */
async function ensurePrivateDirectory(directory, expectedUid) {
  const parent = path.dirname(directory);
  await assertTrustedParent(parent, expectedUid);
  try {
    await mkdir(directory, { mode: PRIVATE_DIRECTORY_MODE });
  } catch (error) {
    if (!hasCode(error, 'EEXIST')) throw error;
  }
  let stats;
  try {
    stats = await lstat(directory);
  } catch {
    throw new HetznerCredentialBindingInvalidError();
  }
  assertPrivateStats(stats, 'directory', expectedUid, PRIVATE_DIRECTORY_MODE);

  const parentHandle = await fs.open(
    parent,
    fsConstants.O_RDONLY |
      (fsConstants.O_DIRECTORY || 0) |
      (fsConstants.O_NOFOLLOW || 0),
  );
  try {
    await parentHandle.sync();
  } finally {
    await parentHandle.close();
  }
}

/**
 * Inspect one private directory or return null for absence.
 * @param {string} directory - Exact directory.
 * @param {number} expectedUid - Required process owner.
 * @returns {Promise<import('node:fs').Stats|null>} - Directory state.
 */
async function inspectPrivateDirectoryIfPresent(directory, expectedUid) {
  let stats;
  try {
    stats = await lstat(directory);
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return null;
    throw error;
  }
  assertPrivateStats(stats, 'directory', expectedUid, PRIVATE_DIRECTORY_MODE);
  return stats;
}

/**
 * @param {unknown} value - Parsed binding payload.
 * @returns {Readonly<{schemaVersion: 1, kind: 'hetznerCredentialBinding', deploymentInstanceId: string, salt: string, verifier: string}>} - Canonical payload.
 */
function validateBindingPayload(value) {
  const payload = exactDataObject(
    value,
    BINDING_PAYLOAD_KEYS,
    'Hetzner credential binding payload',
  );
  if (
    payload.schemaVersion !== HETZNER_CREDENTIAL_BINDING_SCHEMA_VERSION ||
    payload.kind !== HETZNER_CREDENTIAL_BINDING_KIND
  ) {
    throw new HetznerCredentialBindingInvalidError();
  }
  assertSingleNodeDeploymentInstanceId(
    payload.deploymentInstanceId,
    'Hetzner credential binding deploymentInstanceId',
  );
  assertSha256Base64Url(payload.salt, 'Hetzner credential binding salt');
  assertSha256Base64Url(
    payload.verifier,
    'Hetzner credential binding verifier',
  );
  return Object.freeze({
    schemaVersion: HETZNER_CREDENTIAL_BINDING_SCHEMA_VERSION,
    kind: HETZNER_CREDENTIAL_BINDING_KIND,
    deploymentInstanceId: payload.deploymentInstanceId,
    salt: payload.salt,
    verifier: payload.verifier,
  });
}

/**
 * @param {Readonly<Record<string, any>>} payload - Canonical binding payload.
 * @returns {string} - Stable binding ID.
 */
function getBindingId(payload) {
  return createCanonicalJsonSha256Id({
    domain: HETZNER_CREDENTIAL_BINDING_ID_DOMAIN,
    prefix: HETZNER_CREDENTIAL_BINDING_ID_PREFIX,
    value: payload,
    valuePath: 'hetznerCredentialBinding',
  });
}

/**
 * @param {Readonly<Record<string, any>>} document - Binding document.
 * @returns {string} - Exact canonical JSON text.
 */
function canonicalBindingText(document) {
  return `${JSON.stringify(sortCanonicalJsonValue(document))}\n`;
}

/**
 * @param {Readonly<Record<string, any>>} document - Binding document.
 * @returns {Readonly<{schemaVersion: 1, kind: 'hetznerCredentialBindingEvidence', deploymentInstanceId: string, bindingId: string}>} - Secret-free evidence.
 */
function bindingEvidence(document) {
  return Object.freeze({
    schemaVersion: HETZNER_CREDENTIAL_BINDING_SCHEMA_VERSION,
    kind: HETZNER_CREDENTIAL_BINDING_EVIDENCE_KIND,
    deploymentInstanceId: document.deploymentInstanceId,
    bindingId: document.bindingId,
  });
}

/**
 * Parse and require one exact canonical versioned document.
 * @param {string} text - Stable UTF-8 file contents.
 * @param {string} deploymentInstanceId - Expected path identity.
 * @returns {{document: Readonly<Record<string, any>>, evidence: ReturnType<typeof bindingEvidence>}} - Canonical binding.
 */
function parseBinding(text, deploymentInstanceId) {
  try {
    const candidate = JSON.parse(text);
    const document = exactDataObject(
      candidate,
      BINDING_DOCUMENT_KEYS,
      'Hetzner credential binding document',
    );
    assertDomainSeparatedSha256Id(
      document.bindingId,
      HETZNER_CREDENTIAL_BINDING_ID_PREFIX,
      'Hetzner credential binding ID',
    );
    const payload = validateBindingPayload({
      schemaVersion: document.schemaVersion,
      kind: document.kind,
      deploymentInstanceId: document.deploymentInstanceId,
      salt: document.salt,
      verifier: document.verifier,
    });
    const bindingId = getBindingId(payload);
    const canonical = Object.freeze({ ...payload, bindingId });
    if (
      canonical.deploymentInstanceId !== deploymentInstanceId ||
      document.bindingId !== bindingId ||
      text !== canonicalBindingText(canonical)
    ) {
      throw new HetznerCredentialBindingInvalidError();
    }
    return { document: canonical, evidence: bindingEvidence(canonical) };
  } catch (error) {
    if (error instanceof HetznerCredentialBindingInvalidError) throw error;
    throw new HetznerCredentialBindingInvalidError();
  }
}

/**
 * Read one bounded private binding through a no-follow descriptor.
 * @param {{filePath: string, deploymentInstanceId: string, expectedUid: number, maximumFileLinks: number, sync?: boolean}} options - Exact read.
 * @returns {Promise<({document: Readonly<Record<string, any>>, evidence: ReturnType<typeof bindingEvidence>, stats: import('node:fs').Stats})|null>} - Stable binding or absence.
 */
async function readBinding(options) {
  let handle;
  try {
    handle = await fs.open(
      options.filePath,
      fsConstants.O_RDONLY |
        (fsConstants.O_NOFOLLOW || 0) |
        (fsConstants.O_NONBLOCK || 0),
    );
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return null;
    throw new HetznerCredentialBindingInvalidError();
  }
  try {
    const before = await handle.stat();
    assertPrivateStats(
      before,
      'file',
      options.expectedUid,
      PRIVATE_FILE_MODE,
      options.maximumFileLinks,
    );
    if (
      !Number.isSafeInteger(before.size) ||
      before.size < 1 ||
      before.size > BINDING_FILE_MAX_BYTES
    ) {
      throw new HetznerCredentialBindingInvalidError();
    }
    const text = await handle.readFile({ encoding: 'utf8' });
    if (options.sync) await handle.sync();
    const after = await handle.stat();
    assertPrivateStats(
      after,
      'file',
      options.expectedUid,
      PRIVATE_FILE_MODE,
      options.maximumFileLinks,
    );
    const stableLinkMetadata =
      before.nlink === after.nlink && before.ctimeMs === after.ctimeMs;
    const completedPublicationCleanup =
      options.maximumFileLinks === 2 && before.nlink === 2 && after.nlink === 1;
    if (
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      (!stableLinkMetadata && !completedPublicationCleanup) ||
      Buffer.byteLength(text, 'utf8') !== before.size ||
      Buffer.byteLength(text, 'utf8') > BINDING_FILE_MAX_BYTES
    ) {
      throw new HetznerCredentialBindingInvalidError();
    }
    return {
      ...parseBinding(text, options.deploymentInstanceId),
      stats: after,
    };
  } finally {
    await handle.close();
  }
}

/**
 * @param {string} token - Exact credential token.
 * @param {Buffer} salt - Random 32-byte salt.
 * @returns {Buffer} - HMAC-SHA256 verifier.
 */
function tokenVerifier(token, salt) {
  return createHmac('sha256', salt).update(token, 'utf8').digest();
}

/**
 * Compare supplied token bytes with one stored salted verifier.
 * @param {Readonly<Record<string, any>>} document - Stored binding.
 * @param {string} token - Supplied credential.
 * @returns {void}
 */
function assertMatchingToken(document, token) {
  const salt = Buffer.from(document.salt, 'base64url');
  const expected = Buffer.from(document.verifier, 'base64url');
  const actual = tokenVerifier(token, salt);
  if (
    actual.byteLength !== expected.byteLength ||
    !timingSafeEqual(actual, expected)
  ) {
    throw new HetznerCredentialBindingMismatchError();
  }
}

/**
 * @param {unknown} value - Entropy returned by the injected source.
 * @returns {Buffer} - Independent exact salt bytes.
 */
function validateSalt(value) {
  if (!(value instanceof Uint8Array) || value.byteLength !== SALT_BYTE_LENGTH) {
    throw new TypeError(
      'hetznerCredentialBinding.randomBytes must return exactly 32 bytes.',
    );
  }
  return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
}

/**
 * @param {string} deploymentInstanceId - Deployment identity.
 * @param {string} token - Exact token.
 * @param {(size: number) => Uint8Array} randomSource - Salt source.
 * @returns {{document: Readonly<Record<string, any>>, text: string}} - Candidate binding.
 */
function createBindingCandidate(deploymentInstanceId, token, randomSource) {
  const salt = validateSalt(randomSource(SALT_BYTE_LENGTH));
  const payload = validateBindingPayload({
    schemaVersion: HETZNER_CREDENTIAL_BINDING_SCHEMA_VERSION,
    kind: HETZNER_CREDENTIAL_BINDING_KIND,
    deploymentInstanceId,
    salt: salt.toString('base64url'),
    verifier: tokenVerifier(token, salt).toString('base64url'),
  });
  const document = Object.freeze({
    ...payload,
    bindingId: getBindingId(payload),
  });
  return { document, text: canonicalBindingText(document) };
}

/**
 * @param {string} directory - Private binding directory.
 * @param {string} bindingId - Candidate binding ID.
 * @returns {string} - Same-directory private temporary path.
 */
function nextTemporaryPath(directory, bindingId) {
  publicationSequence = (publicationSequence + 1) % Number.MAX_SAFE_INTEGER;
  return path.join(
    directory,
    `.binding.${process.pid}.${publicationSequence}.${bindingId}.tmp`,
  );
}

/**
 * Recheck the writer's inode before linking or removing its private name.
 * A concurrent resume can add a link, but only to the published path.
 * @param {string} temporaryPath - Writer's candidate name.
 * @param {import('node:fs').Stats} created - Writer's descriptor state.
 * @param {{bindingPath: string, expectedUid: number}} options - Exact publication.
 */
async function verifyWriterFile(temporaryPath, created, options) {
  const current = await lstat(temporaryPath);
  assertPrivateStats(
    current,
    'file',
    options.expectedUid,
    PRIVATE_FILE_MODE,
    2,
  );
  if (
    current.dev !== created.dev ||
    current.ino !== created.ino ||
    current.size !== created.size ||
    current.mtimeMs !== created.mtimeMs
  ) {
    throw new HetznerCredentialBindingInvalidError();
  }
  if (current.nlink === 2) {
    const published = await lstat(options.bindingPath);
    assertPrivateStats(
      published,
      'file',
      options.expectedUid,
      PRIVATE_FILE_MODE,
      2,
    );
    if (published.dev !== current.dev || published.ino !== current.ino) {
      throw new HetznerCredentialBindingInvalidError();
    }
    // If another writer already cleaned the alias, ENOENT is benign.
    await assertSameFile(temporaryPath, current, options.expectedUid);
  }
}

/**
 * Atomically publish one immutable candidate without replacing a winner.
 * @param {{directory: string, bindingPath: string, candidate: ReturnType<typeof createBindingCandidate>, expectedUid: number, prewrite?: {path:string,stats:import('node:fs').Stats}}} options - Publication.
 * @returns {Promise<boolean>} - Whether this invocation won publication.
 */
async function publishBinding(options) {
  const temporaryPath = nextTemporaryPath(
    options.directory,
    options.candidate.document.bindingId,
  );
  let handle;
  let created;
  let linked = false;
  /** @type {unknown} */
  let failure;
  try {
    handle = await fs.open(
      temporaryPath,
      fsConstants.O_CREAT |
        fsConstants.O_EXCL |
        fsConstants.O_WRONLY |
        (fsConstants.O_NOFOLLOW || 0),
      PRIVATE_FILE_MODE,
    );
    assertPrivateStats(
      await handle.stat(),
      'file',
      options.expectedUid,
      PRIVATE_FILE_MODE,
    );
    await handle.writeFile(options.candidate.text, 'utf8');
    await handle.sync();
    created = await handle.stat();
    await handle.close();
    handle = undefined;
    if (options.prewrite) {
      // A competing writer may have started writing since the empty scan.
      // Never link over its evidence, or accept a swapped pre-write inode.
      assertOlderPrewrite(options.prewrite.stats, created);
      await assertSameFile(
        options.prewrite.path,
        options.prewrite.stats,
        options.expectedUid,
      );
    }
    try {
      await verifyWriterFile(temporaryPath, created, options);
      await link(temporaryPath, options.bindingPath);
      linked = true;
    } catch (error) {
      // A concurrent exact resume may have linked and cleaned this candidate.
      // In either case the caller must authenticate the published winner.
      if (!hasCode(error, 'EEXIST') && !hasCode(error, 'ENOENT')) throw error;
    }
    if (linked) await syncDirectory(options.directory, options.expectedUid);
  } catch (error) {
    failure = error;
  }
  if (created || handle) {
    try {
      // A partial write or failed sync changes the size and mtime. On failure
      // use the still-open O_EXCL descriptor, even if the initial stat failed.
      // No descriptor evidence means no unlink; never trust the name alone.
      const snapshot = created ?? (await handle?.stat());
      if (!snapshot) throw new HetznerCredentialBindingInvalidError();
      assertPrivateStats(
        snapshot,
        'file',
        options.expectedUid,
        PRIVATE_FILE_MODE,
        2,
      );
      await verifyWriterFile(temporaryPath, snapshot, options);
      await unlink(temporaryPath);
    } catch (error) {
      if (!hasCode(error, 'ENOENT')) failure ||= error;
    }
    await handle?.close().catch((error) => {
      failure ||= error;
    });
    try {
      await syncDirectory(options.directory, options.expectedUid);
    } catch (error) {
      failure ||= error;
    }
  }
  if (failure) throw failure;
  return linked;
}

/**
 * @param {import('node:fs').Stats} empty - Private empty candidate.
 * @param {import('node:fs').Stats} winner - New or published binding.
 */
function assertOlderPrewrite(empty, winner) {
  if (
    empty.dev !== winner.dev ||
    empty.ino === winner.ino ||
    empty.mtimeMs > winner.mtimeMs ||
    empty.birthtimeMs > winner.birthtimeMs
  ) {
    throw new HetznerCredentialBindingInvalidError();
  }
}

/**
 * Read a private directory with a strict finite bound.
 * @param {string} directory - Exact private directory.
 * @returns {Promise<string[]>} - Sorted entry names.
 */
async function readBoundedDirectoryNames(directory) {
  const opened = await opendir(directory);
  /** @type {string[]} */
  const names = [];
  try {
    while (true) {
      const entry = await opened.read();
      if (entry === null) break;
      names.push(entry.name);
      if (names.length > MAX_PUBLICATION_ENTRIES) {
        throw new HetznerCredentialBindingInvalidError();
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
 * Older writers could publish a new winner beside an interrupted, separate
 * candidate. Authenticate the winner first. These files can never supply
 * authority or be removed as aliases, even when their contents authenticate.
 * @param {string} filePath - Strict temporary path.
 * @param {string} bindingId - Candidate ID from the filename.
 * @param {{evidence: ReturnType<typeof bindingEvidence>, stats: import('node:fs').Stats}} winner - Authenticated winner.
 * @param {number} expectedUid - Local owner.
 * @param {string} token - Verified winner token.
 */
async function verifyLegacyCandidate(
  filePath,
  bindingId,
  winner,
  expectedUid,
  token,
) {
  const stats = await lstat(filePath);
  assertPrivateStats(stats, 'file', expectedUid, PRIVATE_FILE_MODE);
  if (stats.dev !== winner.stats.dev || stats.ino === winner.stats.ino) {
    throw new HetznerCredentialBindingInvalidError();
  }
  if (stats.size === 0) {
    // SIGKILL between O_EXCL and the first write. No verifier exists: only
    // tolerate a private empty file predating the winner, never publish it.
    assertOlderPrewrite(stats, winner.stats);
  } else {
    const candidate = await readBinding({
      filePath,
      deploymentInstanceId: winner.evidence.deploymentInstanceId,
      expectedUid,
      maximumFileLinks: 1,
    });
    if (candidate?.evidence.bindingId !== bindingId)
      throw new HetznerCredentialBindingInvalidError();
    try {
      assertMatchingToken(candidate.document, token);
    } catch {
      throw new HetznerCredentialBindingInvalidError();
    }
  }
  await assertSameFile(filePath, stats, expectedUid);
}

/**
 * @param {string} name - A single temporary directory entry.
 * @returns {string} - Its canonical binding identity.
 */
function temporaryBindingId(name) {
  const id = TEMPORARY_NAME.exec(name)?.[1];
  try {
    assertDomainSeparatedSha256Id(id, HETZNER_CREDENTIAL_BINDING_ID_PREFIX);
    return id;
  } catch {
    throw new HetznerCredentialBindingInvalidError();
  }
}

/**
 * Only a complete private candidate with no winner can be resumed. For a
 * published binding return only its authenticated second link for cleanup.
 * @param {{directory: string, bindingPath: string}} paths - Verified paths.
 * @param {string} deploymentInstanceId - Expected deployment.
 * @param {number} expectedUid - Local owner.
 * @param {string|null} [token] - Required to tolerate separate legacy candidates.
 * @param {boolean} [resume] - Sync any pre-link candidate for publication.
 */
async function inspectPublication(
  paths,
  deploymentInstanceId,
  expectedUid,
  token = null,
  resume = false,
) {
  /** @type {{path:string,stats:import('node:fs').Stats}|undefined} */
  let prewrite;
  for (let scan = 0; scan < MAX_PUBLICATION_SCANS; scan += 1) {
    const names = await readBoundedDirectoryNames(paths.directory);
    if (names.length === 0) return null;
    const published = names.includes(HETZNER_CREDENTIAL_BINDING_FILE_NAME);
    const extras = names.filter(
      (name) => name !== HETZNER_CREDENTIAL_BINDING_FILE_NAME,
    );
    if (extras.some((name) => !TEMPORARY_NAME.test(name))) {
      throw new HetznerCredentialBindingInvalidError();
    }
    if (published || extras.length === 1 || (resume && extras.length === 2)) {
      try {
        let filePath = published
          ? paths.bindingPath
          : path.join(paths.directory, extras[0]);
        let companion;
        if (!published && extras.length === 2) {
          // A second interruption can leave the synced replacement beside
          // the older empty inode. Never choose between two possible writers.
          const entries = await Promise.all(
            extras.map(async (name) => {
              const candidate = path.join(paths.directory, name);
              const stats = await lstat(candidate);
              assertPrivateStats(stats, 'file', expectedUid, PRIVATE_FILE_MODE);
              return { path: candidate, stats };
            }),
          );
          companion = entries.find((entry) => entry.stats.size === 0);
          const complete = entries.find((entry) => entry.stats.size > 0);
          if (!companion || !complete)
            throw new HetznerCredentialBindingInvalidError();
          assertOlderPrewrite(companion.stats, complete.stats);
          prewrite ??= companion;
          if (scan < PREWRITE_GRACE_SCANS || companion.path !== prewrite.path)
            throw new HetznerCredentialBindingInvalidError();
          await assertSameFile(prewrite.path, prewrite.stats, expectedUid);
          filePath = complete.path;
        }
        if (!published && resume) {
          const stats = await lstat(filePath);
          assertPrivateStats(stats, 'file', expectedUid, PRIVATE_FILE_MODE);
          if (stats.size === 0) {
            if (companion) throw new HetznerCredentialBindingInvalidError();
            temporaryBindingId(extras[0]);
            // Give a concurrent first writer time to finish. An unchanged,
            // private empty inode has no authority. Keep it, and allow only
            // apply to publish a separate, freshly salted candidate.
            if (prewrite?.path === filePath && scan >= PREWRITE_GRACE_SCANS) {
              await assertSameFile(filePath, prewrite.stats, expectedUid);
              return {
                published: false,
                stored: null,
                temporary: null,
                prewrite,
              };
            }
            prewrite ??= { path: filePath, stats };
            throw new HetznerCredentialBindingInvalidError();
          }
        }
        const stored = await readBinding({
          filePath,
          deploymentInstanceId,
          expectedUid,
          maximumFileLinks: published && extras.length ? 2 : 1,
          sync: !published && resume,
        });
        if (stored !== null) {
          if (published && token !== null)
            assertMatchingToken(stored.document, token);
          let temporary = null;
          const seen = new Set();
          for (const name of extras) {
            const id = temporaryBindingId(name);
            if (seen.has(id)) throw new HetznerCredentialBindingInvalidError();
            seen.add(id);
            const candidatePath = path.join(paths.directory, name);
            if (candidatePath === companion?.path) {
              assertOlderPrewrite(companion.stats, stored.stats);
              await assertSameFile(candidatePath, companion.stats, expectedUid);
              continue;
            }
            if (id === stored.evidence.bindingId) {
              await assertSameFile(candidatePath, stored.stats, expectedUid);
              temporary = candidatePath;
            } else if (published && token !== null) {
              await verifyLegacyCandidate(
                candidatePath,
                id,
                stored,
                expectedUid,
                token,
              );
            } else {
              throw new HetznerCredentialBindingInvalidError();
            }
          }
          if (
            (!published && temporary !== filePath) ||
            stored.stats.nlink !== (published && temporary ? 2 : 1)
          ) {
            throw new HetznerCredentialBindingInvalidError();
          }
          await assertSameFile(filePath, stored.stats, expectedUid);
          return { stored, published, temporary, prewrite: companion };
        }
      } catch (error) {
        if (
          !extras.length ||
          (!(error instanceof HetznerCredentialBindingInvalidError) &&
            !hasCode(error, 'ENOENT'))
        ) {
          throw error;
        }
      }
    }
    // A writer can finish or unlink between readdir, open and lstat.
    if (scan + 1 < MAX_PUBLICATION_SCANS) {
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(32, 2 ** (scan + 1))),
      );
    }
  }
  throw new HetznerCredentialBindingInvalidError();
}

/**
 * @param {string} filePath - Name to check immediately before use.
 * @param {import('node:fs').Stats} stats - Verified file.
 * @param {number} expectedUid - Local owner.
 */
async function assertSameFile(filePath, stats, expectedUid) {
  const current = await fs.lstat(filePath);
  assertPrivateStats(
    current,
    'file',
    expectedUid,
    PRIVATE_FILE_MODE,
    stats.nlink,
  );
  if (
    current.dev !== stats.dev ||
    current.ino !== stats.ino ||
    current.size !== stats.size ||
    current.mtimeMs !== stats.mtimeMs
  ) {
    throw new HetznerCredentialBindingInvalidError();
  }
  if (current.nlink !== stats.nlink || current.ctimeMs !== stats.ctimeMs) {
    // A stat can resolve the alias before a concurrent unlink, yet report
    // the one remaining link. Propagate ENOENT only if the name is now gone.
    // A surviving or replaced name never authorizes unlink on this snapshot.
    if (stats.nlink === 2 && current.nlink === 1) await fs.lstat(filePath);
    throw new HetznerCredentialBindingInvalidError();
  }
}

/**
 * Drop only the authenticated alias, after the winner is durable.
 * @param {{directory: string, bindingPath: string}} paths - Verified paths.
 * @param {{temporary: string|null, published: boolean, stored: {stats: import('node:fs').Stats, evidence: ReturnType<typeof bindingEvidence>}}} publication - Verified publication.
 * @param {number} expectedUid - Local owner.
 */
async function finishPublication(paths, publication, expectedUid) {
  await syncDirectory(paths.directory, expectedUid);
  const { stats } = publication.stored;
  if (publication.temporary === null) {
    await assertSameFile(paths.bindingPath, stats, expectedUid);
    return;
  }
  const winner = await lstat(paths.bindingPath);
  assertPrivateStats(winner, 'file', expectedUid, PRIVATE_FILE_MODE, 2);
  if (winner.dev !== stats.dev || winner.ino !== stats.ino) {
    throw new HetznerCredentialBindingInvalidError();
  }
  try {
    await assertSameFile(publication.temporary, stats, expectedUid);
    await unlink(publication.temporary);
  } catch (error) {
    if (!hasCode(error, 'ENOENT')) throw error;
  }
  await syncDirectory(paths.directory, expectedUid);
  // Whether this caller or a peer removed the alias, authenticate the sole
  // remaining link against the original canonical binding and inode.
  const { evidence } = publication.stored;
  const cleaned = await readBinding({
    filePath: paths.bindingPath,
    deploymentInstanceId: evidence.deploymentInstanceId,
    expectedUid,
    maximumFileLinks: 1,
  });
  if (
    !cleaned ||
    cleaned.evidence.bindingId !== evidence.bindingId ||
    cleaned.stats.dev !== stats.dev ||
    cleaned.stats.ino !== stats.ino ||
    cleaned.stats.size !== stats.size ||
    cleaned.stats.mtimeMs !== stats.mtimeMs
  ) {
    throw new HetznerCredentialBindingInvalidError();
  }
  await assertSameFile(paths.bindingPath, cleaned.stats, expectedUid);
}

/**
 * Validate the stable secret-free evidence returned by ensureBinding.
 * @param {unknown} value - Candidate evidence.
 * @returns {Readonly<{schemaVersion: 1, kind: 'hetznerCredentialBindingEvidence', deploymentInstanceId: string, bindingId: string}>} - Canonical evidence.
 */
export function validateHetznerCredentialBindingEvidence(value) {
  const evidence = exactDataObject(
    value,
    EVIDENCE_KEYS,
    'Hetzner credential binding evidence',
  );
  if (
    evidence.schemaVersion !== HETZNER_CREDENTIAL_BINDING_SCHEMA_VERSION ||
    evidence.kind !== HETZNER_CREDENTIAL_BINDING_EVIDENCE_KIND
  ) {
    throw new TypeError(
      'Hetzner credential binding evidence has an unsupported version or kind.',
    );
  }
  assertSingleNodeDeploymentInstanceId(
    evidence.deploymentInstanceId,
    'Hetzner credential binding evidence deploymentInstanceId',
  );
  assertDomainSeparatedSha256Id(
    evidence.bindingId,
    HETZNER_CREDENTIAL_BINDING_ID_PREFIX,
    'Hetzner credential binding evidence bindingId',
  );
  return Object.freeze({
    schemaVersion: HETZNER_CREDENTIAL_BINDING_SCHEMA_VERSION,
    kind: HETZNER_CREDENTIAL_BINDING_EVIDENCE_KIND,
    deploymentInstanceId: evidence.deploymentInstanceId,
    bindingId: evidence.bindingId,
  });
}

/**
 * Create one private local binding store. No method reads the environment,
 * invokes a provider, or writes during construction.
 * @param {unknown} value - Exact `{root, randomBytes?}` options.
 * @returns {{ensureBinding(value: unknown): Promise<ReturnType<typeof bindingEvidence>>, requireBinding(value: unknown): Promise<ReturnType<typeof bindingEvidence>>, removeBinding(value: unknown): Promise<void>}} - Credential-binding lifecycle.
 */
export function createHetznerCredentialBindingStore(value) {
  if (!isPlainObject(value)) {
    throw new TypeError(
      'hetznerCredentialBinding options must be one exact object.',
    );
  }
  const optionKeys = Object.hasOwn(value, 'randomBytes')
    ? OPTIONS_RANDOM_KEYS
    : OPTIONS_ROOT_KEYS;
  const options = exactDataObject(
    value,
    optionKeys,
    'hetznerCredentialBinding options',
  );
  const root = validateRoot(options.root);
  const randomSource = Object.hasOwn(options, 'randomBytes')
    ? options.randomBytes
    : nodeRandomBytes;
  if (typeof randomSource !== 'function') {
    throw new TypeError(
      'hetznerCredentialBinding.randomBytes must be a function.',
    );
  }
  if (typeof process.getuid !== 'function') {
    throw new Error(
      'Hetzner credential binding requires a local filesystem owner identity.',
    );
  }
  const expectedUid = process.getuid();
  if (!Number.isSafeInteger(expectedUid) || expectedUid < 0) {
    throw new Error(
      'Hetzner credential binding requires a local filesystem owner identity.',
    );
  }

  /**
   * @param {string} deploymentInstanceId - Deployment identity.
   * @returns {{directory: string, bindingPath: string}} - Exact owned paths.
   */
  function getPaths(deploymentInstanceId) {
    const directory = path.join(root, deploymentInstanceId);
    return {
      directory,
      bindingPath: path.join(directory, HETZNER_CREDENTIAL_BINDING_FILE_NAME),
    };
  }

  /**
   * @param {string} deploymentInstanceId - Deployment identity.
   * @returns {Promise<{directory: string, bindingPath: string}>} - Authenticated paths.
   */
  async function ensureDirectories(deploymentInstanceId) {
    await ensurePrivateDirectory(root, expectedUid);
    const paths = getPaths(deploymentInstanceId);
    await ensurePrivateDirectory(paths.directory, expectedUid);
    return paths;
  }

  return Object.freeze({
    /**
     * Create or verify the immutable first-token binding for one deployment.
     * @param {unknown} value - Exact deployment identity and token.
     * @returns {Promise<ReturnType<typeof bindingEvidence>>} - Stable secret-free evidence.
     */
    async ensureBinding(value) {
      const request = exactDataObject(
        value,
        ENSURE_KEYS,
        'Hetzner credential binding request',
      );
      assertSingleNodeDeploymentInstanceId(
        request.deploymentInstanceId,
        'Hetzner credential binding request deploymentInstanceId',
      );
      const token = validateToken(request.token);
      const { deploymentInstanceId } = request;
      const paths = await ensureDirectories(deploymentInstanceId);
      const existing = await inspectPublication(
        paths,
        deploymentInstanceId,
        expectedUid,
        token,
        true,
      );
      if (existing?.stored) {
        assertMatchingToken(existing.stored.document, token);
        if (existing.published) {
          await finishPublication(paths, existing, expectedUid);
          return existing.stored.evidence;
        }
        // Complete an interrupted first bind without replacing a racing winner.
        try {
          if (existing.prewrite)
            await assertSameFile(
              existing.prewrite.path,
              existing.prewrite.stats,
              expectedUid,
            );
          await verifyWriterFile(
            /** @type {string} */ (existing.temporary),
            existing.stored.stats,
            { ...paths, expectedUid },
          );
          await link(
            /** @type {string} */ (existing.temporary),
            paths.bindingPath,
          );
        } catch (error) {
          if (!hasCode(error, 'EEXIST') && !hasCode(error, 'ENOENT'))
            throw error;
        }
      } else {
        const candidate = createBindingCandidate(
          deploymentInstanceId,
          token,
          randomSource,
        );
        if (
          existing?.prewrite &&
          temporaryBindingId(path.basename(existing.prewrite.path)) ===
            candidate.document.bindingId
        )
          throw new HetznerCredentialBindingInvalidError();
        await publishBinding({
          ...paths,
          candidate,
          prewrite: existing?.prewrite,
          expectedUid,
        });
      }
      const winner = await inspectPublication(
        paths,
        deploymentInstanceId,
        expectedUid,
        token,
      );
      if (!winner?.published || !winner.stored) {
        throw new HetznerCredentialBindingInvalidError();
      }
      assertMatchingToken(winner.stored.document, token);
      if (existing?.prewrite) {
        await assertSameFile(
          existing.prewrite.path,
          existing.prewrite.stats,
          expectedUid,
        );
      }
      await finishPublication(paths, winner, expectedUid);
      return winner.stored.evidence;
    },

    /**
     * Require and verify an already-published immutable binding. This path is
     * deliberately read-only: absence, corruption, or a mismatched token can
     * never create directories, publish a candidate, or rebind authority.
     * @param {unknown} value - Exact deployment identity and token.
     * @returns {Promise<ReturnType<typeof bindingEvidence>>} - Existing secret-free evidence.
     */
    async requireBinding(value) {
      const request = exactDataObject(
        value,
        REQUIRE_KEYS,
        'Hetzner credential binding requirement',
      );
      assertSingleNodeDeploymentInstanceId(
        request.deploymentInstanceId,
        'Hetzner credential binding requirement deploymentInstanceId',
      );
      const token = validateToken(request.token);
      const { deploymentInstanceId } = request;
      await assertTrustedParent(path.dirname(root), expectedUid);
      const rootState = await inspectPrivateDirectoryIfPresent(
        root,
        expectedUid,
      );
      if (rootState === null) {
        throw new HetznerCredentialBindingMissingError();
      }
      const paths = getPaths(deploymentInstanceId);
      const directoryState = await inspectPrivateDirectoryIfPresent(
        paths.directory,
        expectedUid,
      );
      if (directoryState === null) {
        throw new HetznerCredentialBindingMissingError();
      }
      const existing = await inspectPublication(
        paths,
        deploymentInstanceId,
        expectedUid,
        token,
      );
      if (!existing?.published || !existing.stored) {
        throw new HetznerCredentialBindingMissingError();
      }
      assertMatchingToken(existing.stored.document, token);
      return existing.stored.evidence;
    },

    /**
     * Remove only the exact binding named by prior verified evidence.
     * @param {unknown} value - Exact secret-free evidence.
     * @returns {Promise<void>}
     */
    async removeBinding(value) {
      const evidence = validateHetznerCredentialBindingEvidence(value);
      const rootState = await inspectPrivateDirectoryIfPresent(
        root,
        expectedUid,
      );
      if (rootState === null) return;
      const paths = getPaths(evidence.deploymentInstanceId);
      const directoryState = await inspectPrivateDirectoryIfPresent(
        paths.directory,
        expectedUid,
      );
      if (directoryState === null) return;

      const existing = await inspectPublication(
        paths,
        evidence.deploymentInstanceId,
        expectedUid,
      );
      if (existing === null) {
        try {
          await rmdir(paths.directory);
        } catch (error) {
          if (!hasCode(error, 'ENOENT')) throw error;
        }
        await syncDirectory(root, expectedUid);
        return;
      }
      if (!existing.published || !existing.stored)
        throw new HetznerCredentialBindingInvalidError();
      if (existing.stored.evidence.bindingId !== evidence.bindingId) {
        throw new HetznerCredentialBindingMismatchError();
      }
      let stored = existing.stored;
      if (existing.temporary !== null) {
        await finishPublication(paths, existing, expectedUid);
        const cleaned = await inspectPublication(
          paths,
          evidence.deploymentInstanceId,
          expectedUid,
        );
        if (
          !cleaned?.published ||
          !cleaned.stored ||
          cleaned.temporary !== null ||
          cleaned.stored.evidence.bindingId !== evidence.bindingId ||
          cleaned.stored.stats.dev !== stored.stats.dev ||
          cleaned.stored.stats.ino !== stored.stats.ino
        ) {
          throw new HetznerCredentialBindingInvalidError();
        }
        stored = cleaned.stored;
      }
      await assertSameFile(paths.bindingPath, stored.stats, expectedUid);
      try {
        await unlink(paths.bindingPath);
      } catch (error) {
        if (!hasCode(error, 'ENOENT')) throw error;
      }
      await syncDirectory(paths.directory, expectedUid);
      try {
        await rmdir(paths.directory);
      } catch (error) {
        if (!hasCode(error, 'ENOENT')) throw error;
      }
      await syncDirectory(root, expectedUid);
    },
  });
}

export default {
  HETZNER_CREDENTIAL_BINDING_EVIDENCE_KIND,
  HETZNER_CREDENTIAL_BINDING_FILE_NAME,
  HETZNER_CREDENTIAL_BINDING_ID_DOMAIN,
  HETZNER_CREDENTIAL_BINDING_ID_PREFIX,
  HETZNER_CREDENTIAL_BINDING_KIND,
  HETZNER_CREDENTIAL_BINDING_SCHEMA_VERSION,
  HETZNER_CREDENTIAL_TOKEN_MAX_BYTES,
  HetznerCredentialBindingInvalidError,
  HetznerCredentialBindingMissingError,
  HetznerCredentialBindingMismatchError,
  createHetznerCredentialBindingStore,
  validateHetznerCredentialBindingEvidence,
};

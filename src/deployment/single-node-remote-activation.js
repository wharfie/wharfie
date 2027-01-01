/* eslint-disable jsdoc/valid-types -- The current JSDoc parser does not understand object method signatures. */

import { isIPv4 } from 'node:net';
import { isAbsolute, normalize, posix } from 'node:path';
import { setTimeout as sleepWithTimer } from 'node:timers/promises';

import { assertLocalApplicationActivationTransitionId } from '../ledger/local-application-activation.js';
import { isPreLifecycleSource } from '../service/systemd/systemd-user-service.js';
import {
  drainRelease,
  identifyDrain,
  nextDrainId,
  validateDrainFence,
  validateDrainGuard,
} from '../service/systemd/systemd-drain-fence.js';
import { createBoundedProcessRunner } from '../host/bounded-process.js';
import { assertArtifactId } from '../contracts/artifact-record.js';
import { sortCanonicalJsonValue } from '../contracts/canonical-order.js';
import {
  assertDomainSeparatedSha256Id,
  createCanonicalJsonSha256Id,
} from '../contracts/content-id.js';
import { createDeploymentOpenSshTransport } from './deployment-openssh-transport.js';
import { ensureDeploymentSshHostKey } from './deployment-ssh-host-key.js';
import {
  cloneBoundedJsonObject,
  cloneJsonObject,
} from '../contracts/json-value.js';
import { assertManifestIsSecretFree } from '../contracts/manifest-security.js';
import { openHeldArtifactSource } from '../host/packaged-artifact.js';
import {
  SINGLE_NODE_BOOTSTRAP_COMPLETE_PATH,
  SINGLE_NODE_BOOTSTRAP_IDENTITY_PATH,
  SINGLE_NODE_CLOUD_INIT_CONTRACT_VERSION,
  SINGLE_NODE_DEPLOYMENT_ROOT,
  validateSshEd25519PublicKey,
} from './single-node-cloud-init.js';
import {
  assertSingleNodeDeploymentIncarnationId,
  assertSingleNodeDeploymentInstanceId,
} from './single-node-deployment-identity.js';
import { validateSingleNodeDeploymentDesired } from './single-node-deployment-desired.js';
import { SINGLE_NODE_RUNTIME_ACCOUNT } from './single-node-runtime-account.js';

export const SINGLE_NODE_REMOTE_ACTIVATION_EVIDENCE_SCHEMA_VERSION = 1;
export const SINGLE_NODE_REMOTE_ACTIVATION_EVIDENCE_KIND =
  'singleNodeRemoteActivationEvidence';
export const SINGLE_NODE_REMOTE_ACTIVATION_EVIDENCE_ID_DOMAIN =
  'wharfie:single-node-remote-activation-evidence:v1';
export const SINGLE_NODE_REMOTE_ACTIVATION_EVIDENCE_ID_PREFIX = 'wsne1';
export const SINGLE_NODE_REMOTE_ACTIVATION_EVIDENCE_MAX_BYTES = 32 * 1024;
export const SINGLE_NODE_REMOTE_ACTIVATION_MAX_READINESS_ATTEMPTS = 24;
export const SINGLE_NODE_REMOTE_ACTIVATION_RETRY_DELAY_MILLISECONDS = 5_000;
export const SINGLE_NODE_REMOTE_ARTIFACT_RETENTION_MAX_IDS = 3;
export const SINGLE_NODE_REMOTE_ARTIFACT_ROOT_MAX_ENTRIES = 128;
export const SINGLE_NODE_REMOTE_ARTIFACT_ROOT_MAX_BYTES = 16 * 1024;

const ACTIVATION_COMMON_KEYS = [
  'desired',
  'incarnationId',
  'providerAddress',
  'retainedArtifactIds',
  'sshIdentity',
];
const ACTIVATION_PATH_KEYS = new Set([
  ...ACTIVATION_COMMON_KEYS,
  'artifactPath',
]);
const ACTIVATION_SOURCE_KEYS = new Set([
  ...ACTIVATION_COMMON_KEYS,
  'artifactSource',
]);
const SSH_IDENTITY_KEYS = new Set([
  'privateKeyPath',
  'publicKey',
  'publicKeyFingerprint',
  'knownHostsPath',
]);
const FACTORY_KEYS = new Set([
  'runProcess',
  'ensureHostKey',
  'createTransport',
  'openArtifactSource',
  'sleep',
]);
const EVIDENCE_CONTEXT_KEYS = new Set([
  'desired',
  'incarnationId',
  'providerAddress',
  'sshHostKeyFingerprint',
  'sshPublicKeyFingerprint',
]);
const EVIDENCE_PAYLOAD_KEYS = new Set([
  'schemaVersion',
  'kind',
  'deploymentInstanceId',
  'incarnationId',
  'desiredRevisionId',
  'address',
  'sshHostKey',
  'bootstrap',
  'artifact',
  'service',
]);
const EVIDENCE_DOCUMENT_KEYS = new Set([
  'activationEvidenceId',
  ...EVIDENCE_PAYLOAD_KEYS,
]);
const EVIDENCE_SSH_HOST_KEY_KEYS = new Set(['algorithm', 'fingerprint']);
const EVIDENCE_BOOTSTRAP_KEYS = new Set([
  'contractVersion',
  'sshPublicKeyFingerprint',
]);
const EVIDENCE_ARTIFACT_KEYS = new Set([
  'artifactId',
  'revisionId',
  'byteDigest',
  'size',
  'remotePath',
]);
const EVIDENCE_SERVICE_KEYS = new Set([
  'appId',
  'unit',
  'health',
  'activeArtifactId',
  'activeRevisionId',
]);
const MAX_LOCAL_PATH_BYTES = 16 * 1024;
const MAX_BOOTSTRAP_IDENTITY_BYTES = 16 * 1024;
const MAX_SERVICE_RESULT_BYTES = 64 * 1024;
const MAX_SERVICE_STATUS_BYTES = 256 * 1024;
const MAX_REMOTE_ARTIFACT_ENTRY_BYTES = 4 * 1024;
const SSH_FINGERPRINT_PATTERN = /^SHA256:[A-Za-z0-9+/]{43}$/;

/**
 * @param {unknown} value - Candidate plain object.
 * @param {Set<string>} expectedKeys - Exact fields.
 * @param {string} valuePath - Human-readable value path.
 * @returns {Record<string, any>} - Independent shallow snapshot.
 */
function snapshotExactObject(value, expectedKeys, valuePath) {
  if (
    value === null ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    (Object.getPrototypeOf(value) !== Object.prototype &&
      Object.getPrototypeOf(value) !== null)
  ) {
    throw new TypeError(`${valuePath} must be a plain object.`);
  }
  const ownKeys = Reflect.ownKeys(value);
  if (
    ownKeys.length !== expectedKeys.size ||
    ownKeys.some(
      (key) =>
        typeof key !== 'string' ||
        !expectedKeys.has(/** @type {string} */ (key)),
    )
  ) {
    throw new TypeError(`${valuePath} must contain only its exact fields.`);
  }
  /** @type {Record<string, any>} */
  const snapshot = {};
  for (const key of expectedKeys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (
      descriptor === undefined ||
      descriptor.enumerable !== true ||
      !Object.hasOwn(descriptor, 'value')
    ) {
      throw new TypeError(
        `${valuePath}.${key} must be an own enumerable data property.`,
      );
    }
    snapshot[key] = descriptor.value;
  }
  return snapshot;
}

/**
 * @param {unknown} value - Candidate local path.
 * @param {string} valuePath - Human-readable value path.
 * @returns {string} - Canonical absolute path.
 */
function localPathValue(value, valuePath) {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    Buffer.byteLength(value, 'utf8') > MAX_LOCAL_PATH_BYTES ||
    value.includes('\0') ||
    value.includes('\n') ||
    value.includes('\r') ||
    !isAbsolute(value) ||
    normalize(value) !== value
  ) {
    throw new TypeError(`${valuePath} must be a canonical absolute path.`);
  }
  return value;
}

/**
 * @param {unknown} value - Candidate provider endpoint.
 * @param {string} [valuePath] - Human-readable value path.
 * @returns {string} - Canonical numeric IPv4 address.
 */
function providerAddressValue(
  value,
  valuePath = 'singleNodeRemoteActivation.providerAddress',
) {
  if (
    typeof value !== 'string' ||
    value.length > 15 ||
    !isIPv4(value) ||
    value !== value.split('.').map(Number).join('.')
  ) {
    throw new TypeError(
      `${valuePath} must be one canonical numeric IPv4 address.`,
    );
  }
  return value;
}

/**
 * @param {unknown} value - Candidate public SSH fingerprint.
 * @param {string} valuePath - Human-readable value path.
 * @returns {string} - Canonical fingerprint.
 */
function sshFingerprintValue(value, valuePath) {
  if (typeof value !== 'string' || !SSH_FINGERPRINT_PATTERN.test(value)) {
    throw new TypeError(
      `${valuePath} must be one canonical SHA-256 SSH fingerprint.`,
    );
  }
  const encoded = value.slice('SHA256:'.length);
  const bytes = Buffer.from(encoded, 'base64');
  if (
    bytes.byteLength !== 32 ||
    bytes.toString('base64').replace(/=+$/u, '') !== encoded
  ) {
    throw new TypeError(
      `${valuePath} must be one canonical SHA-256 SSH fingerprint.`,
    );
  }
  return value;
}

/**
 * @param {unknown} value - Candidate SSH identity.
 * @returns {Readonly<{privateKeyPath: string, publicKey: string, publicKeyFingerprint: string, knownHostsPath: string}>} - Exact identity projection.
 */
function validateSshIdentity(value) {
  const input = snapshotExactObject(
    value,
    SSH_IDENTITY_KEYS,
    'singleNodeRemoteActivation.sshIdentity',
  );
  const key = validateSshEd25519PublicKey(
    input.publicKey,
    'singleNodeRemoteActivation.sshIdentity.publicKey',
  );
  if (
    sshFingerprintValue(
      input.publicKeyFingerprint,
      'singleNodeRemoteActivation.sshIdentity.publicKeyFingerprint',
    ) !== key.fingerprint
  ) {
    throw new TypeError(
      'singleNodeRemoteActivation.sshIdentity.publicKeyFingerprint must match its public key.',
    );
  }
  const privateKeyPath = localPathValue(
    input.privateKeyPath,
    'singleNodeRemoteActivation.sshIdentity.privateKeyPath',
  );
  const knownHostsPath = localPathValue(
    input.knownHostsPath,
    'singleNodeRemoteActivation.sshIdentity.knownHostsPath',
  );
  if (privateKeyPath === knownHostsPath) {
    throw new TypeError(
      'singleNodeRemoteActivation SSH identity paths must differ.',
    );
  }
  return Object.freeze({
    privateKeyPath,
    publicKey: key.publicKey,
    publicKeyFingerprint: key.fingerprint,
    knownHostsPath,
  });
}

/**
 * Validate one bounded canonical release-retention authority. The ordering is
 * part of the boundary so callers cannot express the same authority through
 * multiple wire representations.
 * @param {unknown} value - Candidate retained artifact identities.
 * @param {Readonly<Record<string, any>>} desired - Exact activation target.
 * @returns {readonly string[]} - Independent frozen canonical identities.
 */
function validateRetainedArtifactIds(value, desired) {
  if (
    !Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Array.prototype ||
    value.length < 1 ||
    value.length > SINGLE_NODE_REMOTE_ARTIFACT_RETENTION_MAX_IDS
  ) {
    throw new TypeError(
      `singleNodeRemoteActivation.retainedArtifactIds must contain 1-${SINGLE_NODE_REMOTE_ARTIFACT_RETENTION_MAX_IDS} canonical artifact IDs.`,
    );
  }
  const ids = [];
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (
      descriptor === undefined ||
      descriptor.enumerable !== true ||
      !Object.hasOwn(descriptor, 'value')
    ) {
      throw new TypeError(
        `singleNodeRemoteActivation.retainedArtifactIds[${index}] must be an own enumerable data property.`,
      );
    }
    assertArtifactId(
      descriptor.value,
      `singleNodeRemoteActivation.retainedArtifactIds[${index}]`,
    );
    ids.push(descriptor.value);
  }
  for (let index = 1; index < ids.length; index += 1) {
    if (ids[index - 1] >= ids[index]) {
      throw new TypeError(
        'singleNodeRemoteActivation.retainedArtifactIds must be unique and lexicographically sorted.',
      );
    }
  }
  if (!ids.includes(desired.artifact.artifactId)) {
    throw new TypeError(
      'singleNodeRemoteActivation.retainedArtifactIds must include the activation target.',
    );
  }
  return Object.freeze(ids);
}

/**
 * @param {unknown} value - Candidate activation input.
 * @returns {Readonly<Record<string, any>>} - Validated input.
 */
function validateActivationInput(value) {
  const object =
    value !== null && typeof value === 'object' && !Array.isArray(value)
      ? value
      : {};
  const hasArtifactPath = Object.hasOwn(object, 'artifactPath');
  const hasArtifactSource = Object.hasOwn(object, 'artifactSource');
  if (hasArtifactPath === hasArtifactSource) {
    throw new TypeError(
      'singleNodeRemoteActivation requires exactly one artifactPath or artifactSource.',
    );
  }
  const keys = hasArtifactPath ? ACTIVATION_PATH_KEYS : ACTIVATION_SOURCE_KEYS;
  const drain = Object.hasOwn(object, 'drainFromArtifactId');
  const guarded = drain && Object.hasOwn(object, 'drainGuard');
  const input = snapshotExactObject(
    value,
    drain
      ? new Set([
          ...keys,
          'drainFromArtifactId',
          ...(guarded ? ['drainGuard'] : []),
        ])
      : keys,
    'singleNodeRemoteActivation',
  );
  if (drain)
    assertArtifactId(
      input.drainFromArtifactId,
      'singleNodeRemoteActivation.drainFromArtifactId',
    );
  const desired = validateSingleNodeDeploymentDesired(
    input.desired,
    'singleNodeRemoteActivation.desired',
  );
  const guard = guarded ? validateDrainGuard(input.drainGuard) : undefined;
  if (guard) {
    const forward = isDesiredRelease(guard.target, desired);
    if (
      (!forward && !isDesiredRelease(guard.source, desired)) ||
      input.drainFromArtifactId !==
        (forward ? guard.source : guard.target).artifactId
    )
      throw new Error('Conflicting remote drain releases.');
  }
  assertSingleNodeDeploymentIncarnationId(
    input.incarnationId,
    'singleNodeRemoteActivation.incarnationId',
  );
  if (
    hasArtifactSource &&
    (input.artifactSource === null ||
      typeof input.artifactSource !== 'object' ||
      Array.isArray(input.artifactSource))
  ) {
    throw new TypeError(
      'singleNodeRemoteActivation.artifactSource must be a held source.',
    );
  }
  return Object.freeze({
    desired,
    ...(drain ? { drainFromArtifactId: input.drainFromArtifactId } : {}),
    ...(guard ? { drainGuard: guard } : {}),
    incarnationId: input.incarnationId,
    providerAddress: providerAddressValue(input.providerAddress),
    retainedArtifactIds: validateRetainedArtifactIds(
      input.retainedArtifactIds,
      desired,
    ),
    sshIdentity: validateSshIdentity(input.sshIdentity),
    ...(hasArtifactPath
      ? {
          artifactPath: localPathValue(
            input.artifactPath,
            'singleNodeRemoteActivation.artifactPath',
          ),
        }
      : { artifactSource: input.artifactSource }),
  });
}

/**
 * @param {Readonly<Record<string, any>>} input - Validated activation input.
 * @returns {Readonly<Record<string, any>>} - Exact expected remote identity.
 */
function expectedBootstrapIdentity(input) {
  return Object.freeze(
    sortCanonicalJsonValue({
      schemaVersion: 1,
      kind: 'singleNodeBootstrapIdentity',
      deploymentInstanceId: input.desired.deploymentInstanceId,
      incarnationId: input.incarnationId,
      contract: {
        kind: 'single-node-systemd-user',
        version: SINGLE_NODE_CLOUD_INIT_CONTRACT_VERSION,
      },
      runtimeAccount: SINGLE_NODE_RUNTIME_ACCOUNT,
      sshPublicKeyFingerprint: input.sshIdentity.publicKeyFingerprint,
    }),
  );
}

/**
 * Derive every remote artifact path exclusively from validated durable
 * authority. The temporary path is stable for one incarnation and artifact,
 * so each retry removes and reuses the same name instead of leaking orphans.
 * @param {Readonly<Record<string, any>>} desired - Exact desired state.
 * @param {string} incarnationId - Exact deployment incarnation.
 * @returns {Readonly<{artifactRoot: string, artifactDirectory: string, remoteArtifactPath: string, temporaryPath: string}>} - Canonical remote paths.
 */
export function getSingleNodeRemoteArtifactPaths(desired, incarnationId) {
  const deploymentInstanceId = desired?.deploymentInstanceId;
  const artifactId = desired?.artifact?.artifactId;
  assertSingleNodeDeploymentInstanceId(deploymentInstanceId);
  assertArtifactId(artifactId);
  assertSingleNodeDeploymentIncarnationId(incarnationId);
  const artifactRoot = posix.join(
    SINGLE_NODE_DEPLOYMENT_ROOT,
    deploymentInstanceId,
    'artifacts',
  );
  const artifactDirectory = posix.join(artifactRoot, artifactId);
  return Object.freeze({
    artifactRoot,
    artifactDirectory,
    remoteArtifactPath: posix.join(artifactDirectory, 'app-sea'),
    temporaryPath: posix.join(
      artifactDirectory,
      `.app-sea.upload-${incarnationId}`,
    ),
  });
}

/**
 * Decode a bounded GNU find projection of immediate artifact-root entries.
 * Names are NUL-delimited so no filesystem spelling can alter record framing.
 * @param {unknown} bytesValue - Bounded find output.
 * @returns {readonly string[]} - Sorted validated artifact directory names.
 */
function decodeRemoteArtifactRootEntries(bytesValue) {
  const bytes = outputBytes(bytesValue, 'remote artifact-root entries');
  if (bytes.byteLength > SINGLE_NODE_REMOTE_ARTIFACT_ROOT_MAX_BYTES) {
    throw new Error(
      'Remote artifact-root entries exceeded their bounded response size.',
    );
  }
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error('Remote artifact-root entries returned invalid UTF-8.');
  }
  if (text.length === 0) return Object.freeze([]);
  const fields = text.split('\0');
  if (fields.pop() !== '' || fields.length % 2 !== 0) {
    throw new Error('Remote artifact-root entries returned invalid framing.');
  }
  if (fields.length / 2 > SINGLE_NODE_REMOTE_ARTIFACT_ROOT_MAX_ENTRIES) {
    throw new Error(
      'Remote artifact-root contained too many entries for bounded cleanup.',
    );
  }
  const names = [];
  const seen = new Set();
  for (let index = 0; index < fields.length; index += 2) {
    const name = fields[index];
    const type = fields[index + 1];
    try {
      assertArtifactId(name, 'remote artifact-root entry');
    } catch {
      throw new Error(
        'Remote artifact-root contained an unexpected entry name.',
      );
    }
    if (type !== 'd') {
      throw new Error(
        'Remote artifact-root contained an unexpected entry type.',
      );
    }
    if (seen.has(name)) {
      throw new Error(
        'Remote artifact-root returned a duplicate directory entry.',
      );
    }
    seen.add(name);
    names.push(name);
  }
  names.sort();
  return Object.freeze(names);
}

/**
 * Decode a no-follow GNU find projection of the one final artifact entry.
 * Empty output is authoritative absence; every present entry must already
 * have the exact immutable metadata produced by this activator.
 * @param {unknown} bytesValue - Bounded find output.
 * @param {number} expectedSize - Desired artifact byte length.
 * @returns {boolean} - Whether one exact reusable entry is present.
 */
export function decodeRemoteArtifactEntry(bytesValue, expectedSize) {
  const bytes = outputBytes(bytesValue, 'remote artifact entry');
  if (bytes.byteLength > MAX_REMOTE_ARTIFACT_ENTRY_BYTES) {
    throw new Error(
      'Remote artifact entry exceeded its bounded response size.',
    );
  }
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error('Remote artifact entry returned invalid UTF-8.');
  }
  if (text.length === 0) return false;
  const fields = text.split('\0');
  if (
    fields.pop() !== '' ||
    fields.length !== 6 ||
    fields[0] !== 'app-sea' ||
    fields[1] !== 'f' ||
    fields[2] !== String(expectedSize) ||
    fields[3] !== '500' ||
    fields[4] !== String(SINGLE_NODE_RUNTIME_ACCOUNT.uid) ||
    fields[5] !== '1'
  ) {
    throw new Error(
      'Remote content-addressed artifact entry conflicts with desired artifact.',
    );
  }
  return true;
}

/**
 * @param {unknown} value - Candidate byte output.
 * @param {string} valuePath - Human-readable value path.
 * @returns {Buffer} - Exact byte view.
 */
function outputBytes(value, valuePath) {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  throw new Error(`${valuePath} returned invalid bounded output.`);
}

/**
 * @param {unknown} outcome - Bounded process outcome.
 * @returns {boolean} - Whether the remote command exited successfully.
 */
function succeeded(outcome) {
  return (
    outcome !== null &&
    typeof outcome === 'object' &&
    /** @type {Record<string, any>} */ (outcome).status === 'exited' &&
    /** @type {Record<string, any>} */ (outcome).signal === null &&
    /** @type {Record<string, any>} */ (outcome).timedOut === false &&
    /** @type {Record<string, any>} */ (outcome).exitCode === 0
  );
}

/**
 * @param {unknown} bytesValue - Bounded UTF-8 JSON bytes.
 * @param {number} maximumBytes - Exact byte bound.
 * @param {string} valuePath - Human-readable value path.
 * @returns {Record<string, any>} - Independent JSON object.
 */
function decodeJsonObject(bytesValue, maximumBytes, valuePath) {
  const bytes = outputBytes(bytesValue, valuePath);
  if (bytes.byteLength > maximumBytes) {
    throw new Error(`${valuePath} exceeded its bounded response size.`);
  }
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error(`${valuePath} returned invalid UTF-8.`);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`${valuePath} returned invalid JSON.`);
  }
  return cloneBoundedJsonObject(parsed, maximumBytes, valuePath);
}

/**
 * @param {unknown} left - First JSON value.
 * @param {unknown} right - Second JSON value.
 * @returns {boolean} - Whether canonical JSON is identical.
 */
function sameJson(left, right) {
  return (
    JSON.stringify(sortCanonicalJsonValue(cloneJsonObject(left, 'left'))) ===
    JSON.stringify(sortCanonicalJsonValue(cloneJsonObject(right, 'right')))
  );
}

/**
 * @param {Record<string, any>} actual - Decoded remote identity.
 * @param {Readonly<Record<string, any>>} expected - Exact expected identity.
 * @returns {void}
 */
function assertBootstrapIdentity(actual, expected) {
  if (!sameJson(actual, expected)) {
    throw new Error(
      'Remote bootstrap identity does not match the requested deployment incarnation.',
    );
  }
}

/**
 * @param {Record<string, any>} result - Decoded converge receipt.
 * @param {Readonly<Record<string, any>>} desired - Exact desired state.
 * @param {boolean} [drain] - Require the guest's managed drain proof.
 * @returns {void}
 */
export function assertConvergeResult(result, desired, drain = false) {
  if (
    result.schemaVersion !== 1 ||
    result.kind !== 'wharfie.service.result' ||
    result.action !== (drain ? 'update' : 'converge') ||
    (drain &&
      (result.admission?.state !== 'OPEN' ||
        !Number.isSafeInteger(result.admission.version) ||
        result.admission.version < 0)) ||
    result.appId !== desired.intent.appId ||
    result.requestStatus !== 'fulfilled' ||
    result.outcome !== 'target-active' ||
    result.health !== 'healthy' ||
    result.activeArtifactId !== desired.artifact.artifactId ||
    result.activeRevisionId !== desired.artifact.revisionId
  ) {
    throw new Error(
      'Remote service convergence did not prove the exact desired artifact active.',
    );
  }
}

/**
 * Refusals after which the guest still runs the journal's exact source, with
 * no managed drain pending. Each names the admission state it must prove.
 * @type {Readonly<Record<string, {admission: string, message: string}>>}
 */
const DRAIN_REFUSALS = Object.freeze({
  'durable-work': {
    admission: 'OPEN',
    message:
      'Remote durable work remained at activation; source retained. Inspect outstanding runs before retrying the drain.',
  },
  'schedule-reset-required': {
    admission: 'OPEN',
    message:
      'Remote schedule reset refused; source retained. Keep the same schedules for a drain.',
  },
  'source-rejected-drain': {
    admission: 'OPEN',
    message:
      'Remote source rejected a managed drain; source retained. It may predate managed drains: update it once without --drain.',
  },
  'independent-pause': {
    admission: 'CLOSED',
    message:
      'Remote admission is paused independently; source retained. Resume it before retrying the drain.',
  },
  'admission-changed': {
    admission: 'OPEN',
    message:
      'Remote admission changed independently; source retained. Start a fresh drain.',
  },
});

/** The authenticated guest proved that a drain left its source in place. */
export class SingleNodeRemoteDrainRefusedError extends Error {
  /**
   * @param {string} message - Static operator guidance.
   * @param {number} [admissionVersion] - Guest refusal generation.
   * @param {string} [independentAdmission] - Expected state of a superseding manual admission.
   */
  constructor(message, admissionVersion, independentAdmission) {
    super(message);
    this.name = 'SingleNodeRemoteDrainRefusedError';
    this.code = 'single-node-remote-drain-refused';
    this.admissionVersion = admissionVersion;
    this.independentAdmission = independentAdmission;
  }
}

/**
 * Never forward remote stdout, stderr, arbitrary run IDs or rejection text.
 * The local journal remains pending until both independent guest proofs pass.
 * @param {Record<string, any> | undefined} outcome - Bounded SSH result, if delivered.
 * @param {string} appId - Expected application.
 * @param {string} source - Journal-pinned guest source.
 * @param {import('../service/systemd/systemd-drain-fence.js').DrainGuard} [guard] - Exact controller intent.
 * @returns {Error} - Static guidance with a validated count if available.
 */
function drainFailure(outcome, appId, source, guard) {
  const retry =
    'Retry deployment update --drain from the same target or use deployment recover.';
  if (
    outcome?.status === 'exited' &&
    outcome.exitCode === 1 &&
    outcome.signal === null &&
    outcome.timedOut === false
  ) {
    try {
      const result = decodeJsonObject(
        outcome.stdout,
        MAX_SERVICE_RESULT_BYTES,
        'remote service drain',
      );
      if (
        result.schemaVersion === 1 &&
        result.kind === 'wharfie.service.result' &&
        result.action === 'update' &&
        result.appId === appId &&
        result.activeArtifactId === (guard?.source.artifactId ?? source) &&
        (!guard ||
          (result.drainTransitionId === guard.transitionId &&
            result.activeRevisionId === guard.source.revisionId)) &&
        result.health === 'healthy' &&
        Number.isSafeInteger(result.admission?.version) &&
        result.admission.version >= 0
      ) {
        const count = result.blockingWork?.blockerCount;
        if (
          result.requestStatus === 'pending' &&
          result.outcome === 'in-flight' &&
          result.admission.state === 'CLOSED' &&
          result.admission.version > 0 &&
          Number.isSafeInteger(count) &&
          count > 0 &&
          (result.reason === 'drain-timeout' ||
            result.reason === 'drain-blocked')
        ) {
          return new Error(
            `Remote ${result.reason}: ${count} nonterminal run(s); admission paused. ${retry}`,
          );
        }
        const independent =
          result.reason === 'independent-pause' ||
          result.reason === 'admission-changed';
        if (
          result.requestStatus === 'refused' &&
          result.outcome === 'source-retained' &&
          Object.hasOwn(DRAIN_REFUSALS, result.reason) &&
          (!guard ||
            (result.reason === 'source-rejected-drain'
              ? result.admission.version === guard.admissionVersion
              : result.admission.version >=
                guard.admissionVersion +
                  (result.reason === 'independent-pause' ? 1 : 2))) &&
          (guard || result.reason !== 'admission-changed') &&
          DRAIN_REFUSALS[result.reason].admission === result.admission.state
        ) {
          return new SingleNodeRemoteDrainRefusedError(
            DRAIN_REFUSALS[result.reason].message,
            result.admission.version,
            guard && independent ? result.admission.state : undefined,
          );
        }
        if (
          result.outcome === 'source-restored' &&
          result.admission.state === 'OPEN' &&
          result.admission.version > 0 &&
          result.requestStatus === 'failed'
        ) {
          return new Error(
            `Remote activation failed; source restored. ${retry}`,
          );
        }
      }
    } catch {
      // A malformed or missing response cannot establish a guest outcome.
    }
  }
  return new Error(`Remote drain outcome unconfirmed. ${retry}`);
}

/**
 * @param {unknown} value - Candidate object.
 * @returns {value is Record<string, any>} - Whether value is a non-array object.
 */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {unknown} value - Candidate release reference.
 * @param {Readonly<Record<string, any>>} desired - Exact desired state.
 * @returns {boolean} - Whether it names the exact desired release.
 */
function isDesiredRelease(value, desired) {
  return (
    isObject(value) &&
    value.artifactId === desired.artifact.artifactId &&
    value.revisionId === desired.artifact.revisionId
  );
}

/**
 * Prove the installed and selected release. The activation is either settled
 * on it, or still draining it for one exact pending target.
 * @param {Record<string, any>} status - Decoded service status.
 * @param {Readonly<Record<string, any>>} desired - Exact selected release.
 * @param {Readonly<Record<string, any>>} invocation - Verified wrapper used to inspect the selected release.
 * @param {Readonly<Record<string, any>> | null} pendingDesired - Desired release during a drain, or null when settled.
 * @param {'disabled'|'await-start'} [repair] - Narrow retained rollback preflight only.
 * @param {'QUIESCING'|'QUIESCENT'|'ACTIVATING'} [pendingPhase] - Exact guarded phase with the source still selected.
 * @returns {{appId: string, unit: string, activeArtifactId: string, activeRevisionId: string}} - Exact installed release projection.
 */
function proveInstalledRelease(
  status,
  desired,
  invocation,
  pendingDesired,
  repair,
  pendingPhase = 'QUIESCING',
) {
  const unit = `wharfie-${desired.intent.appId}.service`;
  const wiring = status.wiring;
  const installation = status.installation;
  const systemd = status.systemd;
  const runtime = status.runtime;
  const activation = status.activation;
  const integrity = status.integrity;
  const persistence = status.persistence;
  const convergence = status.desiredConvergence;
  const disabled =
    repair === 'disabled' &&
    systemd?.unitFileState === 'disabled' &&
    status.health !== 'healthy';
  if (
    status.schemaVersion !== 3 ||
    status.kind !== 'wharfie.service.status' ||
    status.appId !== desired.intent.appId ||
    status.unit !== unit ||
    !['healthy', 'starting', 'degraded', 'stopped', 'failed'].includes(
      status.health,
    ) ||
    !isObject(wiring) ||
    wiring.state !== 'managed' ||
    wiring.unitFile !== 'managed' ||
    wiring.selection !== 'managed' ||
    wiring.effectiveUnit !== 'managed' ||
    wiring.cleanupPending !== false ||
    !isObject(installation) ||
    installation.state !== 'installed' ||
    installation.activeArtifactId !== desired.artifact.artifactId ||
    installation.activeRevisionId !== desired.artifact.revisionId ||
    !isObject(systemd) ||
    systemd.loadState !== 'loaded' ||
    (!disabled && systemd.unitFileState !== 'enabled') ||
    (repair === 'await-start'
      ? !isPreLifecycleSource(systemd, runtime, desired.artifact)
      : !isDesiredRelease(runtime, desired)) ||
    !isObject(activation) ||
    (pendingDesired === null
      ? activation.phase !== 'ACTIVE'
      : activation.phase !== pendingPhase || activation.action !== 'update') ||
    !isDesiredRelease(activation.desired, pendingDesired ?? desired) ||
    !isDesiredRelease(activation.selected, desired) ||
    !isObject(integrity) ||
    integrity.status !== 'verified' ||
    !isDesiredRelease(integrity, desired) ||
    !isObject(persistence) ||
    persistence.linger !== true ||
    persistence.unitEnabled !== !disabled ||
    persistence.bootEnabled !== !disabled ||
    !isObject(convergence) ||
    convergence.schemaVersion !== 1 ||
    convergence.kind !== 'wharfie.service.desired-convergence' ||
    convergence.appId !== desired.intent.appId ||
    convergence.unit !== unit ||
    !['authorized', 'conflict', 'unknown'].includes(convergence.disposition) ||
    (convergence.disposition === 'authorized'
      ? convergence.basis !== 'durable-active'
      : convergence.basis !== null) ||
    !isDesiredRelease(convergence.desired, invocation)
  ) {
    throw new Error(
      'Remote service status did not prove the exact installed release authority.',
    );
  }
  return Object.freeze({
    appId: desired.intent.appId,
    unit,
    activeArtifactId: desired.artifact.artifactId,
    activeRevisionId: desired.artifact.revisionId,
  });
}

/**
 * Verify installed release authority independently of resident liveness.
 * Recovery may inspect and fence a crashed coordinator only while the same
 * immutable release, activation selection, and managed service remain proven.
 * Convergence also considers live service ownership: a killed resident can
 * retain matching ownership IDs after its socket disappears. Its conflict or
 * unknown decision cannot block explicit coordinator recovery. The decision's
 * desired release still binds the invoking SEA to the journal's artifact.
 * @param {Record<string, any>} status - Decoded service status.
 * @param {Readonly<Record<string, any>>} desired - Exact desired state.
 * @param {Readonly<Record<string, any>>} [invocation] - Verified wrapper used to inspect the selected release.
 * @param {boolean} [repairDisabled] - Allow consistent disabled wiring before guarded repair only.
 * @returns {{appId: string, unit: string, activeArtifactId: string, activeRevisionId: string}} - Exact installed release projection.
 */
export function validateSingleNodeRemoteServiceIdentity(
  status,
  desired,
  invocation = desired,
  repairDisabled = false,
) {
  return proveInstalledRelease(
    status,
    desired,
    invocation,
    null,
    repairDisabled ? 'disabled' : undefined,
  );
}

/**
 * A retained wrapper may wait for startup or retry a stopped attempt that
 * never replaced the previous resident's lifecycle.
 * Never substitute this proof for resident identity, health or takeover.
 * @param {Record<string, any>} status - Locked retained status.
 * @param {Readonly<Record<string, any>>} source - Installed selection.
 * @param {Readonly<Record<string, any>>} target - Retained invoking wrapper.
 * @returns {void} - Throws unless this is the specific pre-start conflict.
 */
export function validateSingleNodeRemoteRollbackStart(status, source, target) {
  proveInstalledRelease(status, source, target, null, 'await-start');
  const { activeState } = status.systemd;
  const expectedHealth =
    activeState === 'failed'
      ? 'failed'
      : activeState === 'activating' ||
          (activeState === 'active' && status.runtime?.status === 'STARTING')
        ? 'starting'
        : activeState === 'inactive' && status.runtime === null
          ? 'stopped'
          : 'degraded';
  const missingLifecycle = activeState !== 'active' && status.runtime === null;
  if (
    status.retainedTransition?.awaitingStart !== true ||
    status.desiredConvergence.disposition !==
      (missingLifecycle ? 'authorized' : 'conflict') ||
    (activeState !== 'active' &&
      status.runtime !== null &&
      status.runtime.absentResidentOwner !== true) ||
    status.health !== expectedHealth ||
    status.admission?.state !== 'OPEN' ||
    status.admission.revisionId !== null ||
    status.admission.drain !== null ||
    status.systemd.needDaemonReload !== false ||
    status.systemd.dropInPaths !== ''
  )
    throw new Error('Cannot verify the retained rollback startup window.');
}

/**
 * Reject systemd states that contradict their reported PID or cannot belong
 * to Wharfie's Type=exec service unit.
 * @param {Record<string, any>} systemd - Parsed systemd status.
 * @returns {boolean} - Whether activeState, subState, and mainPid are consistent.
 */
function hasConsistentDrainSystemdState(systemd) {
  if (!Number.isSafeInteger(systemd.mainPid) || systemd.mainPid < 0) {
    return false;
  }
  switch (systemd.activeState) {
    case 'inactive':
      return systemd.subState === 'dead' && systemd.mainPid === 0;
    case 'failed':
      return systemd.subState === 'failed' && systemd.mainPid === 0;
    case 'active':
      return systemd.subState === 'running' && systemd.mainPid > 0;
    case 'activating':
      if (['auto-restart', 'auto-restart-queued'].includes(systemd.subState)) {
        return systemd.mainPid === 0;
      }
      return ['start-pre', 'start', 'start-post'].includes(systemd.subState);
    case 'deactivating':
      return [
        'stop',
        'stop-watchdog',
        'stop-sigterm',
        'stop-sigkill',
        'stop-post',
        'final-watchdog',
        'final-sigterm',
        'final-sigkill',
        'cleaning',
      ].includes(systemd.subState);
    case 'reloading':
      return ['reload', 'reload-signal', 'reload-notify'].includes(
        systemd.subState,
      );
    default:
      return false;
  }
}

/**
 * Reject contradictory durable runtime and session-probe fields.
 * @param {Record<string, any>} runtime - Redacted runtime observation.
 * @returns {boolean} - Whether status, ownerKind, session, and processId agree.
 */
function hasConsistentDrainRuntimeState(runtime) {
  if (
    !['STARTING', 'READY', 'STOPPING', 'STOPPED'].includes(runtime.status) ||
    !['active', 'absent', 'manual', 'unknown'].includes(runtime.session)
  ) {
    return false;
  }
  if (
    runtime.ownerKind !== undefined &&
    runtime.ownerKind !== 'resident' &&
    runtime.ownerKind !== 'manual'
  ) {
    return false;
  }
  if ((runtime.ownerKind === 'manual') !== (runtime.session === 'manual')) {
    return false;
  }
  if (runtime.absentManualOwner !== undefined && runtime.ownerKind !== 'manual')
    return false;
  if (
    runtime.processId !== undefined &&
    (runtime.session !== 'active' ||
      !Number.isSafeInteger(runtime.processId) ||
      runtime.processId < 1)
  ) {
    return false;
  }
  return true;
}

/**
 * Pin the exact prospective change before asking the guest to pause.
 * @param {Record<string,any>} status - Observation using the committed wrapper.
 * @param {Readonly<Record<string,any>>} desired - Committed desired state.
 * @param {import('../service/systemd/systemd-drain-fence.js').Release} target - Requested peer.
 * @returns {import('../service/systemd/systemd-drain-fence.js').DrainFence} - Initial OPEN proof.
 */
export function prepareRemoteDrainFence(status, desired, target) {
  if (status.admission?.state !== 'OPEN')
    throw new Error(
      'Drain requires open admission without an independent pause.',
    );
  if (!status.drainGeneration)
    throw new Error(
      'The installed source lacks drain generation support. Update once without --drain.',
    );
  const source = drainRelease(desired.artifact);
  const fence = validateDrainFence({
    admissionVersion: status.admission.version,
    transitionId: nextDrainId(
      status.appId,
      status.drainGeneration,
      source,
      target,
    ),
  });
  validateSingleNodeRemoteDrainSource(
    status,
    desired,
    { artifact: target },
    { ...fence, source, target },
  );
  return fence;
}

/**
 * Verify that the pinned release is still the exact drain source. Death is
 * a separate proof. A legacy request can only identify a CLOSED transition.
 * @param {Record<string, any>} status - Status from the source's executable, with `--retained-transition`.
 * @param {Readonly<Record<string, any>>} source - Committed release.
 * @param {Readonly<Record<string, any>>} target - Pending `--drain` update target.
 * @param {import('../service/systemd/systemd-drain-fence.js').TakeoverGuard} [guard] - Journal fence or an exact CLOSED-only takeover guard. Absent for legacy inspection.
 * @returns {{appId: string, unit: string, activeArtifactId: string, activeRevisionId: string}} - Exact draining source projection.
 */
export function validateSingleNodeRemoteDrainSource(
  status,
  source,
  target,
  guard,
) {
  if (
    guard &&
    (!isDesiredRelease(guard.source, source) ||
      !isDesiredRelease(guard.target, target))
  )
    throw new Error('Conflicting drain guard releases.');
  const state = guard ? identifyDrain(status, guard) : 'closed';
  if (
    guard?.closedVersion !== undefined &&
    (state !== 'closed' ||
      status.activation?.phase !== 'QUIESCING' ||
      status.admission?.version !== guard.closedVersion)
  )
    throw new Error('The legacy closed drain changed before takeover.');
  if (state === 'unstarted' || state === 'retired' || state === 'reopened') {
    const identity = proveInstalledRelease(status, source, source, null);
    if (
      !hasConsistentDrainSystemdState(status.systemd) ||
      !hasConsistentDrainRuntimeState(status.runtime) ||
      status.desiredConvergence.disposition === 'unknown' ||
      (isSingleNodeRemoteResidentStopped(status) && status.health === 'healthy')
    )
      throw new Error('Inconclusive pending drain source.');
    return identity;
  }
  const settledSource =
    state === 'retained-closed' || state === 'restored-closed';
  const restoring = state === 'restoring-closed';
  if (state !== 'closed' && !settledSource && !restoring)
    throw new Error(
      'Coordinator recovery requires the exact managed drain source.',
    );
  const identity = proveInstalledRelease(
    status,
    source,
    source,
    settledSource ? null : restoring ? source : target,
    undefined,
    restoring
      ? 'ACTIVATING'
      : guard && status.activation?.phase === 'QUIESCENT'
        ? 'QUIESCENT'
        : 'QUIESCING',
  );
  const { admission, retainedTransition } = status;
  if (
    status.health !== 'degraded' ||
    (isSingleNodeRemoteResidentStopped(status) &&
      status.drainGeneration?.residentHealth === 'healthy') ||
    !hasConsistentDrainSystemdState(status.systemd) ||
    !hasConsistentDrainRuntimeState(status.runtime) ||
    !isObject(admission) ||
    admission.state !== 'CLOSED' ||
    !Number.isSafeInteger(admission.version) ||
    admission.version < 1 ||
    admission.revisionId !== source.artifact.revisionId ||
    !isObject(admission.drain) ||
    !isDesiredRelease(admission.drain.target, target) ||
    !isObject(retainedTransition) ||
    (!settledSource &&
      (retainedTransition.next !== null ||
        retainedTransition.pending !== admission.drain.transitionId ||
        retainedTransition.last === admission.drain.transitionId)) ||
    status.desiredConvergence.disposition !== 'conflict'
  ) {
    throw new Error(
      'Remote service status did not prove the exact pending managed drain.',
    );
  }
  assertLocalApplicationActivationTransitionId(
    admission.drain.transitionId,
    'remote drain transition',
  );
  return identity;
}

/**
 * Whether an identity-checked status proves that no resident is running.
 * systemd retries a killed resident every few seconds, so an observation made
 * during an attempt is not proof. Absent or unknown evidence is not either.
 * @param {Record<string, any>} status - Status with proven release identity.
 * @returns {boolean} - Whether systemd has no process and no session answers.
 */
export function isSingleNodeRemoteResidentStopped({
  systemd,
  runtime,
  activation,
  admission,
}) {
  // The stopped A lifecycle and a later manual ownership row describe
  // different sessions. Only the exact managed stop barrier admits this
  // exception; the guest must re-probe the claim under exclusive access.
  if (runtime?.ownerKind === 'manual')
    return (
      activation?.phase === 'QUIESCENT' &&
      activation.action === 'update' &&
      admission?.state === 'CLOSED' &&
      admission.drain != null &&
      systemd?.activeState === 'inactive' &&
      systemd.subState === 'dead' &&
      systemd.mainPid === 0 &&
      runtime.status === 'STOPPED' &&
      runtime.currentOwner === false &&
      runtime.session === 'manual' &&
      runtime.processId === undefined &&
      Number.isSafeInteger(runtime.ownerGeneration) &&
      runtime.ownerGeneration > 0 &&
      typeof runtime.absentManualOwner === 'string' &&
      /^wdmo_[A-Za-z0-9_-]{43}$/.test(runtime.absentManualOwner)
    );
  return (
    isObject(systemd) &&
    isObject(runtime) &&
    systemd.mainPid === 0 &&
    ((systemd.activeState === 'inactive' && systemd.subState === 'dead') ||
      (systemd.activeState === 'failed' && systemd.subState === 'failed') ||
      (systemd.activeState === 'activating' &&
        ['auto-restart', 'auto-restart-queued'].includes(systemd.subState))) &&
    runtime.session === 'absent' &&
    ['STARTING', 'READY', 'STOPPING', 'STOPPED'].includes(runtime.status) &&
    (runtime.ownerKind === undefined || runtime.ownerKind === 'resident') &&
    runtime.processId === undefined
  );
}

/**
 * @param {Record<string, any>} status - Decoded service status.
 * @param {Readonly<Record<string, any>>} desired - Exact desired state.
 * @param {Readonly<Record<string, any>>} [invocation] - Verified wrapper used to inspect the selected release.
 * @returns {{appId: string, unit: string, health: 'healthy', activeArtifactId: string, activeRevisionId: string}} - Safe healthy status projection.
 */
export function validateSingleNodeRemoteServiceStatus(
  status,
  desired,
  invocation = desired,
) {
  const identity = validateSingleNodeRemoteServiceIdentity(
    status,
    desired,
    invocation,
  );
  if (
    status.desiredConvergence.disposition !== 'authorized' ||
    status.desiredConvergence.basis !== 'durable-active' ||
    status.health !== 'healthy' ||
    !hasReadyResident(status)
  ) {
    throw new Error(
      'Remote service status did not prove the exact desired artifact durably healthy.',
    );
  }
  return Object.freeze({
    ...identity,
    health: /** @type {const} */ ('healthy'),
  });
}

/**
 * @param {Record<string,any>} status - Identity-checked service status.
 * @returns {boolean} - Running resident holding this selection.
 */
function hasReadyResident(status) {
  return (
    status.systemd.activeState === 'active' &&
    status.systemd.subState === 'running' &&
    status.systemd.result === 'success' &&
    status.runtime.status === 'READY' &&
    status.runtime.session === 'active' &&
    status.runtime.currentOwner === true
  );
}

/**
 * A manual pause can mask a healthy resident, and a manual resume can
 * supersede a lost reply. In both cases require the actual owner and PID.
 * @param {Record<string, any>} status - Identity-checked source status.
 */
function assertSupersededSourceHealthy(status) {
  if (
    status.drainGeneration.residentHealth !== 'healthy' ||
    !hasReadyResident(status) ||
    status.runtime.ownerKind !== 'resident' ||
    !hasConsistentDrainSystemdState(status.systemd) ||
    status.runtime.processId !== status.systemd.mainPid
  )
    throw new Error('Independent admission did not prove a healthy source.');
}

/**
 * @param {Buffer} output - sha256sum output.
 * @param {string} path - Exact hashed remote path.
 * @param {string} expectedHex - Expected lowercase hex SHA-256.
 * @returns {void}
 */
export function assertRemoteDigest(output, path, expectedHex) {
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(output);
  } catch {
    throw new Error('Remote artifact SHA-256 evidence was invalid.');
  }
  if (text !== `${expectedHex}  ${path}\n`) {
    throw new Error(
      'Remote artifact SHA-256 does not match the exact local artifact.',
    );
  }
}

/**
 * @template T
 * @param {T} value - JSON value.
 * @returns {T} - Deeply frozen value.
 */
function deepFreeze(value) {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) {
    return value;
  }
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

/**
 * Preserve both an activation failure and a held-descriptor close failure.
 * @template T
 * @param {unknown} source - Acquired held artifact source.
 * @param {(source: Record<string, any>) => Promise<T>} operation - Entire post-open operation.
 * @returns {Promise<T>} - Operation result after guaranteed close.
 */
async function withClosedArtifactSource(source, operation) {
  if (source === null || typeof source !== 'object' || Array.isArray(source)) {
    throw new TypeError(
      'singleNodeRemoteActivator artifact source must provide close().',
    );
  }
  const artifactSource = /** @type {Record<string, any>} */ (source);
  if (typeof artifactSource.close !== 'function') {
    throw new TypeError(
      'singleNodeRemoteActivator artifact source must provide close().',
    );
  }
  const close = artifactSource.close.bind(artifactSource);
  let operationFailed = false;
  /** @type {unknown} */
  let operationError;
  /** @type {T|undefined} */
  let result;
  try {
    result = await operation(artifactSource);
  } catch (error) {
    operationFailed = true;
    operationError = error;
  }
  let closeFailed = false;
  /** @type {unknown} */
  let closeError;
  try {
    await close();
  } catch (error) {
    closeFailed = true;
    closeError = error;
  }
  if (operationFailed && closeFailed) {
    throw new AggregateError(
      [operationError, closeError],
      'Single-node remote activation and artifact source cleanup both failed.',
    );
  }
  if (operationFailed) throw operationError;
  if (closeFailed) throw closeError;
  return /** @type {T} */ (result);
}

/**
 * @param {unknown} value - Candidate evidence authority.
 * @returns {Readonly<Record<string, any>>} - Exact independently validated authority.
 */
function validateEvidenceContext(value) {
  const input = snapshotExactObject(
    value,
    EVIDENCE_CONTEXT_KEYS,
    'singleNodeRemoteActivationEvidence context',
  );
  const desired = validateSingleNodeDeploymentDesired(
    input.desired,
    'singleNodeRemoteActivationEvidence context.desired',
  );
  assertSingleNodeDeploymentIncarnationId(
    input.incarnationId,
    'singleNodeRemoteActivationEvidence context.incarnationId',
  );
  return Object.freeze({
    desired,
    incarnationId: input.incarnationId,
    providerAddress: providerAddressValue(
      input.providerAddress,
      'singleNodeRemoteActivationEvidence context.providerAddress',
    ),
    sshHostKeyFingerprint: sshFingerprintValue(
      input.sshHostKeyFingerprint,
      'singleNodeRemoteActivationEvidence context.sshHostKeyFingerprint',
    ),
    sshPublicKeyFingerprint: sshFingerprintValue(
      input.sshPublicKeyFingerprint,
      'singleNodeRemoteActivationEvidence context.sshPublicKeyFingerprint',
    ),
  });
}

/**
 * Validate one complete credential-free activation proof against its exact
 * desired state, incarnation, provider endpoint, host key, and bootstrap key.
 * The returned document is an independent canonical frozen clone suitable for
 * direct journal persistence.
 * @param {unknown} value - Candidate serialized activation evidence.
 * @param {{desired: unknown, incarnationId: string, providerAddress: string, sshHostKeyFingerprint: string, sshPublicKeyFingerprint: string}} contextValue - Exact durable authority.
 * @returns {Readonly<Record<string, any>>} - Canonical journal-safe evidence.
 */
export function validateSingleNodeRemoteActivationEvidence(
  value,
  contextValue,
) {
  const context = validateEvidenceContext(contextValue);
  const cloned = cloneBoundedJsonObject(
    value,
    SINGLE_NODE_REMOTE_ACTIVATION_EVIDENCE_MAX_BYTES,
    'singleNodeRemoteActivationEvidence',
  );
  const document = snapshotExactObject(
    cloned,
    EVIDENCE_DOCUMENT_KEYS,
    'singleNodeRemoteActivationEvidence',
  );
  assertDomainSeparatedSha256Id(
    document.activationEvidenceId,
    SINGLE_NODE_REMOTE_ACTIVATION_EVIDENCE_ID_PREFIX,
    'singleNodeRemoteActivationEvidence.activationEvidenceId',
  );
  if (
    document.schemaVersion !==
      SINGLE_NODE_REMOTE_ACTIVATION_EVIDENCE_SCHEMA_VERSION ||
    document.kind !== SINGLE_NODE_REMOTE_ACTIVATION_EVIDENCE_KIND ||
    document.deploymentInstanceId !== context.desired.deploymentInstanceId ||
    document.incarnationId !== context.incarnationId ||
    document.desiredRevisionId !== context.desired.desiredRevisionId ||
    document.address !== context.providerAddress
  ) {
    throw new Error(
      'singleNodeRemoteActivationEvidence does not match its exact deployment authority.',
    );
  }

  const sshHostKey = snapshotExactObject(
    document.sshHostKey,
    EVIDENCE_SSH_HOST_KEY_KEYS,
    'singleNodeRemoteActivationEvidence.sshHostKey',
  );
  if (
    sshHostKey.algorithm !== 'ssh-ed25519' ||
    sshFingerprintValue(
      sshHostKey.fingerprint,
      'singleNodeRemoteActivationEvidence.sshHostKey.fingerprint',
    ) !== context.sshHostKeyFingerprint
  ) {
    throw new Error(
      'singleNodeRemoteActivationEvidence SSH host key does not match its exact authority.',
    );
  }

  const bootstrap = snapshotExactObject(
    document.bootstrap,
    EVIDENCE_BOOTSTRAP_KEYS,
    'singleNodeRemoteActivationEvidence.bootstrap',
  );
  if (
    bootstrap.contractVersion !== SINGLE_NODE_CLOUD_INIT_CONTRACT_VERSION ||
    sshFingerprintValue(
      bootstrap.sshPublicKeyFingerprint,
      'singleNodeRemoteActivationEvidence.bootstrap.sshPublicKeyFingerprint',
    ) !== context.sshPublicKeyFingerprint
  ) {
    throw new Error(
      'singleNodeRemoteActivationEvidence bootstrap key does not match its exact authority.',
    );
  }

  const artifact = snapshotExactObject(
    document.artifact,
    EVIDENCE_ARTIFACT_KEYS,
    'singleNodeRemoteActivationEvidence.artifact',
  );
  const expectedRemotePath = getSingleNodeRemoteArtifactPaths(
    context.desired,
    context.incarnationId,
  ).remoteArtifactPath;
  if (
    artifact.artifactId !== context.desired.artifact.artifactId ||
    artifact.revisionId !== context.desired.artifact.revisionId ||
    !sameJson(artifact.byteDigest, context.desired.artifact.byteDigest) ||
    artifact.size !== context.desired.artifact.size ||
    artifact.remotePath !== expectedRemotePath
  ) {
    throw new Error(
      'singleNodeRemoteActivationEvidence artifact does not match the exact desired state.',
    );
  }

  const service = snapshotExactObject(
    document.service,
    EVIDENCE_SERVICE_KEYS,
    'singleNodeRemoteActivationEvidence.service',
  );
  const expectedUnit = `wharfie-${context.desired.intent.appId}.service`;
  if (
    service.appId !== context.desired.intent.appId ||
    service.unit !== expectedUnit ||
    service.health !== 'healthy' ||
    service.activeArtifactId !== context.desired.artifact.artifactId ||
    service.activeRevisionId !== context.desired.artifact.revisionId
  ) {
    throw new Error(
      'singleNodeRemoteActivationEvidence service does not match the exact desired state.',
    );
  }

  const payload = sortCanonicalJsonValue({
    schemaVersion: SINGLE_NODE_REMOTE_ACTIVATION_EVIDENCE_SCHEMA_VERSION,
    kind: SINGLE_NODE_REMOTE_ACTIVATION_EVIDENCE_KIND,
    deploymentInstanceId: context.desired.deploymentInstanceId,
    incarnationId: context.incarnationId,
    desiredRevisionId: context.desired.desiredRevisionId,
    address: context.providerAddress,
    sshHostKey: {
      algorithm: 'ssh-ed25519',
      fingerprint: context.sshHostKeyFingerprint,
    },
    bootstrap: {
      contractVersion: SINGLE_NODE_CLOUD_INIT_CONTRACT_VERSION,
      sshPublicKeyFingerprint: context.sshPublicKeyFingerprint,
    },
    artifact: {
      artifactId: context.desired.artifact.artifactId,
      revisionId: context.desired.artifact.revisionId,
      byteDigest: context.desired.artifact.byteDigest,
      size: context.desired.artifact.size,
      remotePath: expectedRemotePath,
    },
    service: {
      appId: context.desired.intent.appId,
      unit: expectedUnit,
      health: 'healthy',
      activeArtifactId: context.desired.artifact.artifactId,
      activeRevisionId: context.desired.artifact.revisionId,
    },
  });
  assertManifestIsSecretFree(payload, 'singleNodeRemoteActivationEvidence');
  const expectedId = createCanonicalJsonSha256Id({
    domain: SINGLE_NODE_REMOTE_ACTIVATION_EVIDENCE_ID_DOMAIN,
    prefix: SINGLE_NODE_REMOTE_ACTIVATION_EVIDENCE_ID_PREFIX,
    value: payload,
    valuePath: 'singleNodeRemoteActivationEvidence',
  });
  if (document.activationEvidenceId !== expectedId) {
    throw new Error(
      'singleNodeRemoteActivationEvidence.activationEvidenceId does not match its canonical evidence.',
    );
  }
  const normalized = sortCanonicalJsonValue({
    ...payload,
    activationEvidenceId: expectedId,
  });
  if (
    Buffer.byteLength(JSON.stringify(normalized), 'utf8') >
    SINGLE_NODE_REMOTE_ACTIVATION_EVIDENCE_MAX_BYTES
  ) {
    throw new RangeError(
      `singleNodeRemoteActivationEvidence must not exceed ${SINGLE_NODE_REMOTE_ACTIVATION_EVIDENCE_MAX_BYTES} UTF-8 bytes.`,
    );
  }
  return deepFreeze(normalized);
}

/**
 * @param {Readonly<Record<string, any>>} input - Exact activation input.
 * @param {Readonly<Record<string, any>>} hostKey - Enrolled host-key evidence.
 * @param {string} remoteArtifactPath - Exact installed artifact path.
 * @param {Readonly<Record<string, any>>} service - Exact service projection.
 * @returns {Readonly<Record<string, any>>} - Content-addressed journal-safe evidence.
 */
function createActivationEvidence(input, hostKey, remoteArtifactPath, service) {
  const payload = sortCanonicalJsonValue({
    schemaVersion: SINGLE_NODE_REMOTE_ACTIVATION_EVIDENCE_SCHEMA_VERSION,
    kind: SINGLE_NODE_REMOTE_ACTIVATION_EVIDENCE_KIND,
    deploymentInstanceId: input.desired.deploymentInstanceId,
    incarnationId: input.incarnationId,
    desiredRevisionId: input.desired.desiredRevisionId,
    address: input.providerAddress,
    sshHostKey: {
      algorithm: 'ssh-ed25519',
      fingerprint: hostKey.fingerprint,
    },
    bootstrap: {
      contractVersion: SINGLE_NODE_CLOUD_INIT_CONTRACT_VERSION,
      sshPublicKeyFingerprint: input.sshIdentity.publicKeyFingerprint,
    },
    artifact: {
      artifactId: input.desired.artifact.artifactId,
      revisionId: input.desired.artifact.revisionId,
      byteDigest: input.desired.artifact.byteDigest,
      size: input.desired.artifact.size,
      remotePath: remoteArtifactPath,
    },
    service,
  });
  const activationEvidenceId = createCanonicalJsonSha256Id({
    domain: SINGLE_NODE_REMOTE_ACTIVATION_EVIDENCE_ID_DOMAIN,
    prefix: SINGLE_NODE_REMOTE_ACTIVATION_EVIDENCE_ID_PREFIX,
    value: payload,
    valuePath: 'singleNodeRemoteActivationEvidence',
  });
  return validateSingleNodeRemoteActivationEvidence(
    { ...payload, activationEvidenceId },
    {
      desired: input.desired,
      incarnationId: input.incarnationId,
      providerAddress: input.providerAddress,
      sshHostKeyFingerprint: hostKey.fingerprint,
      sshPublicKeyFingerprint: input.sshIdentity.publicKeyFingerprint,
    },
  );
}

/**
 * Create the provider-neutral SSH activation boundary. The caller must supply
 * an address just read back from the exact provider-owned server.
 * @param {{runProcess: {run(options: unknown): Promise<import('../host/bounded-process.js').BoundedProcessOutcome>}, ensureHostKey?: typeof ensureDeploymentSshHostKey, createTransport?: typeof createDeploymentOpenSshTransport, openArtifactSource?: typeof openHeldArtifactSource, sleep?: (milliseconds: number) => Promise<unknown>}} options - Process authority and optional deterministic seams.
 * @returns {{activate(value: unknown): Promise<Readonly<Record<string, any>>>}} - Exact remote activation operation.
 */
export function createSingleNodeRemoteActivator(options) {
  if (
    options === null ||
    typeof options !== 'object' ||
    Array.isArray(options)
  ) {
    throw new TypeError('singleNodeRemoteActivator options must be an object.');
  }
  for (const key of Reflect.ownKeys(options)) {
    if (typeof key !== 'string' || !FACTORY_KEYS.has(key)) {
      throw new TypeError(
        'singleNodeRemoteActivator options contain unsupported fields.',
      );
    }
  }
  if (
    options.runProcess === null ||
    typeof options.runProcess !== 'object' ||
    typeof options.runProcess.run !== 'function'
  ) {
    throw new TypeError(
      'singleNodeRemoteActivator.runProcess must provide run().',
    );
  }
  const runProcess = options.runProcess;
  const ensureHostKey = options.ensureHostKey || ensureDeploymentSshHostKey;
  const createTransport =
    options.createTransport || createDeploymentOpenSshTransport;
  const openArtifactSource =
    options.openArtifactSource || openHeldArtifactSource;
  const sleep =
    options.sleep ||
    (async (milliseconds) => {
      await sleepWithTimer(milliseconds);
    });
  for (const [name, dependency] of [
    ['ensureHostKey', ensureHostKey],
    ['createTransport', createTransport],
    ['openArtifactSource', openArtifactSource],
    ['sleep', sleep],
  ]) {
    if (typeof dependency !== 'function') {
      throw new TypeError(
        `singleNodeRemoteActivator.${name} must be a function.`,
      );
    }
  }

  /**
   * @param {(attempt: number) => Promise<any>} operation - Retriable operation.
   * @param {string} failureMessage - Safe terminal failure.
   * @returns {Promise<any>} - First successful result.
   */
  async function retryReadiness(operation, failureMessage) {
    for (
      let attempt = 1;
      attempt <= SINGLE_NODE_REMOTE_ACTIVATION_MAX_READINESS_ATTEMPTS;
      attempt += 1
    ) {
      try {
        const result = await operation(attempt);
        if (result !== undefined) return result;
      } catch {
        // Endpoint creation, cloud-init, and sshd startup are expected to race.
      }
      if (attempt < SINGLE_NODE_REMOTE_ACTIVATION_MAX_READINESS_ATTEMPTS) {
        try {
          await sleep(SINGLE_NODE_REMOTE_ACTIVATION_RETRY_DELAY_MILLISECONDS);
        } catch {
          throw new Error(failureMessage);
        }
      }
    }
    throw new Error(failureMessage);
  }

  return Object.freeze({
    /**
     * Enroll the exact host, prove bootstrap identity, install exact bytes,
     * and converge the packaged durable service.
     * @param {unknown} value - Exact activation request.
     * @returns {Promise<Readonly<Record<string, any>>>} - Credential-free durable evidence.
     */
    async activate(value) {
      const input = validateActivationInput(value);
      const hostKey = await retryReadiness(async () => {
        const evidence = await ensureHostKey({
          address: input.providerAddress,
          knownHostsPath: input.sshIdentity.knownHostsPath,
          runProcess,
        });
        if (
          !isObject(evidence) ||
          evidence.address !== input.providerAddress ||
          evidence.algorithm !== 'ssh-ed25519' ||
          sshFingerprintValue(
            evidence.fingerprint,
            'singleNodeRemoteActivator SSH host-key fingerprint',
          ) !== evidence.fingerprint
        ) {
          throw new Error('invalid host-key evidence');
        }
        return evidence;
      }, 'Single-node SSH host key could not be established before the bounded deadline.');
      const transport = createTransport({
        address: input.providerAddress,
        privateKeyPath: input.sshIdentity.privateKeyPath,
        knownHostsPath: input.sshIdentity.knownHostsPath,
        runProcess,
      });
      if (
        transport === null ||
        typeof transport !== 'object' ||
        typeof transport.runRemoteArgv !== 'function'
      ) {
        throw new TypeError(
          'singleNodeRemoteActivator transport must provide runRemoteArgv().',
        );
      }
      const runRemoteArgv = transport.runRemoteArgv.bind(transport);

      await retryReadiness(async () => {
        const outcome = await runRemoteArgv({
          argv: ['/usr/bin/test', '-f', SINGLE_NODE_BOOTSTRAP_COMPLETE_PATH],
          stdin: null,
          timeoutMilliseconds: 20_000,
          maximumStdoutBytes: 0,
          maximumStderrBytes: 8 * 1024,
        });
        return succeeded(outcome) ? true : undefined;
      }, 'Single-node bootstrap did not become ready before the bounded deadline.');

      const identityOutcome = await runRemoteArgv({
        argv: ['/usr/bin/cat', '--', SINGLE_NODE_BOOTSTRAP_IDENTITY_PATH],
        stdin: null,
        timeoutMilliseconds: 20_000,
        maximumStdoutBytes: MAX_BOOTSTRAP_IDENTITY_BYTES,
        maximumStderrBytes: 8 * 1024,
      });
      if (!succeeded(identityOutcome)) {
        throw new Error('Remote bootstrap identity could not be read.');
      }
      assertBootstrapIdentity(
        decodeJsonObject(
          /** @type {Record<string, any>} */ (identityOutcome).stdout,
          MAX_BOOTSTRAP_IDENTITY_BYTES,
          'remote bootstrap identity',
        ),
        expectedBootstrapIdentity(input),
      );

      const source = Object.hasOwn(input, 'artifactSource')
        ? input.artifactSource
        : await openArtifactSource(input.artifactPath);
      return await withClosedArtifactSource(source, async (artifactSource) => {
        if (
          typeof artifactSource.createReadStream !== 'function' ||
          typeof artifactSource.verifyUnchanged !== 'function'
        ) {
          throw new Error(
            'Local artifact source does not provide exact held-byte operations.',
          );
        }
        const sourceObservation = artifactSource.observation;
        if (
          !sameJson(sourceObservation, {
            artifactId: input.desired.artifact.artifactId,
            byteDigest: input.desired.artifact.byteDigest,
            size: input.desired.artifact.size,
          })
        ) {
          throw new Error(
            'Local artifact source does not match the exact desired artifact.',
          );
        }
        const {
          artifactRoot,
          artifactDirectory,
          remoteArtifactPath,
          temporaryPath,
        } = getSingleNodeRemoteArtifactPaths(
          input.desired,
          input.incarnationId,
        );

        /**
         * @param {string[]} argv - Exact remote argv.
         * @param {Buffer|import('node:stream').Readable|null} stdin - Optional input.
         * @param {number} timeoutMilliseconds - Finite duration.
         * @param {number} maximumStdoutBytes - Bounded stdout.
         * @param {string} failureMessage - Safe failure.
         * @param {(outcome?: Record<string, any>) => Error} [failure] - Decode a bounded application refusal.
         * @returns {Promise<Record<string, any>>} - Successful outcome.
         */
        async function runRequired(
          argv,
          stdin,
          timeoutMilliseconds,
          maximumStdoutBytes,
          failureMessage,
          failure,
        ) {
          let outcome;
          try {
            outcome = await runRemoteArgv({
              argv,
              stdin,
              timeoutMilliseconds,
              maximumStdoutBytes,
              maximumStderrBytes: 16 * 1024,
            });
          } catch (error) {
            throw failure ? failure() : error;
          }
          if (!succeeded(outcome))
            throw failure
              ? failure(/** @type {Record<string, any>} */ (outcome))
              : new Error(failureMessage);
          return /** @type {Record<string, any>} */ (outcome);
        }

        /**
         * List and strictly validate every immediate artifact-root entry.
         * @returns {Promise<readonly string[]>} - Sorted artifact directory IDs.
         */
        async function listArtifactDirectories() {
          const result = await runRequired(
            [
              '/usr/bin/find',
              artifactRoot,
              '-mindepth',
              '1',
              '-maxdepth',
              '1',
              '-printf',
              '%f\\0%y\\0',
            ],
            null,
            30_000,
            SINGLE_NODE_REMOTE_ARTIFACT_ROOT_MAX_BYTES,
            'Remote artifact-root entries could not be listed safely.',
          );
          return decodeRemoteArtifactRootEntries(result.stdout);
        }

        /**
         * Inspect the exact final path without following a symlink or treating
         * an inspection failure as a cache miss.
         * @returns {Promise<boolean>} - Whether exact immutable metadata exists.
         */
        async function inspectRemoteArtifactEntry() {
          const result = await runRequired(
            [
              '/usr/bin/find',
              artifactDirectory,
              '-mindepth',
              '1',
              '-maxdepth',
              '1',
              '-name',
              'app-sea',
              '-printf',
              '%f\\0%y\\0%s\\0%m\\0%U\\0%n\\0',
            ],
            null,
            30_000,
            MAX_REMOTE_ARTIFACT_ENTRY_BYTES,
            'Remote artifact entry could not be inspected safely.',
          );
          return decodeRemoteArtifactEntry(
            result.stdout,
            input.desired.artifact.size,
          );
        }

        const expectedHex = Buffer.from(
          input.desired.artifact.byteDigest.value,
          'base64url',
        ).toString('hex');

        /**
         * Re-prove the bytes and executability of metadata already inspected
         * as one exact regular file.
         * @returns {Promise<void>}
         */
        async function verifyRemoteArtifactBytes() {
          const digest = await runRequired(
            ['/usr/bin/sha256sum', '--', remoteArtifactPath],
            null,
            30_000,
            4 * 1024,
            'Remote content-addressed artifact SHA-256 could not be read.',
          );
          assertRemoteDigest(
            outputBytes(
              digest.stdout,
              'remote content-addressed artifact SHA-256',
            ),
            remoteArtifactPath,
            expectedHex,
          );
          await runRequired(
            ['/usr/bin/test', '-x', remoteArtifactPath],
            null,
            20_000,
            0,
            'Remote content-addressed artifact is not executable.',
          );
        }

        /**
         * Require and fully verify one already-published artifact.
         * @returns {Promise<void>}
         */
        async function requireRemoteArtifact() {
          if (!(await inspectRemoteArtifactEntry())) {
            throw new Error(
              'Published remote content-addressed artifact is absent.',
            );
          }
          await verifyRemoteArtifactBytes();
        }

        /**
         * Enforce the exact journal-derived wrapper retention set only after
         * the target service has proved healthy. Each deletion is a fixed
         * argv over a validated content-addressed directory and is retry-safe.
         * @returns {Promise<void>}
         */
        async function enforceArtifactRetention() {
          const before = await listArtifactDirectories();
          for (const retainedArtifactId of input.retainedArtifactIds) {
            if (!before.includes(retainedArtifactId)) {
              throw new Error(
                'Remote artifact-root is missing a retained artifact directory.',
              );
            }
          }
          const retained = new Set(input.retainedArtifactIds);
          for (const artifactId of before) {
            if (retained.has(artifactId)) continue;
            await runRequired(
              [
                '/usr/bin/rm',
                '-rf',
                '--',
                posix.join(artifactRoot, artifactId),
              ],
              null,
              30_000,
              0,
              'Stale remote artifact directory could not be removed.',
            );
          }
          const after = await listArtifactDirectories();
          if (
            after.length !== input.retainedArtifactIds.length ||
            after.some(
              (artifactId, index) =>
                artifactId !== input.retainedArtifactIds[index],
            )
          ) {
            throw new Error(
              'Remote artifact-root did not converge to exact retained artifacts.',
            );
          }
        }

        try {
          await runRequired(
            ['/usr/bin/install', '-d', '-m', '0700', artifactDirectory],
            null,
            30_000,
            0,
            'Remote artifact directory could not be prepared.',
          );
          await runRequired(
            ['/usr/bin/rm', '-f', '--', temporaryPath],
            null,
            30_000,
            0,
            'Stale remote temporary artifact could not be removed.',
          );
          if (await inspectRemoteArtifactEntry()) {
            await verifyRemoteArtifactBytes();
          } else {
            const uploadStream = artifactSource.createReadStream();
            await runRequired(
              [
                '/usr/bin/dd',
                `of=${temporaryPath}`,
                'bs=65536',
                'status=none',
                'conv=excl,fsync',
              ],
              uploadStream,
              10 * 60 * 1000,
              0,
              'Remote artifact upload did not complete exactly.',
            );
            const verified = await artifactSource.verifyUnchanged();
            if (!sameJson(verified, sourceObservation)) {
              throw new Error(
                'Local artifact bytes changed while they were uploaded.',
              );
            }
            const temporaryDigest = await runRequired(
              ['/usr/bin/sha256sum', '--', temporaryPath],
              null,
              30_000,
              4 * 1024,
              'Remote temporary artifact SHA-256 could not be read.',
            );
            assertRemoteDigest(
              outputBytes(
                temporaryDigest.stdout,
                'remote temporary artifact SHA-256',
              ),
              temporaryPath,
              expectedHex,
            );
            await runRequired(
              ['/usr/bin/chmod', '0500', temporaryPath],
              null,
              30_000,
              0,
              'Remote temporary artifact could not be made executable.',
            );

            await runRemoteArgv({
              argv: ['/usr/bin/ln', '--', temporaryPath, remoteArtifactPath],
              stdin: null,
              timeoutMilliseconds: 30_000,
              maximumStdoutBytes: 0,
              maximumStderrBytes: 16 * 1024,
            });
            await runRequired(
              ['/usr/bin/rm', '-f', '--', temporaryPath],
              null,
              30_000,
              0,
              'Remote temporary artifact could not be removed.',
            );
            // The final path is the sole authority after an ambiguous link
            // result. Removing our temp first also proves one-link immutability.
            await requireRemoteArtifact();
          }

          const drain = input.drainFromArtifactId !== undefined;
          const guard = input.drainGuard;
          const readStatus = async () => {
            const statusOutcome = await runRequired(
              [
                remoteArtifactPath,
                'wharfie',
                'service',
                'status',
                ...(guard ? ['--retained-transition'] : []),
                '--json',
              ],
              null,
              2 * 60 * 1000,
              MAX_SERVICE_STATUS_BYTES,
              'Remote service status could not be read successfully.',
            );
            return decodeJsonObject(
              statusOutcome.stdout,
              MAX_SERVICE_STATUS_BYTES,
              'remote service status',
            );
          };
          const convergeOutcome = await runRequired(
            [
              remoteArtifactPath,
              'wharfie',
              'service',
              ...(drain
                ? [
                    'update',
                    '--drain',
                    '--drain-from',
                    input.drainFromArtifactId,
                    ...(input.drainGuard
                      ? ['--drain-guard', JSON.stringify(input.drainGuard)]
                      : []),
                  ]
                : ['converge']),
              '--json',
            ],
            null,
            10 * 60 * 1000,
            MAX_SERVICE_RESULT_BYTES,
            'Remote service convergence did not complete successfully.',
            drain
              ? (outcome) =>
                  drainFailure(
                    outcome,
                    input.desired.intent.appId,
                    input.drainFromArtifactId,
                    input.drainGuard,
                  )
              : undefined,
          ).catch(async (error) => {
            // A definitive refusal clears controller intent. Re-prove the
            // source through the verified wrapper before allowing that write.
            if (guard && error instanceof SingleNodeRemoteDrainRefusedError) {
              const observed = await readStatus();
              const source = {
                intent: input.desired.intent,
                artifact: guard.source,
              };
              const state = identifyDrain(observed, guard);
              if (error.independentAdmission === 'CLOSED') {
                validateSingleNodeRemoteServiceIdentity(
                  observed,
                  source,
                  input.desired,
                );
                if (
                  observed.health !== 'degraded' ||
                  observed.desiredConvergence.disposition !== 'conflict'
                )
                  throw new Error(
                    'Independent pause conflicts with service status.',
                  );
              } else
                validateSingleNodeRemoteServiceStatus(
                  observed,
                  source,
                  input.desired,
                );
              if (error.independentAdmission)
                assertSupersededSourceHealthy(observed);
              if (
                (error.independentAdmission
                  ? state !== 'superseded' ||
                    observed.admission.state !== error.independentAdmission
                  : !['retired', 'reopened'].includes(state) ||
                    observed.activation.lastOutcome !== 'source-retained') ||
                observed.admission.version !== error.admissionVersion
              )
                throw new Error(
                  'Remote refusal did not prove the guarded source.',
                );
            }
            throw error;
          });
          const convergeResult = decodeJsonObject(
            convergeOutcome.stdout,
            MAX_SERVICE_RESULT_BYTES,
            'remote service convergence',
          );
          assertConvergeResult(convergeResult, input.desired, drain);

          const observed = await readStatus();
          const service = validateSingleNodeRemoteServiceStatus(
            observed,
            input.desired,
          );
          if (input.drainGuard) {
            const settled = identifyDrain(observed, input.drainGuard);
            if (settled === 'superseded')
              assertSupersededSourceHealthy(observed);
            const keepingSource = isDesiredRelease(
              input.drainGuard.source,
              input.desired,
            );
            if (
              convergeResult.drainTransitionId !==
                input.drainGuard.transitionId ||
              convergeResult.admission.version !== observed.admission.version ||
              !(keepingSource
                ? ['retired', 'reopened', 'superseded'].includes(settled)
                : settled === 'selected')
            )
              throw new Error(
                'Remote drain did not settle the exact guarded transition.',
              );
          }
          await enforceArtifactRetention();
          return createActivationEvidence(
            input,
            hostKey,
            remoteArtifactPath,
            service,
          );
        } catch (error) {
          try {
            await runRemoteArgv({
              argv: ['/usr/bin/rm', '-f', '--', temporaryPath],
              stdin: null,
              timeoutMilliseconds: 30_000,
              maximumStdoutBytes: 0,
              maximumStderrBytes: 8 * 1024,
            });
          } catch {
            // The deterministic private temp name is pre-cleaned on retry.
          }
          throw error;
        }
      });
    },
  });
}

/**
 * Create the production remote activator with the bounded subprocess runner.
 * @returns {ReturnType<typeof createSingleNodeRemoteActivator>} - Production operation.
 */
export function createProductionSingleNodeRemoteActivator() {
  return createSingleNodeRemoteActivator({
    runProcess: createBoundedProcessRunner(),
  });
}

export default {
  SINGLE_NODE_REMOTE_ACTIVATION_EVIDENCE_ID_DOMAIN,
  SINGLE_NODE_REMOTE_ACTIVATION_EVIDENCE_ID_PREFIX,
  SINGLE_NODE_REMOTE_ACTIVATION_EVIDENCE_KIND,
  SINGLE_NODE_REMOTE_ACTIVATION_EVIDENCE_MAX_BYTES,
  SINGLE_NODE_REMOTE_ACTIVATION_EVIDENCE_SCHEMA_VERSION,
  SINGLE_NODE_REMOTE_ACTIVATION_MAX_READINESS_ATTEMPTS,
  SINGLE_NODE_REMOTE_ACTIVATION_RETRY_DELAY_MILLISECONDS,
  SINGLE_NODE_REMOTE_ARTIFACT_RETENTION_MAX_IDS,
  SINGLE_NODE_REMOTE_ARTIFACT_ROOT_MAX_BYTES,
  SINGLE_NODE_REMOTE_ARTIFACT_ROOT_MAX_ENTRIES,
  createProductionSingleNodeRemoteActivator,
  createSingleNodeRemoteActivator,
  getSingleNodeRemoteArtifactPaths,
  validateSingleNodeRemoteActivationEvidence,
  validateSingleNodeRemoteServiceStatus,
};

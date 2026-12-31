/* eslint-disable jsdoc/valid-types -- The current JSDoc parser does not understand object method signatures. */

import path from 'node:path';

import { assertLedgerOpaqueId } from '../ledger/records/record-key.js';
import { createBoundedProcessRunner } from '../host/bounded-process.js';
import { sortCanonicalJsonValue } from '../contracts/canonical-order.js';
import {
  DEPLOYMENT_OPENSSH_MAX_OUTPUT_BYTES,
  DEPLOYMENT_OPENSSH_MAX_REMOTE_ARGUMENTS,
  createDeploymentOpenSshTransport,
  encodePosixArgv,
} from './deployment-openssh-transport.js';
import { readDeploymentSshHostKey } from './deployment-ssh-host-key.js';
import { createDeploymentSshIdentityStore } from './deployment-ssh-identity.js';
import { cloneBoundedJsonObject } from '../contracts/json-value.js';
import {
  SINGLE_NODE_BOOTSTRAP_IDENTITY_PATH,
  createSingleNodeCloudInit,
} from './single-node-cloud-init.js';
import {
  getSingleNodeDeploymentCurrentRelease,
  getSingleNodeDeploymentReleaseTransition,
  validateSingleNodeDeploymentJournal,
} from './single-node-deployment-journal.js';
import {
  isSingleNodeRemoteResidentStopped,
  prepareRemoteDrainFence,
  validateSingleNodeRemoteDrainSource,
  validateSingleNodeRemoteServiceIdentity,
  validateSingleNodeRemoteServiceStatus,
} from './single-node-remote-activation.js';
import { inspectRetainedRollback } from './single-node-remote-rollback.js';
import {
  drainRelease,
  identifyDrain,
  validateTakeoverGuard,
} from '../service/systemd/systemd-drain-fence.js';
import {
  COORDINATOR_AUTHORITY_INSPECTION_MAX_BYTES,
  COORDINATOR_AUTHORITY_TAKEOVER_RECEIPT_MAX_BYTES,
  validateCoordinatorAuthorityInspectionDocument,
  validateCoordinatorAuthorityTakeoverReceipt,
} from '../operator/coordinator-authority-command.js';
import { renderTerminalSafeJson } from '../host/json/terminal-safe-json.js';

export const SINGLE_NODE_REMOTE_EXEC_TIMEOUT_MILLISECONDS = 10 * 60 * 1000;
export const SINGLE_NODE_REMOTE_EXEC_MAX_STDOUT_BYTES =
  DEPLOYMENT_OPENSSH_MAX_OUTPUT_BYTES;
export const SINGLE_NODE_REMOTE_EXEC_MAX_STDERR_BYTES =
  DEPLOYMENT_OPENSSH_MAX_OUTPUT_BYTES;

const MAX_BOOTSTRAP_IDENTITY_BYTES = 16 * 1024;
const MAX_SERVICE_STATUS_BYTES = 256 * 1024;
const INPUT_KEYS = new Set(['journal', 'dataRoot', 'argv']);
const COORDINATOR_INSPECT_KEYS = new Set(['journal', 'dataRoot']);
const ROLLBACK_OPTION_KEYS = new Set([
  ...COORDINATOR_INSPECT_KEYS,
  'verifyOnly',
]);
const COORDINATOR_TAKEOVER_KEYS = new Set([
  'journal',
  'dataRoot',
  'inspection',
  'coordinatorId',
  'requestId',
  'confirmAuthorityReplacement',
]);
const COORDINATOR_INSPECT_ARGV = Object.freeze([
  'wharfie',
  'coordinator',
  'inspect',
  '--json',
]);
const DEPENDENCY_KEYS = new Set([
  'readIdentity',
  'readHostKey',
  'createTransport',
]);
const SSH_IDENTITY_KEYS = new Set([
  'privateKeyPath',
  'publicKey',
  'publicKeyFingerprint',
  'knownHostsPath',
]);
const HOST_KEY_KEYS = new Set(['address', 'algorithm', 'fingerprint']);
const PROCESS_OUTCOME_KEYS = new Set([
  'status',
  'exitCode',
  'signal',
  'timedOut',
  'stdout',
  'stderr',
]);
const SSH_FINGERPRINT_PATTERN = /^SHA256:[A-Za-z0-9+/]{43}$/u;

/**
 * Snapshot one exact plain object without invoking accessors.
 * @param {unknown} value - Candidate object.
 * @param {Set<string>} expectedKeys - Exact fields.
 * @param {string} valuePath - Human-readable value path.
 * @returns {Record<string, any>} - Independent shallow snapshot.
 */
function snapshotExactObject(value, expectedKeys, valuePath) {
  if (
    value === null ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(value))
  ) {
    throw new TypeError(`${valuePath} must be one exact object.`);
  }
  const object = /** @type {Record<string, any>} */ (value);
  const keys = Reflect.ownKeys(object);
  if (
    keys.length !== expectedKeys.size ||
    keys.some(
      (key) =>
        typeof key !== 'string' ||
        !expectedKeys.has(/** @type {string} */ (key)),
    )
  ) {
    throw new TypeError(`${valuePath} fields are invalid.`);
  }
  /** @type {Record<string, any>} */
  const result = {};
  for (const key of expectedKeys) {
    const descriptor = Object.getOwnPropertyDescriptor(object, key);
    if (
      !descriptor ||
      !descriptor.enumerable ||
      !Object.hasOwn(descriptor, 'value')
    ) {
      throw new TypeError(`${valuePath}.${key} must be an own data field.`);
    }
    result[key] = descriptor.value;
  }
  return result;
}

/**
 * Require one bounded canonical absolute local path.
 * @param {unknown} value - Candidate path.
 * @param {string} valuePath - Human-readable value path.
 * @returns {string} - Validated path.
 */
function canonicalAbsolutePath(value, valuePath) {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    Buffer.byteLength(value, 'utf8') > 16 * 1024 ||
    value.includes('\0') ||
    value.includes('\n') ||
    value.includes('\r') ||
    !path.isAbsolute(value) ||
    path.normalize(value) !== value
  ) {
    throw new TypeError(`${valuePath} must be a canonical absolute path.`);
  }
  return value;
}

/**
 * Snapshot application arguments without invoking array accessors.
 * The executable is never accepted from this boundary.
 * @param {unknown} value - Candidate forwarded argv.
 * @returns {Readonly<string[]>} - Immutable argument snapshot.
 */
function applicationArgv(value) {
  if (
    !Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Array.prototype ||
    value.length > DEPLOYMENT_OPENSSH_MAX_REMOTE_ARGUMENTS - 1
  ) {
    throw new TypeError(
      `singleNodeRemoteExec.argv must contain at most ${DEPLOYMENT_OPENSSH_MAX_REMOTE_ARGUMENTS - 1} application arguments.`,
    );
  }
  const ownKeys = Reflect.ownKeys(value);
  if (
    ownKeys.length !== value.length + 1 ||
    ownKeys.some(
      (key) =>
        key !== 'length' &&
        (typeof key !== 'string' ||
          !/^(?:0|[1-9][0-9]*)$/u.test(key) ||
          Number(key) >= value.length),
    )
  ) {
    throw new TypeError(
      'singleNodeRemoteExec.argv must be one dense exact array.',
    );
  }
  const result = [];
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (
      !descriptor ||
      !descriptor.enumerable ||
      !Object.hasOwn(descriptor, 'value') ||
      typeof descriptor.value !== 'string' ||
      descriptor.value.includes('\0')
    ) {
      throw new TypeError(
        `singleNodeRemoteExec.argv[${index}] must be a string without NUL.`,
      );
    }
    result.push(descriptor.value);
  }
  return Object.freeze(result);
}

/**
 * Validate the local private identity projection.
 * Public-key validity and fingerprint agreement are checked by cloud-init
 * construction before any transport is opened.
 * @param {unknown} value - Candidate identity.
 * @returns {Readonly<Record<string, any>>} - Exact identity projection.
 */
function validateSshIdentity(value) {
  const identity = snapshotExactObject(
    value,
    SSH_IDENTITY_KEYS,
    'singleNodeRemoteExec.sshIdentity',
  );
  const privateKeyPath = canonicalAbsolutePath(
    identity.privateKeyPath,
    'singleNodeRemoteExec.sshIdentity.privateKeyPath',
  );
  const knownHostsPath = canonicalAbsolutePath(
    identity.knownHostsPath,
    'singleNodeRemoteExec.sshIdentity.knownHostsPath',
  );
  if (privateKeyPath === knownHostsPath) {
    throw new TypeError('singleNodeRemoteExec SSH identity paths must differ.');
  }
  return Object.freeze({
    privateKeyPath,
    publicKey: identity.publicKey,
    publicKeyFingerprint: identity.publicKeyFingerprint,
    knownHostsPath,
  });
}

/**
 * Validate a host-key record against the provider-observed address.
 * @param {unknown} value - Candidate host key.
 * @param {string} address - Exact durable address.
 * @returns {Readonly<Record<string, string>>} - Exact host-key projection.
 */
function validateHostKey(value, address) {
  const host = snapshotExactObject(
    value,
    HOST_KEY_KEYS,
    'singleNodeRemoteExec.hostKey',
  );
  if (
    host.address !== address ||
    host.algorithm !== 'ssh-ed25519' ||
    typeof host.fingerprint !== 'string' ||
    !SSH_FINGERPRINT_PATTERN.test(host.fingerprint)
  ) {
    throw new Error(
      'Remote execution host key does not match durable authority.',
    );
  }
  return Object.freeze({
    address,
    algorithm: 'ssh-ed25519',
    fingerprint: host.fingerprint,
  });
}

/**
 * Require one exact bounded process outcome while preserving its identity.
 * @param {unknown} value - Candidate outcome.
 * @param {number} maximumStdoutBytes - Applied stdout bound.
 * @param {number} maximumStderrBytes - Applied stderr bound.
 * @param {string} valuePath - Safe boundary label.
 * @returns {import('../host/bounded-process.js').BoundedProcessOutcome} - Same exact outcome.
 */
function validateProcessOutcome(
  value,
  maximumStdoutBytes,
  maximumStderrBytes,
  valuePath,
) {
  const outcome = snapshotExactObject(value, PROCESS_OUTCOME_KEYS, valuePath);
  if (
    !['exited', 'ambiguous'].includes(outcome.status) ||
    (outcome.exitCode !== null &&
      (typeof outcome.exitCode !== 'number' ||
        !Number.isSafeInteger(outcome.exitCode) ||
        outcome.exitCode < 0 ||
        outcome.exitCode > 255)) ||
    (outcome.signal !== null && typeof outcome.signal !== 'string') ||
    typeof outcome.timedOut !== 'boolean' ||
    !Buffer.isBuffer(outcome.stdout) ||
    outcome.stdout.byteLength > maximumStdoutBytes ||
    !Buffer.isBuffer(outcome.stderr) ||
    outcome.stderr.byteLength > maximumStderrBytes ||
    (outcome.status === 'exited' && outcome.exitCode === null)
  ) {
    throw new Error(`${valuePath} returned an invalid bounded outcome.`);
  }
  return /** @type {import('../host/bounded-process.js').BoundedProcessOutcome} */ (
    value
  );
}

/**
 * @param {import('../host/bounded-process.js').BoundedProcessOutcome} outcome - Validated outcome.
 * @returns {boolean} - Whether the command exited successfully.
 */
function succeeded(outcome) {
  return (
    outcome.status === 'exited' &&
    outcome.exitCode === 0 &&
    !outcome.timedOut &&
    outcome.signal === null
  );
}

/**
 * Decode one bounded UTF-8 JSON object.
 * @param {Buffer} bytes - Bounded process output.
 * @param {number} maximumBytes - Exact response bound.
 * @param {string} valuePath - Safe boundary label.
 * @returns {Record<string, any>} - Independent bounded JSON object.
 */
function decodeJsonObject(bytes, maximumBytes, valuePath) {
  if (bytes.byteLength > maximumBytes) {
    throw new Error(`${valuePath} returned invalid bounded output.`);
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
    JSON.stringify(sortCanonicalJsonValue(left)) ===
    JSON.stringify(sortCanonicalJsonValue(right))
  );
}

/**
 * Extract an own transport method without accepting inherited authority.
 * @param {unknown} value - Candidate transport.
 * @returns {(request: unknown) => Promise<unknown>} - Unbound transport method.
 */
function transportRunner(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('singleNodeRemoteExec transport must be an object.');
  }
  const descriptor = Object.getOwnPropertyDescriptor(value, 'runRemoteArgv');
  if (
    !descriptor ||
    !descriptor.enumerable ||
    !Object.hasOwn(descriptor, 'value') ||
    typeof descriptor.value !== 'function'
  ) {
    throw new TypeError(
      'singleNodeRemoteExec transport must provide an own runRemoteArgv().',
    );
  }
  return descriptor.value;
}

/**
 * Create a provider-free, journal-bound remote application executor.
 * @param {unknown} dependencies - Exact local identity and SSH ports.
 * @returns {Readonly<{execute(value: unknown): Promise<import('../host/bounded-process.js').BoundedProcessOutcome>, inspectCoordinator(value: unknown): Promise<Readonly<Record<string, any>>>, takeoverCoordinator(value: unknown): Promise<Readonly<Record<string, any>>>, prepareDrain(value:unknown):Promise<import('../service/systemd/systemd-drain-fence.js').DrainFence>, prepareRollback(value: unknown): ReturnType<typeof inspectRetainedRollback>}>} - Strict application and coordinator operations.
 */
export function createSingleNodeRemoteExecutor(dependencies) {
  const ports = snapshotExactObject(
    dependencies,
    DEPENDENCY_KEYS,
    'singleNodeRemoteExec dependencies',
  );
  for (const key of DEPENDENCY_KEYS) {
    if (typeof ports[key] !== 'function') {
      throw new TypeError(
        `singleNodeRemoteExec dependency ${key} must be a function.`,
      );
    }
  }

  /**
   * @param {Record<string, any>} input - Exact request.
   * @returns {Readonly<Record<string, any>>} - Active deployment authority.
   */
  function activeJournal(input) {
    const journal = validateSingleNodeDeploymentJournal(
      input.journal,
      'singleNodeRemoteExec.journal',
    );
    const currentRelease = getSingleNodeDeploymentCurrentRelease(journal);
    if (
      journal.phase !== 'active' ||
      journal.sshHost === null ||
      currentRelease === null
    ) {
      throw new Error(
        'Remote application execution requires an active deployment with exact activation evidence.',
      );
    }
    return journal;
  }

  /**
   * @param {Readonly<Record<string, any>>} journal - Validated active deployment.
   * @param {unknown} root - Controller data root.
   * @returns {Promise<ReturnType<typeof transportRunner>>} - Pinned transport after bootstrap verification.
   */
  async function connect(journal, root) {
    const dataRoot = canonicalAbsolutePath(
      root,
      'singleNodeRemoteExec.dataRoot',
    );
    /** @type {Readonly<Record<string, any>>} */
    let identity;
    /** @type {Readonly<Record<string, any>>} */
    let expectedCloudInit;
    try {
      identity = validateSshIdentity(
        await Reflect.apply(ports.readIdentity, undefined, [
          {
            dataRoot,
            deploymentInstanceId: journal.deploymentInstanceId,
            incarnationId: journal.incarnationId,
          },
        ]),
      );
      expectedCloudInit = createSingleNodeCloudInit({
        deploymentInstanceId: journal.deploymentInstanceId,
        incarnationId: journal.incarnationId,
        publicKey: identity.publicKey,
        publicKeyFingerprint: identity.publicKeyFingerprint,
      });
    } catch {
      throw new Error(
        'Remote application execution could not authenticate its local SSH identity.',
      );
    }
    const expectedDigest = journal.providerIntent.intent.cloudInitDigest;
    if (
      expectedCloudInit.digest.algorithm !== expectedDigest.algorithm ||
      expectedCloudInit.digest.value !== expectedDigest.value ||
      journal.release.current.activation.bootstrap.sshPublicKeyFingerprint !==
        identity.publicKeyFingerprint ||
      (journal.release.rollback !== null &&
        journal.release.rollback.activation.bootstrap
          .sshPublicKeyFingerprint !== identity.publicKeyFingerprint)
    ) {
      throw new Error(
        'Remote application execution SSH identity does not match cloud-init authority.',
      );
    }

    const address = journal.sshHost.address;
    let hostKey;
    try {
      hostKey = validateHostKey(
        await Reflect.apply(ports.readHostKey, undefined, [
          { address, knownHostsPath: identity.knownHostsPath },
        ]),
        address,
      );
    } catch {
      throw new Error(
        'Remote application execution could not authenticate the pinned SSH host key.',
      );
    }
    if (hostKey.fingerprint !== journal.sshHost.fingerprint) {
      throw new Error(
        'Remote application execution SSH host key conflicts with durable authority.',
      );
    }

    const runRemoteArgv = transportRunner(
      Reflect.apply(ports.createTransport, undefined, [
        {
          address,
          privateKeyPath: identity.privateKeyPath,
          knownHostsPath: identity.knownHostsPath,
        },
      ]),
    );

    let bootstrapOutcome;
    try {
      bootstrapOutcome = validateProcessOutcome(
        await Reflect.apply(runRemoteArgv, undefined, [
          {
            argv: ['/usr/bin/cat', '--', SINGLE_NODE_BOOTSTRAP_IDENTITY_PATH],
            stdin: null,
            timeoutMilliseconds: 20_000,
            maximumStdoutBytes: MAX_BOOTSTRAP_IDENTITY_BYTES,
            maximumStderrBytes: 8 * 1024,
          },
        ]),
        MAX_BOOTSTRAP_IDENTITY_BYTES,
        8 * 1024,
        'singleNodeRemoteExec bootstrap identity',
      );
    } catch {
      throw new Error(
        'Remote application execution could not verify bootstrap identity.',
      );
    }
    if (!succeeded(bootstrapOutcome)) {
      throw new Error(
        'Remote application execution could not verify bootstrap identity.',
      );
    }
    let actualBootstrap;
    try {
      actualBootstrap = decodeJsonObject(
        bootstrapOutcome.stdout,
        MAX_BOOTSTRAP_IDENTITY_BYTES,
        'singleNodeRemoteExec bootstrap identity',
      );
    } catch {
      throw new Error(
        'Remote application execution received invalid bootstrap identity evidence.',
      );
    }
    if (!sameJson(actualBootstrap, expectedCloudInit.bootstrapIdentity)) {
      throw new Error(
        'Remote application execution bootstrap identity conflicts with durable authority.',
      );
    }
    return runRemoteArgv;
  }

  /**
   * Refuse a coordinator command while the drain source has a resident, unless
   * the inspected predecessor was already replaced. systemd can restart the
   * source as soon as a takeover releases authority, before its receipt
   * arrives. The guest compares the exact predecessor, so from then on the
   * same request can only replay its receipt or conflict. It cannot fence the
   * new resident.
   * @param {ReturnType<typeof transportRunner>} runRemoteArgv - Pinned transport.
   * @param {Readonly<Record<string, any>>} release - Committed drain source.
   * @param {Readonly<Record<string, any>> | null} predecessor - Inspected authority, or null for an inspection.
   * @returns {Promise<void>} - Resolves only when the predecessor is no longer current.
   */
  async function assertPredecessorReplaced(
    runRemoteArgv,
    release,
    predecessor,
  ) {
    let current = predecessor;
    if (predecessor !== null) {
      try {
        const outcome = validateProcessOutcome(
          await Reflect.apply(runRemoteArgv, undefined, [
            {
              argv: [
                release.activation.artifact.remotePath,
                ...COORDINATOR_INSPECT_ARGV,
              ],
              stdin: null,
              timeoutMilliseconds: 2 * 60 * 1000,
              maximumStdoutBytes: COORDINATOR_AUTHORITY_INSPECTION_MAX_BYTES,
              maximumStderrBytes: 16 * 1024,
            },
          ]),
          COORDINATOR_AUTHORITY_INSPECTION_MAX_BYTES,
          16 * 1024,
          'singleNodeRemoteExec coordinator comparison',
        );
        current = validateCoordinatorAuthorityInspectionDocument(
          coordinatorDocument(
            outcome,
            COORDINATOR_AUTHORITY_INSPECTION_MAX_BYTES,
          ),
          release.desired.intent.appId,
        ).observedAuthority;
      } catch {
        throw new Error(
          'Remote coordinator takeover was not attempted: the source of the pending drain is running or starting, and its current authority could not be read.',
        );
      }
    }
    if (
      predecessor === null ||
      current === null ||
      current.authorityId === predecessor.authorityId ||
      current.epoch <= predecessor.epoch ||
      current.recordVersion <= predecessor.recordVersion
    ) {
      throw new Error(
        'Remote coordinator operation was not attempted: the source of the pending drain is running or starting. If systemd keeps restarting a crashed source, repeat the same command.',
      );
    }
  }

  /**
   * @param {ReturnType<typeof transportRunner>} runRemoteArgv - Pinned transport.
   * @param {string} remoteArtifactPath - Committed source.
   * @param {boolean} retained - Include generation evidence.
   * @returns {Promise<Record<string,any>>} - Complete status.
   */
  async function readStatus(runRemoteArgv, remoteArtifactPath, retained) {
    try {
      const outcome = validateProcessOutcome(
        await runRemoteArgv({
          argv: [
            remoteArtifactPath,
            'wharfie',
            'service',
            'status',
            ...(retained ? ['--retained-transition'] : []),
            '--json',
          ],
          stdin: null,
          timeoutMilliseconds: 2 * 60 * 1000,
          maximumStdoutBytes: MAX_SERVICE_STATUS_BYTES,
          maximumStderrBytes: 16 * 1024,
        }),
        MAX_SERVICE_STATUS_BYTES,
        16 * 1024,
        'singleNodeRemoteExec service status',
      );
      if (succeeded(outcome))
        return decodeJsonObject(
          outcome.stdout,
          MAX_SERVICE_STATUS_BYTES,
          'singleNodeRemoteExec service status',
        );
    } catch {
      // No partial SSH output is service evidence.
    }
    throw new Error(
      'Remote application execution could not verify durable service status.',
    );
  }

  /**
   * Re-prove an already-active deployment, then execute its exact artifact
   * with an application command or one internally constructed coordinator command.
   * A coordinator command also accepts one unsettled state: the journal's own
   * managed drain, while its committed source is still selected and has died.
   * @param {unknown} value - Existing journal, data root, and app argv.
   * @param {boolean} [coordinator] - Require installed authority independently of health.
   * @param {Buffer|null} [stdin] - Bounded coordinator inspection, never arbitrary application input.
   * @param {number} [maximumStdoutBytes] - Exact operation output bound.
   * @param {Readonly<Record<string, any>> | null} [predecessor] - Inspected authority a takeover would replace.
   * @returns {Promise<import('../host/bounded-process.js').BoundedProcessOutcome>} - Exact bounded application outcome.
   */
  async function run(
    value,
    coordinator = false,
    stdin = null,
    maximumStdoutBytes = SINGLE_NODE_REMOTE_EXEC_MAX_STDOUT_BYTES,
    predecessor = null,
  ) {
    const input = snapshotExactObject(
      value,
      INPUT_KEYS,
      'singleNodeRemoteExec',
    );
    const journal = activeJournal(input);
    if (!coordinator && journal.release.transition?.drain)
      throw new Error(
        'Remote application execution requires a settled healthy active release. Recover the pending drain first.',
      );
    const transition = coordinator
      ? getSingleNodeDeploymentReleaseTransition(journal)
      : null;
    const drainTarget =
      transition?.kind === 'update' &&
      transition.drain === true &&
      transition.target.activation === null
        ? transition.target.desired
        : null;
    if (transition !== null && drainTarget === null) {
      throw new Error(
        'Remote coordinator operations require a settled deployment release; recover the deployment update first.',
      );
    }
    const currentRelease = journal.release.current;
    const argv = applicationArgv(input.argv);
    const remoteArtifactPath = currentRelease.activation.artifact.remotePath;
    encodePosixArgv([remoteArtifactPath, ...argv]);
    const runRemoteArgv = await connect(journal, input.dataRoot);
    const status = await readStatus(
      runRemoteArgv,
      remoteArtifactPath,
      drainTarget !== null,
    );
    /** @type {import('../service/systemd/systemd-drain-fence.js').TakeoverGuard | undefined} */
    let guard = transition?.drainFence
      ? {
          ...transition.drainFence,
          source: drainRelease(currentRelease.desired.artifact),
          target: drainRelease(drainTarget.artifact),
        }
      : undefined;
    const legacyTakeover =
      drainTarget !== null && predecessor !== null && !guard;
    if (legacyTakeover && !status.drainGeneration)
      throw new Error(
        'Pending drain takeover requires a guard-capable installed source with managed close evidence. Preserve the journal and inspect the host.',
      );
    let stopped = false;
    try {
      if (drainTarget !== null) {
        // Legacy journals have no OPEN preflight. Pin only this exact managed
        // close for a second check under A's service lock.
        if (legacyTakeover) {
          const close = status.drainGeneration.managedClose;
          guard = validateTakeoverGuard({
            source: drainRelease(currentRelease.desired.artifact),
            target: drainRelease(drainTarget.artifact),
            transitionId: close.transitionId,
            admissionVersion: close.admissionVersion,
            closedVersion: status.admission.version,
          });
        }
        validateSingleNodeRemoteDrainSource(
          status,
          currentRelease.desired,
          drainTarget,
          guard,
        );
        stopped = isSingleNodeRemoteResidentStopped(status);
      } else {
        const validateStatus = coordinator
          ? validateSingleNodeRemoteServiceIdentity
          : validateSingleNodeRemoteServiceStatus;
        validateStatus(status, currentRelease.desired);
      }
    } catch {
      throw new Error(
        drainTarget !== null
          ? 'Remote coordinator operation could not prove that the installed release is still the source of this pending drain. If status was inconclusive, retry the same command (for takeover, use the same inspection and IDs). If this persists, check deployment status before recovery.'
          : coordinator
            ? 'Remote coordinator operation could not prove the exact installed release.'
            : 'Remote application execution service is not the exact healthy active release.',
      );
    }
    if (drainTarget !== null && !stopped) {
      await assertPredecessorReplaced(
        runRemoteArgv,
        currentRelease,
        predecessor,
      );
    }

    try {
      return validateProcessOutcome(
        await Reflect.apply(runRemoteArgv, undefined, [
          {
            argv: [
              remoteArtifactPath,
              ...argv,
              ...(guard && predecessor
                ? ['--drain-guard', JSON.stringify(guard)]
                : []),
            ],
            stdin,
            timeoutMilliseconds: SINGLE_NODE_REMOTE_EXEC_TIMEOUT_MILLISECONDS,
            maximumStdoutBytes,
            maximumStderrBytes: SINGLE_NODE_REMOTE_EXEC_MAX_STDERR_BYTES,
          },
        ]),
        maximumStdoutBytes,
        SINGLE_NODE_REMOTE_EXEC_MAX_STDERR_BYTES,
        'singleNodeRemoteExec application',
      );
    } catch {
      throw new Error(
        coordinator
          ? 'Remote coordinator operation returned no bounded outcome. If takeover may have run, retry the same inspection and request IDs.'
          : 'Remote application execution failed before a bounded outcome was available.',
      );
    }
  }

  /**
   * @param {import('../host/bounded-process.js').BoundedProcessOutcome} outcome - Remote outcome.
   * @param {number} maximumBytes - Document size bound.
   * @returns {Record<string, any>} - Complete successful JSON response.
   */
  function coordinatorDocument(outcome, maximumBytes) {
    if (!succeeded(outcome)) {
      if (
        outcome.status === 'exited' &&
        outcome.exitCode !== null &&
        outcome.exitCode !== 255 &&
        !outcome.timedOut &&
        outcome.signal === null
      ) {
        const detail = renderTerminalSafeJson(
          outcome.stderr.subarray(0, 4096).toString('utf8').trim(),
        );
        throw new Error(
          `Remote coordinator operation exited with status ${outcome.exitCode}: ${detail}. Retain the inspection and request IDs if the applied state is uncertain.`,
        );
      }
      throw new Error(
        'Remote coordinator operation did not return a successful receipt. If takeover may have run, retry the same inspection and request IDs.',
      );
    }
    return decodeJsonObject(
      outcome.stdout,
      maximumBytes,
      'remote coordinator response',
    );
  }

  return Object.freeze({
    /**
     * Pin the imminent pause, before journalling and before uploading B.
     * Never rebase a pending intent on an unrelated OPEN observation.
     * @param {unknown} value - Pinned deployment and desired artifact.
     * @returns {Promise<import('../service/systemd/systemd-drain-fence.js').DrainFence>} - Next or still-current exact intent.
     */
    async prepareDrain(value) {
      const input = snapshotExactObject(
        value,
        new Set(['journal', 'dataRoot', 'target']),
        'singleNodeRemoteDrain',
      );
      const journal = activeJournal(input);
      const release = journal.release.current;
      const pending = journal.release.transition;
      const source = drainRelease(release.desired.artifact);
      const target = drainRelease(input.target);
      if (
        pending &&
        (!pending.drainFence ||
          !sameJson(target, drainRelease(pending.target.desired.artifact)))
      )
        throw new Error('Conflicting deployment drain preflight.');
      const runRemoteArgv = await connect(journal, input.dataRoot);
      const status = await readStatus(
        runRemoteArgv,
        release.activation.artifact.remotePath,
        true,
      );
      if (pending) {
        const state = identifyDrain(status, {
          ...pending.drainFence,
          source,
          target,
        });
        if (state !== 'retired' && state !== 'reopened')
          return pending.drainFence;
      }
      return prepareRemoteDrainFence(status, release.desired, target);
    },
    /**
     * @param {unknown} value - Existing journal, data root, and application argv.
     * @returns {Promise<import('../host/bounded-process.js').BoundedProcessOutcome>} - Exact application outcome.
     */
    async execute(value) {
      const outcome = await run(value);
      return outcome.exitCode === 255
        ? Object.freeze({
            ...outcome,
            status: /** @type {const} */ ('ambiguous'),
            exitCode: null,
            stdout: Buffer.alloc(0),
            stderr: Buffer.alloc(0),
          })
        : outcome;
    },
    /**
     * @param {unknown} value - Exact active journal and controller root.
     * @returns {ReturnType<typeof inspectRetainedRollback>} - Verified retained operation.
     */
    async prepareRollback(value) {
      const input = snapshotExactObject(
        value,
        value !== null &&
          typeof value === 'object' &&
          Object.hasOwn(value, 'verifyOnly')
          ? ROLLBACK_OPTION_KEYS
          : COORDINATOR_INSPECT_KEYS,
        'singleNodeRemoteRollback',
      );
      if (
        Object.hasOwn(input, 'verifyOnly') &&
        typeof input.verifyOnly !== 'boolean'
      ) {
        throw new TypeError(
          'singleNodeRemoteRollback.verifyOnly must be a boolean.',
        );
      }
      const journal = activeJournal(input);
      const runRemoteArgv = await connect(journal, input.dataRoot);
      return await inspectRetainedRollback(
        journal,
        async (argv, timeoutMilliseconds, maximumStdoutBytes) => {
          const maximumStderrBytes = 16 * 1024;
          try {
            const outcome = validateProcessOutcome(
              await runRemoteArgv({
                argv,
                stdin: null,
                timeoutMilliseconds,
                maximumStdoutBytes,
                maximumStderrBytes,
              }),
              maximumStdoutBytes,
              maximumStderrBytes,
              'remote rollback',
            );
            if (
              outcome.status === 'exited' &&
              !outcome.timedOut &&
              outcome.signal === null
            )
              return outcome;
          } catch {
            // Neither process errors nor SSH diagnostics are public receipts.
          }
          throw new Error(
            'No exact rollback response. Check deployment status and run deployment recover if pending.',
          );
        },
        { verifyOnly: input.verifyOnly === true },
      );
    },
    /**
     * @param {unknown} value - Existing journal and data root.
     * @returns {Promise<Readonly<Record<string, any>>>} - Reusable exact authority inspection.
     */
    async inspectCoordinator(value) {
      const input = snapshotExactObject(
        value,
        COORDINATOR_INSPECT_KEYS,
        'singleNodeRemoteCoordinator.inspect',
      );
      const journal = validateSingleNodeDeploymentJournal(input.journal);
      const appId = journal.providerIntent.intent.plan.desired.intent.appId;
      const outcome = await run(
        {
          ...input,
          journal,
          argv: [...COORDINATOR_INSPECT_ARGV],
        },
        true,
        null,
        COORDINATOR_AUTHORITY_INSPECTION_MAX_BYTES,
      );
      return validateCoordinatorAuthorityInspectionDocument(
        coordinatorDocument(
          outcome,
          COORDINATOR_AUTHORITY_INSPECTION_MAX_BYTES,
        ),
        appId,
      );
    },
    /**
     * @param {unknown} value - Exact retained inspection, stable IDs, journal, root, and confirmation.
     * @returns {Promise<Readonly<Record<string, any>>>} - Replayable takeover-and-release receipt.
     */
    async takeoverCoordinator(value) {
      const input = snapshotExactObject(
        value,
        COORDINATOR_TAKEOVER_KEYS,
        'singleNodeRemoteCoordinator.takeover',
      );
      if (input.confirmAuthorityReplacement !== true) {
        throw new Error(
          'Remote coordinator takeover requires explicit authority replacement confirmation.',
        );
      }
      const journal = validateSingleNodeDeploymentJournal(input.journal);
      const appId = journal.providerIntent.intent.plan.desired.intent.appId;
      const coordinatorId = assertLedgerOpaqueId(
        input.coordinatorId,
        'remote coordinator takeover coordinatorId',
      );
      const requestId = assertLedgerOpaqueId(
        input.requestId,
        'remote coordinator takeover requestId',
      );
      const inspection = validateCoordinatorAuthorityInspectionDocument(
        input.inspection,
        appId,
        { requireActive: true },
      );
      const bytes = Buffer.from(
        JSON.stringify(sortCanonicalJsonValue(inspection)),
      );
      const outcome = await run(
        {
          journal,
          dataRoot: input.dataRoot,
          argv: [
            'wharfie',
            'coordinator',
            'takeover',
            '--inspection-stdin',
            '--coordinator-id',
            coordinatorId,
            '--request-id',
            requestId,
            '--confirm-authority-replacement',
            '--json',
          ],
        },
        true,
        bytes,
        COORDINATOR_AUTHORITY_TAKEOVER_RECEIPT_MAX_BYTES,
        inspection.observedAuthority,
      );
      return validateCoordinatorAuthorityTakeoverReceipt(
        coordinatorDocument(
          outcome,
          COORDINATOR_AUTHORITY_TAKEOVER_RECEIPT_MAX_BYTES,
        ),
        { appId, coordinatorId, requestId, inspection },
      );
    },
  });
}

/**
 * Create the production journal-bound remote executor.
 * @returns {ReturnType<typeof createSingleNodeRemoteExecutor>} - Production executor.
 */
export function createProductionSingleNodeRemoteExecutor() {
  const runProcess = createBoundedProcessRunner();
  return createSingleNodeRemoteExecutor({
    readIdentity: async (/** @type {Record<string, any>} */ value) =>
      await createDeploymentSshIdentityStore({
        root: path.join(value.dataRoot, 'single-node-deployment-ssh', 'v1'),
        runProcess,
      }).readIdentity({
        deploymentInstanceId: value.deploymentInstanceId,
        incarnationId: value.incarnationId,
      }),
    readHostKey: readDeploymentSshHostKey,
    createTransport: (/** @type {Record<string, any>} */ value) =>
      createDeploymentOpenSshTransport({
        address: value.address,
        privateKeyPath: value.privateKeyPath,
        knownHostsPath: value.knownHostsPath,
        runProcess,
      }),
  });
}

const productionExecutor = createProductionSingleNodeRemoteExecutor();

export const prepareSingleNodeRemoteRollback =
  productionExecutor.prepareRollback;

/**
 * Execute one application command against an existing active deployment.
 * @param {unknown} value - Existing journal, data root, and app argv.
 * @returns {Promise<import('../host/bounded-process.js').BoundedProcessOutcome>} - Exact bounded application outcome.
 */
export async function executeSingleNodeRemoteApplication(value) {
  return await Reflect.apply(productionExecutor.execute, undefined, [value]);
}

/**
 * @param {unknown} value - Existing journal and data root.
 * @returns {Promise<Readonly<Record<string, any>>>} - Exact remote inspection.
 */
export async function inspectSingleNodeRemoteCoordinator(value) {
  return await productionExecutor.inspectCoordinator(value);
}

/**
 * @param {unknown} value - Explicit retained takeover request.
 * @returns {Promise<Readonly<Record<string, any>>>} - Exact remote takeover receipt.
 */
export async function takeoverSingleNodeRemoteCoordinator(value) {
  return await productionExecutor.takeoverCoordinator(value);
}

export default {
  SINGLE_NODE_REMOTE_EXEC_MAX_STDERR_BYTES,
  SINGLE_NODE_REMOTE_EXEC_MAX_STDOUT_BYTES,
  SINGLE_NODE_REMOTE_EXEC_TIMEOUT_MILLISECONDS,
  createProductionSingleNodeRemoteExecutor,
  createSingleNodeRemoteExecutor,
  executeSingleNodeRemoteApplication,
  inspectSingleNodeRemoteCoordinator,
  takeoverSingleNodeRemoteCoordinator,
};

import { execFile as nodeExecFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import { userInfo } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

import { getLocalAppStorageLayout } from '../../host/local-app-storage-context.js';
import { localPayloadStoreId } from '../../storage/local-payload-identity.js';
import { createControlDBClient } from '../../storage/db.js';
import {
  brandDBClient,
  readDBClientAdapterIdentity,
} from '../../storage/base.js';
import { createExecutionLedger } from '../../ledger/execution-ledger.js';
import { createCoordinatorQuiescenceBarrier } from '../../ledger/coordinator-quiescence-barrier.js';
import {
  isLocalAdmission,
  localPause,
  selectedLocalRevision,
} from '../../ledger/records/local-admission.js';
import {
  CoordinatorAuthorityStatus,
  createCoordinatorAuthority,
} from '../../ledger/coordinator-authority.js';
import {
  LedgerServiceLifecycleStatus,
  LedgerServiceOwnerKind,
  createLedgerServiceId,
  createLedgerServiceLifecycle,
  createLedgerServiceOwnership,
} from '../../ledger/ledger-service-lifecycle.js';
import {
  LocalApplicationActivationPhase,
  createLocalApplicationActivation,
  getLocalApplicationServiceStartFence,
} from '../../ledger/local-application-activation.js';
import { createLocalExecutionPayloadStore } from '../../storage/payloads/local.js';
import { APPLICATION_STATE_EFFECT_EVIDENCE_VERIFIERS } from '../../ledger/destinations/application-state-effect.js';
import { LOCAL_APP_DATA_ROOT_ENVIRONMENT_VARIABLE } from '../../host/local-app-storage.js';
import {
  getRunningExecutablePath,
  inspectArtifactBytes,
} from '../../host/packaged-artifact.js';
import { LEGACY_PACKAGED_STORAGE_ENVIRONMENT_VARIABLES } from '../../host/packaged-app-storage.js';
import { isMissingReadOnlyStore } from '../execution-ledger-store.js';
import {
  getLocalServiceSessionPrincipalId,
  getLocalServiceSessionScopeId,
  localSessionEndpointsAbsent,
  probeLocalServiceSession,
  probeLocalServiceSessionEndpoints,
} from '../../storage/local-service-session.js';
import {
  LinuxAbstractOperationLockBusyError,
  acquireLinuxAbstractOperationLock,
} from '../../host/linux-abstract-operation-lock.js';
import { readEmbeddedRevisionRuntimePair } from '../../host/embedded/revision-runtime-assets.js';
import {
  canResumeRollbackActivation,
  canStopReadyRollbackSource,
  canStopRestartedRollbackUnit,
  createSystemdUserServiceLayout,
  parseSystemdUserServiceStatus,
} from './systemd-user-service.js';
import { createLocalApplicationSystemdActivation } from './local-application-systemd-activation.js';
import {
  absentManualOwner,
  localOwnerAbsent,
  managedClose,
} from './systemd-drain-fence.js';
import { drainSystemdService } from './systemd-service-drain.js';
import {
  assertLocalApplicationQuiescent,
  inspectLocalApplicationQuiescence,
} from '../local-application-quiescence.js';
import {
  hasCode,
  assertRealPath,
  ensureManagedDirectory,
  ensureManagedServiceRoot,
  lstatIfPresent,
  hasSameReleaseReference,
  readReleaseByReference,
  stageRelease,
} from './release-files.js';
import { createServicePurgeError } from './purge-files.js';
import {
  createUnitDriver,
  inspectFixedUnitFile,
  verifyInstalledSelection,
  hasExpectedUnitSource,
  hasExpectedEffectiveUnit,
} from './unit-driver.js';
import { createServiceObservation } from './observation.js';
import {
  SERVICE_RESULT_SCHEMA_VERSION,
  SERVICE_RESULT_KIND,
  isVerifiedUnreadySource,
  createObservedStatusFromSnapshot,
  quiescentRollbackPublication,
  hasPendingServiceDrain,
  projectAdmission,
  getActivationPhysicalPrevious,
  projectServiceStatus,
} from './status.js';
import {
  createUpgradeOperations,
  ACTIVATION_RECOVERY_REMEDIATION,
} from './upgrade.js';
import { createRemovalOperations } from './removal.js';

const DEFAULT_START_TIMEOUT_MS = 60_000;
const DEFAULT_STOP_TIMEOUT_MS = 50_000;
const DEFAULT_POLL_INTERVAL_MS = 200;
const MAX_COMMAND_OUTPUT_BYTES = 1024 * 1024;
const MAX_PROCESS_DURATION_MS = 60_000;
const PURGE_QUIESCENCE_REMEDIATION =
  'Finish or cancel nonterminal durable work before retrying service purge.';
const PACKAGED_STORAGE_LAYOUT_KEYS = Object.freeze([
  'appId',
  'dataRoot',
  'stateRoot',
  'controlPath',
  'payloadPath',
  'applicationStatePath',
  'sessionPath',
  'executionLedgerTable',
]);
const SYSTEMD_SHOW_PROPERTIES = Object.freeze([
  'LoadState',
  'UnitFileState',
  'ActiveState',
  'SubState',
  'Result',
  'MainPID',
  'ExecMainStatus',
  'FragmentPath',
  'DropInPaths',
  'NeedDaemonReload',
]);

/**
 * @typedef SystemdUserServiceProcessResult
 * @property {string} stdout - Bounded standard output.
 * @property {string} stderr - Bounded standard error.
 */

/**
 * @param {string} command - Executable name.
 * @param {string[]} args - Exact argv array.
 * @param {{timeoutMs?: number}} [options] - Bounded execution options.
 * @returns {Promise<SystemdUserServiceProcessResult>} - Completed process result.
 */
function runProcess(command, args, options = {}) {
  const timeoutMs = positiveDuration(
    options.timeoutMs,
    'systemd user service process timeoutMs',
    MAX_PROCESS_DURATION_MS,
  );
  return new Promise((resolve, reject) => {
    nodeExecFile(
      command,
      args,
      {
        encoding: 'utf8',
        maxBuffer: MAX_COMMAND_OUTPUT_BYTES,
        timeout: Math.min(timeoutMs, MAX_PROCESS_DURATION_MS),
        killSignal: 'SIGKILL',
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error) {
          const safeStderr = String(stderr || '')
            .trim()
            .slice(0, 4096);
          const timedOut = /** @type {any} */ (error).killed === true;
          const failure = new Error(
            `${command} ${timedOut ? 'timed out' : 'failed'}${safeStderr ? `: ${safeStderr}` : '.'}`,
          );
          failure.name = 'SystemdUserServiceProcessError';
          Object.assign(failure, {
            code: 'systemd-user-service-process-failed',
            command,
            timedOut,
            exitCode:
              typeof (/** @type {any} */ (error).code) === 'number'
                ? /** @type {any} */ (error).code
                : undefined,
            cause: error,
          });
          reject(failure);
          return;
        }
        resolve({ stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });
}

/**
 * Preserve the original failure while marking only errors that left a durable
 * activation transition in flight as recoverable operator work.
 * @param {unknown} error - Transition failure.
 * @param {string} [remediation] - Exact safe replay guidance.
 * @returns {Error} - Recovery-tagged failure.
 */
function createActivationRecoveryRequiredError(
  error,
  remediation = ACTIVATION_RECOVERY_REMEDIATION,
) {
  if (
    error instanceof Error &&
    hasCode(error, 'systemd-user-service-activation-recovery-required') &&
    'remediation' in error &&
    error.remediation === remediation
  ) {
    return error;
  }
  const failure = new Error(
    error instanceof Error
      ? error.message
      : 'Systemd user-service activation was interrupted.',
  );
  failure.name = 'SystemdUserServiceActivationRecoveryRequiredError';
  Object.assign(failure, {
    code: 'systemd-user-service-activation-recovery-required',
    remediation,
    cause: error,
  });
  return failure;
}

/**
 * @param {unknown} value - Candidate positive duration.
 * @param {string} label - Boundary label.
 * @param {number} fallback - Default duration.
 * @returns {number} - Validated duration.
 */
function positiveDuration(value, label, fallback) {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || Number(value) < 1) {
    throw new TypeError(`${label} must be a positive safe integer.`);
  }
  return Number(value);
}

/**
 * Parse the live user manager's shell-quoted UnitPath array without invoking a
 * shell. systemctl quotes individual entries when needed and uses C-style
 * escapes inside those words.
 * @param {unknown} value - `systemctl --user show --property=UnitPath --value` output.
 * @returns {string[]} - Canonical absolute search directories.
 */
export function parseSystemdUserManagerUnitPath(value) {
  const invalid = () =>
    new Error('Systemd user manager returned an invalid UnitPath.');
  if (typeof value !== 'string') {
    throw invalid();
  }
  const text = value.trim();
  if (
    !text ||
    text.includes('\0') ||
    text.includes('\n') ||
    text.includes('\r')
  ) {
    throw invalid();
  }

  /** @type {Readonly<Record<string, string>>} */
  const simpleEscapes = Object.freeze({
    a: '\x07',
    b: '\b',
    f: '\f',
    n: '\n',
    r: '\r',
    s: ' ',
    t: '\t',
    v: '\v',
    '\\': '\\',
    '"': '"',
    "'": "'",
    $: '$',
    '`': '`',
    '!': '!',
    ' ': ' ',
  });
  /** @type {string[]} */
  const entries = [];
  let entry = '';
  let quoted = false;
  let started = false;
  for (let offset = 0; offset < text.length; offset += 1) {
    const character = text[offset];
    if (!quoted && character === ' ') {
      if (started) entries.push(entry);
      entry = '';
      started = false;
      continue;
    }
    if (character === '"') {
      quoted = !quoted;
      started = true;
      continue;
    }
    if (character !== '\\') {
      entry += character;
      started = true;
      continue;
    }

    const escape = text[offset + 1];
    if (escape === undefined) throw invalid();
    if (Object.prototype.hasOwnProperty.call(simpleEscapes, escape)) {
      entry += simpleEscapes[escape];
      started = true;
      offset += 1;
      continue;
    }
    if (escape === 'x') {
      const hexadecimal = text.slice(offset + 2, offset + 4);
      if (!/^[0-9a-fA-F]{2}$/.test(hexadecimal)) throw invalid();
      entry += String.fromCharCode(Number.parseInt(hexadecimal, 16));
      started = true;
      offset += 3;
      continue;
    }
    if (/[0-7]/.test(escape)) {
      const octal = text.slice(offset + 1, offset + 4);
      if (!/^[0-7]{3}$/.test(octal)) throw invalid();
      entry += String.fromCharCode(Number.parseInt(octal, 8));
      started = true;
      offset += 3;
      continue;
    }
    throw invalid();
  }
  if (quoted) throw invalid();
  if (started) entries.push(entry);
  if (
    entries.length === 0 ||
    entries.some(
      (entry) =>
        entry.includes('\0') ||
        entry.includes('\n') ||
        entry.includes('\r') ||
        !path.isAbsolute(entry) ||
        path.normalize(entry) !== entry,
    )
  ) {
    throw invalid();
  }
  return entries;
}

/**
 * Acquire one kernel-held operation lock in Linux's abstract Unix-socket
 * namespace. Bind is atomic across processes, and the address disappears when
 * the owning process exits, so recovery needs no stale-file deletion or PID
 * reuse heuristic.
 * @param {{serviceRoot: string, uid: number, createServer?: typeof import('node:net').createServer}} options - Lock identity and test seam.
 * @returns {Promise<() => Promise<void>>} - Idempotent release callback.
 */
async function acquireOperationLock(options) {
  try {
    return await acquireLinuxAbstractOperationLock({
      domain: 'wharfie:systemd-user-service-operation-lock:v1',
      scope: JSON.stringify([String(options.uid), options.serviceRoot]),
      ...(options.createServer === undefined
        ? {}
        : { createServer: options.createServer }),
    });
  } catch (error) {
    if (error instanceof LinuxAbstractOperationLockBusyError) {
      throw new Error(
        'Another systemd user-service operation is already active.',
      );
    }
    throw error;
  }
}

/**
 * Build a redacted runtime observation from lifecycle, ownership, and the
 * process-held liveness endpoint.
 * @param {{layout: Readonly<Record<string, string>>, appId: string, createDB?: typeof createControlDBClient, probeSession?: typeof probeLocalServiceSession, fsOps?: typeof fsp, checkManualOwner?: boolean, checkResidentOwner?: boolean, rollbackBoundary?: boolean}} options - Observation inputs.
 * @returns {Promise<Readonly<Record<string, any>> | null>} - Runtime state when durable control state exists.
 */
async function readRuntimeState(options) {
  const fsOps = options.fsOps || fsp;
  try {
    const state = await fsOps.stat(options.layout.controlPath);
    if (!state.isDirectory()) {
      return Object.freeze({ status: 'UNAVAILABLE', session: 'unknown' });
    }
  } catch (error) {
    if (!options.rollbackBoundary && hasCode(error, 'ENOENT')) return null;
    throw error;
  }
  const createDB = options.createDB || createControlDBClient;
  const probeSession = options.probeSession || probeLocalServiceSession;
  let db;
  try {
    db = await createDB('lmdb', {
      path: options.layout.controlPath,
      readOnly: true,
    });
  } catch (error) {
    // An interrupted first startup can leave the directory without a volume.
    if (!options.rollbackBoundary && isMissingReadOnlyStore(error)) return null;
    throw error;
  }
  let observation;
  let abandoned;
  let stoppedSession;
  try {
    const serviceId = createLedgerServiceId({ appId: options.appId });
    const lifecycleStore = createLedgerServiceLifecycle({
      db,
      tableName: options.layout.executionLedgerTable,
    });
    const ownershipStore = createLedgerServiceOwnership({
      db,
      tableName: options.layout.executionLedgerTable,
    });
    const [lifecycle, ownership] = await Promise.all([
      lifecycleStore.get({ serviceId }),
      ownershipStore.getOwnership({ serviceId }),
    ]);
    let session = 'absent';
    let processId;
    let absentClaim;
    let absentResidentOwner = false;
    if (ownership?.ownerKind === LedgerServiceOwnerKind.RESIDENT) {
      const observed = await probeSession({
        serviceId,
        sessionId: ownership.sessionId,
        sessionRoot: options.layout.sessionPath,
      });
      session = observed.status;
      processId = observed.processId;
      // SIGKILL leaves lifecycle and ownership intact even after a coordinator
      // takeover. Neither that release nor a missing liveness socket alone
      // proves this process absent. Recheck the claim after probing both.
      if (
        options.checkResidentOwner &&
        session === 'absent' &&
        processId === undefined &&
        lifecycle &&
        ['STARTING', 'READY', 'STOPPING'].includes(lifecycle.status) &&
        lifecycle.sessionId === ownership.sessionId &&
        (await localOwnerAbsent(ownership, options.layout.sessionPath))
      ) {
        const authority = await createCoordinatorAuthority({
          db,
          tableName: options.layout.executionLedgerTable,
        }).get({ appId: options.appId });
        const current = await ownershipStore.getOwnership({ serviceId });
        absentResidentOwner =
          authority?.status === CoordinatorAuthorityStatus.RELEASED &&
          current !== null &&
          current.sessionId === ownership.sessionId &&
          current.generation === ownership.generation;
      }
    } else if (ownership) {
      session = 'manual';
      if (
        options.checkManualOwner &&
        lifecycle?.status === LedgerServiceLifecycleStatus.STOPPED &&
        lifecycle.sessionId !== ownership.sessionId
      )
        absentClaim = await absentManualOwner(
          ownership,
          options.layout.sessionPath,
        );
    } else if (
      options.checkResidentOwner &&
      lifecycle?.status === LedgerServiceLifecycleStatus.STOPPED
    ) {
      // A graceful stop releases the claim before closing the session.
      // The lifecycle retains its exact ID even after a lost stop reply.
      stoppedSession = {
        serviceId,
        sessionId: lifecycle.sessionId,
        sessionRoot: options.layout.sessionPath,
      };
    }
    if (options.rollbackBoundary) {
      // The activation driver dropped its store access before this read.
      // Recheck authority even for a clean shutdown or an empty lifecycle.
      if (!ownership) {
        const authority = await createCoordinatorAuthority({
          db,
          tableName: options.layout.executionLedgerTable,
        }).get({ appId: options.appId });
        if (authority?.status === CoordinatorAuthorityStatus.ACTIVE)
          throw new Error('Coordinator authority changed during rollback.');
      } else if (absentResidentOwner) abandoned = ownership;
    }
    if (!lifecycle && !ownership) return null;
    observation = Object.freeze({
      status: lifecycle?.status || 'UNKNOWN',
      artifactId: lifecycle?.artifactId,
      revisionId: lifecycle?.revisionId,
      generation: lifecycle?.generation,
      ownerKind: ownership?.ownerKind,
      ownerGeneration: ownership?.generation,
      session,
      ...(absentClaim ? { absentManualOwner: absentClaim } : {}),
      ...(absentResidentOwner ? { absentResidentOwner: true } : {}),
      ...(processId === undefined ? {} : { processId }),
      currentOwner:
        lifecycle?.sessionId !== undefined &&
        lifecycle.sessionId === ownership?.sessionId,
    });
  } finally {
    await db?.close?.();
  }
  // Closing access can itself wait on a store host. This last veto uses the
  // exact claim checked above, without exposing its session ID in status.
  if (
    (abandoned &&
      !(await localOwnerAbsent(abandoned, options.layout.sessionPath))) ||
    (stoppedSession && !(await localSessionEndpointsAbsent(stoppedSession)))
  )
    throw new Error('Cannot confirm both resident endpoints are absent.');
  return observation;
}

/**
 * Refuse service management unless the resident layout and every explicit
 * override agree with the active packaged storage authority. This turns a
 * silent split-ledger failure into an actionable boundary error.
 * @param {Readonly<Record<string, string>>} layout - Derived systemd service layout.
 * @param {Readonly<Record<string, string>> | undefined} packagedStorage - Active packaged bootstrap authority.
 * @param {Record<string, string | undefined>} environment - Ambient explicit overrides.
 * @returns {void} - Returns after exact agreement is established.
 */
function assertSharedPackagedStorage(layout, packagedStorage, environment) {
  if (!packagedStorage) {
    throw new Error(
      'Systemd user-service management requires packaged app storage context.',
    );
  }
  for (const key of PACKAGED_STORAGE_LAYOUT_KEYS) {
    if (packagedStorage[key] !== layout[key]) {
      throw new Error(
        `Packaged app storage disagrees with the systemd service layout at ${key}.`,
      );
    }
  }
  if (packagedStorage.appRoot !== layout.serviceRoot) {
    throw new Error(
      'Packaged app storage disagrees with the systemd service application root.',
    );
  }

  const legacyNames = LEGACY_PACKAGED_STORAGE_ENVIRONMENT_VARIABLES.filter(
    (name) => environment[name] !== undefined,
  );
  if (legacyNames.length > 0) {
    throw new Error(
      `Legacy Wharfie storage overrides are not supported for packaged service management: ${legacyNames.join(', ')}.`,
    );
  }
  const environmentDataRoot =
    environment[LOCAL_APP_DATA_ROOT_ENVIRONMENT_VARIABLE];
  if (
    environmentDataRoot !== undefined &&
    environmentDataRoot !== layout.dataRoot
  ) {
    throw new Error(
      `${LOCAL_APP_DATA_ROOT_ENVIRONMENT_VARIABLE} disagrees with active packaged storage authority.`,
    );
  }
}

/**
 * Create the packaged Linux systemd user-service operator. Construction is
 * side-effect free; every method resolves embedded identity lazily.
 * @param {Record<string, any>} [options] - Testable host adapters and roots.
 * @returns {Readonly<{install: () => Promise<Record<string, any>>, converge: (guard?: {retainedTransition?: string}) => Promise<Record<string, any>>, update: (input?: {drain?: boolean, fromArtifactId?: string, drainGuard?:unknown}) => Promise<Record<string, any>>, rollback: () => Promise<Record<string, any>>, recover: () => Promise<Record<string, any>>, prune: () => Promise<Record<string, any>>, purge: (input?: {confirmation?: string}) => Promise<Record<string, any>>, start: () => Promise<Record<string, any>>, stop: () => Promise<Record<string, any>>, restart: () => Promise<Record<string, any>>, status: (options?: {retainedTransition?: boolean}) => Promise<Record<string, any>>, withLockedStatus:(request:{retainedTransition?:boolean},handler:(status:Record<string,any>)=>Promise<Record<string,any>>)=>Promise<Record<string,any>>, uninstall: () => Promise<Record<string, any>>}>} - Service operations.
 */
export function createSystemdUserServiceOperator(options = {}) {
  const platform = options.platform || process.platform;
  const architecture = options.architecture || process.arch;
  const nodeVersion = options.nodeVersion || process.versions.node;
  const artifactPath =
    options.artifactPath ||
    getRunningExecutablePath({ platform, execPath: process.execPath });
  const environment = options.environment || process.env;
  const getHomeDirectory =
    options.getHomeDirectory || (() => userInfo().homedir);
  const homeDirectory = getHomeDirectory();
  const explicitDataRoot = options.dataRoot;
  const configRoot = options.configRoot ?? path.join(homeDirectory, '.config');
  const fsOps = options.fsOps || fsp;
  const readPackagedStorage =
    options.getLocalAppStorageLayout || getLocalAppStorageLayout;
  const execute = options.execute || runProcess;
  const readPair =
    options.readEmbeddedRevisionRuntimePair || readEmbeddedRevisionRuntimePair;
  const inspectBytes = options.inspectArtifactBytes || inspectArtifactBytes;
  const getUid = options.getUid || (() => process.getuid?.());
  const getEffectiveUid =
    options.getEffectiveUid ||
    (options.getUid ? options.getUid : () => process.geteuid?.());
  const getFilesystemUid = options.getFilesystemUid || getUid;
  const acquireLock = options.acquireOperationLock || acquireOperationLock;
  const createControlDB =
    options.createActivationControlDBClient ||
    options.createControlDBClient ||
    createControlDBClient;
  const createActivationStore =
    options.createLocalApplicationActivation ||
    createLocalApplicationActivation;
  const createLedgerStore =
    options.createExecutionLedger || createExecutionLedger;
  const createPayloadStore =
    options.createLocalExecutionPayloadStore ||
    createLocalExecutionPayloadStore;
  const createActivationCoordinator =
    options.createLocalApplicationSystemdActivation ||
    createLocalApplicationSystemdActivation;
  const createToken = options.createToken || randomUUID;
  const now = options.now || (() => Date.now());
  const monotonicNow = options.monotonicNow || (() => performance.now());
  /**
   * @param {number} duration - Delay in milliseconds.
   * @returns {Promise<void>} - Resolves after the delay.
   */
  const defaultWait = (duration) =>
    new Promise((resolve) => {
      setTimeout(resolve, duration);
    });
  const wait = options.wait || defaultWait;
  const pollIntervalMs = positiveDuration(
    options.pollIntervalMs,
    'systemd user service pollIntervalMs',
    DEFAULT_POLL_INTERVAL_MS,
  );
  const startTimeoutMs = positiveDuration(
    options.startTimeoutMs,
    'systemd user service startTimeoutMs',
    DEFAULT_START_TIMEOUT_MS,
  );
  const stopTimeoutMs = positiveDuration(
    options.stopTimeoutMs,
    'systemd user service stopTimeoutMs',
    DEFAULT_STOP_TIMEOUT_MS,
  );

  /** @returns {void} - Returns on supported host. */
  function assertLinuxUserManager() {
    if (platform !== 'linux') {
      throw new Error(
        'Systemd user-service management is supported only on Linux.',
      );
    }
    const uid = getUid();
    const effectiveUid = getEffectiveUid();
    const filesystemUid = getFilesystemUid();
    if (
      !Number.isSafeInteger(uid) ||
      Number(uid) < 1 ||
      !Number.isSafeInteger(effectiveUid) ||
      Number(effectiveUid) !== Number(uid) ||
      !Number.isSafeInteger(filesystemUid) ||
      Number(filesystemUid) < 0
    ) {
      throw new Error(
        'Systemd user-service management requires one non-root real/effective local user ID.',
      );
    }
    const configuredXdgRoot = environment.XDG_CONFIG_HOME;
    if (
      configuredXdgRoot !== undefined &&
      configuredXdgRoot !== '' &&
      (typeof configuredXdgRoot !== 'string' ||
        !path.isAbsolute(configuredXdgRoot) ||
        path.resolve(configuredXdgRoot) !== configRoot)
    ) {
      const error = new Error(
        `Systemd user-service management requires XDG_CONFIG_HOME to be unset or equal ${configRoot}.`,
      );
      error.name = 'SystemdUserServiceConfigurationError';
      Object.assign(error, {
        code: 'systemd-user-service-unstable-config-root',
      });
      throw error;
    }
  }

  /** @returns {Promise<{pair: import('../../host/embedded/revision-runtime-assets.js').EmbeddedRevisionRuntimePair, layout: Readonly<Record<string, string>>, uid: number, filesystemUid: number}>} - Embedded app context. */
  async function resolveContext() {
    assertLinuxUserManager();
    const pair = await readPair();
    if (
      pair.runtime.target.platform !== platform ||
      pair.runtime.target.architecture !== architecture ||
      pair.runtime.target.nodeVersion !== nodeVersion
    ) {
      throw new Error(
        'Packaged artifact target does not match the running Linux host process.',
      );
    }
    const packagedStorage = readPackagedStorage();
    if (!packagedStorage) {
      throw new Error(
        'Systemd user-service management requires packaged app storage context.',
      );
    }
    if (
      explicitDataRoot !== undefined &&
      explicitDataRoot !== packagedStorage.dataRoot
    ) {
      throw new Error(
        'Explicit systemd user-service dataRoot disagrees with active packaged storage authority.',
      );
    }
    const uid = Number(getUid());
    const layout = createSystemdUserServiceLayout({
      appId: pair.runtime.appId,
      dataRoot: explicitDataRoot ?? packagedStorage.dataRoot,
      configRoot,
    });
    assertSharedPackagedStorage(layout, packagedStorage, environment);
    return {
      pair,
      uid,
      filesystemUid: Number(getFilesystemUid()),
      layout,
    };
  }

  /**
   * @param {string} command - Host command.
   * @param {string[]} args - Exact argv.
   * @param {number} [timeoutMs] - Remaining operation time.
   * @returns {Promise<SystemdUserServiceProcessResult>} - Process result.
   */
  async function executeHost(command, args, timeoutMs) {
    if (timeoutMs === undefined) return await execute(command, args);
    return await execute(command, args, { timeoutMs });
  }

  /**
   * @param {number | undefined} deadline - Monotonic deadline.
   * @returns {number | undefined} - Positive remaining command duration.
   */
  function remainingCommandTime(deadline) {
    if (deadline === undefined) return undefined;
    return Math.max(1, Math.ceil(deadline - monotonicNow()));
  }

  /**
   * @param {string[]} args - systemctl arguments.
   * @param {number} [timeoutMs] - Remaining operation time.
   * @returns {Promise<SystemdUserServiceProcessResult>} - Process result.
   */
  async function systemctl(args, timeoutMs) {
    return await executeHost('systemctl', ['--user', ...args], timeoutMs);
  }

  /**
   * @param {number} [timeoutMs] - Remaining operation time.
   * @returns {Promise<string[]>} - Live manager unit search path.
   */
  async function readManagerUnitPaths(timeoutMs) {
    const result = await systemctl(
      ['show', '--property=UnitPath', '--value', '--no-pager'],
      timeoutMs,
    );
    return parseSystemdUserManagerUnitPath(result.stdout);
  }

  /**
   * @param {number} uid - Current user.
   * @param {number} [timeoutMs] - Remaining operation time.
   * @returns {Promise<boolean>} - Current linger state.
   */
  async function readLinger(uid, timeoutMs) {
    const result = await executeHost(
      'loginctl',
      ['show-user', String(uid), '--property=Linger', '--value', '--no-pager'],
      timeoutMs,
    );
    const value = result.stdout.trim();
    if (value === 'yes') return true;
    if (value === 'no') return false;
    throw new Error('Systemd returned an invalid lingering state.');
  }

  /**
   * @param {number} uid - Current user.
   * @returns {Promise<void>} - Resolves only with boot-persistent user manager.
   */
  async function assertLinger(uid) {
    if (!(await readLinger(uid))) {
      throw new Error(
        `Systemd lingering is required for boot persistence; enable it for uid ${uid} before installing.`,
      );
    }
  }

  /**
   * @param {Readonly<Record<string, string>>} layout - Installed layout.
   * @param {number} [timeoutMs] - Remaining operation time.
   * @returns {Promise<Readonly<Record<string, any>>>} - Manager state.
   */
  async function readSystemd(layout, timeoutMs) {
    const args = ['show', layout.unitName, '--no-pager'];
    for (const property of SYSTEMD_SHOW_PROPERTIES) {
      args.push(`--property=${property}`);
    }
    const result = await systemctl(args, timeoutMs);
    return parseSystemdUserServiceStatus(result.stdout);
  }

  /**
   * @param {Readonly<Record<string, string>>} layout - Original local namespace.
   * @param {{checkResidentOwner?: boolean, checkManualOwner?: boolean, rollbackBoundary?: boolean}} checks - Additional endpoint proofs.
   * @returns {ReturnType<typeof readRuntimeState>} - Redacted local observation.
   */
  function observeRuntime(layout, checks) {
    return (options.readRuntimeState || readRuntimeState)({
      layout,
      appId: layout.appId,
      fsOps,
      ...checks,
      ...(options.createControlDBClient
        ? { createDB: options.createControlDBClient }
        : {}),
      ...(options.probeLocalServiceSession
        ? { probeSession: options.probeLocalServiceSession }
        : {}),
    });
  }

  /**
   * A poll can start just before the deadline and exhaust its remaining
   * budget inside systemctl. Keep the last complete observation in that
   * case; earlier failures and failures before any observation still surface.
   * @template T
   * @param {number} deadline - Overall monotonic deadline.
   * @param {boolean} observed - Whether a previous poll completed.
   * @param {() => Promise<T>} read - Bounded status query.
   * @returns {Promise<T | undefined>} - Complete result, or an expired poll.
   */
  async function pollObservation(deadline, observed, read) {
    if (observed && monotonicNow() >= deadline) return;
    try {
      return await read();
    } catch (error) {
      if (observed && monotonicNow() >= deadline) return;
      throw error;
    }
  }

  /**
   * @param {Readonly<Record<string, any>>} installation - Installed state.
   * @param {'healthy'|'stopped'} expected - Required health.
   * @param {number} timeoutMs - Bound.
   * @param {Readonly<Record<string, any>>} integrity - Preverified selection.
   * @returns {Promise<Record<string, any>>} - Matching status.
   */
  async function waitForHealth(installation, expected, timeoutMs, integrity) {
    const attempts = Math.ceil(timeoutMs / pollIntervalMs) + 1;
    const deadline = monotonicNow() + timeoutMs;
    /** @type {Record<string, any> | undefined} */
    let last;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const next = await pollObservation(deadline, !!last, () =>
        observeInstallation(installation, { integrity, deadline }),
      );
      if (!next) break;
      last = next;
      if (last.health === expected) return last;
      const remaining = deadline - monotonicNow();
      if (remaining <= 0) break;
      if (attempt + 1 < attempts) {
        await wait(Math.min(pollIntervalMs, Math.ceil(remaining)));
      }
    }
    const error = new Error(
      `Systemd user service did not become ${expected} within ${timeoutMs}ms (last state: ${last?.health || 'unknown'}).`,
    );
    error.name = 'SystemdUserServiceHealthTimeoutError';
    Object.assign(error, {
      code: 'systemd-user-service-health-timeout',
      expected,
      status: last,
    });
    throw error;
  }

  /**
   * Wait only for systemd to stop supervising a process. Durable READY state
   * may be stale after SIGKILL or power loss and is reported separately; it
   * must not prevent a data-preserving stop or uninstall from converging.
   * @param {Readonly<Record<string, any>>} installation - Installed state.
   * @param {number} timeoutMs - Bound.
   * @param {boolean} [resetFailure] - Stop/disable can leave a failed unit failed.
   * @returns {Promise<Readonly<Record<string, any>>>} - Inactive manager state.
   */
  async function waitForSystemdInactive(
    installation,
    timeoutMs,
    resetFailure = false,
  ) {
    const attempts = Math.ceil(timeoutMs / pollIntervalMs) + 1;
    const deadline = monotonicNow() + timeoutMs;
    /** @type {Readonly<Record<string, any>> | undefined} */
    let last;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const next = await pollObservation(deadline, !!last, () =>
        readSystemd(installation.layout, remainingCommandTime(deadline)),
      );
      if (!next) break;
      last = next;
      if (resetFailure && last.activeState === 'failed') {
        const { layout } = installation;
        if (
          !hasExpectedEffectiveUnit(last, layout) ||
          last.mainPid !== 0 ||
          (
            await inspectFixedUnitFile({
              fsOps,
              layout,
              uid: Number(getFilesystemUid()),
            })
          ).state !== 'managed'
        ) {
          throw new Error(
            'Cannot reset failure without the exact stopped managed unit.',
          );
        }
        resetFailure = false;
        await systemctl(['reset-failed', layout.unitName]);
        const afterReset = await pollObservation(deadline, true, () =>
          readSystemd(layout, remainingCommandTime(deadline)),
        );
        if (!afterReset) break;
        last = afterReset;
      }
      if (last.activeState === 'inactive') return last;
      const remaining = deadline - monotonicNow();
      if (remaining <= 0) break;
      if (attempt + 1 < attempts) {
        await wait(Math.min(pollIntervalMs, Math.ceil(remaining)));
      }
    }
    const error = new Error(
      `Systemd user service did not become inactive within ${timeoutMs}ms (last state: ${last?.activeState || 'unknown'}).`,
    );
    error.name = 'SystemdUserServiceStopTimeoutError';
    Object.assign(error, {
      code: 'systemd-user-service-stop-timeout',
      status: last,
    });
    throw error;
  }

  /**
   * @param {string} action - Operation.
   * @param {string} outcome - Result.
   * @param {Record<string, any>} status - Final status.
   * @returns {Record<string, any>} - Stable receipt.
   */
  function createReceipt(action, outcome, status) {
    return {
      schemaVersion: SERVICE_RESULT_SCHEMA_VERSION,
      kind: SERVICE_RESULT_KIND,
      action,
      requestStatus: 'fulfilled',
      appId: status.appId,
      outcome,
      unit: status.unit,
      health: status.health,
      activeArtifactId: status.installation?.activeArtifactId || null,
      activeRevisionId: status.installation?.activeRevisionId || null,
      rollbackArtifactId: status.installation?.previousArtifactId || null,
      rollbackRevisionId: status.installation?.previousRevisionId || null,
    };
  }

  /**
   * @template T
   * @param {import('../../storage/base.js').DBClient | undefined} db - Open DB.
   * @param {() => Promise<T>} handler - DB-scoped work.
   * @returns {Promise<T>} Result after close.
   */
  async function withOpenControlDB(db, handler) {
    /** @type {T | undefined} */
    let result;
    /** @type {unknown} */
    let handlerError;
    let handlerFailed = false;
    try {
      result = await handler();
    } catch (error) {
      handlerFailed = true;
      handlerError = error;
    }
    /** @type {unknown} */
    let closeError;
    let closeFailed = false;
    try {
      await db?.close?.();
    } catch (error) {
      closeFailed = true;
      closeError = error;
    }
    if (handlerFailed && closeFailed) {
      throw new AggregateError(
        [handlerError, closeError],
        'Systemd activation convergence and control-store close both failed.',
      );
    }
    if (handlerFailed) throw handlerError;
    if (closeFailed) throw closeError;
    return /** @type {T} */ (result);
  }

  /**
   * Control-store access for one activation, which stops one resident and
   * starts another while it runs. At most one process may hold the store's
   * LMDB environment (lmdb-holder-lock.js), and a resident holds it for its
   * whole life, so the activation must never keep its own environment open
   * across a resident's stop or start. Each call goes through the store as
   * it is held at that moment:
   *
   * - while a resident runs (before its stop, after its successor starts),
   *   through that resident's store host, writes included (routeWrites);
   * - while none runs (between stop and start), natively, under the
   *   exclusive holder lock.
   *
   * `suspend` drops the current access; the driver calls it before every
   * systemctl stop or start, and the next call resolves the store again.
   * @param {{layout: Readonly<Record<string, string>>}} context - App context.
   * @returns {Promise<{db: import('../../storage/base.js').DBClient, suspend: () => Promise<void>}>} - Activation DB and its suspend point.
   */
  async function openActivationControlAccess(context) {
    const open = async () =>
      await createControlDB('lmdb', {
        path: context.layout.controlPath,
        ledgerTable: context.layout.executionLedgerTable,
        routeWrites: true,
      });
    const first = await open();
    /** @type {Promise<import('../../storage/base.js').DBClient> | undefined} */
    let current = Promise.resolve(first);
    const resolveCurrent = () => {
      current ??= open().catch((error) => {
        current = undefined;
        throw error;
      });
      return current;
    };
    const suspend = async () => {
      const previous = current;
      current = undefined;
      if (previous) await (await previous).close?.();
    };
    /**
     * @param {'get'|'query'|'queryPage'|'put'|'update'|'remove'|'batchWrite'|'transactionWrite'} method - DB method.
     * @returns {(params: any) => Promise<any>} - Call on the current access.
     */
    const call = (method) => async (params) => {
      const pending = resolveCurrent();
      try {
        return await /** @type {any} */ (await pending)[method](params);
      } catch (error) {
        // A lost connection to a resident's host stays lost; the next call
        // resolves the store again instead of reusing it.
        if (
          /** @type {{code?: unknown}} */ (error)?.code ===
            'local-store-host-read' &&
          current === pending
        ) {
          current = undefined;
          await (await pending).close?.().catch(() => undefined);
        }
        throw error;
      }
    };
    const db = brandDBClient(
      {
        get: call('get'),
        query: call('query'),
        queryPage: call('queryPage'),
        put: call('put'),
        update: call('update'),
        remove: call('remove'),
        batchWrite: call('batchWrite'),
        transactionWrite: call('transactionWrite'),
        close: suspend,
      },
      readDBClientAdapterIdentity(first),
    );
    return {
      db,
      suspend,
    };
  }

  /**
   * @param {LockedActivationRuntime['control']} control - Locked control store.
   * @param {string} appId - Exact application.
   * @returns {Promise<Readonly<Record<string, any>>>} - Admission proof.
   */
  async function readAdmission(control, appId) {
    return projectAdmission(
      await createCoordinatorQuiescenceBarrier(control).get({ appId }),
    );
  }

  /**
   * A pin is compatible only when both artifacts share that revision.
   * @param {Readonly<Record<string, any>>} admission - Current admission.
   * @param {Readonly<Record<string, any>>} source - Original B.
   * @param {Readonly<Record<string, any>>} target - Retained A.
   * @returns {boolean} - Whether rollback may proceed.
   */
  function rollbackAdmissionOpen(admission, source, target) {
    return (
      admission.state === 'OPEN' &&
      admission.drain === null &&
      (admission.revisionId === null ||
        (admission.revisionId === source.revisionId &&
          admission.revisionId === target.revisionId))
    );
  }

  /** @typedef {Readonly<{sessionId:string, authorityId:string, admissionVersion:number, generation:number}>} ReadyRollbackResident */

  /**
   * A legacy B may have reached READY during QUIESCING. Verify the actual
   * owner, not just its redacted status. Only the original ACQUIRE can
   * identify the resident's epoch; a takeover can reuse its coordinator ID.
   * @param {Readonly<Record<string, string>>} layout - Service namespace.
   * @param {Readonly<Record<string, any>>} pending - Target-only rollback.
   * @param {Readonly<Record<string, any>>} systemd - Running unit.
   * @param {Readonly<Record<string, any>> | null} runtime - Observed lifecycle.
   * @returns {Promise<ReadyRollbackResident | null>} - Private stop evidence.
   */
  async function readyRollbackResident(layout, pending, systemd, runtime) {
    if (
      !pending.transition?.retryTarget ||
      !runtime ||
      !canStopReadyRollbackSource(
        pending.phase,
        systemd,
        runtime,
        pending.transition.source,
      )
    )
      return null;
    const { source, target, transitionId } = pending.transition;
    const { appId, sessionPath: sessionRoot } = layout;
    const serviceId = createLedgerServiceId({ appId });
    const db = await createControlDB('lmdb', {
      path: layout.controlPath,
      readOnly: true,
    });
    const proof = await withOpenControlDB(db, async () => {
      const control = { db, tableName: layout.executionLedgerTable };
      const coordinator = createCoordinatorAuthority(control);
      const owner = await createLedgerServiceOwnership(control).getOwnership({
        serviceId,
      });
      const lifecycle = await createLedgerServiceLifecycle(control).get({
        serviceId,
      });
      const authority = await coordinator.get({ appId });
      if (
        owner?.ownerKind !== LedgerServiceOwnerKind.RESIDENT ||
        owner.scopeId !== getLocalServiceSessionScopeId({ sessionRoot }) ||
        owner.principalId !== getLocalServiceSessionPrincipalId() ||
        owner.generation !== runtime.ownerGeneration ||
        lifecycle?.status !== LedgerServiceLifecycleStatus.READY ||
        lifecycle.sessionId !== owner.sessionId ||
        lifecycle.generation !== runtime.generation ||
        !hasSameReleaseReference(lifecycle, source) ||
        authority?.status !== CoordinatorAuthorityStatus.ACTIVE ||
        authority.coordinatorId !== owner.sessionId
      )
        return null;
      // Replay the resident's original request on the read-only handle,
      // not a successor's acquisitionRequestId (even for the same ID).
      const acquired = await coordinator.acquire({
        appId,
        coordinatorId: owner.sessionId,
        requestId: `coordinator-authority:acquire:${owner.sessionId}`,
      });
      const activation = await createActivationStore(control).get({ appId });
      const admission = await readAdmission(control, appId);
      if (
        acquired.applied ||
        acquired.authority.authorityId !== authority.authorityId ||
        activation?.phase !== LocalApplicationActivationPhase.QUIESCING ||
        !activation.transition?.retryTarget ||
        activation.transition.transitionId !== transitionId ||
        activation.recordVersion !== pending.recordVersion ||
        !hasSameReleaseReference(activation.selected, source) ||
        !hasSameReleaseReference(activation.desired, target) ||
        !rollbackAdmissionOpen(admission, source, target)
      )
        return null;
      return {
        sessionId: owner.sessionId,
        authorityId: authority.authorityId,
        admissionVersion: admission.version,
        generation: lifecycle.generation,
      };
    });
    if (!proof) return null;
    // The store host can take time to disconnect. Probe again afterwards.
    const [session, command] = await probeLocalServiceSessionEndpoints({
      serviceId,
      sessionRoot,
      sessionId: proof.sessionId,
    });
    return session.status === 'active' &&
      session.processId === systemd.mainPid &&
      command.status === 'active'
      ? proof
      : null;
  }

  /**
   * Read both durable activation state and the app-scoped admission barrier
   * from one read-only control-store handle.
   * @param {{pair: import('../../host/embedded/revision-runtime-assets.js').EmbeddedRevisionRuntimePair, layout: Readonly<Record<string, string>>, filesystemUid: number}} context - App context.
   * @param {boolean} [includeDrain] - Prove the prior managed watermark.
   * @returns {Promise<Readonly<{activation: Readonly<Record<string, any>> | null, admission: import('../../ledger/records/quiescence-barrier.js').CoordinatorQuiescenceBarrierSnapshot | null, close?:Readonly<Record<string,any>>|null}>>} Control snapshot.
   */
  async function readControlStateSnapshot(context, includeDrain = false) {
    try {
      await assertRealPath(
        fsOps,
        context.layout.controlPath,
        'directory',
        'Systemd user-service control root',
        context.filesystemUid,
      );
    } catch (error) {
      if (hasCode(error, 'ENOENT')) {
        return Object.freeze({ activation: null, admission: null });
      }
      throw error;
    }
    /** @type {import('../../storage/base.js').DBClient} */
    let db;
    try {
      db = await createControlDB('lmdb', {
        path: context.layout.controlPath,
        readOnly: true,
      });
    } catch (error) {
      // As without the directory: the first startup published no volume yet.
      if (isMissingReadOnlyStore(error)) {
        return Object.freeze({ activation: null, admission: null });
      }
      throw error;
    }
    return await withOpenControlDB(db, async () => {
      const control = { db, tableName: context.layout.executionLedgerTable };
      const { appId } = context.pair.runtime;
      const [activation, admission] = await Promise.all([
        createActivationStore({ ...control, now }).get({ appId }),
        createCoordinatorQuiescenceBarrier(control).get({ appId }),
      ]);
      return Object.freeze({
        activation,
        admission,
        ...(includeDrain
          ? { close: await managedClose(control, admission) }
          : {}),
      });
    });
  }

  /**
   * @param {Readonly<Record<string, any>>} installation - Exact selected receipt.
   * @param {Readonly<Record<string, any>>} integrity - Verified bytes.
   * @param {{repairInactive?: boolean, guardedRollback?: boolean}} [options] - Repair policy for the existing ACTIVE selection.
   * @returns {Promise<'healthy'|'failed'>} - Definitive activation result.
   */
  async function waitForActivationOutcome(
    installation,
    integrity,
    options = {},
  ) {
    const attempts = Math.ceil(startTimeoutMs / pollIntervalMs) + 1;
    const deadline = monotonicNow() + startTimeoutMs;
    /** @type {Record<string, any> | undefined} */
    let last;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const next = await pollObservation(deadline, !!last, () =>
        observeInstallation(installation, {
          integrity,
          deadline,
          guardedRollback: options.guardedRollback,
        }),
      );
      if (!next) break;
      last = next;
      if (last.health === 'healthy') return 'healthy';
      // A transient STOPPING or inconclusive probe is neither a definitive
      // failure nor a reason to abandon the wait. At timeout the caller
      // validates the last observation and probes the source independently.
      const exited =
        last.health === 'failed' ||
        last.health === 'stopped' ||
        ((options.repairInactive || options.guardedRollback) &&
          last.integrity.status === 'verified' &&
          last.systemd.activeState === 'inactive' &&
          last.systemd.mainPid === 0);
      if (
        exited &&
        (!options.guardedRollback ||
          isVerifiedUnreadySource(last, installation.current))
      ) {
        return 'failed';
      }
      const remaining = deadline - monotonicNow();
      if (remaining <= 0) break;
      if (attempt + 1 < attempts) {
        await wait(Math.min(pollIntervalMs, Math.ceil(remaining)));
      }
    }
    const error = new Error(
      `Systemd user service activation remained ${last?.health || 'unknown'} after ${startTimeoutMs}ms.`,
    );
    error.name = 'SystemdUserServiceHealthTimeoutError';
    Object.assign(error, {
      code: 'systemd-user-service-health-timeout',
      expected: 'healthy-or-failed',
      status: last,
    });
    throw error;
  }

  /**
   * Construct a narrow no-lock physical driver. The caller holds the single
   * kernel operation lock for the complete DB and host convergence.
   * @param {{pair: import('../../host/embedded/revision-runtime-assets.js').EmbeddedRevisionRuntimePair, layout: Readonly<Record<string, string>>, uid: number, filesystemUid: number}} context - App context.
   * @param {import('../../storage/base.js').DBClient} db - Open fixed control DB.
   * @param {ReturnType<typeof createLocalApplicationActivation>} activation - Activation store.
   * @param {() => Promise<void>} suspendControl - Drop this activation's store access before a resident stops or starts.
   * @param {LockedActivationRuntime['ledger']} ledger - Work directory for selection checks.
   * @returns {Readonly<Record<string, Function>>} - Physical driver methods.
   */
  function createActivationDriver(
    context,
    db,
    activation,
    suspendControl,
    ledger,
  ) {
    const appId = context.pair.runtime.appId;
    const tableName = context.layout.executionLedgerTable;

    /** @param {Readonly<Record<string, any>>} input - Driver input. @returns {void} - Validates app scope. */
    function assertApp(input) {
      if (input.appId !== appId) {
        throw new Error('Systemd activation driver application mismatch.');
      }
    }

    /**
     * Refresh only a stale cache whose loaded source and local unit bytes are
     * both already exact. Missing local bytes are repaired later by selection
     * convergence, after the exact cached unit has safely stopped.
     * @param {Readonly<Record<string, any>>} observed - Manager observation.
     * @returns {Promise<Readonly<Record<string, any>>>} - Revalidated manager state.
     */
    async function refreshExactStaleUnit(observed) {
      if (
        !hasExpectedUnitSource(observed, context.layout) ||
        observed.needDaemonReload !== true
      ) {
        return observed;
      }
      const unitFile = await inspectFixedUnitFile({
        fsOps,
        layout: context.layout,
        uid: context.filesystemUid,
      });
      if (unitFile.state !== 'managed') return observed;
      await systemctl(['daemon-reload']);
      return await readSystemd(context.layout);
    }

    /**
     * @param {Readonly<Record<string, any>>} observed - Manager observation.
     * @returns {boolean} - Whether loaded source identity is safe for stop proof.
     */
    function hasExpectedStopUnit(observed) {
      return (
        hasExpectedEffectiveUnit(observed, context.layout) ||
        (hasExpectedUnitSource(observed, context.layout) &&
          observed.needDaemonReload === true)
      );
    }

    /**
     * No active authority may survive the stop. For a graceful stop require
     * release of the exact observed epoch and the same STOPPED generation.
     * @param {Readonly<Record<string, any>>} source - Original release.
     * @param {Readonly<Record<string, any>>} target - Requested release.
     * @param {ReadyRollbackResident | null} [stopped] - Previously live B.
     */
    async function assertRollbackIdle(source, target, stopped) {
      assertLocalApplicationQuiescent(
        await inspectLocalApplicationQuiescence({ ledger, appId }),
      );
      const control = { db, tableName };
      const admission = await readAdmission(control, appId);
      const authority = await createCoordinatorAuthority(control).get({
        appId,
      });
      if (
        !rollbackAdmissionOpen(admission, source, target) ||
        authority?.status === CoordinatorAuthorityStatus.ACTIVE
      )
        throw new Error(
          'Rollback requires compatible open admission and released coordinator authority.',
        );
      if (stopped) {
        const serviceId = createLedgerServiceId({ appId });
        const lifecycle = await createLedgerServiceLifecycle(control).get({
          serviceId,
        });
        const owner = await createLedgerServiceOwnership(control).getOwnership({
          serviceId,
        });
        if (
          authority?.status !== CoordinatorAuthorityStatus.RELEASED ||
          authority.authorityId !== stopped.authorityId ||
          admission.version !== stopped.admissionVersion ||
          owner !== null ||
          lifecycle?.status !== LedgerServiceLifecycleStatus.STOPPED ||
          lifecycle.generation !== stopped.generation ||
          lifecycle.sessionId !== stopped.sessionId ||
          !hasSameReleaseReference(lifecycle, source) ||
          !(await localSessionEndpointsAbsent({
            serviceId,
            sessionRoot: context.layout.sessionPath,
            sessionId: stopped.sessionId,
          }))
        )
          throw new Error(
            'Cannot confirm graceful release by the rollback source.',
          );
      }
    }

    /**
     * The work scan, store handoff and any reset can all outlive a negative
     * probe. Re-read the unit and runtime after those awaits.
     * @param {Readonly<Record<string, any>>} source - Original unhealthy release.
     * @param {Readonly<Record<string, any>>} observed - Previously verified unit.
     * @param {Readonly<Record<string, any>> | null} prior - Previously verified lifecycle and claim.
     * @param {Readonly<Record<string, any>>} [target] - Present only for startup.
     */
    async function confirmRollbackUnitBoundary(
      source,
      observed,
      prior,
      target,
    ) {
      const { layout } = context;
      const unit = await inspectFixedUnitFile({
        fsOps,
        layout,
        uid: context.filesystemUid,
      });
      const systemd = await readSystemd(layout);
      const runtime = await observeRuntime(layout, {
        checkResidentOwner: true,
        rollbackBoundary: true,
      });
      if (
        unit.state !== 'managed' ||
        !hasExpectedEffectiveUnit(systemd, layout) ||
        systemd.unitFileState !== 'enabled' ||
        systemd.mainPid !== observed.mainPid ||
        systemd.activeState !== observed.activeState ||
        runtime?.generation !== prior?.generation ||
        runtime?.ownerGeneration !== prior?.ownerGeneration ||
        !(target
          ? systemd.mainPid === 0 &&
            canResumeRollbackActivation(systemd, runtime, source, target)
          : canStopRestartedRollbackUnit(systemd, runtime, source))
      )
        throw new Error(
          'Cannot verify the unit or resident at the rollback boundary.',
        );
    }

    /**
     * An enabled unit may have been started by systemd after an interrupted
     * rollback. Never apply the ordinary stop/repair path to an unknown PID.
     * @param {Readonly<Record<string, any>>} pending - Locked retry snapshot.
     */
    async function stopRestartedRollbackUnit(pending) {
      const { layout } = context;
      const observed = await readSystemd(layout);
      if (observed.activeState === 'inactive') return;
      const { source, target, transitionId } = pending.transition;
      const selected =
        pending.phase === LocalApplicationActivationPhase.SELECTED;
      const projection = {
        appId,
        current: selected ? target : source,
        previous: selected ? source : target,
      };
      const verifyRestart = async () => {
        const durable = await activation.get({ appId });
        if (
          !['QUIESCING', 'QUIESCENT', 'SELECTED'].includes(pending.phase) ||
          durable?.phase !== pending.phase ||
          durable?.transition?.transitionId !== transitionId ||
          !durable.transition.retryTarget ||
          !hasSameReleaseReference(durable.selected, projection.current) ||
          !hasSameReleaseReference(durable.transition.source, source) ||
          !hasSameReleaseReference(durable.transition.target, target)
        )
          throw new Error(
            'Cannot verify the pending rollback or managed unit.',
          );
        if (pending.phase === LocalApplicationActivationPhase.QUIESCENT) {
          const installation = await readInstallation(
            layout,
            context.uid,
            context.filesystemUid,
            context.pair.runtime.target,
          );
          const snapshot = await readStatusObservationSnapshot(
            context,
            durable,
            installation,
            await readUninstallMarker(context, installation),
            target,
            null,
            false,
            true,
          );
          const publication = quiescentRollbackPublication(snapshot);
          if (!publication)
            throw new Error(
              'Cannot verify the interrupted rollback publication.',
            );
          return { systemd: snapshot.systemd, publication };
        }
        const manager = await inspectStatusManagerPaths(context);
        if (manager.state !== 'available' || !manager.includesFixedPath)
          throw new Error('Cannot verify the managed unit search path.');
        const verified = await verifyPhysicalSelection(context, projection);
        if (await readUninstallMarker(context, verified.installation))
          throw new Error('Cannot stop a unit pending uninstall.');
        return { systemd: verified.systemd, publication: null };
      };
      const runtime = await observeRuntime(layout, {
        checkResidentOwner: true,
      });
      const ready = await readyRollbackResident(
        layout,
        pending,
        observed,
        runtime,
      );
      if (
        !hasExpectedEffectiveUnit(observed, layout) ||
        (!ready && !canStopRestartedRollbackUnit(observed, runtime, source))
      )
        throw new Error('Cannot verify a restarted rollback unit.');
      if (ready) {
        assertLocalApplicationQuiescent(
          await inspectLocalApplicationQuiescence({ ledger, appId }),
        );
      } else await assertRollbackIdle(source, target);
      const { systemd: verified, publication } = await verifyRestart();
      if (
        observed.mainPid !== verified.mainPid ||
        observed.activeState !== verified.activeState ||
        !(ready
          ? canStopReadyRollbackSource(pending.phase, verified, runtime, source)
          : canStopRestartedRollbackUnit(verified, runtime, source))
      )
        throw new Error('The managed unit changed during rollback recovery.');
      await suspendControl();
      if (ready) {
        const latest = await verifyPhysicalSelection(context, projection);
        if (await readUninstallMarker(context, latest.installation))
          throw new Error('Cannot stop a unit pending uninstall.');
        const current = await readyRollbackResident(
          layout,
          pending,
          latest.systemd,
          runtime,
        );
        const unit = await readSystemd(layout);
        if (
          current?.sessionId !== ready.sessionId ||
          current.authorityId !== ready.authorityId ||
          current.admissionVersion !== ready.admissionVersion ||
          !hasExpectedEffectiveUnit(unit, layout) ||
          !canStopReadyRollbackSource(pending.phase, unit, runtime, source)
        )
          throw new Error('The ready rollback source changed before stop.');
      } else await confirmRollbackUnitBoundary(source, verified, runtime);
      await systemctl(['stop', layout.unitName]);
      await waitForSystemdInactive({ layout }, stopTimeoutMs, true);
      if ((await verifyRestart()).publication !== publication)
        throw new Error('The rollback publication changed during stop.');
      await assertRollbackIdle(source, target, ready);
      // ensureStopped repeats the independent PID-zero and owner proof.
    }

    return Object.freeze({
      /** @param {Readonly<Record<string, any>>} input - Staging request. @returns {Promise<void>} - Resolves after staging. */
      async stageRelease(input) {
        assertApp(input);
        const artifact = await inspectBytes(artifactPath);
        if (
          input.release.revisionId !== context.pair.runtime.revisionId ||
          input.release.artifactId !== artifact.artifactId
        ) {
          throw new Error(
            'Systemd activation can stage only the exact invoking packaged artifact.',
          );
        }
        await ensureManagedServiceRoot(
          fsOps,
          context.layout,
          context.filesystemUid,
        );
        const staged = await stageRelease({
          fsOps,
          layout: context.layout,
          uid: context.filesystemUid,
          artifactPath,
          artifact,
          pair: context.pair,
          installedAt: now(),
          token: createToken(),
          inspectBytes,
        });
        if (!hasSameReleaseReference(staged, input.release)) {
          throw new Error(
            'Staged systemd release disagrees with the activation target.',
          );
        }
      },

      /** @param {Readonly<Record<string, any>>} input - Verification request. @returns {Promise<void>} - Resolves after verification. */
      async verifyRelease(input) {
        assertApp(input);
        await readActivationRelease(context, input.release);
      },

      /** @param {Readonly<Record<string, any>>} input - Absence request. @returns {Promise<void>} - Resolves for absence. */
      async verifyAbsent(input) {
        assertApp(input);
        await verifyPhysicalAbsence(context);
      },

      /** @param {Readonly<Record<string, any>>} input - Stop request. @returns {Promise<void>} - Resolves after stop. */
      async stopService(input) {
        assertApp(input);
        if (input.unhealthyRollback) {
          await stopRestartedRollbackUnit(input.unhealthyRollback);
          return;
        }
        const systemd = await refreshExactStaleUnit(
          await readSystemd(context.layout),
        );
        if (systemd.loadState === 'not-found') {
          if (systemd.activeState !== 'inactive') {
            throw new Error(
              'Systemd reported an active service without loaded unit wiring.',
            );
          }
          return;
        }
        if (!hasExpectedStopUnit(systemd)) {
          throw new Error(
            'Systemd loaded different or stale wiring while activation tried to stop the service.',
          );
        }
        const wasFailed =
          systemd.activeState === 'failed' || systemd.result === 'failed';
        let stopped = systemd;
        if (systemd.activeState !== 'inactive') {
          // The stopping resident would cut a connection through its host.
          await suspendControl();
          await systemctl(['stop', context.layout.unitName]);
          stopped = await readSystemd(context.layout, stopTimeoutMs);
        }
        // A failed unit can stay failed after stop, and a running resident can
        // fail during stop. Clear that state (and the start-rate counter)
        // before requiring inactivity, only on the same managed unit.
        if (wasFailed || stopped.activeState === 'failed') {
          if (!hasExpectedStopUnit(stopped)) {
            throw new Error(
              'Systemd activation cannot reset failure on different unit wiring.',
            );
          }
          await systemctl(['reset-failed', context.layout.unitName]);
        }
        if (stopped.activeState !== 'inactive') {
          await waitForSystemdInactive(
            { layout: context.layout },
            stopTimeoutMs,
          );
        }
      },

      /** @param {Readonly<Record<string, any>>} input - Inactivity proof request. @returns {Promise<void>} - Resolves for inactive service. */
      async proveServiceInactive(input) {
        assertApp(input);
        if (input.unhealthySource) {
          await requireStoppedRollbackSource(context, input.unhealthySource);
          return;
        }
        const systemd = await refreshExactStaleUnit(
          await readSystemd(context.layout),
        );
        if (
          systemd.loadState === 'not-found' &&
          systemd.activeState === 'inactive'
        ) {
          return;
        }
        if (!hasExpectedStopUnit(systemd)) {
          throw new Error(
            'Systemd activation could not prove exact service wiring before inactivity.',
          );
        }
        if (systemd.activeState !== 'inactive') {
          await waitForSystemdInactive(
            { layout: context.layout },
            stopTimeoutMs,
          );
        }
      },

      /**
       * @param {Readonly<Record<string, any>>} input - Selection request.
       * @returns {Promise<void>} Resolves after selection.
       */
      async selectRelease(input) {
        assertApp(input);
        await convergePhysicalSelection(
          context,
          activation,
          input,
          assertRollbackIdle,
        );
      },

      /**
       * @param {Readonly<Record<string, any>>} input - Projection verification.
       * @returns {Promise<void>} Resolves after verification.
       */
      async verifySelection(input) {
        assertApp(input);
        await verifyPhysicalSelection(context, input);
      },

      /**
       * @param {Readonly<Record<string, any>>} input - Activation request.
       * @returns {Promise<Readonly<{status: 'healthy'|'failed'}>>} Definitive activation outcome.
       */
      async activateRelease(input) {
        assertApp(input);
        const installation = await readInstallation(
          context.layout,
          context.uid,
          context.filesystemUid,
          context.pair.runtime.target,
        );
        if (
          !installation ||
          installation.state !== 'installed' ||
          !hasSameReleaseReference(installation.current, input.release)
        ) {
          throw new Error(
            'Systemd activation cannot start a release outside its exact installed projection.',
          );
        }
        const projection = Object.freeze({
          appId,
          current: input.release,
          previous: installation.previous
            ? Object.freeze({
                artifactId: installation.previous.artifactId,
                revisionId: installation.previous.revisionId,
              })
            : null,
        });
        const verified = await verifyPhysicalSelection(context, projection);
        await getLocalApplicationServiceStartFence({
          db,
          tableName,
          appId,
          artifactId: input.release.artifactId,
          revisionId: input.release.revisionId,
        });
        const before = await observeInstallation(verified.installation, {
          integrity: verified.integrity,
          guardedRollback: input.guardedRollback || !!input.unhealthySource,
        });
        if (before.health === 'healthy') return { status: 'healthy' };
        // A crash after markActivating can precede the very first start.
        // Until the target publishes its own lifecycle, the old source's
        // claim still needs both negative probes. A previous start may
        // already have failed, so allow its exact failed-unit retry here.
        if (input.unhealthySource) {
          if (
            before.integrity.status !== 'verified' ||
            !before.persistence.bootEnabled ||
            !canResumeRollbackActivation(
              before.systemd,
              before.runtime,
              input.unhealthySource,
              input.release,
            )
          )
            throw new Error(
              'Cannot verify the prior source before rollback startup.',
            );
          if (before.systemd.mainPid > 0) {
            await suspendControl();
            return {
              status: await waitForActivationOutcome(
                verified.installation,
                verified.integrity,
              ),
            };
          }
          await assertRollbackIdle(input.unhealthySource, input.release);
        }
        if (
          input.guardedRollback &&
          !isVerifiedUnreadySource(before, input.release)
        )
          throw new Error(
            'Cannot verify the retained rollback source runtime.',
          );
        // The resident takes the store exclusively as it starts; this
        // activation's later calls go through it.
        await suspendControl();
        if (
          before.systemd.activeState === 'failed' ||
          before.systemd.result === 'failed'
        ) {
          await systemctl(['reset-failed', context.layout.unitName]);
        }
        if (input.unhealthySource) {
          const latest = await verifyPhysicalSelection(context, projection);
          await confirmRollbackUnitBoundary(
            input.unhealthySource,
            latest.systemd,
            before.runtime,
            input.release,
          );
        }
        try {
          await systemctl(['start', context.layout.unitName]);
        } catch (error) {
          try {
            const observed = await observeInstallation(verified.installation, {
              integrity: verified.integrity,
              guardedRollback: input.guardedRollback,
            });
            if (
              observed.health === 'failed' &&
              (!input.guardedRollback ||
                isVerifiedUnreadySource(observed, input.release))
            )
              return { status: 'failed' };
          } catch {
            // The original host-command error is the only reliable evidence.
          }
          throw error;
        }
        return {
          status: await waitForActivationOutcome(
            verified.installation,
            verified.integrity,
            { guardedRollback: input.guardedRollback },
          ),
        };
      },

      /** @param {Readonly<Record<string, any>>} input - Health verification request. @returns {Promise<void>} - Resolves for exact health. */
      async verifyActiveRelease(input) {
        assertApp(input);
        const durable = await activation.get({ appId });
        const previous = durable
          ? getActivationPhysicalPrevious(durable)
          : undefined;
        if (
          !durable ||
          !durable.selected ||
          previous === undefined ||
          !hasSameReleaseReference(durable.selected, input.release)
        ) {
          throw new Error(
            'Systemd active release has no exact durable activation projection.',
          );
        }
        const installation = await readInstallation(
          context.layout,
          context.uid,
          context.filesystemUid,
          context.pair.runtime.target,
        );
        if (
          !installation ||
          installation.state !== 'installed' ||
          !hasSameReleaseReference(installation.current, input.release)
        ) {
          throw new Error(
            'Systemd active release has no exact installed projection.',
          );
        }
        const projection = Object.freeze({
          appId,
          current: input.release,
          previous,
        });
        const verified = await verifyPhysicalSelection(context, projection);
        const observed = await observeInstallation(verified.installation, {
          integrity: verified.integrity,
        });
        if (observed.health !== 'healthy') {
          const error = new Error(
            `Systemd active release is not independently healthy (${observed.health}).`,
          );
          error.name = 'SystemdUserServiceActivationHealthError';
          Object.assign(error, {
            code: 'systemd-user-service-activation-unhealthy',
            status: observed,
          });
          throw error;
        }
      },
    });
  }

  /** @typedef {import('./upgrade.js').LockedActivationRuntime} LockedActivationRuntime */

  /**
   * Hold one kernel lock across the activation DB, quiescence ledger, and all
   * physical host effects. The converger receives a no-op nested lock adapter
   * so it cannot recursively acquire the same kernel address.
   * @template T
   * @param {{pair: import('../../host/embedded/revision-runtime-assets.js').EmbeddedRevisionRuntimePair, layout: Readonly<Record<string, string>>, uid: number, filesystemUid: number}} context - App context.
   * @param {(runtime: LockedActivationRuntime) => Promise<T>} handler - Locked operation.
   * @param {{preflightFirstInstall?: boolean, activationRecoveryRemediation?: string, allowDrain?: boolean, install?: boolean, manualHandoff?: 'update' | 'recover', reportPausedDrain?: boolean}} [runtimeOptions] - First-install host preflight and safe replay guidance.
   * @returns {Promise<T>} - Converged result.
   */
  async function withLockedActivation(context, handler, runtimeOptions = {}) {
    const releaseLock = await acquireLock({
      serviceRoot: context.layout.serviceRoot,
      uid: context.uid,
    });
    try {
      if (runtimeOptions.preflightFirstInstall === true) {
        let controlRootExists = true;
        try {
          await fsOps.lstat(context.layout.controlPath);
        } catch (error) {
          if (hasCode(error, 'ENOENT')) controlRootExists = false;
          else throw error;
        }
        if (!controlRootExists) {
          await prepareManagerUnitDirectory(
            context.layout,
            context.filesystemUid,
          );
          await verifyPhysicalAbsence(context);
        }
      }
      await ensureManagedServiceRoot(
        fsOps,
        context.layout,
        context.filesystemUid,
      );
      for (const [directory, label] of [
        [context.layout.stateRoot, 'Systemd user-service state root'],
        [context.layout.controlPath, 'Systemd user-service control root'],
        [
          context.layout.applicationStatePath,
          'Systemd user-service application-state root',
        ],
      ]) {
        await ensureManagedDirectory(
          fsOps,
          directory,
          label,
          context.filesystemUid,
        );
      }
      const { db, suspend } = await openActivationControlAccess(context);
      return await withOpenControlDB(db, async () => {
        const activation = createActivationStore({
          db,
          tableName: context.layout.executionLedgerTable,
          now,
        });
        const payloadStore = createPayloadStore({
          path: context.layout.payloadPath,
          storeId: localPayloadStoreId(context.layout.payloadPath),
        });
        const ledger = createLedgerStore({
          db,
          tableName: context.layout.executionLedgerTable,
          payloadStore,
          effectEvidenceVerifiers: [
            ...APPLICATION_STATE_EFFECT_EVIDENCE_VERIFIERS,
          ],
          now,
        });
        const driver = createActivationDriver(
          context,
          db,
          activation,
          suspend,
          ledger,
        );
        const coordinator = createActivationCoordinator({
          activation,
          ledger,
          acquireOperationLock: async () => async () => undefined,
          ...driver,
        });
        try {
          const control = {
            db,
            tableName: context.layout.executionLedgerTable,
          };
          const admission = await createCoordinatorQuiescenceBarrier(
            control,
          ).get({ appId: context.pair.runtime.appId });
          const draining = hasPendingServiceDrain(admission);
          let pausedRestore;
          if (draining && !runtimeOptions.allowDrain) {
            throw new Error(
              'A service drain is pending. Retry service update --drain from its exact target.',
            );
          }
          if (admission?.state === 'CLOSED' && !draining) {
            if (!isLocalAdmission(admission)) {
              throw new Error(
                'Admission is closed for coordinator recovery. Finish recovery before changing the service.',
              );
            }
            // A manual schedule reset needs one ordinary, quiescence-checked
            // update from the paused source. Only admission handoff can reopen
            // it. Never treat this pause as a managed drain or stage a third build.
            const pause = localPause(admission);
            const active =
              runtimeOptions.manualHandoff || runtimeOptions.install
                ? await activation.get({ appId: context.pair.runtime.appId })
                : null;
            // A cold restore starts without a receipt. Keep a retry fence in
            // the receipt until health is proven, bound to this selection and
            // pause watermark (which survives adoption by a new resident).
            if (
              runtimeOptions.install &&
              active?.phase === LocalApplicationActivationPhase.ACTIVE &&
              pause &&
              active.selected?.revisionId === pause.revisionId
            ) {
              const installation = await readInstallation(
                context.layout,
                context.uid,
                context.filesystemUid,
                context.pair.runtime.target,
              );
              const fence = createHash('sha256')
                .update(
                  JSON.stringify([
                    active.appId,
                    active.recordVersion,
                    active.selectionGeneration,
                    pause.watermarkId,
                  ]),
                )
                .digest('hex');
              const invoking = {
                artifactId: (await inspectBytes(artifactPath)).artifactId,
                revisionId: context.pair.runtime.revisionId,
              };
              if (
                !installation
                  ? hasSameReleaseReference(active.selected, invoking) ||
                    hasSameReleaseReference(active.rollbackCandidate, invoking)
                  : installation.pausedRestore === fence &&
                    hasSameReleaseReference(active.selected, invoking) &&
                    hasSameReleaseReference(
                      active.selected,
                      installation.current,
                    ) &&
                    hasSameReleaseReference(
                      active.rollbackCandidate,
                      installation.previous,
                    )
              )
                pausedRestore = fence;
            }
            const source =
              active?.transition?.action === 'update'
                ? active.transition.source
                : runtimeOptions.manualHandoff === 'update' &&
                    active?.phase === LocalApplicationActivationPhase.ACTIVE
                  ? active.selected
                  : null;
            if (
              !runtimeOptions.reportPausedDrain &&
              !pausedRestore &&
              (!source || source.revisionId !== pause?.revisionId)
            ) {
              throw new Error(
                'An independent admission pause is active. Resume or hand off admission before changing the service.',
              );
            }
          }
          const pinned = selectedLocalRevision(admission);
          if (
            pinned &&
            !runtimeOptions.allowDrain &&
            pinned !== context.pair.runtime.revisionId
          ) {
            // A restored selection can lack both release files. Only install
            // may supply the exact retained peer, without an installation
            // receipt. That path cannot activate it or change the selection.
            const active = runtimeOptions.install
              ? await activation.get({ appId: context.pair.runtime.appId })
              : null;
            if (
              active?.phase !== LocalApplicationActivationPhase.ACTIVE ||
              active.selected?.revisionId !== pinned ||
              active.rollbackCandidate?.revisionId !==
                context.pair.runtime.revisionId ||
              (await lstatIfPresent(fsOps, context.layout.installationPath))
            ) {
              throw new Error(
                'Admission is pinned. Use service update --drain from the desired revision.',
              );
            }
          }
          return await handler({
            activation,
            coordinator,
            driver,
            control,
            ledger,
            draining,
            pausedRestore,
            pinnedRevision: pinned,
            suspendControl: suspend,
          });
        } catch (error) {
          let current;
          try {
            current = await activation.get({
              appId: context.pair.runtime.appId,
            });
          } catch {
            throw error;
          }
          if (runtimeOptions.allowDrain) {
            let admission;
            try {
              admission = await createCoordinatorQuiescenceBarrier({
                db,
                tableName: context.layout.executionLedgerTable,
              }).get({ appId: context.pair.runtime.appId });
            } catch {
              throw error;
            }
            if (hasPendingServiceDrain(admission)) {
              const detail = error instanceof Error ? error.message.trim() : '';
              const beforeSelection =
                current?.phase === LocalApplicationActivationPhase.QUIESCING &&
                current.transition?.source &&
                hasSameReleaseReference(
                  current.selected,
                  current.transition.source,
                );
              const guidance = beforeSelection
                ? 'Service admission remains paused. Inspect admission status and retry service update --drain from the exact target, or run service recover from the source before selection changes.'
                : 'Service admission remains paused. Inspect admission status and retry service update --drain or service recover from the exact target.';
              throw new Error(detail ? `${detail} ${guidance}` : guidance, {
                cause: error,
              });
            }
          }
          if (
            current &&
            current.phase !== LocalApplicationActivationPhase.ACTIVE
          ) {
            if (
              hasCode(
                error,
                'systemd-user-service-converge-rollback-recovery-required',
              )
            ) {
              throw error;
            }
            throw createActivationRecoveryRequiredError(
              error,
              runtimeOptions.activationRecoveryRemediation,
            );
          }
          throw error;
        }
      });
    } finally {
      await releaseLock();
    }
  }

  /**
   * Systemd may start a successor during the artifact hashes and host probes.
   * Keep the operation lock, but release the store as soon as we have the
   * ACTIVE selection so the successor can acquire LMDB and publish STARTING.
   * The activation driver reopens access on demand for subsequent operations.
   * @param {LockedActivationRuntime} runtime - Locked activation runtime.
   * @param {string} appId - Application identity.
   * @returns {Promise<Readonly<Record<string, any>> | null>} - Durable selection, if present.
   */
  async function readConvergenceSelection(runtime, appId) {
    const current = await runtime.activation.get({ appId });
    if (current?.phase === LocalApplicationActivationPhase.ACTIVE) {
      await runtime.suspendControl();
    }
    return current;
  }

  /**
   * @param {{pair: import('../../host/embedded/revision-runtime-assets.js').EmbeddedRevisionRuntimePair, layout: Readonly<Record<string, string>>, uid: number, filesystemUid: number}} context - App context.
   * @returns {Promise<{installation: Readonly<Record<string, any>>, release: () => Promise<void>}>} - Locked installation.
   */
  async function lockInstalled(context) {
    const release = await acquireLock({
      serviceRoot: context.layout.serviceRoot,
      uid: context.uid,
    });
    try {
      const installation = await readInstallation(
        context.layout,
        context.uid,
        context.filesystemUid,
        context.pair.runtime.target,
      );
      if (!installation || installation.state !== 'installed') {
        throw new Error('Systemd user service is not installed.');
      }
      if (await readUninstallMarker(context, installation)) {
        throw new Error(
          'Systemd user-service uninstall is incomplete; rerun service uninstall.',
        );
      }
      return { installation, release };
    } catch (error) {
      await release();
      throw error;
    }
  }

  /**
   * @param {{pair: import('../../host/embedded/revision-runtime-assets.js').EmbeddedRevisionRuntimePair, layout: Readonly<Record<string, string>>, filesystemUid: number}} context - App context.
   * @param {Readonly<Record<string, any>>} installation - Installed receipt.
   * @param {boolean} requireActive - Whether only settled ACTIVE state is accepted.
   * @returns {Promise<Readonly<Record<string, any>>>} - Exact activation state.
   */
  async function requireManagedActivation(
    context,
    installation,
    requireActive,
  ) {
    const { activation, admission } = await readControlStateSnapshot(context);
    if (
      requireActive &&
      ((activation &&
        activation.phase !== LocalApplicationActivationPhase.ACTIVE) ||
        hasPendingServiceDrain(admission))
    ) {
      throw createActivationRecoveryRequiredError(
        new Error(
          hasPendingServiceDrain(admission)
            ? 'A service drain is pending. Retry service update --drain from its exact target or run service recover.'
            : 'Systemd user-service activation is in flight.',
        ),
      );
    }
    const expectedPrevious = activation
      ? getActivationPhysicalPrevious(activation)
      : undefined;
    if (
      !activation ||
      !activation.selected ||
      expectedPrevious === undefined ||
      !hasSameReleaseReference(activation.selected, installation.current) ||
      !hasSameReleaseReference(expectedPrevious, installation.previous) ||
      (requireActive &&
        activation.phase !== LocalApplicationActivationPhase.ACTIVE)
    ) {
      throw new Error(
        'Systemd service wiring is not backed by the exact required durable activation state.',
      );
    }
    return activation;
  }

  /**
   * @param {{pair: import('../../host/embedded/revision-runtime-assets.js').EmbeddedRevisionRuntimePair, layout: Readonly<Record<string, string>>, uid: number, filesystemUid: number}} context - Packaged app.
   * @param {LockedActivationRuntime} runtime - Operation lock and routed store.
   * @param {{artifactId: string, revisionId: string}} target - Verified invoking release.
   * @param {{recovering?: boolean, fromArtifactId?: string, retainedTransition?: string, drainGuard?:import('./systemd-drain-fence.js').DrainGuard}} request - Exact operation fences.
   * @returns {Promise<Readonly<Record<string, any>>>} - Activation and handoff result.
   */
  async function drainActivation(context, runtime, target, request) {
    await runtime.suspendControl();
    if (await readUninstallMarker(context, null)) {
      throw new Error('Finish the interrupted uninstall before updating.');
    }
    return await drainSystemdService({
      runtime,
      pair: context.pair,
      sessionRoot: context.layout.sessionPath,
      target,
      fromArtifactId: request.fromArtifactId,
      retainedTransition: request.retainedTransition,
      drainGuard: request.drainGuard,
      recover: request.recovering === true,
      timeoutMs: positiveDuration(
        options.drainTimeoutMs,
        'service drain timeout',
        60_000,
      ),
      pollIntervalMs,
      now: monotonicNow,
      wait,
      send: options.sendResidentAdmissionChange,
    });
  }

  /**
   * Keep the lock token private even when a removal callback fails.
   * @template T
   * @param {{layout: Readonly<Record<string, string>>, uid: number}} context - Exact service.
   * @param {() => Promise<T>} handler - Confirmed removal operation.
   * @returns {Promise<T>} - Result after unlocking.
   */
  async function withRemovalLock(context, handler) {
    const releaseLock = await acquireLock({
      serviceRoot: context.layout.serviceRoot,
      uid: context.uid,
    });
    try {
      return await handler();
    } finally {
      await releaseLock();
    }
  }

  /**
   * @param {{pair: import('../../host/embedded/revision-runtime-assets.js').EmbeddedRevisionRuntimePair,layout:Readonly<Record<string, string>>}} context - Fixed application.
   * @returns {ReturnType<typeof readRuntimeState>} - Purge owner observation.
   */
  function readPurgeRuntime(context) {
    return (options.readRuntimeState || readRuntimeState)({
      layout: context.layout,
      appId: context.pair.runtime.appId,
      fsOps,
      ...(options.createControlDBClient
        ? { createDB: options.createControlDBClient }
        : {}),
      ...(options.probeLocalServiceSession
        ? { probeSession: options.probeLocalServiceSession }
        : {}),
    });
  }

  /**
   * Fully scan the durable run directory and reject every nonterminal run.
   * @param {{pair: import('../../host/embedded/revision-runtime-assets.js').EmbeddedRevisionRuntimePair, layout: Readonly<Record<string, string>>, filesystemUid: number}} context - Fixed application context.
   * @returns {Promise<void>} - Resolves only for a quiescent app ledger.
   */
  async function assertPurgeDurableWorkQuiescent(context) {
    try {
      await assertRealPath(
        fsOps,
        context.layout.controlPath,
        'directory',
        'Systemd user-service control root',
        context.filesystemUid,
      );
    } catch (error) {
      if (hasCode(error, 'ENOENT')) return;
      throw error;
    }
    const db = await createControlDB('lmdb', {
      path: context.layout.controlPath,
      readOnly: true,
    });
    const report = await withOpenControlDB(db, async () => {
      const payloadStore = createPayloadStore({
        path: context.layout.payloadPath,
        storeId: localPayloadStoreId(context.layout.payloadPath),
      });
      const ledger = createLedgerStore({
        db,
        tableName: context.layout.executionLedgerTable,
        payloadStore,
        effectEvidenceVerifiers: [
          ...APPLICATION_STATE_EFFECT_EVIDENCE_VERIFIERS,
        ],
        now,
      });
      return await inspectLocalApplicationQuiescence({
        ledger,
        appId: context.pair.runtime.appId,
      });
    });
    if (!report.quiescent) {
      throw createServicePurgeError(
        'systemd-user-service-purge-not-quiescent',
        `Systemd user-service purge found ${report.nonterminalRunCount} nonterminal durable run${report.nonterminalRunCount === 1 ? '' : 's'}.`,
        undefined,
        PURGE_QUIESCENCE_REMEDIATION,
      );
    }
  }

  /**
   * @param {{retainedTransition?: boolean}} [request] - Include deployment rollback fences.
   * @returns {Promise<Record<string, any>>} - Current service status.
   */
  async function status(request = {}) {
    return await withLockedStatus(request, async (observed) => observed);
  }

  /**
   * Keep the service lock through a confirmed coordinator CAS. A status
   * response from a previous SSH command cannot authorize a later mutation.
   * @template T
   * @param {{retainedTransition?:boolean}} request - Include generation evidence.
   * @param {(status:Record<string,any>)=>Promise<T>} handler - Locked operation.
   * @returns {Promise<T>} - Result before unlocking.
   */
  async function withLockedStatus(request, handler) {
    const context = await resolveContext();
    const releaseLock = await acquireLock({
      serviceRoot: context.layout.serviceRoot,
      uid: context.uid,
    });
    try {
      const artifact = await inspectBytes(artifactPath);
      const desired = Object.freeze({
        artifactId: artifact.artifactId,
        revisionId: context.pair.runtime.revisionId,
      });
      const { activation, admission, close } = await readControlStateSnapshot(
        context,
        request.retainedTransition,
      );
      const installation = await readInstallation(
        context.layout,
        context.uid,
        context.filesystemUid,
        context.pair.runtime.target,
        { allowUninstalledTargetMismatch: activation === null },
      );
      const marker = await readUninstallMarker(context, installation);
      const retainedAdmission = request.retainedTransition
        ? projectAdmission(admission)
        : null;
      const rollbackSource =
        retainedAdmission?.state === 'OPEN' &&
        retainedAdmission.revisionId === null &&
        retainedAdmission.drain === null &&
        activation?.phase === LocalApplicationActivationPhase.ACTIVE &&
        hasSameReleaseReference(activation.rollbackCandidate, desired);
      const retryTarget = activation?.transition?.retryTarget === true;
      const snapshot = await readStatusObservationSnapshot(
        context,
        activation,
        installation,
        marker,
        desired,
        admission,
        close?.transitionId !== undefined &&
          close.transitionId === activation?.transition?.transitionId,
        rollbackSource || (request.retainedTransition && retryTarget),
      );
      const observed = createObservedStatusFromSnapshot(context, snapshot);
      const readySource =
        request.retainedTransition &&
        retryTarget &&
        observed.health === 'healthy' &&
        hasSameReleaseReference(activation.transition.target, desired) &&
        !!(await readyRollbackResident(
          context.layout,
          activation,
          snapshot.systemd,
          snapshot.runtime,
        ).catch(() => null));
      return await handler(
        projectServiceStatus(context, snapshot, observed, {
          request,
          retainedAdmission,
          close,
          rollbackSource,
          retryTarget,
          readySource,
        }),
      );
    } finally {
      await releaseLock();
    }
  }

  /** @returns {Promise<Record<string, any>>} - Start receipt. */
  async function start() {
    const context = await resolveContext();
    await assertLinger(context.uid);
    const locked = await lockInstalled(context);
    try {
      await requireManagedActivation(context, locked.installation, true);
      const integrity = await verifyInstalledSelection({
        fsOps,
        installation: locked.installation,
        inspectBytes,
        uid: context.filesystemUid,
      });
      await assertUnitEnabled(locked.installation);
      await systemctl(['start', context.layout.unitName]);
      const observed = await waitForHealth(
        locked.installation,
        'healthy',
        startTimeoutMs,
        integrity,
      );
      return createReceipt('start', 'started', observed);
    } finally {
      await locked.release();
    }
  }

  /** @returns {Promise<Record<string, any>>} - Stop receipt. */
  async function stop() {
    const context = await resolveContext();
    const locked = await lockInstalled(context);
    try {
      await requireManagedActivation(context, locked.installation, true);
      await assertExpectedEffectiveUnit(locked.installation);
      await systemctl(['stop', context.layout.unitName]);
      await waitForSystemdInactive(locked.installation, stopTimeoutMs, true);
      const observed = await observeInstallation(locked.installation, {
        tolerateSystemdFailure: true,
      });
      return createReceipt('stop', 'stopped', observed);
    } finally {
      await locked.release();
    }
  }

  /** @returns {Promise<Record<string, any>>} - Restart receipt. */
  async function restart() {
    const context = await resolveContext();
    await assertLinger(context.uid);
    const locked = await lockInstalled(context);
    try {
      await requireManagedActivation(context, locked.installation, true);
      const integrity = await verifyInstalledSelection({
        fsOps,
        installation: locked.installation,
        inspectBytes,
        uid: context.filesystemUid,
      });
      await assertUnitEnabled(locked.installation);
      await systemctl(['restart', context.layout.unitName]);
      const observed = await waitForHealth(
        locked.installation,
        'healthy',
        startTimeoutMs,
        integrity,
      );
      return createReceipt('restart', 'restarted', observed);
    } finally {
      await locked.release();
    }
  }

  const {
    readInstallation,
    readUninstallMarker,
    observeInstallation,
    inspectStatusManagerPaths,
    readStatusObservationSnapshot,
    readActivationRelease,
    readProjectionReleases,
  } = createServiceObservation({
    fsOps,
    inspectBytes,
    getFilesystemUid,
    readSystemd,
    remainingCommandTime,
    observeRuntime,
    readLinger,
    readManagerUnitPaths,
  });

  const {
    assertNoOtherUnitClaims,
    prepareManagerUnitDirectory,
    assertUnitEnabled,
    assertExpectedEffectiveUnit,
    verifyPhysicalSelection,
    requireStoppedRollbackSource,
    convergePhysicalSelection,
    verifyPhysicalAbsence,
    inspectPhysicalSelectionRepair,
  } = createUnitDriver({
    fsOps,
    readManagerUnitPaths,
    systemctl,
    readSystemd,
    readProjectionReleases,
    readInstallation,
    inspectBytes,
    readLinger,
    assertLinger,
    observeRuntime,
    readUninstallMarker,
    createToken,
    now,
  });

  const { install, converge, update, rollback, recover } =
    createUpgradeOperations({
      readInstallation,
      observeInstallation,
      fsOps,
      inspectBytes,
      artifactPath,
      inspectPhysicalSelectionRepair,
      verifyPhysicalSelection,
      waitForActivationOutcome,
      resolveContext,
      assertLinger,
      withLockedActivation,
      readConvergenceSelection,
      createToken,
      readAdmission,
      readActivationRelease,
      drainActivation,
    });

  const { prune, purge, uninstall } = createRemovalOperations({
    fsOps,
    resolveContext,
    inspectBytes,
    artifactPath,
    readControlStateSnapshot,
    readInstallation,
    readUninstallMarker,
    readProjectionReleases,
    readStatusObservationSnapshot,
    withRemovalLock,
    readSystemd,
    assertNoOtherUnitClaims,
    readManagerUnitPaths,
    readPurgeRuntime,
    assertPurgeDurableWorkQuiescent,
    createToken,
    systemctl,
    waitForSystemdInactive,
    stopTimeoutMs,
    now,
  });

  return Object.freeze({
    install,
    converge,
    update,
    rollback,
    recover,
    prune,
    purge,
    start,
    stop,
    restart,
    status,
    withLockedStatus,
    uninstall,
  });
}

export default createSystemdUserServiceOperator;

export {
  acquireOperationLock as acquireSystemdUserServiceOperationLock,
  readReleaseByReference as readSystemdUserServiceReleaseByReference,
  readRuntimeState as readSystemdUserServiceRuntimeState,
};

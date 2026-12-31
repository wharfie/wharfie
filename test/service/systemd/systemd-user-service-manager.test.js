/* eslint-env jest */
/* eslint-disable jsdoc/require-jsdoc */

import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { promises as fsp } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

import createVanillaDB from '../../../src/core/lib/db/adapters/vanilla.js';
import { hasOpenLmdbEnvironment } from '../../../src/core/lib/db/adapters/lmdb.js';
import { createControlDBClient } from '../../../src/core/lib/config/db.js';
import {
  activationEvidence,
  createProcessOutcome,
  createSingleNodeStatusActiveJournal,
  createSingleNodeStatusAuthorityFixture,
  createSingleNodeStatusUpdateTarget,
} from '../fixtures/single-node-status-fixture.js';
import { createExecutionLedger } from '../../../src/core/lib/db/tables/execution-ledger.js';
import { createCoordinatorQuiescenceBarrier } from '../../../src/core/lib/db/tables/coordinator-quiescence-barrier.js';
import {
  LEDGER_SERVICE_OWNERSHIP_SORT_KEY,
  createLedgerServiceId,
  createLedgerServiceLifecycle,
  createLedgerServiceOwnership,
  createLedgerServiceSessionId,
  getLedgerServiceLifecyclePartitionKey,
} from '../../../src/core/lib/db/tables/ledger-service-lifecycle.js';
import {
  LOCAL_APPLICATION_ACTIVATION_SORT_KEY,
  createLocalApplicationActivation,
  getLocalApplicationActivationPartitionKey,
  getLocalApplicationServiceStartFence,
} from '../../../src/core/lib/db/tables/local-application-activation.js';
import {
  CoordinatorAuthorityStatus,
  createCoordinatorAuthority,
  createCoordinatorAuthorityToken,
} from '../../../src/core/lib/db/tables/coordinator-authority.js';
import { admissionRequestId } from '../../../src/core/lib/ledger/local-admission.js';
import { createLocalExecutionPayloadStore } from '../../../src/core/lib/payload-store/local.js';
import {
  DEPENDENCY_LOCK_INPUT_FORMAT,
  RUNTIME_INPUT_FORMAT,
  SOURCE_TREE_INPUT_FORMAT,
  createApplicationRevision,
} from '../../../src/core/runtime/application-revision.js';
import { inspectArtifactBytes } from '../../../src/core/runtime/packaged-artifact.js';
import {
  getLocalServiceSessionEndpoint,
  getLocalServiceSessionOwnerCommandEndpoint,
  getLocalServiceSessionPrincipalId,
  getLocalServiceSessionScopeId,
} from '../../../src/core/runtime/local-service-session.js';
import {
  createCoordinatorAuthorityCommand,
  createCoordinatorAuthorityInspectionDocument,
  inspectCoordinatorAuthority,
  takeoverCoordinatorAuthority,
} from '../../../src/core/runtime/operator/coordinator-authority-command.js';
import { createLocalOwnerCommandServer } from '../../../src/core/runtime/operator/local-owner-command.js';
import { changeLocalAdmission } from '../../../src/core/runtime/services/local-admission.js';
import { createLedgerService } from '../../../src/core/runtime/services/ledger-service.js';
import {
  absentManualOwner,
  identifyDrain,
} from '../../../src/core/runtime/services/systemd-drain-fence.js';
import { SINGLE_NODE_BOOTSTRAP_IDENTITY_PATH } from '../../../src/core/runtime/single-node-cloud-init.js';
import {
  prepareSingleNodeDeploymentReleaseUpdate,
  recordSingleNodeDeploymentActivation,
  settleSingleNodeDeploymentReleaseTransition,
  validateSingleNodeDeploymentJournalSuccessor,
} from '../../../src/core/runtime/single-node-deployment-journal.js';
import { rollbackSingleNodeDeployment } from '../../../src/core/runtime/single-node-deployment-rollback.js';
import { SINGLE_NODE_RUNTIME_ACCOUNT } from '../../../src/core/runtime/single-node-runtime-account.js';
import { createSingleNodeDeploymentUpdateCoordinator } from '../../../src/core/runtime/single-node-deployment-update.js';
import {
  isSingleNodeRemoteResidentStopped,
  validateSingleNodeRemoteDrainSource,
  validateSingleNodeRemoteServiceIdentity,
  validateSingleNodeRemoteServiceStatus,
} from '../../../src/core/runtime/single-node-remote-activation.js';
import { createSingleNodeRemoteExecutor } from '../../../src/core/runtime/single-node-remote-exec.js';
import {
  acquireSystemdUserServiceOperationLock,
  createSystemdUserServiceOperator,
  parseSystemdUserManagerUnitPath,
  readSystemdUserServiceReleaseByReference,
  readSystemdUserServiceRuntimeState,
} from '../../../src/core/runtime/services/systemd-user-service-manager.js';
import {
  SYSTEMD_USER_SERVICE_RELEASE_PRUNE_MAX_ARTIFACT_BYTES,
  createSystemdUserServiceReleasePruneTombstoneName,
} from '../../../src/core/runtime/services/systemd-user-service-release-prune.js';
import {
  createSystemdUserServiceLayout,
  createSystemdUserServiceUnit,
} from '../../../src/core/runtime/services/systemd-user-service.js';

const REVISION_ID = `wrv1_${Buffer.alloc(32, 4).toString('base64url')}`;
const APP_ID = 'service-demo';
const TARGET = Object.freeze({
  nodeVersion: '24.13.1',
  platform: 'linux',
  architecture: 'x64',
  libc: 'glibc',
});
// CI can place these small, non-executing fixtures on a single-device filesystem.
const SERVICE_TEST_TMPDIR = process.env.WHARFIE_SERVICE_TEST_TMPDIR || tmpdir();
const itOnLinux = process.platform === 'linux' ? it : it.skip;
/** @type {string[]} */
const roots = [];

afterEach(async () => {
  jest.restoreAllMocks();
  await Promise.all(
    roots
      .splice(0)
      .map((root) => fsp.rm(root, { recursive: true, force: true })),
  );
});

/**
 * The service-manager suite exercises host and activation semantics. Native
 * LMDB behavior has dedicated adapter and workflow integration suites, so use
 * the persisted JSON adapter here to avoid opening one native environment per
 * host fixture.
 * @param {string} adapterName - Manager-selected adapter.
 * @param {{path?: string, readOnly?: boolean}} options - Store options.
 * @returns {Promise<import('../../../src/core/lib/db/base.js').DBClient>} - Test DB.
 */
async function createTestControlDBClient(adapterName, options) {
  if (adapterName !== 'lmdb') {
    throw new Error('service-manager tests expected the fixed lmdb selector');
  }
  return createVanillaDB(options);
}

/**
 * @param {{artifactBytes?: Buffer, target?: Readonly<Record<string, string>>, linger?: boolean, runtimeMode?: 'matching'|'null'|'stopped'|'unavailable'|'wrong-artifact'|'wrong-revision'|'stale-session'|'wrong-process'|'starting', systemdMode?: 'normal'|'failed', platform?: string, uid?: number, filesystemUid?: number, environment?: Record<string, string | undefined>, packagedStorage?: boolean, packagedDataRoot?: string, operatorDataRoot?: string, useExplicitDataRoot?: boolean, managerUnitPaths?: string[], managerDiscoversUnitPathAfterReload?: boolean, managerFragmentPath?: string, unitInitiallyUnknown?: boolean, deriveConfigRoot?: boolean, deriveDataRoot?: boolean, useDefaultXdgConfigHome?: boolean, retainActiveWhenUnitMissingOnReload?: boolean, useProductionControlDB?: boolean, fsOps?: typeof fsp, inspectArtifactBytes?: typeof inspectArtifactBytes, listRuns?: (input: Record<string, any>) => Promise<Record<string, any>>, sendResidentAdmissionChange?: (...args: any[]) => Promise<Record<string, any>>, readEmbeddedRevisionRuntimePair?: () => Promise<Record<string, any>>}} [options] - Harness overrides.
 * @returns {Promise<Record<string, any>>} - Isolated manager harness.
 */
async function createHarness(options = {}) {
  const root = await fsp.mkdtemp(
    path.join(SERVICE_TEST_TMPDIR, 'wharfie-systemd-user-manager-'),
  );
  roots.push(root);
  const artifactPath = path.join(root, 'source-artifact');
  await fsp.writeFile(
    artifactPath,
    options.artifactBytes || Buffer.from('packaged-artifact-v1'),
    { mode: 0o700 },
  );
  const sourceArtifact = await inspectArtifactBytes(artifactPath);
  const homeDirectory = path.join(root, 'account-home');
  const configRoot = options.deriveConfigRoot
    ? path.join(homeDirectory, '.config')
    : path.join(root, 'config');
  const environment =
    options.environment ||
    (options.useDefaultXdgConfigHome
      ? { XDG_CONFIG_HOME: `${configRoot}/` }
      : {});
  const dataRoot =
    options.packagedDataRoot ??
    environment.WHARFIE_DATA_ROOT ??
    (options.deriveDataRoot
      ? path.join(homeDirectory, '.local', 'share', 'wharfie-nodejs')
      : path.join(root, 'data'));
  const layout = createSystemdUserServiceLayout({
    appId: APP_ID,
    dataRoot,
    configRoot,
  });
  const seededForeignFragmentPath = options.managerFragmentPath ?? null;
  const state = {
    active: false,
    restartPending: false,
    exitFailedOnStopOnce: false,
    enabled: false,
    linger: options.linger !== false,
    runtimeMode: options.runtimeMode || 'matching',
    runtimeArtifactId: /** @type {string | null} */ (null),
    systemdMode: options.systemdMode || 'normal',
    failedArtifactId: /** @type {string | null} */ (null),
    cleanExitArtifactId: /** @type {string | null} */ (null),
    failStartBeforeEffectOnce: false,
    failStartResponseOnce: false,
    repairRuntimeOnStartOnce: false,
    failDaemonReloadOnce: false,
    failUnitPath: false,
    loadState: seededForeignFragmentPath ? 'loaded' : 'not-found',
    fragmentPath: seededForeignFragmentPath || '',
    persistentForeignFragmentPath: seededForeignFragmentPath,
    revealForeignUnitPathAfterRemoval: /** @type {string | null} */ (null),
    retainActiveWhenUnitMissingOnReload:
      options.retainActiveWhenUnitMissingOnReload === true,
    dropInPaths: '',
    needDaemonReload: false,
    failUnitShow: false,
    unitPaths: options.managerUnitPaths || [path.dirname(layout.unitPath)],
    unitPathsAfterReload: options.managerDiscoversUnitPathAfterReload
      ? [path.dirname(layout.unitPath)]
      : null,
    unknownUnitShows: options.unitInitiallyUnknown ? 1 : 0,
    now: 100,
  };
  const readSelectedIdentity = async () => {
    try {
      const selected = await fsp.readlink(layout.currentLink);
      const artifactId = path.basename(selected);
      const release = JSON.parse(
        await fsp.readFile(
          path.join(layout.releasesRoot, artifactId, 'release.json'),
          'utf8',
        ),
      );
      return {
        artifactId,
        revisionId: release.revisionId,
      };
    } catch {
      return {
        artifactId: sourceArtifact.artifactId,
        revisionId: REVISION_ID,
      };
    }
  };
  const refreshManagerCache = async () => {
    if (state.persistentForeignFragmentPath) {
      state.loadState = 'loaded';
      state.fragmentPath = state.persistentForeignFragmentPath;
      state.needDaemonReload = false;
      return;
    }
    let fixedUnitExists = false;
    try {
      await fsp.lstat(layout.unitPath);
      fixedUnitExists = true;
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') {
        throw error;
      }
    }
    if (!fixedUnitExists && state.revealForeignUnitPathAfterRemoval) {
      const foreignPath = state.revealForeignUnitPathAfterRemoval;
      await fsp.mkdir(path.dirname(foreignPath), { recursive: true });
      await fsp.writeFile(foreignPath, '[Unit]\nDescription=foreign\n', {
        mode: 0o600,
      });
      state.persistentForeignFragmentPath = foreignPath;
      state.loadState = 'loaded';
      state.fragmentPath = foreignPath;
      state.dropInPaths = '';
      state.needDaemonReload = false;
      return;
    }
    state.loadState = fixedUnitExists ? 'loaded' : 'not-found';
    state.fragmentPath = fixedUnitExists ? layout.unitPath : '';
    if (!fixedUnitExists && !state.retainActiveWhenUnitMissingOnReload) {
      state.active = false;
      state.enabled = false;
      state.dropInPaths = '';
    }
    state.needDaemonReload = false;
  };
  const isFailed = async () =>
    state.active &&
    (state.systemdMode === 'failed' ||
      state.failedArtifactId === (await readSelectedIdentity()).artifactId);
  /** @type {Array<{command: string, args: string[]}>} */
  const calls = [];
  const execute = jest.fn(
    async (/** @type {string} */ command, /** @type {string[]} */ args) => {
      calls.push({ command, args: [...args] });
      if (command === 'loginctl') {
        return { stdout: state.linger ? 'yes\n' : 'no\n', stderr: '' };
      }
      if (command !== 'systemctl' || args[0] !== '--user') {
        throw new Error('unexpected process command');
      }
      const operation = args[1];
      if (
        operation === 'show' &&
        args.includes('--property=UnitPath') &&
        state.failUnitPath
      ) {
        throw new Error('user manager unavailable');
      }
      if (operation === 'daemon-reload' && state.failDaemonReloadOnce) {
        state.failDaemonReloadOnce = false;
        throw new Error('daemon reload interrupted');
      }
      if (operation === 'daemon-reload' && state.unitPathsAfterReload) {
        state.unitPaths = state.unitPathsAfterReload;
        state.unitPathsAfterReload = null;
      }
      if (operation === 'daemon-reload') await refreshManagerCache();
      if (operation === 'enable') {
        state.enabled = true;
        if (args.includes('--now')) state.active = true;
      } else if (operation === 'start' || operation === 'restart') {
        if (state.failStartBeforeEffectOnce) {
          state.failStartBeforeEffectOnce = false;
          throw new Error('systemctl start failed before taking effect');
        }
        state.active = true;
        if (state.repairRuntimeOnStartOnce) {
          state.repairRuntimeOnStartOnce = false;
          state.runtimeMode = 'matching';
        }
        if (state.failStartResponseOnce) {
          state.failStartResponseOnce = false;
          throw new Error('systemctl start response was lost');
        }
        const selectedIdentity = await readSelectedIdentity();
        if (state.cleanExitArtifactId === selectedIdentity.artifactId) {
          state.active = false;
        }
      } else if (operation === 'stop' || operation === 'disable') {
        if (operation === 'disable') state.enabled = false;
        // Stopping an already failed unit does not clear its failed state.
        if (state.exitFailedOnStopOnce) {
          state.exitFailedOnStopOnce = false;
          state.systemdMode = 'failed';
        } else if (!(await isFailed())) {
          state.active = false;
        }
      } else if (operation === 'reset-failed') {
        if (await isFailed()) state.active = false;
        state.systemdMode = 'normal';
      }
      if (operation === 'show' && args.includes('--property=UnitPath')) {
        return { stdout: `${state.unitPaths.join(' ')}\n`, stderr: '' };
      }
      if (operation === 'show') {
        if (state.failUnitShow) throw new Error('unit preflight unavailable');
        if (state.unknownUnitShows > 0) {
          state.unknownUnitShows -= 1;
          return {
            stdout: [
              'LoadState=not-found',
              'UnitFileState=',
              'ActiveState=inactive',
              'SubState=dead',
              'Result=success',
              'MainPID=0',
              'ExecMainStatus=0',
              'FragmentPath=',
              'DropInPaths=',
              `NeedDaemonReload=${state.needDaemonReload ? 'yes' : 'no'}`,
              '',
            ].join('\n'),
            stderr: '',
          };
        }
        if (state.loadState === 'not-found') {
          return {
            stdout: [
              'LoadState=not-found',
              'UnitFileState=',
              `ActiveState=${state.active ? 'active' : 'inactive'}`,
              `SubState=${state.active ? 'running' : 'dead'}`,
              'Result=success',
              `MainPID=${state.active ? 4321 : 0}`,
              'ExecMainStatus=0',
              'FragmentPath=',
              'DropInPaths=',
              `NeedDaemonReload=${state.needDaemonReload ? 'yes' : 'no'}`,
              '',
            ].join('\n'),
            stderr: '',
          };
        }
        const failed = await isFailed();
        return {
          stdout: [
            'LoadState=loaded',
            `UnitFileState=${state.enabled ? 'enabled' : 'disabled'}`,
            ...(state.restartPending
              ? [
                  'ActiveState=activating',
                  'SubState=auto-restart',
                  'Result=signal',
                  'MainPID=0',
                  'ExecMainStatus=9',
                ]
              : [
                  `ActiveState=${failed ? 'failed' : state.active ? 'active' : 'inactive'}`,
                  `SubState=${failed ? 'failed' : state.active ? 'running' : 'dead'}`,
                  `Result=${failed ? 'failed' : 'success'}`,
                  `MainPID=${failed ? '0' : state.active ? '4321' : '0'}`,
                  'ExecMainStatus=0',
                ]),
            `FragmentPath=${state.fragmentPath}`,
            `DropInPaths=${state.dropInPaths}`,
            `NeedDaemonReload=${state.needDaemonReload ? 'yes' : 'no'}`,
            '',
          ].join('\n'),
          stderr: '',
        };
      }
      return { stdout: '', stderr: '' };
    },
  );
  const readRuntimeState = jest.fn(async () => {
    const selectedIdentity = await readSelectedIdentity();
    if (state.runtimeMode === 'null') return null;
    if (state.runtimeMode === 'unavailable') {
      return { status: 'UNAVAILABLE', session: 'unknown' };
    }
    if (state.runtimeMode === 'stopped') {
      return {
        status: 'STOPPED',
        artifactId: selectedIdentity.artifactId,
        revisionId: selectedIdentity.revisionId,
        generation: 1,
        session: 'absent',
        currentOwner: false,
      };
    }
    if (state.runtimeMode === 'starting') {
      return {
        status: 'STARTING',
        artifactId: selectedIdentity.artifactId,
        revisionId: selectedIdentity.revisionId,
        generation: 2,
        ownerKind: 'resident',
        ownerGeneration: 2,
        session: 'active',
        processId: 4321,
        currentOwner: true,
      };
    }
    if (!state.active && state.runtimeMode !== 'stale-session') {
      return {
        status: 'STOPPED',
        artifactId: selectedIdentity.artifactId,
        revisionId: selectedIdentity.revisionId,
        generation: 1,
        session: 'absent',
        currentOwner: false,
      };
    }
    return {
      status: 'READY',
      artifactId:
        state.runtimeArtifactId ||
        (state.runtimeMode === 'wrong-artifact'
          ? `${selectedIdentity.artifactId.slice(0, -1)}${selectedIdentity.artifactId.endsWith('A') ? 'B' : 'A'}`
          : selectedIdentity.artifactId),
      revisionId:
        state.runtimeMode === 'wrong-revision'
          ? `wrv1_${Buffer.alloc(32, 5).toString('base64url')}`
          : selectedIdentity.revisionId,
      generation: 2,
      ownerKind: 'resident',
      ownerGeneration: 2,
      session: state.runtimeMode === 'stale-session' ? 'absent' : 'active',
      ...(state.runtimeMode === 'stale-session'
        ? {}
        : { processId: state.runtimeMode === 'wrong-process' ? 9876 : 4321 }),
      currentOwner: state.runtimeMode !== 'stale-session',
    };
  });
  let token = 0;
  const releaseOperationLock = jest.fn(async () => undefined);
  const acquireOperationLock = jest.fn(async () => releaseOperationLock);
  const controlDBClient = options.useProductionControlDB
    ? createControlDBClient
    : createTestControlDBClient;
  /** @param {Readonly<Record<string, string>>} target - Exact packaged target. */
  const createOperatorForTarget = (target, overrides = {}) =>
    createSystemdUserServiceOperator({
      platform: options.platform || 'linux',
      architecture: target.architecture,
      nodeVersion: target.nodeVersion,
      artifactPath,
      ...(options.useExplicitDataRoot
        ? { dataRoot }
        : options.operatorDataRoot !== undefined
          ? { dataRoot: options.operatorDataRoot }
          : {}),
      ...(options.deriveConfigRoot ? {} : { configRoot }),
      ...(options.deriveConfigRoot || options.deriveDataRoot
        ? { getHomeDirectory: () => homeDirectory }
        : {}),
      environment,
      getLocalAppStorageLayout: () =>
        options.packagedStorage === false
          ? undefined
          : {
              appId: layout.appId,
              dataRoot: layout.dataRoot,
              appRoot: layout.serviceRoot,
              stateRoot: layout.stateRoot,
              controlPath: layout.controlPath,
              payloadPath: layout.payloadPath,
              applicationStatePath: layout.applicationStatePath,
              sessionPath: layout.sessionPath,
              executionLedgerTable: layout.executionLedgerTable,
            },
      getUid: () => options.uid ?? 1000,
      getEffectiveUid: () => options.uid ?? 1000,
      getFilesystemUid: () =>
        options.filesystemUid ?? process.getuid?.() ?? options.uid ?? 1000,
      fsOps: options.fsOps || fsp,
      ...(options.inspectArtifactBytes
        ? { inspectArtifactBytes: options.inspectArtifactBytes }
        : {}),
      acquireOperationLock,
      ...(options.useProductionControlDB
        ? {}
        : { createControlDBClient: controlDBClient }),
      ...(options.listRuns
        ? {
            createExecutionLedger: () => ({ listRuns: options.listRuns }),
          }
        : {}),
      ...(options.sendResidentAdmissionChange
        ? { sendResidentAdmissionChange: options.sendResidentAdmissionChange }
        : {}),
      createToken: () => `token-${(token += 1)}`,
      now: () => state.now,
      wait: async () => undefined,
      pollIntervalMs: 1,
      startTimeoutMs: 2,
      stopTimeoutMs: 2,
      execute,
      readRuntimeState,
      readEmbeddedRevisionRuntimePair: async () => ({
        revision: { revisionId: REVISION_ID },
        runtime: { appId: APP_ID, revisionId: REVISION_ID, target },
      }),
      ...overrides,
    });
  const operator = createOperatorForTarget(
    options.target || TARGET,
    options.readEmbeddedRevisionRuntimePair
      ? {
          readEmbeddedRevisionRuntimePair:
            options.readEmbeddedRevisionRuntimePair,
        }
      : {},
  );
  return {
    root,
    artifactPath,
    dataRoot,
    configRoot,
    environment,
    layout,
    state,
    calls,
    execute,
    acquireOperationLock,
    releaseOperationLock,
    controlDBClient,
    createOperatorForTarget,
    readRuntimeState,
    operator,
  };
}

/** @param {Record<string, any>} harness - Installed harness. @returns {Promise<void>} - Removes only its activation row. */
async function eraseActivationRecord(harness) {
  const db = await harness.controlDBClient('lmdb', {
    path: harness.layout.controlPath,
  });
  try {
    await db.transactionWrite({
      tableName: harness.layout.executionLedgerTable,
      deleteRequests: [
        {
          keyName: 'run_id',
          keyValue: getLocalApplicationActivationPartitionKey(APP_ID),
          sortKeyName: 'sort_key',
          sortKeyValue: LOCAL_APPLICATION_ACTIVATION_SORT_KEY,
        },
      ],
    });
  } finally {
    await db.close?.();
  }
}

/** @param {Record<string, any>} harness - Harness. @returns {Promise<Readonly<Record<string, any>> | null>} - Activation snapshot. */
async function readActivationRecord(harness) {
  const db = await harness.controlDBClient('lmdb', {
    path: harness.layout.controlPath,
    readOnly: true,
  });
  try {
    return await createLocalApplicationActivation({
      db,
      tableName: harness.layout.executionLedgerTable,
    }).get({ appId: APP_ID });
  } finally {
    await db.close?.();
  }
}

/** @param {Record<string, any>} harness - Harness. @returns {Promise<void>} - Moves an exact ACTIVATING target into source restoration. */
async function beginActivationSourceRestore(harness) {
  const db = await harness.controlDBClient('lmdb', {
    path: harness.layout.controlPath,
  });
  try {
    const activation = createLocalApplicationActivation({
      db,
      tableName: harness.layout.executionLedgerTable,
    });
    const current = await activation.get({ appId: APP_ID });
    await activation.beginSourceRestore({
      appId: APP_ID,
      transitionId: current.transition.transitionId,
    });
  } finally {
    await db.close?.();
  }
}

// Model the resident RPC with real admission, owner and activation transactions
// in the same persisted control store used by the locked systemd driver.
async function drainedPair() {
  const a = await createSingleNodeStatusAuthorityFixture({ appId: APP_ID });
  const b = createSingleNodeStatusUpdateTarget(a, 'b');
  const harness = await createHarness({
    artifactBytes: Buffer.from('status Linux SEA payload'),
  });
  const faults = { beforeOpen: false, afterPause: false };
  const pair = (/** @type {typeof a.revision} */ revision) => ({
    revision,
    runtime: {
      schemaVersion: 1,
      kind: 'artifactRuntime',
      appId: APP_ID,
      revisionId: revision.revisionId,
      target: TARGET,
    },
  });
  /** @type {typeof import('../../../src/core/runtime/operator/local-admission-command.js').sendResidentAdmissionChange} */
  const send = async (control, _session, request, artifactId) => {
    if (faults.beforeOpen && request.action !== 'pause')
      throw new Error('before reopen');
    const selected = artifactId === a.artifactRecord.artifactId ? a : b;
    expect(artifactId).toBe(selected.artifactRecord.artifactId);
    const ownership = createLedgerServiceOwnership(control);
    const sessionId = createLedgerServiceSessionId();
    const identity = {
      serviceId: createLedgerServiceId({ appId: APP_ID }),
      scopeId: 'test',
      principalId: 'local',
      sessionId,
    };
    const { ownership: owner } = await ownership.claimOwnership({
      ...identity,
      appId: APP_ID,
      ownerKind: 'resident',
      expected: null,
      claimedAt: 10,
    });
    try {
      const authority = createCoordinatorAuthority(control);
      const acquisition = {
        appId: APP_ID,
        coordinatorId: sessionId,
        requestId: `acquire:${sessionId}`,
      };
      const acquired = await authority.acquire(acquisition);
      const ledger = createExecutionLedger({
        ...control,
        payloadStore: createLocalExecutionPayloadStore({
          path: harness.layout.payloadPath,
          storeId: 'test-drain',
        }),
      });
      const result = await changeLocalAdmission({
        ledger: ledger.bindCoordinatorAuthority(acquired.authority),
        ownership: owner,
        execution: /** @type {any} */ ({
          kind: 'embedded',
          manifest: selected.revision.contract,
          embeddedRevision: pair(selected.revision),
        }),
        artifactId,
        controlContext: control,
        request,
        requestId: admissionRequestId(request),
        now: () => harness.state.now,
      });
      await authority.release({
        authority: acquired.authority,
        requestId: `release:${sessionId}`,
      });
      if (faults.afterPause && request.action === 'pause')
        throw new Error('after pause');
      return result;
    } finally {
      await ownership.releaseOwnership({
        ...identity,
        generation: owner.generation,
      });
    }
  };
  const operator = (/** @type {typeof a.revision} */ revision) =>
    harness.createOperatorForTarget(TARGET, {
      readEmbeddedRevisionRuntimePair: async () => pair(revision),
      sendResidentAdmissionChange: send,
    });
  const first = await operator(a.revision).converge();
  await fsp.writeFile(harness.artifactPath, 'updated Linux SEA payload b');
  const second = await operator(b.revision).update({
    drain: true,
    fromArtifactId: first.activeArtifactId,
  });
  expect(second).toMatchObject({
    requestStatus: 'fulfilled',
    activeArtifactId: b.artifactRecord.artifactId,
    rollbackArtifactId: a.artifactRecord.artifactId,
    admission: { state: 'OPEN' },
  });
  await fsp.writeFile(harness.artifactPath, 'status Linux SEA payload');
  const retained = () => operator(a.revision);
  const inspect = () => retained().status({ retainedTransition: true });
  const status = await inspect();
  expect(status.admission).toMatchObject({
    state: 'OPEN',
    revisionId: b.revision.revisionId,
  });
  const guard = { retainedTransition: status.retainedTransition.next };
  const manualPause = async () => {
    const db = await harness.controlDBClient('lmdb', {
      path: harness.layout.controlPath,
    });
    try {
      await send(
        { db, tableName: harness.layout.executionLedgerTable },
        harness.layout.sessionPath,
        {
          action: 'pause',
          appId: APP_ID,
          revisionId: b.revision.revisionId,
          expectedVersion: status.admission.version,
        },
        second.activeArtifactId,
      );
    } finally {
      await db.close();
    }
  };
  return { harness, a, b, faults, guard, retained, inspect, manualPause };
}

describe('systemd user service manager', () => {
  it('parses the live manager UnitPath without confusing escaped paths', () => {
    expect(
      parseSystemdUserManagerUnitPath(
        String.raw`"/home/example user/.config/systemd/user" "/run/\$cash/systemd/user" /run/systemd/user`,
      ),
    ).toEqual([
      '/home/example user/.config/systemd/user',
      '/run/$cash/systemd/user',
      '/run/systemd/user',
    ]);
    expect(
      parseSystemdUserManagerUnitPath(
        String.raw`"/home/example\\user/systemd/user" "/run/example\"user/systemd/user"`,
      ),
    ).toEqual([
      String.raw`/home/example\user/systemd/user`,
      '/run/example"user/systemd/user',
    ]);
    const nonBreakingSpacePath = '/home/example\u00a0user/.config/systemd/user';
    expect(
      parseSystemdUserManagerUnitPath(
        `${nonBreakingSpacePath} /run/systemd/user`,
      ),
    ).toEqual([nonBreakingSpacePath, '/run/systemd/user']);
    expect(() => parseSystemdUserManagerUnitPath('relative/path')).toThrow(
      /invalid UnitPath/,
    );
    expect(() =>
      parseSystemdUserManagerUnitPath(String.raw`/home/example\q/user`),
    ).toThrow(/invalid UnitPath/);
    expect(() =>
      parseSystemdUserManagerUnitPath('"/home/example user'),
    ).toThrow(/invalid UnitPath/);
  });

  itOnLinux(
    'uses a crash-releasing kernel lock rather than a stale PID file',
    async () => {
      const options = {
        serviceRoot: `/tmp/wharfie-service-lock-${process.pid}`,
        uid: process.getuid?.() ?? 1000,
      };
      const release = await acquireSystemdUserServiceOperationLock(options);
      try {
        await expect(
          acquireSystemdUserServiceOperationLock(options),
        ).rejects.toThrow(/operation is already active/);
      } finally {
        await release();
      }
      const releaseAfterCrashEquivalent =
        await acquireSystemdUserServiceOperationLock(options);
      await releaseAfterCrashEquivalent();
    },
  );

  it('joins durable lifecycle ownership with the live session process', async () => {
    const harness = await createHarness();
    const artifact = await inspectArtifactBytes(harness.artifactPath);
    await fsp.mkdir(harness.layout.controlPath, { recursive: true });
    const db = createVanillaDB({ path: harness.layout.controlPath });
    const serviceId = createLedgerServiceId({ appId: APP_ID });
    const sessionId = createLedgerServiceSessionId();
    const ownership = createLedgerServiceOwnership({
      db,
      tableName: harness.layout.executionLedgerTable,
    });
    const lifecycle = createLedgerServiceLifecycle({
      db,
      tableName: harness.layout.executionLedgerTable,
    });
    await ownership.claimOwnership({
      serviceId,
      appId: APP_ID,
      scopeId: 'test-session-root',
      principalId: 'test-principal',
      sessionId,
      ownerKind: 'resident',
      expected: null,
      claimedAt: 100,
    });
    const started = await lifecycle.start({
      serviceId,
      appId: APP_ID,
      artifactId: artifact.artifactId,
      revisionId: REVISION_ID,
      sessionId,
      observedAt: 100,
    });
    await lifecycle.markReady({
      serviceId,
      sessionId,
      generation: started.lifecycle.generation,
      observedAt: 101,
    });
    const probeSession = jest.fn(
      async (
        /** @type {{serviceId: string, sessionId: string, sessionRoot?: string}} */
        options,
      ) => ({
        serviceId: options.serviceId,
        sessionId: options.sessionId,
        sessionRoot: options.sessionRoot || harness.layout.sessionPath,
        endpoint: 'test-session-endpoint',
        status: /** @type {'active'} */ ('active'),
        processId: 4321,
      }),
    );

    await expect(
      readSystemdUserServiceRuntimeState({
        layout: harness.layout,
        appId: APP_ID,
        fsOps: fsp,
        createDB: async () => db,
        probeSession,
      }),
    ).resolves.toMatchObject({
      status: 'READY',
      artifactId: artifact.artifactId,
      revisionId: REVISION_ID,
      ownerKind: 'resident',
      session: 'active',
      processId: 4321,
      currentOwner: true,
    });
    expect(probeSession).toHaveBeenCalledWith({
      serviceId,
      sessionId,
      sessionRoot: harness.layout.sessionPath,
    });
  });

  it('serializes status without materializing absent service state', async () => {
    const harness = await createHarness();
    const desired = await inspectArtifactBytes(harness.artifactPath);
    harness.calls.length = 0;

    const status = await harness.operator.status();
    expect(status).toMatchObject({
      schemaVersion: 3,
      health: 'absent',
      installation: { state: 'absent' },
      activation: null,
      desiredConvergence: {
        schemaVersion: 1,
        kind: 'wharfie.service.desired-convergence',
        appId: APP_ID,
        unit: harness.layout.unitName,
        desired: {
          artifactId: desired.artifactId,
          revisionId: REVISION_ID,
        },
        disposition: 'authorized',
        basis: 'physical-absence',
      },
    });
    expect(Object.keys(status.desiredConvergence).sort()).toEqual(
      [
        'appId',
        'basis',
        'desired',
        'disposition',
        'kind',
        'schemaVersion',
        'unit',
      ].sort(),
    );
    expect(
      harness.calls.filter(
        (/** @type {{command: string, args: string[]}} */ call) =>
          call.command === 'systemctl' &&
          ['daemon-reload', 'enable', 'start', 'stop'].includes(call.args[1]),
      ),
    ).toEqual([]);
    expect(harness.acquireOperationLock).toHaveBeenCalledTimes(1);
    expect(harness.acquireOperationLock).toHaveBeenCalledWith({
      serviceRoot: harness.layout.serviceRoot,
      uid: 1000,
    });
    expect(harness.releaseOperationLock).toHaveBeenCalledTimes(1);
    await expect(fsp.stat(harness.layout.serviceRoot)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(fsp.stat(harness.layout.controlPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  describe('after an interrupted first startup', () => {
    /**
     * @param {string[]} leftovers - Directories left inside the control root.
     * @returns {Promise<Record<string, any>>} - Harness with real readers.
     */
    async function interruptedStartup(leftovers) {
      const harness = await createHarness({ useProductionControlDB: true });
      const { controlPath, serviceRoot, stateRoot } = harness.layout;
      for (const directory of [
        harness.dataRoot,
        path.dirname(serviceRoot),
        serviceRoot,
        stateRoot,
        controlPath,
        ...leftovers.map((name) => path.join(controlPath, name)),
      ]) {
        await fsp.mkdir(directory, { recursive: true, mode: 0o700 });
        await fsp.chmod(directory, 0o700);
      }
      harness.observer = harness.createOperatorForTarget(TARGET, {
        readRuntimeState: readSystemdUserServiceRuntimeState,
      });
      return harness;
    }

    (process.platform === 'win32' ? it.skip : it).each([
      ['an empty control directory', []],
      ['only the initialization gate', ['.lmdb-init']],
      ['an unpublished volume', ['.lmdb-init', '.lmdb-init/new-lost']],
    ])('reports %s as absence, then installs', async (_, leftovers) => {
      const harness = await interruptedStartup(leftovers);
      const volume = path.join(harness.layout.controlPath, 'lmdb');

      await expect(harness.observer.status()).resolves.toMatchObject({
        health: 'absent',
        installation: { state: 'absent' },
        activation: null,
        runtime: null,
        desiredConvergence: {
          disposition: 'authorized',
          basis: 'physical-absence',
        },
      });
      await expect(fsp.stat(volume)).rejects.toMatchObject({ code: 'ENOENT' });

      await expect(harness.operator.install()).resolves.toMatchObject({
        action: 'install',
        outcome: 'target-active',
        health: 'healthy',
      });
      await expect(
        fsp.stat(path.join(volume, 'data.mdb')),
      ).resolves.toBeDefined();
    });

    it.each(['missing data', 'empty data', 'broken link'])(
      'still refuses a control volume with %s',
      async (damage) => {
        const harness = await interruptedStartup([]);
        const { layout } = harness;
        const volume = path.join(layout.controlPath, 'lmdb');
        if (damage === 'broken link') {
          await fsp.symlink(path.join(harness.root, 'gone'), volume, 'dir');
        } else {
          await fsp.mkdir(volume, { mode: 0o700 });
          if (damage === 'empty data')
            await fsp.writeFile(path.join(volume, 'data.mdb'), '');
        }

        await expect(harness.observer.status()).rejects.toThrow(
          /^LMDB read-only local volume/,
        );
        await expect(
          readSystemdUserServiceRuntimeState({ layout, appId: APP_ID }),
        ).rejects.toThrow(/^LMDB read-only local volume/);
      },
    );

    it('does not take another failure or a rollback boundary for absence', async () => {
      const harness = await interruptedStartup([]);
      const { layout } = harness;
      const failure = Object.assign(new Error('store host lost'), {
        code: 'local-store-host-read',
      });
      const createDB = async () => {
        throw failure;
      };
      const observer = harness.createOperatorForTarget(TARGET, {
        createControlDBClient: createDB,
      });
      await expect(observer.status()).rejects.toBe(failure);
      await expect(
        readSystemdUserServiceRuntimeState({ layout, appId: APP_ID, createDB }),
      ).rejects.toBe(failure);

      await expect(
        readSystemdUserServiceRuntimeState({ layout, appId: APP_ID }),
      ).resolves.toBeNull();
      await expect(
        readSystemdUserServiceRuntimeState({
          layout,
          appId: APP_ID,
          rollbackBoundary: true,
        }),
      ).rejects.toMatchObject({
        code: 'WHARFIE_READ_ONLY_STORE_NOT_FOUND',
        volumeAbsent: true,
      });
    });
  });

  it('does not hide a later symlinked state root behind an absent control root', async () => {
    const harness = await createHarness();
    for (const directory of [
      harness.dataRoot,
      path.dirname(harness.layout.serviceRoot),
      harness.layout.serviceRoot,
      harness.layout.stateRoot,
    ]) {
      await fsp.mkdir(directory, { recursive: true, mode: 0o700 });
      await fsp.chmod(directory, 0o700);
    }
    const redirect = path.join(harness.root, 'foreign-application-state');
    await fsp.mkdir(redirect, { mode: 0o700 });
    await fsp.symlink(redirect, harness.layout.applicationStatePath, 'dir');

    await expect(fsp.stat(harness.layout.controlPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(harness.operator.status()).resolves.toMatchObject({
      installation: { state: 'absent' },
      desiredConvergence: {
        disposition: 'conflict',
        basis: null,
      },
    });
  });

  it('retains a later transient state-root observation over an absent control root', async () => {
    const transientFsOps = new Proxy(fsp, {
      get(target, property, receiver) {
        if (property !== 'lstat') {
          return Reflect.get(target, property, receiver);
        }
        return async (/** @type {string} */ targetPath) => {
          if (path.basename(String(targetPath)) === 'application-state') {
            const error = new Error(
              'application-state observation interrupted',
            );
            Object.assign(error, { code: 'EAGAIN' });
            throw error;
          }
          return await target.lstat(targetPath);
        };
      },
    });
    const harness = await createHarness({ fsOps: transientFsOps });
    for (const directory of [
      harness.dataRoot,
      path.dirname(harness.layout.serviceRoot),
      harness.layout.serviceRoot,
      harness.layout.stateRoot,
    ]) {
      await fsp.mkdir(directory, { recursive: true, mode: 0o700 });
      await fsp.chmod(directory, 0o700);
    }

    await expect(fsp.stat(harness.layout.controlPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(harness.operator.status()).resolves.toMatchObject({
      installation: { state: 'absent' },
      desiredConvergence: {
        disposition: 'unknown',
        basis: null,
      },
    });
  });

  it('installs exact bytes, enables the fixed unit, and reports durable health', async () => {
    const harness = await createHarness();
    const source = await inspectArtifactBytes(harness.artifactPath);

    await expect(harness.operator.install()).resolves.toMatchObject({
      schemaVersion: 1,
      kind: 'wharfie.service.result',
      action: 'install',
      appId: APP_ID,
      outcome: 'target-active',
      health: 'healthy',
      activeArtifactId: source.artifactId,
      activeRevisionId: REVISION_ID,
    });

    const installedArtifact = path.join(
      harness.layout.releasesRoot,
      source.artifactId,
      'app',
    );
    await expect(fsp.readFile(installedArtifact)).resolves.toEqual(
      Buffer.from('packaged-artifact-v1'),
    );
    await expect(fsp.readlink(harness.layout.currentLink)).resolves.toBe(
      path.join('releases', source.artifactId),
    );
    await expect(
      fsp.readFile(harness.layout.unitPath, 'utf8'),
    ).resolves.toContain(
      'Environment="WHARFIE_RUNTIME_COMMAND=ledger-service"',
    );
    const installation = JSON.parse(
      await fsp.readFile(harness.layout.installationPath, 'utf8'),
    );
    expect(installation).toMatchObject({
      state: 'installed',
      appId: APP_ID,
      principal: { uid: 1000, linger: true },
      current: { artifactId: source.artifactId, revisionId: REVISION_ID },
    });
    await expect(
      readSystemdUserServiceReleaseByReference({
        layout: harness.layout,
        uid: process.getuid?.() ?? 1000,
        target: TARGET,
        reference: {
          artifactId: source.artifactId,
          revisionId: REVISION_ID,
        },
      }),
    ).resolves.toMatchObject({
      appId: APP_ID,
      artifactId: source.artifactId,
      revisionId: REVISION_ID,
      artifactPath: installedArtifact,
    });
    await expect(
      readSystemdUserServiceReleaseByReference({
        layout: harness.layout,
        uid: process.getuid?.() ?? 1000,
        target: TARGET,
        reference: {
          artifactId: source.artifactId,
          revisionId: `wrv1_${Buffer.alloc(32, 9).toString('base64url')}`,
        },
      }),
    ).rejects.toThrow(/immutable release disagrees with its reference/);
    expect(harness.calls).toEqual(
      expect.arrayContaining([
        {
          command: 'systemctl',
          args: [
            '--user',
            'show',
            '--property=UnitPath',
            '--value',
            '--no-pager',
          ],
        },
        {
          command: 'systemctl',
          args: ['--user', 'daemon-reload'],
        },
        {
          command: 'systemctl',
          args: ['--user', 'enable', 'wharfie-service-demo.service'],
        },
      ]),
    );

    await expect(harness.operator.status()).resolves.toMatchObject({
      schemaVersion: 3,
      kind: 'wharfie.service.status',
      health: 'healthy',
      systemd: { activeState: 'active', unitFileState: 'enabled' },
      wiring: {
        state: 'managed',
        unitFile: 'managed',
        effectiveUnit: 'managed',
        cleanupPending: false,
      },
      runtime: {
        status: 'READY',
        revisionId: REVISION_ID,
        session: 'active',
      },
      desiredConvergence: {
        desired: {
          artifactId: source.artifactId,
          revisionId: REVISION_ID,
        },
        disposition: 'authorized',
        basis: 'durable-active',
      },
    });
  });

  it('converges an absent service without requiring an install/update guess', async () => {
    const harness = await createHarness();
    const target = await inspectArtifactBytes(harness.artifactPath);

    await expect(harness.operator.converge()).resolves.toMatchObject({
      schemaVersion: 1,
      kind: 'wharfie.service.result',
      action: 'converge',
      requestStatus: 'fulfilled',
      outcome: 'target-active',
      health: 'healthy',
      activeArtifactId: target.artifactId,
      activeRevisionId: REVISION_ID,
    });
    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'healthy',
      activation: {
        phase: 'ACTIVE',
        selected: {
          artifactId: target.artifactId,
          revisionId: REVISION_ID,
        },
      },
    });
  });

  it.each(['empty data', 'missing ledger table'])(
    'refuses service activation without initializing an existing control volume with %s',
    async (damage) => {
      const harness = await createHarness({ useProductionControlDB: true });
      const { controlPath } = harness.layout;
      const volume = path.join(controlPath, 'lmdb');
      const data = path.join(volume, 'data.mdb');
      if (damage === 'empty data') {
        await fsp.mkdir(volume, { recursive: true, mode: 0o700 });
        await fsp.writeFile(data, '', { mode: 0o600 });
      } else {
        const db = await createControlDBClient('lmdb', { path: controlPath });
        try {
          await db.put({
            tableName: 'other',
            keyName: 'id',
            record: { id: 'retained' },
          });
        } finally {
          await db.close();
        }
      }
      const before = await fsp.readFile(data);
      await expect(harness.operator.converge()).rejects.toMatchObject({
        code: 'WHARFIE_READ_ONLY_STORE_NOT_FOUND',
        volumeAbsent: false,
      });
      expect(await fsp.readFile(data)).toEqual(before);
      expect(harness.state.active).toBe(false);
      if (damage === 'empty data')
        expect(await fsp.readdir(volume)).toEqual(['data.mdb']);
    },
  );

  (process.platform === 'linux' ? it : it.skip)(
    'persists desired-target convergence through the production LMDB manager path',
    async () => {
      const harness = await createHarness({ useProductionControlDB: true });
      await harness.operator.converge();
      await expect(
        fsp.stat(path.join(harness.layout.controlPath, 'lmdb', 'data.mdb')),
      ).resolves.toBeDefined();
      await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
      const target = await inspectArtifactBytes(harness.artifactPath);

      await expect(harness.operator.converge()).resolves.toMatchObject({
        action: 'converge',
        requestStatus: 'fulfilled',
        outcome: 'target-active',
        activeArtifactId: target.artifactId,
      });
      await expect(harness.operator.status()).resolves.toMatchObject({
        health: 'healthy',
        activation: {
          phase: 'ACTIVE',
          selected: { artifactId: target.artifactId },
        },
      });
    },
  );

  (process.platform === 'win32' ? it.skip : it)(
    'never holds the control store across a resident stop or start, and writes through a live resident',
    async () => {
      // Each systemctl start runs a real process that holds the control store
      // for its life, as the resident does; stop ends it. A store that the
      // activation still held at start would leave that process waiting for
      // the holder lock.
      const harness = await createHarness({ useProductionControlDB: true });
      const holderScript = fileURLToPath(
        new URL('../../fixtures/local-store-host-child.js', import.meta.url),
      );
      const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));
      /** @type {{child: import('node:child_process').ChildProcess, next: () => Promise<Record<string, any>>, exited: Promise<unknown>} | undefined} */
      let holder;
      /** @type {Array<{operation: string, activationHeldStore: boolean, holder?: Record<string, any>}>} */
      const transitions = [];
      const startHolder = async () => {
        const child = spawn(
          process.execPath,
          [holderScript, harness.layout.controlPath, '0'],
          { cwd: repoRoot, stdio: ['pipe', 'pipe', 'inherit'] },
        );
        const exited = once(child, 'exit');
        const lines = createInterface({
          input: /** @type {import('node:stream').Readable} */ (child.stdout),
        })[Symbol.asyncIterator]();
        const next = async () => {
          const line = await lines.next();
          if (line.done) throw new Error('The holder exited without output.');
          return JSON.parse(line.value);
        };
        holder = { child, next, exited };
        return await next();
      };
      const stopHolder = async () => {
        const current = holder;
        holder = undefined;
        if (!current) return;
        current.child.stdin?.end('stop\n');
        // Bounded: a holder that does not stop is killed, never awaited.
        const killer = setTimeout(() => current.child.kill('SIGKILL'), 10_000);
        try {
          await current.exited;
        } finally {
          clearTimeout(killer);
        }
      };
      const base = /** @type {any} */ (harness.execute).getMockImplementation();
      harness.execute.mockImplementation(
        async (/** @type {string} */ command, /** @type {string[]} */ args) => {
          const operation = command === 'systemctl' ? args[1] : undefined;
          if (operation === 'start' || operation === 'stop') {
            const activationHeldStore = hasOpenLmdbEnvironment(
              harness.layout.controlPath,
            );
            if (operation === 'stop') await stopHolder();
            const started =
              operation === 'start' && !holder
                ? await startHolder()
                : undefined;
            transitions.push({
              operation,
              activationHeldStore,
              ...(started ? { holder: started } : {}),
            });
          }
          return await base(command, args);
        },
      );
      try {
        await harness.operator.converge();
        await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
        const target = await inspectArtifactBytes(harness.artifactPath);
        await expect(harness.operator.converge()).resolves.toMatchObject({
          action: 'converge',
          requestStatus: 'fulfilled',
          outcome: 'target-active',
          activeArtifactId: target.artifactId,
        });
        // The update's final transition was written while the new holder
        // ran, so it went through that holder; it is durable in its store.
        await expect(readActivationRecord(harness)).resolves.toMatchObject({
          phase: 'ACTIVE',
          selected: { artifactId: target.artifactId },
        });
        expect(transitions.map((transition) => transition.operation)).toEqual([
          'start',
          'stop',
          'start',
        ]);
        for (const transition of transitions) {
          expect(transition.activationHeldStore).toBe(false);
          if (transition.operation === 'start') {
            expect(transition.holder).toMatchObject({ ready: true });
          }
        }
        expect(hasOpenLmdbEnvironment(harness.layout.controlPath)).toBe(false);
      } finally {
        await stopHolder();
      }
    },
    60_000,
  );

  it('converges an already healthy exact target without changing its activation generation', async () => {
    const harness = await createHarness();
    await harness.operator.converge();
    const activationBefore = await readActivationRecord(harness);
    harness.calls.length = 0;

    await expect(harness.operator.converge()).resolves.toMatchObject({
      action: 'converge',
      requestStatus: 'fulfilled',
      outcome: 'target-active',
      health: 'healthy',
    });
    await expect(readActivationRecord(harness)).resolves.toEqual(
      activationBefore,
    );
    expect(systemdMutations(harness.calls)).toEqual([]);
  });

  /** @param {{command: string, args: string[]}[]} calls - Recorded host commands. */
  function systemdMutations(calls) {
    return calls.filter(
      ({ command, args }) => command === 'systemctl' && args[1] !== 'show',
    );
  }

  it('lets systemd finish a pending automatic restart without holding the control store or bouncing the successor', async () => {
    const inspect = jest.fn(inspectArtifactBytes);
    const harness = await createHarness({
      useProductionControlDB: true,
      inspectArtifactBytes: inspect,
    });
    await harness.operator.converge();
    const before = await readActivationRecord(harness);
    harness.calls.length = 0;
    harness.state.restartPending = true;
    harness.state.runtimeMode = 'stale-session';
    const read = harness.readRuntimeState.getMockImplementation();
    /** @type {boolean[]} */
    const storeHeld = [];
    inspect.mockImplementation(async (file) => {
      storeHeld.push(hasOpenLmdbEnvironment(harness.layout.controlPath));
      return await inspectArtifactBytes(file);
    });
    harness.readRuntimeState.mockImplementation(async () => {
      storeHeld.push(hasOpenLmdbEnvironment(harness.layout.controlPath));
      const state = await read();
      if (harness.state.restartPending) {
        // The restart timer expires just after the first observation of
        // activating/auto-restart with the killed resident's stale READY.
        harness.state.restartPending = false;
        harness.state.runtimeMode = 'matching';
      }
      return state;
    });

    await expect(harness.operator.converge()).resolves.toMatchObject({
      requestStatus: 'fulfilled',
      outcome: 'target-active',
      health: 'healthy',
    });
    expect(storeHeld).toContain(false);
    expect(storeHeld).not.toContain(true);
    expect(systemdMutations(harness.calls)).toEqual([]);
    await expect(readActivationRecord(harness)).resolves.toEqual(before);
  });

  it('repairs an automatic restart that goes inactive with the killed resident’s stale READY', async () => {
    const harness = await createHarness();
    await harness.operator.converge();
    harness.calls.length = 0;
    harness.state.restartPending = true;
    harness.state.runtimeMode = 'stale-session';
    harness.state.repairRuntimeOnStartOnce = true;
    const read = harness.readRuntimeState.getMockImplementation();
    harness.readRuntimeState.mockImplementationOnce(async () => {
      harness.state.restartPending = false;
      harness.state.active = false;
      return await read();
    });

    await expect(harness.operator.converge()).resolves.toMatchObject({
      requestStatus: 'fulfilled',
      health: 'healthy',
      outcome: 'target-active',
    });
    const actions = systemdMutations(harness.calls).map(({ args }) => args[1]);
    expect(
      actions.filter((action) =>
        ['stop', 'reset-failed', 'start'].includes(action),
      ),
    ).toEqual(['start']);
  });

  it('does not claim recovery or restart a resident stuck in STARTING', async () => {
    const harness = await createHarness();
    await harness.operator.converge();
    harness.calls.length = 0;
    harness.state.runtimeMode = 'starting';

    // With no elapsed time the attempt cap alone must end the poll. There
    // are three observations, with a wait between them but none after the last.
    const wait = jest.fn(async () => undefined);
    const operator = harness.createOperatorForTarget(TARGET, {
      monotonicNow: () => 0,
      startTimeoutMs: 2,
      pollIntervalMs: 1,
      wait,
    });
    await expect(operator.converge()).rejects.toMatchObject({
      code: 'systemd-user-service-health-timeout',
      expected: 'healthy-or-failed',
      status: { health: 'starting' },
    });
    expect(wait.mock.calls).toEqual([[1], [1]]);
    expect(systemdMutations(harness.calls)).toEqual([]);
  });

  it('keeps the STARTING observation without sleeping when its final probe consumes the activation budget', async () => {
    const h = await createHarness();
    await h.operator.converge();
    h.calls.length = 0;
    h.state.runtimeMode = 'starting';
    const execute = h.execute.getMockImplementation();
    const wait = jest.fn(async () => undefined);
    let clock = 0;
    const operator = h.createOperatorForTarget(TARGET, {
      monotonicNow: () => clock,
      startTimeoutMs: 10,
      wait,
      execute: async (
        /** @type {string} */ command,
        /** @type {string[]} */ args,
        /** @type {{timeoutMs: number} | undefined} */ limit,
      ) => {
        const result = await execute(command, args);
        // Linger is the last part of a complete observation. Only the bounded
        // activation poll should consume time, not its unbounded preflight.
        if (command === 'loginctl' && limit) clock += limit.timeoutMs;
        return result;
      },
    });
    await expect(operator.converge()).rejects.toMatchObject({
      code: 'systemd-user-service-health-timeout',
      expected: 'healthy-or-failed',
      status: { health: 'starting', persistence: { linger: true } },
    });
    expect(clock).toBe(10);
    expect(wait).not.toHaveBeenCalled();
    expect(systemdMutations(h.calls)).toEqual([]);
  });

  it.each(['automatic restart', 'stop'])(
    'repairs the selected release when the resident fails during %s',
    async (phase) => {
      const harness = await createHarness();
      await harness.operator.converge();
      harness.calls.length = 0;
      if (phase === 'automatic restart') {
        harness.state.restartPending = true;
        harness.readRuntimeState.mockImplementationOnce(async () => {
          harness.state.restartPending = false;
          harness.state.systemdMode = 'failed';
          return null;
        });
      } else {
        harness.state.runtimeMode = 'wrong-process';
        harness.state.repairRuntimeOnStartOnce = true;
        harness.state.exitFailedOnStopOnce = true;
      }

      await expect(harness.operator.converge()).resolves.toMatchObject({
        health: 'healthy',
        outcome: 'target-active',
      });
      const actions = systemdMutations(harness.calls).map(
        ({ args }) => args[1],
      );
      expect(
        actions.filter((action) =>
          ['stop', 'reset-failed', 'start'].includes(action),
        ),
      ).toEqual(['stop', 'reset-failed', 'start']);
    },
  );

  it('refuses to reset a different unit that appeared during stop', async () => {
    const harness = await createHarness();
    await harness.operator.converge();
    harness.calls.length = 0;
    harness.state.systemdMode = 'failed';
    const execute = harness.execute.getMockImplementation();
    harness.execute.mockImplementation(
      async (/** @type {string} */ command, /** @type {string[]} */ args) => {
        const result = await execute(command, args);
        if (command === 'systemctl' && args[1] === 'stop') {
          harness.state.fragmentPath = '/etc/systemd/user/foreign.service';
        }
        return result;
      },
    );

    await expect(harness.operator.converge()).rejects.toThrow(
      /cannot reset failure on different unit wiring/,
    );
    expect(systemdMutations(harness.calls).map(({ args }) => args[1])).toEqual([
      'stop',
    ]);
  });

  it('clears systemd failure state and restarts an exact desired target', async () => {
    const harness = await createHarness();
    await harness.operator.converge();
    const activationBefore = await readActivationRecord(harness);
    harness.state.systemdMode = 'failed';
    harness.calls.length = 0;

    await expect(harness.operator.converge()).resolves.toMatchObject({
      action: 'converge',
      requestStatus: 'fulfilled',
      outcome: 'target-active',
      health: 'healthy',
    });
    await expect(readActivationRecord(harness)).resolves.toEqual(
      activationBefore,
    );
    expect(harness.calls).toEqual(
      expect.arrayContaining([
        {
          command: 'systemctl',
          args: ['--user', 'stop', 'wharfie-service-demo.service'],
        },
        {
          command: 'systemctl',
          args: ['--user', 'reset-failed', 'wharfie-service-demo.service'],
        },
        {
          command: 'systemctl',
          args: ['--user', 'start', 'wharfie-service-demo.service'],
        },
      ]),
    );
  });

  it('restarts an exact desired target whose live runtime proof is degraded', async () => {
    const harness = await createHarness();
    await harness.operator.converge();
    const activationBefore = await readActivationRecord(harness);
    harness.state.runtimeMode = 'wrong-process';
    harness.state.repairRuntimeOnStartOnce = true;
    harness.calls.length = 0;

    await expect(harness.operator.converge()).resolves.toMatchObject({
      action: 'converge',
      requestStatus: 'fulfilled',
      outcome: 'target-active',
      health: 'healthy',
    });
    await expect(readActivationRecord(harness)).resolves.toEqual(
      activationBefore,
    );
    expect(harness.calls).toEqual(
      expect.arrayContaining([
        {
          command: 'systemctl',
          args: ['--user', 'stop', 'wharfie-service-demo.service'],
        },
        {
          command: 'systemctl',
          args: ['--user', 'start', 'wharfie-service-demo.service'],
        },
      ]),
    );
  });

  it('replaces a permanently failed first-install target with a different desired artifact', async () => {
    const harness = await createHarness();
    const failing = await inspectArtifactBytes(harness.artifactPath);
    harness.state.failedArtifactId = failing.artifactId;

    await expect(harness.operator.converge()).resolves.toMatchObject({
      action: 'converge',
      requestStatus: 'pending',
      outcome: 'in-flight',
      activeArtifactId: null,
    });

    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    const desired = await inspectArtifactBytes(harness.artifactPath);

    await expect(harness.operator.converge()).resolves.toMatchObject({
      action: 'converge',
      requestStatus: 'fulfilled',
      outcome: 'target-active',
      health: 'healthy',
      activeArtifactId: desired.artifactId,
      rollbackArtifactId: null,
    });
  });

  it('converges a new invoking artifact through the ordinary update path', async () => {
    const harness = await createHarness();
    const source = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.converge();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    const target = await inspectArtifactBytes(harness.artifactPath);

    await expect(harness.operator.converge()).resolves.toMatchObject({
      action: 'converge',
      requestStatus: 'fulfilled',
      outcome: 'target-active',
      health: 'healthy',
      activeArtifactId: target.artifactId,
      rollbackArtifactId: source.artifactId,
    });
  });

  it.each([false, true])(
    'finishes only the guarded B → A handoff after ACTIVE before reopening (restored: %s)',
    async (failed) => {
      const { harness, a, b, faults, guard, retained, inspect } =
        await drainedPair();
      await expect(retained().converge()).rejects.toThrow(/pinned/);
      if (failed) harness.state.failedArtifactId = a.artifactRecord.artifactId;
      faults.afterPause = true;
      await expect(retained().converge(guard)).rejects.toThrow(/paused/);
      const pending = await inspect();
      expect(pending).toMatchObject({
        health: 'degraded',
        desiredConvergence: { disposition: 'conflict', basis: null },
        activation: { phase: 'QUIESCING' },
        retainedTransition: { pending: guard.retainedTransition },
        admission: {
          state: 'CLOSED',
          drain: { transitionId: guard.retainedTransition },
        },
      });
      faults.afterPause = false;
      faults.beforeOpen = true;
      await expect(retained().converge(guard)).rejects.toThrow(/paused/);
      const selected = failed ? b : a;
      const peer = failed ? a : b;
      const closed = await inspect();
      expect(closed).toMatchObject({
        health: 'degraded',
        desiredConvergence: { disposition: 'conflict', basis: null },
        activation: {
          phase: 'ACTIVE',
          selected: { artifactId: selected.artifactRecord.artifactId },
        },
        retainedTransition: { last: guard.retainedTransition, pending: null },
        admission: { state: 'CLOSED', revisionId: b.revision.revisionId },
      });
      harness.calls.length = 0;
      faults.beforeOpen = false;
      await expect(
        retained().converge({
          retainedTransition: closed.retainedTransition.next,
        }),
      ).rejects.toThrow();
      expect((await inspect()).admission).toEqual(closed.admission);
      await expect(retained().converge(guard)).resolves.toMatchObject({
        action: 'converge',
        requestStatus: failed ? 'failed' : 'fulfilled',
        outcome: failed ? 'source-restored' : 'target-active',
        activeArtifactId: selected.artifactRecord.artifactId,
        rollbackArtifactId: peer.artifactRecord.artifactId,
        admission: { state: 'OPEN', revisionId: selected.revision.revisionId },
      });
      const opened = await inspect();
      expect(opened.admission.state).toBe('OPEN');
      expect(opened.health).toBe('healthy');
      if (failed)
        await expect(retained().converge(guard)).rejects.toThrow(
          /retained release pair/,
        );
      else
        await expect(retained().converge(guard)).resolves.toMatchObject({
          admission: opened.admission,
        });
      expect(systemdMutations(harness.calls)).toEqual([]);
    },
    30_000,
  );

  it('refuses a manual pause that races retained rollback preflight under the service lock', async () => {
    const { harness, guard, retained, inspect, manualPause } =
      await drainedPair();
    await manualPause();
    const paused = await inspect();
    expect(paused.admission).toMatchObject({ state: 'CLOSED', drain: null });
    harness.calls.length = 0;
    await expect(retained().converge(guard)).rejects.toThrow(/admission pause/);
    expect((await inspect()).admission).toEqual(paused.admission);
    expect(systemdMutations(harness.calls)).toEqual([]);
  }, 30_000);

  it('retires a guarded update without touching a later manual pause or authorizing takeover', async () => {
    const { harness, a, b, retained, inspect, manualPause } =
      await drainedPair();
    const before = await inspect();
    const guard = {
      source: before.activation.selected,
      target: before.activation.rollback,
      transitionId: before.retainedTransition.next,
      admissionVersion: before.admission.version,
    };
    await manualPause();
    const paused = await inspect();
    expect(identifyDrain(paused, guard)).toBe('superseded-unstarted');
    harness.calls.length = 0;
    const request = {
      drain: true,
      fromArtifactId: b.artifactRecord.artifactId,
      drainGuard: guard,
    };
    harness.state.runtimeMode = 'stale-session';
    await expect(retained().update(request)).rejects.toThrow(/health/);
    expect((await inspect()).drainGeneration.recordVersion).toBe(
      before.drainGeneration.recordVersion,
    );
    harness.state.runtimeMode = 'matching';
    await expect(retained().update(request)).resolves.toMatchObject({
      requestStatus: 'refused',
      reason: 'independent-pause',
      outcome: 'source-retained',
      health: 'healthy',
      activeArtifactId: b.artifactRecord.artifactId,
      drainTransitionId: guard.transitionId,
      admission: { state: 'CLOSED', version: paused.admission.version },
    });
    const after = await inspect();
    expect(identifyDrain(after, guard)).toBe('superseded');
    expect(after.admission).toEqual(paused.admission);
    expect(after).toMatchObject({
      health: 'degraded',
      drainGeneration: { residentHealth: 'healthy' },
      desiredConvergence: { disposition: 'conflict' },
    });
    expect(() =>
      validateSingleNodeRemoteDrainSource(after, b.desired, a.desired, guard),
    ).toThrow(/exact managed drain source/);
    expect(systemdMutations(harness.calls)).toEqual([]);
  }, 30_000);

  it('checks both retained releases under the activation lock and resumes only their exact change', async () => {
    const harness = await createHarness();
    const a = await harness.operator.converge();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    const b = await harness.operator.converge();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v1');
    const inspect = () => harness.operator.status({ retainedTransition: true });
    const before = await inspect();
    const { retainedTransition } = before;
    const target = {
      intent: { appId: APP_ID },
      artifact: { artifactId: a.activeArtifactId, revisionId: REVISION_ID },
    };
    const source = {
      intent: { appId: APP_ID },
      artifact: { artifactId: b.activeArtifactId, revisionId: REVISION_ID },
    };
    expect(
      validateSingleNodeRemoteServiceIdentity(before, source, target),
    ).toMatchObject({ activeArtifactId: b.activeArtifactId });
    const guard = { retainedTransition: retainedTransition.next };
    harness.calls.length = 0;
    await expect(
      harness.operator.converge({
        retainedTransition: retainedTransition.last,
      }),
    ).rejects.toThrow(/retained release pair/);
    expect(systemdMutations(harness.calls)).toEqual([]);
    harness.state.failStartResponseOnce = true;
    await expect(harness.operator.converge(guard)).rejects.toMatchObject({
      code: 'systemd-user-service-activation-recovery-required',
    });
    await expect(inspect()).resolves.toMatchObject({
      retainedTransition: { pending: retainedTransition.next },
      desiredConvergence: {
        disposition: 'authorized',
        basis: 'durable-change',
      },
      activation: {
        action: 'update',
        rollback: { artifactId: a.activeArtifactId },
      },
    });
    await expect(harness.operator.converge(guard)).resolves.toMatchObject({
      activeArtifactId: a.activeArtifactId,
      rollbackArtifactId: b.activeArtifactId,
      health: 'healthy',
    });
    harness.calls.length = 0;
    const after = await inspect();
    expect(after).toMatchObject({
      retainedTransition: { last: retainedTransition.next },
    });
    expect(validateSingleNodeRemoteServiceStatus(after, target)).toMatchObject({
      health: 'healthy',
    });
    await expect(harness.operator.converge(guard)).resolves.toMatchObject({
      activeArtifactId: a.activeArtifactId,
    });
    expect(systemdMutations(harness.calls)).toEqual([]);
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    await harness.operator.converge();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v1');
    await expect(harness.operator.converge(guard)).rejects.toThrow(
      /retained release pair/,
    );
  }, 30_000);

  it('does not start a second change when recovery of the retained transition finds durable work', async () => {
    let mode = 'clear';
    const harness = await createHarness({
      listRuns: async () => {
        if (mode === 'interrupt') throw new Error('quiescence interrupted');
        return {
          items:
            mode === 'clear'
              ? []
              : [
                  {
                    runId: 'running-work',
                    appId: APP_ID,
                    revisionId: REVISION_ID,
                    kind: 'workflow',
                    status: 'RUNNING',
                    version: 1,
                    lastSequence: 1,
                    createdAt: 1,
                    updatedAt: 1,
                  },
                ],
        };
      },
    });
    const a = await harness.operator.converge();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    const b = await harness.operator.converge();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v1');
    const inspect = () => harness.operator.status({ retainedTransition: true });
    const guard = {
      retainedTransition: (await inspect()).retainedTransition.next,
    };
    mode = 'interrupt';
    await expect(harness.operator.converge(guard)).rejects.toMatchObject({
      code: 'systemd-user-service-activation-recovery-required',
    });
    mode = 'blocked';
    await expect(harness.operator.converge(guard)).resolves.toMatchObject({
      requestStatus: 'refused',
      outcome: 'source-retained',
      health: 'healthy',
      activeArtifactId: b.activeArtifactId,
      rollbackArtifactId: a.activeArtifactId,
    });
    await expect(inspect()).resolves.toMatchObject({
      retainedTransition: { last: guard.retainedTransition, pending: null },
      activation: { lastOutcome: 'source-retained' },
    });
    mode = 'clear';
    await expect(harness.operator.converge(guard)).rejects.toThrow(
      /retained release pair/,
    );
  }, 30_000);

  describe('rollback from a release that cannot become healthy', () => {
    /** @type {Array<() => Promise<void>>} */
    const socketCleanups = [];
    afterEach(async () => {
      for (const close of socketCleanups.splice(0).reverse()) await close();
    });

    /**
     * Close the isolated adapter to persist the change before the next
     * manager invocation opens its own view.
     * @param {Record<string,any>} harness - Service harness.
     * @param {(store: ReturnType<typeof createCoordinatorAuthority>) => Promise<any>} work - One transaction.
     */
    async function withAuthority(harness, work) {
      const db = await harness.controlDBClient('lmdb', {
        path: harness.layout.controlPath,
      });
      try {
        return await work(
          createCoordinatorAuthority({
            db,
            tableName: harness.layout.executionLedgerTable,
          }),
        );
      } finally {
        await db.close();
      }
    }

    // Persist the actual lifecycle, claim and authority left by B. Run the
    // controller against serialized guest observations, including the first
    // preflight and an optional interruption after journaling, before dispatch.
    async function preLifecycleRollback(
      history = 'killed',
      killedDuring = 'READY',
      includeOther = false,
    ) {
      const a = await createSingleNodeStatusAuthorityFixture({ appId: APP_ID });
      const b = createSingleNodeStatusUpdateTarget(a, 'b');
      let journal = settleSingleNodeDeploymentReleaseTransition(
        recordSingleNodeDeploymentActivation(
          prepareSingleNodeDeploymentReleaseUpdate(
            createSingleNodeStatusActiveJournal(a),
            b.desired,
            true,
          ),
          activationEvidence({ ...a, ...b }),
        ),
      );
      const faults = {
        endpoint: '',
        interrupt: false,
        crash: '',
        race: '',
        duringScan: '',
        duringStop: '',
        pidDrift: false,
        busy: false,
      };
      let dispatches = 0;
      const h = await createHarness({
        useProductionControlDB: history === 'native',
        artifactBytes: Buffer.from('status Linux SEA payload'),
        listRuns: async () => {
          if (faults.duringScan) {
            if (faults.duringScan === 'pid') faults.pidDrift = true;
            else faults.endpoint = faults.duringScan;
            faults.duringScan = '';
          }
          return {
            items: faults.busy
              ? [
                  {
                    appId: APP_ID,
                    revisionId: b.revision.revisionId,
                    runId: 'new-work',
                    kind: 'workflow',
                    status: 'RUNNING',
                    version: 1,
                    lastSequence: 1,
                    createdAt: 1,
                    updatedAt: 1,
                  },
                ]
              : [],
          };
        },
      });
      let clock = 0;
      const operator = (/** @type {typeof a.revision} */ revision) =>
        h.createOperatorForTarget(TARGET, {
          fsOps: {
            ...fsp,
            rename: async (
              /** @type {string} */ from,
              /** @type {string} */ to,
            ) => {
              await fsp.rename(from, to);
              if (
                ((faults.crash === 'LINK' && to === h.layout.currentLink) ||
                  (faults.crash === 'RECEIPT' &&
                    to === h.layout.installationPath)) &&
                path.basename(await fsp.readlink(h.layout.currentLink)) ===
                  a.artifactRecord.artifactId
              ) {
                const point = faults.crash;
                faults.crash = '';
                throw new Error(`interrupted after ${point} rename`);
              }
            },
          },
          createLocalApplicationActivation: (
            /** @type {Parameters<typeof createLocalApplicationActivation>[0]} */ control,
          ) => {
            const store = createLocalApplicationActivation(control);
            const interruptAfter =
              (/** @type {string} */ method) =>
              async (/** @type {Record<string,any>} */ input) => {
                const result = await store[method](input);
                const { phase, transition } = result.activation;
                if (transition?.retryTarget && faults.crash === phase) {
                  faults.crash = '';
                  throw new Error(`interrupted after ${phase}`);
                }
                return result;
              };
            return {
              ...store,
              beginChange: interruptAfter('beginChange'),
              markQuiescent: interruptAfter('markQuiescent'),
              markSelected: interruptAfter('markSelected'),
              markActivating: interruptAfter('markActivating'),
              assertCanSelect: async (
                /** @type {Record<string,any>} */ input,
              ) => {
                await store.assertCanSelect(input);
                if (faults.race) {
                  faults.endpoint = faults.race;
                  faults.race = '';
                }
              },
            };
          },
          readEmbeddedRevisionRuntimePair: async () => ({
            revision,
            runtime: {
              appId: APP_ID,
              revisionId: revision.revisionId,
              target: TARGET,
            },
          }),
          monotonicNow: () => clock,
          wait: async (/** @type {number} */ ms) => {
            clock += ms;
          },
        });
      const retained = operator(a.revision);
      let other;
      if (includeOther) {
        await fsp.writeFile(h.artifactPath, 'unrelated Linux SEA payload');
        await retained.converge();
        other = JSON.parse(
          await fsp.readFile(h.layout.installationPath, 'utf8'),
        ).current;
        await fsp.writeFile(h.artifactPath, 'status Linux SEA payload');
      }
      await retained.converge();
      await fsp.writeFile(h.artifactPath, 'updated Linux SEA payload b');
      await operator(b.revision).converge();
      await fsp.writeFile(h.artifactPath, 'status Linux SEA payload');
      const serviceId = createLedgerServiceId({ appId: APP_ID });
      const sessionRoot = h.layout.sessionPath;
      const oldId = createLedgerServiceSessionId();
      const newId = createLedgerServiceSessionId();
      const identity = { serviceId, sessionRoot, sessionId: oldId };
      const command = getLocalServiceSessionOwnerCommandEndpoint(identity);
      const session = getLocalServiceSessionEndpoint(identity);
      const newSession = getLocalServiceSessionEndpoint({
        ...identity,
        sessionId: newId,
      });
      const bootId = createLedgerServiceSessionId();
      const native = history === 'native';
      const boot = { serviceId, sessionRoot, sessionId: bootId };
      const bootSession = getLocalServiceSessionEndpoint(boot);
      const bootCommand = getLocalServiceSessionOwnerCommandEndpoint(boot);
      /** @type {(() => Promise<void>) | undefined} */
      let stopBoot;
      async function bootSource(legacy = true) {
        const open = () =>
          h.controlDBClient('lmdb', { path: h.layout.controlPath });
        let db = await open();
        // An already-installed B can still admit the selected source while
        // QUIESCING. Model that old reader only for B's startup, leaving the
        // real pending record and every transaction condition in place.
        const reader = {
          ...db,
          get: async (/** @type {Record<string, any>} */ input) => {
            const row = await db.get(input);
            if (
              legacy &&
              row &&
              input.sortKeyValue === LOCAL_APPLICATION_ACTIVATION_SORT_KEY
            )
              delete row.unhealthy_rollback_id;
            return row;
          },
          transactionWrite: (/** @type {Record<string, any>} */ input) =>
            db.transactionWrite(input),
        };
        const stores = { tableName: h.layout.executionLedgerTable, db: reader };
        const resident = createLedgerService({
          ...boot,
          appId: APP_ID,
          artifactId: b.artifactRecord.artifactId,
          revisionId: b.revision.revisionId,
          lifecycle: createLedgerServiceLifecycle(stores),
          ownership: createLedgerServiceOwnership(stores),
          acquireSession: native
            ? undefined
            : async () => ({
                ...boot,
                endpoint: bootSession,
                ownerCommandEndpoint: bootCommand,
                release: async () => {},
              }),
        });
        try {
          await resident.start({ deferReady: true });
          const session = resident.getLocalOwner()?.commandSession;
          if (native && session) socketCleanups.push(session.release);
          const acquisitionFence = await getLocalApplicationServiceStartFence({
            ...stores,
            appId: APP_ID,
            artifactId: b.artifactRecord.artifactId,
            revisionId: b.revision.revisionId,
          });
          const coordinator = createCoordinatorAuthority({
            ...stores,
            acquisitionFence,
          });
          const { authority } = await coordinator.acquire({
            appId: APP_ID,
            coordinatorId: bootId,
            requestId: `coordinator-authority:acquire:${bootId}`,
          });
          const server = native
            ? await createLocalOwnerCommandServer({
                session,
                handleCommand: async () => {
                  throw new Error('Recovery must not submit a command to B.');
                },
              })
            : undefined;
          if (server) socketCleanups.push(server.close);
          await resident.markReady();
          h.state.active = true;
          stopBoot = async () => {
            db = await open();
            try {
              await resident.beginStopping();
              await server?.close();
              if (faults.duringStop !== 'held')
                await coordinator.release({
                  authority,
                  requestId: `coordinator-authority:release:${bootId}`,
                });
              await resident.stop();
              stopBoot = undefined;
            } finally {
              await db.close();
            }
          };
          return authority;
        } finally {
          await db.close();
        }
      }
      async function publishResident(
        /** @type {typeof a | typeof b} */ release,
      ) {
        const db = await h.controlDBClient('lmdb', {
          path: h.layout.controlPath,
        });
        try {
          const control = { db, tableName: h.layout.executionLedgerTable };
          const lifecycle = createLedgerServiceLifecycle(control);
          const ownership = createLedgerServiceOwnership(control);
          const coordinator = createCoordinatorAuthority(control);
          const sessionId = release === b ? oldId : newId;
          const owner = {
            serviceId,
            sessionId,
            scopeId:
              history === 'foreign'
                ? 'another-root'
                : getLocalServiceSessionScopeId({ sessionRoot }),
            principalId:
              history === 'principal'
                ? 'other-user'
                : getLocalServiceSessionPrincipalId(),
          };
          const expected = await ownership.getOwnership({ serviceId });
          if (release === a && history === 'killed')
            expect(expected).toMatchObject({
              sessionId: oldId,
              ownerKind: 'resident',
            });
          if (release === a) {
            // Run the resident's actual ownership and lifecycle path. Only
            // the candidate socket binding and transport are simulated.
            const resident = createLedgerService({
              appId: APP_ID,
              artifactId: a.artifactRecord.artifactId,
              revisionId: a.revision.revisionId,
              lifecycle,
              ownership,
              sessionId,
              sessionRoot,
              acquireSession: async () => ({
                serviceId,
                sessionId,
                sessionRoot,
                endpoint: newSession,
                ownerCommandEndpoint:
                  getLocalServiceSessionOwnerCommandEndpoint({
                    serviceId,
                    sessionId,
                    sessionRoot,
                  }),
                release: async () => {},
              }),
            });
            await resident.start({ deferReady: true });
            await coordinator.acquire({
              appId: APP_ID,
              coordinatorId: sessionId,
              requestId: `acquire-${sessionId}`,
            });
            await resident.markReady();
            return;
          }
          const claimed = await ownership.claimOwnership({
            ...owner,
            appId: APP_ID,
            ownerKind: 'resident',
            expected,
          });
          const started = await lifecycle.start({
            appId: APP_ID,
            serviceId,
            sessionId,
            artifactId: release.artifactRecord.artifactId,
            revisionId: release.revision.revisionId,
          });
          const token = {
            serviceId,
            sessionId,
            generation: started.lifecycle.generation,
          };
          const acquired = await coordinator.acquire({
            appId: APP_ID,
            coordinatorId: sessionId,
            requestId: `acquire-${sessionId}`,
          });
          if (killedDuring !== 'STARTING') await lifecycle.markReady(token);
          if (killedDuring === 'STOPPING') await lifecycle.markStopping(token);
          if (history === 'stopped' || history === 'native') {
            await lifecycle.markStopping(token);
            await coordinator.release({
              authority: createCoordinatorAuthorityToken(acquired.authority),
              requestId: 'resident-release',
            });
            await lifecycle.markStopped(token);
            await ownership.releaseOwnership({
              ...owner,
              generation: claimed.ownership.generation,
            });
          } else if (history !== 'held') {
            const successor = await coordinator.takeover({
              appId: APP_ID,
              observedAuthority: acquired.authority,
              coordinatorId: 'temporary',
              requestId: 'takeover',
              confirmAuthorityReplacement: true,
            });
            await coordinator.release({
              authority: createCoordinatorAuthorityToken(successor.authority),
              requestId: 'temporary-release',
            });
            if (history === 'mismatched claim')
              await ownership.claimOwnership({
                ...owner,
                sessionId: createLedgerServiceSessionId(),
                appId: APP_ID,
                ownerKind: 'resident',
                expected: claimed.ownership,
              });
          }
        } finally {
          await db.close();
        }
      }
      if (history !== 'empty') await publishResident(b);
      const run = h.execute.getMockImplementation();
      h.execute.mockImplementation(
        async (/** @type {string} */ program, /** @type {string[]} */ args) => {
          if (args[1] === 'stop') h.state.restartPending = false;
          if (args[1] === 'stop' && stopBoot) {
            if (faults.crash === 'BEFORE STOP') {
              faults.crash = '';
              throw new Error('interrupted before stopping B');
            }
            await stopBoot();
          }
          const result = await run(program, args);
          if (native && stopBoot && args.includes('--property=MainPID'))
            return {
              ...result,
              stdout: result.stdout.replace(
                'MainPID=4321',
                `MainPID=${process.pid}`,
              ),
            };
          if (faults.pidDrift && args.includes('--property=MainPID'))
            return {
              ...result,
              stdout: result.stdout.replace('MainPID=4321', 'MainPID=5678'),
            };
          if (args[1] === 'stop' && faults.duringStop) {
            if (faults.duringStop === 'busy') faults.busy = true;
            faults.endpoint = faults.duringStop;
            faults.duringStop = '';
          }
          if (args[1] === 'stop' && faults.crash === 'AFTER STOP') {
            faults.crash = '';
            throw new Error('lost stop response');
          }
          if (
            args[1] === 'start' &&
            (await fsp.readlink(h.layout.currentLink)).endsWith(
              a.artifactRecord.artifactId,
            )
          ) {
            await publishResident(a);
            if (faults.crash === 'RUNNING') {
              faults.crash = '';
              throw new Error('lost start response after A published READY');
            }
          }
          return result;
        },
      );
      // Only the two sockets owned by the isolated native B are real.
      const connect = net.createConnection;
      const connections = jest
        .spyOn(net, 'createConnection')
        .mockImplementation((endpoint) => {
          if (native && (endpoint === bootSession || endpoint === bootCommand))
            return connect(endpoint);
          const socket = new net.Socket();
          const fault = faults.endpoint;
          queueMicrotask(() => {
            if (
              endpoint === newSession ||
              (endpoint === bootSession &&
                ((stopBoot && fault !== 'no liveness') ||
                  fault === 'boot session')) ||
              (fault === 'live PID' && endpoint === session)
            ) {
              socket.emit('connect');
              socket.emit(
                'data',
                Buffer.from(
                  JSON.stringify({
                    schemaVersion: 1,
                    kind: 'wharfie.local-service-session.identity',
                    processId: fault === 'wrong PID' ? 5432 : 4321,
                  }),
                ),
              );
              socket.emit('end');
            } else if (
              (endpoint === bootCommand &&
                ((stopBoot && fault !== 'unknown command') ||
                  fault === 'boot command')) ||
              (fault === 'session' && endpoint === session) ||
              (fault === 'command' && endpoint === command) ||
              (fault === 'after stop' &&
                !h.state.active &&
                endpoint === command)
            ) {
              socket.emit('connect');
              socket.emit('end');
            } else {
              socket.emit(
                'error',
                Object.assign(new Error('probe'), {
                  code:
                    (fault === 'unknown' && endpoint === command) ||
                    (fault === 'unknown command' && endpoint === bootCommand) ||
                    (fault === 'unknown session' && endpoint === session)
                      ? 'EACCES'
                      : 'ECONNREFUSED',
                }),
              );
            }
          });
          return socket;
        });
      h.readRuntimeState.mockImplementation(readSystemdUserServiceRuntimeState);
      const inspect = () => retained.status({ retainedTransition: true });
      const pathA = journal.release.rollback.artifact.remotePath;
      const uid = SINGLE_NODE_RUNTIME_ACCOUNT.uid;
      const runRemoteArgv = async (/** @type {{argv:string[]}} */ { argv }) => {
        const ok = (/** @type {string} */ stdout) =>
          createProcessOutcome({ stdout });
        switch (argv[0]) {
          case '/usr/bin/cat':
            return ok(JSON.stringify(a.bootstrapIdentity));
          case '/usr/bin/realpath':
            return ok(`${pathA}\n`);
          case '/usr/bin/find':
            return ok(
              argv.includes('-mindepth')
                ? [
                    'app-sea',
                    'f',
                    a.artifactRecord.size,
                    '500',
                    uid,
                    '1',
                    '',
                  ].join('\0')
                : `d:700:${uid}`,
            );
          case '/usr/bin/sha256sum':
            return ok(
              `${Buffer.from(a.artifactRecord.byteDigest.value, 'base64url').toString('hex')}  ${pathA}\n`,
            );
          case '/usr/bin/test':
            return ok('');
          default:
            expect(argv[0]).toBe(pathA);
            expect(argv[4]).toBe('--retained-transition');
            if (argv[3] === 'status')
              return ok(JSON.stringify(await inspect()));
            expect(argv[3]).toBe('converge');
            expect(argv[5]).toBe(journal.release.rollbackRequestId);
            dispatches++;
            return ok(
              JSON.stringify(
                await retained.converge({ retainedTransition: argv[5] }),
              ),
            );
        }
      };
      const invoke = (/** @type {'rollback'|'recover'} */ operation) =>
        rollbackSingleNodeDeployment(
          { journal, appId: APP_ID, dataRoot: h.dataRoot },
          operation,
          {
            acquireOperationLock: async () => async () => {},
            createJournalStore: () => ({
              read: async () => journal,
              commit: async (
                /** @type {{next: typeof journal}} */ { next },
              ) => {
                journal = validateSingleNodeDeploymentJournalSuccessor(
                  journal,
                  next,
                );
                if (faults.interrupt) {
                  faults.interrupt = false;
                  throw new Error('controller interrupted');
                }
                return journal;
              },
            }),
            prepareRemoteRollback: createSingleNodeRemoteExecutor({
              readIdentity: async () => a.sshIdentity,
              readHostKey: async () => journal.sshHost,
              createTransport: () => ({ runRemoteArgv }),
            }).prepareRollback,
          },
        );
      h.calls.length = 0;
      return {
        a,
        b,
        h,
        inspect,
        retained,
        faults,
        invoke,
        connections,
        session,
        command,
        bootSource,
        other,
        autoStart: () => publishResident(a),
        dispatches: () => dispatches,
        release: () => journal.release,
        elapsed: () => clock,
      };
    }

    async function readySourceRollback(history = 'stopped') {
      const fixture = await preLifecycleRollback(history);
      const { h, b, invoke, faults, inspect, release, bootSource } = fixture;
      faults.crash = 'QUIESCING';
      await expect(invoke('rollback')).rejects.toThrow();
      const requestId = release().rollbackRequestId;
      const pending = await readActivationRecord(h);
      expect(pending).toMatchObject({
        phase: 'QUIESCING',
        transition: { transitionId: requestId, retryTarget: true },
      });
      const authority = await bootSource();
      const boot = await inspect();
      expect(boot).toMatchObject({
        activation: { phase: 'QUIESCING' },
        drainGeneration: { residentHealth: 'healthy' },
        retainedTransition: { readySource: true },
        runtime: {
          artifactId: b.artifactRecord.artifactId,
          status: 'READY',
          currentOwner: true,
          ownerKind: 'resident',
          session: 'active',
          processId: history === 'native' ? process.pid : 4321,
        },
      });
      expect(JSON.stringify(boot)).not.toContain(authority.coordinatorId);
      expect(JSON.stringify(boot)).not.toContain(authority.authorityId);
      h.calls.length = 0;
      return { ...fixture, authority, pending, requestId };
    }

    it.each(['remote', 'direct'])(
      'gracefully stops exact READY B at QUIESCING (%s)',
      async (entry) => {
        const { h, a, invoke, retained, release, requestId, inspect } =
          await readySourceRollback('native');
        expect(
          (
            await fsp.stat(path.join(h.layout.controlPath, 'lmdb', 'data.mdb'))
          ).isFile(),
        ).toBe(true);
        if (entry === 'direct')
          await expect(
            retained.converge({ retainedTransition: requestId }),
          ).resolves.toMatchObject({
            outcome: 'target-active',
            activeArtifactId: a.artifactRecord.artifactId,
          });
        await expect(invoke('recover')).resolves.toMatchObject({
          status: 'active',
          artifactId: a.artifactRecord.artifactId,
          requestId,
        });
        expect(
          systemdMutations(h.calls)
            .map(({ args }) => args[1])
            .filter((op) => ['stop', 'start'].includes(op)),
        ).toEqual(['stop', 'start']);
        expect(await inspect()).toMatchObject({
          activation: { phase: 'ACTIVE' },
          health: 'healthy',
        });
        expect(release().transition).toBeNull();
      },
      30_000,
    );

    it('blocks a new B owner, start and coordinator fence at target-only QUIESCING', async () => {
      const { h, a, b, invoke, faults, release, bootSource, inspect } =
        await preLifecycleRollback('stopped');
      faults.crash = 'QUIESCING';
      await expect(invoke('rollback')).rejects.toThrow();
      const requestId = release().rollbackRequestId;
      await expect(bootSource(false)).rejects.toThrow(
        /local writer acquisition is closed/,
      );
      const db = await h.controlDBClient('lmdb', {
        path: h.layout.controlPath,
        readOnly: true,
      });
      try {
        await expect(
          getLocalApplicationServiceStartFence({
            db,
            tableName: h.layout.executionLedgerTable,
            appId: APP_ID,
            artifactId: b.artifactRecord.artifactId,
            revisionId: b.revision.revisionId,
          }),
        ).rejects.toThrow(/closed for service-start/);
      } finally {
        await db.close();
      }
      expect(await inspect()).toMatchObject({
        activation: { phase: 'QUIESCING' },
        runtime: { status: 'STOPPED', currentOwner: false },
      });
      await expect(invoke('recover')).resolves.toMatchObject({
        requestId,
        status: 'active',
        artifactId: a.artifactRecord.artifactId,
      });
    }, 30_000);

    it.each(['BEFORE STOP', 'AFTER STOP'])(
      'retries interrupted READY B shutdown at QUIESCING (%s)',
      async (point) => {
        const { h, a, invoke, faults, release, requestId, pending, inspect } =
          await readySourceRollback();
        faults.crash = point;
        await expect(invoke('recover')).rejects.toThrow();
        expect(faults.crash).toBe('');
        expect(await readActivationRecord(h)).toEqual(pending);
        expect(release().rollbackRequestId).toBe(requestId);
        expect((await inspect()).runtime.status).toBe(
          point === 'BEFORE STOP' ? 'READY' : 'STOPPED',
        );
        h.calls.length = 0;
        await expect(invoke('recover')).resolves.toMatchObject({
          requestId,
          status: 'active',
          artifactId: a.artifactRecord.artifactId,
        });
        expect(
          systemdMutations(h.calls)
            .map(({ args }) => args[1])
            .filter((op) => ['stop', 'start'].includes(op)),
        ).toEqual(point === 'BEFORE STOP' ? ['stop', 'start'] : ['start']);
      },
      30_000,
    );

    it.each([
      'wrong PID',
      'no liveness',
      'unknown command',
      'busy',
      'scope',
      'principal',
      'manual',
      'session mismatch',
      'competing authority',
      'same-ID takeover',
      'same-ID reacquisition',
      'released authority',
      'closed admission',
      'unit drift',
      'release drift',
    ])(
      'refuses unsafe READY B at QUIESCING (%s)',
      async (fault) => {
        const {
          h,
          a,
          b,
          invoke,
          faults,
          requestId,
          pending,
          authority,
          retained,
          dispatches,
        } = await readySourceRollback();
        faults.endpoint = fault;
        faults.busy = fault === 'busy';
        if (fault === 'unit drift') h.state.dropInPaths = '/unknown.conf';
        if (fault === 'release drift')
          await fsp.unlink(
            path.join(
              h.layout.releasesRoot,
              a.artifactRecord.artifactId,
              'app',
            ),
          );
        if (fault === 'competing authority' || fault === 'same-ID takeover')
          await withAuthority(h, (store) =>
            store.takeover({
              appId: APP_ID,
              observedAuthority: authority,
              coordinatorId:
                fault === 'same-ID takeover'
                  ? authority.coordinatorId
                  : 'another',
              requestId: 'replace-boot',
              confirmAuthorityReplacement: true,
            }),
          );
        if (fault === 'same-ID reacquisition' || fault === 'released authority')
          await withAuthority(h, async (store) => {
            await store.release({ authority, requestId: 'release-boot' });
            if (fault === 'same-ID reacquisition')
              await store.acquire({
                appId: APP_ID,
                coordinatorId: authority.coordinatorId,
                requestId: 'acquire-another-epoch',
              });
          });
        if (
          [
            'scope',
            'principal',
            'manual',
            'session mismatch',
            'closed admission',
          ].includes(fault)
        ) {
          const db = await h.controlDBClient('lmdb', {
            path: h.layout.controlPath,
          });
          const tableName = h.layout.executionLedgerTable;
          try {
            if (fault === 'closed admission')
              await createCoordinatorQuiescenceBarrier({ db, tableName }).close(
                {
                  authority,
                  requestId: 'close-during-recovery',
                  predecessor: null,
                },
              );
            else {
              const serviceId = createLedgerServiceId({ appId: APP_ID });
              const key = {
                tableName,
                keyName: 'run_id',
                keyValue: getLedgerServiceLifecyclePartitionKey(serviceId),
                sortKeyName: 'sort_key',
                sortKeyValue: LEDGER_SERVICE_OWNERSHIP_SORT_KEY,
              };
              const record = await db.get(key);
              if (fault === 'scope') record.scope_id = 'another-root';
              if (fault === 'principal') record.principal_id = 'other-user';
              if (fault === 'manual') record.owner_kind = 'manual';
              if (fault === 'session mismatch')
                record.session_id = createLedgerServiceSessionId();
              await db.put({
                tableName,
                keyName: key.keyName,
                sortKeyName: key.sortKeyName,
                record,
              });
            }
          } finally {
            await db.close();
          }
        }
        await expect(invoke('recover')).rejects.toThrow();
        if (fault !== 'busy') expect(dispatches()).toBe(1);
        await expect(
          retained.converge({ retainedTransition: requestId }),
        ).rejects.toThrow();
        expect(systemdMutations(h.calls)).toEqual([]);
        expect(await readActivationRecord(h)).toEqual(pending);
        expect(path.basename(await fsp.readlink(h.layout.currentLink))).toBe(
          b.artifactRecord.artifactId,
        );
      },
      30_000,
    );

    it.each(['pid', 'unknown command'])(
      'revalidates READY B after the locked work scan (%s)',
      async (fault) => {
        const { h, retained, requestId, pending, faults } =
          await readySourceRollback();
        const run = h.execute.getMockImplementation();
        h.execute.mockImplementation(
          async (
            /** @type {string} */ program,
            /** @type {string[]} */ args,
          ) => {
            const result = await run(program, args);
            if (args.includes('--property=UnitPath')) {
              if (fault === 'pid') faults.pidDrift = true;
              else faults.endpoint = fault;
            }
            return result;
          },
        );
        await expect(
          retained.converge({ retainedTransition: requestId }),
        ).rejects.toThrow(/changed/);
        expect(systemdMutations(h.calls)).toEqual([]);
        expect(await readActivationRecord(h)).toEqual(pending);
      },
      30_000,
    );

    it.each([
      'boot session',
      'boot command',
      'unknown command',
      'held',
      'busy',
    ])(
      'rechecks graceful READY B release and blocks retries at QUIESCING (%s)',
      async (fault) => {
        const {
          h,
          a,
          b,
          invoke,
          faults,
          retained,
          requestId,
          pending,
          authority,
        } = await readySourceRollback();
        faults.duringStop = fault;
        await expect(invoke('recover')).rejects.toThrow();
        expect(systemdMutations(h.calls).map(({ args }) => args[1])).toEqual([
          'stop',
        ]);
        await expect(invoke('recover')).rejects.toThrow();
        await expect(
          retained.converge({ retainedTransition: requestId }),
        ).rejects.toThrow();
        expect(systemdMutations(h.calls).map(({ args }) => args[1])).toEqual([
          'stop',
        ]);
        expect(await readActivationRecord(h)).toEqual(pending);
        expect(path.basename(await fsp.readlink(h.layout.currentLink))).toBe(
          b.artifactRecord.artifactId,
        );
        faults.endpoint = '';
        faults.busy = false;
        if (fault === 'held')
          await withAuthority(h, (store) =>
            store.release({ authority, requestId: 'release-after-stop' }),
          );
        await expect(invoke('recover')).resolves.toMatchObject({
          requestId,
          status: 'active',
          artifactId: a.artifactRecord.artifactId,
        });
      },
      30_000,
    );

    it.each([
      ['QUIESCING', 'READY', 'session'],
      ['QUIESCENT', 'READY', 'unknown'],
      ['QUIESCING', 'STARTING', 'unknown'],
      ['QUIESCENT', 'STOPPING', 'command'],
      ['QUIESCENT', 'STARTING', 'busy'],
      ['QUIESCING', 'STOPPING', 'busy'],
      ['QUIESCENT', 'READY', 'live PID'],
      ['SELECTED', 'READY', 'session'],
      ['SELECTED', 'STOPPING', 'unknown session'],
      ['ACTIVATING', 'READY', 'command'],
      ['ACTIVATING', 'STARTING', 'command'],
      ['ACTIVATING', 'STOPPING', 'unknown'],
      ['ACTIVATING', 'READY', 'live PID'],
    ])(
      'rechecks the stopped source at %s after SIGKILL during %s (%s)',
      async (phase, killedDuring, fault) => {
        const {
          h,
          a,
          b,
          inspect,
          retained,
          invoke,
          faults,
          release,
          command,
          connections,
          dispatches,
        } = await preLifecycleRollback('killed', killedDuring);
        const before = await inspect();
        expect(before.runtime.status).toBe(killedDuring);
        const requestId = before.retainedTransition.next;
        faults.crash = phase;
        await expect(invoke('rollback')).rejects.toThrow();
        const pending = await readActivationRecord(h);
        const selected = ['SELECTED', 'ACTIVATING'].includes(phase) ? a : b;
        expect(pending).toMatchObject({
          phase,
          selected: { artifactId: selected.artifactRecord.artifactId },
          transition: { transitionId: requestId, retryTarget: true },
        });
        const prior = await fsp.readlink(h.layout.currentLink);
        h.calls.length = 0;
        connections.mockClear();
        faults.endpoint = fault;
        faults.busy = fault === 'busy';
        h.state.active = fault === 'live PID';
        await expect(invoke('recover')).rejects.toThrow();
        if (fault !== 'busy') expect(dispatches()).toBe(1);
        if (fault === 'unknown' || fault === 'command')
          expect(connections).toHaveBeenCalledWith(command);
        // Bypass the controller preflight as a delayed dispatch could.
        await expect(
          retained.converge({ retainedTransition: requestId }),
        ).rejects.toThrow();
        expect(await readActivationRecord(h)).toEqual(pending);
        expect(await fsp.readlink(h.layout.currentLink)).toBe(prior);
        expect(systemdMutations(h.calls)).toEqual([]);
        expect(release().rollbackRequestId).toBe(requestId);
        faults.endpoint = '';
        faults.busy = false;
        h.state.active = false;
        await expect(invoke('recover')).resolves.toMatchObject({
          status: 'active',
          artifactId: a.artifactRecord.artifactId,
          requestId,
        });
        expect(release().transition).toBeNull();
      },
      30_000,
    );

    it.each(['command', 'session', 'unknown', 'unknown session'])(
      'fences automatic A at ACTIVATING after B released ownership (%s)',
      async (fault) => {
        const {
          h,
          a,
          b,
          invoke,
          faults,
          release,
          inspect,
          autoStart,
          retained,
        } = await preLifecycleRollback('stopped');
        faults.crash = 'ACTIVATING';
        await expect(invoke('rollback')).rejects.toThrow();
        const requestId = release().rollbackRequestId;
        const pending = await readActivationRecord(h);
        const before = await inspect();
        expect(before).toMatchObject({
          activation: { phase: 'ACTIVATING' },
          runtime: {
            artifactId: b.artifactRecord.artifactId,
            status: 'STOPPED',
            currentOwner: false,
          },
        });
        h.calls.length = 0;
        faults.endpoint = fault;
        await expect(invoke('recover')).rejects.toThrow();
        await expect(
          retained.converge({ retainedTransition: requestId }),
        ).rejects.toThrow();
        await expect(autoStart()).rejects.toThrow();
        expect(systemdMutations(h.calls)).toEqual([]);
        expect(await readActivationRecord(h)).toEqual(pending);
        await expect(invoke('recover')).rejects.toThrow();
        faults.endpoint = '';
        expect((await inspect()).runtime).toEqual(before.runtime);
        await autoStart();
        h.state.active = true;
        await expect(invoke('recover')).resolves.toMatchObject({
          status: 'active',
          requestId,
          artifactId: a.artifactRecord.artifactId,
        });
        expect(systemdMutations(h.calls)).toEqual([]);
      },
      30_000,
    );

    it.each(['command', 'unknown', 'session'])(
      'vetoes a late %s endpoint during the last ACTIVATING work scan',
      async (fault) => {
        const { h, a, b, invoke, faults, release, inspect, autoStart } =
          await preLifecycleRollback();
        faults.crash = 'ACTIVATING';
        await expect(invoke('rollback')).rejects.toThrow();
        const pending = await readActivationRecord(h);
        const requestId = release().rollbackRequestId;
        h.calls.length = 0;
        faults.duringScan = fault;
        await expect(invoke('recover')).rejects.toThrow();
        expect(faults.endpoint).toBe(fault);
        expect(systemdMutations(h.calls)).toEqual([]);
        // A systemd restart can bypass the driver but not the resident's
        // own claim fence. It must leave B's old generation untouched.
        await expect(autoStart()).rejects.toThrow();
        expect(await readActivationRecord(h)).toEqual(pending);
        expect((await inspect()).runtime).toMatchObject({
          artifactId: b.artifactRecord.artifactId,
          ownerGeneration: 1,
        });
        faults.endpoint = '';
        await expect(invoke('recover')).resolves.toMatchObject({
          status: 'active',
          artifactId: a.artifactRecord.artifactId,
          requestId,
        });
      },
      30_000,
    );

    it.each([
      ['QUIESCING', 'killed'],
      ['QUIESCENT', 'killed'],
      ['SELECTED', 'killed'],
      ['QUIESCING', 'stopped'],
      ['QUIESCENT', 'empty'],
      ['SELECTED', 'stopped'],
    ])(
      'stops the exact enabled unit after a reboot at %s (%s)',
      async (phase, history) => {
        const { h, a, b, invoke, faults, release, inspect } =
          await preLifecycleRollback(history);
        faults.crash = phase;
        await expect(invoke('rollback')).rejects.toThrow();
        const requestId = release().rollbackRequestId;
        h.state.active = true;
        const boot = await inspect();
        expect(boot).toMatchObject({
          activation: { phase },
          retainedTransition: { pending: requestId, retryTarget: true },
          systemd: {
            unitFileState: 'enabled',
            activeState: 'active',
            subState: 'running',
            mainPid: 4321,
          },
          installation: {
            activeArtifactId: (phase === 'SELECTED' ? a : b).artifactRecord
              .artifactId,
          },
        });
        h.calls.length = 0;
        await expect(invoke('recover')).resolves.toMatchObject({
          status: 'active',
          artifactId: a.artifactRecord.artifactId,
          requestId,
        });
        expect(
          systemdMutations(h.calls)
            .map(({ args }) => args[1])
            .filter((operation) => ['stop', 'start'].includes(operation)),
        ).toEqual(['stop', 'start']);
        expect(release().transition).toBeNull();
      },
      30_000,
    );

    it.each(
      ['LINK', 'RECEIPT'].flatMap((point) =>
        ['running', 'auto-restart', 'failed', 'inactive'].map((state) => [
          point,
          state,
        ]),
      ),
    )(
      'recovers QUIESCENT after the A %s rename with a %s unit',
      async (point, state) => {
        const { h, a, b, invoke, faults, release, inspect } =
          await preLifecycleRollback('stopped');
        faults.crash = point;
        await expect(invoke('rollback')).rejects.toThrow();
        expect(faults.crash).toBe('');
        const requestId = release().rollbackRequestId;
        const selected = await fsp.lstat(h.layout.currentLink);
        expect(path.basename(await fsp.readlink(h.layout.currentLink))).toBe(
          a.artifactRecord.artifactId,
        );
        h.state.active = state === 'running' || state === 'failed';
        h.state.restartPending = state === 'auto-restart';
        if (state === 'failed') h.state.systemdMode = 'failed';
        expect(await inspect()).toMatchObject({
          activation: {
            phase: 'QUIESCENT',
            selected: { artifactId: b.artifactRecord.artifactId },
          },
          retainedTransition: {
            pending: requestId,
            retryTarget: true,
            publication: point === 'LINK' ? 'selector' : 'receipt',
          },
          systemd: {
            activeState:
              state === 'running'
                ? 'active'
                : state === 'auto-restart'
                  ? 'activating'
                  : state,
          },
          installation: {
            activeArtifactId: (point === 'LINK' ? b : a).artifactRecord
              .artifactId,
          },
          integrity: { status: 'invalid' },
          runtime: {
            status: 'STOPPED',
            session: 'absent',
            currentOwner: false,
          },
        });
        h.calls.length = 0;
        await expect(invoke('recover')).resolves.toMatchObject({
          status: 'active',
          artifactId: a.artifactRecord.artifactId,
          requestId,
        });
        const mutations = systemdMutations(h.calls).map(({ args }) => args[1]);
        expect(
          mutations.filter((operation) =>
            ['stop', 'start', 'reset-failed'].includes(operation),
          ),
        ).toEqual(
          state === 'inactive'
            ? ['start']
            : state === 'failed'
              ? ['stop', 'reset-failed', 'start']
              : ['stop', 'start'],
        );
        expect((await fsp.lstat(h.layout.currentLink)).ino).toBe(selected.ino);
        expect(await inspect()).toMatchObject({
          activation: { phase: 'ACTIVE' },
          installation: {
            activeArtifactId: a.artifactRecord.artifactId,
            previousArtifactId: b.artifactRecord.artifactId,
          },
          integrity: { status: 'verified' },
        });
        expect(release().transition).toBeNull();
      },
      30_000,
    );

    it.each([
      ['LINK', 'foreign link'],
      ['RECEIPT', 'foreign receipt'],
      ['RECEIPT', 'link back to B'],
      ['LINK', 'changed record'],
      ['LINK', 'command'],
      ['RECEIPT', 'unknown'],
    ])(
      'rejects a QUIESCENT reboot after the %s rename with %s',
      async (point, fault) => {
        const { h, b, invoke, retained, faults, release, other, dispatches } =
          await preLifecycleRollback(
            'killed',
            'READY',
            fault.startsWith('foreign'),
          );
        faults.crash = point;
        await expect(invoke('rollback')).rejects.toThrow();
        expect(faults.crash).toBe('');
        const pending = await readActivationRecord(h);
        const requestId = release().rollbackRequestId;
        expect(pending?.phase).toBe('QUIESCENT');
        const { currentLink, installationPath } = h.layout;
        if (fault === 'foreign link' || fault === 'link back to B') {
          await fsp.unlink(currentLink);
          await fsp.symlink(
            path.join(
              'releases',
              fault === 'foreign link'
                ? other.artifactId
                : b.artifactRecord.artifactId,
            ),
            currentLink,
          );
        } else if (fault === 'foreign receipt' || fault === 'changed record') {
          const receipt = JSON.parse(
            await fsp.readFile(installationPath, 'utf8'),
          );
          if (fault === 'foreign receipt') receipt.previous = other;
          else receipt.current.size++;
          await fsp.writeFile(installationPath, JSON.stringify(receipt));
        } else faults.endpoint = fault;
        const link = await fsp.readlink(currentLink);
        const bytes = await fsp.readFile(installationPath);
        h.state.active = true;
        h.calls.length = 0;
        await expect(invoke('recover')).rejects.toThrow();
        expect(dispatches()).toBe(1);
        await expect(
          retained.converge({ retainedTransition: requestId }),
        ).rejects.toThrow();
        expect(systemdMutations(h.calls)).toEqual([]);
        expect(await readActivationRecord(h)).toEqual(pending);
        expect(await fsp.readlink(currentLink)).toBe(link);
        expect(await fsp.readFile(installationPath)).toEqual(bytes);
      },
      30_000,
    );

    it('rechecks the same QUIESCENT publication after stop before finishing the receipt', async () => {
      const { h, a, b, faults, invoke, release, retained } =
        await preLifecycleRollback();
      faults.crash = 'LINK';
      await expect(invoke('rollback')).rejects.toThrow();
      const pending = await readActivationRecord(h);
      const requestId = release().rollbackRequestId;
      const { currentLink, installationPath } = h.layout;
      const bytes = await fsp.readFile(installationPath);
      const run = h.execute.getMockImplementation();
      h.execute.mockImplementation(
        async (/** @type {string} */ program, /** @type {string[]} */ args) => {
          const result = await run(program, args);
          if (args[1] === 'stop') {
            // A B link and B receipt would each be valid at the start of
            // recovery, but the selector cannot move during the stop.
            await fsp.unlink(currentLink);
            await fsp.symlink(
              path.join('releases', b.artifactRecord.artifactId),
              currentLink,
            );
          }
          return result;
        },
      );
      h.state.active = true;
      h.calls.length = 0;
      await expect(
        retained.converge({ retainedTransition: requestId }),
      ).rejects.toThrow(/publication changed/);
      expect(systemdMutations(h.calls).map(({ args }) => args[1])).toEqual([
        'stop',
      ]);
      expect(await readActivationRecord(h)).toEqual(pending);
      expect(await fsp.readFile(installationPath)).toEqual(bytes);
      expect(path.basename(await fsp.readlink(currentLink))).toBe(
        b.artifactRecord.artifactId,
      );
      h.execute.mockImplementation(run);
      await fsp.unlink(currentLink);
      await fsp.symlink(
        path.join('releases', a.artifactRecord.artifactId),
        currentLink,
      );
      h.state.active = true;
      await expect(invoke('recover')).resolves.toMatchObject({
        requestId,
        status: 'active',
        artifactId: a.artifactRecord.artifactId,
      });
    }, 30_000);

    it.each(['QUIESCENT', 'SELECTED'])(
      'refuses to stop a PID that changes during the %s reboot preflight',
      async (phase) => {
        const { h, invoke, faults, release } = await preLifecycleRollback();
        faults.crash = phase;
        await expect(invoke('rollback')).rejects.toThrow();
        const pending = await readActivationRecord(h);
        const link = await fsp.readlink(h.layout.currentLink);
        h.state.active = true;
        h.calls.length = 0;
        faults.duringScan = 'pid';
        await expect(invoke('recover')).rejects.toThrow();
        expect(faults.pidDrift).toBe(true);
        expect(systemdMutations(h.calls)).toEqual([]);
        expect(await fsp.readlink(h.layout.currentLink)).toBe(link);
        expect(await readActivationRecord(h)).toEqual(pending);
        expect(release().rollbackRequestId).toBe(
          pending?.transition.transitionId,
        );
      },
      30_000,
    );

    it.each([
      ['QUIESCING', 'session'],
      ['QUIESCENT', 'unknown'],
      ['SELECTED', 'command'],
      ['QUIESCENT', 'foreign unit'],
      ['SELECTED', 'drop-in'],
      ['QUIESCENT', 'disabled'],
      ['QUIESCENT', 'damaged release'],
      ['SELECTED', 'busy'],
      ['QUIESCENT', 'unknown manager'],
      ['SELECTED', 'damaged source'],
      ['QUIESCING', 'stale manager'],
      ['QUIESCENT', 'edited unit'],
      ['SELECTED', 'selector drift'],
    ])(
      'leaves an unverified reboot at %s alone (%s)',
      async (phase, fault) => {
        const { h, a, b, retained, invoke, faults, release } =
          await preLifecycleRollback();
        faults.crash = phase;
        await expect(invoke('rollback')).rejects.toThrow();
        const pending = await readActivationRecord(h);
        const requestId = release().rollbackRequestId;
        h.calls.length = 0;
        h.state.active = true;
        faults.endpoint = fault;
        faults.busy = fault === 'busy';
        if (fault === 'foreign unit')
          h.state.fragmentPath = '/etc/systemd/user/foreign.service';
        if (fault === 'drop-in') h.state.dropInPaths = '/foreign.conf';
        if (fault === 'disabled') h.state.enabled = false;
        if (fault === 'unknown manager') h.state.failUnitPath = true;
        if (fault === 'stale manager') h.state.needDaemonReload = true;
        if (fault === 'edited unit')
          await fsp.appendFile(h.layout.unitPath, '# drift\n');
        if (fault === 'damaged source')
          await fsp.unlink(
            path.join(
              h.layout.releasesRoot,
              b.artifactRecord.artifactId,
              'app',
            ),
          );
        if (fault === 'damaged release')
          await fsp.unlink(
            path.join(
              h.layout.releasesRoot,
              a.artifactRecord.artifactId,
              'app',
            ),
          );
        if (fault === 'selector drift') {
          await fsp.unlink(h.layout.currentLink);
          await fsp.symlink(
            path.join('releases', b.artifactRecord.artifactId),
            h.layout.currentLink,
          );
        }
        const link = await fsp.readlink(h.layout.currentLink);
        await expect(invoke('recover')).rejects.toThrow();
        await expect(
          retained.converge({ retainedTransition: requestId }),
        ).rejects.toThrow();
        expect(systemdMutations(h.calls)).toEqual([]);
        expect(await fsp.readlink(h.layout.currentLink)).toBe(link);
        expect(await readActivationRecord(h)).toEqual(pending);
      },
      30_000,
    );

    it('rechecks the command listener after stopping a verified reboot', async () => {
      const { h, b, invoke, faults } = await preLifecycleRollback();
      faults.crash = 'QUIESCENT';
      await expect(invoke('rollback')).rejects.toThrow();
      const pending = await readActivationRecord(h);
      h.calls.length = 0;
      h.state.active = true;
      faults.duringStop = 'command';
      await expect(invoke('recover')).rejects.toThrow();
      expect(systemdMutations(h.calls).map(({ args }) => args[1])).toEqual([
        'stop',
      ]);
      expect(path.basename(await fsp.readlink(h.layout.currentLink))).toBe(
        b.artifactRecord.artifactId,
      );
      expect(await readActivationRecord(h)).toEqual(pending);
    }, 30_000);

    it.each(['remote', 'direct'])(
      'settles an already running exact A after a lost start response (%s)',
      async (path) => {
        const { h, a, inspect, retained, invoke, faults, release } =
          await preLifecycleRollback();
        faults.crash = 'RUNNING';
        await expect(invoke('rollback')).rejects.toThrow();
        const requestId = release().rollbackRequestId;
        expect(await inspect()).toMatchObject({
          activation: {
            phase: 'ACTIVATING',
            selected: { artifactId: a.artifactRecord.artifactId },
          },
          runtime: {
            status: 'READY',
            artifactId: a.artifactRecord.artifactId,
            currentOwner: true,
            session: 'active',
            processId: 4321,
          },
          retainedTransition: { pending: requestId, retryTarget: true },
        });
        h.calls.length = 0;
        if (path === 'direct')
          await expect(
            retained.converge({ retainedTransition: requestId }),
          ).resolves.toMatchObject({
            outcome: 'target-active',
            health: 'healthy',
            activeArtifactId: a.artifactRecord.artifactId,
          });
        await expect(invoke('recover')).resolves.toMatchObject({
          status: 'active',
          artifactId: a.artifactRecord.artifactId,
          requestId,
        });
        expect(release().transition).toBeNull();
        expect(systemdMutations(h.calls)).toEqual([]);
      },
      30_000,
    );

    it.each([false, true])(
      'refuses new coordinator authority after QUIESCING until it is released (reboot: %s)',
      async (reboot) => {
        const { h, a, b, invoke, faults, release } =
          await preLifecycleRollback('stopped');
        faults.crash = 'QUIESCING';
        await expect(invoke('rollback')).rejects.toThrow();
        const requestId = release().rollbackRequestId;
        const { authority } = await withAuthority(h, (store) =>
          store.acquire({
            appId: APP_ID,
            coordinatorId: 'later-writer',
            requestId: 'acquire-later',
          }),
        );
        h.state.active = reboot;
        h.calls.length = 0;
        await expect(invoke('recover')).rejects.toThrow();
        expect(await readActivationRecord(h)).toMatchObject({
          phase: 'QUIESCING',
          transition: { transitionId: requestId, retryTarget: true },
        });
        expect(path.basename(await fsp.readlink(h.layout.currentLink))).toBe(
          b.artifactRecord.artifactId,
        );
        expect(systemdMutations(h.calls)).toEqual([]);
        await withAuthority(h, (store) =>
          store.release({
            authority: createCoordinatorAuthorityToken(authority),
            requestId: 'release-later',
          }),
        );
        await expect(invoke('recover')).resolves.toMatchObject({
          status: 'active',
          artifactId: a.artifactRecord.artifactId,
          requestId,
        });
      },
      30_000,
    );

    it.each(['unknown', 'session'])(
      'rejects a late %s listener after the selection precheck',
      async (fault) => {
        const { h, a, b, inspect, invoke, faults } =
          await preLifecycleRollback();
        const requestId = (await inspect()).retainedTransition.next;
        faults.race = fault;
        await expect(invoke('rollback')).rejects.toThrow();
        expect(faults.endpoint).toBe(fault);
        expect(await readActivationRecord(h)).toMatchObject({
          phase: 'QUIESCENT',
        });
        expect(path.basename(await fsp.readlink(h.layout.currentLink))).toBe(
          b.artifactRecord.artifactId,
        );
        faults.endpoint = '';
        await expect(invoke('recover')).resolves.toMatchObject({
          status: 'active',
          artifactId: a.artifactRecord.artifactId,
          requestId,
        });
      },
      30_000,
    );

    it.each([
      ['stopped', 'running', 'fresh'],
      ['stopped', 'running', 'retry'],
      ['empty', 'running', 'fresh'],
      ['empty', 'running', 'retry'],
      ['empty', 'inactive then hung', 'retry'],
      ['killed', 'running', 'fresh'],
      ['killed', 'running', 'retry'],
      ['killed', 'inactive then hung', 'retry'],
      ['killed', 'clean exit', 'fresh'],
      ['killed', 'failed', 'retry'],
      ['killed', 'auto-restart', 'fresh'],
    ])(
      'uses the retained wrapper after %s B (%s, %s)',
      async (history, state, attempt) => {
        const {
          h,
          a,
          b,
          inspect,
          invoke,
          faults,
          release,
          connections,
          session,
          command,
          elapsed,
        } = await preLifecycleRollback(history);
        if (state === 'clean exit' || state === 'inactive then hung')
          h.state.active = false;
        if (state === 'clean exit')
          h.state.cleanExitArtifactId = b.artifactRecord.artifactId;
        if (state === 'failed')
          h.state.failedArtifactId = b.artifactRecord.artifactId;
        if (state === 'auto-restart') h.state.restartPending = true;
        const before = await inspect();
        expect(before).toMatchObject({
          desiredConvergence: {
            disposition:
              history === 'empty' && !h.state.active
                ? 'authorized'
                : 'conflict',
          },
          admission: { state: 'OPEN', revisionId: null },
          retainedTransition: { awaitingStart: true, pending: null },
          installation: { activeArtifactId: b.artifactRecord.artifactId },
        });
        if (history === 'killed') {
          expect(before.runtime).toMatchObject({
            status: 'READY',
            ownerKind: 'resident',
            currentOwner: true,
            session: 'absent',
            absentResidentOwner: true,
          });
          expect(connections).toHaveBeenCalledWith(session);
          expect(connections).toHaveBeenCalledWith(command);
        } else if (history === 'empty') expect(before.runtime).toBeNull();
        else expect(before.runtime.status).toBe('STOPPED');
        const requestId = before.retainedTransition.next;
        if (attempt === 'retry') {
          faults.interrupt = true;
          await expect(invoke('rollback')).rejects.toThrow(
            /controller interrupted/,
          );
          expect(release().rollbackRequestId).toBe(requestId);
          expect(systemdMutations(h.calls)).toEqual([]);
        }
        await expect(
          invoke(attempt === 'retry' ? 'recover' : 'rollback'),
        ).resolves.toMatchObject({
          status: 'active',
          artifactId: a.artifactRecord.artifactId,
          requestId,
        });
        expect(release().transition).toBeNull();
        expect((await inspect()).runtime).toMatchObject({
          status: 'READY',
          currentOwner: true,
          session: 'active',
          processId: 4321,
          artifactId: a.artifactRecord.artifactId,
          ownerGeneration: history === 'killed' ? 2 : 1,
        });
        if (state === 'running' || state === 'auto-restart') {
          expect(elapsed()).toBe(2);
          expect(
            systemdMutations(h.calls)
              .map(({ args }) => args[1])
              .filter((action) => ['stop', 'start'].includes(action)),
          ).toEqual(['stop', 'start']);
        }
      },
      30_000,
    );

    it.each([
      'held',
      'foreign',
      'principal',
      'mismatched claim',
      'session',
      'command',
      'unknown',
      'after stop',
      'drift',
    ])(
      'rejects conflicting pre-lifecycle rollback evidence (%s)',
      async (fault) => {
        const { h, inspect, retained, invoke, faults, release } =
          await preLifecycleRollback(
            ['held', 'foreign', 'principal', 'mismatched claim'].includes(fault)
              ? fault
              : 'killed',
          );
        const before = await inspect();
        const prior = await readActivationRecord(h);
        faults.endpoint = fault;
        if (fault === 'drift') h.state.needDaemonReload = true;
        if (fault !== 'after stop') {
          expect(
            (await inspect()).retainedTransition.awaitingStart,
          ).toBeUndefined();
          await expect(invoke('rollback')).rejects.toThrow();
          expect(release().transition).toBeNull();
        }
        await expect(
          retained.converge({
            retainedTransition: before.retainedTransition.next,
          }),
        ).rejects.toThrow();
        expect(await readActivationRecord(h)).toEqual(prior);
        expect(systemdMutations(h.calls).map(({ args }) => args[1])).toEqual(
          fault === 'after stop' ? ['stop'] : [],
        );
      },
      30_000,
    );

    it('keeps healthy-source restoration after an inconclusive UnitPath query', async () => {
      const h = await createHarness();
      const a = await h.operator.converge();
      await fsp.writeFile(h.artifactPath, 'packaged-artifact-v2');
      const b = await h.operator.converge();
      await fsp.writeFile(h.artifactPath, 'packaged-artifact-v1');
      const inspect = () => h.operator.status({ retainedTransition: true });
      const before = await inspect();
      const guard = { retainedTransition: before.retainedTransition.next };
      const execute = h.execute.getMockImplementation();
      let failOnce = true;
      h.execute.mockImplementation(
        async (/** @type {string} */ command, /** @type {string[]} */ args) => {
          if (failOnce && args.includes('--property=UnitPath')) {
            failOnce = false;
            throw new Error('UnitPath temporarily unavailable');
          }
          return await execute(command, args);
        },
      );
      h.calls.length = 0;
      h.state.cleanExitArtifactId = a.activeArtifactId;
      await expect(h.operator.converge(guard)).rejects.toThrow(
        /UnitPath temporarily unavailable/,
      );
      expect(systemdMutations(h.calls)).toEqual([]);
      expect((await inspect()).retainedTransition).toEqual(
        before.retainedTransition,
      );
      await expect(h.operator.converge(guard)).resolves.toMatchObject({
        requestStatus: 'failed',
        outcome: 'source-restored',
        activeArtifactId: b.activeArtifactId,
        health: 'healthy',
      });
      await expect(h.operator.converge(guard)).rejects.toThrow(
        /retained release pair/,
      );
    }, 30_000);

    /**
     * Install A then B, break only B, and invoke the retained A.
     * @param {'failed'|'starting'|'clean-exit'|'hung'|'no-lifecycle'} mode - How B is broken.
     * @param {Record<string, any>} [options] - Harness overrides.
     */
    async function createBrokenRelease(mode, options) {
      const harness = await createHarness(options);
      const a = await harness.operator.converge();
      await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
      const b = await harness.operator.converge();
      await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v1');
      if (mode === 'failed')
        harness.state.failedArtifactId = b.activeArtifactId;
      if (mode === 'clean-exit') {
        harness.state.cleanExitArtifactId = b.activeArtifactId;
        harness.state.active = false;
      }
      // A cleanly stopped B whose next exec never publishes STARTING.
      if (mode === 'hung' || mode === 'no-lifecycle')
        harness.state.active = false;
      const read = harness.readRuntimeState.getMockImplementation();
      harness.readRuntimeState.mockImplementation(async () => {
        const runtime = await read();
        // Selecting A changes the symlink, not the last lifecycle written
        // by B. A cannot replace that record until systemd starts it.
        if (runtime.artifactId !== b.activeArtifactId && harness.state.active)
          return runtime;
        if (mode === 'no-lifecycle') return null;
        if (mode === 'starting' && harness.state.active)
          return { ...runtime, status: 'STARTING' };
        return {
          status: 'STOPPED',
          artifactId: b.activeArtifactId,
          revisionId: b.activeRevisionId,
          generation: 3,
          session: 'absent',
          currentOwner: false,
        };
      });
      const inspect = () =>
        harness.operator.status({ retainedTransition: true });
      const before = await inspect();
      expect(before.health).not.toBe('healthy');
      expect(before.desiredConvergence.disposition).toBe('authorized');
      const guard = { retainedTransition: before.retainedTransition.next };
      return { harness, a, b, inspect, guard, read };
    }

    it.each([
      ['hung before STARTING', false, false],
      ['no lifecycle yet', false, false],
      ['crash loop entering auto-restart', false, true],
      ['crash loop leaving auto-restart', true, false],
    ])(
      'rolls back after a verified readiness timeout: %s',
      async (scenario, restartingAtTimeout, restartingAtProbe) => {
        const {
          harness: h,
          a,
          b,
          guard,
        } = await createBrokenRelease(
          scenario === 'no lifecycle yet' ? 'no-lifecycle' : 'hung',
        );
        const run = h.execute.getMockImplementation();
        let clock = 0;
        h.calls.length = 0;
        const operator = h.createOperatorForTarget(TARGET, {
          monotonicNow: () => clock,
          wait: async (/** @type {number} */ ms) => {
            clock += ms;
            // The last bounded poll and the independent recheck can land
            // on opposite sides of systemd's restart timer.
            h.state.restartPending =
              clock === 1 ? restartingAtTimeout : restartingAtProbe;
          },
          execute: async (
            /** @type {string} */ command,
            /** @type {string[]} */ args,
          ) => {
            if (args[1] === 'stop') h.state.restartPending = false;
            return await run(command, args);
          },
        });
        await expect(operator.converge(guard)).resolves.toMatchObject({
          outcome: 'target-active',
          activeArtifactId: a.activeArtifactId,
          rollbackArtifactId: b.activeArtifactId,
          health: 'healthy',
        });
        expect(clock).toBe(2);
        expect(
          systemdMutations(h.calls)
            .map(({ args }) => args[1])
            .filter((action) => ['stop', 'start'].includes(action)),
        ).toEqual(['start', 'stop', 'start']);
      },
      30_000,
    );

    it('continues polling through transient STOPPING in a crash loop', async () => {
      const { harness: h, a, guard, read } = await createBrokenRelease('hung');
      const unready = h.readRuntimeState.getMockImplementation();
      let clock = 0;
      let stopping = false;
      const operator = h.createOperatorForTarget(TARGET, {
        monotonicNow: () => clock,
        startTimeoutMs: 4,
        wait: async (/** @type {number} */ ms) => {
          clock += ms;
        },
        readRuntimeState: async () => {
          if (clock === 1) {
            stopping = true;
            return { ...(await read()), status: 'STOPPING' };
          }
          return await unready();
        },
      });
      await expect(operator.converge(guard)).resolves.toMatchObject({
        outcome: 'target-active',
        activeArtifactId: a.activeArtifactId,
      });
      expect(stopping).toBe(true);
      expect(clock).toBe(4);
    }, 30_000);

    it('preserves restoration when B becomes healthy on the independent probe', async () => {
      const {
        harness: h,
        a,
        b,
        guard,
        read,
      } = await createBrokenRelease('hung');
      h.state.cleanExitArtifactId = a.activeArtifactId;
      let clock = 0;
      const operator = h.createOperatorForTarget(TARGET, {
        monotonicNow: () => clock,
        wait: async (/** @type {number} */ ms) => {
          clock += ms;
          if (clock === 2) h.readRuntimeState.mockImplementation(read);
        },
      });
      await expect(operator.converge(guard)).resolves.toMatchObject({
        outcome: 'source-restored',
        activeArtifactId: b.activeArtifactId,
        health: 'healthy',
      });
    }, 30_000);

    it.each([
      'timeout',
      'recheck',
      'foreign owner',
      'wrong release',
      'after stop',
    ])(
      'leaves the retained request unused on incomplete or conflicting readiness evidence (%s)',
      async (fault) => {
        const { harness: h, a, guard } = await createBrokenRelease('hung');
        const before = await readActivationRecord(h);
        const read = h.readRuntimeState.getMockImplementation();
        let clock = 0;
        let injected = false;
        const operator = h.createOperatorForTarget(TARGET, {
          monotonicNow: () => clock,
          wait: async (/** @type {number} */ ms) => {
            clock += ms;
          },
          readRuntimeState: async () => {
            const runtime = await read();
            if (
              clock === (fault === 'timeout' ? 1 : 2) &&
              h.state.active === (fault !== 'after stop')
            ) {
              injected = true;
              if (fault === 'wrong release')
                return { ...runtime, artifactId: a.activeArtifactId };
              if (fault === 'foreign owner' || fault === 'after stop')
                return { ...runtime, ownerKind: 'manual', session: 'manual' };
              throw new Error('runtime observation unavailable');
            }
            return runtime;
          },
        });
        await expect(operator.converge(guard)).rejects.toThrow();
        expect(injected).toBe(true);
        expect(await readActivationRecord(h)).toEqual(before);
      },
      30_000,
    );

    it.each(
      /** @type {Array<'failed'|'starting'|'clean-exit'>} */ ([
        'failed',
        'starting',
        'clean-exit',
      ]),
    )(
      'selects the retained release when the source is %s',
      async (mode) => {
        const { harness, a, b, inspect, guard } =
          await createBrokenRelease(mode);
        // Ordinary convergence still requires a healthy source.
        await expect(harness.operator.converge()).rejects.toThrow();
        await expect(inspect()).resolves.toMatchObject({
          activation: { phase: 'ACTIVE' },
          retainedTransition: { next: guard.retainedTransition },
        });
        await expect(harness.operator.converge(guard)).resolves.toMatchObject({
          requestStatus: 'fulfilled',
          outcome: 'target-active',
          health: 'healthy',
          activeArtifactId: a.activeArtifactId,
          rollbackArtifactId: b.activeArtifactId,
        });
        await expect(inspect()).resolves.toMatchObject({
          health: 'healthy',
          retainedTransition: { last: guard.retainedTransition },
        });
      },
      30_000,
    );

    it('keeps a transiently failing rollback target selected across repeated restarts and lost replies', async () => {
      const { harness, a, b, inspect, guard } =
        await createBrokenRelease('failed');
      harness.state.cleanExitArtifactId = a.activeArtifactId;
      const pending = { requestStatus: 'pending', outcome: 'in-flight' };
      await expect(harness.operator.converge(guard)).resolves.toMatchObject(
        pending,
      );
      const selected = await readActivationRecord(harness);
      if (!selected) throw new Error('Missing pending rollback');
      await expect(inspect()).resolves.toMatchObject({
        activation: {
          phase: 'ACTIVATING',
          selected: { artifactId: a.activeArtifactId },
          desired: { artifactId: a.activeArtifactId },
        },
        retainedTransition: { pending: guard.retainedTransition },
      });
      harness.calls.length = 0;
      const restart = () => harness.createOperatorForTarget(TARGET);
      await expect(
        restart().converge({
          retainedTransition: selected.lastTransition.transitionId,
        }),
      ).rejects.toThrow();
      expect(
        harness.calls.some(
          (/** @type {{args:string[]}} */ { args }) => args[1] === 'start',
        ),
      ).toBe(false);
      await expect(restart().converge(guard)).resolves.toMatchObject(pending);
      expect(await readActivationRecord(harness)).toEqual(selected);
      harness.state.cleanExitArtifactId = null;
      harness.state.failStartResponseOnce = true;
      await expect(restart().converge(guard)).rejects.toThrow();
      expect(await readActivationRecord(harness)).toEqual(selected);
      harness.calls.length = 0;
      await expect(restart().converge(guard)).resolves.toMatchObject({
        requestStatus: 'fulfilled',
        outcome: 'target-active',
        activeArtifactId: a.activeArtifactId,
        rollbackArtifactId: b.activeArtifactId,
      });
      expect(
        harness.calls.some((/** @type {{args:string[]}} */ { args }) =>
          ['stop', 'start'].includes(args[1]),
        ),
      ).toBe(false);
      await expect(inspect()).resolves.toMatchObject({
        retainedTransition: { last: guard.retainedTransition, pending: null },
      });
    }, 30_000);

    it('refuses unfinished work without beginning a change', async () => {
      let blocked = false;
      const { harness, b, inspect, guard } = await createBrokenRelease(
        'failed',
        {
          listRuns: async () => ({
            items: blocked
              ? [
                  {
                    runId: 'running-work',
                    appId: APP_ID,
                    revisionId: REVISION_ID,
                    kind: 'workflow',
                    status: 'RUNNING',
                    version: 1,
                    lastSequence: 1,
                    createdAt: 1,
                    updatedAt: 1,
                  },
                ]
              : [],
          }),
        },
      );
      blocked = true;
      await expect(harness.operator.converge(guard)).rejects.toThrow(
        /not quiescent/,
      );
      await expect(inspect()).resolves.toMatchObject({
        activation: {
          phase: 'ACTIVE',
          action: null,
          selected: { artifactId: b.activeArtifactId },
        },
        retainedTransition: { next: guard.retainedTransition, pending: null },
      });
      blocked = false;
      await expect(harness.operator.converge(guard)).resolves.toMatchObject({
        outcome: 'target-active',
      });
    }, 30_000);

    it('refuses a retained coordinator until it is recovered', async () => {
      const { harness, inspect, guard } = await createBrokenRelease('failed');
      const { authority } = await withAuthority(
        harness,
        async (store) =>
          await store.acquire({
            appId: APP_ID,
            coordinatorId: 'killed-resident',
            requestId: 'acquire-1',
          }),
      );
      await expect(harness.operator.converge(guard)).rejects.toThrow(
        /recover the coordinator before rollback/,
      );
      await expect(inspect()).resolves.toMatchObject({
        activation: { phase: 'ACTIVE', action: null },
        retainedTransition: { next: guard.retainedTransition, pending: null },
      });
      await withAuthority(
        harness,
        async (store) =>
          await store.release({
            authority: createCoordinatorAuthorityToken(authority),
            requestId: 'release-1',
          }),
      );
      await expect(harness.operator.converge(guard)).resolves.toMatchObject({
        outcome: 'target-active',
      });
    }, 30_000);
  });

  it('repairs the selected release through its latest transition after a refused update', async () => {
    let blocked = false;
    const harness = await createHarness({
      listRuns: async () => ({
        items: blocked
          ? [
              {
                runId: 'running-work',
                appId: APP_ID,
                revisionId: REVISION_ID,
                kind: 'workflow',
                status: 'RUNNING',
                version: 1,
                lastSequence: 1,
                createdAt: 1,
                updatedAt: 1,
              },
            ]
          : [],
      }),
    });
    const inspect = () => harness.operator.status({ retainedTransition: true });
    const a = await harness.operator.converge();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    await harness.operator.converge();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v1');
    const rollback = (await inspect()).retainedTransition.next;
    await harness.operator.converge({ retainedTransition: rollback });
    blocked = true;
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v3');
    await expect(harness.operator.converge()).resolves.toMatchObject({
      outcome: 'source-retained',
    });
    const { last } = (await inspect()).retainedTransition;
    expect(last).not.toBe(rollback);

    harness.state.systemdMode = 'failed';
    await expect(
      harness.operator.converge({ retainedTransition: last }),
    ).rejects.toThrow(/retained release pair/);
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v1');
    await expect(
      harness.operator.converge({ retainedTransition: rollback }),
    ).rejects.toThrow(/retained release pair/);
    await expect(
      harness.operator.converge({ retainedTransition: last }),
    ).resolves.toMatchObject({
      requestStatus: 'fulfilled',
      activeArtifactId: a.activeArtifactId,
      health: 'healthy',
    });
    await expect(inspect()).resolves.toMatchObject({
      retainedTransition: { last },
    });
  }, 30_000);

  it.each(['release.json', 'app'])(
    'refuses a corrupt installed rollback %s without stopping the source',
    async (file) => {
      const harness = await createHarness();
      const a = await harness.operator.converge();
      await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
      await harness.operator.converge();
      await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v1');
      const { retainedTransition } = await harness.operator.status({
        retainedTransition: true,
      });
      const retained = path.join(
        harness.layout.releasesRoot,
        a.activeArtifactId,
        file,
      );
      await fsp.chmod(retained, 0o700);
      await fsp.writeFile(retained, 'corrupt');
      harness.calls.length = 0;
      await expect(harness.operator.status()).resolves.toMatchObject({
        desiredConvergence: { disposition: 'conflict' },
      });
      await expect(
        harness.operator.converge({
          retainedTransition: retainedTransition.next,
        }),
      ).rejects.toThrow();
      expect(systemdMutations(harness.calls)).toEqual([]);
    },
  );

  it('repairs a crashed or disabled already-selected rollback target under its exact transition guard', async () => {
    const harness = await createHarness();
    const a = await harness.operator.converge();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    const b = await harness.operator.converge();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v1');
    const inspect = () => harness.operator.status({ retainedTransition: true });
    const guard = {
      retainedTransition: (await inspect()).retainedTransition.next,
    };
    await expect(harness.operator.converge(guard)).resolves.toMatchObject({
      activeArtifactId: a.activeArtifactId,
      rollbackArtifactId: b.activeArtifactId,
      health: 'healthy',
    });

    const read = harness.readRuntimeState.getMockImplementation();
    harness.state.systemdMode = 'failed';
    harness.state.repairRuntimeOnStartOnce = true;
    harness.readRuntimeState.mockImplementationOnce(async () => ({
      status: 'READY',
      artifactId: a.activeArtifactId,
      revisionId: REVISION_ID,
      generation: 2,
      ownerKind: 'resident',
      ownerGeneration: 2,
      session: 'absent',
      currentOwner: true,
    }));
    await expect(inspect()).resolves.toMatchObject({
      health: 'failed',
      desiredConvergence: { disposition: 'conflict', basis: null },
      retainedTransition: { last: guard.retainedTransition },
    });
    harness.readRuntimeState.mockImplementation(read);
    await expect(harness.operator.converge(guard)).resolves.toMatchObject({
      activeArtifactId: a.activeArtifactId,
      rollbackArtifactId: b.activeArtifactId,
      health: 'healthy',
    });

    harness.state.enabled = false;
    await expect(harness.operator.converge(guard)).resolves.toMatchObject({
      activeArtifactId: a.activeArtifactId,
      rollbackArtifactId: b.activeArtifactId,
      health: 'healthy',
    });

    const retainedSource = path.join(
      harness.layout.releasesRoot,
      b.activeArtifactId,
      'app',
    );
    await fsp.chmod(retainedSource, 0o700);
    await fsp.writeFile(retainedSource, 'corrupt');
    harness.calls.length = 0;
    await expect(harness.operator.converge(guard)).rejects.toThrow();
    expect(systemdMutations(harness.calls)).toEqual([]);
  }, 30_000);

  it('repairs a failed authorized source before converging a new target', async () => {
    const harness = await createHarness();
    const source = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.converge();
    harness.state.systemdMode = 'failed';
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    const target = await inspectArtifactBytes(harness.artifactPath);
    harness.calls.length = 0;

    await expect(harness.operator.converge()).resolves.toMatchObject({
      action: 'converge',
      requestStatus: 'fulfilled',
      outcome: 'target-active',
      health: 'healthy',
      activeArtifactId: target.artifactId,
      rollbackArtifactId: source.artifactId,
    });
    expect(harness.calls).toEqual(
      expect.arrayContaining([
        {
          command: 'systemctl',
          args: ['--user', 'reset-failed', 'wharfie-service-demo.service'],
        },
      ]),
    );
  });

  it('recovers an ambiguous convergence before retrying its exact target', async () => {
    const harness = await createHarness();
    await harness.operator.converge();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    const target = await inspectArtifactBytes(harness.artifactPath);
    harness.state.failStartResponseOnce = true;

    await expect(harness.operator.converge()).rejects.toMatchObject({
      code: 'systemd-user-service-activation-recovery-required',
      remediation: 'Retry service converge from this exact desired SEA.',
    });
    await expect(harness.operator.converge()).resolves.toMatchObject({
      action: 'converge',
      requestStatus: 'fulfilled',
      outcome: 'target-active',
      activeArtifactId: target.artifactId,
    });
    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'healthy',
      activation: {
        phase: 'ACTIVE',
        selected: { artifactId: target.artifactId },
      },
    });
  });

  it('recovers an ambiguous prior target before converging a newer target', async () => {
    const harness = await createHarness();
    await harness.operator.converge();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    const intermediate = await inspectArtifactBytes(harness.artifactPath);
    harness.state.failStartResponseOnce = true;
    await expect(harness.operator.converge()).rejects.toMatchObject({
      code: 'systemd-user-service-activation-recovery-required',
      remediation: 'Retry service converge from this exact desired SEA.',
    });

    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v3');
    const desired = await inspectArtifactBytes(harness.artifactPath);

    await expect(harness.operator.status()).resolves.toMatchObject({
      activation: { phase: 'ACTIVATING', action: 'update' },
      desiredConvergence: {
        desired: {
          artifactId: desired.artifactId,
          revisionId: REVISION_ID,
        },
        disposition: 'unknown',
        basis: null,
      },
    });
    await expect(harness.operator.converge()).resolves.toMatchObject({
      action: 'converge',
      requestStatus: 'fulfilled',
      outcome: 'target-active',
      health: 'healthy',
      activeArtifactId: desired.artifactId,
      rollbackArtifactId: intermediate.artifactId,
    });
    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'healthy',
      activation: {
        phase: 'ACTIVE',
        selected: { artifactId: desired.artifactId },
        rollback: { artifactId: intermediate.artifactId },
      },
    });
  });

  it('returns an unfinished recovered install instead of beginning another transition', async () => {
    let blocked = true;
    const harness = await createHarness({
      listRuns: async () => ({
        items: blocked
          ? [
              {
                runId: 'foreign-running-work',
                appId: APP_ID,
                revisionId: `wrv1_${Buffer.alloc(32, 8).toString('base64url')}`,
                kind: 'workflow',
                status: 'RUNNING',
                version: 1,
                lastSequence: 1,
                createdAt: 1,
                updatedAt: 1,
              },
            ]
          : [],
      }),
    });

    await expect(harness.operator.install()).resolves.toMatchObject({
      requestStatus: 'pending',
      outcome: 'in-flight',
    });
    await expect(harness.operator.converge()).resolves.toMatchObject({
      action: 'converge',
      requestStatus: 'pending',
      outcome: 'in-flight',
      activeArtifactId: null,
    });
    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'degraded',
      activation: { phase: 'QUIESCING', action: 'install' },
      desiredConvergence: {
        disposition: 'authorized',
        basis: 'durable-install',
      },
    });
    blocked = false;
  });

  it('preserves a refused source when desired-target convergence is blocked by durable work', async () => {
    let blocked = false;
    const harness = await createHarness({
      listRuns: async () => ({
        items: blocked
          ? [
              {
                runId: 'running-work',
                appId: APP_ID,
                revisionId: REVISION_ID,
                kind: 'workflow',
                status: 'RUNNING',
                version: 1,
                lastSequence: 1,
                createdAt: 1,
                updatedAt: 1,
              },
            ]
          : [],
      }),
    });
    const source = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.converge();
    blocked = true;
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');

    await expect(harness.operator.converge()).resolves.toMatchObject({
      action: 'converge',
      requestStatus: 'refused',
      outcome: 'source-retained',
      health: 'healthy',
      activeArtifactId: source.artifactId,
      reason: 'durable-work',
      blockingWork: {
        blockerCount: 1,
        blockers: [{ runId: 'running-work', status: 'RUNNING' }],
      },
    });
  });

  it('reports a restored source when desired-target convergence fails definitively', async () => {
    const harness = await createHarness();
    const source = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.converge();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    const target = await inspectArtifactBytes(harness.artifactPath);
    harness.state.failedArtifactId = target.artifactId;

    await expect(harness.operator.converge()).resolves.toMatchObject({
      action: 'converge',
      requestStatus: 'failed',
      outcome: 'source-restored',
      health: 'healthy',
      activeArtifactId: source.artifactId,
    });
    await expect(fsp.readlink(harness.layout.currentLink)).resolves.toBe(
      path.join('releases', source.artifactId),
    );
  });

  it('updates to the exact invoking artifact and retains one rollback release', async () => {
    const harness = await createHarness();
    const source = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.install();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    const target = await inspectArtifactBytes(harness.artifactPath);

    await expect(harness.operator.update()).resolves.toMatchObject({
      action: 'update',
      requestStatus: 'fulfilled',
      outcome: 'target-active',
      health: 'healthy',
      activeArtifactId: target.artifactId,
      activeRevisionId: REVISION_ID,
      rollbackArtifactId: source.artifactId,
      rollbackRevisionId: REVISION_ID,
    });
    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'healthy',
      installation: {
        activeArtifactId: target.artifactId,
        previousArtifactId: source.artifactId,
      },
      activation: {
        phase: 'ACTIVE',
        action: null,
        selected: {
          artifactId: target.artifactId,
          revisionId: REVISION_ID,
        },
        rollback: {
          artifactId: source.artifactId,
          revisionId: REVISION_ID,
        },
      },
    });
  });

  it('prunes only verified releases outside selected and rollback authority', async () => {
    const harness = await createHarness();
    const source = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.install();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    const rollback = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.update();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v3');
    const selected = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.update();
    harness.calls.length = 0;
    harness.acquireOperationLock.mockClear();
    harness.releaseOperationLock.mockClear();

    await expect(harness.operator.prune()).resolves.toEqual({
      schemaVersion: 1,
      kind: 'wharfie.service.release-prune',
      action: 'prune',
      requestStatus: 'fulfilled',
      appId: APP_ID,
      outcome: 'pruned',
      installationState: 'installed',
      selected: {
        artifactId: selected.artifactId,
        revisionId: REVISION_ID,
      },
      rollback: {
        artifactId: rollback.artifactId,
        revisionId: REVISION_ID,
      },
      scannedReleaseCount: 3,
      retainedReleaseCount: 2,
      remainingReleaseCount: 2,
      removed: [
        {
          artifactId: source.artifactId,
          revisionId: REVISION_ID,
          artifactBytes: Buffer.byteLength('packaged-artifact-v1'),
        },
      ],
      removedCount: 1,
      removedArtifactBytes: Buffer.byteLength('packaged-artifact-v1'),
      resumedPruneCount: 0,
      recoveredStagingCount: 0,
    });
    await expect(
      fsp.stat(path.join(harness.layout.releasesRoot, source.artifactId)),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(
      fsp.readFile(
        path.join(harness.layout.releasesRoot, rollback.artifactId, 'app'),
        'utf8',
      ),
    ).resolves.toBe('packaged-artifact-v2');
    await expect(
      fsp.readFile(
        path.join(harness.layout.releasesRoot, selected.artifactId, 'app'),
        'utf8',
      ),
    ).resolves.toBe('packaged-artifact-v3');
    expect(harness.acquireOperationLock).toHaveBeenCalledTimes(1);
    expect(harness.releaseOperationLock).toHaveBeenCalledTimes(1);
    expect(
      harness.calls.filter(
        (/** @type {{command: string, args: string[]}} */ call) =>
          call.command === 'systemctl' && !['show'].includes(call.args[1]),
      ),
    ).toEqual([]);

    await expect(harness.operator.rollback()).resolves.toMatchObject({
      activeArtifactId: rollback.artifactId,
      rollbackArtifactId: selected.artifactId,
    });
  });

  it('makes release pruning idempotent after the protected pair remains', async () => {
    const harness = await createHarness();
    await harness.operator.install();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    await harness.operator.update();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v3');
    await harness.operator.update();
    await harness.operator.prune();

    await expect(harness.operator.prune()).resolves.toMatchObject({
      kind: 'wharfie.service.release-prune',
      outcome: 'nothing-to-prune',
      scannedReleaseCount: 2,
      retainedReleaseCount: 2,
      remainingReleaseCount: 2,
      removed: [],
      removedCount: 0,
      removedArtifactBytes: 0,
      resumedPruneCount: 0,
      recoveredStagingCount: 0,
    });
  });

  it('refuses prune from a rollback SEA before touching an old candidate', async () => {
    const harness = await createHarness();
    const source = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.install();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    await harness.operator.update();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v3');
    await harness.operator.update();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');

    await expect(harness.operator.prune()).rejects.toMatchObject({
      code: 'systemd-user-service-prune-state-conflict',
    });
    await expect(
      fsp.readFile(
        path.join(harness.layout.releasesRoot, source.artifactId, 'app'),
        'utf8',
      ),
    ).resolves.toBe('packaged-artifact-v1');
  });

  it('prunes an inert uninstalled projection without recreating service wiring', async () => {
    const harness = await createHarness();
    const source = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.install();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    await harness.operator.update();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v3');
    await harness.operator.update();
    await harness.operator.uninstall();
    harness.state.runtimeMode = 'null';
    harness.calls.length = 0;

    await expect(harness.operator.prune()).resolves.toMatchObject({
      outcome: 'pruned',
      installationState: 'uninstalled',
      scannedReleaseCount: 3,
      retainedReleaseCount: 2,
      remainingReleaseCount: 2,
      removed: [{ artifactId: source.artifactId }],
    });
    await expect(fsp.stat(harness.layout.currentLink)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(fsp.stat(harness.layout.unitPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(
      harness.calls.filter(
        (/** @type {{command: string, args: string[]}} */ call) =>
          call.command === 'systemctl' && !['show'].includes(call.args[1]),
      ),
    ).toEqual([]);
  });

  it('refuses in-flight activation and unknown release entries before deletion', async () => {
    const interrupted = await createHarness();
    await interrupted.operator.install();
    await fsp.writeFile(interrupted.artifactPath, 'packaged-artifact-v2');
    interrupted.state.failDaemonReloadOnce = true;
    await expect(interrupted.operator.update()).rejects.toBeDefined();

    await expect(interrupted.operator.prune()).rejects.toMatchObject({
      code: 'systemd-user-service-prune-recovery-required',
    });

    const corrupt = await createHarness();
    const source = await inspectArtifactBytes(corrupt.artifactPath);
    await corrupt.operator.install();
    await fsp.writeFile(corrupt.artifactPath, 'packaged-artifact-v2');
    await corrupt.operator.update();
    await fsp.writeFile(corrupt.artifactPath, 'packaged-artifact-v3');
    await corrupt.operator.update();
    await fsp.mkdir(path.join(corrupt.layout.releasesRoot, 'unknown-entry'));

    await expect(corrupt.operator.prune()).rejects.toMatchObject({
      code: 'systemd-user-service-prune-release-invalid',
    });
    await expect(
      fsp.readFile(
        path.join(corrupt.layout.releasesRoot, source.artifactId, 'app'),
        'utf8',
      ),
    ).resolves.toBe('packaged-artifact-v1');
  });

  it('resumes an authenticated rename-first prune tombstone after interruption', async () => {
    let interruptTombstoneRemoval = false;
    const fsOps = /** @type {typeof fsp} */ (
      Object.assign(Object.create(fsp), {
        async unlink(/** @type {import('node:fs').PathLike} */ filePath) {
          if (
            interruptTombstoneRemoval &&
            String(filePath).includes('.wharfie-release-prune-v1.') &&
            path.basename(String(filePath)) === 'app'
          ) {
            interruptTombstoneRemoval = false;
            throw new Error('injected prune interruption');
          }
          return await fsp.unlink(filePath);
        },
      })
    );
    const harness = await createHarness({ fsOps });
    const source = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.install();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    await harness.operator.update();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v3');
    await harness.operator.update();
    interruptTombstoneRemoval = true;

    await expect(harness.operator.prune()).rejects.toMatchObject({
      code: 'systemd-user-service-prune-incomplete',
      remediation: 'Retry service prune from the exact selected SEA.',
    });
    const interruptedNames = await fsp.readdir(harness.layout.releasesRoot);
    expect(
      interruptedNames.some((name) =>
        name.startsWith('.wharfie-release-prune-v1.'),
      ),
    ).toBe(true);
    expect(interruptedNames).not.toContain(source.artifactId);

    await expect(harness.operator.prune()).resolves.toMatchObject({
      outcome: 'pruned',
      scannedReleaseCount: 2,
      retainedReleaseCount: 2,
      remainingReleaseCount: 2,
      removed: [],
      removedCount: 0,
      removedArtifactBytes: 0,
      resumedPruneCount: 1,
      recoveredStagingCount: 0,
    });
    expect(await fsp.readdir(harness.layout.releasesRoot)).toHaveLength(2);
  });

  it('removes authenticated interrupted staging before publishing a release', async () => {
    const harness = await createHarness();
    await harness.operator.install();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    const target = await inspectArtifactBytes(harness.artifactPath);
    const temporaryDirectory = path.join(
      harness.layout.releasesRoot,
      `.${target.artifactId}.interrupted-stage.tmp`,
    );
    await fsp.mkdir(temporaryDirectory, { mode: 0o700 });
    await fsp.copyFile(
      harness.artifactPath,
      path.join(temporaryDirectory, 'app'),
    );
    // copyFile inherits source mode. A kill before stageRelease's chmod can
    // therefore leave a group-writable child inside the still-private temp.
    await fsp.chmod(path.join(temporaryDirectory, 'app'), 0o770);
    await fsp.writeFile(
      path.join(temporaryDirectory, 'release.json'),
      'incomplete unpublished receipt',
      { mode: 0o400 },
    );
    await fsp.chmod(path.join(temporaryDirectory, 'release.json'), 0o400);

    await expect(harness.operator.update()).resolves.toMatchObject({
      activeArtifactId: target.artifactId,
    });
    await expect(fsp.stat(temporaryDirectory)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(
      fsp.readFile(
        path.join(harness.layout.releasesRoot, target.artifactId, 'app'),
        'utf8',
      ),
    ).resolves.toBe('packaged-artifact-v2');
  });

  it('recovers staging cleanup after release.json was removed but app remains', async () => {
    let interruptStageCleanup = false;
    const fsOps = /** @type {typeof fsp} */ (
      Object.assign(Object.create(fsp), {
        async unlink(/** @type {import('node:fs').PathLike} */ filePath) {
          if (interruptStageCleanup && String(filePath).endsWith('.tmp/app')) {
            interruptStageCleanup = false;
            throw new Error('injected stage cleanup interruption');
          }
          return await fsp.unlink(filePath);
        },
      })
    );
    const harness = await createHarness({ fsOps });
    await harness.operator.install();
    const stagedArtifactId = `waf1_${Buffer.alloc(32, 9).toString(
      'base64url',
    )}`;
    const temporaryDirectory = path.join(
      harness.layout.releasesRoot,
      `.${stagedArtifactId}.interrupted-prune.tmp`,
    );
    await fsp.mkdir(temporaryDirectory, { mode: 0o700 });
    await fsp.writeFile(path.join(temporaryDirectory, 'app'), 'partial', {
      mode: 0o500,
    });
    await fsp.chmod(path.join(temporaryDirectory, 'app'), 0o500);
    await fsp.writeFile(
      path.join(temporaryDirectory, 'release.json'),
      'partial',
      { mode: 0o400 },
    );
    await fsp.chmod(path.join(temporaryDirectory, 'release.json'), 0o400);
    interruptStageCleanup = true;

    await expect(harness.operator.prune()).rejects.toMatchObject({
      code: 'systemd-user-service-prune-incomplete',
      remediation: 'Retry service prune from the exact selected SEA.',
    });
    await expect(fsp.readdir(temporaryDirectory)).resolves.toEqual(['app']);

    await expect(harness.operator.prune()).resolves.toMatchObject({
      outcome: 'pruned',
      scannedReleaseCount: 1,
      retainedReleaseCount: 1,
      remainingReleaseCount: 1,
      removed: [],
      removedCount: 0,
      resumedPruneCount: 0,
      recoveredStagingCount: 1,
    });
    await expect(fsp.stat(temporaryDirectory)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('refuses receipt-only staging residue and duplicate physical artifact IDs', async () => {
    const receiptOnly = await createHarness();
    await receiptOnly.operator.install();
    const stagedArtifactId = `waf1_${Buffer.alloc(32, 10).toString(
      'base64url',
    )}`;
    const temporaryDirectory = path.join(
      receiptOnly.layout.releasesRoot,
      `.${stagedArtifactId}.receipt-only.tmp`,
    );
    await fsp.mkdir(temporaryDirectory, { mode: 0o700 });
    await fsp.writeFile(
      path.join(temporaryDirectory, 'release.json'),
      'unpublished',
      { mode: 0o400 },
    );
    await fsp.chmod(path.join(temporaryDirectory, 'release.json'), 0o400);

    await expect(receiptOnly.operator.prune()).rejects.toMatchObject({
      code: 'systemd-user-service-prune-release-invalid',
    });
    await expect(fsp.stat(temporaryDirectory)).resolves.toBeDefined();

    const duplicate = await createHarness();
    const selected = await inspectArtifactBytes(duplicate.artifactPath);
    await duplicate.operator.install();
    const duplicateTombstone =
      createSystemdUserServiceReleasePruneTombstoneName({
        artifactId: selected.artifactId,
        revisionId: REVISION_ID,
        size: selected.size,
      });
    await fsp.mkdir(
      path.join(duplicate.layout.releasesRoot, duplicateTombstone),
      { mode: 0o700 },
    );

    await expect(duplicate.operator.prune()).rejects.toMatchObject({
      code: 'systemd-user-service-prune-release-invalid',
    });
    await expect(
      fsp.readFile(
        path.join(duplicate.layout.releasesRoot, selected.artifactId, 'app'),
        'utf8',
      ),
    ).resolves.toBe('packaged-artifact-v1');
  });

  it('enforces release entry and logical-byte bounds before publication', async () => {
    const entryBound = await createHarness();
    const selected = await inspectArtifactBytes(entryBound.artifactPath);
    await entryBound.operator.install();
    let created = 0;
    let candidate = 0;
    while (created < 127) {
      const bytes = Buffer.alloc(32);
      bytes.writeUInt32BE(candidate, 28);
      candidate += 1;
      const artifactId = `waf1_${bytes.toString('base64url')}`;
      if (artifactId === selected.artifactId) continue;
      const tombstone = createSystemdUserServiceReleasePruneTombstoneName({
        artifactId,
        revisionId: REVISION_ID,
        size: 0,
      });
      await fsp.mkdir(path.join(entryBound.layout.releasesRoot, tombstone), {
        mode: 0o700,
      });
      created += 1;
    }
    await fsp.writeFile(entryBound.artifactPath, 'packaged-artifact-v2');
    const entryTarget = await inspectArtifactBytes(entryBound.artifactPath);

    await expect(entryBound.operator.update()).rejects.toThrow(
      /release namespace is full/u,
    );
    await expect(
      fsp.stat(
        path.join(entryBound.layout.releasesRoot, entryTarget.artifactId),
      ),
    ).rejects.toMatchObject({ code: 'ENOENT' });

    const firstBytes = Buffer.from('packaged-artifact-v1');
    const inflatedInspector = async (/** @type {string} */ artifactPath) => {
      const observed = await inspectArtifactBytes(artifactPath);
      const bytes = await fsp.readFile(artifactPath);
      return Object.freeze({
        ...observed,
        size: bytes.equals(firstBytes)
          ? SYSTEMD_USER_SERVICE_RELEASE_PRUNE_MAX_ARTIFACT_BYTES
          : observed.size,
      });
    };
    const byteBound = await createHarness({
      artifactBytes: firstBytes,
      inspectArtifactBytes: inflatedInspector,
    });
    await byteBound.operator.install();
    await fsp.writeFile(byteBound.artifactPath, 'packaged-artifact-v2');
    const byteTarget = await inspectArtifactBytes(byteBound.artifactPath);

    await expect(byteBound.operator.update()).rejects.toThrow(
      /logical artifact-byte limit/u,
    );
    await expect(
      fsp.stat(path.join(byteBound.layout.releasesRoot, byteTarget.artifactId)),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('classifies missing activation without futile transition-recovery guidance', async () => {
    const harness = await createHarness();
    await harness.operator.install();
    await eraseActivationRecord(harness);

    await expect(harness.operator.prune()).rejects.toMatchObject({
      code: 'systemd-user-service-prune-state-conflict',
      message: expect.stringMatching(/service install or service converge/u),
      remediation:
        'Run service install or service converge from the exact selected SEA before retrying service prune.',
    });
    try {
      await harness.operator.prune();
      throw new Error('expected prune to reject');
    } catch (error) {
      expect(/** @type {any} */ (error).remediation).not.toContain(
        'service recover',
      );
    }
  });

  it('wraps native prune failures without exposing their paths', async () => {
    let failInspection = false;
    const secretPath = '/private/secret-release/app';
    const injectedInspector = async (/** @type {string} */ artifactPath) => {
      if (failInspection) {
        throw Object.assign(new Error(`failed to inspect ${secretPath}`), {
          name: 'SystemdUserServiceReleasePruneError',
          code: 'systemd-user-service-prune-incomplete',
        });
      }
      return await inspectArtifactBytes(artifactPath);
    };
    const harness = await createHarness({
      inspectArtifactBytes: injectedInspector,
    });
    await harness.operator.install();
    failInspection = true;

    try {
      await harness.operator.prune();
      throw new Error('expected prune to reject');
    } catch (error) {
      expect(error).toMatchObject({
        code: 'systemd-user-service-prune-operation-failed',
        message:
          'Systemd user-service release pruning failed before a safe result was available.',
      });
      expect(/** @type {Error} */ (error).message).not.toContain(secretPath);
      expect(
        /** @type {Error & {cause?: Error}} */ (error).cause?.message,
      ).toContain(secretPath);
    }
  });

  it.each(['current', 'previous'])(
    'degrades status when the installed %s release disagrees with ACTIVE state',
    async (mismatchedField) => {
      const harness = await createHarness();
      const source = await inspectArtifactBytes(harness.artifactPath);
      await harness.operator.install();
      await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
      const target = await inspectArtifactBytes(harness.artifactPath);
      await harness.operator.update();
      const installation = JSON.parse(
        await fsp.readFile(harness.layout.installationPath, 'utf8'),
      );
      if (mismatchedField === 'current') {
        [installation.current, installation.previous] = [
          installation.previous,
          installation.current,
        ];
      } else {
        installation.previous = null;
      }
      await fsp.writeFile(
        harness.layout.installationPath,
        `${JSON.stringify(installation, null, 2)}\n`,
      );

      const status = await harness.operator.status();
      expect(status).toMatchObject({
        health: 'degraded',
        integrity: { status: 'invalid' },
        activation: {
          phase: 'ACTIVE',
          action: null,
          selected: {
            artifactId: target.artifactId,
            revisionId: REVISION_ID,
          },
          rollback: {
            artifactId: source.artifactId,
            revisionId: REVISION_ID,
          },
        },
      });
    },
  );

  it('rolls back through the durable activation projection', async () => {
    const harness = await createHarness();
    const source = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.install();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    const target = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.update();

    await expect(harness.operator.rollback()).resolves.toMatchObject({
      action: 'rollback',
      requestStatus: 'fulfilled',
      outcome: 'target-active',
      health: 'healthy',
      activeArtifactId: source.artifactId,
      rollbackArtifactId: target.artifactId,
    });
  });

  it('refuses rollback from the retained candidate instead of reporting a false success', async () => {
    const harness = await createHarness();
    const source = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.install();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    const target = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.update();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v1');

    await expect(harness.operator.rollback()).rejects.toThrow(
      /exact currently selected release/,
    );
    await expect(fsp.readlink(harness.layout.currentLink)).resolves.toBe(
      path.join('releases', target.artifactId),
    );
    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'healthy',
      activation: {
        selected: { artifactId: target.artifactId },
        rollback: { artifactId: source.artifactId },
      },
    });
  });

  it('requires recover rather than toggling after an ambiguous completed rollback', async () => {
    const harness = await createHarness();
    const source = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.install();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    const invokingSource = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.update();
    await harness.operator.rollback();
    const selectionAfterRollback = await fsp.readlink(
      harness.layout.currentLink,
    );

    await expect(harness.operator.rollback()).rejects.toThrow(
      /use service recover after an ambiguous rollback response/,
    );
    await expect(harness.operator.recover()).resolves.toMatchObject({
      action: 'recover',
      requestStatus: 'fulfilled',
      outcome: 'target-active',
      activeArtifactId: source.artifactId,
      rollbackArtifactId: invokingSource.artifactId,
    });
    await expect(fsp.readlink(harness.layout.currentLink)).resolves.toBe(
      selectionAfterRollback,
    );
  });

  it('refuses to resolve an in-flight rollback through desired-target convergence', async () => {
    const harness = await createHarness();
    const source = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.install();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    await harness.operator.update();
    harness.state.failStartResponseOnce = true;

    await expect(harness.operator.rollback()).rejects.toMatchObject({
      code: 'systemd-user-service-activation-recovery-required',
    });
    harness.calls.length = 0;

    await expect(harness.operator.converge()).rejects.toMatchObject({
      code: 'systemd-user-service-converge-rollback-recovery-required',
      remediation:
        'Run service recover before retrying desired-target convergence.',
    });
    expect(
      harness.calls.filter(
        (/** @type {{command: string, args: string[]}} */ call) =>
          call.command === 'systemctl' &&
          ['stop', 'daemon-reload', 'enable', 'start'].includes(call.args[1]),
      ),
    ).toEqual([]);
    await expect(harness.operator.status()).resolves.toMatchObject({
      activation: { phase: 'ACTIVATING', action: 'rollback' },
      desiredConvergence: {
        disposition: 'conflict',
        basis: null,
      },
    });
    await expect(harness.operator.recover()).resolves.toMatchObject({
      action: 'recover',
      requestStatus: 'fulfilled',
      activeArtifactId: source.artifactId,
    });
  });

  it('re-proves the exact already installed guest on a drain retry without bouncing it', async () => {
    const harness = await createHarness();
    const installed = await harness.operator.install();
    harness.calls.length = 0;
    await expect(
      harness.operator.update({
        drain: true,
        fromArtifactId: `waf1_${'A'.repeat(43)}`,
      }),
    ).resolves.toMatchObject({
      action: 'update',
      requestStatus: 'fulfilled',
      outcome: 'target-active',
      health: 'healthy',
      activeArtifactId: installed.activeArtifactId,
      admission: { state: 'OPEN', version: 0 },
    });
    expect(
      harness.calls.some((/** @type {{args:string[]}} */ call) =>
        ['start', 'stop', 'restart'].includes(call.args[1]),
      ),
    ).toBe(false);
  });

  it('returns a retained-source receipt when the installed release cannot drain', async () => {
    const harness = await createHarness({
      sendResidentAdmissionChange: async () => {
        throw Object.assign(new Error('unsupported'), {
          code: 'local-owner-command-rejected',
        });
      },
    });
    const source = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.install();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    const target = await inspectArtifactBytes(harness.artifactPath);

    await expect(
      harness.operator.update({
        drain: true,
        fromArtifactId: source.artifactId,
      }),
    ).resolves.toMatchObject({
      action: 'update',
      requestStatus: 'refused',
      outcome: 'source-retained',
      reason: 'source-rejected-drain',
      health: 'healthy',
      activeArtifactId: source.artifactId,
      admission: { state: 'OPEN', version: 0 },
    });
    // The refusal pins nothing, so the ordinary update remains available.
    await expect(harness.operator.update()).resolves.toMatchObject({
      requestStatus: 'fulfilled',
      activeArtifactId: target.artifactId,
    });
  });

  /** @param {string} label */
  function createDrainPair(label) {
    /** @param {string} value */
    const digest = (value) => ({
      algorithm: 'sha256',
      value: createHash('sha256').update(value).digest('base64url'),
    });
    const contract = {
      schemaVersion: 4,
      app: { id: APP_ID },
      cli: { entrypoint: { kind: 'node', path: 'cli.js', export: 'main' } },
    };
    const revision = createApplicationRevision({
      contract,
      inputs: {
        source: { format: SOURCE_TREE_INPUT_FORMAT, digest: digest(label) },
        runtime: { format: RUNTIME_INPUT_FORMAT, digest: digest('runtime') },
        dependencies: {
          format: DEPENDENCY_LOCK_INPUT_FORMAT,
          digest: digest('dependencies'),
        },
      },
    });
    return {
      revision,
      runtime: {
        schemaVersion: 1,
        kind: 'artifactRuntime',
        appId: APP_ID,
        revisionId: revision.revisionId,
        target: TARGET,
      },
    };
  }

  /**
   * @param {Awaited<ReturnType<typeof createHarness>>} harness
   * @param {Map<string, ReturnType<typeof createDrainPair>>} pairsByRevision
   * @param {{db: any, tableName: string}} control
   * @param {import('../../../src/core/lib/ledger/local-admission.js').AdmissionChange} request
   * @param {string} artifactId
   */
  async function applyLocalAdmission(
    harness,
    pairsByRevision,
    control,
    request,
    artifactId,
  ) {
    const authorityStore = createCoordinatorAuthority(control);
    const ownershipStore = createLedgerServiceOwnership(control);
    const sessionId = createLedgerServiceSessionId();
    const priorOwner = await ownershipStore.getOwnership({
      serviceId: createLedgerServiceId({ appId: APP_ID }),
    });
    const owner = (
      await ownershipStore.claimOwnership({
        serviceId: createLedgerServiceId({ appId: APP_ID }),
        appId: APP_ID,
        scopeId: 'test',
        principalId: 'local',
        sessionId,
        ownerKind: 'resident',
        expected: priorOwner,
        claimedAt: harness.state.now,
      })
    ).ownership;
    const acquired = await authorityStore.acquire({
      appId: APP_ID,
      coordinatorId: sessionId,
      requestId: `acquire:${sessionId}`,
    });
    const ledger = createExecutionLedger({
      ...control,
      payloadStore: createLocalExecutionPayloadStore({
        path: harness.layout.payloadPath,
        storeId: 'service-demo',
      }),
    }).bindCoordinatorAuthority(acquired.authority);
    const pair = pairsByRevision.get(request.revisionId);
    if (!pair) throw new Error(`Missing test pair for ${request.revisionId}`);
    const result = await changeLocalAdmission({
      ledger,
      controlContext: control,
      execution: {
        kind: 'embedded',
        manifest: pair.revision.contract,
        embeddedRevision:
          /** @type {import('../../../src/core/resources/builds/lib/revision-runtime-assets.js').EmbeddedRevisionRuntimePair} */ (
            /** @type {unknown} */ (pair)
          ),
      },
      artifactId,
      ownership: owner,
      request,
      requestId: admissionRequestId(request),
      now: () => harness.state.now,
    });
    await authorityStore.release({
      authority: acquired.authority,
      requestId: `release:${sessionId}`,
    });
    return result;
  }

  it('degrades status, blocks lifecycle mutations, and preserves diagnostics while a service drain remains half closed', async () => {
    const pairA = createDrainPair('drain-a');
    const pairB = createDrainPair('drain-b');
    const pairC = createDrainPair('drain-c');
    const pairsByRevision = new Map([
      [pairA.runtime.revisionId, pairA],
      [pairB.runtime.revisionId, pairB],
      [pairC.runtime.revisionId, pairC],
    ]);
    let currentPair = pairA;
    let failReopen = true;
    const harness = await createHarness({
      readEmbeddedRevisionRuntimePair: async () => currentPair,
      sendResidentAdmissionChange: async (
        control,
        _sessionRoot,
        request,
        artifactId,
      ) => {
        if (failReopen && request.action !== 'pause') {
          throw new Error('crash before reopen');
        }
        return await applyLocalAdmission(
          harness,
          pairsByRevision,
          control,
          request,
          artifactId,
        );
      },
    });
    const source = await harness.operator.install();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    const targetBytes = await inspectArtifactBytes(harness.artifactPath);
    currentPair = pairB;

    await expect(harness.operator.update({ drain: true })).rejects.toThrow(
      /crash before reopen.*Service admission remains paused/s,
    );
    await expect(readActivationRecord(harness)).resolves.toMatchObject({
      phase: 'ACTIVE',
      selected: {
        artifactId: targetBytes.artifactId,
        revisionId: pairB.runtime.revisionId,
      },
    });

    // ACTIVE alone is insufficient while the managed drain barrier is CLOSED.
    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'degraded',
      desiredConvergence: { disposition: 'conflict', basis: null },
    });
    await expect(harness.operator.uninstall()).rejects.toThrow(
      /service drain is pending/i,
    );
    await expect(harness.operator.prune()).rejects.toMatchObject({
      code: 'systemd-user-service-prune-recovery-required',
    });
    await expect(harness.operator.stop()).rejects.toThrow(
      /service drain is pending/i,
    );
    await expect(harness.operator.start()).rejects.toThrow(
      /service drain is pending/i,
    );
    await expect(harness.operator.restart()).rejects.toThrow(
      /service drain is pending/i,
    );
    await expect(harness.operator.converge()).rejects.toThrow(
      /service drain is pending/i,
    );
    await expect(harness.operator.update()).rejects.toThrow(
      /service drain is pending/i,
    );
    await expect(harness.operator.rollback()).rejects.toThrow(
      /service drain is pending/i,
    );

    // A wrong-release retry keeps its specific diagnostic and does not tell
    // the operator to recover the source after selection already changed.
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v3');
    currentPair = pairC;
    await expect(harness.operator.update({ drain: true })).rejects.toThrow(
      /^Retry the drain from the exact target or recover the exact source\. Service admission remains paused\. Inspect admission status and retry service update --drain or service recover from the exact target\.$/,
    );

    // Finishing recovery from B reopens admission and restores healthy status.
    failReopen = false;
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    currentPair = pairB;
    await expect(harness.operator.recover()).resolves.toMatchObject({
      action: 'recover',
      requestStatus: 'fulfilled',
      outcome: 'target-active',
      health: 'healthy',
      activeArtifactId: targetBytes.artifactId,
      activeRevisionId: pairB.runtime.revisionId,
      rollbackArtifactId: source.activeArtifactId,
      admission: { state: 'OPEN' },
    });
    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'healthy',
      desiredConvergence: {
        disposition: 'authorized',
        basis: 'durable-active',
      },
    });
  });

  it('reports the exact pending drain and the death of its source to a remote controller', async () => {
    const pairA = createDrainPair('killed-a');
    const pairB = createDrainPair('killed-b');
    const pairsByRevision = new Map([
      [pairA.runtime.revisionId, pairA],
      [pairB.runtime.revisionId, pairB],
    ]);
    let currentPair = pairA;
    const harness = await createHarness({
      readEmbeddedRevisionRuntimePair: async () => currentPair,
      sendResidentAdmissionChange: async (
        control,
        _sessionRoot,
        request,
        artifactId,
      ) =>
        await applyLocalAdmission(
          harness,
          pairsByRevision,
          control,
          request,
          artifactId,
        ),
      listRuns: async () => ({
        items: [
          {
            runId: 'unfinished-work',
            appId: APP_ID,
            revisionId: pairA.runtime.revisionId,
            kind: 'workflow',
            status: 'BLOCKED',
            version: 1,
            lastSequence: 1,
            createdAt: 1,
            updatedAt: 1,
          },
        ],
      }),
    });
    const installed = await harness.operator.converge();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    const targetBytes = await inspectArtifactBytes(harness.artifactPath);
    currentPair = pairB;
    await expect(
      harness.operator.update({
        drain: true,
        fromArtifactId: installed.activeArtifactId,
      }),
    ).resolves.toMatchObject({
      requestStatus: 'pending',
      reason: 'drain-blocked',
      activeArtifactId: installed.activeArtifactId,
      admission: { state: 'CLOSED' },
    });
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v1');
    currentPair = pairA;
    const source = {
      intent: { appId: APP_ID },
      artifact: {
        artifactId: installed.activeArtifactId,
        revisionId: pairA.runtime.revisionId,
      },
    };
    const target = {
      intent: { appId: APP_ID },
      artifact: {
        artifactId: targetBytes.artifactId,
        revisionId: pairB.runtime.revisionId,
      },
    };
    const observe = async () =>
      JSON.parse(
        JSON.stringify(
          await harness.operator.status({ retainedTransition: true }),
        ),
      );
    const draining = await observe();
    expect(
      validateSingleNodeRemoteDrainSource(draining, source, target),
    ).toMatchObject({ activeArtifactId: installed.activeArtifactId });
    expect(isSingleNodeRemoteResidentStopped(draining)).toBe(false);
    expect(() =>
      validateSingleNodeRemoteServiceIdentity(draining, source),
    ).toThrow(/exact installed release authority/);

    harness.state.restartPending = true;
    harness.state.runtimeMode = 'stale-session';
    harness.calls.length = 0;
    const killed = await observe();
    expect(
      validateSingleNodeRemoteDrainSource(killed, source, target),
    ).toMatchObject({ activeArtifactId: installed.activeArtifactId });
    expect(isSingleNodeRemoteResidentStopped(killed)).toBe(true);
    expect(() =>
      validateSingleNodeRemoteDrainSource(killed, target, source),
    ).toThrow(/exact installed release authority/);
    expect(systemdMutations(harness.calls)).toEqual([]);

    // Once the drain is abandoned, no later crash can use this exception.
    harness.state.restartPending = false;
    harness.state.runtimeMode = 'matching';
    await expect(
      harness.operator.update({
        drain: true,
        fromArtifactId: targetBytes.artifactId,
      }),
    ).resolves.toMatchObject({
      requestStatus: 'fulfilled',
      activeArtifactId: installed.activeArtifactId,
      admission: { state: 'OPEN' },
    });
    const settled = await observe();
    expect(() =>
      validateSingleNodeRemoteDrainSource(settled, source, target),
    ).toThrow(/exact installed release authority/);
    expect(
      validateSingleNodeRemoteServiceStatus(settled, source),
    ).toMatchObject({ health: 'healthy' });
  });

  it.each(
    [
      'closed',
      'before-update',
      'before-pause',
      'retained-closed',
      'restoring-closed',
      'restored-closed',
      'reopened',
      'quiescent',
      'quiescent-manual',
      'quiescent-reused-id',
      'quiescent-mismatched-owner',
    ].flatMap((window) =>
      (window.startsWith('quiescent') ? ['update'] : ['restore', 'update']).map(
        (choice) => [window, choice],
      ),
    ),
  )(
    'recovers a killed pending-drain source (%s) through real service status fields and controller %s',
    async (window, choice) => {
      const a = await createSingleNodeStatusAuthorityFixture({ appId: APP_ID });
      const b = createSingleNodeStatusUpdateTarget(a, 'b');
      const pair = (/** @type {typeof a.revision} */ revision) => ({
        revision,
        runtime: {
          schemaVersion: 1,
          kind: 'artifactRuntime',
          appId: APP_ID,
          revisionId: revision.revisionId,
          target: TARGET,
        },
      });
      const pairA = pair(a.revision);
      const pairB = pair(b.revision);
      const bytesA = Buffer.from('status Linux SEA payload');
      const bytesB = Buffer.from('updated Linux SEA payload b');
      const pairsByRevision = new Map([
        [pairA.runtime.revisionId, pairA],
        [pairB.runtime.revisionId, pairB],
      ]);
      let currentPair = pairA;
      let blockedWork = true;
      const failedTarget =
        window === 'restoring-closed' || window === 'restored-closed';
      let interruptReopen =
        window === 'retained-closed' || window === 'restored-closed';
      let interruptRestoration = false;
      let residentAlive = false;
      /** @type {import('../../../src/core/lib/db/tables/coordinator-authority.js').CoordinatorAuthoritySnapshot | null} */
      let liveAuthority = null;
      /** @type {Readonly<Record<string, any>> | null} */
      let liveOwner = null;
      /** @type {Readonly<Record<string, any>> | null} */
      let liveLifecycle = null;
      const harness = await createHarness({
        artifactBytes: bytesA,
        readEmbeddedRevisionRuntimePair: async () => currentPair,
        listRuns: async () => ({
          items: blockedWork
            ? [
                {
                  runId: 'blocked-drain-work',
                  appId: APP_ID,
                  revisionId: a.revision.revisionId,
                  kind: 'workflow',
                  status: 'BLOCKED',
                  version: 1,
                  lastSequence: 1,
                  createdAt: 1,
                  updatedAt: 1,
                },
              ]
            : [],
        }),
        sendResidentAdmissionChange: async (
          control,
          _sessionRoot,
          request,
          artifactId,
        ) => {
          if (!liveAuthority || !liveOwner)
            throw new Error('resident is not running');
          if (interruptReopen && request.action === 'resume') {
            interruptReopen = false;
            throw new Error('interrupted before reopen');
          }
          const ledger = createExecutionLedger({
            ...control,
            payloadStore: createLocalExecutionPayloadStore({
              path: harness.layout.payloadPath,
              storeId: 'service-demo',
            }),
          }).bindCoordinatorAuthority(liveAuthority);
          const selectedPair = pairsByRevision.get(request.revisionId);
          if (!selectedPair) throw new Error('unexpected revision');
          return await changeLocalAdmission({
            ledger,
            controlContext: control,
            execution: {
              kind: 'embedded',
              manifest: selectedPair.revision.contract,
              embeddedRevision:
                /** @type {import('../../../src/core/resources/builds/lib/revision-runtime-assets.js').EmbeddedRevisionRuntimePair} */ (
                  /** @type {unknown} */ (selectedPair)
                ),
            },
            artifactId,
            ownership: liveOwner,
            request,
            requestId: admissionRequestId(request),
            now: () => harness.state.now,
          });
        },
      });
      // Produce every runtime status field through the production reader against
      // real lifecycle and ownership records in the control store.
      harness.readRuntimeState.mockImplementation(
        async (
          /** @type {Parameters<typeof readSystemdUserServiceRuntimeState>[0]} */ readOptions,
        ) => {
          return await readSystemdUserServiceRuntimeState({
            ...readOptions,
            createDB: harness.controlDBClient,
            probeSession: async ({ serviceId, sessionId, sessionRoot }) => ({
              serviceId,
              sessionId,
              sessionRoot: sessionRoot ?? harness.layout.sessionPath,
              endpoint: 'mock-session-endpoint',
              status: residentAlive ? 'active' : 'absent',
              ...(residentAlive ? { processId: 4321 } : {}),
            }),
          });
        },
      );
      const authorityConfig = Object.freeze({
        adapterName: 'vanilla',
        controlPath: harness.layout.controlPath,
        tableName: harness.layout.executionLedgerTable,
        payloadPath: harness.layout.payloadPath,
        payloadStoreId: 'service-demo',
        sessionPath: harness.layout.sessionPath,
      });
      const scopeId = getLocalServiceSessionScopeId({
        sessionRoot: harness.layout.sessionPath,
      });
      const principalId = getLocalServiceSessionPrincipalId();
      /** @template T @param {(control: {db: any, tableName: string}) => Promise<T>} fn */
      const withControl = async (fn) => {
        const db = await harness.controlDBClient('lmdb', {
          path: harness.layout.controlPath,
        });
        try {
          return await fn({
            db,
            tableName: harness.layout.executionLedgerTable,
          });
        } finally {
          await db.close();
        }
      };
      const startResident = async () => {
        await withControl(async (control) => {
          const serviceId = createLedgerServiceId({ appId: APP_ID });
          const sessionId = createLedgerServiceSessionId();
          const ownership = createLedgerServiceOwnership(control);
          const lifecycle = createLedgerServiceLifecycle(control);
          const activation = await createLocalApplicationActivation(
            control,
          ).get({ appId: APP_ID });
          const selected = activation?.selected ?? {
            artifactId: a.artifactRecord.artifactId,
            revisionId: a.revision.revisionId,
          };
          const claimed = (
            await ownership.claimOwnership({
              serviceId,
              appId: APP_ID,
              scopeId,
              principalId,
              sessionId,
              ownerKind: 'resident',
              expected: await ownership.getOwnership({ serviceId }),
              claimedAt: harness.state.now,
            })
          ).ownership;
          const starting = (
            await lifecycle.start({
              serviceId,
              appId: APP_ID,
              revisionId: selected.revisionId,
              artifactId: selected.artifactId,
              sessionId,
              observedAt: harness.state.now,
            })
          ).lifecycle;
          try {
            liveAuthority = (
              await createCoordinatorAuthority(control).acquire({
                appId: APP_ID,
                coordinatorId: sessionId,
                requestId: `acquire:${sessionId}`,
              })
            ).authority;
            liveOwner = claimed;
            liveLifecycle = (
              await lifecycle.markReady({
                serviceId,
                sessionId,
                generation: starting.generation,
                observedAt: harness.state.now,
              })
            ).lifecycle;
            residentAlive = true;
          } catch (error) {
            await lifecycle.markStopping({
              serviceId,
              sessionId,
              generation: starting.generation,
              observedAt: harness.state.now,
            });
            await lifecycle.markStopped({
              serviceId,
              sessionId,
              generation: starting.generation,
              observedAt: harness.state.now,
            });
            await ownership.releaseOwnership({
              serviceId,
              scopeId: claimed.scopeId,
              principalId: claimed.principalId,
              sessionId: claimed.sessionId,
              generation: claimed.generation,
            });
            throw error;
          }
        });
        harness.state.restartPending = false;
      };
      const stopResidentGracefully = async () => {
        if (!liveAuthority || !liveOwner || !liveLifecycle) return;
        const authority = liveAuthority;
        const owner = liveOwner;
        const lifecycleRecord = liveLifecycle;
        liveAuthority = null;
        liveOwner = null;
        liveLifecycle = null;
        residentAlive = false;
        await withControl(async (control) => {
          const lifecycle = createLedgerServiceLifecycle(control);
          await lifecycle.markStopping({
            serviceId: lifecycleRecord.serviceId,
            sessionId: lifecycleRecord.sessionId,
            generation: lifecycleRecord.generation,
            observedAt: harness.state.now,
          });
          await createCoordinatorAuthority(control).release({
            authority: createCoordinatorAuthorityToken(authority),
            requestId: `release:${authority.coordinatorId}`,
          });
          await lifecycle.markStopped({
            serviceId: lifecycleRecord.serviceId,
            sessionId: lifecycleRecord.sessionId,
            generation: lifecycleRecord.generation,
            observedAt: harness.state.now,
          });
          await createLedgerServiceOwnership(control).releaseOwnership({
            serviceId: owner.serviceId,
            scopeId: owner.scopeId,
            principalId: owner.principalId,
            sessionId: owner.sessionId,
            generation: owner.generation,
          });
        });
      };
      const baseExecute = harness.execute.getMockImplementation();
      harness.execute.mockImplementation(
        async (/** @type {string} */ command, /** @type {string[]} */ args) => {
          const result = await baseExecute(command, args);
          if (command === 'systemctl' && args[1] === 'stop') {
            await stopResidentGracefully();
          } else if (
            command === 'systemctl' &&
            (args[1] === 'start' || args[1] === 'restart')
          ) {
            await startResident();
            if (
              interruptRestoration &&
              (await fsp.readlink(harness.layout.currentLink)).endsWith(
                a.artifactRecord.artifactId,
              )
            ) {
              interruptRestoration = false;
              throw new Error('interrupted after starting restored A');
            }
          }
          return result;
        },
      );

      // Install A, start the managed drain A -> B while work is BLOCKED.
      await harness.operator.converge();
      let predecessor = await withControl((control) =>
        createCoordinatorAuthority(control).get({ appId: APP_ID }),
      );
      expect(predecessor?.status).toBe(CoordinatorAuthorityStatus.ACTIVE);

      let journal = createSingleNodeStatusActiveJournal(a);
      const kill = () => {
        liveAuthority = null;
        liveOwner = null;
        liveLifecycle = null;
        residentAlive = false;
        harness.state.restartPending = true;
      };
      const dataRoot = '/private/real-service-fields-controller';
      let loseTakeoverReply = false;
      let raceLiveSource = false;
      const reusedId = window === 'quiescent-reused-id';
      let loseHost =
        window === 'retained-closed' ||
        window === 'quiescent-manual' ||
        reusedId;
      const takeover = jest.fn(
        async (
          /** @type {Parameters<typeof takeoverCoordinatorAuthority>[0]} */ input,
        ) => {
          if (loseHost) {
            loseHost = false;
            // The first transaction committed, but the temporary successor
            // has not released. The controller must not infer which leg won.
            await withControl(async (control) =>
              createCoordinatorAuthority(control).takeover({
                appId: APP_ID,
                coordinatorId: input.coordinatorId,
                requestId: input.requestId,
                observedAuthority: /** @type {Record<string, any>} */ (
                  input.inspection
                ).observedAuthority,
                confirmAuthorityReplacement: true,
              }),
            );
            throw new Error('The connection to the local store host failed.');
          }
          return await takeoverCoordinatorAuthority({
            ...input,
            configuration: authorityConfig,
          });
        },
      );
      const runRemoteArgv = jest.fn(
        async (/** @type {Record<string, any>} */ request) => {
          if (request.argv[0] === '/usr/bin/cat') {
            expect(request.argv).toEqual([
              '/usr/bin/cat',
              '--',
              SINGLE_NODE_BOOTSTRAP_IDENTITY_PATH,
            ]);
            return createProcessOutcome({
              stdout: JSON.stringify(a.bootstrapIdentity),
            });
          }
          if (request.argv[2] === 'service') {
            await fsp.writeFile(harness.artifactPath, bytesA);
            currentPair = pairA;
            const observed = await harness.operator.status({
              retainedTransition: request.argv.includes(
                '--retained-transition',
              ),
            });
            return createProcessOutcome({ stdout: JSON.stringify(observed) });
          }
          if (request.argv[3] === 'inspect') {
            const doc = await inspectCoordinatorAuthority({
              appId: APP_ID,
              configuration: authorityConfig,
            });
            return createProcessOutcome({ stdout: JSON.stringify(doc) });
          }
          // Deliver the actual SSH argv to the guest command. A systemd
          // restart may already have a PID but no ownership or session yet.
          if (raceLiveSource) {
            harness.state.active = true;
            harness.state.restartPending = false;
          }
          const json = jest.fn();
          let diagnostic = '';
          const processRef = { exitCode: undefined };
          await createCoordinatorAuthorityCommand({
            allowInspectionStdin: true,
            resolveIdentity: () => ({ appId: APP_ID }),
            withLockedStatus: harness.operator.withLockedStatus,
            readJsonObjectStdin: async () =>
              JSON.parse(request.stdin.toString('utf8')),
            inspectAuthority: async () =>
              await inspectCoordinatorAuthority({
                appId: APP_ID,
                configuration: authorityConfig,
              }),
            takeoverAuthority: takeover,
            output: {
              json,
              failure: (error) => {
                diagnostic = error.message;
              },
            },
            processRef,
          }).parseAsync(request.argv.slice(3), { from: 'user' });
          if (processRef.exitCode)
            return createProcessOutcome({
              exitCode: 1,
              stderr: diagnostic,
            });
          const receipt = json.mock.calls[0][0];
          if (loseTakeoverReply) {
            loseTakeoverReply = false;
            return {
              status: /** @type {const} */ ('ambiguous'),
              exitCode: null,
              signal: null,
              timedOut: true,
              stdout: Buffer.alloc(0),
              stderr: Buffer.alloc(0),
            };
          }
          return createProcessOutcome({ stdout: JSON.stringify(receipt) });
        },
      );
      const executor = createSingleNodeRemoteExecutor({
        readIdentity: async () => a.sshIdentity,
        readHostKey: async () => ({
          address: a.publicIpv4,
          algorithm: 'ssh-ed25519',
          fingerprint: a.hostKeyFingerprint,
        }),
        createTransport: () => ({ runRemoteArgv }),
      });

      let loseRestoreReply = window === 'reopened';
      let beforePause = window === 'before-pause';
      const updateCoordinator = createSingleNodeDeploymentUpdateCoordinator({
        acquireOperationLock: async () => async () => {},
        createJournalStore: () => ({
          read: async () => journal,
          commit: async (/** @type {{next: typeof journal}} */ change) => {
            journal = validateSingleNodeDeploymentJournalSuccessor(
              journal,
              change.next,
            );
            return journal;
          },
        }),
        readSshIdentity: async () => a.sshIdentity,
        prepareDrain: executor.prepareDrain,
        activate: async (/** @type {Record<string, any>} */ request) => {
          if (beforePause) {
            beforePause = false;
            kill();
          }
          const isTarget =
            request.desired.artifact.artifactId === b.artifactRecord.artifactId;
          await fsp.writeFile(harness.artifactPath, isTarget ? bytesB : bytesA);
          currentPair = isTarget ? pairB : pairA;
          const receipt = await harness.operator.update({
            drain: true,
            fromArtifactId: request.drainFromArtifactId,
            drainGuard: request.drainGuard,
          });
          if (receipt.requestStatus !== 'fulfilled') {
            throw new Error(
              `Remote ${receipt.reason ?? receipt.outcome}: ${receipt.blockingWork?.blockerCount ?? 0} nonterminal run(s)`,
            );
          }
          if (loseRestoreReply) {
            loseRestoreReply = false;
            throw new Error('lost restore reply');
          }
          const finalStatus = JSON.parse(
            JSON.stringify(
              await harness.operator.status({ retainedTransition: true }),
            ),
          );
          expect(receipt.drainTransitionId).toBe(
            request.drainGuard.transitionId,
          );
          expect(identifyDrain(finalStatus, request.drainGuard)).toBe(
            isTarget
              ? 'selected'
              : window.startsWith('before')
                ? 'retired'
                : 'reopened',
          );
          validateSingleNodeRemoteServiceStatus(finalStatus, request.desired);
          return activationEvidence(isTarget ? { ...a, ...b } : a);
        },
      });
      const artifactInput = (
        /** @type {typeof a | typeof b} */ release,
        /** @type {Buffer} */ bytes,
      ) => ({
        desired: release.desired,
        revision: release.revision,
        artifactRecord: release.artifactRecord,
        observation: {
          artifactId: release.artifactRecord.artifactId,
          byteDigest: release.artifactRecord.byteDigest,
          size: bytes.byteLength,
        },
        artifactPath: harness.artifactPath,
        dataRoot,
      });
      if (window === 'before-update') kill();
      const early = window.startsWith('before');
      await expect(
        updateCoordinator.update({ ...artifactInput(b, bytesB), drain: true }),
      ).rejects.toThrow(
        early ? /explicitly taken over|start|resident/ : /drain-blocked/,
      );
      const pending = journal;
      expect(pending.release.transition.drainFence.admissionVersion).toBe(0);
      if (window.startsWith('quiescent')) {
        // A previous binary could leave an acquired writer after the stop
        // barrier. A must remain physically selected until inspected recovery.
        blockedWork = false;
        await stopResidentGracefully();
        harness.state.active = false;
        const { transitionId } = pending.release.transition.drainFence;
        const serviceId = createLedgerServiceId({ appId: APP_ID });
        const manualId = createLedgerServiceSessionId();
        const manual = window !== 'quiescent';
        const identity = {
          serviceId,
          sessionId: manualId,
          sessionRoot: harness.layout.sessionPath,
        };
        const sessionEndpoint = getLocalServiceSessionEndpoint(identity);
        const commandEndpoint =
          getLocalServiceSessionOwnerCommandEndpoint(identity);
        // Model a killed writer's unlinked socket and stale socket inode.
        // Neither listener is real; a connect without a PID is still live.
        let fault = '';
        const connections = jest
          .spyOn(net, 'createConnection')
          .mockImplementation((endpoint) => {
            const socket = new net.Socket();
            if (fault === 'timeout') return socket;
            queueMicrotask(() => {
              if (
                (fault === 'session' && endpoint === sessionEndpoint) ||
                (fault === 'command' && endpoint === commandEndpoint)
              ) {
                socket.emit('connect');
                socket.emit('end');
              } else {
                socket.emit(
                  'error',
                  Object.assign(new Error('probe'), {
                    code:
                      fault === 'unknown'
                        ? 'EACCES'
                        : endpoint === sessionEndpoint
                          ? 'ENOENT'
                          : 'ECONNREFUSED',
                  }),
                );
              }
            });
            return socket;
          });
        const legacy = await withControl(async (control) => {
          // Claim just before the stop barrier. The old writer then acquired
          // authority without today's activation CAS and died holding both.
          if (manual)
            await createLedgerServiceOwnership(control).claimOwnership({
              serviceId,
              appId: APP_ID,
              scopeId,
              principalId,
              sessionId: manualId,
              ownerKind: 'manual',
              expected: null,
            });
          await createLocalApplicationActivation(control).markQuiescent({
            appId: APP_ID,
            transitionId,
          });
          return (
            await createCoordinatorAuthority(control).acquire({
              appId: APP_ID,
              coordinatorId:
                window === 'quiescent-manual' || reusedId
                  ? manualId
                  : 'legacy-dead-writer',
              requestId: 'legacy-after-quiescence',
            })
          ).authority;
        });
        const readOwner = async () =>
          await withControl((control) =>
            createLedgerServiceOwnership(control).getOwnership({ serviceId }),
          );
        const retainedOwner = await readOwner();
        if (manual) {
          expect(retainedOwner).toMatchObject({
            sessionId: manualId,
            ownerKind: 'manual',
          });
          for (const mismatch of [
            { scopeId: 'another-root' },
            { principalId: 'another-principal' },
          ])
            await expect(
              absentManualOwner(
                { ...retainedOwner, ...mismatch },
                identity.sessionRoot,
              ),
            ).resolves.toBeNull();
          expect(connections).not.toHaveBeenCalled();
        }
        await expect(
          updateCoordinator.recover(artifactInput(b, bytesB)),
        ).rejects.toThrow(/still holds coordinator authority/);
        expect(journal).toBe(pending);
        expect(
          await harness.operator.status({ retainedTransition: true }),
        ).toMatchObject({
          installation: { activeArtifactId: a.artifactRecord.artifactId },
          activation: {
            phase: 'QUIESCENT',
            selected: { artifactId: a.artifactRecord.artifactId },
          },
          admission: { state: 'CLOSED', drain: { transitionId } },
        });
        await expect(startResident()).rejects.toThrow(/writer acquisition/);
        if (manual) {
          for (fault of ['session', 'command', 'unknown', 'timeout']) {
            await expect(
              executor.inspectCoordinator({ journal, dataRoot }),
            ).rejects.toThrow(/running or starting/);
          }
          fault = '';
          expect(connections).toHaveBeenCalledWith(sessionEndpoint);
          expect(connections).toHaveBeenCalledWith(commandEndpoint);
        }
        const inspection = await executor.inspectCoordinator({
          journal,
          dataRoot,
        });
        expect(inspection.observedAuthority).toEqual(legacy);
        const request = {
          journal,
          dataRoot,
          inspection,
          coordinatorId: reusedId ? manualId : 'recover-stopped',
          requestId: 'recover-after-quiescence',
          confirmAuthorityReplacement: true,
        };
        if (manual) {
          // The controller and service-locked status both saw absence. A
          // listener found by the exclusive store check must still veto it.
          takeover.mockImplementationOnce(async (input) => {
            fault = 'command';
            return await takeoverCoordinatorAuthority({
              ...input,
              configuration: authorityConfig,
            });
          });
          await expect(executor.takeoverCoordinator(request)).rejects.toThrow(
            /exact inspected manual writer/,
          );
          fault = '';
          expect(await readOwner()).toEqual(retainedOwner);
          expect(
            await withControl((control) =>
              createCoordinatorAuthority(control).get({ appId: APP_ID }),
            ),
          ).toEqual(legacy);
          if (window === 'quiescent-mismatched-owner') {
            await expect(executor.takeoverCoordinator(request)).rejects.toThrow(
              /exact inspected manual writer/,
            );
            expect(
              await withControl((control) =>
                createCoordinatorAuthority(control).get({ appId: APP_ID }),
              ),
            ).toEqual(legacy);
            expect(journal).toBe(pending);
            return;
          }
          if (reusedId) {
            // New guests must reject this before any write. Then simulate a
            // previous binary committing that same-ID takeover and dying.
            takeover.mockImplementationOnce(
              async (input) =>
                await takeoverCoordinatorAuthority({
                  ...input,
                  configuration: authorityConfig,
                }),
            );
            await expect(executor.takeoverCoordinator(request)).rejects.toThrow(
              /fresh coordinator ID/,
            );
            expect(
              await executor.inspectCoordinator({ journal, dataRoot }),
            ).toEqual(inspection);
          }
          await expect(executor.takeoverCoordinator(request)).rejects.toThrow(
            /local store host failed/,
          );
          const temporary = await executor.inspectCoordinator({
            journal,
            dataRoot,
          });
          expect(temporary.observedAuthority).toMatchObject({
            status: 'ACTIVE',
            coordinatorId: request.coordinatorId,
            epoch: legacy.epoch + 1,
            acquisitionRequestId: request.requestId,
          });
          // The temporary coordinator is not the absent manual session.
          // Only the original request can finish its release.
          await expect(
            executor.takeoverCoordinator({
              ...request,
              inspection: temporary,
              coordinatorId: 'other',
              requestId: 'other',
            }),
          ).rejects.toThrow(/exact inspected manual writer/);
          expect(
            await executor.inspectCoordinator({ journal, dataRoot }),
          ).toEqual(temporary);
          expect(await readOwner()).toEqual(retainedOwner);
        }
        const receipt = await executor.takeoverCoordinator(request);
        expect(receipt.resultAuthority).toMatchObject({
          status: 'RELEASED',
          epoch: legacy.epoch + 1,
          acquisitionRequestId: request.requestId,
        });
        await expect(
          executor.takeoverCoordinator(request),
        ).resolves.toMatchObject({
          applied: false,
          resultAuthority: receipt.resultAuthority,
        });
        expect(await readOwner()).toEqual(retainedOwner);
        await expect(
          updateCoordinator.recover(artifactInput(b, bytesB)),
        ).resolves.toMatchObject({
          status: 'active',
          artifactId: b.artifactRecord.artifactId,
        });
        expect(journal.release.transition).toBeNull();
        expect(await readOwner()).toMatchObject({
          ownerKind: 'resident',
          generation: (retainedOwner?.generation ?? 0) + 1,
        });
        return;
      }
      if (window === 'reopened' || window === 'retained-closed') {
        await expect(
          updateCoordinator.recover(artifactInput(a, bytesA)),
        ).rejects.toThrow(
          window === 'reopened'
            ? /lost restore reply/
            : /interrupted before reopen/,
        );
        expect(journal).toBe(pending);
      }
      if (failedTarget) {
        // Force the real selection and rollback cycles, including fresh
        // lifecycle and coordinator records for B and the restored A.
        blockedWork = false;
        harness.state.failedArtifactId = b.artifactRecord.artifactId;
        interruptRestoration = window === 'restoring-closed';
        await expect(
          updateCoordinator.recover(artifactInput(b, bytesB)),
        ).rejects.toThrow(
          interruptRestoration
            ? /interrupted after starting restored A/
            : /interrupted before reopen/,
        );
        expect(journal).toBe(pending);
        const restored = await withControl((control) =>
          createCoordinatorAuthority(control).get({ appId: APP_ID }),
        );
        expect(restored?.status).toBe(CoordinatorAuthorityStatus.ACTIVE);
        expect(restored?.epoch).toBe((predecessor?.epoch ?? 0) + 2);
        predecessor = restored;
        harness.state.failedArtifactId = null;
        blockedWork = true;
      }
      const boundary = await harness.operator.status({
        retainedTransition: true,
      });
      expect(boundary.admission.state).toBe(
        window.endsWith('closed') ? 'CLOSED' : 'OPEN',
      );
      if (window === 'restoring-closed') {
        expect(boundary.activation).toMatchObject({
          phase: 'ACTIVATING',
          action: 'update',
          desired: { artifactId: a.artifactRecord.artifactId },
          selected: { artifactId: a.artifactRecord.artifactId },
        });
        expect(boundary.retainedTransition.pending).toBe(
          pending.release.transition.drainFence.transitionId,
        );
      }
      if (window === 'retained-closed' || window === 'restored-closed') {
        expect(boundary.activation).toMatchObject({
          phase: 'ACTIVE',
          lastOutcome: failedTarget ? 'source-restored' : 'source-retained',
        });
        expect(boundary.retainedTransition).toMatchObject({
          pending: null,
          last: pending.release.transition.drainFence.transitionId,
        });
      }
      if (early) expect(boundary.admission.version).toBe(0);
      if (window === 'reopened') {
        expect(boundary.admission.version).toBeGreaterThan(1);
        expect(boundary.drainGeneration.managedClose.transitionId).toBe(
          pending.release.transition.drainFence.transitionId,
        );
      }
      if (!early) {
        await expect(
          executor.inspectCoordinator({ journal, dataRoot }),
        ).rejects.toThrow(/running or starting/);
        await expect(
          executor.takeoverCoordinator({
            journal,
            dataRoot,
            inspection: createCoordinatorAuthorityInspectionDocument(
              APP_ID,
              predecessor,
            ),
            coordinatorId: 'live-eviction-attempt',
            requestId: 'live-eviction-attempt',
            confirmAuthorityReplacement: true,
          }),
        ).rejects.toThrow(/running or starting/);
        await expect(
          executor.execute({
            journal,
            dataRoot,
            argv: ['wharfie', 'status'],
          }),
        ).rejects.toThrow(/healthy active release/);

        // Simulate SIGKILL on A: authority, ownership and READY stay durable,
        // while the session socket disappears and systemd enters auto-restart.
        kill();
      }

      // An ambiguous real host observation (unknown manager UnitPath ->
      // desiredConvergence.disposition === 'unknown') must fail closed.
      harness.state.failUnitPath = true;
      await expect(
        executor.inspectCoordinator({ journal, dataRoot }),
      ).rejects.toThrow(/source of this pending drain/);
      harness.state.failUnitPath = false;

      // Immediately after SIGKILL (stale READY + resident ownership + absent
      // session), real status fields allow inspecting the exact predecessor.
      const inspection = await executor.inspectCoordinator({
        journal,
        dataRoot,
      });
      expect(inspection.observedAuthority).toEqual(predecessor);
      raceLiveSource = true;
      await expect(
        executor.takeoverCoordinator({
          journal,
          dataRoot,
          inspection,
          coordinatorId: 'race',
          requestId: 'race',
          confirmAuthorityReplacement: true,
        }),
      ).rejects.toThrow(/running or starting/);
      expect(takeover).not.toHaveBeenCalled();
      raceLiveSource = false;
      harness.state.restartPending = true;

      if (window !== 'closed' && choice === 'restore') {
        const status = await harness.operator.status({
          retainedTransition: true,
        });
        const guard = {
          ...pending.release.transition.drainFence,
          source: boundary.activation.selected,
          target: {
            artifactId: b.artifactRecord.artifactId,
            revisionId: b.revision.revisionId,
          },
        };
        for (const conflicting of [
          { drainGeneration: null },
          {
            drainGeneration: {
              ...status.drainGeneration,
              recordVersion: status.drainGeneration.recordVersion + 1,
            },
          },
          {
            drainGeneration: {
              ...status.drainGeneration,
              recordVersion: String(status.drainGeneration.recordVersion),
            },
          },
          {
            drainGeneration: {
              ...status.drainGeneration,
              selectionGeneration:
                status.drainGeneration.selectionGeneration + 1,
            },
          },
          {
            admission: {
              ...status.admission,
              version: status.admission.version + 2,
              revisionId: a.revision.revisionId,
            },
            drainGeneration: { ...status.drainGeneration, managedClose: null },
          },
          { admission: { ...status.admission, state: 'CLOSED', drain: null } },
          {
            retainedTransition: {
              ...status.retainedTransition,
              pending: status.retainedTransition.pending
                ? null
                : guard.transitionId,
            },
          },
          { activation: { ...status.activation, selected: guard.target } },
          { activation: { ...status.activation, desired: guard.target } },
          { activation: { ...status.activation, action: 'rollback' } },
          {
            runtime: { ...status.runtime, session: 'active', processId: 4321 },
            systemd: { ...status.systemd, mainPid: 4321 },
          },
          { systemd: { ...status.systemd, mainPid: 123 } },
          { runtime: { ...status.runtime, session: 'manual' } },
        ]) {
          expect(() =>
            validateSingleNodeRemoteDrainSource(
              { ...status, ...conflicting },
              a.desired,
              b.desired,
              guard,
            ),
          ).toThrow();
        }
        expect(() =>
          validateSingleNodeRemoteDrainSource(status, a.desired, b.desired),
        ).toThrow();
        expect(() =>
          validateSingleNodeRemoteDrainSource(status, a.desired, b.desired, {
            ...guard,
            admissionVersion: 1,
          }),
        ).toThrow();
        expect(
          await withControl((control) =>
            createCoordinatorAuthority(control).get({ appId: APP_ID }),
          ),
        ).toEqual(predecessor);
      }

      // Simulate a real failed systemd restart attempt: the new resident writes
      // STARTING, fails coordinator authority acquisition, marks STOPPED, and
      // releases ownership. Real status fields still allow inspection.
      await expect(startResident()).rejects.toThrow(/explicitly taken over/);
      await expect(
        executor.inspectCoordinator({ journal, dataRoot }),
      ).resolves.toEqual(inspection);

      // Lose the first takeover reply; systemd restarts A into a new epoch.
      const takeoverInput = {
        journal,
        dataRoot,
        inspection,
        coordinatorId: 'operator-recovery',
        requestId: 'operator-recovery-req',
        confirmAuthorityReplacement: true,
      };
      if (loseHost) {
        await expect(
          executor.takeoverCoordinator(takeoverInput),
        ).rejects.toThrow(
          /local store host failed.*Retain the inspection and request IDs/,
        );
        expect(takeover).toHaveBeenCalledTimes(1);
        expect(takeover.mock.calls[0][0].access).toBe('exclusive');
        expect(journal).toBe(pending);
        await expect(
          executor.inspectCoordinator({ journal, dataRoot }),
        ).resolves.toMatchObject({
          observedAuthority: {
            coordinatorId: takeoverInput.coordinatorId,
            status: 'ACTIVE',
            acquisitionRequestId: takeoverInput.requestId,
          },
        });
        // Losing the first leg does not authorize completing a write through
        // a restarting worker. Only a full replay may run with a live PID.
        raceLiveSource = true;
        await expect(
          executor.takeoverCoordinator(takeoverInput),
        ).rejects.toThrow(/read-only/);
        expect(takeover.mock.calls.at(-1)?.[0].access).toBe('replay');
        expect(
          (
            await withControl((control) =>
              createCoordinatorAuthority(control).get({ appId: APP_ID }),
            )
          )?.status,
        ).toBe('ACTIVE');
        raceLiveSource = false;
        harness.state.restartPending = true;
      }
      loseTakeoverReply = true;
      await expect(executor.takeoverCoordinator(takeoverInput)).rejects.toThrow(
        /retry the same inspection and request IDs/i,
      );
      const released = await withControl((control) =>
        createCoordinatorAuthority(control).get({ appId: APP_ID }),
      );
      expect(released?.status).toBe(CoordinatorAuthorityStatus.RELEASED);

      await startResident();
      const restarted = await withControl((control) =>
        createCoordinatorAuthority(control).get({ appId: APP_ID }),
      );
      expect(restarted?.epoch).toBe((predecessor?.epoch ?? 0) + 2);

      // Exact replay succeeds against real live status without fencing A's
      // restarted authority; fresh inspect/takeover refuse the live source.
      await expect(
        executor.takeoverCoordinator(takeoverInput),
      ).resolves.toMatchObject({
        applied: false,
        observedAuthority: predecessor,
        resultAuthority: released,
      });
      expect(takeover.mock.calls.at(-1)?.[0].access).toBe('replay');
      await expect(
        withControl((control) =>
          createCoordinatorAuthority(control).get({ appId: APP_ID }),
        ),
      ).resolves.toEqual(restarted);
      await expect(
        executor.inspectCoordinator({ journal, dataRoot }),
      ).rejects.toThrow(/running or starting/);

      // Controller recovery runs through the real service operator and settles
      // the journal using real service status verification.
      if (choice === 'restore') {
        await expect(
          updateCoordinator.recover(artifactInput(a, bytesA)),
        ).resolves.toMatchObject({
          status: 'active',
          artifactId: a.artifactRecord.artifactId,
        });
        expect(journal.release.transition).toBeNull();
        expect(journal.release.current.desired.artifact.artifactId).toBe(
          a.artifactRecord.artifactId,
        );
        await expect(
          harness.operator.status({ retainedTransition: true }),
        ).resolves.toMatchObject({
          health: 'healthy',
          admission: {
            state: 'OPEN',
            revisionId: early ? null : a.revision.revisionId,
          },
        });
        await fsp.writeFile(harness.artifactPath, bytesB);
        currentPair = pairB;
        await expect(
          harness.operator.update({
            drain: true,
            fromArtifactId: a.artifactRecord.artifactId,
            drainGuard: {
              ...pending.release.transition.drainFence,
              source: boundary.activation.selected,
              target: {
                artifactId: b.artifactRecord.artifactId,
                revisionId: b.revision.revisionId,
              },
            },
          }),
        ).rejects.toThrow(/stale/i);
        return;
      }

      // Blocked work still prevents B from switching until it settles.
      if (window === 'retained-closed' || failedTarget) {
        // First finish the interrupted source retention. Continuing from
        // B requires another explicit invocation and a newly journaled CAS.
        await expect(
          updateCoordinator.recover(artifactInput(b, bytesB)),
        ).rejects.toThrow(
          failedTarget ? /Remote source-restored/ : /Remote source-retained/,
        );
        expect(journal).toBe(pending);
        expect(
          (await harness.operator.status({ retainedTransition: true }))
            .admission.state,
        ).toBe('OPEN');
      }
      await expect(
        updateCoordinator.recover(artifactInput(b, bytesB)),
      ).rejects.toThrow(/drain-blocked/);
      expect(journal.release.transition?.drain).toBe(true);

      blockedWork = false;
      await expect(
        updateCoordinator.recover(artifactInput(b, bytesB)),
      ).resolves.toMatchObject({
        status: 'active',
        artifactId: b.artifactRecord.artifactId,
      });
      expect(journal.release.transition).toBeNull();
      expect(journal.release.current.desired.artifact.artifactId).toBe(
        b.artifactRecord.artifactId,
      );
      expect(journal.release.rollback.desired.artifact.artifactId).toBe(
        a.artifactRecord.artifactId,
      );
      await expect(
        harness.operator.status({ retainedTransition: true }),
      ).resolves.toMatchObject({
        health: 'healthy',
        admission: { state: 'OPEN', revisionId: b.revision.revisionId },
      });
    },
    30_000,
  );

  it('permits only the staged service update during a manual handoff and keeps admission closed', async () => {
    const pairA = createDrainPair('manual-a');
    const pairB = createDrainPair('manual-b');
    const pairsByRevision = new Map([
      [pairA.runtime.revisionId, pairA],
      [pairB.runtime.revisionId, pairB],
    ]);
    let currentPair = pairA;
    const harness = await createHarness({
      readEmbeddedRevisionRuntimePair: async () => currentPair,
    });
    const installed = await harness.operator.install();

    const db = await harness.controlDBClient('lmdb', {
      path: harness.layout.controlPath,
    });
    try {
      await applyLocalAdmission(
        harness,
        pairsByRevision,
        { db, tableName: harness.layout.executionLedgerTable },
        {
          action: 'pause',
          appId: APP_ID,
          revisionId: pairA.runtime.revisionId,
          expectedVersion: 0,
        },
        installed.activeArtifactId,
      );
    } finally {
      await db.close?.();
    }

    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'degraded',
      desiredConvergence: { disposition: 'conflict', basis: null },
    });
    harness.calls.length = 0;
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    currentPair = pairB;

    await expect(harness.operator.converge()).rejects.toThrow(
      /independent admission pause/i,
    );
    await expect(harness.operator.install()).rejects.toThrow(
      /independent admission pause/i,
    );
    await expect(harness.operator.update({ drain: true })).rejects.toThrow(
      /independent admission pause/i,
    );
    await expect(
      harness.operator.update({
        drain: true,
        fromArtifactId: installed.activeArtifactId,
      }),
    ).resolves.toMatchObject({
      requestStatus: 'refused',
      outcome: 'source-retained',
      reason: 'independent-pause',
      admission: { state: 'CLOSED', version: 1 },
      activeArtifactId: installed.activeArtifactId,
    });
    await expect(harness.operator.recover()).rejects.toThrow(
      /independent admission pause/i,
    );
    await expect(harness.operator.uninstall()).rejects.toThrow(
      /independent admission pause/i,
    );
    await expect(harness.operator.prune()).rejects.toMatchObject({
      code: 'systemd-user-service-prune-recovery-required',
    });
    expect(
      harness.calls.some((/** @type {{args:string[]}} */ call) =>
        ['stop', 'start', 'restart'].includes(call.args[1]),
      ),
    ).toBe(false);
    // Basic process lifecycle stays available under a manual pause so the
    // operator can still restart the paused resident and run admission resume.
    await expect(harness.operator.restart()).resolves.toMatchObject({
      outcome: 'restarted',
    });
    await expect(readActivationRecord(harness)).resolves.toMatchObject({
      phase: 'ACTIVE',
      selected: {
        artifactId: installed.activeArtifactId,
        revisionId: pairA.runtime.revisionId,
      },
    });
    await expect(harness.operator.update()).resolves.toMatchObject({
      requestStatus: 'fulfilled',
      activeRevisionId: pairB.runtime.revisionId,
    });
    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'degraded',
      desiredConvergence: { disposition: 'conflict' },
    });
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v3');
    currentPair = createDrainPair('manual-c');
    await expect(harness.operator.update()).rejects.toThrow(
      /independent admission pause/i,
    );
  });

  it('recovers a failed source with reset-failed and reprojects an uninstalled pinned source during service update --drain', async () => {
    const pairA = createDrainPair('recover-a');
    const pairB = createDrainPair('recover-b');
    const pairC = createDrainPair('recover-c');
    const pairsByRevision = new Map([
      [pairA.runtime.revisionId, pairA],
      [pairB.runtime.revisionId, pairB],
      [pairC.runtime.revisionId, pairC],
    ]);
    let currentPair = pairA;
    const harness = await createHarness({
      readEmbeddedRevisionRuntimePair: async () => currentPair,
      sendResidentAdmissionChange: async (
        control,
        _sessionRoot,
        request,
        artifactId,
      ) =>
        await applyLocalAdmission(
          harness,
          pairsByRevision,
          control,
          request,
          artifactId,
        ),
    });
    await harness.operator.install();
    harness.state.systemdMode = 'failed';
    harness.calls.length = 0;

    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    const targetB = await inspectArtifactBytes(harness.artifactPath);
    currentPair = pairB;
    await expect(
      harness.operator.update({ drain: true }),
    ).resolves.toMatchObject({
      action: 'update',
      requestStatus: 'fulfilled',
      outcome: 'target-active',
      activeArtifactId: targetB.artifactId,
      activeRevisionId: pairB.runtime.revisionId,
      admission: { state: 'OPEN' },
    });
    expect(
      harness.calls.some(
        (/** @type {{args:string[]}} */ call) =>
          call.args[1] === 'reset-failed',
      ),
    ).toBe(true);

    // Uninstall the pinned service B, then drain directly from C.
    await expect(harness.operator.uninstall()).resolves.toMatchObject({
      outcome: 'uninstalled',
    });
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v3');
    const targetC = await inspectArtifactBytes(harness.artifactPath);
    currentPair = pairC;
    await expect(harness.operator.install()).rejects.toThrow(
      /Admission is pinned/,
    );
    await expect(
      harness.operator.update({ drain: true }),
    ).resolves.toMatchObject({
      action: 'update',
      requestStatus: 'fulfilled',
      outcome: 'target-active',
      activeArtifactId: targetC.artifactId,
      activeRevisionId: pairC.runtime.revisionId,
      rollbackArtifactId: targetB.artifactId,
      admission: { state: 'OPEN' },
    });
  });

  it('refuses an update while durable source work remains nonterminal', async () => {
    let blocked = false;
    const harness = await createHarness({
      listRuns: async () => ({
        items: blocked
          ? [
              {
                runId: 'running-work',
                appId: APP_ID,
                revisionId: REVISION_ID,
                kind: 'workflow',
                status: 'RUNNING',
                version: 1,
                lastSequence: 1,
                createdAt: 1,
                updatedAt: 1,
              },
            ]
          : [],
      }),
    });
    const source = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.install();
    blocked = true;
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');

    await expect(harness.operator.update()).resolves.toMatchObject({
      action: 'update',
      requestStatus: 'refused',
      outcome: 'source-retained',
      health: 'healthy',
      activeArtifactId: source.artifactId,
      reason: 'durable-work',
      blockingWork: {
        blockerCount: 1,
        blockers: [{ runId: 'running-work', status: 'RUNNING' }],
      },
    });
  });

  it('restores the exact source after a definitive target service failure', async () => {
    const harness = await createHarness();
    const source = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.install();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    const target = await inspectArtifactBytes(harness.artifactPath);
    harness.state.failedArtifactId = target.artifactId;

    await expect(harness.operator.update()).resolves.toMatchObject({
      action: 'update',
      requestStatus: 'failed',
      outcome: 'source-restored',
      health: 'healthy',
      activeArtifactId: source.artifactId,
      activeRevisionId: REVISION_ID,
    });
    await expect(fsp.readlink(harness.layout.currentLink)).resolves.toBe(
      path.join('releases', source.artifactId),
    );
  });

  it('restores the source when the target exits cleanly instead of remaining ACTIVATING', async () => {
    const harness = await createHarness();
    const source = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.install();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    const target = await inspectArtifactBytes(harness.artifactPath);
    harness.state.cleanExitArtifactId = target.artifactId;

    await expect(harness.operator.update()).resolves.toMatchObject({
      action: 'update',
      requestStatus: 'failed',
      outcome: 'source-restored',
      health: 'healthy',
      activeArtifactId: source.artifactId,
    });
    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'healthy',
      activation: {
        phase: 'ACTIVE',
        selected: { artifactId: source.artifactId },
      },
    });
  });

  it('marks a lost start response as recovery-required and recovers without a new update', async () => {
    const harness = await createHarness();
    await harness.operator.install();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    const target = await inspectArtifactBytes(harness.artifactPath);
    harness.state.failStartResponseOnce = true;

    await expect(harness.operator.update()).rejects.toMatchObject({
      code: 'systemd-user-service-activation-recovery-required',
      remediation: 'Run service recover before retrying activation.',
    });
    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'degraded',
      activation: { phase: 'ACTIVATING', action: 'update' },
      desiredConvergence: {
        desired: {
          artifactId: target.artifactId,
          revisionId: REVISION_ID,
        },
        disposition: 'authorized',
        basis: 'durable-change',
      },
    });
    await expect(harness.operator.recover()).resolves.toMatchObject({
      action: 'recover',
      requestStatus: 'fulfilled',
      activeArtifactId: target.artifactId,
    });
  });

  it('authorizes exact-target convergence through durable source restoration', async () => {
    const harness = await createHarness();
    const source = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.install();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    const target = await inspectArtifactBytes(harness.artifactPath);
    harness.state.failStartResponseOnce = true;
    await expect(harness.operator.update()).rejects.toMatchObject({
      code: 'systemd-user-service-activation-recovery-required',
    });
    await beginActivationSourceRestore(harness);

    await expect(harness.operator.status()).resolves.toMatchObject({
      activation: {
        phase: 'QUIESCING',
        action: 'update',
        desired: {
          artifactId: source.artifactId,
          revisionId: REVISION_ID,
        },
        selected: {
          artifactId: target.artifactId,
          revisionId: REVISION_ID,
        },
      },
      desiredConvergence: {
        desired: {
          artifactId: target.artifactId,
          revisionId: REVISION_ID,
        },
        disposition: 'authorized',
        basis: 'durable-change',
      },
    });
    await expect(harness.operator.converge()).resolves.toMatchObject({
      action: 'converge',
      requestStatus: 'fulfilled',
      outcome: 'target-active',
      activeArtifactId: target.artifactId,
      rollbackArtifactId: source.artifactId,
    });
  });

  it('rejects a foreign uninstalled tombstone during source restoration', async () => {
    const harness = await createHarness();
    await harness.operator.install();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    harness.state.failStartResponseOnce = true;
    await expect(harness.operator.update()).rejects.toMatchObject({
      code: 'systemd-user-service-activation-recovery-required',
    });
    await beginActivationSourceRestore(harness);
    const tombstone = JSON.parse(
      await fsp.readFile(harness.layout.installationPath, 'utf8'),
    );
    tombstone.state = 'uninstalled';
    tombstone.current.revisionId = `wrv1_${Buffer.alloc(32, 6).toString('base64url')}`;
    await fsp.writeFile(
      harness.layout.installationPath,
      `${JSON.stringify(tombstone, null, 2)}\n`,
    );

    await expect(harness.operator.status()).resolves.toMatchObject({
      activation: {
        phase: 'QUIESCING',
        action: 'update',
      },
      desiredConvergence: {
        disposition: 'conflict',
        basis: null,
      },
    });
  });

  it('recovers a selector/receipt crash boundary under the durable phase', async () => {
    const harness = await createHarness();
    await harness.operator.install();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    const target = await inspectArtifactBytes(harness.artifactPath);
    harness.state.failDaemonReloadOnce = true;

    await expect(harness.operator.update()).rejects.toThrow(
      /daemon reload interrupted/,
    );
    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'degraded',
      activation: {
        phase: 'QUIESCENT',
        action: 'update',
      },
      desiredConvergence: {
        desired: {
          artifactId: target.artifactId,
          revisionId: REVISION_ID,
        },
        disposition: 'authorized',
        basis: 'durable-change',
      },
    });
    await expect(harness.operator.recover()).resolves.toMatchObject({
      action: 'recover',
      requestStatus: 'fulfilled',
      outcome: 'target-active',
      health: 'healthy',
      activeArtifactId: target.artifactId,
    });
  });

  it('rejects a foreign uninstalled tombstone during durable update', async () => {
    const harness = await createHarness();
    await harness.operator.install();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    harness.state.failDaemonReloadOnce = true;
    await expect(harness.operator.update()).rejects.toThrow(
      /daemon reload interrupted/,
    );
    const tombstone = JSON.parse(
      await fsp.readFile(harness.layout.installationPath, 'utf8'),
    );
    tombstone.state = 'uninstalled';
    tombstone.current.revisionId = `wrv1_${Buffer.alloc(32, 7).toString('base64url')}`;
    await fsp.writeFile(
      harness.layout.installationPath,
      `${JSON.stringify(tombstone, null, 2)}\n`,
    );

    await expect(harness.operator.status()).resolves.toMatchObject({
      activation: {
        phase: 'QUIESCENT',
        action: 'update',
      },
      desiredConvergence: {
        disposition: 'conflict',
        basis: null,
      },
    });
  });

  it('verifies authorized uninstalled tombstone metadata during durable update', async () => {
    const harness = await createHarness();
    await harness.operator.install();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    harness.state.failDaemonReloadOnce = true;
    await expect(harness.operator.update()).rejects.toThrow(
      /daemon reload interrupted/,
    );
    const tombstone = JSON.parse(
      await fsp.readFile(harness.layout.installationPath, 'utf8'),
    );
    tombstone.state = 'uninstalled';
    tombstone.current.size += 1;
    await fsp.writeFile(
      harness.layout.installationPath,
      `${JSON.stringify(tombstone, null, 2)}\n`,
    );

    await expect(harness.operator.status()).resolves.toMatchObject({
      activation: {
        phase: 'QUIESCENT',
        action: 'update',
      },
      desiredConvergence: {
        disposition: 'conflict',
        basis: null,
      },
    });
  });

  it('reports QUIESCING as degraded and refuses a concurrent manual stop', async () => {
    let interruptQuiescence = false;
    const harness = await createHarness({
      listRuns: async () => {
        if (interruptQuiescence) {
          throw new Error('quiescence observation interrupted');
        }
        return { items: [] };
      },
    });
    await harness.operator.install();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    interruptQuiescence = true;

    await expect(harness.operator.update()).rejects.toMatchObject({
      code: 'systemd-user-service-activation-recovery-required',
    });
    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'degraded',
      integrity: { status: 'verified' },
      activation: { phase: 'QUIESCING', action: 'update' },
      desiredConvergence: {
        disposition: 'authorized',
        basis: 'durable-change',
      },
    });
    harness.calls.length = 0;
    await expect(harness.operator.stop()).rejects.toMatchObject({
      code: 'systemd-user-service-activation-recovery-required',
      remediation: 'Run service recover before retrying activation.',
    });
    expect(harness.state.active).toBe(true);
    expect(harness.calls).not.toEqual(
      expect.arrayContaining([
        {
          command: 'systemctl',
          args: ['--user', 'stop', harness.layout.unitName],
        },
      ]),
    );
    interruptQuiescence = false;
    await expect(harness.operator.recover()).resolves.toMatchObject({
      outcome: 'target-active',
    });
  });

  it('refuses uninstall while durable activation convergence is in flight', async () => {
    const harness = await createHarness();
    await harness.operator.install();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    harness.state.failDaemonReloadOnce = true;
    await expect(harness.operator.update()).rejects.toThrow(
      /daemon reload interrupted/,
    );

    await expect(harness.operator.uninstall()).rejects.toThrow(
      /activation is in flight.*recover/,
    );
    await expect(fsp.stat(harness.layout.unitPath)).resolves.toBeDefined();
    await expect(harness.operator.recover()).resolves.toMatchObject({
      outcome: 'target-active',
    });
  });

  it('fails closed when old physical wiring has no activation record', async () => {
    const harness = await createHarness();
    await harness.operator.install();
    await eraseActivationRecord(harness);

    await expect(harness.operator.status()).resolves.toMatchObject({
      activation: null,
      integrity: { status: 'invalid' },
      health: 'degraded',
      wiring: { state: 'managed' },
      desiredConvergence: {
        disposition: 'conflict',
        basis: null,
      },
    });
    await expect(harness.operator.install()).rejects.toThrow(
      /activation is missing while an installation receipt exists/,
    );
    await expect(harness.operator.start()).rejects.toThrow(
      /not backed by the exact required durable activation state/,
    );
  });

  it('refuses service management outside packaged app storage context', async () => {
    const harness = await createHarness({ packagedStorage: false });

    await expect(harness.operator.install()).rejects.toThrow(
      /requires packaged app storage context/,
    );
    expect(harness.calls).toEqual([]);
  });

  it('refuses an explicit path that would split foreground and resident ledgers', async () => {
    const harness = await createHarness({
      environment: { WHARFIE_CONTROL_PATH: '/tmp/redirected-control' },
    });

    await expect(harness.operator.install()).rejects.toThrow(
      /Legacy Wharfie storage overrides.*WHARFIE_CONTROL_PATH/,
    );
    expect(harness.calls).toEqual([]);
  });

  it('keeps the complete service lifecycle under a custom packaged data root', async () => {
    const customParent = await fsp.mkdtemp(
      path.join(SERVICE_TEST_TMPDIR, 'wharfie-custom-packaged-root-'),
    );
    roots.push(customParent);
    const customDataRoot = path.join(customParent, 'durable');
    const harness = await createHarness({
      packagedDataRoot: customDataRoot,
      environment: { WHARFIE_DATA_ROOT: customDataRoot },
    });

    expect(harness.layout.dataRoot).toBe(customDataRoot);
    for (const storagePath of [
      harness.layout.serviceRoot,
      harness.layout.stateRoot,
      harness.layout.controlPath,
      harness.layout.payloadPath,
      harness.layout.applicationStatePath,
      harness.layout.sessionPath,
      harness.layout.releasesRoot,
      harness.layout.installationPath,
    ]) {
      expect(storagePath.startsWith(`${customDataRoot}${path.sep}`)).toBe(true);
    }

    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'absent',
    });
    await expect(harness.operator.install()).resolves.toMatchObject({
      health: 'healthy',
    });
    await expect(harness.operator.converge()).resolves.toMatchObject({
      health: 'healthy',
    });
    await expect(harness.operator.restart()).resolves.toMatchObject({
      health: 'healthy',
    });
    await expect(
      fsp.readFile(harness.layout.unitPath, 'utf8'),
    ).resolves.toContain(`Environment="WHARFIE_DATA_ROOT=${customDataRoot}"`);

    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    await expect(harness.operator.update()).resolves.toMatchObject({
      health: 'healthy',
    });
    await expect(harness.operator.prune()).resolves.toMatchObject({
      outcome: 'nothing-to-prune',
    });
    await expect(harness.operator.rollback()).resolves.toMatchObject({
      health: 'healthy',
    });
    await expect(harness.operator.recover()).resolves.toMatchObject({
      health: 'healthy',
    });

    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v1');
    await expect(harness.operator.uninstall()).resolves.toMatchObject({
      health: 'absent',
    });
    // Await directly so failures retain their underlying filesystem cause.
    const purged = await harness.operator.purge({ confirmation: APP_ID });
    expect(purged).toMatchObject({
      outcome: 'purged',
    });
    await expect(fsp.stat(harness.layout.serviceRoot)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('accepts an explicit service data root only when it agrees with packaged storage', async () => {
    const agreeing = await createHarness({ useExplicitDataRoot: true });
    await expect(agreeing.operator.status()).resolves.toMatchObject({
      health: 'absent',
    });

    const conflictParent = await fsp.mkdtemp(
      path.join(SERVICE_TEST_TMPDIR, 'wharfie-conflicting-packaged-root-'),
    );
    roots.push(conflictParent);
    const conflictingDataRoot = path.join(conflictParent, 'must-not-exist');
    const conflicting = await createHarness({
      operatorDataRoot: conflictingDataRoot,
    });
    await expect(conflicting.operator.install()).rejects.toThrow(
      /Explicit systemd user-service dataRoot disagrees with active packaged storage authority/,
    );
    expect(conflicting.calls).toEqual([]);
    await expect(
      fsp.stat(conflicting.layout.serviceRoot),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fsp.stat(conflictingDataRoot)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('is idempotent for the same verified release', async () => {
    const harness = await createHarness();
    await harness.operator.install();

    await expect(harness.operator.install()).resolves.toMatchObject({
      outcome: 'target-active',
      health: 'healthy',
    });
  });

  it('proves the exact durable current and rollback pair on fast reinstall', async () => {
    const harness = await createHarness();
    const source = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.install();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    const target = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.update();
    const activationBefore = await readActivationRecord(harness);
    const receiptBefore = await fsp.readFile(
      harness.layout.installationPath,
      'utf8',
    );
    harness.calls.length = 0;

    await expect(harness.operator.install()).resolves.toMatchObject({
      outcome: 'target-active',
      health: 'healthy',
      activeArtifactId: target.artifactId,
      rollbackArtifactId: source.artifactId,
    });
    await expect(readActivationRecord(harness)).resolves.toEqual(
      activationBefore,
    );
    await expect(
      fsp.readFile(harness.layout.installationPath, 'utf8'),
    ).resolves.toBe(receiptBefore);
    expect(
      harness.calls.filter(
        (/** @type {{command: string, args: string[]}} */ call) =>
          call.command === 'systemctl' &&
          ['stop', 'daemon-reload', 'enable', 'start'].includes(call.args[1]),
      ),
    ).toEqual([]);
  });

  it('rejects a mismatched previous receipt before stopping fast reinstall', async () => {
    const harness = await createHarness();
    await harness.operator.install();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    await harness.operator.update();
    const installation = JSON.parse(
      await fsp.readFile(harness.layout.installationPath, 'utf8'),
    );
    installation.previous = null;
    await fsp.writeFile(
      harness.layout.installationPath,
      `${JSON.stringify(installation, null, 2)}\n`,
    );
    harness.calls.length = 0;

    await expect(harness.operator.install()).rejects.toThrow(
      /receipt is outside durable activation repair authority/,
    );
    expect(harness.state.active).toBe(true);
    expect(harness.calls).not.toEqual(
      expect.arrayContaining([
        {
          command: 'systemctl',
          args: ['--user', 'stop', harness.layout.unitName],
        },
      ]),
    );
  });

  it('does not stop a healthy service before rejecting an unauthorized receipt', async () => {
    const harness = await createHarness();
    await harness.operator.install();
    await fsp.writeFile(harness.layout.installationPath, '{invalid-json');
    harness.calls.length = 0;

    await expect(harness.operator.install()).rejects.toThrow();
    expect(harness.state.active).toBe(true);
    expect(harness.calls).not.toEqual(
      expect.arrayContaining([
        {
          command: 'systemctl',
          args: ['--user', 'stop', harness.layout.unitName],
        },
      ]),
    );
  });

  it('reconciles a published release that predates its interrupted installation receipt', async () => {
    const harness = await createHarness();
    await harness.operator.install();
    harness.state.active = false;
    harness.state.enabled = false;
    harness.state.now = 200;
    await fsp.unlink(harness.layout.installationPath);

    await expect(harness.operator.install()).resolves.toMatchObject({
      outcome: 'target-active',
      health: 'healthy',
    });
    const installation = JSON.parse(
      await fsp.readFile(harness.layout.installationPath, 'utf8'),
    );
    expect(installation).toMatchObject({
      installedAt: 100,
      updatedAt: 200,
      current: { installedAt: 100 },
    });
  });

  it('reports and removes active managed wiring orphaned by a missing receipt', async () => {
    const harness = await createHarness();
    const installed = await harness.operator.install();
    const retainedRelease = path.join(
      harness.layout.releasesRoot,
      installed.activeArtifactId,
      'app',
    );
    const retainedState = path.join(harness.layout.stateRoot, 'orphan-marker');
    await fsp.writeFile(retainedState, 'durable');
    await fsp.unlink(harness.layout.installationPath);

    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'degraded',
      installation: { state: 'absent' },
      systemd: { activeState: 'active', fragmentPath: harness.layout.unitPath },
      runtime: {
        status: 'READY',
        artifactId: installed.activeArtifactId,
        session: 'active',
        processId: 4321,
      },
      wiring: {
        state: 'orphaned',
        unitFile: 'managed',
        effectiveUnit: 'managed',
        cleanupPending: false,
      },
    });

    await expect(harness.operator.uninstall()).resolves.toMatchObject({
      action: 'uninstall',
      outcome: 'orphan-reconciled',
      health: 'absent',
    });
    await expect(fsp.readFile(retainedRelease, 'utf8')).resolves.toBe(
      'packaged-artifact-v1',
    );
    await expect(fsp.readFile(retainedState, 'utf8')).resolves.toBe('durable');
    await expect(fsp.stat(harness.layout.unitPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(fsp.lstat(harness.layout.currentLink)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'absent',
      installation: {
        state: 'uninstalled',
        lastArtifactId: installed.activeArtifactId,
      },
      systemd: { loadState: 'not-found' },
      wiring: {
        state: 'absent',
        unitFile: 'absent',
        effectiveUnit: 'absent',
        cleanupPending: false,
      },
    });
  });

  it('repairs exact stale cached wiring for an ACTIVE selection', async () => {
    const harness = await createHarness({
      retainActiveWhenUnitMissingOnReload: true,
    });
    await harness.operator.install();
    await fsp.unlink(harness.layout.installationPath);
    await fsp.unlink(harness.layout.unitPath);
    harness.state.needDaemonReload = true;
    harness.calls.length = 0;

    await expect(harness.operator.status()).resolves.toMatchObject({
      systemd: { needDaemonReload: true },
      desiredConvergence: {
        disposition: 'authorized',
        basis: 'durable-active',
      },
    });
    expect(
      harness.calls.filter(
        (/** @type {{command: string, args: string[]}} */ call) =>
          call.command === 'systemctl' &&
          ['daemon-reload', 'enable', 'start', 'stop'].includes(call.args[1]),
      ),
    ).toEqual([]);
    harness.calls.length = 0;

    await expect(harness.operator.converge()).resolves.toMatchObject({
      outcome: 'target-active',
      health: 'healthy',
    });
    expect(harness.calls).toEqual(
      expect.arrayContaining([
        { command: 'systemctl', args: ['--user', 'daemon-reload'] },
      ]),
    );
    expect(harness.state.active).toBe(true);
  });

  it('reports and removes a verified selector left without unit wiring or a receipt', async () => {
    const harness = await createHarness();
    const installed = await harness.operator.install();
    await fsp.unlink(harness.layout.installationPath);
    await fsp.unlink(harness.layout.unitPath);
    await harness.execute('systemctl', ['--user', 'daemon-reload']);

    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'degraded',
      installation: { state: 'absent' },
      systemd: { loadState: 'not-found' },
      wiring: {
        state: 'orphaned',
        unitFile: 'absent',
        selection: 'managed',
        effectiveUnit: 'absent',
        cleanupPending: false,
      },
    });
    await expect(harness.operator.uninstall()).resolves.toMatchObject({
      outcome: 'orphan-reconciled',
      health: 'absent',
    });
    await expect(fsp.lstat(harness.layout.currentLink)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(
      fsp.readFile(harness.layout.installationPath, 'utf8'),
    ).resolves.toContain(installed.activeArtifactId);
  });

  it('refuses identity-less orphan cleanup when durable app state remains', async () => {
    const harness = await createHarness();
    await harness.operator.install();
    const retainedState = path.join(
      harness.layout.stateRoot,
      'identity-required',
    );
    await fsp.writeFile(retainedState, 'durable');
    await fsp.unlink(harness.layout.installationPath);
    await fsp.unlink(harness.layout.currentLink);
    harness.calls.length = 0;

    await expect(harness.operator.uninstall()).rejects.toThrow(
      /durable application state exists without a verified release identity/i,
    );
    await expect(fsp.readFile(retainedState, 'utf8')).resolves.toBe('durable');
    await expect(fsp.stat(harness.layout.unitPath)).resolves.toBeDefined();
    expect(harness.calls).not.toEqual(
      expect.arrayContaining([
        {
          command: 'systemctl',
          args: ['--user', 'disable', '--now', harness.layout.unitName],
        },
      ]),
    );
  });

  it('removes identity-less exact unit wiring when no managed state exists', async () => {
    const harness = await createHarness();
    const staleMarkerTemp = path.join(
      harness.layout.serviceRoot,
      '..uninstalling.json.00000000-0000-4000-8000-000000000000.tmp',
    );
    await fsp.mkdir(harness.layout.serviceRoot, {
      recursive: true,
      mode: 0o700,
    });
    await fsp.writeFile(staleMarkerTemp, '{', { mode: 0o600 });
    await fsp.mkdir(path.dirname(harness.layout.unitPath), {
      recursive: true,
      mode: 0o700,
    });
    await fsp.writeFile(
      harness.layout.unitPath,
      createSystemdUserServiceUnit({ layout: harness.layout }),
      { mode: 0o600 },
    );
    await harness.execute('systemctl', ['--user', 'daemon-reload']);
    harness.state.active = true;
    harness.state.enabled = true;

    await expect(harness.operator.uninstall()).resolves.toMatchObject({
      outcome: 'orphan-reconciled',
      health: 'absent',
    });
    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'absent',
      installation: { state: 'absent' },
      wiring: {
        state: 'absent',
        unitFile: 'absent',
        selection: 'absent',
        effectiveUnit: 'absent',
      },
    });
    await expect(fsp.stat(staleMarkerTemp)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('rejects a tampered immutable release on idempotent install', async () => {
    const harness = await createHarness();
    const installed = await harness.operator.install();
    const installedPath = path.join(
      harness.layout.releasesRoot,
      installed.activeArtifactId,
      'app',
    );
    await fsp.chmod(installedPath, 0o700);
    await fsp.writeFile(installedPath, 'tampered');

    await expect(harness.operator.status()).resolves.toMatchObject({
      desiredConvergence: {
        disposition: 'conflict',
        basis: null,
      },
    });
    await expect(harness.operator.install()).rejects.toThrow(
      /bytes failed verification/,
    );
  });

  it('rejects a selected release whose target identity was changed', async () => {
    const harness = await createHarness();
    const installed = await harness.operator.install();
    const releasePath = path.join(
      harness.layout.releasesRoot,
      installed.activeArtifactId,
      'release.json',
    );
    const release = JSON.parse(await fsp.readFile(releasePath, 'utf8'));
    release.target.architecture = 'arm64';
    await fsp.chmod(releasePath, 0o600);
    await fsp.writeFile(releasePath, `${JSON.stringify(release, null, 2)}\n`);
    await fsp.unlink(harness.layout.installationPath);

    await expect(harness.operator.status()).resolves.toMatchObject({
      desiredConvergence: {
        disposition: 'conflict',
        basis: null,
      },
    });
    await expect(harness.operator.install()).rejects.toThrow(
      /immutable release disagrees with its reference/,
    );
  });

  it('refuses install without lingering before materializing service state', async () => {
    const harness = await createHarness({ linger: false });

    await expect(harness.operator.install()).rejects.toThrow(
      /lingering is required/,
    );
    await expect(fsp.stat(harness.layout.serviceRoot)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('proves the user manager is reachable before materializing service state', async () => {
    const harness = await createHarness();
    harness.state.failUnitPath = true;

    await expect(harness.operator.install()).rejects.toThrow(
      /user manager unavailable/,
    );
    await expect(fsp.stat(harness.layout.serviceRoot)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('preserves permissions on existing shared XDG and systemd directories', async () => {
    const harness = await createHarness();
    const systemdRoot = path.join(harness.layout.configRoot, 'systemd');
    const unitRoot = path.dirname(harness.layout.unitPath);
    await fsp.mkdir(unitRoot, { recursive: true });
    for (const directory of [
      harness.layout.configRoot,
      systemdRoot,
      unitRoot,
    ]) {
      await fsp.chmod(directory, 0o755);
    }

    await expect(harness.operator.install()).resolves.toMatchObject({
      outcome: 'target-active',
    });
    for (const directory of [
      harness.layout.configRoot,
      systemdRoot,
      unitRoot,
    ]) {
      const stats = await fsp.stat(directory);
      expect(stats.mode & 0o777).toBe(0o755);
    }
  });

  it('refuses a group-writable shared config root without changing it', async () => {
    const harness = await createHarness();
    await fsp.mkdir(harness.layout.configRoot, { recursive: true });
    await fsp.chmod(harness.layout.configRoot, 0o775);

    await expect(harness.operator.install()).rejects.toThrow(
      /config root must not be writable by group or other users/,
    );
    expect((await fsp.stat(harness.layout.configRoot)).mode & 0o777).toBe(
      0o775,
    );
  });

  it('rejects a shell XDG unit path the live user manager does not search', async () => {
    const harness = await createHarness({
      managerUnitPaths: ['/home/example/.config/systemd/user'],
    });

    await expect(harness.operator.install()).rejects.toThrow(
      /does not search Wharfie's fixed unit directory/,
    );
    await expect(fsp.stat(harness.layout.serviceRoot)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(fsp.stat(harness.layout.unitPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(harness.calls).not.toEqual(
      expect.arrayContaining([
        {
          command: 'systemctl',
          args: ['--user', 'enable', 'wharfie-service-demo.service'],
        },
      ]),
    );
  });

  it('rechecks a fresh account-home unit directory after manager reload', async () => {
    const harness = await createHarness({
      managerUnitPaths: ['/run/systemd/user'],
      managerDiscoversUnitPathAfterReload: true,
    });

    await expect(harness.operator.install()).resolves.toMatchObject({
      action: 'install',
      health: 'healthy',
    });
    expect(
      harness.calls.filter(
        (/** @type {{args: string[]}} */ call) =>
          call.args[1] === 'show' && call.args.includes('--property=UnitPath'),
      ),
    ).toHaveLength(3);
  });

  it('allows an unknown unit name before publishing the first unit', async () => {
    const harness = await createHarness({ unitInitiallyUnknown: true });

    await expect(harness.operator.install()).resolves.toMatchObject({
      action: 'install',
      health: 'healthy',
    });
  });

  it('reloads a stale manager cache while the unit name is still unknown', async () => {
    const harness = await createHarness({ unitInitiallyUnknown: true });
    harness.state.needDaemonReload = true;

    await expect(harness.operator.install()).resolves.toMatchObject({
      action: 'install',
      health: 'healthy',
    });
    expect(harness.calls).toEqual(
      expect.arrayContaining([
        { command: 'systemctl', args: ['--user', 'daemon-reload'] },
      ]),
    );
  });

  it('fails closed when exact unit preflight loses the manager', async () => {
    const harness = await createHarness();
    harness.state.failUnitShow = true;

    await expect(harness.operator.install()).rejects.toThrow(
      /unit preflight unavailable/,
    );
    await expect(fsp.stat(harness.layout.serviceRoot)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('rejects invocation-specific XDG config and accepts the fixed account root', async () => {
    const harness = await createHarness({
      deriveConfigRoot: true,
      environment: { XDG_CONFIG_HOME: '/tmp/invocation-specific-config' },
    });

    await expect(harness.operator.install()).rejects.toMatchObject({
      code: 'systemd-user-service-unstable-config-root',
    });
    expect(harness.calls).toEqual([]);

    const fixed = await createHarness({
      deriveConfigRoot: true,
      useDefaultXdgConfigHome: true,
    });
    await expect(fixed.operator.install()).resolves.toMatchObject({
      action: 'install',
      health: 'healthy',
    });
    expect(fixed.layout.configRoot).toBe(
      path.join(fixed.root, 'account-home', '.config'),
    );
  });

  it('anchors packaged durable state to the account instead of ambient XDG data', async () => {
    const harness = await createHarness({
      deriveDataRoot: true,
      environment: { XDG_DATA_HOME: '/tmp/invocation-specific-data' },
    });

    await expect(harness.operator.install()).resolves.toMatchObject({
      action: 'install',
      health: 'healthy',
    });
    expect(harness.layout.dataRoot).toBe(
      path.join(
        harness.root,
        'account-home',
        '.local',
        'share',
        'wharfie-nodejs',
      ),
    );
  });

  it('rejects a foreign effective unit before staging or enabling install', async () => {
    const harness = await createHarness({
      managerFragmentPath: '/etc/systemd/user/wharfie-service-demo.service',
    });

    await expect(harness.operator.install()).rejects.toThrow(
      /effective manager wiring exists/,
    );
    await expect(fsp.stat(harness.layout.serviceRoot)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(fsp.stat(harness.layout.unitPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(harness.state.active).toBe(false);
    expect(harness.calls).not.toEqual(
      expect.arrayContaining([
        {
          command: 'systemctl',
          args: ['--user', 'enable', 'wharfie-service-demo.service'],
        },
      ]),
    );
  });

  it('rejects conflicting fixed-unit bytes before selecting a release', async () => {
    const harness = await createHarness();
    await fsp.mkdir(path.dirname(harness.layout.unitPath), {
      recursive: true,
      mode: 0o700,
    });
    await fsp.writeFile(
      harness.layout.unitPath,
      '[Unit]\nDescription=foreign unit\n',
      { mode: 0o600 },
    );
    harness.state.needDaemonReload = true;

    await expect(harness.operator.install()).rejects.toThrow(
      /fixed unit wiring exists/,
    );
    await expect(fsp.readFile(harness.layout.unitPath, 'utf8')).resolves.toBe(
      '[Unit]\nDescription=foreign unit\n',
    );
    await expect(fsp.lstat(harness.layout.currentLink)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(
      fsp.stat(harness.layout.installationPath),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    expect(harness.calls).not.toEqual(
      expect.arrayContaining([
        {
          command: 'systemctl',
          args: ['--user', 'enable', 'wharfie-service-demo.service'],
        },
      ]),
    );
  });

  it('refuses managed symlink redirection and foreign ownership', async () => {
    const linked = await createHarness();
    const redirect = path.join(linked.root, 'redirect');
    await fsp.mkdir(linked.dataRoot, { recursive: true });
    await fsp.mkdir(redirect);
    await fsp.symlink(
      redirect,
      path.join(linked.dataRoot, 'applications'),
      'dir',
    );

    await expect(linked.operator.install()).rejects.toThrow(
      /applications root must be a real directory/,
    );

    const foreign = await createHarness({ filesystemUid: 999_999 });
    await expect(foreign.operator.install()).rejects.toThrow(
      /must be owned by the service user/,
    );
  });

  it('tightens app-owned roots without rewriting shared config permissions', async () => {
    const harness = await createHarness();
    await fsp.mkdir(harness.dataRoot, { recursive: true, mode: 0o775 });
    await fsp.chmod(harness.dataRoot, 0o775);
    await fsp.mkdir(path.dirname(harness.layout.unitPath), {
      recursive: true,
      mode: 0o755,
    });
    const sharedDirectories = [
      harness.configRoot,
      path.join(harness.configRoot, 'systemd'),
      path.dirname(harness.layout.unitPath),
    ];
    for (const directory of sharedDirectories) {
      await fsp.chmod(directory, 0o755);
    }

    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'absent',
      installation: { state: 'absent' },
      wiring: {
        state: 'absent',
        unitFile: 'absent',
        effectiveUnit: 'absent',
        cleanupPending: false,
      },
    });

    const managedDirectories = [
      harness.dataRoot,
      path.dirname(harness.layout.serviceRoot),
      harness.layout.serviceRoot,
      harness.layout.stateRoot,
      harness.layout.controlPath,
      harness.layout.applicationStatePath,
    ];
    for (const directory of managedDirectories) {
      await fsp.mkdir(directory, { recursive: true, mode: 0o775 });
      await fsp.chmod(directory, 0o775);
    }
    await expect(harness.operator.install()).resolves.toMatchObject({
      outcome: 'target-active',
      health: 'healthy',
    });
    for (const directory of managedDirectories) {
      expect((await fsp.stat(directory)).mode & 0o777).toBe(0o700);
    }
    for (const directory of sharedDirectories) {
      expect((await fsp.stat(directory)).mode & 0o777).toBe(0o755);
    }
  });

  it('refuses non-Linux service management before reading embedded state', async () => {
    const harness = await createHarness({ platform: 'darwin' });

    await expect(harness.operator.status()).rejects.toThrow(
      /supported only on Linux/,
    );
    expect(harness.execute).not.toHaveBeenCalled();
  });

  it('refuses a boot-persistent authored service under uid 0', async () => {
    const harness = await createHarness({ uid: 0 });

    await expect(harness.operator.install()).rejects.toThrow(
      /non-root real\/effective local user ID/,
    );
    expect(harness.execute).not.toHaveBeenCalled();
  });

  it('classifies a systemd-active process with stale durable ownership as degraded', async () => {
    const harness = await createHarness();
    await harness.operator.install();
    harness.state.runtimeMode = 'stale-session';

    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'degraded',
      systemd: { activeState: 'active' },
      runtime: { status: 'READY', session: 'absent' },
    });
  });

  it.each(['null', 'stopped'])(
    'does not authorize a live MainPID with %s runtime ownership',
    async (runtimeMode) => {
      const harness = await createHarness();
      await harness.operator.install();
      harness.state.runtimeMode = runtimeMode;

      await expect(harness.operator.status()).resolves.toMatchObject({
        systemd: { activeState: 'active', mainPid: 4321 },
        desiredConvergence: {
          disposition: 'conflict',
          basis: null,
        },
      });
    },
  );

  it('requires the durable resident to run the exact installed artifact', async () => {
    const harness = await createHarness();
    const installed = await harness.operator.install();
    harness.state.runtimeMode = 'wrong-artifact';

    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'degraded',
      installation: { activeArtifactId: installed.activeArtifactId },
      runtime: {
        status: 'READY',
        revisionId: REVISION_ID,
        session: 'active',
      },
    });
    const status = await harness.operator.status();
    expect(status.runtime.artifactId).not.toBe(installed.activeArtifactId);
  });

  it('rejects a live rollback release even though activation retains its authority', async () => {
    const harness = await createHarness();
    const source = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.install();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    const target = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.update();
    harness.state.runtimeArtifactId = source.artifactId;

    await expect(harness.operator.status()).resolves.toMatchObject({
      activation: {
        selected: { artifactId: target.artifactId },
        rollback: { artifactId: source.artifactId },
      },
      runtime: {
        artifactId: source.artifactId,
        session: 'active',
        processId: 4321,
      },
      desiredConvergence: {
        disposition: 'conflict',
        basis: null,
      },
    });
  });

  it('requires the live durable resident to be systemd MainPID', async () => {
    const harness = await createHarness();
    await harness.operator.install();
    harness.state.runtimeMode = 'wrong-process';

    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'degraded',
      systemd: { activeState: 'active', mainPid: 4321 },
      runtime: { status: 'READY', session: 'active', processId: 9876 },
      desiredConvergence: {
        disposition: 'conflict',
        basis: null,
      },
    });
  });

  it('reports unknown desired convergence when the manager cannot be observed', async () => {
    const harness = await createHarness();
    await harness.operator.install();
    harness.state.failUnitShow = true;

    await expect(harness.operator.status()).resolves.toMatchObject({
      systemd: { loadState: 'unavailable' },
      desiredConvergence: {
        disposition: 'unknown',
        basis: null,
      },
    });
  });

  it('degrades a live service that is no longer boot-enabled', async () => {
    const harness = await createHarness();
    await harness.operator.install();
    harness.state.enabled = false;

    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'degraded',
      persistence: {
        linger: true,
        unitEnabled: false,
        bootEnabled: false,
      },
    });

    harness.state.enabled = true;
    harness.state.linger = false;
    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'degraded',
      persistence: {
        linger: false,
        unitEnabled: true,
        bootEnabled: false,
      },
    });
  });

  it('refuses start when persistent unit enablement was removed', async () => {
    const harness = await createHarness();
    await harness.operator.install();
    await harness.operator.stop();
    harness.state.enabled = false;

    await expect(harness.operator.start()).rejects.toThrow(
      /no longer enabled.*service install/,
    );
    expect(harness.state.active).toBe(false);
  });

  it('reports supervisor failure before a stale durable STARTING state', async () => {
    const harness = await createHarness();
    await harness.operator.install();
    harness.state.systemdMode = 'failed';
    harness.state.runtimeMode = 'starting';

    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'failed',
      systemd: { activeState: 'failed', result: 'failed' },
      runtime: { status: 'STARTING' },
    });
  });

  it('controls graceful stop, start, and restart through argv-only systemctl calls', async () => {
    const harness = await createHarness();
    await harness.operator.install();

    await expect(harness.operator.stop()).resolves.toMatchObject({
      action: 'stop',
      outcome: 'stopped',
      health: 'stopped',
    });
    await expect(harness.operator.start()).resolves.toMatchObject({
      action: 'start',
      outcome: 'started',
      health: 'healthy',
    });
    await expect(harness.operator.restart()).resolves.toMatchObject({
      action: 'restart',
      outcome: 'restarted',
      health: 'healthy',
    });
    expect(harness.calls).toEqual(
      expect.arrayContaining([
        {
          command: 'systemctl',
          args: ['--user', 'stop', 'wharfie-service-demo.service'],
        },
        {
          command: 'systemctl',
          args: ['--user', 'start', 'wharfie-service-demo.service'],
        },
        {
          command: 'systemctl',
          args: ['--user', 'restart', 'wharfie-service-demo.service'],
        },
      ]),
    );
  });

  it('stops systemd even when durable runtime state is unavailable', async () => {
    const harness = await createHarness();
    await harness.operator.install();
    harness.state.runtimeMode = 'unavailable';

    await expect(harness.operator.stop()).resolves.toMatchObject({
      action: 'stop',
      outcome: 'stopped',
      health: 'degraded',
    });
    expect(harness.state.active).toBe(false);
  });

  it('refuses to start a changed current selection and reports invalid integrity', async () => {
    const harness = await createHarness();
    await harness.operator.install();
    await harness.operator.stop();
    await fsp.unlink(harness.layout.currentLink);
    await fsp.symlink(
      'releases/not-the-installed-artifact',
      harness.layout.currentLink,
    );

    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'degraded',
      integrity: { status: 'invalid' },
    });
    await expect(harness.operator.start()).rejects.toThrow(
      /current selection was changed/,
    );
  });

  it('refuses to start a changed fixed unit and exposes invalid integrity', async () => {
    const harness = await createHarness();
    await harness.operator.install();
    await harness.operator.stop();
    const unit = await fsp.readFile(harness.layout.unitPath, 'utf8');
    await fsp.writeFile(
      harness.layout.unitPath,
      unit.replace('Restart=on-failure', 'Restart=no'),
    );

    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'degraded',
      integrity: { status: 'invalid' },
    });
    await expect(harness.operator.start()).rejects.toThrow(/unit was changed/);
  });

  it('rejects a different effective unit or any systemd drop-in', async () => {
    const harness = await createHarness();
    await harness.operator.install();
    await harness.operator.stop();
    harness.state.fragmentPath =
      '/etc/systemd/user/wharfie-service-demo.service';

    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'degraded',
      integrity: { status: 'invalid' },
    });
    await expect(harness.operator.start()).rejects.toThrow(
      /different unit or additional drop-ins/,
    );

    harness.state.fragmentPath = harness.layout.unitPath;
    harness.state.dropInPaths =
      '/etc/systemd/user/wharfie-service-demo.service.d/override.conf';
    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'degraded',
      integrity: { status: 'invalid' },
    });
    await expect(harness.operator.start()).rejects.toThrow(
      /different unit or additional drop-ins/,
    );
  });

  it.each(/** @type {const} */ (['stop', 'uninstall']))(
    '%s clears an existing or newly failed unit, then independently proves inactivity',
    async (action) => {
      for (const alreadyFailed of [true, false]) {
        const h = await createHarness();
        // Filesystem verification between show and reset must not consume
        // the fixture's 2ms simulated budget. Deadline tests advance it below.
        const operator = h.createOperatorForTarget(TARGET, {
          monotonicNow: () => h.state.now,
        });
        await operator.install();
        if (alreadyFailed) h.state.systemdMode = 'failed';
        else h.state.exitFailedOnStopOnce = true;
        await expect(operator[action]()).resolves.toMatchObject({
          outcome: action === 'stop' ? 'stopped' : 'uninstalled',
        });
        expect(h.state.active).toBe(false);
        await operator[action]();
        expect(
          h.calls.filter(
            (/** @type {{args:string[]}} */ { args }) =>
              args[1] === 'reset-failed',
          ),
        ).toEqual([
          {
            command: 'systemctl',
            args: ['--user', 'reset-failed', h.layout.unitName],
          },
        ]);
      }
    },
    15_000,
  );

  it('refuses reset-failed when the effective unit changes during disable', async () => {
    const h = await createHarness();
    await h.operator.install();
    h.state.systemdMode = 'failed';
    const execute = h.execute.getMockImplementation();
    h.execute.mockImplementation(
      async (/** @type {string} */ command, /** @type {string[]} */ args) => {
        const result = await execute(command, args);
        if (args[1] === 'disable') h.state.dropInPaths = '/foreign.conf';
        return result;
      },
    );
    await expect(h.operator.uninstall()).rejects.toThrow(
      /Cannot reset failure/,
    );
    expect(
      h.calls.some(
        (/** @type {{args:string[]}} */ { args }) => args[1] === 'reset-failed',
      ),
    ).toBe(false);
    await expect(fsp.stat(h.layout.unitPath)).resolves.toBeDefined();
  });

  it('preserves the failed stop observation when the post-reset status query exhausts its last millisecond', async () => {
    const h = await createHarness();
    await h.operator.install();
    h.state.exitFailedOnStopOnce = true;
    const execute = h.execute.getMockImplementation();
    let clock = 0;
    let reset = false;
    const expired = jest.fn();
    const operator = h.createOperatorForTarget(TARGET, {
      execute: async (
        /** @type {string} */ command,
        /** @type {string[]} */ args,
        /** @type {{timeoutMs:number}} */ limit,
      ) => {
        if (reset && args[1] === 'show') {
          expired(limit.timeoutMs);
          clock += 5;
          throw new Error('systemctl timed out.');
        }
        if (args[1] === 'reset-failed') {
          clock += 59_999;
          reset = true;
        }
        return await execute(command, args);
      },
      monotonicNow: () => clock,
      stopTimeoutMs: 60_000,
    });
    await expect(operator.stop()).rejects.toMatchObject({
      code: 'systemd-user-service-stop-timeout',
      status: { activeState: 'failed', mainPid: 0 },
    });
    expect(expired.mock.calls).toEqual([[1]]);
  });

  it.each(/** @type {const} */ (['start', 'converge', 'stop']))(
    '%s preserves the last full observation when systemctl exhausts the final millisecond',
    async (action) => {
      const h = await createHarness();
      await h.operator.converge();
      h.state.runtimeMode = 'starting';
      const execute = h.execute.getMockImplementation();
      let clock = 0;
      let delay = action === 'stop' ? 139 : 149;
      const expired = jest.fn();
      const operator = h.createOperatorForTarget(TARGET, {
        execute: async (
          /** @type {string} */ command,
          /** @type {string[]} */ args,
          /** @type {{timeoutMs:number}} */ limit,
        ) => {
          clock += 5;
          if (limit?.timeoutMs < 5) {
            expired(command, limit.timeoutMs);
            throw new Error(`${command} timed out.`);
          }
          if (args[1] === 'stop') return { stdout: '', stderr: '' };
          return await execute(command, args);
        },
        monotonicNow: () => clock,
        wait: async (/** @type {number} */ ms) => {
          clock += ms + delay;
          delay = 0;
        },
        pollIntervalMs: 200,
        startTimeoutMs: 60_000,
        stopTimeoutMs: 60_000,
      });
      await expect(operator[action]()).rejects.toMatchObject(
        action === 'stop'
          ? {
              code: 'systemd-user-service-stop-timeout',
              status: { activeState: 'active' },
            }
          : {
              code: 'systemd-user-service-health-timeout',
              status: { health: 'starting' },
            },
      );
      expect(expired.mock.calls).toEqual([['systemctl', 1]]);
    },
    30_000,
  );

  it.each(/** @type {const} */ (['start', 'converge', 'stop']))(
    '%s reports the last observation without polling past its deadline',
    async (action) => {
      const h = await createHarness();
      await h.operator.converge();
      h.state.runtimeMode = 'starting';
      let clock = 0;
      const execute = h.execute.getMockImplementation();
      const operator = h.createOperatorForTarget(TARGET, {
        execute: async (
          /** @type {string} */ command,
          /** @type {string[]} */ args,
          /** @type {{timeoutMs: number}} */ limit,
        ) => {
          clock += 5;
          if (limit?.timeoutMs < 5) throw new Error(`${command} timed out.`);
          if (args[1] === 'stop') return { stdout: '', stderr: '' };
          return await execute(command, args);
        },
        monotonicNow: () => clock,
        wait: async (/** @type {number} */ ms) => {
          clock += ms;
        },
        pollIntervalMs: 200,
        startTimeoutMs: 600,
        stopTimeoutMs: 600,
      });
      await expect(operator[action]()).rejects.toMatchObject(
        action === 'stop'
          ? {
              code: 'systemd-user-service-stop-timeout',
              status: { activeState: 'active' },
            }
          : {
              code: 'systemd-user-service-health-timeout',
              status: { health: 'starting' },
            },
      );
    },
  );

  it('never stops or uninstalls a foreign effective unit with the same name', async () => {
    const harness = await createHarness();
    await harness.operator.install();
    harness.state.fragmentPath =
      '/etc/systemd/user/wharfie-service-demo.service';

    await expect(harness.operator.stop()).rejects.toThrow(
      /different unit or additional drop-ins/,
    );
    await expect(harness.operator.uninstall()).rejects.toThrow(
      /unit name is already claimed/,
    );
    expect(harness.state.active).toBe(true);
    await expect(fsp.stat(harness.layout.unitPath)).resolves.toMatchObject({
      mode: expect.any(Number),
    });
    await expect(fsp.stat(harness.layout.uninstallPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('refuses stop but reloads stale manager state before uninstall', async () => {
    const harness = await createHarness();
    await harness.operator.install();
    harness.state.needDaemonReload = true;

    await expect(harness.operator.stop()).rejects.toThrow(
      /unit cache is stale/,
    );
    await expect(harness.operator.uninstall()).resolves.toMatchObject({
      outcome: 'uninstalled',
      health: 'absent',
    });
    expect(harness.state.active).toBe(false);
    expect(harness.calls).toEqual(
      expect.arrayContaining([
        { command: 'systemctl', args: ['--user', 'daemon-reload'] },
      ]),
    );
  });

  it('uninstalls manager wiring while preserving immutable releases and durable state', async () => {
    const harness = await createHarness();
    const installed = await harness.operator.install();
    const retainedRelease = path.join(
      harness.layout.releasesRoot,
      installed.activeArtifactId,
      'app',
    );
    await fsp.writeFile(
      path.join(harness.layout.stateRoot, 'retained-marker'),
      'durable',
    );

    await expect(harness.operator.uninstall()).resolves.toMatchObject({
      action: 'uninstall',
      outcome: 'uninstalled',
      health: 'absent',
      preserved: {
        releases: harness.layout.releasesRoot,
        state: harness.layout.stateRoot,
      },
    });
    await expect(fsp.readFile(retainedRelease, 'utf8')).resolves.toBe(
      'packaged-artifact-v1',
    );
    await expect(
      fsp.readFile(
        path.join(harness.layout.stateRoot, 'retained-marker'),
        'utf8',
      ),
    ).resolves.toBe('durable');
    await expect(fsp.stat(harness.layout.unitPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    const retainedInstallation = JSON.parse(
      await fsp.readFile(harness.layout.installationPath, 'utf8'),
    );
    expect(retainedInstallation).toMatchObject({
      state: 'uninstalled',
      current: {
        artifactId: installed.activeArtifactId,
        revisionId: REVISION_ID,
      },
    });
    await expect(harness.operator.status()).resolves.toMatchObject({
      installation: {
        state: 'uninstalled',
        lastArtifactId: installed.activeArtifactId,
        lastRevisionId: REVISION_ID,
      },
      wiring: {
        state: 'absent',
        unitFile: 'absent',
        effectiveUnit: 'absent',
        cleanupPending: false,
      },
      health: 'absent',
    });
    await expect(harness.operator.uninstall()).resolves.toMatchObject({
      outcome: 'already-uninstalled',
      health: 'absent',
    });
    await expect(harness.operator.start()).rejects.toThrow(/not installed/);
  });

  it('reports missing uninstall receipt state as corruption while activation remains ACTIVE', async () => {
    const harness = await createHarness();
    await harness.operator.install();
    await harness.operator.uninstall();
    await fsp.unlink(harness.layout.installationPath);

    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'degraded',
      integrity: { status: 'invalid' },
      installation: { state: 'absent' },
      wiring: { state: 'absent' },
      activation: { phase: 'ACTIVE' },
    });
  });

  it('reconverges a tombstone after exact managed unit wiring is resurrected', async () => {
    const harness = await createHarness();
    const installed = await harness.operator.install();
    const retainedRelease = path.join(
      harness.layout.releasesRoot,
      installed.activeArtifactId,
      'app',
    );
    const retainedState = path.join(
      harness.layout.stateRoot,
      'resurrection-marker',
    );
    await fsp.writeFile(retainedState, 'durable');
    await harness.operator.uninstall();
    await fsp.writeFile(
      harness.layout.unitPath,
      createSystemdUserServiceUnit({ layout: harness.layout }),
      { mode: 0o600 },
    );
    harness.state.needDaemonReload = true;
    await harness.execute('systemctl', ['--user', 'daemon-reload']);
    harness.state.active = true;
    harness.state.enabled = true;
    harness.calls.length = 0;

    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'degraded',
      installation: { state: 'uninstalled' },
      wiring: {
        state: 'orphaned',
        unitFile: 'managed',
        effectiveUnit: 'managed',
        cleanupPending: false,
      },
    });
    await expect(harness.operator.uninstall()).resolves.toMatchObject({
      outcome: 'orphan-reconciled',
      health: 'absent',
    });
    await expect(fsp.readFile(retainedRelease, 'utf8')).resolves.toBe(
      'packaged-artifact-v1',
    );
    await expect(fsp.readFile(retainedState, 'utf8')).resolves.toBe('durable');
    await expect(fsp.stat(harness.layout.unitPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'absent',
      installation: { state: 'uninstalled' },
      systemd: { loadState: 'not-found' },
      wiring: { state: 'absent' },
    });
  });

  it('refuses cached managed wiring when both local unit bytes and receipt are missing', async () => {
    const harness = await createHarness();
    const installed = await harness.operator.install();
    const retainedRelease = path.join(
      harness.layout.releasesRoot,
      installed.activeArtifactId,
      'app',
    );
    await fsp.unlink(harness.layout.unitPath);
    await fsp.unlink(harness.layout.installationPath);
    harness.state.needDaemonReload = true;
    harness.state.retainActiveWhenUnitMissingOnReload = true;
    harness.calls.length = 0;

    await expect(harness.operator.uninstall()).rejects.toThrow(
      /cached a unit whose local bytes cannot be verified/,
    );
    expect(harness.calls).not.toEqual(
      expect.arrayContaining([
        { command: 'systemctl', args: ['--user', 'daemon-reload'] },
        {
          command: 'systemctl',
          args: ['--user', 'disable', '--now', harness.layout.unitName],
        },
      ]),
    );
    await expect(fsp.readFile(retainedRelease, 'utf8')).resolves.toBe(
      'packaged-artifact-v1',
    );
    await expect(fsp.readlink(harness.layout.currentLink)).resolves.toBe(
      path.join('releases', installed.activeArtifactId),
    );
    await expect(fsp.stat(harness.layout.uninstallPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('restores authorized missing unit bytes before reloading an active service', async () => {
    const harness = await createHarness({
      retainActiveWhenUnitMissingOnReload: true,
    });
    await harness.operator.install();
    await fsp.unlink(harness.layout.unitPath);
    harness.state.needDaemonReload = true;
    harness.calls.length = 0;

    await expect(harness.operator.uninstall()).resolves.toMatchObject({
      outcome: 'uninstalled',
      health: 'absent',
    });
    expect(harness.calls).toEqual(
      expect.arrayContaining([
        { command: 'systemctl', args: ['--user', 'daemon-reload'] },
        {
          command: 'systemctl',
          args: ['--user', 'disable', '--now', harness.layout.unitName],
        },
      ]),
    );
    expect(harness.state.active).toBe(false);
  });

  it('serializes clean absent uninstall and establishes disk and manager absence', async () => {
    const harness = await createHarness();

    await expect(harness.operator.uninstall()).resolves.toMatchObject({
      outcome: 'already-uninstalled',
    });
    expect(harness.acquireOperationLock).toHaveBeenCalledTimes(1);
    await expect(fsp.stat(harness.layout.unitPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(fsp.lstat(harness.layout.currentLink)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(
      fsp.stat(harness.layout.installationPath),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'absent',
      installation: { state: 'absent' },
      systemd: { loadState: 'not-found' },
      wiring: {
        state: 'absent',
        unitFile: 'absent',
        effectiveUnit: 'absent',
        cleanupPending: false,
      },
    });
  });

  it('requires the selected SEA to repair an unexpectedly missing ACTIVE receipt before update', async () => {
    const harness = await createHarness();
    const source = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.install();
    await harness.operator.uninstall();
    await fsp.unlink(harness.layout.installationPath);
    const activationBefore = await readActivationRecord(harness);
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    const target = await inspectArtifactBytes(harness.artifactPath);
    harness.calls.length = 0;

    await expect(harness.operator.update()).rejects.toThrow(
      /lacks its exact installed source projection.*exact selected SEA.*service install before service update/,
    );
    await expect(readActivationRecord(harness)).resolves.toEqual(
      activationBefore,
    );
    expect(harness.state.active).toBe(false);
    await expect(fsp.lstat(harness.layout.currentLink)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(
      fsp.stat(path.join(harness.layout.releasesRoot, target.artifactId)),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    expect(
      harness.calls.filter(
        (/** @type {{command: string, args: string[]}} */ call) =>
          call.command === 'systemctl' &&
          ['stop', 'daemon-reload', 'enable', 'start'].includes(call.args[1]),
      ),
    ).toEqual([]);
    await expect(harness.operator.install()).rejects.toThrow(
      /exact selected SEA.*service install before service update/,
    );

    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v1');
    await expect(harness.operator.install()).resolves.toMatchObject({
      activeArtifactId: source.artifactId,
      health: 'healthy',
    });
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    await expect(harness.operator.update()).resolves.toMatchObject({
      action: 'update',
      requestStatus: 'fulfilled',
      outcome: 'target-active',
      health: 'healthy',
      activeArtifactId: target.artifactId,
      rollbackArtifactId: source.artifactId,
    });
  });

  /** @param {Record<string, any>} harness - Keep only what a cold checkpoint carries. @returns {Promise<void>} */
  async function restoreToFreshHost(harness) {
    await harness.operator.stop();
    for (const name of await fsp.readdir(harness.layout.serviceRoot)) {
      if (name !== 'state') {
        await fsp.rm(path.join(harness.layout.serviceRoot, name), {
          recursive: true,
        });
      }
    }
    await fsp.rm(harness.layout.unitPath);
    Object.assign(harness.state, {
      active: false,
      enabled: false,
      loadState: 'not-found',
      fragmentPath: '',
    });
    harness.calls.length = 0;
  }

  it.each(['install', 'converge'])(
    'recreates a restored ACTIVE service from the exact selected SEA with %s',
    async (action) => {
      const harness = await createHarness();
      const source = await inspectArtifactBytes(harness.artifactPath);
      await harness.operator.install();
      const activation = await readActivationRecord(harness);
      await restoreToFreshHost(harness);

      await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
      await expect(harness.operator.install()).rejects.toThrow(
        /exact selected SEA/,
      );
      await expect(
        fsp.lstat(harness.layout.releasesRoot),
      ).rejects.toMatchObject({ code: 'ENOENT' });

      await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v1');
      await expect(harness.operator[action]()).resolves.toMatchObject({
        outcome: 'target-active',
        health: 'healthy',
        activeArtifactId: source.artifactId,
      });
      await expect(readActivationRecord(harness)).resolves.toEqual(activation);
    },
  );

  it.each([true, false])(
    'requires both retained SEAs after a restore with a rollback candidate (selected first: %s)',
    async (selectedFirst) => {
      const harness = await createHarness();
      const previous = await inspectArtifactBytes(harness.artifactPath);
      await harness.operator.install();
      await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
      const selected = await inspectArtifactBytes(harness.artifactPath);
      await harness.operator.update();
      const activation = await readActivationRecord(harness);
      await restoreToFreshHost(harness);

      if (selectedFirst) {
        await expect(harness.operator.install()).rejects.toThrow(
          new RegExp(`rollback release ${previous.artifactId} is absent`),
        );
      }
      await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v1');
      await expect(harness.operator.install()).rejects.toThrow(
        /Staged the retained rollback release; no service was started/,
      );
      expect(harness.state.active).toBe(false);
      await expect(
        fsp.lstat(harness.layout.installationPath),
      ).rejects.toMatchObject({ code: 'ENOENT' });

      await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
      await expect(harness.operator.install()).resolves.toMatchObject({
        health: 'healthy',
        activeArtifactId: selected.artifactId,
        rollbackArtifactId: previous.artifactId,
      });
      await expect(readActivationRecord(harness)).resolves.toEqual(activation);
      await expect(harness.operator.rollback()).resolves.toMatchObject({
        health: 'healthy',
        activeArtifactId: previous.artifactId,
      });
    },
    // Six real, fsynced service operations can exceed Jest's 5s.
    30_000,
  );

  it('does not restage a missing release behind a retained installation receipt', async () => {
    const harness = await createHarness();
    const source = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.install();
    await harness.operator.stop();
    const release = path.join(harness.layout.releasesRoot, source.artifactId);
    await fsp.rm(release, { recursive: true, force: true });

    await expect(harness.operator.install()).rejects.toThrow();
    await expect(fsp.lstat(release)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(harness.state.active).toBe(false);
  });

  it.each(['open', 'paused', 'reload', 'before-start', 'lost-start'])(
    'stages the rollback peer and recovers cold installation without moving the admission pin (%s)',
    async (fault) => {
      const paused = fault !== 'open';
      const { createCoordinatorAuthority } =
        await import('../../../src/core/lib/db/tables/coordinator-authority.js');
      const { createCoordinatorQuiescenceBarrier } =
        await import('../../../src/core/lib/db/tables/coordinator-quiescence-barrier.js');
      const { admissionRequestId } =
        await import('../../../src/core/lib/ledger/local-admission.js');
      const harness = await createHarness();
      const revisionId = `wrv1_${Buffer.alloc(32, 7).toString('base64url')}`;
      const selected = harness.createOperatorForTarget(TARGET, {
        readEmbeddedRevisionRuntimePair: async () => ({
          revision: { revisionId },
          runtime: { appId: APP_ID, revisionId, target: TARGET },
        }),
      });
      await harness.operator.install();
      await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
      await selected.update();
      await restoreToFreshHost(harness);
      const activation = await readActivationRecord(harness);
      const db = await harness.controlDBClient('lmdb', {
        path: harness.layout.controlPath,
      });
      const control = { db, tableName: harness.layout.executionLedgerTable };
      const store = createCoordinatorAuthority(control);
      // Seed the completed handoff for this fixture with no schedules.
      const transition = (/** @type {string} */ requestId) =>
        createCoordinatorQuiescenceBarrier({
          ...control,
          localAdmission: { requestId, putRequests: [], conditionChecks: [] },
        });
      const { authority } = await store.acquire({
        appId: APP_ID,
        coordinatorId: 'source',
        requestId: 'acquire',
      });
      const pause = `local-admission:pause:${paused ? revisionId : REVISION_ID}:0:waw1_${Buffer.alloc(32).toString('base64url')}`;
      const closed = await transition(pause).close({
        authority,
        requestId: pause,
        predecessor: null,
      });
      const requestId = admissionRequestId({
        action: 'handoff',
        appId: APP_ID,
        revisionId,
        fromRevisionId: REVISION_ID,
        resetSchedules: [],
        expectedVersion: closed.barrier.version,
      });
      const expected = paused
        ? closed
        : await transition(requestId).reopen({
            authority,
            requestId,
            predecessor: closed.barrier,
          });
      await store.release({ authority, requestId: 'release' });
      await db.close();

      await fsp.writeFile(harness.artifactPath, 'unrelated-artifact');
      await expect(harness.operator.install()).rejects.toThrow();
      await expect(
        fsp.lstat(harness.layout.releasesRoot),
      ).rejects.toMatchObject({
        code: 'ENOENT',
      });
      await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v1');
      await expect(harness.operator.install()).rejects.toThrow(
        /Staged the retained rollback release; no service was started/,
      );
      expect(harness.state.active).toBe(false);
      await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
      if (paused && fault !== 'paused') {
        harness.state.failDaemonReloadOnce = fault === 'reload';
        harness.state.failStartBeforeEffectOnce = fault === 'before-start';
        harness.state.failStartResponseOnce = fault === 'lost-start';
        await expect(selected.install()).rejects.toMatchObject({
          remediation:
            'Run service install again from the exact selected SEA to resume repair.',
        });
        await expect(selected.converge()).rejects.toThrow(
          /independent admission pause/i,
        );
        await fsp.writeFile(harness.artifactPath, 'unrelated-artifact');
        await expect(selected.install()).rejects.toThrow(
          /independent admission pause/i,
        );
        await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
        harness.calls.length = 0;
      }
      await expect(selected.install()).resolves.toMatchObject({
        health: 'healthy',
        activeRevisionId: revisionId,
        rollbackRevisionId: REVISION_ID,
      });
      if (fault === 'lost-start') {
        expect(
          harness.calls.some((/** @type {{args:string[]}} */ { args }) =>
            ['stop', 'start'].includes(args[1]),
          ),
        ).toBe(false);
      }
      if (paused)
        await expect(selected.install()).rejects.toThrow(
          /independent admission pause/i,
        );
      await expect(readActivationRecord(harness)).resolves.toEqual(activation);
      const restored = await harness.controlDBClient('lmdb', {
        path: harness.layout.controlPath,
        readOnly: true,
      });
      try {
        await expect(
          createCoordinatorQuiescenceBarrier({ ...control, db: restored }).get({
            appId: APP_ID,
          }),
        ).resolves.toEqual(expected.barrier);
      } finally {
        await restored.close();
      }
    },
    30_000,
  );

  it('converges a new desired SEA through an authorized missing ACTIVE source projection', async () => {
    const harness = await createHarness();
    const source = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.install();
    await harness.operator.uninstall();
    await fsp.unlink(harness.layout.installationPath);
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    const target = await inspectArtifactBytes(harness.artifactPath);
    harness.calls.length = 0;

    await expect(harness.operator.status()).resolves.toMatchObject({
      installation: { state: 'absent' },
      activation: {
        phase: 'ACTIVE',
        selected: {
          artifactId: source.artifactId,
          revisionId: REVISION_ID,
        },
      },
      desiredConvergence: {
        desired: {
          artifactId: target.artifactId,
          revisionId: REVISION_ID,
        },
        disposition: 'authorized',
        basis: 'durable-active',
      },
    });
    expect(
      harness.calls.filter(
        (/** @type {{command: string, args: string[]}} */ call) =>
          call.command === 'systemctl' &&
          ['daemon-reload', 'enable', 'start', 'stop'].includes(call.args[1]),
      ),
    ).toEqual([]);

    await expect(harness.operator.converge()).resolves.toMatchObject({
      action: 'converge',
      requestStatus: 'fulfilled',
      outcome: 'target-active',
      health: 'healthy',
      activeArtifactId: target.artifactId,
      rollbackArtifactId: source.artifactId,
    });
  });

  it('reprojects the retained source before an update after uninstall', async () => {
    const harness = await createHarness();
    const source = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.install();
    await harness.operator.uninstall();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    const target = await inspectArtifactBytes(harness.artifactPath);

    await expect(harness.operator.update()).resolves.toMatchObject({
      action: 'update',
      requestStatus: 'fulfilled',
      outcome: 'target-active',
      health: 'healthy',
      activeArtifactId: target.artifactId,
      rollbackArtifactId: source.artifactId,
    });
  });

  it('treats install from a new release over an uninstall tombstone as update', async () => {
    const harness = await createHarness();
    const source = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.install();
    await harness.operator.uninstall();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    const target = await inspectArtifactBytes(harness.artifactPath);

    await expect(harness.operator.install()).resolves.toMatchObject({
      action: 'install',
      requestStatus: 'fulfilled',
      outcome: 'target-active',
      health: 'healthy',
      activeArtifactId: target.artifactId,
      rollbackArtifactId: source.artifactId,
    });
  });

  it('replays interrupted ACTIVE repair with service install from the selected SEA', async () => {
    const harness = await createHarness();
    const source = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.install();
    await harness.operator.uninstall();
    const activationBefore = await readActivationRecord(harness);
    harness.state.failDaemonReloadOnce = true;

    await expect(harness.operator.install()).rejects.toMatchObject({
      code: 'systemd-user-service-active-reinstall-recovery-required',
      remediation:
        'Run service install again from the exact selected SEA to resume repair.',
    });
    await expect(readActivationRecord(harness)).resolves.toEqual(
      activationBefore,
    );

    await expect(harness.operator.install()).resolves.toMatchObject({
      outcome: 'target-active',
      health: 'healthy',
      activeArtifactId: source.artifactId,
    });
    await expect(readActivationRecord(harness)).resolves.toEqual(
      activationBefore,
    );
  });

  it('retries interrupted source reprojection through the same desired-target convergence command', async () => {
    const harness = await createHarness();
    const source = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.converge();
    await harness.operator.uninstall();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    const target = await inspectArtifactBytes(harness.artifactPath);
    harness.state.failDaemonReloadOnce = true;

    await expect(harness.operator.converge()).rejects.toMatchObject({
      code: 'systemd-user-service-active-reinstall-recovery-required',
      remediation: 'Retry service converge from this exact desired SEA.',
    });
    await expect(harness.operator.converge()).resolves.toMatchObject({
      action: 'converge',
      requestStatus: 'fulfilled',
      outcome: 'target-active',
      health: 'healthy',
      activeArtifactId: target.artifactId,
      rollbackArtifactId: source.artifactId,
    });
  });

  it('restarts a receipt-backed source whose repair start failed before taking effect', async () => {
    const harness = await createHarness();
    const source = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.converge();
    await harness.operator.uninstall();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    const target = await inspectArtifactBytes(harness.artifactPath);
    harness.state.failStartBeforeEffectOnce = true;

    await expect(harness.operator.converge()).rejects.toMatchObject({
      code: 'systemd-user-service-active-reinstall-recovery-required',
      remediation: 'Retry service converge from this exact desired SEA.',
    });
    expect(harness.state.active).toBe(false);

    await expect(harness.operator.converge()).resolves.toMatchObject({
      action: 'converge',
      requestStatus: 'fulfilled',
      outcome: 'target-active',
      health: 'healthy',
      activeArtifactId: target.artifactId,
      rollbackArtifactId: source.artifactId,
    });
  });

  it('installs over an activation-less uninstalled tombstone', async () => {
    const harness = await createHarness();
    const source = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.install();
    await eraseActivationRecord(harness);
    await harness.operator.uninstall();
    const replacementTarget = Object.freeze({
      ...TARGET,
      architecture: 'arm64',
    });
    const replacementOperator =
      harness.createOperatorForTarget(replacementTarget);
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    const target = await inspectArtifactBytes(harness.artifactPath);

    await expect(replacementOperator.install()).resolves.toMatchObject({
      action: 'install',
      requestStatus: 'fulfilled',
      outcome: 'target-active',
      health: 'healthy',
      activeArtifactId: target.artifactId,
      rollbackArtifactId: null,
    });
    const installation = JSON.parse(
      await fsp.readFile(harness.layout.installationPath, 'utf8'),
    );
    expect(installation.current.target).toEqual(replacementTarget);
    await expect(replacementOperator.prune()).resolves.toMatchObject({
      outcome: 'pruned',
      selected: {
        artifactId: target.artifactId,
        revisionId: REVISION_ID,
      },
      rollback: null,
      removed: [
        {
          artifactId: source.artifactId,
          revisionId: REVISION_ID,
        },
      ],
    });
  });

  it('reinstalls the same release across wall-clock rollback', async () => {
    const harness = await createHarness();
    await harness.operator.install();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    const target = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.update();
    const beforeUninstall = await readActivationRecord(harness);
    harness.state.now = 200;
    await harness.operator.uninstall();
    const afterUninstall = await readActivationRecord(harness);
    expect(afterUninstall).toMatchObject({
      recordVersion: beforeUninstall?.recordVersion,
      selectionGeneration: beforeUninstall?.selectionGeneration,
      selected: beforeUninstall?.selected,
      rollbackCandidate: beforeUninstall?.rollbackCandidate,
    });
    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'absent',
      installation: { state: 'uninstalled' },
      activation: {
        phase: 'ACTIVE',
        selected: { artifactId: target.artifactId },
        rollback: { artifactId: expect.any(String) },
      },
    });
    harness.state.now = 50;

    await expect(harness.operator.install()).resolves.toMatchObject({
      outcome: 'target-active',
      health: 'healthy',
    });
    const afterReinstall = await readActivationRecord(harness);
    expect(afterReinstall).toMatchObject({
      recordVersion: beforeUninstall?.recordVersion,
      selectionGeneration: beforeUninstall?.selectionGeneration,
      selected: beforeUninstall?.selected,
      rollbackCandidate: beforeUninstall?.rollbackCandidate,
    });
    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'healthy',
      installation: { state: 'installed' },
      activation: { phase: 'ACTIVE' },
    });
    const installation = JSON.parse(
      await fsp.readFile(harness.layout.installationPath, 'utf8'),
    );
    expect(installation.updatedAt).toBe(200);
  });

  it('retains its cleanup marker when removing the fixed unit reveals a lower-priority foreign unit', async () => {
    const harness = await createHarness();
    const installed = await harness.operator.install();
    const lowerPriorityDirectory = path.join(
      harness.root,
      'lower-priority-systemd-user',
    );
    const foreignPath = path.join(
      lowerPriorityDirectory,
      harness.layout.unitName,
    );
    harness.state.unitPaths.push(lowerPriorityDirectory);
    harness.state.revealForeignUnitPathAfterRemoval = foreignPath;

    await expect(harness.operator.uninstall()).rejects.toThrow(
      /exposed another or stale unit/,
    );
    await expect(fsp.stat(harness.layout.unitPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(fsp.readFile(foreignPath, 'utf8')).resolves.toContain(
      'Description=foreign',
    );
    await expect(fsp.stat(harness.layout.uninstallPath)).resolves.toBeDefined();
    await expect(fsp.readlink(harness.layout.currentLink)).resolves.toBe(
      path.join('releases', installed.activeArtifactId),
    );
    const installation = JSON.parse(
      await fsp.readFile(harness.layout.installationPath, 'utf8'),
    );
    expect(installation.state).toBe('installed');
    expect(harness.state.active).toBe(false);

    harness.state.persistentForeignFragmentPath = null;
    harness.state.revealForeignUnitPathAfterRemoval = null;
    await fsp.unlink(foreignPath);
    await harness.execute('systemctl', ['--user', 'daemon-reload']);
    await expect(harness.operator.uninstall()).resolves.toMatchObject({
      outcome: 'uninstalled',
      health: 'absent',
    });
    await expect(fsp.stat(harness.layout.uninstallPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('reconverges a resumed uninstall if the worker was restarted', async () => {
    const harness = await createHarness();
    await harness.operator.install();
    harness.state.failDaemonReloadOnce = true;

    await expect(harness.operator.uninstall()).rejects.toThrow(
      /daemon reload interrupted/,
    );
    await expect(fsp.stat(harness.layout.unitPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(fsp.stat(harness.layout.uninstallPath)).resolves.toBeDefined();
    harness.state.active = true;
    harness.state.enabled = true;

    await expect(harness.operator.uninstall()).resolves.toMatchObject({
      outcome: 'uninstalled',
      health: 'absent',
    });
    expect(
      harness.calls.filter(
        (/** @type {{command: string, args: string[]}} */ call) =>
          call.command === 'systemctl' && call.args[1] === 'disable',
      ),
    ).toHaveLength(2);
    expect(harness.state.active).toBe(false);
    expect(harness.state.enabled).toBe(false);
    await expect(fsp.stat(harness.layout.uninstallPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('requires exact typed confirmation before purging any app data', async () => {
    const harness = await createHarness();
    await harness.operator.install();
    await harness.operator.uninstall();
    const installationBefore = await fsp.readFile(
      harness.layout.installationPath,
      'utf8',
    );

    await expect(harness.operator.purge()).rejects.toMatchObject({
      code: 'systemd-user-service-purge-confirmation-required',
      remediation:
        'Repeat the embedded application ID with --confirm-data-loss.',
    });
    await expect(
      harness.operator.purge({ confirmation: 'other-app' }),
    ).rejects.toMatchObject({
      code: 'systemd-user-service-purge-confirmation-required',
    });
    await expect(
      fsp.readFile(harness.layout.installationPath, 'utf8'),
    ).resolves.toBe(installationBefore);
    await expect(fsp.stat(harness.layout.stateRoot)).resolves.toBeDefined();
    await expect(fsp.stat(harness.layout.releasesRoot)).resolves.toBeDefined();
  });

  it('refuses purge until the service is coherently uninstalled', async () => {
    const harness = await createHarness();
    await harness.operator.install();

    await expect(
      harness.operator.purge({ confirmation: APP_ID }),
    ).rejects.toMatchObject({
      code: 'systemd-user-service-purge-uninstall-required',
      remediation: 'Run service uninstall before retrying service purge.',
    });
    expect(harness.state.active).toBe(true);
    await expect(fsp.stat(harness.layout.unitPath)).resolves.toBeDefined();
    await expect(fsp.stat(harness.layout.serviceRoot)).resolves.toBeDefined();
  });

  it('refuses purge while durable work remains nonterminal', async () => {
    let blocked = false;
    const harness = await createHarness({
      listRuns: async () => ({
        items: blocked
          ? [
              {
                runId: 'running-work',
                appId: APP_ID,
                revisionId: REVISION_ID,
                kind: 'workflow',
                status: 'RUNNING',
                version: 1,
                lastSequence: 1,
                createdAt: 1,
                updatedAt: 1,
              },
            ]
          : [],
      }),
    });
    await harness.operator.install();
    await harness.operator.uninstall();
    blocked = true;

    await expect(
      harness.operator.purge({ confirmation: APP_ID }),
    ).rejects.toMatchObject({
      code: 'systemd-user-service-purge-not-quiescent',
      remediation:
        'Finish or cancel nonterminal durable work before retrying service purge.',
    });
    await expect(fsp.stat(harness.layout.serviceRoot)).resolves.toBeDefined();
    blocked = false;
    await expect(
      harness.operator.purge({ confirmation: APP_ID }),
    ).resolves.toMatchObject({
      action: 'purge',
      outcome: 'purged',
    });
  });

  it('purges one uninstalled app while preserving its SEA, siblings, and symlink targets', async () => {
    const harness = await createHarness();
    await harness.operator.install();
    await harness.operator.uninstall();
    const siblingRoot = path.join(
      path.dirname(harness.layout.serviceRoot),
      'sibling-app',
    );
    const siblingState = path.join(siblingRoot, 'state.txt');
    const externalTarget = path.join(harness.root, 'external-target.txt');
    await fsp.mkdir(siblingRoot, { mode: 0o700 });
    await fsp.writeFile(siblingState, 'sibling', { mode: 0o600 });
    await fsp.writeFile(externalTarget, 'external', { mode: 0o600 });
    await fsp.symlink(
      externalTarget,
      path.join(harness.layout.stateRoot, 'external-link'),
    );

    await expect(
      harness.operator.purge({ confirmation: APP_ID }),
    ).resolves.toEqual({
      schemaVersion: 1,
      kind: 'wharfie.service.result',
      action: 'purge',
      requestStatus: 'fulfilled',
      appId: APP_ID,
      outcome: 'purged',
      unit: harness.layout.unitName,
      health: 'absent',
      activeArtifactId: null,
      activeRevisionId: null,
      rollbackArtifactId: null,
      rollbackRevisionId: null,
    });
    await expect(fsp.stat(harness.layout.serviceRoot)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(fsp.readFile(harness.artifactPath, 'utf8')).resolves.toBe(
      'packaged-artifact-v1',
    );
    await expect(fsp.readFile(siblingState, 'utf8')).resolves.toBe('sibling');
    await expect(fsp.readFile(externalTarget, 'utf8')).resolves.toBe(
      'external',
    );
    await expect(
      harness.operator.purge({ confirmation: APP_ID }),
    ).resolves.toMatchObject({
      outcome: 'already-purged',
    });
  });

  it('refuses a cross-device purge entry while retaining its contents and retry marker', async () => {
    let crossDevicePath = '';
    const fsOps = /** @type {typeof fsp} */ (
      Object.assign(Object.create(fsp), {
        async lstat(/** @type {import('node:fs').PathLike} */ entryPath) {
          const stats = await fsp.lstat(entryPath);
          if (String(entryPath) === crossDevicePath) stats.dev += 1;
          return stats;
        },
      })
    );
    const harness = await createHarness({ fsOps });
    await harness.operator.install();
    await harness.operator.uninstall();
    const installationBefore = await fsp.readFile(
      harness.layout.installationPath,
      'utf8',
    );
    const tombstonePath = path.join(
      path.dirname(harness.layout.serviceRoot),
      `.wharfie-service-purge-v1.${APP_ID}`,
    );
    crossDevicePath = path.join(tombstonePath, 'installation.json');

    await expect(
      harness.operator.purge({ confirmation: APP_ID }),
    ).rejects.toMatchObject({
      code: 'systemd-user-service-purge-incomplete',
      cause: {
        message: 'Systemd user-service purge refuses a cross-filesystem entry.',
      },
    });
    await expect(fsp.readFile(crossDevicePath, 'utf8')).resolves.toBe(
      installationBefore,
    );
    await expect(fsp.readdir(tombstonePath)).resolves.toEqual(
      expect.arrayContaining([
        '.purging.json',
        'installation.json',
        'releases',
        'state',
      ]),
    );
    await expect(
      fsp.readFile(path.join(tombstonePath, '.purging.json'), 'utf8'),
    ).resolves.toContain('wharfie.systemd-user-service.purge-marker');
  });

  it('closes each directory enumeration before deleting its selected purge batch', async () => {
    const enumeratedDirectories = new Set();
    const assertNoOpenEnumeration = (
      /** @type {import('node:fs').PathLike} */ targetPath,
    ) => {
      const target = String(targetPath);
      if (
        [...enumeratedDirectories].some(
          (directory) =>
            target === directory ||
            target.startsWith(`${directory}${path.sep}`),
        )
      ) {
        throw new Error('mutation attempted under an open directory cursor');
      }
    };
    const fsOps = /** @type {typeof fsp} */ (
      Object.assign(Object.create(fsp), {
        async opendir(/** @type {import('node:fs').PathLike} */ directoryPath) {
          const directory = String(directoryPath);
          const opened = await fsp.opendir(directoryPath);
          enumeratedDirectories.add(directory);
          return {
            async read() {
              const entry = await opened.read();
              if (entry === null) enumeratedDirectories.delete(directory);
              return entry;
            },
            async close() {
              try {
                await opened.close();
              } finally {
                enumeratedDirectories.delete(directory);
              }
            },
          };
        },
        async unlink(/** @type {import('node:fs').PathLike} */ filePath) {
          assertNoOpenEnumeration(filePath);
          await fsp.unlink(filePath);
        },
        async rmdir(/** @type {import('node:fs').PathLike} */ directoryPath) {
          assertNoOpenEnumeration(directoryPath);
          await fsp.rmdir(directoryPath);
        },
      })
    );
    const harness = await createHarness({ fsOps });
    await harness.operator.install();
    await harness.operator.uninstall();
    const nested = path.join(harness.layout.stateRoot, 'nested');
    await fsp.mkdir(nested, { mode: 0o700 });
    await Promise.all(
      Array.from({ length: 65 }, (_, index) =>
        fsp.writeFile(path.join(nested, `entry-${index}`), 'payload', {
          mode: 0o600,
        }),
      ),
    );

    await expect(
      harness.operator.purge({ confirmation: APP_ID }),
    ).resolves.toMatchObject({
      action: 'purge',
      outcome: 'purged',
    });
    expect(enumeratedDirectories).toEqual(new Set());
  });

  it('refuses a symlinked app-owned state anchor without touching its target', async () => {
    const harness = await createHarness();
    await harness.operator.install();
    await harness.operator.uninstall();
    const externalState = path.join(harness.root, 'external-state');
    await fsp.mkdir(externalState, { mode: 0o700 });
    await fsp.writeFile(path.join(externalState, 'keep.txt'), 'keep', {
      mode: 0o600,
    });
    await fsp.rm(harness.layout.stateRoot, { recursive: true });
    await fsp.symlink(externalState, harness.layout.stateRoot, 'dir');

    await expect(
      harness.operator.purge({ confirmation: APP_ID }),
    ).rejects.toMatchObject({
      code: 'systemd-user-service-purge-state-conflict',
    });
    await expect(
      fsp.readFile(path.join(externalState, 'keep.txt'), 'utf8'),
    ).resolves.toBe('keep');
    expect((await fsp.lstat(harness.layout.stateRoot)).isSymbolicLink()).toBe(
      true,
    );
  });

  it('resumes an authenticated rename-first purge after interruption', async () => {
    let interruptRemoval = true;
    const fsOps = /** @type {typeof fsp} */ (
      Object.assign(Object.create(fsp), {
        async unlink(/** @type {import('node:fs').PathLike} */ filePath) {
          const candidate = String(filePath);
          if (
            interruptRemoval &&
            candidate.includes('.wharfie-service-purge-v1.') &&
            path.basename(candidate) !== '.purging.json'
          ) {
            interruptRemoval = false;
            throw new Error('injected app purge interruption');
          }
          return await fsp.unlink(filePath);
        },
      })
    );
    const harness = await createHarness({ fsOps });
    await harness.operator.install();
    await harness.operator.uninstall();

    await expect(
      harness.operator.purge({ confirmation: APP_ID }),
    ).rejects.toMatchObject({
      code: 'systemd-user-service-purge-incomplete',
      remediation:
        'Retry service purge with the same --confirm-data-loss application ID.',
    });
    const tombstonePath = path.join(
      path.dirname(harness.layout.serviceRoot),
      `.wharfie-service-purge-v1.${APP_ID}`,
    );
    await expect(fsp.stat(harness.layout.serviceRoot)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(
      fsp.readFile(path.join(tombstonePath, '.purging.json'), 'utf8'),
    ).resolves.toContain('wharfie.systemd-user-service.purge-marker');

    await expect(
      harness.operator.purge({ confirmation: APP_ID }),
    ).resolves.toMatchObject({
      outcome: 'purged',
    });
    await expect(fsp.stat(tombstonePath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('preserves installed-uninstall identity after crashing past tombstone publication', async () => {
    const harness = await createHarness();
    await harness.operator.install();
    harness.state.now = 200;
    const originalUnlink = fsp.unlink.bind(fsp);
    let failCurrentUnlink = true;
    const unlink = jest
      .spyOn(fsp, 'unlink')
      .mockImplementation(async (value) => {
        if (String(value) === harness.layout.currentLink && failCurrentUnlink) {
          failCurrentUnlink = false;
          throw new Error('current unlink interrupted');
        }
        await originalUnlink(value);
      });

    await expect(harness.operator.uninstall()).rejects.toThrow(
      /current unlink interrupted/,
    );
    unlink.mockRestore();
    const interrupted = JSON.parse(
      await fsp.readFile(harness.layout.installationPath, 'utf8'),
    );
    expect(interrupted).toMatchObject({ state: 'uninstalled', updatedAt: 200 });
    await expect(fsp.stat(harness.layout.uninstallPath)).resolves.toBeDefined();
    await expect(fsp.lstat(harness.layout.currentLink)).resolves.toBeDefined();

    harness.state.now = 300;
    await expect(harness.operator.uninstall()).resolves.toMatchObject({
      outcome: 'uninstalled',
      health: 'absent',
    });
    const converged = JSON.parse(
      await fsp.readFile(harness.layout.installationPath, 'utf8'),
    );
    expect(converged).toMatchObject({ state: 'uninstalled', updatedAt: 200 });
  });
});

import { afterEach, jest } from '@jest/globals';
import { promises as fsp } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import createVanillaDB from '../../../src/storage/adapters/vanilla.js';
import { createControlDBClient } from '../../../src/storage/db.js';
import {
  LOCAL_APPLICATION_ACTIVATION_SORT_KEY,
  createLocalApplicationActivation,
  getLocalApplicationActivationPartitionKey,
} from '../../../src/ledger/local-application-activation.js';
import { inspectArtifactBytes } from '../../../src/host/packaged-artifact.js';
import { createSystemdUserServiceOperator } from '../../../src/service/systemd/systemd-user-service-manager.js';
import { createSystemdUserServiceLayout } from '../../../src/service/systemd/systemd-user-service.js';

export const REVISION_ID = `wrv1_${Buffer.alloc(32, 4).toString('base64url')}`;
export const APP_ID = 'service-demo';
export const TARGET = Object.freeze({
  nodeVersion: '24.13.1',
  platform: 'linux',
  architecture: 'x64',
  libc: 'glibc',
});
// CI can place these small, non-executing fixtures on a single-device filesystem.
export const SERVICE_TEST_TMPDIR =
  process.env.WHARFIE_SERVICE_TEST_TMPDIR || tmpdir();
/** @type {string[]} */
export const roots = [];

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
 * @returns {Promise<import('../../../src/storage/base.js').DBClient>} - Test DB.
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
export async function createHarness(options = {}) {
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
export async function eraseActivationRecord(harness) {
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
export async function readActivationRecord(harness) {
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

/** @param {{command: string, args: string[]}[]} calls - Recorded host commands. */
export function systemdMutations(calls) {
  return calls.filter(
    ({ command, args }) => command === 'systemctl' && args[1] !== 'show',
  );
}

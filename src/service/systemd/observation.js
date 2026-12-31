import path from 'node:path';

import { LocalApplicationActivationPhase } from '../../ledger/local-application-activation.js';
import { getBuildTargetId } from '../../contracts/build-target.js';
import { validateSystemdUserServiceInstallation } from './systemd-user-service.js';
import {
  hasCode,
  assertRealPath,
  readManagedTextFile,
  hasManagedServiceRoot,
  readReleaseByReference,
  readSelectedRelease,
  validateUninstallMarker,
  assertSameLayout,
} from './release-files.js';
import {
  inspectFixedUnitFile,
  verifyInstalledSelection,
} from './unit-driver.js';
import {
  SERVICE_STATUS_SCHEMA_VERSION,
  SERVICE_STATUS_KIND,
  isTransientObservationError,
  classifyHealth,
  createWiringView,
  releaseObservationKey,
} from './status.js';

/**
 * @returns {Readonly<Record<string, any>>} - JSON-safe unavailable manager view.
 */
function createUnavailableSystemdObservation() {
  return Object.freeze({
    loadState: 'unavailable',
    unitFileState: 'unknown',
    activeState: 'unknown',
    subState: 'unknown',
    result: 'unknown',
    mainPid: 0,
    execMainStatus: 0,
    fragmentPath: '',
    dropInPaths: '',
    needDaemonReload: null,
  });
}

/** @typedef {Readonly<Record<string, string>>} Layout */
/** @typedef {Readonly<Record<string, any>>} ServiceRecord */
/** @typedef {{pair: import('../../host/embedded/revision-runtime-assets.js').EmbeddedRevisionRuntimePair, layout: Readonly<Record<string, string>>, uid: number, filesystemUid: number}} ServiceContext */

/**
 * Read bounded, non-creating observations. The manager owns the runtime store and command deadlines.
 * @param {{
 *   fsOps: typeof import('node:fs').promises,
 *   inspectBytes: typeof import('../../host/packaged-artifact.js').inspectArtifactBytes,
 *   getFilesystemUid: () => number,
 *   readSystemd: (layout: Layout, timeoutMs?: number) => Promise<ServiceRecord>,
 *   remainingCommandTime: (deadline?: number) => number | undefined,
 *   observeRuntime: (layout: Layout, checks: {checkResidentOwner?: boolean, checkManualOwner?: boolean, rollbackBoundary?: boolean}) => Promise<ServiceRecord | null>,
 *   readLinger: (uid: number, timeoutMs?: number) => Promise<boolean>,
 *   readManagerUnitPaths: (timeoutMs?: number) => Promise<string[]>,
 * }} ports - Manager capabilities.
 * @returns {{
 *   readInstallation: (layout: Layout, uid: number, filesystemUid: number, target: unknown, readOptions?: {allowUninstalledTargetMismatch?: boolean}) => Promise<ServiceRecord | null>,
 *   readUninstallMarker: (context: ServiceContext, installation: ServiceRecord | null) => Promise<ServiceRecord | null>,
 *   observeInstallation: (installation: ServiceRecord, observationOptions?: {tolerateSystemdFailure?: boolean, integrity?: ServiceRecord, deadline?: number, guardedRollback?: boolean}) => Promise<Record<string, any>>,
 *   inspectStatusManagerPaths: (context: {layout: Layout}) => Promise<Readonly<{state: 'available'|'conflicting'|'unknown', includesFixedPath: boolean}>>,
 *   readStatusObservationSnapshot: (context: ServiceContext, activation: ServiceRecord | null, installation: ServiceRecord | null, marker: ServiceRecord | null, desired: Readonly<{artifactId: string, revisionId: string}>, admission?: import('../../ledger/records/quiescence-barrier.js').CoordinatorQuiescenceBarrierSnapshot | null, checkManualOwner?: boolean, checkResidentOwner?: boolean) => Promise<ServiceRecord>,
 *   readActivationRelease: (context: {pair: import('../../host/embedded/revision-runtime-assets.js').EmbeddedRevisionRuntimePair, layout: Layout, filesystemUid: number}, reference: Readonly<{artifactId: string, revisionId: string}>) => Promise<ServiceRecord>,
 *   readProjectionReleases: (context: {pair: import('../../host/embedded/revision-runtime-assets.js').EmbeddedRevisionRuntimePair, layout: Layout, filesystemUid: number}, projection: ServiceRecord) => Promise<{current: ServiceRecord, previous: ServiceRecord | null}>,
 * }} - Bound operations for this service manager.
 */
export function createServiceObservation({
  fsOps,
  inspectBytes,
  getFilesystemUid,
  readSystemd,
  remainingCommandTime,
  observeRuntime,
  readLinger,
  readManagerUnitPaths,
}) {
  /**
   * @param {Readonly<Record<string, string>>} layout - Expected layout.
   * @param {number} uid - Expected principal.
   * @param {number} filesystemUid - Expected managed-file owner.
   * @param {unknown} target - Exact packaged build target.
   * @param {{allowUninstalledTargetMismatch?: boolean}} [readOptions] - Narrow legacy tombstone policy.
   * @returns {Promise<Readonly<Record<string, any>> | null>} - Installation or null.
   */
  async function readInstallation(
    layout,
    uid,
    filesystemUid,
    target,
    readOptions = {},
  ) {
    if (!(await hasManagedServiceRoot(fsOps, layout, filesystemUid))) {
      return null;
    }
    let raw;
    try {
      raw = await readManagedTextFile({
        fsOps,
        filePath: layout.installationPath,
        label: 'Systemd user-service installation receipt',
        uid: filesystemUid,
      });
    } catch (error) {
      if (hasCode(error, 'ENOENT')) return null;
      throw error;
    }
    const installation = validateSystemdUserServiceInstallation(
      JSON.parse(raw),
    );
    assertSameLayout(layout, installation.layout);
    if (installation.principal.uid !== uid) {
      throw new Error(
        'Installed systemd user service belongs to a different local user ID.',
      );
    }
    const targetId = getBuildTargetId(target);
    const targetMismatch =
      getBuildTargetId(installation.current.target) !== targetId ||
      (installation.previous &&
        getBuildTargetId(installation.previous.target) !== targetId);
    if (
      targetMismatch &&
      !(
        readOptions.allowUninstalledTargetMismatch === true &&
        installation.state === 'uninstalled'
      )
    ) {
      throw new Error(
        'Installed systemd user service belongs to a different build target.',
      );
    }
    return installation;
  }

  /**
   * @param {{pair: import('../../host/embedded/revision-runtime-assets.js').EmbeddedRevisionRuntimePair, layout: Readonly<Record<string, string>>, uid: number, filesystemUid: number}} context - App context.
   * @param {Readonly<Record<string, any>> | null} installation - Optional exact receipt.
   * @returns {Promise<Readonly<Record<string, any>> | null>} - Retry marker.
   */
  async function readUninstallMarker(context, installation) {
    let raw;
    try {
      raw = await readManagedTextFile({
        fsOps,
        filePath: context.layout.uninstallPath,
        label: 'Systemd user-service uninstall marker',
        uid: context.filesystemUid,
      });
    } catch (error) {
      if (hasCode(error, 'ENOENT')) return null;
      throw error;
    }
    return validateUninstallMarker(JSON.parse(raw), {
      appId: context.pair.runtime.appId,
      unitName: context.layout.unitName,
      uid: context.uid,
      layout: context.layout,
      ...(installation
        ? {
            artifactId: installation.current.artifactId,
            revisionId: installation.current.revisionId,
          }
        : {}),
    });
  }

  /**
   * @param {Readonly<Record<string, any>>} installation - Installed state.
   * @param {{tolerateSystemdFailure?: boolean, integrity?: Readonly<Record<string, any>>, deadline?: number, guardedRollback?: boolean}} [observationOptions] - Probe policy.
   * @returns {Promise<Record<string, any>>} - Redacted status.
   */
  async function observeInstallation(installation, observationOptions = {}) {
    let integrity = observationOptions.integrity;
    if (!integrity) {
      try {
        integrity = await verifyInstalledSelection({
          fsOps,
          installation,
          inspectBytes,
          uid: Number(getFilesystemUid()),
        });
      } catch {
        integrity = Object.freeze({ status: 'invalid' });
      }
    }
    let systemd;
    try {
      systemd = await readSystemd(
        installation.layout,
        remainingCommandTime(observationOptions.deadline),
      );
    } catch (error) {
      if (observationOptions.tolerateSystemdFailure !== true) throw error;
      systemd = Object.freeze({
        loadState: 'unavailable',
        unitFileState: 'unknown',
        activeState: 'unknown',
        subState: 'unknown',
        result: 'unknown',
        mainPid: 0,
        execMainStatus: 0,
        fragmentPath: '',
        dropInPaths: '',
        needDaemonReload: null,
      });
    }
    const unitFile = await inspectFixedUnitFile({
      fsOps,
      layout: installation.layout,
      uid: Number(getFilesystemUid()),
    });
    const wiring = createWiringView(
      unitFile,
      integrity.status === 'verified' ? 'managed' : 'conflicting',
      systemd,
      installation.layout,
      true,
      false,
    );
    if (integrity.status === 'verified' && wiring.state !== 'managed') {
      integrity = Object.freeze({ status: 'invalid' });
    }
    let runtime;
    if (integrity.status !== 'verified') {
      runtime = Object.freeze({ status: 'UNAVAILABLE', session: 'unknown' });
    } else {
      try {
        runtime = await observeRuntime(installation.layout, {
          checkResidentOwner: observationOptions.guardedRollback,
        });
      } catch {
        runtime = Object.freeze({ status: 'UNAVAILABLE', session: 'unknown' });
      }
    }
    let linger = null;
    try {
      linger = await readLinger(
        installation.principal.uid,
        remainingCommandTime(observationOptions.deadline),
      );
    } catch {
      linger = null;
    }
    const persistence = Object.freeze({
      linger,
      unitEnabled: systemd.unitFileState === 'enabled',
      bootEnabled: linger === true && systemd.unitFileState === 'enabled',
    });
    const health = classifyHealth(
      installation,
      systemd,
      runtime,
      integrity,
      persistence,
    );
    return {
      schemaVersion: SERVICE_STATUS_SCHEMA_VERSION,
      kind: SERVICE_STATUS_KIND,
      appId: installation.appId,
      unit: installation.unitName,
      installation: {
        state: 'installed',
        activeArtifactId: installation.current.artifactId,
        activeRevisionId: installation.current.revisionId,
        previousArtifactId: installation.previous?.artifactId || null,
        previousRevisionId: installation.previous?.revisionId || null,
      },
      systemd,
      runtime,
      integrity,
      wiring,
      persistence,
      health,
    };
  }

  /**
   * Observe the three mutable runtime roots required by an installed
   * projection without creating any of them.
   * @param {{layout: Readonly<Record<string, string>>, filesystemUid: number}} context - App context.
   * @returns {Promise<Readonly<{state: 'managed'|'absent'|'conflicting'|'unknown', controlExists: boolean}>>} - Root observation.
   */
  async function inspectStatusStateRoots(context) {
    let controlExists = true;
    /** @type {'managed'|'absent'|'conflicting'|'unknown'} */
    let state = 'managed';
    for (const [directory, label] of [
      [context.layout.controlPath, 'Systemd user-service control root'],
      [context.layout.stateRoot, 'Systemd user-service state root'],
      [
        context.layout.applicationStatePath,
        'Systemd user-service application-state root',
      ],
    ]) {
      try {
        await assertRealPath(
          fsOps,
          directory,
          'directory',
          label,
          context.filesystemUid,
        );
      } catch (error) {
        if (
          directory === context.layout.controlPath &&
          hasCode(error, 'ENOENT')
        ) {
          controlExists = false;
        }
        if (hasCode(error, 'ENOENT')) {
          if (state === 'managed') state = 'absent';
          continue;
        }
        if (isTransientObservationError(error)) {
          if (state !== 'conflicting') state = 'unknown';
          continue;
        }
        state = 'conflicting';
      }
    }
    return Object.freeze({ state, controlExists });
  }

  /**
   * Read the selector as an explicit four-way observation. A malformed or
   * unauthorized selector is stable conflict; transient resource failures are
   * retained as unknown.
   * @param {{pair: import('../../host/embedded/revision-runtime-assets.js').EmbeddedRevisionRuntimePair, layout: Readonly<Record<string, string>>, filesystemUid: number}} context - App context.
   * @returns {Promise<Readonly<Record<string, any>>>} - Selector observation.
   */
  async function inspectStatusSelection(context) {
    try {
      const release = await readSelectedRelease({
        fsOps,
        layout: context.layout,
        inspectBytes,
        uid: context.filesystemUid,
        target: context.pair.runtime.target,
      });
      return release
        ? Object.freeze({ state: 'verified', release })
        : Object.freeze({ state: 'absent' });
    } catch (error) {
      return Object.freeze({
        state: isTransientObservationError(error) ? 'unknown' : 'conflicting',
      });
    }
  }

  /**
   * Inspect the live manager search path and any lower-priority unit-name
   * claimant without creating the fixed unit directory.
   * @param {{layout: Readonly<Record<string, string>>}} context - App context.
   * @returns {Promise<Readonly<{state: 'available'|'conflicting'|'unknown', includesFixedPath: boolean}>>} - Manager-path observation.
   */
  async function inspectStatusManagerPaths(context) {
    let unitPaths;
    try {
      unitPaths = await readManagerUnitPaths();
    } catch {
      return Object.freeze({
        state: 'unknown',
        includesFixedPath: false,
      });
    }
    for (const unitDirectory of unitPaths) {
      const candidate = path.join(unitDirectory, context.layout.unitName);
      if (candidate === context.layout.unitPath) continue;
      try {
        await fsOps.lstat(candidate);
      } catch (error) {
        if (hasCode(error, 'ENOENT')) continue;
        return Object.freeze({
          state: isTransientObservationError(error) ? 'unknown' : 'conflicting',
          includesFixedPath: unitPaths.includes(
            path.dirname(context.layout.unitPath),
          ),
        });
      }
      return Object.freeze({
        state: 'conflicting',
        includesFixedPath: unitPaths.includes(
          path.dirname(context.layout.unitPath),
        ),
      });
    }
    return Object.freeze({
      state: 'available',
      includesFixedPath: unitPaths.includes(
        path.dirname(context.layout.unitPath),
      ),
    });
  }

  /**
   * Capture every raw input used by status and desired-convergence
   * classification while the existing operation lock is held. The snapshot
   * performs no staging, publication, reload, enablement, or activation write.
   * @param {{pair: import('../../host/embedded/revision-runtime-assets.js').EmbeddedRevisionRuntimePair, layout: Readonly<Record<string, string>>, uid: number, filesystemUid: number}} context - App context.
   * @param {Readonly<Record<string, any>> | null} activation - Durable activation.
   * @param {Readonly<Record<string, any>> | null} installation - Physical receipt.
   * @param {Readonly<Record<string, any>> | null} marker - Uninstall marker.
   * @param {Readonly<{artifactId: string, revisionId: string}>} desired - Invoking SEA identity.
   * @param {import('../../ledger/records/quiescence-barrier.js').CoordinatorQuiescenceBarrierSnapshot | null} [admission] - Durable admission barrier.
   * @param {boolean} [checkManualOwner] - Include local owner proof for a retained managed drain.
   * @param {boolean} [checkResidentOwner] - Check a killed resident on retained rollback preflight.
   * @returns {Promise<Readonly<Record<string, any>>>} - Coherent read-only snapshot.
   */
  async function readStatusObservationSnapshot(
    context,
    activation,
    installation,
    marker,
    desired,
    admission = null,
    checkManualOwner = false,
    checkResidentOwner = false,
  ) {
    const unitFile = await inspectFixedUnitFile({
      fsOps,
      layout: context.layout,
      uid: context.filesystemUid,
    });
    const stateRoots = await inspectStatusStateRoots(context);
    const selected = await inspectStatusSelection(context);

    let systemd;
    let systemdAvailable = true;
    try {
      systemd = await readSystemd(context.layout);
    } catch {
      systemdAvailable = false;
      systemd = createUnavailableSystemdObservation();
    }

    const manager = await inspectStatusManagerPaths(context);
    let linger;
    let lingerAvailable = true;
    try {
      linger = await readLinger(context.uid);
    } catch {
      lingerAvailable = false;
      linger = null;
    }

    let runtime = null;
    let runtimeAvailable = true;
    if (stateRoots.controlExists) {
      try {
        runtime = await observeRuntime(context.layout, {
          checkResidentOwner,
          checkManualOwner:
            checkManualOwner &&
            activation?.phase === LocalApplicationActivationPhase.QUIESCENT &&
            admission?.state === 'CLOSED' &&
            systemd.activeState === 'inactive' &&
            systemd.subState === 'dead' &&
            systemd.mainPid === 0,
        });
      } catch {
        runtimeAvailable = false;
        runtime = Object.freeze({
          status: 'UNAVAILABLE',
          session: 'unknown',
        });
      }
    }

    /** @type {Map<string, Readonly<Record<string, any>>>} */
    const releases = new Map();
    const references = [
      activation?.selected,
      activation?.desired,
      activation?.rollbackCandidate,
      activation?.transition?.source,
      activation?.transition?.target,
      installation?.current,
      installation?.previous,
    ].filter(Boolean);
    for (const reference of references) {
      const key = releaseObservationKey(reference);
      if (releases.has(key)) continue;
      try {
        releases.set(
          key,
          Object.freeze({
            state: 'verified',
            release: await readActivationRelease(context, reference),
          }),
        );
      } catch (error) {
        releases.set(
          key,
          Object.freeze({
            state: isTransientObservationError(error)
              ? 'unknown'
              : 'conflicting',
          }),
        );
      }
    }

    return Object.freeze({
      layout: context.layout,
      desired,
      activation,
      admission,
      installation,
      marker,
      unitFile,
      stateRoots,
      selected,
      systemd,
      systemdAvailable,
      manager,
      linger,
      lingerAvailable,
      runtime,
      runtimeAvailable,
      releases,
    });
  }

  /**
   * @param {{pair: import('../../host/embedded/revision-runtime-assets.js').EmbeddedRevisionRuntimePair, layout: Readonly<Record<string, string>>, filesystemUid: number}} context - App context.
   * @param {Readonly<{artifactId: string, revisionId: string}>} reference - Activation release reference.
   * @returns {Promise<Readonly<Record<string, any>>>} - Exact immutable release.
   */
  async function readActivationRelease(context, reference) {
    return await readReleaseByReference({
      fsOps,
      layout: context.layout,
      inspectBytes,
      uid: context.filesystemUid,
      target: context.pair.runtime.target,
      reference,
    });
  }

  /**
   * @param {{pair: import('../../host/embedded/revision-runtime-assets.js').EmbeddedRevisionRuntimePair, layout: Readonly<Record<string, string>>, filesystemUid: number}} context - App context.
   * @param {Readonly<Record<string, any>>} projection - Current/previous activation projection.
   * @returns {Promise<{current: Readonly<Record<string, any>>, previous: Readonly<Record<string, any>> | null}>} - Verified release records.
   */
  async function readProjectionReleases(context, projection) {
    if (projection.appId !== context.pair.runtime.appId) {
      throw new Error(
        'Systemd activation projection belongs to a different application.',
      );
    }
    const current = await readActivationRelease(context, projection.current);
    const previous = projection.previous
      ? await readActivationRelease(context, projection.previous)
      : null;
    return { current, previous };
  }

  return {
    readInstallation,
    readUninstallMarker,
    observeInstallation,
    inspectStatusManagerPaths,
    readStatusObservationSnapshot,
    readActivationRelease,
    readProjectionReleases,
  };
}

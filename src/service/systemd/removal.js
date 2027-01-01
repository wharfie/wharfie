import { createHash } from 'node:crypto';
import path from 'node:path';

import { isLocalAdmission } from '../../ledger/records/local-admission.js';
import { LedgerServiceLifecycleStatus } from '../../ledger/ledger-service-lifecycle.js';
import { LocalApplicationActivationPhase } from '../../ledger/local-application-activation.js';
import {
  createSystemdUserServiceInstallation,
  createSystemdUserServiceUnit,
} from './systemd-user-service.js';
import {
  SYSTEMD_USER_SERVICE_RELEASE_PRUNE_MAX_ARTIFACT_BYTES,
  createSystemdUserServiceReleasePruneReceipt,
  createSystemdUserServiceReleasePruneTombstoneName,
} from './systemd-user-service-release-prune.js';
import {
  UNINSTALL_MARKER_KIND,
  UNINSTALL_MARKER_SCHEMA_VERSION,
  ATOMIC_PUBLICATION_TOKEN_PATTERN,
  syncDirectory,
  assertRealPath,
  ensureManagedServiceRoot,
  hasManagedServiceRoot,
  lstatIfPresent,
  writeFileAtomic,
  hasSameArtifactBytes,
  hasSameReleaseReference,
  readImmutableRelease,
  readSelectedRelease,
  inspectReleasePruneNamespace,
  removeReleaseStageTemporary,
  removeReleasePruneTombstone,
  validateUninstallMarker,
} from './release-files.js';
import {
  PURGE_RETRY_REMEDIATION,
  SERVICE_PURGE_MARKER_NAME,
  createServicePurgeError,
  isServicePurgeError,
  inspectServicePurgeRoots,
  createServicePurgeMarker,
  readServicePurgeMarker,
  inspectServicePurgeTopLevel,
  removeStaleServicePurgeMarkerTemps,
  removeServicePurgeTombstone,
} from './purge-files.js';
import {
  ensureManagedUnitDirectory,
  inspectFixedUnitFile,
  hasExpectedUnitSource,
  hasExpectedEffectiveUnit,
  assertNoForeignEffectiveUnit,
} from './unit-driver.js';
import {
  SERVICE_RESULT_SCHEMA_VERSION,
  SERVICE_RESULT_KIND,
  getActivationAuthority,
  classifyStatusSnapshotBlocker,
  hasExactPhysicalProjection,
  hasPendingServiceDrain,
} from './status.js';
import { ACTIVATION_RECOVERY_REMEDIATION } from './upgrade.js';

const PRUNE_RECOVERY_REMEDIATION =
  'Run service recover before retrying service prune.';
const PRUNE_RETRY_REMEDIATION =
  'Retry service prune from the exact selected SEA.';
const PRUNE_UNINSTALL_REMEDIATION =
  'Rerun service uninstall before retrying service prune.';
const PRUNE_MISSING_ACTIVATION_REMEDIATION =
  'Run service install or service converge from the exact selected SEA before retrying service prune.';
const PURGE_CONFIRMATION_REMEDIATION =
  'Repeat the embedded application ID with --confirm-data-loss.';
const PURGE_UNINSTALL_REMEDIATION =
  'Run service uninstall before retrying service purge.';
const RELEASE_PRUNE_ERRORS = new WeakSet();

/**
 * @param {string} code - Stable local prune failure code.
 * @param {string} message - Secret-free failure text.
 * @param {unknown} [cause] - Internal cause.
 * @param {string} [remediation] - Exact static retry guidance.
 * @returns {Error} - Tagged operation error.
 */
function createReleasePruneError(code, message, cause, remediation) {
  const error = new Error(message, cause === undefined ? {} : { cause });
  error.name = 'SystemdUserServiceReleasePruneError';
  Object.assign(error, {
    code,
    ...(remediation ? { remediation } : {}),
  });
  RELEASE_PRUNE_ERRORS.add(error);
  return error;
}

/**
 * @param {unknown} error - Candidate already-sanitized prune failure.
 * @returns {boolean} - Whether the failure was created by this module.
 */
function isReleasePruneError(error) {
  return error instanceof Error && RELEASE_PRUNE_ERRORS.has(error);
}

/** @typedef {Readonly<Record<string, string>>} Layout */
/** @typedef {Readonly<Record<string, any>>} ServiceRecord */
/** @typedef {{pair: import('../../host/embedded/revision-runtime-assets.js').EmbeddedRevisionRuntimePair, layout: Readonly<Record<string, string>>, uid: number, filesystemUid: number}} ServiceContext */

/**
 * Prune unprotected releases, remove wiring, or purge confirmed quiescent data under one service lock.
 * @param {{
 *   fsOps: typeof import('node:fs').promises,
 *   resolveContext: () => Promise<ServiceContext>,
 *   inspectBytes: typeof import('../../host/packaged-artifact.js').inspectArtifactBytes,
 *   artifactPath: string,
 *   readControlStateSnapshot: (context: {pair: import('../../host/embedded/revision-runtime-assets.js').EmbeddedRevisionRuntimePair, layout: Layout, filesystemUid: number}, includeDrain?: boolean) => Promise<Readonly<{activation: ServiceRecord | null, admission: import('../../ledger/records/quiescence-barrier.js').CoordinatorQuiescenceBarrierSnapshot | null, close?:Readonly<Record<string,any>>|null}>>,
 *   readInstallation: (layout: Layout, uid: number, filesystemUid: number, target: unknown, readOptions?: {allowUninstalledTargetMismatch?: boolean}) => Promise<ServiceRecord | null>,
 *   readUninstallMarker: (context: ServiceContext, installation: ServiceRecord | null) => Promise<ServiceRecord | null>,
 *   readProjectionReleases: (context: ServiceContext, projection: ServiceRecord) => Promise<{current: ServiceRecord, previous: ServiceRecord | null}>,
 *   readStatusObservationSnapshot: (context: ServiceContext, activation: ServiceRecord | null, installation: ServiceRecord | null, marker: ServiceRecord | null, desired: Readonly<{artifactId: string, revisionId: string}>, admission?: import('../../ledger/records/quiescence-barrier.js').CoordinatorQuiescenceBarrierSnapshot | null, checkManualOwner?: boolean, checkResidentOwner?: boolean) => Promise<ServiceRecord>,
 *   withRemovalLock: (context: ServiceContext, handler: () => Promise<Record<string, any>>) => Promise<Record<string, any>>,
 *   readSystemd: (layout: Layout, timeoutMs?: number) => Promise<ServiceRecord>,
 *   assertNoOtherUnitClaims: (layout: Layout, unitPaths: string[]) => Promise<void>,
 *   readManagerUnitPaths: (timeoutMs?: number) => Promise<string[]>,
 *   readPurgeRuntime: (context: {pair: import('../../host/embedded/revision-runtime-assets.js').EmbeddedRevisionRuntimePair,layout:Layout}) => Promise<ServiceRecord | null>,
 *   assertPurgeDurableWorkQuiescent: (context: {pair: import('../../host/embedded/revision-runtime-assets.js').EmbeddedRevisionRuntimePair, layout: Layout, filesystemUid: number}) => Promise<void>,
 *   createToken: () => string,
 *   systemctl: (args: string[], timeoutMs?: number) => Promise<{stdout: string, stderr: string}>,
 *   waitForSystemdInactive: (installation: ServiceRecord, timeoutMs: number, resetFailure?: boolean) => Promise<ServiceRecord>,
 *   stopTimeoutMs: number,
 *   now: () => number,
 * }} ports - Manager capabilities.
 * @returns {{
 *   prune: () => Promise<Record<string, any>>,
 *   purge: (input?: {confirmation?: string}) => Promise<Record<string, any>>,
 *   uninstall: () => Promise<Record<string, any>>,
 * }} - Bound operations for this service manager.
 */
export function createRemovalOperations({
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
}) {
  /**
   * Remove only a private regular temp file left by this process's atomic
   * uninstall-marker publication after a hard crash. The operation lock makes
   * a matching publication stale; every other service-root entry remains
   * potential durable application state and is never ignored.
   * @param {{layout: Readonly<Record<string, string>>, filesystemUid: number}} context - Exact managed root.
   * @returns {Promise<void>} - Resolves after stale marker temps are removed.
   */
  async function removeStaleUninstallMarkerTemps(context) {
    if (
      !(await hasManagedServiceRoot(
        fsOps,
        context.layout,
        context.filesystemUid,
      ))
    ) {
      return;
    }
    const prefix = `.${path.basename(context.layout.uninstallPath)}.`;
    const suffix = '.tmp';
    let removed = false;
    for (const entry of await fsOps.readdir(context.layout.serviceRoot)) {
      if (!entry.startsWith(prefix) || !entry.endsWith(suffix)) continue;
      const token = entry.slice(prefix.length, -suffix.length);
      if (!ATOMIC_PUBLICATION_TOKEN_PATTERN.test(token)) continue;
      const temporary = path.join(context.layout.serviceRoot, entry);
      await assertRealPath(
        fsOps,
        temporary,
        'file',
        'Stale systemd user-service uninstall-marker publication',
        context.filesystemUid,
      );
      await fsOps.unlink(temporary);
      removed = true;
    }
    if (removed) {
      await syncDirectory(fsOps, context.layout.serviceRoot);
    }
  }

  /**
   * @param {{pair: import('../../host/embedded/revision-runtime-assets.js').EmbeddedRevisionRuntimePair, layout: Readonly<Record<string, string>>}} context - App context.
   * @param {'uninstalled'|'orphan-reconciled'|'already-uninstalled'} outcome - Converged result.
   * @returns {Record<string, any>} - Data-preserving uninstall receipt.
   */
  function createUninstallReceipt(context, outcome) {
    return {
      schemaVersion: SERVICE_RESULT_SCHEMA_VERSION,
      kind: SERVICE_RESULT_KIND,
      action: 'uninstall',
      requestStatus: 'fulfilled',
      appId: context.pair.runtime.appId,
      outcome,
      unit: context.layout.unitName,
      health: 'absent',
      activeArtifactId: null,
      activeRevisionId: null,
      rollbackArtifactId: null,
      rollbackRevisionId: null,
      preserved: {
        releases: context.layout.releasesRoot,
        state: context.layout.stateRoot,
      },
    };
  }

  /**
   * @param {{pair: import('../../host/embedded/revision-runtime-assets.js').EmbeddedRevisionRuntimePair, layout: Readonly<Record<string, string>>}} context - App context.
   * @param {'purged'|'already-purged'} outcome - Converged result.
   * @returns {Record<string, any>} - Destructive app-data purge receipt.
   */
  function createPurgeReceipt(context, outcome) {
    return {
      schemaVersion: SERVICE_RESULT_SCHEMA_VERSION,
      kind: SERVICE_RESULT_KIND,
      action: 'purge',
      requestStatus: 'fulfilled',
      appId: context.pair.runtime.appId,
      outcome,
      unit: context.layout.unitName,
      health: 'absent',
      activeArtifactId: null,
      activeRevisionId: null,
      rollbackArtifactId: null,
      rollbackRevisionId: null,
    };
  }

  /**
   * Remove only fully verified local release copies outside the settled ACTIVE
   * selected/rollback authority. The app-scoped kernel lock spans the durable
   * snapshot, complete bounded namespace preflight, rename-first deletion, and
   * final verification.
   * @returns {Promise<Record<string, any>>} - Stable release-prune receipt.
   */
  async function prune() {
    try {
      const context = await resolveContext();
      return await withRemovalLock(context, async () => {
        const artifact = await inspectBytes(artifactPath);
        const invoking = Object.freeze({
          artifactId: artifact.artifactId,
          revisionId: context.pair.runtime.revisionId,
        });
        const { activation, admission } =
          await readControlStateSnapshot(context);
        if (!activation) {
          throw createReleasePruneError(
            'systemd-user-service-prune-state-conflict',
            'Systemd user-service release pruning requires an existing activation; run service install or service converge from the exact selected SEA.',
            undefined,
            PRUNE_MISSING_ACTIVATION_REMEDIATION,
          );
        }
        if (
          activation.phase !== LocalApplicationActivationPhase.ACTIVE ||
          !activation.selected ||
          admission?.state === 'CLOSED'
        ) {
          throw createReleasePruneError(
            'systemd-user-service-prune-recovery-required',
            hasPendingServiceDrain(admission)
              ? 'Systemd user-service release pruning cannot run while a service drain is pending.'
              : admission?.state === 'CLOSED'
                ? 'Systemd user-service release pruning cannot run while admission is closed.'
                : 'Systemd user-service release pruning requires one settled ACTIVE activation.',
            undefined,
            PRUNE_RECOVERY_REMEDIATION,
          );
        }
        if (!hasSameReleaseReference(activation.selected, invoking)) {
          throw createReleasePruneError(
            'systemd-user-service-prune-state-conflict',
            'Service prune must be invoked by the exact currently selected SEA.',
          );
        }
        const installation = await readInstallation(
          context.layout,
          context.uid,
          context.filesystemUid,
          context.pair.runtime.target,
        );
        if (!installation) {
          throw createReleasePruneError(
            'systemd-user-service-prune-state-conflict',
            'Systemd user-service release pruning requires an exact installation receipt.',
          );
        }
        const marker = await readUninstallMarker(context, installation);
        if (marker) {
          throw createReleasePruneError(
            'systemd-user-service-prune-uninstall-recovery-required',
            'Systemd user-service uninstall is incomplete; rerun service uninstall before pruning releases.',
            undefined,
            PRUNE_UNINSTALL_REMEDIATION,
          );
        }
        const projection = Object.freeze({
          appId: context.pair.runtime.appId,
          current: activation.selected,
          previous: activation.rollbackCandidate,
        });
        const releases = await readProjectionReleases(context, projection);
        if (
          !hasSameReleaseReference(installation.current, projection.current) ||
          !hasSameReleaseReference(
            installation.previous,
            projection.previous,
          ) ||
          JSON.stringify(installation.current) !==
            JSON.stringify(releases.current) ||
          (releases.previous
            ? JSON.stringify(installation.previous) !==
              JSON.stringify(releases.previous)
            : installation.previous !== null)
        ) {
          throw createReleasePruneError(
            'systemd-user-service-prune-state-conflict',
            'Systemd user-service installation receipt disagrees with settled release authority.',
          );
        }
        const snapshot = await readStatusObservationSnapshot(
          context,
          activation,
          installation,
          marker,
          invoking,
          admission,
        );
        const blocker = classifyStatusSnapshotBlocker(
          snapshot,
          getActivationAuthority(activation),
        );
        if (blocker !== null || !snapshot.manager.includesFixedPath) {
          throw createReleasePruneError(
            'systemd-user-service-prune-state-conflict',
            'Systemd user-service physical state is not coherent enough to prune releases.',
          );
        }
        if (installation.state === 'installed') {
          if (
            !hasExactPhysicalProjection(
              snapshot,
              projection.current,
              projection.previous,
            )
          ) {
            throw createReleasePruneError(
              'systemd-user-service-prune-state-conflict',
              'Installed systemd user-service projection is not exact enough to prune releases.',
            );
          }
        } else if (
          snapshot.stateRoots.state !== 'managed' ||
          snapshot.selected.state !== 'absent' ||
          snapshot.unitFile.state !== 'absent' ||
          snapshot.systemd.loadState !== 'not-found' ||
          snapshot.systemd.activeState !== 'inactive' ||
          snapshot.systemd.mainPid !== 0 ||
          snapshot.systemd.needDaemonReload !== false
        ) {
          throw createReleasePruneError(
            'systemd-user-service-prune-state-conflict',
            'Uninstalled systemd user-service projection is not inert enough to prune releases.',
          );
        }

        let namespace;
        try {
          namespace = await inspectReleasePruneNamespace({
            fsOps,
            layout: context.layout,
            inspectBytes,
            uid: context.filesystemUid,
          });
        } catch (error) {
          throw createReleasePruneError(
            'systemd-user-service-prune-release-invalid',
            'Systemd user-service release namespace failed bounded integrity verification.',
            error,
          );
        }
        const protectedReferences = [
          projection.current,
          projection.previous,
        ].filter(Boolean);
        const retained = namespace.releases.filter((release) =>
          protectedReferences.some((reference) =>
            hasSameReleaseReference(release, reference),
          ),
        );
        if (retained.length !== protectedReferences.length) {
          throw createReleasePruneError(
            'systemd-user-service-prune-state-conflict',
            'Systemd user-service release namespace is missing settled authority.',
          );
        }
        const candidates = namespace.releases.filter(
          (release) =>
            !protectedReferences.some((reference) =>
              hasSameReleaseReference(release, reference),
            ),
        );

        let resumedPruneCount = 0;
        let recoveredStagingCount = 0;
        /** @type {Array<Readonly<{artifactId: string, revisionId: string, artifactBytes: number}>>} */
        const removed = [];
        try {
          for (const stagingTemporary of namespace.stagingTemps) {
            await removeReleaseStageTemporary({
              fsOps,
              layout: context.layout,
              uid: context.filesystemUid,
              name: path.basename(stagingTemporary.directory),
            });
            recoveredStagingCount += 1;
          }
          for (const tombstone of namespace.tombstones) {
            await removeReleasePruneTombstone({
              fsOps,
              layout: context.layout,
              inspectBytes,
              uid: context.filesystemUid,
              name: path.basename(tombstone.directory),
            });
            resumedPruneCount += 1;
          }
          for (const candidate of candidates) {
            const reverified = await readImmutableRelease({
              fsOps,
              layout: context.layout,
              inspectBytes,
              uid: context.filesystemUid,
              artifactId: candidate.artifactId,
              revisionId: candidate.revisionId,
              maximumArtifactBytes:
                SYSTEMD_USER_SERVICE_RELEASE_PRUNE_MAX_ARTIFACT_BYTES,
            });
            if (JSON.stringify(reverified) !== JSON.stringify(candidate)) {
              throw new Error(
                'Systemd user-service release changed after prune preflight.',
              );
            }
            const releaseDirectory = path.join(
              context.layout.releasesRoot,
              candidate.artifactId,
            );
            const tombstoneName =
              createSystemdUserServiceReleasePruneTombstoneName(candidate);
            await fsOps.rename(
              releaseDirectory,
              path.join(context.layout.releasesRoot, tombstoneName),
            );
            await syncDirectory(fsOps, context.layout.releasesRoot);
            await removeReleasePruneTombstone({
              fsOps,
              layout: context.layout,
              inspectBytes,
              uid: context.filesystemUid,
              name: tombstoneName,
            });
            removed.push(
              Object.freeze({
                artifactId: candidate.artifactId,
                revisionId: candidate.revisionId,
                artifactBytes: candidate.size,
              }),
            );
          }
        } catch (error) {
          throw createReleasePruneError(
            'systemd-user-service-prune-incomplete',
            'Systemd user-service release pruning was interrupted and is safe to retry.',
            error,
            PRUNE_RETRY_REMEDIATION,
          );
        }

        let finalNamespace;
        try {
          finalNamespace = await inspectReleasePruneNamespace({
            fsOps,
            layout: context.layout,
            inspectBytes,
            uid: context.filesystemUid,
          });
        } catch (error) {
          throw createReleasePruneError(
            'systemd-user-service-prune-incomplete',
            'Systemd user-service release pruning completed mutations but final verification failed.',
            error,
            PRUNE_RETRY_REMEDIATION,
          );
        }
        if (
          finalNamespace.tombstones.length !== 0 ||
          finalNamespace.stagingTemps.length !== 0 ||
          finalNamespace.releases.length !== protectedReferences.length ||
          finalNamespace.releases.some(
            (release) =>
              !protectedReferences.some((reference) =>
                hasSameReleaseReference(release, reference),
              ),
          )
        ) {
          throw createReleasePruneError(
            'systemd-user-service-prune-incomplete',
            'Systemd user-service release pruning did not converge on the protected release set.',
            undefined,
            PRUNE_RETRY_REMEDIATION,
          );
        }
        const removedArtifactBytes = removed.reduce(
          (total, release) => total + release.artifactBytes,
          0,
        );
        return createSystemdUserServiceReleasePruneReceipt({
          appId: context.pair.runtime.appId,
          outcome:
            removed.length === 0 &&
            resumedPruneCount === 0 &&
            recoveredStagingCount === 0
              ? 'nothing-to-prune'
              : 'pruned',
          installationState: installation.state,
          selected: projection.current,
          rollback: projection.previous,
          scannedReleaseCount: namespace.releases.length,
          retainedReleaseCount: retained.length,
          remainingReleaseCount: finalNamespace.releases.length,
          removed,
          removedCount: removed.length,
          removedArtifactBytes,
          resumedPruneCount,
          recoveredStagingCount,
        });
      });
    } catch (error) {
      if (isReleasePruneError(error)) throw error;
      throw createReleasePruneError(
        'systemd-user-service-prune-operation-failed',
        'Systemd user-service release pruning failed before a safe result was available.',
        error,
      );
    }
  }

  /**
   * Require independently absent systemd wiring before destructive app-data
   * cleanup. Purge never performs uninstall as a side effect.
   * @param {{layout: Readonly<Record<string, string>>, filesystemUid: number}} context - Fixed application context.
   * @returns {Promise<void>} - Resolves only for fresh physical absence.
   */
  async function assertPurgeWiringAbsent(context) {
    const unitFile = await inspectFixedUnitFile({
      fsOps,
      layout: context.layout,
      uid: context.filesystemUid,
    });
    const systemd = await readSystemd(context.layout);
    const wantsPath = path.join(
      path.dirname(context.layout.unitPath),
      'default.target.wants',
      context.layout.unitName,
    );
    const wantsEntry = await lstatIfPresent(fsOps, wantsPath);
    if (
      unitFile.state !== 'absent' ||
      wantsEntry !== null ||
      systemd.loadState !== 'not-found' ||
      systemd.activeState !== 'inactive' ||
      systemd.mainPid !== 0 ||
      systemd.dropInPaths !== '' ||
      systemd.needDaemonReload !== false
    ) {
      throw createServicePurgeError(
        'systemd-user-service-purge-uninstall-required',
        'Systemd user-service purge requires coherently absent service wiring.',
        undefined,
        PURGE_UNINSTALL_REMEDIATION,
      );
    }
    try {
      await assertNoOtherUnitClaims(
        context.layout,
        await readManagerUnitPaths(),
      );
    } catch (error) {
      throw createServicePurgeError(
        'systemd-user-service-purge-state-conflict',
        'Systemd user-service purge found another claim on its unit name.',
        error,
      );
    }
  }

  /**
   * Require no live manual/resident owner before removing its durable store.
   * @param {{pair: import('../../host/embedded/revision-runtime-assets.js').EmbeddedRevisionRuntimePair, layout: Readonly<Record<string, string>>}} context - Fixed application context.
   * @returns {Promise<void>} - Resolves only for absent or stopped ownership.
   */
  async function assertPurgeRuntimeInactive(context) {
    let runtime;
    try {
      runtime = await readPurgeRuntime(context);
    } catch (error) {
      throw createServicePurgeError(
        'systemd-user-service-purge-runtime-active',
        'Systemd user-service purge could not prove the local runtime inactive.',
        error,
      );
    }
    if (
      runtime !== null &&
      !(
        runtime.status === LedgerServiceLifecycleStatus.STOPPED &&
        runtime.ownerKind === undefined &&
        runtime.session === 'absent' &&
        runtime.currentOwner === false
      )
    ) {
      throw createServicePurgeError(
        'systemd-user-service-purge-runtime-active',
        'Systemd user-service purge requires no live local runtime owner.',
      );
    }
  }

  /**
   * Permanently remove one coherently uninstalled application's releases,
   * ledger, payloads, and application state. This command is serialized with
   * service operations and requires no concurrent ordinary SEA command.
   * @param {{confirmation?: string}} [input] - Typed destructive confirmation.
   * @returns {Promise<Record<string, any>>} - Stable app-data purge receipt.
   */
  async function purge(input = {}) {
    let mutationStarted = false;
    try {
      const context = await resolveContext();
      if (
        !input ||
        typeof input !== 'object' ||
        Array.isArray(input) ||
        Object.keys(input).length !== 1 ||
        input.confirmation !== context.pair.runtime.appId
      ) {
        throw createServicePurgeError(
          'systemd-user-service-purge-confirmation-required',
          'Systemd user-service purge requires the exact embedded application ID with --confirm-data-loss.',
          undefined,
          PURGE_CONFIRMATION_REMEDIATION,
        );
      }
      return await withRemovalLock(context, async () => {
        await assertPurgeWiringAbsent(context);
        let roots = await inspectServicePurgeRoots(
          fsOps,
          context.layout,
          context.filesystemUid,
        );
        if (roots.tombstone !== null) {
          mutationStarted = true;
          await removeServicePurgeTombstone({
            fsOps,
            tombstonePath: roots.tombstonePath,
            context,
            filesystemUid: context.filesystemUid,
            rootDevice: roots.tombstone.dev,
          });
          roots = await inspectServicePurgeRoots(
            fsOps,
            context.layout,
            context.filesystemUid,
          );
          if (roots.applicationRoot !== null || roots.tombstone !== null) {
            throw new Error(
              'Systemd user-service purge retry did not establish absence.',
            );
          }
          return createPurgeReceipt(context, 'purged');
        }
        if (roots.applicationRoot === null) {
          return createPurgeReceipt(context, 'already-purged');
        }

        const installation = await readInstallation(
          context.layout,
          context.uid,
          context.filesystemUid,
          context.pair.runtime.target,
          { allowUninstalledTargetMismatch: true },
        );
        if (!installation || installation.state !== 'uninstalled') {
          throw createServicePurgeError(
            'systemd-user-service-purge-uninstall-required',
            'Systemd user-service purge requires an exact uninstalled receipt.',
            undefined,
            PURGE_UNINSTALL_REMEDIATION,
          );
        }
        for (const [directory, label] of [
          [context.layout.stateRoot, 'Systemd user-service state root'],
          [context.layout.releasesRoot, 'Systemd user-service releases root'],
        ]) {
          await assertRealPath(
            fsOps,
            directory,
            'directory',
            label,
            context.filesystemUid,
          );
        }
        if (await readUninstallMarker(context, installation)) {
          throw createServicePurgeError(
            'systemd-user-service-purge-uninstall-required',
            'Systemd user-service uninstall recovery is incomplete.',
            undefined,
            PURGE_UNINSTALL_REMEDIATION,
          );
        }
        if (
          (await lstatIfPresent(fsOps, context.layout.currentLink)) !== null
        ) {
          throw createServicePurgeError(
            'systemd-user-service-purge-state-conflict',
            'Systemd user-service purge found an unexpected current selector.',
          );
        }
        const { activation, admission } =
          await readControlStateSnapshot(context);
        if (
          (activation !== null &&
            activation.phase !== LocalApplicationActivationPhase.ACTIVE) ||
          admission?.state === 'CLOSED'
        ) {
          throw createServicePurgeError(
            'systemd-user-service-purge-recovery-required',
            hasPendingServiceDrain(admission)
              ? 'A service drain is pending.'
              : admission?.state === 'CLOSED'
                ? 'Admission is closed.'
                : 'Systemd user-service activation is in flight.',
            undefined,
            ACTIVATION_RECOVERY_REMEDIATION,
          );
        }
        await assertPurgeRuntimeInactive(context);
        await assertPurgeDurableWorkQuiescent(context);
        await removeStaleServicePurgeMarkerTemps({
          fsOps,
          root: context.layout.serviceRoot,
          uid: context.filesystemUid,
        });
        let marker = await readServicePurgeMarker({
          fsOps,
          root: context.layout.serviceRoot,
          context,
          filesystemUid: context.filesystemUid,
        });
        await inspectServicePurgeTopLevel(fsOps, context.layout.serviceRoot);
        if (!marker) {
          mutationStarted = true;
          marker = createServicePurgeMarker(context);
          await writeFileAtomic({
            fsOps,
            filePath: path.join(
              context.layout.serviceRoot,
              SERVICE_PURGE_MARKER_NAME,
            ),
            contents: `${JSON.stringify(marker, null, 2)}\n`,
            mode: 0o600,
            token: createToken(),
            uid: context.filesystemUid,
          });
        } else {
          mutationStarted = true;
        }

        // The service-operation lock does not serialize ordinary packaged run
        // commands. Recheck immediately before isolation and require callers
        // not to invoke another SEA command concurrently with purge.
        await assertPurgeRuntimeInactive(context);
        await assertPurgeDurableWorkQuiescent(context);
        const beforeRename = await inspectServicePurgeRoots(
          fsOps,
          context.layout,
          context.filesystemUid,
        );
        if (
          beforeRename.applicationRoot === null ||
          beforeRename.tombstone !== null ||
          beforeRename.applicationRoot.dev !== roots.applicationRoot.dev ||
          beforeRename.applicationRoot.ino !== roots.applicationRoot.ino
        ) {
          throw new Error(
            'Systemd user-service root changed before purge isolation.',
          );
        }
        await fsOps.rename(
          context.layout.serviceRoot,
          beforeRename.tombstonePath,
        );
        await syncDirectory(fsOps, path.dirname(context.layout.serviceRoot));
        const isolated = await fsOps.lstat(beforeRename.tombstonePath);
        if (
          !isolated.isDirectory() ||
          isolated.isSymbolicLink() ||
          isolated.dev !== beforeRename.applicationRoot.dev ||
          isolated.ino !== beforeRename.applicationRoot.ino
        ) {
          throw new Error(
            'Systemd user-service purge tombstone changed during isolation.',
          );
        }
        await removeServicePurgeTombstone({
          fsOps,
          tombstonePath: beforeRename.tombstonePath,
          context,
          filesystemUid: context.filesystemUid,
          rootDevice: isolated.dev,
        });
        const finalRoots = await inspectServicePurgeRoots(
          fsOps,
          context.layout,
          context.filesystemUid,
        );
        if (
          finalRoots.applicationRoot !== null ||
          finalRoots.tombstone !== null
        ) {
          throw new Error(
            'Systemd user-service purge did not establish application-root absence.',
          );
        }
        return createPurgeReceipt(context, 'purged');
      });
    } catch (error) {
      if (isServicePurgeError(error)) throw error;
      throw createServicePurgeError(
        mutationStarted
          ? 'systemd-user-service-purge-incomplete'
          : 'systemd-user-service-purge-state-conflict',
        mutationStarted
          ? 'Systemd user-service purge was interrupted and is safe to retry.'
          : 'Systemd user-service state is not safe to purge.',
        error,
        mutationStarted ? PURGE_RETRY_REMEDIATION : undefined,
      );
    }
  }

  /** @returns {Promise<Record<string, any>>} - Data-preserving uninstall receipt. */
  async function uninstall() {
    const context = await resolveContext();
    return await withRemovalLock(context, async () => {
      const { activation: durableActivation, admission } =
        await readControlStateSnapshot(context);
      if (
        (durableActivation &&
          durableActivation.phase !== LocalApplicationActivationPhase.ACTIVE) ||
        admission?.state === 'CLOSED'
      ) {
        throw new Error(
          hasPendingServiceDrain(admission)
            ? 'A service drain is pending; finish service update --drain or run service recover before uninstalling.'
            : admission?.state === 'CLOSED'
              ? isLocalAdmission(admission)
                ? 'An independent admission pause is active; resume or hand off admission before uninstalling.'
                : 'Admission is closed for coordinator recovery; finish recovery before uninstalling.'
              : 'Systemd user-service activation is in flight; run service recover before uninstalling.',
        );
      }
      const installation = await readInstallation(
        context.layout,
        context.uid,
        context.filesystemUid,
        context.pair.runtime.target,
      );
      let marker = await readUninstallMarker(context, installation);
      const selected = await readSelectedRelease({
        fsOps,
        layout: context.layout,
        inspectBytes,
        uid: context.filesystemUid,
        target: context.pair.runtime.target,
      });
      if (
        durableActivation &&
        (!durableActivation.selected ||
          (installation &&
            (!hasSameReleaseReference(
              installation.current,
              durableActivation.selected,
            ) ||
              !hasSameReleaseReference(
                installation.previous,
                durableActivation.rollbackCandidate,
              ))) ||
          (selected &&
            !hasSameReleaseReference(selected, durableActivation.selected)))
      ) {
        throw new Error(
          'Systemd user-service physical selection disagrees with durable ACTIVE activation state.',
        );
      }
      if (
        installation &&
        selected &&
        (!hasSameArtifactBytes(installation.current, selected) ||
          installation.current.revisionId !== selected.revisionId)
      ) {
        throw new Error(
          'Installed systemd user-service selection disagrees with its immutable release.',
        );
      }
      if (installation?.state === 'installed' && !marker && !selected) {
        throw new Error(
          'Installed systemd user-service current selection is missing.',
        );
      }
      if (
        marker?.release &&
        selected &&
        (marker.release.artifactId !== selected.artifactId ||
          marker.release.revisionId !== selected.revisionId)
      ) {
        throw new Error(
          'Systemd user-service uninstall marker disagrees with the selected release.',
        );
      }
      if (!installation && marker?.release && !selected) {
        throw new Error(
          'Systemd user-service uninstall marker retained a release identity but its current selection is missing.',
        );
      }
      await removeStaleUninstallMarkerTemps(context);
      if (
        !installation &&
        !selected &&
        !marker &&
        (await hasManagedServiceRoot(
          fsOps,
          context.layout,
          context.filesystemUid,
        )) &&
        (await fsOps.readdir(context.layout.serviceRoot)).length > 0
      ) {
        throw new Error(
          'Durable application state exists without a verified release identity; refusing orphan cleanup.',
        );
      }

      const expectedUnit = createSystemdUserServiceUnit({
        layout: context.layout,
      });
      let unitFile = await inspectFixedUnitFile({
        fsOps,
        layout: context.layout,
        uid: context.filesystemUid,
      });
      if (unitFile.state === 'conflicting') {
        throw new Error(
          'Systemd user unit path contains unverified or different content.',
        );
      }
      let systemd = await readSystemd(context.layout);
      const cachedWithoutLocalBytes =
        unitFile.state === 'absent' && systemd.loadState !== 'not-found';
      if (cachedWithoutLocalBytes) {
        if (!hasExpectedUnitSource(systemd, context.layout)) {
          throw new Error(
            'Systemd loaded different effective service wiring; refusing orphan cleanup.',
          );
        }
        if (!installation && !marker) {
          throw new Error(
            'Systemd has cached a unit whose local bytes cannot be verified; refusing to mutate the unit name.',
          );
        }
        await assertNoOtherUnitClaims(
          context.layout,
          await readManagerUnitPaths(),
        );
        await ensureManagedUnitDirectory(
          fsOps,
          context.layout,
          context.filesystemUid,
        );
        await writeFileAtomic({
          fsOps,
          filePath: context.layout.unitPath,
          contents: expectedUnit,
          mode: 0o600,
          token: createToken(),
          uid: context.filesystemUid,
        });
        unitFile = Object.freeze({ state: 'managed' });
        await systemctl(['daemon-reload']);
        systemd = await readSystemd(context.layout);
        if (!hasExpectedEffectiveUnit(systemd, context.layout)) {
          throw new Error(
            "Systemd did not reload Wharfie's restored unit exactly; refusing orphan cleanup.",
          );
        }
      } else {
        if (systemd.needDaemonReload) {
          await systemctl(['daemon-reload']);
          systemd = await readSystemd(context.layout);
        }
        assertNoForeignEffectiveUnit(systemd, context.layout);
      }
      const unitPaths = await readManagerUnitPaths();
      await assertNoOtherUnitClaims(context.layout, unitPaths);

      const hasDetachedWiring =
        unitFile.state !== 'absent' ||
        systemd.loadState !== 'not-found' ||
        selected !== null ||
        marker !== null;
      if (
        !hasDetachedWiring &&
        (!installation || installation.state === 'uninstalled')
      ) {
        return createUninstallReceipt(context, 'already-uninstalled');
      }

      if (unitFile.state === 'managed' && systemd.loadState === 'not-found') {
        await systemctl(['daemon-reload']);
        systemd = await readSystemd(context.layout);
        assertNoForeignEffectiveUnit(systemd, context.layout);
      }

      if (systemd.loadState === 'loaded') {
        if (!hasExpectedEffectiveUnit(systemd, context.layout)) {
          throw new Error(
            'Systemd loaded different or stale effective service wiring; refusing orphan cleanup.',
          );
        }
        await systemctl(['disable', '--now', context.layout.unitName]);
        await waitForSystemdInactive(
          { layout: context.layout },
          stopTimeoutMs,
          true,
        );
      } else if (systemd.loadState !== 'not-found') {
        throw new Error(
          'Systemd user-service state is not safe for orphan cleanup.',
        );
      }

      if (!marker) {
        const release = installation?.current || selected;
        marker = validateUninstallMarker(
          {
            schemaVersion: UNINSTALL_MARKER_SCHEMA_VERSION,
            kind: UNINSTALL_MARKER_KIND,
            appId: context.pair.runtime.appId,
            unitName: context.layout.unitName,
            uid: context.uid,
            layout: context.layout,
            unitDigest: createHash('sha256')
              .update(expectedUnit, 'utf8')
              .digest('base64url'),
            receiptState: installation?.state || 'missing',
            release: release
              ? {
                  artifactId: release.artifactId,
                  revisionId: release.revisionId,
                }
              : null,
          },
          {
            appId: context.pair.runtime.appId,
            unitName: context.layout.unitName,
            uid: context.uid,
            layout: context.layout,
            ...(release
              ? {
                  artifactId: release.artifactId,
                  revisionId: release.revisionId,
                }
              : {}),
          },
        );
        await ensureManagedServiceRoot(
          fsOps,
          context.layout,
          context.filesystemUid,
        );
        await writeFileAtomic({
          fsOps,
          filePath: context.layout.uninstallPath,
          contents: `${JSON.stringify(marker, null, 2)}\n`,
          mode: 0o600,
          token: createToken(),
          uid: context.filesystemUid,
        });
      }

      if (unitFile.state === 'managed') {
        const reverified = await inspectFixedUnitFile({
          fsOps,
          layout: context.layout,
          uid: context.filesystemUid,
        });
        if (reverified.state !== 'managed') {
          throw new Error(
            'Systemd user unit changed before orphan cleanup could remove it.',
          );
        }
        await fsOps.unlink(context.layout.unitPath);
        await syncDirectory(fsOps, path.dirname(context.layout.unitPath));
        await systemctl(['daemon-reload']);
      }
      const finalSystemd = await readSystemd(context.layout);
      if (
        finalSystemd.loadState !== 'not-found' ||
        finalSystemd.needDaemonReload !== false
      ) {
        throw new Error(
          'Systemd exposed another or stale unit after Wharfie removed its wiring; cleanup remains incomplete.',
        );
      }

      const retainedRelease = installation?.current || selected;
      if (retainedRelease && installation?.state !== 'uninstalled') {
        const uninstalledAt = now();
        const retainedInstallation = createSystemdUserServiceInstallation({
          layout: context.layout,
          uid: context.uid,
          current: retainedRelease,
          previous: installation?.previous,
          state: 'uninstalled',
          installedAt: installation?.installedAt ?? retainedRelease.installedAt,
          updatedAt: Math.max(
            installation?.updatedAt ?? retainedRelease.installedAt,
            uninstalledAt,
          ),
        });
        await writeFileAtomic({
          fsOps,
          filePath: context.layout.installationPath,
          contents: `${JSON.stringify(retainedInstallation, null, 2)}\n`,
          mode: 0o600,
          token: createToken(),
          uid: context.filesystemUid,
        });
      }
      if (selected) {
        const reselected = await readSelectedRelease({
          fsOps,
          layout: context.layout,
          inspectBytes,
          uid: context.filesystemUid,
          target: context.pair.runtime.target,
        });
        if (
          !reselected ||
          !hasSameArtifactBytes(reselected, selected) ||
          reselected.revisionId !== selected.revisionId
        ) {
          throw new Error(
            'Systemd user-service current selection changed before cleanup.',
          );
        }
        await fsOps.unlink(context.layout.currentLink);
      }
      await syncDirectory(fsOps, context.layout.serviceRoot);
      await fsOps.unlink(context.layout.uninstallPath);
      await syncDirectory(fsOps, context.layout.serviceRoot);
      return createUninstallReceipt(
        context,
        marker.receiptState === 'installed'
          ? 'uninstalled'
          : 'orphan-reconciled',
      );
    });
  }

  return { prune, purge, uninstall };
}

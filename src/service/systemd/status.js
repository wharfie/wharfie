import {
  isLocalAdmission,
  localPause,
  selectedLocalRevision,
} from '../../ledger/records/local-admission.js';
import {
  LedgerServiceLifecycleStatus,
  LedgerServiceOwnerKind,
} from '../../ledger/ledger-service-lifecycle.js';
import {
  LocalApplicationActivationAction,
  LocalApplicationActivationPhase,
  createLocalApplicationActivationTransitionId,
} from '../../ledger/local-application-activation.js';
import { isPreLifecycleSource } from './systemd-user-service.js';
import {
  hasSameReleaseReference,
  hasSameReleaseRecord,
  rollbackPublication,
} from './release-files.js';
import {
  hasExpectedUnitSource,
  hasExpectedEffectiveUnit,
} from './unit-driver.js';

export const SERVICE_RESULT_SCHEMA_VERSION = 1;
export const SERVICE_STATUS_SCHEMA_VERSION = 3;
export const SERVICE_RESULT_KIND = 'wharfie.service.result';
export const SERVICE_STATUS_KIND = 'wharfie.service.status';
const DESIRED_CONVERGENCE_SCHEMA_VERSION = 1;
const DESIRED_CONVERGENCE_KIND = 'wharfie.service.desired-convergence';
const TRANSIENT_OBSERVATION_ERROR_CODES = new Set([
  'EAGAIN',
  'EBUSY',
  'EINTR',
  'EIO',
  'EMFILE',
  'ENFILE',
  'ENOMEM',
  'ETIMEDOUT',
]);

/**
 * Separate retryable observation loss from stable local-state contradictions.
 * Process-adapter failures are always observations, while a small errno set
 * covers resource pressure and interrupted filesystem reads.
 * @param {unknown} error - Observation failure.
 * @returns {boolean} - Whether status must report unknown rather than conflict.
 */
export function isTransientObservationError(error) {
  return (
    (error instanceof Error &&
      error.name === 'SystemdUserServiceProcessError') ||
    (error !== null &&
      typeof error === 'object' &&
      'code' in error &&
      TRANSIENT_OBSERVATION_ERROR_CODES.has(String(error.code)))
  );
}

/**
 * @param {Readonly<Record<string, any>>} installation - Installed selection.
 * @param {Readonly<Record<string, any>>} systemd - Parsed manager status.
 * @param {Readonly<Record<string, any>> | null} runtime - Durable runtime state.
 * @param {Readonly<Record<string, any>>} integrity - Installed byte selection.
 * @param {Readonly<Record<string, any>>} persistence - Boot-persistence state.
 * @returns {'healthy'|'starting'|'stopped'|'failed'|'degraded'} - Finite health classification.
 */
export function classifyHealth(
  installation,
  systemd,
  runtime,
  integrity,
  persistence,
) {
  if (systemd.activeState === 'failed' || systemd.result === 'failed') {
    return 'failed';
  }
  if (integrity.status !== 'verified') return 'degraded';
  if (
    persistence.bootEnabled === true &&
    systemd.loadState === 'loaded' &&
    systemd.activeState === 'active' &&
    systemd.subState === 'running' &&
    systemd.mainPid > 0 &&
    systemd.execMainStatus === 0 &&
    runtime?.status === LedgerServiceLifecycleStatus.READY &&
    runtime.artifactId === installation.current.artifactId &&
    runtime.revisionId === installation.current.revisionId &&
    runtime.ownerKind === LedgerServiceOwnerKind.RESIDENT &&
    runtime.session === 'active' &&
    runtime.processId === systemd.mainPid &&
    runtime.currentOwner === true
  ) {
    return 'healthy';
  }
  if (
    systemd.activeState === 'activating' ||
    (systemd.activeState === 'active' &&
      runtime?.status === LedgerServiceLifecycleStatus.STARTING)
  ) {
    return 'starting';
  }
  if (
    systemd.activeState === 'inactive' &&
    (!runtime ||
      (runtime.status === LedgerServiceLifecycleStatus.STOPPED &&
        runtime.ownerKind === undefined))
  ) {
    return 'stopped';
  }
  return 'degraded';
}

/**
 * Type=exec can be running before the first STARTING write, or waiting
 * between attempts. Both must be distinguished from a failed observation,
 * a different writer, and an unverified projection.
 * @param {Readonly<Record<string, any>>} status - One internal readiness probe.
 * @param {Readonly<Record<string, any>>} source - Exact selected release.
 * @returns {boolean} - Whether the probe positively identifies an unready source.
 */
export function isVerifiedUnreadySource(status, source) {
  const { integrity, persistence, systemd, runtime } = status;
  if (
    integrity.status !== 'verified' ||
    !hasSameReleaseReference(integrity, source) ||
    !persistence.bootEnabled
  )
    return false;
  if (runtime?.session !== 'active')
    return isPreLifecycleSource(systemd, runtime, source);
  return (
    status.health === 'starting' &&
    systemd.activeState === 'active' &&
    systemd.subState === 'running' &&
    systemd.mainPid > 0 &&
    hasSameReleaseReference(runtime, source) &&
    runtime.status === LedgerServiceLifecycleStatus.STARTING &&
    runtime.ownerKind === LedgerServiceOwnerKind.RESIDENT &&
    runtime.currentOwner === true &&
    runtime.processId === systemd.mainPid
  );
}

/**
 * Join local unit bytes with the manager's effective selection. Intent from
 * an installed receipt determines whether matching wiring is managed or an
 * orphan that must be reconciled explicitly.
 * @param {Readonly<{state: 'absent'|'managed'|'conflicting'}>} unitFile - Fixed local file state.
 * @param {'absent'|'managed'|'conflicting'} selection - Immutable executable selection state.
 * @param {Readonly<Record<string, any>>} systemd - Live or unavailable manager state.
 * @param {Readonly<Record<string, string>>} layout - Fixed service layout.
 * @param {boolean} installed - Whether a receipt requires wiring to exist.
 * @param {boolean} cleanupPending - Whether an uninstall marker remains.
 * @returns {Readonly<Record<string, any>>} - Redacted actual-wiring view.
 */
export function createWiringView(
  unitFile,
  selection,
  systemd,
  layout,
  installed,
  cleanupPending,
) {
  const effectiveUnit =
    systemd.loadState === 'unavailable'
      ? 'unknown'
      : systemd.loadState === 'not-found'
        ? 'absent'
        : hasExpectedEffectiveUnit(systemd, layout)
          ? 'managed'
          : 'conflicting';
  let state;
  if (
    unitFile.state === 'conflicting' ||
    selection === 'conflicting' ||
    effectiveUnit === 'conflicting'
  ) {
    state = 'conflicting';
  } else if (effectiveUnit === 'unknown') {
    state = 'unknown';
  } else if (
    unitFile.state === 'absent' &&
    selection === 'absent' &&
    effectiveUnit === 'absent'
  ) {
    state = cleanupPending ? 'orphaned' : 'absent';
  } else if (
    installed &&
    unitFile.state === 'managed' &&
    selection === 'managed' &&
    effectiveUnit === 'managed' &&
    !cleanupPending
  ) {
    state = 'managed';
  } else {
    state = installed ? 'conflicting' : 'orphaned';
  }
  return Object.freeze({
    state,
    unitFile: unitFile.state,
    selection,
    effectiveUnit,
    cleanupPending,
  });
}

/**
 * @param {Readonly<Record<string, any>>} reference - Release identity.
 * @returns {string} - Collision-free in-memory lookup key.
 */
export function releaseObservationKey(reference) {
  return JSON.stringify([reference.artifactId, reference.revisionId]);
}

/**
 * @param {Readonly<Record<string, any>>} snapshot - Status snapshot.
 * @param {Readonly<Record<string, any>>} reference - Release identity.
 * @returns {Readonly<Record<string, any>> | undefined} - Release observation.
 */
function getReleaseObservation(snapshot, reference) {
  return snapshot.releases.get(releaseObservationKey(reference));
}

/**
 * @param {Readonly<Record<string, any>>} snapshot - Status snapshot.
 * @param {Readonly<Record<string, any>>} record - Physical release record.
 * @returns {boolean} - Whether immutable bytes and exact metadata verified.
 */
function hasVerifiedReleaseRecord(snapshot, record) {
  const observation = getReleaseObservation(snapshot, record);
  return (
    observation?.state === 'verified' &&
    hasSameReleaseRecord(observation.release, record)
  );
}

/**
 * Derive the legacy public status fields solely from the captured raw
 * snapshot so the attached convergence proof cannot disagree with a second
 * host observation.
 * @param {{pair: import('../../host/embedded/revision-runtime-assets.js').EmbeddedRevisionRuntimePair, layout: Readonly<Record<string, string>>}} context - App context.
 * @param {Readonly<Record<string, any>>} snapshot - Coherent status snapshot.
 * @returns {Record<string, any>} - Public status without activation/proof.
 */
export function createObservedStatusFromSnapshot(context, snapshot) {
  const installation = snapshot.installation;
  const installed =
    installation?.state === 'installed' && snapshot.marker === null;
  const exactSelection =
    installed &&
    snapshot.selected.state === 'verified' &&
    hasSameReleaseReference(snapshot.selected.release, installation.current);
  let integrity = Object.freeze({
    status:
      exactSelection &&
      snapshot.stateRoots.state === 'managed' &&
      snapshot.unitFile.state === 'managed' &&
      hasVerifiedReleaseRecord(snapshot, installation.current)
        ? 'verified'
        : 'invalid',
    ...(exactSelection &&
    snapshot.stateRoots.state === 'managed' &&
    snapshot.unitFile.state === 'managed' &&
    hasVerifiedReleaseRecord(snapshot, installation.current)
      ? {
          artifactId: installation.current.artifactId,
          revisionId: installation.current.revisionId,
        }
      : {}),
  });
  const selection =
    snapshot.selected.state === 'verified'
      ? exactSelection || !installed
        ? 'managed'
        : 'conflicting'
      : snapshot.selected.state === 'absent'
        ? 'absent'
        : 'conflicting';
  const wiring = createWiringView(
    snapshot.unitFile,
    selection,
    snapshot.systemd,
    context.layout,
    installed,
    snapshot.marker !== null,
  );
  if (
    installed &&
    integrity.status === 'verified' &&
    wiring.state !== 'managed'
  ) {
    integrity = Object.freeze({ status: 'invalid' });
  }

  if (installed) {
    const persistence = Object.freeze({
      linger: snapshot.lingerAvailable ? snapshot.linger : null,
      unitEnabled: snapshot.systemd.unitFileState === 'enabled',
      bootEnabled:
        snapshot.linger === true &&
        snapshot.systemd.unitFileState === 'enabled',
    });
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
      systemd: snapshot.systemd,
      runtime: snapshot.runtime,
      integrity,
      wiring,
      persistence,
      health: classifyHealth(
        installation,
        snapshot.systemd,
        snapshot.runtime,
        integrity,
        persistence,
      ),
    };
  }

  return {
    schemaVersion: SERVICE_STATUS_SCHEMA_VERSION,
    kind: SERVICE_STATUS_KIND,
    appId: context.pair.runtime.appId,
    unit: context.layout.unitName,
    installation: installation
      ? {
          state: 'uninstalled',
          lastArtifactId: installation.current.artifactId,
          lastRevisionId: installation.current.revisionId,
        }
      : { state: 'absent' },
    systemd: snapshot.systemd,
    runtime: snapshot.runtime,
    wiring,
    health: wiring.state === 'absent' ? 'absent' : 'degraded',
  };
}

/**
 * @param {Readonly<Record<string, any>> | null} activation - Durable activation.
 * @returns {Readonly<Record<string, any>>[]} - Sole release authority set.
 */
export function getActivationAuthority(activation) {
  if (!activation) return [];
  /** @type {Readonly<Record<string, any>>[]} */
  const authority = [];
  for (const reference of [
    activation.selected,
    activation.desired,
    activation.rollbackCandidate,
    activation.transition?.source,
    activation.transition?.target,
  ]) {
    if (
      reference &&
      !authority.some((candidate) =>
        hasSameReleaseReference(candidate, reference),
      )
    ) {
      authority.push(reference);
    }
  }
  return authority;
}

/**
 * @param {Readonly<Record<string, any>> | null | undefined} reference - Physical identity.
 * @param {Readonly<Record<string, any>>[]} authority - Durable identities.
 * @returns {boolean} - Whether strict activation state authorizes the identity.
 */
function hasActivationAuthority(reference, authority) {
  return (
    reference === null ||
    reference === undefined ||
    authority.some((candidate) => hasSameReleaseReference(candidate, reference))
  );
}

/** @typedef {'conflict'|'unknown'|'pre-lifecycle'|null} StatusBlocker */

/**
 * @param {Readonly<Record<string, any>>} snapshot - Status snapshot.
 * @param {Readonly<Record<string, any>>[]} authority - Activation authority.
 * @returns {StatusBlocker} - Global blocker.
 */
export function classifyStatusSnapshotBlocker(snapshot, authority) {
  if (snapshot.marker !== null) return 'conflict';
  if (
    snapshot.stateRoots.state === 'conflicting' ||
    snapshot.manager.state === 'conflicting' ||
    snapshot.selected.state === 'conflicting'
  ) {
    return 'conflict';
  }
  if (snapshot.unitFile.state === 'conflicting') {
    return isTransientObservationError(snapshot.unitFile.error)
      ? 'unknown'
      : 'conflict';
  }
  if (
    snapshot.stateRoots.state === 'unknown' ||
    snapshot.manager.state === 'unknown' ||
    snapshot.selected.state === 'unknown' ||
    !snapshot.systemdAvailable ||
    !snapshot.lingerAvailable ||
    !snapshot.runtimeAvailable
  ) {
    return 'unknown';
  }
  if (snapshot.linger === false) return 'conflict';

  for (const reference of authority) {
    const observation = getReleaseObservation(snapshot, reference);
    if (observation?.state === 'conflicting') return 'conflict';
    if (observation?.state !== 'verified') return 'unknown';
  }

  const installation = snapshot.installation;
  if (
    installation?.state === 'installed' ||
    (installation?.state === 'uninstalled' &&
      snapshot.activation?.transition?.action ===
        LocalApplicationActivationAction.UPDATE)
  ) {
    for (const release of [installation.current, installation.previous].filter(
      Boolean,
    )) {
      if (!hasActivationAuthority(release, authority)) return 'conflict';
      const observation = getReleaseObservation(snapshot, release);
      if (
        observation?.state === 'conflicting' ||
        (observation?.state === 'verified' &&
          !hasSameReleaseRecord(observation.release, release))
      ) {
        return 'conflict';
      }
      if (observation?.state !== 'verified') return 'unknown';
    }
  }
  if (
    snapshot.selected.state === 'verified' &&
    !hasActivationAuthority(snapshot.selected.release, authority)
  ) {
    return 'conflict';
  }
  if (snapshot.selected.state === 'verified') {
    const observation = getReleaseObservation(
      snapshot,
      snapshot.selected.release,
    );
    if (
      observation?.state === 'verified' &&
      !hasSameReleaseRecord(observation.release, snapshot.selected.release)
    ) {
      return 'conflict';
    }
  }

  const systemd = snapshot.systemd;
  if (
    systemd.dropInPaths !== '' ||
    (systemd.fragmentPath !== '' &&
      systemd.fragmentPath !== snapshot.layout.unitPath)
  ) {
    return 'conflict';
  }
  if (systemd.loadState !== 'not-found' && systemd.loadState !== 'loaded') {
    return 'unknown';
  }
  if (
    systemd.loadState === 'loaded' &&
    !hasExpectedUnitSource(systemd, snapshot.layout)
  ) {
    return 'conflict';
  }

  const runtime = snapshot.runtime;
  const managerHasLiveProcess =
    systemd.mainPid > 0 || systemd.activeState === 'active';
  if (
    snapshot.activation?.selected &&
    (managerHasLiveProcess || runtime?.absentResidentOwner) &&
    isPreLifecycleSource(systemd, runtime, snapshot.activation.selected)
  )
    return 'pre-lifecycle';
  if (runtime === null) return managerHasLiveProcess ? 'conflict' : null;
  if (
    runtime.status === 'UNKNOWN' ||
    runtime.status === 'UNAVAILABLE' ||
    runtime.session === 'unknown'
  ) {
    return 'unknown';
  }
  const hasArtifact = typeof runtime.artifactId === 'string';
  const hasRevision = typeof runtime.revisionId === 'string';
  if (
    hasArtifact !== hasRevision ||
    (hasArtifact && !hasActivationAuthority(runtime, authority))
  ) {
    return 'conflict';
  }
  if (
    runtime.session === 'manual' ||
    runtime.ownerKind === 'manual' ||
    (runtime.currentOwner === true &&
      (runtime.ownerKind !== LedgerServiceOwnerKind.RESIDENT ||
        runtime.session !== 'active'))
  ) {
    return 'conflict';
  }
  if (
    runtime.session === 'active' &&
    (runtime.ownerKind !== LedgerServiceOwnerKind.RESIDENT ||
      runtime.currentOwner !== true ||
      !hasArtifact ||
      !hasSameReleaseReference(runtime, snapshot.activation?.selected) ||
      !Number.isSafeInteger(runtime.processId) ||
      runtime.processId < 1 ||
      systemd.mainPid < 1 ||
      runtime.processId !== systemd.mainPid)
  ) {
    return 'conflict';
  }
  if (
    managerHasLiveProcess &&
    (runtime.session !== 'active' ||
      runtime.ownerKind !== LedgerServiceOwnerKind.RESIDENT ||
      runtime.currentOwner !== true ||
      (runtime.status !== LedgerServiceLifecycleStatus.READY &&
        runtime.status !== LedgerServiceLifecycleStatus.STARTING))
  ) {
    return 'conflict';
  }
  return null;
}

/**
 * @param {Readonly<Record<string, any>>} snapshot - Status snapshot.
 * @param {Readonly<Record<string, any>>} current - Expected current release.
 * @param {Readonly<Record<string, any>> | null} previous - Expected previous release.
 * @returns {boolean} - Whether receipt metadata exactly matches a projection.
 */
function hasExactReceiptProjection(snapshot, current, previous) {
  const installation = snapshot.installation;
  return (
    installation?.state === 'installed' &&
    hasSameReleaseReference(installation.current, current) &&
    hasSameReleaseReference(installation.previous, previous) &&
    hasVerifiedReleaseRecord(snapshot, installation.current) &&
    (installation.previous === null ||
      hasVerifiedReleaseRecord(snapshot, installation.previous))
  );
}

/**
 * @param {Readonly<Record<string, any>>} snapshot - Status snapshot.
 * @param {Readonly<Record<string, any>>} current - Expected selector.
 * @param {Readonly<Record<string, any>> | null} previous - Expected rollback receipt.
 * @returns {boolean} - Exact persistent physical projection.
 */
export function hasExactPhysicalProjection(snapshot, current, previous) {
  return (
    hasExactReceiptProjection(snapshot, current, previous) &&
    snapshot.selected.state === 'verified' &&
    hasSameReleaseReference(snapshot.selected.release, current) &&
    snapshot.stateRoots.state === 'managed' &&
    snapshot.unitFile.state === 'managed' &&
    hasExpectedEffectiveUnit(snapshot.systemd, snapshot.installation.layout) &&
    snapshot.systemd.unitFileState === 'enabled' &&
    snapshot.linger === true
  );
}

/**
 * Only a target-only QUIESCENT rollback may have its physical selector
 * ahead of the durable selection. This is stop evidence, never health or
 * ordinary convergence authority.
 * @param {Readonly<Record<string, any>>} snapshot - Locked observation.
 * @returns {'source'|'selector'|'receipt'|null} - Verified publication step.
 */
export function quiescentRollbackPublication(snapshot) {
  const { activation, systemd, selected } = snapshot;
  if (
    activation?.phase !== LocalApplicationActivationPhase.QUIESCENT ||
    !activation.transition?.retryTarget ||
    !hasSameReleaseReference(
      activation.selected,
      activation.transition.source,
    ) ||
    !hasSameReleaseReference(snapshot.desired, activation.transition.target) ||
    snapshot.marker !== null ||
    selected.state !== 'verified' ||
    snapshot.stateRoots.state !== 'managed' ||
    snapshot.unitFile.state !== 'managed' ||
    snapshot.manager.state !== 'available' ||
    !snapshot.manager.includesFixedPath ||
    !hasExpectedEffectiveUnit(systemd, snapshot.layout) ||
    systemd.unitFileState !== 'enabled' ||
    snapshot.linger !== true ||
    !snapshot.runtimeAvailable ||
    !isPreLifecycleSource(
      systemd,
      snapshot.runtime,
      activation.transition.source,
    )
  )
    return null;
  const source = getReleaseObservation(snapshot, activation.transition.source);
  const target = getReleaseObservation(snapshot, activation.transition.target);
  if (source?.state !== 'verified' || target?.state !== 'verified') return null;
  return rollbackPublication(
    snapshot.installation,
    selected.release,
    source.release,
    target.release,
  );
}

/**
 * ACTIVE repair accepts absence for receipt and selector, but every present
 * component must already be the exact durable selected/rollback projection.
 * @param {Readonly<Record<string, any>>} snapshot - Status snapshot.
 * @param {Readonly<Record<string, any>>} current - Durable selection.
 * @param {Readonly<Record<string, any>> | null} previous - Durable rollback.
 * @returns {boolean} - Whether reinstall can safely consume the snapshot.
 */
function hasActiveRepairEnvelope(snapshot, current, previous) {
  const installation = snapshot.installation;
  const receiptCompatible =
    installation === null ||
    ((installation.state === 'installed' ||
      installation.state === 'uninstalled') &&
      hasSameReleaseReference(installation.current, current) &&
      hasSameReleaseReference(installation.previous, previous) &&
      hasVerifiedReleaseRecord(snapshot, installation.current) &&
      (installation.previous === null ||
        hasVerifiedReleaseRecord(snapshot, installation.previous)));
  const selectorCompatible =
    snapshot.selected.state === 'absent' ||
    (snapshot.selected.state === 'verified' &&
      hasSameReleaseReference(snapshot.selected.release, current));
  return receiptCompatible && selectorCompatible;
}

/**
 * @param {{pair: import('../../host/embedded/revision-runtime-assets.js').EmbeddedRevisionRuntimePair, layout: Readonly<Record<string, string>>}} context - App context.
 * @param {Readonly<Record<string, any>>} snapshot - Coherent raw snapshot.
 * @param {StatusBlocker} blocker - Shared physical and ownership decision.
 * @returns {Readonly<Record<string, any>>} - Exact V1 convergence proof.
 */
function createDesiredConvergenceStatus(context, snapshot, blocker) {
  /**
   * @param {'authorized'|'conflict'|'unknown'} disposition - Decision.
   * @param {'physical-absence'|'durable-install'|'durable-change'|'durable-active'|null} [basis] - Authority basis.
   * @returns {Readonly<Record<string, any>>} - Exact proof.
   */
  const decision = (disposition, basis = null) =>
    Object.freeze({
      schemaVersion: DESIRED_CONVERGENCE_SCHEMA_VERSION,
      kind: DESIRED_CONVERGENCE_KIND,
      appId: context.pair.runtime.appId,
      unit: context.layout.unitName,
      desired: snapshot.desired,
      disposition,
      basis: disposition === 'authorized' ? basis : null,
    });

  const activation = snapshot.activation;
  if (blocker === 'pre-lifecycle') return decision('conflict');
  if (blocker !== null) return decision(blocker);
  if (!snapshot.manager.includesFixedPath) return decision('unknown');

  if (snapshot.admission?.state === 'CLOSED') {
    return decision('conflict');
  }

  if (activation === null) {
    if (
      snapshot.installation?.state === 'installed' ||
      snapshot.selected.state !== 'absent' ||
      snapshot.unitFile.state !== 'absent' ||
      snapshot.systemd.loadState !== 'not-found' ||
      snapshot.runtime !== null
    ) {
      return decision('conflict');
    }
    if (snapshot.systemd.needDaemonReload !== false) {
      return decision('unknown');
    }
    return decision('authorized', 'physical-absence');
  }

  if (
    activation.transition?.action === LocalApplicationActivationAction.ROLLBACK
  ) {
    return decision('conflict');
  }

  if (activation.phase === LocalApplicationActivationPhase.ACTIVE) {
    if (!activation.selected) {
      return decision('unknown');
    }
    if (
      !hasActiveRepairEnvelope(
        snapshot,
        activation.selected,
        activation.rollbackCandidate,
      )
    ) {
      return decision('conflict');
    }
    return decision('authorized', 'durable-active');
  }

  const transition = activation.transition;
  if (
    !transition ||
    !hasSameReleaseReference(transition.target, snapshot.desired)
  ) {
    return decision('unknown');
  }
  if (
    transition.action !== LocalApplicationActivationAction.INSTALL &&
    transition.action !== LocalApplicationActivationAction.UPDATE
  ) {
    return decision('conflict');
  }

  const selectedPhase =
    activation.phase === LocalApplicationActivationPhase.SELECTED ||
    activation.phase === LocalApplicationActivationPhase.ACTIVATING;
  if (selectedPhase) {
    const previous =
      transition.action === LocalApplicationActivationAction.INSTALL
        ? null
        : getActivationPhysicalPrevious(activation);
    if (
      !activation.selected ||
      previous === undefined ||
      !hasExactPhysicalProjection(snapshot, activation.selected, previous)
    ) {
      return decision('unknown');
    }
  } else if (
    activation.phase === LocalApplicationActivationPhase.QUIESCING &&
    transition.action === LocalApplicationActivationAction.UPDATE &&
    hasSameReleaseReference(activation.desired, transition.target)
  ) {
    if (
      !transition.source ||
      !hasExactPhysicalProjection(
        snapshot,
        transition.source,
        activation.rollbackCandidate,
      )
    ) {
      return decision('unknown');
    }
  } else if (
    activation.phase !== LocalApplicationActivationPhase.QUIESCING &&
    activation.phase !== LocalApplicationActivationPhase.QUIESCENT
  ) {
    return decision('unknown');
  }

  return decision(
    'authorized',
    transition.action === LocalApplicationActivationAction.INSTALL
      ? 'durable-install'
      : 'durable-change',
  );
}

/**
 * @param {Readonly<Record<string, any>> | null} activation - Durable activation snapshot.
 * @returns {Readonly<Record<string, any>> | null} Redacted activation view.
 */
function createActivationStatusView(activation) {
  if (!activation) return null;
  /**
   * @param {Readonly<Record<string, any>> | null | undefined} value - Release.
   * @returns {Readonly<Record<string, string>> | null} Redacted reference.
   */
  const release = (value) =>
    value
      ? Object.freeze({
          artifactId: value.artifactId,
          revisionId: value.revisionId,
        })
      : null;
  return Object.freeze({
    phase: activation.phase,
    action: activation.transition?.action || null,
    desired: release(activation.desired),
    selected: release(activation.selected),
    rollback: release(activation.rollbackCandidate),
    lastOutcome: activation.lastTransition?.outcome || null,
  });
}

/**
 * @param {import('../../ledger/records/quiescence-barrier.js').CoordinatorQuiescenceBarrierSnapshot | null} admission - Barrier snapshot.
 * @returns {boolean} - Whether a managed service drain still holds admission closed.
 */
export function hasPendingServiceDrain(admission) {
  return isLocalAdmission(admission) && !!localPause(admission)?.drain;
}

/**
 * Expose only the revision fence and managed request, never the pause
 * watermark or coordinator credentials. No barrier means unpinned OPEN.
 * @param {import('../../ledger/records/quiescence-barrier.js').CoordinatorQuiescenceBarrierSnapshot | null} barrier - Exact admission observation.
 * @returns {Readonly<Record<string, any>>} - Admission proof.
 */
export function projectAdmission(barrier) {
  const pause = localPause(barrier);
  return {
    state: barrier?.state ?? 'OPEN',
    version: barrier?.version ?? 0,
    revisionId: pause?.revisionId ?? selectedLocalRevision(barrier),
    drain: pause?.drain ?? null,
  };
}

/**
 * Resolve the receipt's exact previous release from durable activation
 * state. During a forward target selection this is the transition source;
 * while the source remains selected (including restoration) it is the older
 * retained rollback candidate.
 * @param {Readonly<Record<string, any>>} activation - Activation snapshot.
 * @returns {Readonly<Record<string, any>> | null | undefined} - Expected previous reference, or undefined for an incoherent projection.
 */
export function getActivationPhysicalPrevious(activation) {
  if (activation.phase === LocalApplicationActivationPhase.ACTIVE) {
    return activation.rollbackCandidate;
  }
  if (!activation.transition || !activation.selected) return undefined;
  if (
    hasSameReleaseReference(activation.selected, activation.transition.target)
  ) {
    return activation.transition.source;
  }
  if (
    activation.transition.source &&
    hasSameReleaseReference(activation.selected, activation.transition.source)
  ) {
    return activation.rollbackCandidate;
  }
  return undefined;
}

/**
 * Use the same fence as beginChange, including the source record version
 * and selection generation. A later identical pair is a different request.
 * @param {Readonly<Record<string, any>> | null} activation - Locked snapshot.
 * @returns {string | null} - Next permitted reverse update.
 */
export function retainedTransitionId(activation) {
  if (
    activation?.phase !== LocalApplicationActivationPhase.ACTIVE ||
    !activation.selected ||
    !activation.rollbackCandidate
  )
    return null;
  return createLocalApplicationActivationTransitionId({
    appId: activation.appId,
    action: LocalApplicationActivationAction.UPDATE,
    source: activation.selected,
    target: activation.rollbackCandidate,
    sourceRecordVersion: activation.recordVersion,
    sourceSelectionGeneration: activation.selectionGeneration,
  });
}

/**
 * Project the same locked observation used for the retained-source proof.
 * @param {{pair: import('../../host/embedded/revision-runtime-assets.js').EmbeddedRevisionRuntimePair, layout: Readonly<Record<string, string>>, uid: number, filesystemUid: number}} context - App context.
 * @param {Readonly<Record<string, any>>} snapshot - One read-only observation.
 * @param {Readonly<Record<string, any>>} observed - Physical status before admission and activation checks.
 * @param {{request: {retainedTransition?: boolean}, retainedAdmission: Readonly<Record<string, any>> | null, close?: Readonly<Record<string, any>> | null, rollbackSource: boolean, retryTarget: boolean, readySource?: boolean}} proof - Locked rollback evidence.
 * @returns {Record<string, any>} - Redacted service status.
 */
export function projectServiceStatus(
  context,
  snapshot,
  observed,
  {
    request,
    retainedAdmission,
    close,
    rollbackSource,
    retryTarget,
    readySource,
  },
) {
  const { activation, installation, marker, admission, desired } = snapshot;
  const publication =
    request.retainedTransition && retryTarget
      ? quiescentRollbackPublication(snapshot)
      : null;
  const blocker = classifyStatusSnapshotBlocker(
    snapshot,
    getActivationAuthority(activation),
  );
  // A live PID without a session or a stale claim still conflicts with
  // ordinary convergence. Only the retained wrapper may await startup.
  const awaitingStart =
    rollbackSource &&
    (blocker === 'pre-lifecycle' ||
      (blocker === null &&
        snapshot.runtime === null &&
        isPreLifecycleSource(snapshot.systemd, null, activation.selected))) &&
    snapshot.manager.includesFixedPath &&
    hasExactPhysicalProjection(snapshot, activation.selected, desired);
  const expectedPrevious = activation
    ? getActivationPhysicalPrevious(activation)
    : undefined;
  const hasActivationProjection =
    activation !== null &&
    activation.selected !== null &&
    expectedPrevious !== undefined;
  const inertLegacyTombstone =
    activation === null &&
    installation?.state === 'uninstalled' &&
    marker === null &&
    observed.health === 'absent';
  const activationMismatch = installation
    ? inertLegacyTombstone || hasActivationProjection
      ? !inertLegacyTombstone &&
        (!hasSameReleaseReference(installation.current, activation?.selected) ||
          !hasSameReleaseReference(installation.previous, expectedPrevious))
      : true
    : activation !== null;
  const activationUnsettled =
    (activation !== null &&
      activation.phase !== LocalApplicationActivationPhase.ACTIVE) ||
    admission?.state === 'CLOSED';
  return {
    ...observed,
    activation: createActivationStatusView(activation),
    ...(request.retainedTransition
      ? {
          admission: retainedAdmission,
          drainGeneration: {
            recordVersion: activation?.recordVersion ?? null,
            selectionGeneration: activation?.selectionGeneration ?? null,
            managedClose: close ?? null,
            // Public health is degraded by a pause even for a ready A.
            residentHealth: observed.health,
          },
          retainedTransition: {
            ...(awaitingStart ? { awaitingStart: true } : {}),
            ...(retryTarget ? { retryTarget: true } : {}),
            ...(readySource ? { readySource: true } : {}),
            ...(publication ? { publication } : {}),
            next: retainedTransitionId(activation),
            pending: activation?.transition?.transitionId ?? null,
            last: activation?.lastTransition?.transitionId ?? null,
          },
        }
      : {}),
    desiredConvergence: createDesiredConvergenceStatus(
      context,
      snapshot,
      blocker,
    ),
    ...(activationMismatch
      ? {
          integrity: { status: 'invalid' },
        }
      : {}),
    ...(activationMismatch || activationUnsettled
      ? { health: 'degraded' }
      : {}),
  };
}

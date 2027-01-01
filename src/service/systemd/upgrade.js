import path from 'node:path';

import { createCoordinatorQuiescenceBarrier } from '../../ledger/coordinator-quiescence-barrier.js';
import { selectedLocalRevision } from '../../ledger/records/local-admission.js';
import {
  CoordinatorAuthorityStatus,
  createCoordinatorAuthority,
} from '../../ledger/coordinator-authority.js';
import {
  LocalApplicationActivationAction,
  LocalApplicationActivationPhase,
  assertLocalApplicationActivationTransitionId,
} from '../../ledger/local-application-activation.js';
import { assertArtifactId } from '../../contracts/artifact-record.js';
import { isStoppedRollbackSource } from './systemd-user-service.js';
import { validateDrainGuard } from './systemd-drain-fence.js';
import { ServiceDrainRefusedError } from './systemd-service-drain.js';
import {
  assertLocalApplicationQuiescent,
  inspectLocalApplicationQuiescence,
} from '../local-application-quiescence.js';
import {
  hasCode,
  lstatIfPresent,
  writeFileAtomic,
  hasSameReleaseReference,
} from './release-files.js';
import {
  SERVICE_RESULT_SCHEMA_VERSION,
  SERVICE_RESULT_KIND,
  isVerifiedUnreadySource,
  retainedTransitionId,
} from './status.js';

export const ACTIVATION_RECOVERY_REMEDIATION =
  'Run service recover before retrying activation.';
const CONVERGE_RECOVERY_REMEDIATION =
  'Retry service converge from this exact desired SEA.';
const CONVERGE_ROLLBACK_RECOVERY_REMEDIATION =
  'Run service recover before retrying desired-target convergence.';
const ACTIVE_REINSTALL_RECOVERY_REMEDIATION =
  'Run service install again from the exact selected SEA to resume repair.';

/**
 * Mark only failures after an authorized ACTIVE repair begins. Durable
 * activation remains ACTIVE, so replay is either selected-release
 * `service install` or exact-desired `service converge`, never activation
 * `recover`.
 * @param {unknown} error - Interrupted physical repair.
 * @param {string} [remediation] - Exact safe replay guidance.
 * @returns {Error} - Actionable replay error.
 */
function createActiveReinstallRecoveryRequiredError(
  error,
  remediation = ACTIVE_REINSTALL_RECOVERY_REMEDIATION,
) {
  if (
    error instanceof Error &&
    hasCode(error, 'systemd-user-service-active-reinstall-recovery-required') &&
    'remediation' in error &&
    error.remediation === remediation
  ) {
    return error;
  }
  const causeMessage =
    error instanceof Error
      ? error.message
      : 'Systemd user-service ACTIVE repair was interrupted.';
  const failure = new Error(causeMessage);
  failure.name = 'SystemdUserServiceActiveReinstallRecoveryRequiredError';
  Object.assign(failure, {
    code: 'systemd-user-service-active-reinstall-recovery-required',
    remediation,
    cause: error,
  });
  return failure;
}

/** A verified release actually failed its start, distinct from a failed probe. */
class RetainedReleaseStartFailedError extends Error {}

/**
 * Refuse desired-target convergence across an in-flight rollback. Only the
 * direction-neutral recovery command may settle that ambiguity.
 * @returns {Error} - Stable rollback-recovery boundary.
 */
function createConvergeRollbackRecoveryRequiredError() {
  const failure = new Error(
    'Desired-target convergence cannot resolve an in-flight rollback.',
  );
  failure.name = 'SystemdUserServiceConvergeRollbackRecoveryRequiredError';
  Object.assign(failure, {
    code: 'systemd-user-service-converge-rollback-recovery-required',
    remediation: CONVERGE_ROLLBACK_RECOVERY_REMEDIATION,
  });
  return failure;
}

/**
 * Mark a lost post-settlement proof of the exact desired resident. The
 * durable transition is already ACTIVE, so replay is the same convergence
 * request rather than transition-only recovery.
 * @param {unknown} error - Exact proof failure.
 * @returns {Error} - Stable desired-proof error.
 */
function createConvergeProofRequiredError(error) {
  if (
    error instanceof Error &&
    hasCode(error, 'systemd-user-service-converge-proof-required') &&
    'remediation' in error &&
    error.remediation === CONVERGE_RECOVERY_REMEDIATION
  ) {
    return error;
  }
  const failure = new Error(
    error instanceof Error
      ? error.message
      : 'Desired-target convergence lost its exact resident proof.',
  );
  failure.name = 'SystemdUserServiceConvergeProofRequiredError';
  Object.assign(failure, {
    code: 'systemd-user-service-converge-proof-required',
    remediation: CONVERGE_RECOVERY_REMEDIATION,
    cause: error,
  });
  return failure;
}

/**
 * @typedef {object} LockedActivationRuntime
 * @property {ReturnType<typeof import('../../ledger/local-application-activation.js').createLocalApplicationActivation>} activation - Durable selection.
 * @property {Readonly<Record<string, Function>>} coordinator - Activation operations.
 * @property {Readonly<Record<string, Function>>} driver - Physical host operations.
 * @property {{listRuns: Function, getRun: Function}} ledger - Verified run directory.
 * @property {{db: import('../../storage/base.js').DBClient, tableName: string}} control - Routed activation access.
 * @property {boolean} draining - A managed admission handoff remains closed.
 * @property {string | undefined} pausedRestore - Exact interrupted cold installation, if any.
 * @property {string | null} pinnedRevision - Local admission pinned revision, if any.
 * @property {() => Promise<void>} suspendControl - Release the store, retaining the operation lock.
 */

/** @typedef {Readonly<Record<string, string>>} Layout */
/** @typedef {Readonly<Record<string, any>>} ServiceRecord */
/** @typedef {{pair: import('../../host/embedded/revision-runtime-assets.js').EmbeddedRevisionRuntimePair, layout: Readonly<Record<string, string>>, uid: number, filesystemUid: number}} ServiceContext */

/**
 * Choose and recover an exact release only inside the manager’s locked callback.
 * @param {{
 *   readInstallation: (layout: Layout, uid: number, filesystemUid: number, target: unknown, readOptions?: {allowUninstalledTargetMismatch?: boolean}) => Promise<ServiceRecord | null>,
 *   observeInstallation: (installation: ServiceRecord, observationOptions?: {tolerateSystemdFailure?: boolean, integrity?: ServiceRecord, deadline?: number, guardedRollback?: boolean}) => Promise<Record<string, any>>,
 *   fsOps: typeof import('node:fs').promises,
 *   inspectBytes: typeof import('../../host/packaged-artifact.js').inspectArtifactBytes,
 *   artifactPath: string,
 *   inspectPhysicalSelectionRepair: (context: ServiceContext, projection: ServiceRecord) => Promise<Readonly<{needsRepair: boolean}>>,
 *   verifyPhysicalSelection: (context: ServiceContext, projection: ServiceRecord) => Promise<{installation: ServiceRecord, integrity: ServiceRecord, systemd: ServiceRecord}>,
 *   waitForActivationOutcome: (installation: ServiceRecord, integrity: ServiceRecord, options?: {repairInactive?: boolean, guardedRollback?: boolean}) => Promise<'healthy'|'failed'>,
 *   resolveContext: () => Promise<ServiceContext>,
 *   assertLinger: (uid: number) => Promise<void>,
 *   withLockedActivation: (context: ServiceContext, handler: (runtime: LockedActivationRuntime) => Promise<Record<string, any>>, runtimeOptions?: {preflightFirstInstall?: boolean, activationRecoveryRemediation?: string, allowDrain?: boolean, install?: boolean, manualHandoff?: 'update' | 'recover', reportPausedDrain?: boolean}) => Promise<Record<string, any>>,
 *   readConvergenceSelection: (runtime: LockedActivationRuntime, appId: string) => Promise<ServiceRecord | null>,
 *   createToken: () => string,
 *   readAdmission: (control: LockedActivationRuntime['control'], appId: string) => Promise<ServiceRecord>,
 *   readActivationRelease: (context: {pair: import('../../host/embedded/revision-runtime-assets.js').EmbeddedRevisionRuntimePair, layout: Layout, filesystemUid: number}, reference: Readonly<{artifactId: string, revisionId: string}>) => Promise<ServiceRecord>,
 *   drainActivation: (context: ServiceContext, runtime: LockedActivationRuntime, target: {artifactId: string, revisionId: string}, request: {recovering?: boolean, fromArtifactId?: string, retainedTransition?: string, drainGuard?:import('./systemd-drain-fence.js').DrainGuard}) => Promise<ServiceRecord>,
 * }} ports - Manager capabilities.
 * @returns {{
 *   install: () => Promise<Record<string, any>>,
 *   converge: (guard?: {retainedTransition?: string}) => Promise<Record<string, any>>,
 *   update: (input?: {drain?: boolean, fromArtifactId?: string,drainGuard?:unknown}) => Promise<Record<string, any>>,
 *   rollback: () => Promise<Record<string, any>>,
 *   recover: () => Promise<Record<string, any>>,
 * }} - Bound operations for this service manager.
 */
export function createUpgradeOperations({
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
}) {
  /**
   * Convert an internal activation result into the stable service receipt used
   * by both JSON and human operator surfaces.
   * @param {{pair: import('../../host/embedded/revision-runtime-assets.js').EmbeddedRevisionRuntimePair, layout: Readonly<Record<string, string>>, uid: number, filesystemUid: number}} context - App context.
   * @param {Readonly<Record<string, any>>} result - Activation result.
   * @param {string} [action] - Optional public action override.
   * @returns {Promise<Record<string, any>>} - Stable receipt.
   */
  async function createActivationReceipt(context, result, action) {
    const installation = await readInstallation(
      context.layout,
      context.uid,
      context.filesystemUid,
      context.pair.runtime.target,
    );
    let health = 'degraded';
    let provenActive = null;
    if (installation?.state === 'installed') {
      const observed = await observeInstallation(installation, {
        tolerateSystemdFailure: true,
      });
      health = observed.health;
      if (
        observed.health === 'healthy' &&
        result.activation?.selected &&
        hasSameReleaseReference(
          installation.current,
          result.activation.selected,
        )
      ) {
        provenActive = result.activation.selected;
      }
    } else if (!result.activation) {
      health = 'absent';
    }
    const rollback = result.activation?.rollbackCandidate || null;
    const blockingWork = result.quiescence
      ? Object.freeze({
          reason: result.reason,
          blockerCount: result.quiescence.blockerCount,
          blockers: result.quiescence.blockers,
          blockersTruncated: result.quiescence.blockersTruncated === true,
        })
      : null;
    return {
      schemaVersion: SERVICE_RESULT_SCHEMA_VERSION,
      kind: SERVICE_RESULT_KIND,
      action: action || result.operation,
      requestStatus: result.requestStatus,
      appId: context.pair.runtime.appId,
      outcome: result.settledOutcome,
      unit: context.layout.unitName,
      health,
      activeArtifactId: provenActive?.artifactId || null,
      activeRevisionId: provenActive?.revisionId || null,
      rollbackArtifactId: rollback?.artifactId || null,
      rollbackRevisionId: rollback?.revisionId || null,
      reason: result.reason,
      blockingWork,
    };
  }

  /**
   * Create the target-enforcing convergence receipt. A fulfilled result is
   * accepted only while the invoking artifact remains independently healthy.
   * @param {{pair: import('../../host/embedded/revision-runtime-assets.js').EmbeddedRevisionRuntimePair, layout: Readonly<Record<string, string>>, uid: number, filesystemUid: number}} context - App context.
   * @param {Readonly<Record<string, any>>} result - Activation result.
   * @param {Readonly<{artifactId: string, revisionId: string}>} target - Exact invoking release.
   * @returns {Promise<Record<string, any>>} - Proven convergence receipt.
   */
  async function createDesiredConvergenceReceipt(context, result, target) {
    let receipt;
    try {
      receipt = await createActivationReceipt(context, result, 'converge');
    } catch (error) {
      throw createConvergeProofRequiredError(error);
    }
    if (
      receipt.requestStatus === 'fulfilled' &&
      (receipt.outcome !== 'target-active' ||
        receipt.health !== 'healthy' ||
        receipt.activeArtifactId !== target.artifactId ||
        receipt.activeRevisionId !== target.revisionId)
    ) {
      throw createConvergeProofRequiredError(
        new Error(
          'Desired-target convergence could not re-prove the exact healthy invoking release.',
        ),
      );
    }
    return receipt;
  }

  /**
   * A data root restored from a cold checkpoint keeps the ACTIVE selection but
   * carries no releases, receipt or wiring. The invoking artifact may supply
   * its own exact bytes there. Retained evidence is never replaced: an
   * installation receipt or any existing release leaves repair to fail closed.
   * @param {{pair: import('../../host/embedded/revision-runtime-assets.js').EmbeddedRevisionRuntimePair, layout: Readonly<Record<string, string>>, uid: number, filesystemUid: number}} context - App context.
   * @param {LockedActivationRuntime} runtime - Locked activation runtime.
   * @param {Readonly<{artifactId: string, revisionId: string}>} release - Invoking release already named by the ACTIVE selection.
   * @returns {Promise<boolean>} - Whether the absent release was staged.
   */
  async function stageRestoredRelease(context, runtime, release) {
    if (!(await isRestoredReleaseAbsent(context, release))) return false;
    await runtime.driver.stageRelease({
      appId: context.pair.runtime.appId,
      release,
    });
    return true;
  }

  /**
   * @param {{layout: Readonly<Record<string, string>>}} context - App context.
   * @param {Readonly<{artifactId: string}>} release - Durable release reference.
   * @returns {Promise<boolean>} - Whether neither a receipt nor this release exists.
   */
  async function isRestoredReleaseAbsent(context, release) {
    return (
      !(await lstatIfPresent(fsOps, context.layout.installationPath)) &&
      !(await lstatIfPresent(
        fsOps,
        path.join(context.layout.releasesRoot, release.artifactId),
      ))
    );
  }

  /**
   * Reproject an intentionally uninstalled ACTIVE selection without changing
   * activation record version or selection generation. The retained release
   * is the only target accepted; switching artifacts is `update`.
   * @param {{pair: import('../../host/embedded/revision-runtime-assets.js').EmbeddedRevisionRuntimePair, layout: Readonly<Record<string, string>>, uid: number, filesystemUid: number}} context - App context.
   * @param {LockedActivationRuntime} runtime - Locked activation runtime.
   * @param {Readonly<Record<string, any>>} current - Exact ACTIVE state.
   * @param {{requireInvokingRelease?: boolean, recoveryRemediation?: string, guardedRollback?: boolean}} [options] - Reprojection authority and safe replay guidance.
   * @returns {Promise<Readonly<Record<string, any>>>} - Synthetic activation result.
   */
  async function reinstallActiveSelection(
    context,
    runtime,
    current,
    options = {},
  ) {
    if (
      current.phase !== LocalApplicationActivationPhase.ACTIVE ||
      !current.selected
    ) {
      throw new Error(
        'Systemd service reinstall requires one exact ACTIVE activation selection.',
      );
    }
    if (options.requireInvokingRelease !== false) {
      const artifact = await inspectBytes(artifactPath);
      const target = Object.freeze({
        artifactId: artifact.artifactId,
        revisionId: context.pair.runtime.revisionId,
      });
      if (!hasSameReleaseReference(current.selected, target)) {
        throw new Error(
          'A different activation release is selected; use service update.',
        );
      }
      await stageRestoredRelease(context, runtime, target);
      if (
        current.rollbackCandidate &&
        (await isRestoredReleaseAbsent(context, current.rollbackCandidate))
      ) {
        throw new Error(
          `The retained rollback release ${current.rollbackCandidate.artifactId} is absent. Run service install from that exact SEA to stage it, then again from the selected SEA.`,
        );
      }
    }
    const projection = Object.freeze({
      appId: context.pair.runtime.appId,
      current: current.selected,
      previous: current.rollbackCandidate,
      destination: 'target',
      action: 'install',
      transitionId: null,
      pausedRestore: runtime.pausedRestore,
    });
    const physical = await inspectPhysicalSelectionRepair(context, projection);
    let needsRepair = physical.needsRepair;
    if (options.guardedRollback && needsRepair)
      throw new Error('The retained rollback source projection has changed.');
    if (!needsRepair) {
      const verified = await verifyPhysicalSelection(context, projection);
      const observed = await observeInstallation(verified.installation, {
        integrity: verified.integrity,
        guardedRollback: options.guardedRollback,
      });
      if (
        options.guardedRollback &&
        observed.health !== 'healthy' &&
        !isVerifiedUnreadySource(observed, current.selected)
      )
        throw new Error('Cannot verify the retained rollback source runtime.');
      if (
        observed.health === 'starting' ||
        (options.guardedRollback &&
          observed.health === 'degraded' &&
          observed.systemd.activeState === 'active')
      ) {
        needsRepair =
          (await waitForActivationOutcome(
            verified.installation,
            verified.integrity,
            { repairInactive: true, guardedRollback: options.guardedRollback },
          )) === 'failed';
      } else if (
        observed.health === 'stopped' ||
        observed.health === 'failed' ||
        observed.health === 'degraded'
      ) {
        needsRepair = true;
      } else if (observed.health !== 'healthy') {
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
    }
    if (needsRepair) {
      try {
        await runtime.driver.stopService({ appId: context.pair.runtime.appId });
        await runtime.driver.proveServiceInactive({
          appId: context.pair.runtime.appId,
        });
        await runtime.driver.selectRelease(projection);
        await runtime.driver.verifySelection(projection);
        const activated = await runtime.driver.activateRelease({
          appId: context.pair.runtime.appId,
          release: current.selected,
          guardedRollback: options.guardedRollback,
        });
        if (activated.status !== 'healthy') {
          throw new RetainedReleaseStartFailedError(
            'Retained systemd activation release failed during reinstall.',
          );
        }
        await runtime.driver.verifyActiveRelease({
          appId: context.pair.runtime.appId,
          release: current.selected,
        });
      } catch (error) {
        throw createActiveReinstallRecoveryRequiredError(
          error,
          options.recoveryRemediation,
        );
      }
    }
    return Object.freeze({
      operation: 'install',
      appId: context.pair.runtime.appId,
      requestStatus: 'fulfilled',
      settledOutcome: 'target-active',
      reason: null,
      activation: current,
      quiescence: null,
    });
  }

  /**
   * Re-prove and, when necessary, repair an ACTIVE source projection before
   * beginning an update to a different invoking release.
   * @param {{pair: import('../../host/embedded/revision-runtime-assets.js').EmbeddedRevisionRuntimePair, layout: Readonly<Record<string, string>>, uid: number, filesystemUid: number}} context - App context.
   * @param {LockedActivationRuntime} runtime - Locked activation runtime.
   * @param {Readonly<Record<string, any>>} current - Exact ACTIVE activation.
   * @param {{repairAuthorizedSource?: boolean, repairRecoveryRemediation?: string}} [options] - Whether target convergence may resume a receipt-backed source repair and its safe replay guidance.
   * @returns {Promise<void>} - Resolves after the source projection is safe.
   */
  async function prepareActiveSourceForUpdate(
    context,
    runtime,
    current,
    options = {},
  ) {
    const installation = await readInstallation(
      context.layout,
      context.uid,
      context.filesystemUid,
      context.pair.runtime.target,
      { allowUninstalledTargetMismatch: true },
    );
    if (
      installation?.state === 'uninstalled' ||
      options.repairAuthorizedSource === true
    ) {
      await reinstallActiveSelection(context, runtime, current, {
        requireInvokingRelease: false,
        recoveryRemediation: options.repairRecoveryRemediation,
      });
      return;
    }
    const projection = Object.freeze({
      appId: context.pair.runtime.appId,
      current: current.selected,
      previous: current.rollbackCandidate,
    });
    const physical = await inspectPhysicalSelectionRepair(context, projection);
    if (physical.needsRepair) {
      throw new Error(
        'The durable activation lacks its exact installed source projection; invoke its exact selected SEA and run service install before service update.',
      );
    }
  }

  /**
   * An ordinary change requires a healthy source, so a release that cannot
   * start could never be left. Only for the exact retained rollback, accept
   * proof that the unhealthy source is stopped, owes no durable work and holds
   * no coordinator authority. Its successor could not start past a retained
   * coordinator, and this source could not be restored either. Every refusal
   * leaves the ACTIVE selection and the request unused.
   * @param {{pair: import('../../host/embedded/revision-runtime-assets.js').EmbeddedRevisionRuntimePair, layout: Readonly<Record<string, string>>, uid: number, filesystemUid: number}} context - App context.
   * @param {LockedActivationRuntime} runtime - Locked activation runtime.
   * @param {Readonly<Record<string, any>>} current - Exact ACTIVE activation matched to the request.
   * @param {unknown} cause - Why the source could not be made healthy.
   * @param {boolean} unpinned - Only unpinned rollback may outlive a killed owner.
   * @returns {Promise<void>} - Resolves once the exact change is durable.
   */
  async function beginRollbackFromUnhealthySource(
    context,
    runtime,
    current,
    cause,
    unpinned,
  ) {
    // A lost manager query, failed repair or lost start response says nothing
    // about whether this release can run. Do not durably disable restoration.
    const failure =
      cause instanceof Error &&
      hasCode(cause, 'systemd-user-service-active-reinstall-recovery-required')
        ? cause.cause
        : cause;
    const timeout = hasCode(failure, 'systemd-user-service-health-timeout')
      ? /** @type {Record<string, any>} */ (failure)
      : null;
    const stalled =
      timeout?.expected === 'healthy-or-failed' &&
      ['starting', 'degraded'].includes(timeout.status?.health) &&
      isVerifiedUnreadySource(timeout.status, current.selected);
    if (!(failure instanceof RetainedReleaseStartFailedError) && !stalled)
      throw cause;
    const appId = context.pair.runtime.appId;
    const assertQuiescent = async () =>
      assertLocalApplicationQuiescent(
        await inspectLocalApplicationQuiescence({
          ledger: runtime.ledger,
          appId,
        }),
      );
    const verified = await verifyPhysicalSelection(context, {
      appId,
      current: current.selected,
      previous: current.rollbackCandidate,
    });
    const observed = await observeInstallation(verified.installation, {
      integrity: verified.integrity,
      guardedRollback: unpinned,
    });
    if (observed.health === 'healthy') return;
    // The restart timer may have fired (or the process exited) while we
    // reverified both releases. Require independent evidence, not the same
    // phase of the loop. A single failed start still needs a terminal probe.
    if (
      !isVerifiedUnreadySource(observed, current.selected) ||
      (!stalled &&
        !['failed', 'inactive'].includes(observed.systemd.activeState))
    )
      throw cause;
    await assertQuiescent();
    await runtime.driver.stopService({ appId });
    await runtime.driver.proveServiceInactive({ appId });
    const stopped = await observeInstallation(verified.installation, {
      integrity: verified.integrity,
      guardedRollback: unpinned,
    });
    if (
      !isStoppedRollbackSource(
        stopped.systemd,
        stopped.runtime,
        current.selected,
      ) ||
      !isVerifiedUnreadySource(stopped, current.selected)
    )
      throw cause;
    await assertQuiescent();
    const authority = await createCoordinatorAuthority(runtime.control).get({
      appId,
    });
    if (authority?.status === CoordinatorAuthorityStatus.ACTIVE) {
      throw new Error(
        'The stopped release still holds coordinator authority; recover the coordinator before rollback.',
        { cause },
      );
    }
    await runtime.activation.beginChange({
      appId,
      action: LocalApplicationActivationAction.UPDATE,
      source: current.selected,
      target: current.rollbackCandidate,
      unhealthyRollbackId: retainedTransitionId(current),
    });
  }

  /** @returns {Promise<Record<string, any>>} - Installation receipt. */
  async function install() {
    const context = await resolveContext();
    await assertLinger(context.uid);
    return await withLockedActivation(
      context,
      async (runtime) => {
        const current = await readConvergenceSelection(
          runtime,
          context.pair.runtime.appId,
        );
        const artifact = await inspectBytes(artifactPath);
        const target = Object.freeze({
          artifactId: artifact.artifactId,
          revisionId: context.pair.runtime.revisionId,
        });
        let result;
        if (current?.phase === LocalApplicationActivationPhase.ACTIVE) {
          if (!hasSameReleaseReference(current.selected, target)) {
            const installation = await readInstallation(
              context.layout,
              context.uid,
              context.filesystemUid,
              context.pair.runtime.target,
              { allowUninstalledTargetMismatch: true },
            );
            if (installation?.state !== 'uninstalled') {
              if (
                current.rollbackCandidate &&
                hasSameReleaseReference(current.rollbackCandidate, target) &&
                (await stageRestoredRelease(context, runtime, target))
              ) {
                throw new Error(
                  'Staged the retained rollback release; no service was started. Run service install from the exact selected SEA to finish.',
                );
              }
              throw new Error(
                installation?.state === 'installed'
                  ? 'A different activation release is selected; use service update.'
                  : 'The durable activation lacks its installed source projection; invoke its exact selected SEA and run service install before service update.',
              );
            }
            await reinstallActiveSelection(context, runtime, current, {
              requireInvokingRelease: false,
            });
            result = await runtime.coordinator.update({
              appId: context.pair.runtime.appId,
              target,
            });
          } else {
            result = await reinstallActiveSelection(context, runtime, current);
          }
        } else {
          result = await runtime.coordinator.install({
            appId: context.pair.runtime.appId,
            target,
          });
        }
        const receipt = await createActivationReceipt(
          context,
          result,
          'install',
        );
        if (runtime.pausedRestore && receipt.health === 'healthy') {
          const installation = await readInstallation(
            context.layout,
            context.uid,
            context.filesystemUid,
            context.pair.runtime.target,
          );
          if (installation?.pausedRestore !== runtime.pausedRestore)
            throw new Error(
              'Paused restore receipt changed before completion.',
            );
          const completed = { ...installation };
          delete completed.pausedRestore;
          await writeFileAtomic({
            fsOps,
            filePath: context.layout.installationPath,
            contents: `${JSON.stringify(completed, null, 2)}\n`,
            mode: 0o600,
            token: createToken(),
            uid: context.filesystemUid,
          });
        }
        return receipt;
      },
      { preflightFirstInstall: true, install: true },
    );
  }

  /**
   * Treat the invoking artifact as the desired resident release. Resume one
   * non-rollback durable transition before making at most one exact-target
   * install, repair, or update attempt.
   * @param {{retainedTransition?: string}} [guard] - Internal pinned deployment precondition.
   * @returns {Promise<Record<string, any>>} - Activation receipt.
   */
  async function converge(guard = {}) {
    const context = await resolveContext();
    await assertLinger(context.uid);
    return await withLockedActivation(
      context,
      async (runtime) => {
        let current = await readConvergenceSelection(
          runtime,
          context.pair.runtime.appId,
        );
        const artifact = await inspectBytes(artifactPath);
        const target = Object.freeze({
          artifactId: artifact.artifactId,
          revisionId: context.pair.runtime.revisionId,
        });
        if (guard.retainedTransition !== undefined) {
          if (!current)
            throw new Error(
              'Deployment rollback requires a retained release pair.',
            );
          // Repeat the controller's read-only preflight under the service lock.
          // Never recover an unrelated change, install absent bytes, or switch
          // back to a source that was already retired by this request. The
          // latest settled transition can only repair the release it selected.
          const id = guard.retainedTransition;
          assertLocalApplicationActivationTransitionId(id);
          const { appId } = context.pair.runtime;
          const admission = await readAdmission(runtime.control, appId);
          const paused = admission.state === 'CLOSED';
          if (
            paused &&
            (admission.drain?.transitionId !== id ||
              !hasSameReleaseReference(admission.drain.target, target))
          ) {
            throw new Error(
              'Deployment rollback conflicts with an admission pause.',
            );
          }
          const active =
            current.phase === LocalApplicationActivationPhase.ACTIVE;
          const completed =
            active && current.lastTransition?.transitionId === id;
          const matches = active
            ? completed
              ? current.lastTransition.outcome === 'target-active'
                ? current.rollbackCandidate &&
                  hasSameReleaseReference(current.selected, target)
                : paused
                  ? hasSameReleaseReference(current.rollbackCandidate, target)
                  : hasSameReleaseReference(current.selected, target)
              : !paused &&
                id === retainedTransitionId(current) &&
                hasSameReleaseReference(current.rollbackCandidate, target)
            : current.transition?.action ===
                LocalApplicationActivationAction.UPDATE &&
              current.transition.transitionId === id &&
              hasSameReleaseReference(current.rollbackCandidate, target) &&
              hasSameReleaseReference(current.transition.target, target);
          const pinned = !paused && admission.revisionId !== null;
          if (
            !matches ||
            (paused && current.transition?.retryTarget) ||
            (pinned &&
              (admission.revisionId !== current.selected.revisionId ||
                (!active && admission.revisionId !== target.revisionId)))
          ) {
            throw new Error(
              'Deployment rollback conflicts with the retained release pair.',
            );
          }
          await runtime.suspendControl();
          if (active) {
            if (!hasSameReleaseReference(current.selected, target)) {
              await verifyPhysicalSelection(context, {
                appId: context.pair.runtime.appId,
                current: current.selected,
                previous: current.rollbackCandidate,
              });
            }
          } else {
            await readActivationRelease(context, current.transition.source);
            await readActivationRelease(context, target);
          }
          // Only a pinned revision switch needs a managed schedule handoff.
          // A crash can leave either the target or the restored source ACTIVE
          // with this request's pause still closed. Finish only that handoff.
          const managed =
            paused || (pinned && admission.revisionId !== target.revisionId);
          let result;
          if (managed) {
            result = await drainActivation(context, runtime, target, {
              retainedTransition: id,
            });
          } else if (completed) {
            result = await reinstallActiveSelection(context, runtime, current, {
              recoveryRemediation: CONVERGE_RECOVERY_REMEDIATION,
            });
          } else {
            // update resumes the exact change and reports refusal/restoration.
            // Generic convergence could start another change after recovery.
            if (active) {
              try {
                await reinstallActiveSelection(context, runtime, current, {
                  requireInvokingRelease: false,
                  guardedRollback: !pinned,
                  recoveryRemediation: CONVERGE_RECOVERY_REMEDIATION,
                });
              } catch (error) {
                await beginRollbackFromUnhealthySource(
                  context,
                  runtime,
                  current,
                  error,
                  !pinned,
                );
              }
            }
            result = await runtime.coordinator.update({ appId, target });
          }
          const receipt = await createDesiredConvergenceReceipt(
            context,
            result,
            target,
          );
          const after = await readAdmission(runtime.control, appId);
          if (
            receipt.requestStatus !== 'pending' &&
            (after.state !== 'OPEN' ||
              ((managed || pinned || after.revisionId !== null) &&
                after.revisionId !== receipt.activeRevisionId))
          ) {
            throw new Error(
              'Rollback could not prove open admission for the selected release.',
            );
          }
          return { ...receipt, admission: after };
        }
        let result;

        if (
          current &&
          current.phase !== LocalApplicationActivationPhase.ACTIVE
        ) {
          if (
            current.transition?.action ===
            LocalApplicationActivationAction.ROLLBACK
          ) {
            throw createConvergeRollbackRecoveryRequiredError();
          }
          const recoveringTarget = current.transition?.target;
          const replaceableFirstInstall =
            current.transition?.action ===
              LocalApplicationActivationAction.INSTALL &&
            current.transition.source === null &&
            recoveringTarget &&
            !hasSameReleaseReference(recoveringTarget, target);
          if (replaceableFirstInstall) {
            result = await runtime.coordinator.install({
              appId: context.pair.runtime.appId,
              target,
            });
            return await createDesiredConvergenceReceipt(
              context,
              result,
              target,
            );
          }
          result = await runtime.coordinator.recover({
            appId: context.pair.runtime.appId,
          });
          if (result.requestStatus !== 'fulfilled') {
            return await createDesiredConvergenceReceipt(
              context,
              result,
              target,
            );
          }
          current = await readConvergenceSelection(
            runtime,
            context.pair.runtime.appId,
          );
          if (
            recoveringTarget &&
            hasSameReleaseReference(recoveringTarget, target) &&
            current?.phase === LocalApplicationActivationPhase.ACTIVE &&
            hasSameReleaseReference(current.selected, target)
          ) {
            return await createDesiredConvergenceReceipt(
              context,
              result,
              target,
            );
          }
        }

        if (!current) {
          result = await runtime.coordinator.install({
            appId: context.pair.runtime.appId,
            target,
          });
        } else if (
          current.phase === LocalApplicationActivationPhase.ACTIVE &&
          hasSameReleaseReference(current.selected, target)
        ) {
          result = await reinstallActiveSelection(context, runtime, current, {
            recoveryRemediation: CONVERGE_RECOVERY_REMEDIATION,
          });
        } else if (
          current.phase === LocalApplicationActivationPhase.ACTIVE &&
          current.selected
        ) {
          await prepareActiveSourceForUpdate(context, runtime, current, {
            repairAuthorizedSource: true,
            repairRecoveryRemediation: CONVERGE_RECOVERY_REMEDIATION,
          });
          result = await runtime.coordinator.update({
            appId: context.pair.runtime.appId,
            target,
          });
        } else {
          throw new Error(
            'Systemd service convergence could not recover one exact ACTIVE source release.',
          );
        }
        return await createDesiredConvergenceReceipt(context, result, target);
      },
      {
        allowDrain: guard.retainedTransition !== undefined,
        preflightFirstInstall: true,
        activationRecoveryRemediation: CONVERGE_RECOVERY_REMEDIATION,
      },
    );
  }

  /**
   * @param {{pair: import('../../host/embedded/revision-runtime-assets.js').EmbeddedRevisionRuntimePair, layout: Readonly<Record<string, string>>, uid: number, filesystemUid: number}} context - Packaged app.
   * @param {LockedActivationRuntime} runtime - Operation lock and routed store.
   * @param {boolean} recovering - Recover an interrupted managed pause.
   * @param {string} [fromArtifactId] - Journal-pinned remote source.
   * @param {import('./systemd-drain-fence.js').DrainGuard} [drainGuard] - Journal-pinned selection and admission.
   * @returns {Promise<Record<string, any>>} - Independently verified receipt.
   */
  async function runDrain(
    context,
    runtime,
    recovering,
    fromArtifactId,
    drainGuard,
  ) {
    const target = {
      artifactId: (await inspectBytes(artifactPath)).artifactId,
      revisionId: context.pair.runtime.revisionId,
    };
    if (!recovering && !runtime.draining && !drainGuard) {
      // A controller needs a definitive refusal for an independent pause.
      // Let the drain driver certify it before any physical reprojection.
      const admission = await createCoordinatorQuiescenceBarrier(
        runtime.control,
      ).get({ appId: context.pair.runtime.appId });
      const current = await runtime.activation.get({
        appId: context.pair.runtime.appId,
      });
      await runtime.suspendControl();
      if (
        admission?.state !== 'CLOSED' &&
        current?.phase === LocalApplicationActivationPhase.ACTIVE &&
        current.selected &&
        (!runtime.pinnedRevision ||
          runtime.pinnedRevision === current.selected.revisionId) &&
        (!fromArtifactId ||
          hasSameReleaseReference(current.selected, target) ||
          fromArtifactId === current.selected.artifactId)
      ) {
        const installation = await readInstallation(
          context.layout,
          context.uid,
          context.filesystemUid,
          context.pair.runtime.target,
          { allowUninstalledTargetMismatch: true },
        );
        if (installation?.state === 'uninstalled') {
          await reinstallActiveSelection(context, runtime, current, {
            requireInvokingRelease: false,
          });
        }
      }
    }
    const result = await drainActivation(context, runtime, target, {
      recovering,
      fromArtifactId,
      drainGuard,
    }).catch((error) => {
      if (recovering || !(error instanceof ServiceDrainRefusedError))
        throw error;
      // Nothing changed. A structured refusal lets a remote controller settle
      // its journal on the source instead of retrying a drain A cannot do.
      return {
        operation: 'update',
        activation: error.activation,
        requestStatus: 'refused',
        settledOutcome: 'source-retained',
        reason: error.reason,
      };
    });
    const receipt = await createActivationReceipt(context, result);
    const admission = await createCoordinatorQuiescenceBarrier(
      runtime.control,
    ).get({ appId: context.pair.runtime.appId });
    const state = admission?.state ?? 'OPEN';
    if (
      receipt.requestStatus === 'fulfilled' &&
      (state !== 'OPEN' ||
        receipt.health !== 'healthy' ||
        receipt.activeArtifactId !== result.activation.selected.artifactId ||
        receipt.activeRevisionId !== result.activation.selected.revisionId ||
        (!recovering &&
          !hasSameReleaseReference(result.activation.selected, target)))
    ) {
      throw new Error(
        'Drain lost its exact active release proof. Retry service update --drain.',
      );
    }
    return {
      ...receipt,
      ...(drainGuard
        ? {
            drainTransitionId:
              result.activation.transition?.transitionId ??
              result.activation.lastTransition?.transitionId,
          }
        : {}),
      admission: { state, version: admission?.version ?? 0 },
    };
  }

  /**
   * @param {{drain?: boolean, fromArtifactId?: string,drainGuard?:unknown}} [input] - Opt-in service drain.
   * @returns {Promise<Record<string, any>>} - Update receipt.
   */
  async function update(input = {}) {
    const guard =
      input.drainGuard === undefined
        ? undefined
        : validateDrainGuard(input.drainGuard);
    if (guard && !input.fromArtifactId)
      throw new Error('Missing pinned drain source.');
    if (input.fromArtifactId !== undefined) {
      assertArtifactId(input.fromArtifactId);
      if (input.drain !== true)
        throw new Error('A pinned source requires --drain.');
    }
    const context = await resolveContext();
    await assertLinger(context.uid);
    if (input.drain === true) {
      return await withLockedActivation(
        context,
        async (runtime) =>
          await runDrain(context, runtime, false, input.fromArtifactId, guard),
        {
          allowDrain: true,
          reportPausedDrain: input.fromArtifactId !== undefined,
        },
      );
    }
    return await withLockedActivation(
      context,
      async (runtime) => {
        const artifact = await inspectBytes(artifactPath);
        const current = await runtime.activation.get({
          appId: context.pair.runtime.appId,
        });
        if (current?.phase === LocalApplicationActivationPhase.ACTIVE) {
          if (!current.selected) {
            throw new Error(
              'Systemd update requires one exact ACTIVE source release.',
            );
          }
          await prepareActiveSourceForUpdate(context, runtime, current);
        }
        const result = await runtime.coordinator.update({
          appId: context.pair.runtime.appId,
          target: {
            artifactId: artifact.artifactId,
            revisionId: context.pair.runtime.revisionId,
          },
        });
        return await createActivationReceipt(context, result);
      },
      { manualHandoff: 'update' },
    );
  }

  /** @returns {Promise<Record<string, any>>} - Rollback receipt. */
  async function rollback() {
    const context = await resolveContext();
    await assertLinger(context.uid);
    return await withLockedActivation(
      context,
      async ({ activation, coordinator, control }) => {
        const artifact = await inspectBytes(artifactPath);
        const invokingRelease = Object.freeze({
          artifactId: artifact.artifactId,
          revisionId: context.pair.runtime.revisionId,
        });
        const current = await activation.get({
          appId: context.pair.runtime.appId,
        });
        let result;
        if (current?.transition?.action === 'rollback') {
          if (
            !current.transition.source ||
            !hasSameReleaseReference(current.transition.source, invokingRelease)
          ) {
            throw new Error(
              'An in-flight rollback belongs to a different source release.',
            );
          }
          result = await coordinator.rollback({
            appId: context.pair.runtime.appId,
          });
        } else if (
          current?.phase === LocalApplicationActivationPhase.ACTIVE &&
          current.selected &&
          hasSameReleaseReference(current.selected, invokingRelease)
        ) {
          if (!current.rollbackCandidate) {
            throw new Error(
              'Systemd rollback has no retained prior release candidate.',
            );
          }
          const pinned = selectedLocalRevision(
            await createCoordinatorQuiescenceBarrier(control).get({
              appId: context.pair.runtime.appId,
            }),
          );
          if (pinned && pinned !== current.rollbackCandidate.revisionId) {
            throw new Error(
              'Admission is pinned. Invoke service update --drain from the retained prior SEA.',
            );
          }
          result = await coordinator.rollback({
            appId: context.pair.runtime.appId,
          });
        } else {
          throw new Error(
            'Systemd rollback must be invoked by the exact currently selected release; use service recover after an ambiguous rollback response.',
          );
        }
        return await createActivationReceipt(context, result, 'rollback');
      },
    );
  }

  /** @returns {Promise<Record<string, any>>} - Recovery receipt. */
  async function recover() {
    const context = await resolveContext();
    await assertLinger(context.uid);
    return await withLockedActivation(
      context,
      async (runtime) => {
        if (runtime.draining) return await runDrain(context, runtime, true);
        const result = await runtime.coordinator.recover({
          appId: context.pair.runtime.appId,
        });
        return await createActivationReceipt(context, result);
      },
      { allowDrain: true, manualHandoff: 'recover' },
    );
  }

  return { install, converge, update, rollback, recover };
}

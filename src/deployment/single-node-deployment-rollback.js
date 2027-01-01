import {
  abandonSingleNodeDeploymentReleaseUpdate,
  assertSingleNodeDeploymentRollbackAvailable,
  prepareSingleNodeDeploymentReleaseRollback,
  recordSingleNodeDeploymentActivation,
  settleSingleNodeDeploymentReleaseTransition,
  validateSingleNodeDeploymentJournal,
} from './single-node-deployment-journal.js';
import { assertManifestIsSecretFree } from '../contracts/manifest-security.js';

/** @typedef {Readonly<Record<string, any>>} Document */

/**
 * Bind the operator's snapshot to the same locked predecessor used to choose
 * the retained release. Recovery never selects a new target.
 * @param {{journal: Document, appId: string, dataRoot: string}} authority - Controller authority.
 * @param {'rollback'|'recover'} operation - Explicit operator request.
 * @param {{
 *   acquireOperationLock: typeof import('./single-node-deployment-operation-lock.js').acquireSingleNodeDeploymentOperationLock,
 *   createJournalStore: typeof import('./single-node-deployment-journal.js').createSingleNodeDeploymentJournalStore,
 *   prepareRemoteRollback: typeof import('./single-node-remote-exec.js').prepareSingleNodeRemoteRollback
 * }} ports - Local journal and pinned remote operation.
 * @returns {Promise<Document>} - Bounded public receipt.
 */
export async function rollbackSingleNodeDeployment(
  authority,
  operation,
  ports,
) {
  const { dataRoot, appId } = authority;
  const expected = validateSingleNodeDeploymentJournal(authority.journal);
  const { deploymentInstanceId } = expected;
  const unlock = await ports.acquireOperationLock(deploymentInstanceId);
  if (typeof unlock !== 'function')
    throw new Error('Invalid rollback operation lock.');
  /** @type {Document|undefined} */
  let result;
  /** @type {unknown} */
  let primaryError;
  let failed = false;
  try {
    const store = ports.createJournalStore({
      appId,
      deploymentInstanceId,
      dataRoot,
    });
    let journal = validateSingleNodeDeploymentJournal(await store.read());
    if (
      journal.journalId !== expected.journalId ||
      journal.providerIntent.intent.plan.desired.intent.appId !== appId ||
      journal.phase !== 'active' ||
      !journal.sshHost
    ) {
      throw new Error(
        'Rollback requires unchanged active deployment authority.',
      );
    }
    const { transition, rollbackRequestId } = journal.release;
    if (
      transition &&
      (operation !== 'recover' || transition.kind !== 'rollback')
    ) {
      throw new Error(
        'A release transition is pending; run deployment recover first.',
      );
    }
    if (operation === 'recover' && !rollbackRequestId) {
      throw new Error('No journal-backed rollback to recover.');
    }
    const replayed = !!rollbackRequestId && transition === null;
    if (!rollbackRequestId)
      assertSingleNodeDeploymentRollbackAvailable(journal);

    /**
     * @param {Document} next - Pure successor.
     * @returns {Promise<void>} - Resolve only after exact CAS.
     */
    async function commit(next) {
      if (next.journalId === journal.journalId) return;
      const committed = validateSingleNodeDeploymentJournal(
        await store.commit({
          expectedGeneration: journal.generation,
          expectedJournalId: journal.journalId,
          next,
        }),
      );
      if (committed.journalId !== next.journalId) {
        throw new Error(
          'Rollback journal commit returned a conflicting successor.',
        );
      }
      journal = committed;
    }

    const { requestId, converge } = await ports.prepareRemoteRollback({
      journal,
      dataRoot,
      ...(replayed && operation === 'rollback' ? { verifyOnly: true } : {}),
    });
    if (
      typeof converge !== 'function' ||
      (rollbackRequestId && requestId !== rollbackRequestId)
    ) {
      throw new Error('Invalid rollback preflight.');
    }
    if (!rollbackRequestId)
      await commit(
        prepareSingleNodeDeploymentReleaseRollback(journal, requestId),
      );
    const outcome = await converge();
    if (
      !replayed &&
      [
        'source-retained',
        'source-restored',
        'source-unhealthy',
        'not-started',
      ].includes(outcome)
    ) {
      await commit(abandonSingleNodeDeploymentReleaseUpdate(journal));
      if (outcome === 'source-restored') {
        throw new Error(
          'Rollback target failed activation and the healthy source was restored. Inspect the retained release before retrying.',
        );
      }
      if (outcome === 'source-unhealthy') {
        throw new Error(
          'Rollback did not activate the retained release and the source is not healthy; inspect deployment status and run deployment recover.',
        );
      }
      throw new Error(
        outcome === 'source-retained'
          ? 'Rollback did not activate the retained release. The source is healthy; check unfinished work before retrying.'
          : 'Rollback did not start and is no longer pending. The current release is still selected; check deployment status, unfinished work and coordinator authority before retrying.',
      );
    }
    if (outcome !== 'active')
      throw new Error('Rollback did not prove the target active.');
    if (!replayed) {
      // Activation evidence is deterministic for the exact pinned release.
      // Only reuse it after independent verification of all its guest facts.
      await commit(
        recordSingleNodeDeploymentActivation(
          journal,
          journal.release.rollback.activation,
        ),
      );
      await commit(settleSingleNodeDeploymentReleaseTransition(journal));
    }
    const { desired } = journal.release.current;
    result = Object.freeze({
      schemaVersion: 1,
      kind: 'wharfie.deployment.rollback',
      status: 'active',
      provider: journal.providerIntent.provider,
      appId,
      deploymentId: desired.intent.deployment.id,
      deploymentInstanceId,
      publicIpv4: journal.sshHost.address,
      priorArtifactId: journal.release.rollback.artifact.artifactId,
      revisionId: desired.artifact.revisionId,
      desiredRevisionId: desired.desiredRevisionId,
      artifactId: desired.artifact.artifactId,
      requestId: journal.release.rollbackRequestId,
      replayed,
    });
    assertManifestIsSecretFree(result, 'singleNodeDeploymentRollback.result');
  } catch (error) {
    failed = true;
    primaryError = error;
  }
  try {
    await unlock();
  } catch (cleanupError) {
    if (failed) {
      throw new AggregateError(
        [primaryError, cleanupError],
        'Single-node deployment rollback failed and local lock cleanup was incomplete.',
        { cause: primaryError },
      );
    }
    throw cleanupError;
  }
  if (failed) throw primaryError;
  return /** @type {Document} */ (result);
}

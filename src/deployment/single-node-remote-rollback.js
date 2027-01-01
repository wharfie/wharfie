import { assertLocalApplicationActivationTransitionId } from '../ledger/local-application-activation.js';
import { cloneBoundedJsonObject } from '../contracts/json-value.js';
import {
  canResumeRollbackActivation,
  canStopReadyRollbackSource,
  canStopRestartedRollbackUnit,
  isStoppedRollbackSource,
} from '../service/systemd/systemd-user-service.js';
import {
  assertConvergeResult,
  assertRemoteDigest,
  decodeRemoteArtifactEntry,
  getSingleNodeRemoteArtifactPaths,
  validateSingleNodeRemoteRollbackStart,
  validateSingleNodeRemoteServiceIdentity,
  validateSingleNodeRemoteServiceStatus,
} from './single-node-remote-activation.js';
import { SINGLE_NODE_RUNTIME_ACCOUNT } from './single-node-runtime-account.js';

/** @typedef {Readonly<Record<string, any>>} Document */
/** @typedef {(argv: string[], timeoutMs: number, maxBytes: number) => Promise<import('../host/bounded-process.js').BoundedProcessOutcome>} Run */
const MAX_DOCUMENT_BYTES = 256 * 1024;

/**
 * @param {Buffer} bytes - Bounded SSH output.
 * @returns {Document} - Parsed guest proof without reflecting remote errors.
 */
function decode(bytes) {
  try {
    return cloneBoundedJsonObject(
      JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)),
      MAX_DOCUMENT_BYTES,
      'rollback evidence',
    );
  } catch {
    throw new Error('Invalid remote rollback evidence.');
  }
}

/**
 * @param {Document} actual - Status release reference.
 * @param {Document} desired - Journal desired state.
 * @returns {boolean} - Exact release match.
 */
function matches(actual, desired) {
  return (
    actual?.artifactId === desired.artifact.artifactId &&
    actual.revisionId === desired.artifact.revisionId
  );
}

/**
 * At QUIESCENT the durable selection still names B. Its retained wrapper
 * independently verifies the physical selector and both immutable records.
 * Only the selector-first ordering can explain a temporary mismatch.
 * @param {Document} status - Locked status from the retained wrapper.
 * @param {Document} source - Original B.
 * @param {Document} target - Retained A.
 * @returns {boolean} - Whether to dispatch a locked stop preflight.
 */
function hasRestartedRollbackProjection(status, source, target) {
  const {
    activation,
    retainedTransition,
    wiring,
    integrity,
    installation,
    persistence,
  } = status;
  const step = retainedTransition.publication;
  const quiescent = activation.phase === 'QUIESCENT';
  if (
    quiescent
      ? !['source', 'selector', 'receipt'].includes(step)
      : step !== undefined
  )
    return false;
  const partial = quiescent && step !== 'source';
  const split = step === 'selector';
  const reversed = activation.phase === 'SELECTED' || step === 'receipt';
  const current = reversed ? target : source;
  const previous = reversed ? source : target;
  return (
    wiring?.state === (split ? 'conflicting' : 'managed') &&
    wiring.selection === (split ? 'conflicting' : 'managed') &&
    wiring.unitFile === 'managed' &&
    wiring.effectiveUnit === 'managed' &&
    wiring.cleanupPending === false &&
    persistence?.bootEnabled === true &&
    persistence.linger === true &&
    persistence.unitEnabled === true &&
    (partial
      ? integrity?.status === 'invalid'
      : integrity?.status === 'verified' && matches(integrity, current)) &&
    installation?.state === 'installed' &&
    installation.activeArtifactId === current.artifact.artifactId &&
    installation.activeRevisionId === current.artifact.revisionId &&
    installation.previousArtifactId === previous.artifact.artifactId &&
    installation.previousRevisionId === previous.artifact.revisionId
  );
}

/**
 * Bind the observation to both releases. Liveness is separate: a killed resident
 * makes the convergence decision conflict without changing either release.
 * @param {Document} status - Pinned guest observation.
 * @param {Document} current - Expected active release.
 * @param {Document} previous - Expected rollback candidate.
 * @param {Document} invocation - Verified wrapper used for the observation.
 * @param {'disabled'|'await-start'} [repair] - Preflight only, before guarded repair.
 */
function assertPair(status, current, previous, invocation, repair) {
  if (repair === 'await-start')
    validateSingleNodeRemoteRollbackStart(status, current, invocation);
  else
    validateSingleNodeRemoteServiceIdentity(
      status,
      current,
      invocation,
      repair === 'disabled',
    );
  if (
    status.activation.action !== null ||
    status.retainedTransition?.pending !== null ||
    !matches(status.activation.rollback, previous) ||
    status.installation.previousArtifactId !== previous.artifact.artifactId ||
    status.installation.previousRevisionId !== previous.artifact.revisionId
  ) {
    throw new Error(
      'Remote rollback conflicts with the installed release pair.',
    );
  }
}

/**
 * A healthy resident can still be fenced after ACTIVE. Require the guarded
 * status (and any mutation receipt) to prove the same open generation.
 * @param {Document} status - Independent guest observation.
 * @param {Document} desired - Release that must be accepting work.
 * @param {Document} [receipt] - Guarded convergence response, when available.
 */
function assertOpen(status, desired, receipt) {
  const { admission } = status;
  if (
    admission?.state !== 'OPEN' ||
    !Number.isSafeInteger(admission.version) ||
    admission.version < 0 ||
    admission.drain !== null ||
    (admission.revisionId !== null &&
      (admission.version === 0 ||
        admission.revisionId !== desired.artifact.revisionId)) ||
    (receipt &&
      (receipt.admission?.state !== 'OPEN' ||
        receipt.admission.version !== admission.version ||
        receipt.admission.revisionId !== admission.revisionId ||
        receipt.admission.drain !== null))
  ) {
    throw new Error(
      'Rollback requires open admission for the exact selected release.',
    );
  }
}

/**
 * Inspect through the retained wrapper, never the potentially broken source.
 * Only the returned operation may mutate the guest, after local intent commits.
 * @param {Document} journal - Active validated journal on the pinned connection.
 * @param {Run} run - Exact, bounded, bootstrap-authenticated SSH transport.
 * @param {{verifyOnly?: boolean}} [options] - A settled replay may verify but never restart the resident.
 * @returns {Promise<{requestId: string, converge: () => Promise<'active'|'source-retained'|'source-restored'|'source-unhealthy'|'not-started'>}>} - Target-bound convergence.
 */
export async function inspectRetainedRollback(journal, run, options = {}) {
  const { current, rollback, transition, rollbackRequestId } = journal.release;
  if (!rollback || (transition && transition.kind !== 'rollback')) {
    throw new Error('No exact rollback release is available.');
  }
  const settled = !!rollbackRequestId && !transition;
  if (options.verifyOnly && !settled) {
    throw new Error('Only a settled rollback can be verified as a replay.');
  }
  const source = (settled ? rollback : current).desired;
  const target = (settled ? current : rollback).desired;
  const { artifactDirectory, remoteArtifactPath } =
    getSingleNodeRemoteArtifactPaths(target, journal.incarnationId);

  /**
   * @param {string[]} argv - Fixed executable and arguments.
   * @param {number} [maxBytes] - Bounded output size.
   * @returns {Promise<Buffer>} - Exact successful output.
   */
  async function read(argv, maxBytes = 4096) {
    const result = await run(argv, 120_000, maxBytes);
    if (result.exitCode !== 0)
      throw new Error('Could not verify the retained remote rollback release.');
    return result.stdout;
  }

  // No publication, cache-miss fallback, upload or cleanup on this path.
  const realPath = await read([
    '/usr/bin/realpath',
    '-e',
    '--',
    remoteArtifactPath,
  ]);
  const directory = await read([
    '/usr/bin/find',
    artifactDirectory,
    '-maxdepth',
    '0',
    '-printf',
    '%y:%m:%U',
  ]);
  if (
    !realPath.equals(Buffer.from(`${remoteArtifactPath}\n`)) ||
    !directory.equals(Buffer.from(`d:700:${SINGLE_NODE_RUNTIME_ACCOUNT.uid}`))
  ) {
    throw new Error(
      'Retained rollback artifact directory conflicts with deployment ownership.',
    );
  }
  const entry = await read([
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
  ]);
  if (!decodeRemoteArtifactEntry(entry, target.artifact.size)) {
    throw new Error('Retained rollback artifact is absent.');
  }
  assertRemoteDigest(
    await read(['/usr/bin/sha256sum', '--', remoteArtifactPath]),
    remoteArtifactPath,
    Buffer.from(target.artifact.byteDigest.value, 'base64url').toString('hex'),
  );
  await read(['/usr/bin/test', '-x', remoteArtifactPath], 0);

  const service = [remoteArtifactPath, 'wharfie', 'service'];
  // A legacy wrapper will reject this option during preflight, before intent.
  const observe = async () =>
    decode(
      await read(
        [...service, 'status', '--retained-transition', '--json'],
        MAX_DOCUMENT_BYTES,
      ),
    );
  const before = await observe();
  const requestId = rollbackRequestId ?? before.retainedTransition?.next;
  assertLocalApplicationActivationTransitionId(
    requestId,
    'retained rollback transition',
  );
  /**
   * The request ID includes the guest record version. While it is still the
   * next permitted change of the exact ACTIVE source, this request has changed
   * nothing on the guest, whatever the health of that source.
   * @param {Document} status - Guest observation taken under its service lock.
   * @returns {boolean} - Whether the local request can be cleared.
   */
  function neverBegan(status) {
    return (
      !settled &&
      status.admission?.state === 'OPEN' &&
      status.admission.drain === null &&
      (status.admission.revisionId === null ||
        status.admission.revisionId === source.artifact.revisionId) &&
      status.schemaVersion === 3 &&
      status.kind === 'wharfie.service.status' &&
      status.appId === source.intent.appId &&
      status.unit === `wharfie-${source.intent.appId}.service` &&
      status.activation?.phase === 'ACTIVE' &&
      status.activation.action === null &&
      matches(status.activation.selected, source) &&
      matches(status.activation.rollback, target) &&
      status.retainedTransition?.pending === null &&
      status.retainedTransition.next === requestId
    );
  }

  /** @param {Document} status - Guest observation with the target selected. */
  function confirmTarget(status) {
    const repairDisabled = settled && !options.verifyOnly && status === before;
    if (settled && status.retainedTransition?.last !== requestId) {
      // A later refused or restored update records its own guest transition,
      // and may replace the guest's rollback slot, but still selects this
      // release. Recovery repairs that selection and never changes it.
      validateSingleNodeRemoteServiceIdentity(
        status,
        target,
        target,
        repairDisabled,
      );
      return;
    }
    assertPair(
      status,
      target,
      source,
      target,
      repairDisabled ? 'disabled' : undefined,
    );
    if (
      status.retainedTransition?.last !== requestId ||
      status.activation.lastOutcome !== 'target-active'
    ) {
      throw new Error(
        'Guest rollback settlement conflicts with the recorded request.',
      );
    }
  }
  const selectedTarget =
    matches(before.activation?.selected, target) &&
    before.activation.phase === 'ACTIVE';
  const paused = before.admission?.state === 'CLOSED';
  if (paused) {
    // Only recovery of this journaled change may finish a closed handoff.
    // Never create intent against a manual pause or a different generation.
    const { admission } = before;
    if (
      !transition ||
      !Number.isSafeInteger(admission.version) ||
      admission.version < 1 ||
      admission.revisionId !== source.artifact.revisionId ||
      admission.drain?.transitionId !== requestId ||
      !matches(admission.drain.target, target)
    ) {
      throw new Error('Rollback conflicts with the guest admission pause.');
    }
  } else {
    assertOpen(before, selectedTarget ? target : source);
  }
  if (
    settled ||
    transition?.target.activation ||
    (transition && selectedTarget)
  ) {
    confirmTarget(before);
    if (!paused && before.health === 'healthy') {
      validateSingleNodeRemoteServiceStatus(before, target);
      return { requestId, converge: async () => 'active' };
    }
    if (options.verifyOnly) {
      throw new Error(
        'Settled rollback release is not healthy; inspect deployment status and run deployment recover.',
      );
    }
  } else if (transition && before.activation?.action === 'update') {
    // A disconnected SSH child may have left the guest mid-change. The
    // service lock checks the durable transition source and target again.
    const proof = before.desiredConvergence;
    if (
      before.retainedTransition?.pending !== requestId ||
      before.schemaVersion !== 3 ||
      before.kind !== 'wharfie.service.status' ||
      before.appId !== target.intent.appId ||
      before.unit !== `wharfie-${target.intent.appId}.service` ||
      !['QUIESCING', 'QUIESCENT', 'SELECTED', 'ACTIVATING'].includes(
        before.activation.phase,
      ) ||
      !matches(before.activation.rollback, target) ||
      ![source, target].some((desired) =>
        matches(before.activation.selected, desired),
      ) ||
      ![source, target].some((desired) =>
        matches(before.activation.desired, desired),
      ) ||
      proof?.schemaVersion !== 1 ||
      proof.kind !== 'wharfie.service.desired-convergence' ||
      proof.appId !== before.appId ||
      proof.unit !== before.unit ||
      !(
        (proof.disposition === 'authorized' &&
          proof.basis === 'durable-change') ||
        (proof.disposition === 'conflict' && proof.basis === null)
      ) ||
      !matches(proof.desired, target)
    ) {
      throw new Error('Remote transition conflicts with pending rollback.');
    }
    // A target-only retry must not consume a generic conflict as permission
    // to leave B. Once ACTIVATING, A may already be live after a lost reply.
    if (before.retainedTransition.retryTarget === true) {
      const activating = before.activation.phase === 'ACTIVATING';
      const selected =
        activating || before.activation.phase === 'SELECTED' ? target : source;
      // Older B could also publish READY before the QUIESCENT barrier.
      // Never dispatch its graceful stop on a generic conflict.
      const readySource =
        before.retainedTransition.readySource === true &&
        proof.disposition === 'authorized' &&
        before.drainGeneration?.residentHealth === 'healthy' &&
        canStopReadyRollbackSource(
          before.activation.phase,
          before.systemd,
          before.runtime,
          source.artifact,
        );
      const restarted =
        !activating &&
        (readySource ||
          canStopRestartedRollbackUnit(
            before.systemd,
            before.runtime,
            source.artifact,
          )) &&
        hasRestartedRollbackProjection(before, source, target);
      if (
        paused ||
        (before.admission.revisionId !== null &&
          before.admission.revisionId !== target.artifact.revisionId) ||
        !matches(before.activation.desired, target) ||
        !matches(before.activation.selected, selected) ||
        !(activating
          ? canResumeRollbackActivation(
              before.systemd,
              before.runtime,
              source.artifact,
              target.artifact,
            )
          : restarted ||
            isStoppedRollbackSource(
              before.systemd,
              before.runtime,
              source.artifact,
            ))
      )
        throw new Error('Cannot verify the source of the pending rollback.');
    }
  } else if (
    before.retainedTransition?.awaitingStart === true &&
    before.retainedTransition.last !== requestId
  ) {
    // The guest verified both immutable releases and isolated this single
    // conflict. A controller crash before dispatch leaves the same next ID.
    if (!neverBegan(before))
      throw new Error('Guest selection changed since rollback was requested.');
    assertPair(before, source, target, target, 'await-start');
  } else if (
    transition &&
    neverBegan(before) &&
    before.desiredConvergence?.disposition === 'conflict'
  ) {
    // The source changed after intent committed, so the guest will not accept
    // this request. Clear it: a pending one also blocks coordinator recovery.
    return { requestId, converge: async () => 'not-started' };
  } else {
    assertPair(before, source, target, target);
    if (
      transition &&
      before.retainedTransition?.last === requestId &&
      ['source-retained', 'source-restored'].includes(
        before.activation.lastOutcome,
      )
    ) {
      // A closed managed handoff is unfinished even if activation has
      // settled. Only the exact guarded guest operation may reopen it.
      if (!paused) {
        if (before.health !== 'healthy') {
          return { requestId, converge: async () => 'source-unhealthy' };
        }
        validateSingleNodeRemoteServiceStatus(before, source, target);
        const outcome = /** @type {'source-retained'|'source-restored'} */ (
          before.activation.lastOutcome
        );
        return { requestId, converge: async () => outcome };
      }
    } else if (before.desiredConvergence.disposition !== 'authorized') {
      // A new request needs proof of both immutable releases, not merely
      // current integrity. Recovery checks the exact pending generation above.
      throw new Error(
        'The current release is not in a settled state for rollback; check deployment status and run deployment recover first.',
      );
    } else if (paused || before.retainedTransition?.next !== requestId) {
      throw new Error('Guest selection changed since rollback was requested.');
    }
  }

  // A settled replay can only repair the selected release. Its fence is the
  // guest's latest transition, not the request that first selected it.
  const fence = settled ? before.retainedTransition?.last : requestId;
  assertLocalApplicationActivationTransitionId(
    fence,
    'retained rollback transition',
  );
  return {
    requestId,
    converge: async () => {
      const result = await run(
        [...service, 'converge', '--retained-transition', fence, '--json'],
        600_000,
        MAX_DOCUMENT_BYTES,
      );
      if (result.exitCode !== 0 && result.exitCode !== 1) {
        throw new Error('Rollback response was lost; run deployment recover.');
      }
      const receipt = decode(result.stdout);
      if (
        (paused || before.admission.revisionId !== null) &&
        receipt.admission?.revisionId !== receipt.activeRevisionId
      ) {
        throw new Error(
          'Rollback did not prove the selected admission revision.',
        );
      }
      if (
        result.exitCode === 1 &&
        receipt.kind === 'wharfie.service.error' &&
        receipt.action === 'converge' &&
        neverBegan(await observe())
      ) {
        // The guest process has exited without beginning the change. Only a
        // lost response stays pending.
        return 'not-started';
      }
      if (
        result.exitCode === 1 &&
        !selectedTarget &&
        receipt.schemaVersion === 1 &&
        receipt.kind === 'wharfie.service.result' &&
        receipt.action === 'converge' &&
        receipt.appId === source.intent.appId &&
        ((receipt.requestStatus === 'refused' &&
          receipt.outcome === 'source-retained') ||
          (receipt.requestStatus === 'failed' &&
            receipt.outcome === 'source-restored')) &&
        receipt.health === 'healthy' &&
        receipt.activeArtifactId === source.artifact.artifactId &&
        receipt.activeRevisionId === source.artifact.revisionId &&
        receipt.rollbackArtifactId === target.artifact.artifactId &&
        receipt.rollbackRevisionId === target.artifact.revisionId
      ) {
        const after = await observe();
        assertPair(after, source, target, target);
        assertOpen(after, source, receipt);
        validateSingleNodeRemoteServiceStatus(after, source, target);
        if (
          after.retainedTransition?.last === requestId &&
          after.activation.lastOutcome === receipt.outcome
        )
          return receipt.outcome;
      }
      if (
        result.exitCode !== 0 ||
        (fence === requestId &&
          (receipt.rollbackArtifactId !== source.artifact.artifactId ||
            receipt.rollbackRevisionId !== source.artifact.revisionId))
      ) {
        throw new Error('Rollback was not confirmed; run deployment recover.');
      }
      assertConvergeResult(receipt, target);
      const after = await observe();
      confirmTarget(after);
      assertOpen(after, target, receipt);
      validateSingleNodeRemoteServiceStatus(after, target);
      return 'active';
    },
  };
}

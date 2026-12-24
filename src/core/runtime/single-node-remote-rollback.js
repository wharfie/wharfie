import { assertLocalApplicationActivationTransitionId } from '../lib/db/tables/local-application-activation.js';
import { cloneBoundedJsonObject } from './json-value.js';
import {
  assertConvergeResult,
  assertRemoteDigest,
  decodeRemoteArtifactEntry,
  getSingleNodeRemoteArtifactPaths,
  validateSingleNodeRemoteServiceIdentity,
  validateSingleNodeRemoteServiceStatus,
} from './single-node-remote-activation.js';
import { SINGLE_NODE_RUNTIME_ACCOUNT } from './single-node-runtime-account.js';

/** @typedef {Readonly<Record<string, any>>} Document */
/** @typedef {(argv: string[], timeoutMs: number, maxBytes: number) => Promise<import('./bounded-process.js').BoundedProcessOutcome>} Run */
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
 * Status V3's authorized durable-active proof verifies *both* immutable service
 * release records and installed bytes. Integrity by itself covers only current.
 * @param {Document} status - Pinned guest observation.
 * @param {Document} current - Expected active release.
 * @param {Document} previous - Expected rollback candidate.
 * @param {Document} invocation - Verified wrapper used for the observation.
 */
function assertPair(status, current, previous, invocation) {
  validateSingleNodeRemoteServiceIdentity(status, current, invocation);
  if (
    status.desiredConvergence.disposition !== 'authorized' ||
    status.activation.action !== null ||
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
 * Inspect through the retained wrapper, never the potentially broken source.
 * Only the returned operation may mutate the guest, after local intent commits.
 * @param {Document} journal - Active validated journal on the pinned connection.
 * @param {Run} run - Exact, bounded, bootstrap-authenticated SSH transport.
 * @returns {Promise<{requestId: string, converge: () => Promise<'active'|'source-retained'>}>} - Target-bound convergence.
 */
export async function inspectRetainedRollback(journal, run) {
  const { current, rollback, transition, rollbackRequestId } = journal.release;
  if (!rollback || (transition && transition.kind !== 'rollback')) {
    throw new Error('No exact rollback release is available.');
  }
  const settled = !!rollbackRequestId && !transition;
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
  /** @param {Document} status - Final guest observation. */
  function confirmTarget(status) {
    assertPair(status, target, source, target);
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
  if (
    settled ||
    transition?.target.activation ||
    (transition && selectedTarget)
  ) {
    confirmTarget(before);
    if (before.health === 'healthy') {
      validateSingleNodeRemoteServiceStatus(before, target);
      return { requestId, converge: async () => 'active' };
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
      proof?.schemaVersion !== 1 ||
      proof.kind !== 'wharfie.service.desired-convergence' ||
      proof.appId !== before.appId ||
      proof.unit !== before.unit ||
      proof.disposition !== 'authorized' ||
      proof.basis !== 'durable-change' ||
      !matches(proof.desired, target)
    ) {
      throw new Error('Remote transition conflicts with pending rollback.');
    }
  } else {
    assertPair(before, source, target, target);
    if (
      transition &&
      before.retainedTransition?.last === requestId &&
      before.health === 'healthy' &&
      ['source-retained', 'source-restored'].includes(
        before.activation.lastOutcome,
      )
    ) {
      // Exact replay of a lost refusal: never issue another change request.
      validateSingleNodeRemoteServiceStatus(before, source, target);
      return { requestId, converge: async () => 'source-retained' };
    }
    if (before.retainedTransition?.next !== requestId) {
      throw new Error('Guest selection changed since rollback was requested.');
    }
  }

  return {
    requestId,
    converge: async () => {
      const result = await run(
        [...service, 'converge', '--retained-transition', requestId, '--json'],
        600_000,
        MAX_DOCUMENT_BYTES,
      );
      if (result.exitCode !== 0 && result.exitCode !== 1) {
        throw new Error('Rollback response was lost; run deployment recover.');
      }
      const receipt = decode(result.stdout);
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
        validateSingleNodeRemoteServiceStatus(after, source, target);
        if (
          after.retainedTransition?.last === requestId &&
          after.activation.lastOutcome === receipt.outcome
        )
          return 'source-retained';
      }
      if (
        result.exitCode !== 0 ||
        receipt.rollbackArtifactId !== source.artifact.artifactId ||
        receipt.rollbackRevisionId !== source.artifact.revisionId
      ) {
        throw new Error('Rollback was not confirmed; run deployment recover.');
      }
      assertConvergeResult(receipt, target);
      const after = await observe();
      confirmTarget(after);
      validateSingleNodeRemoteServiceStatus(after, target);
      return 'active';
    },
  };
}

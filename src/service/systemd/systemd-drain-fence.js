import {
  assertLocalApplicationActivationTransitionId,
  createLocalApplicationActivationTransitionId,
} from '../../ledger/local-application-activation.js';
import { assertApplicationRevisionId } from '../../contracts/application-revision.js';
import { assertArtifactId } from '../../contracts/artifact-record.js';
import { createCanonicalJsonSha256Id } from '../../contracts/content-id.js';
import { cloneBoundedJsonObject } from '../../contracts/json-value.js';
import {
  getLocalServiceSessionPrincipalId,
  getLocalServiceSessionScopeId,
  localSessionEndpointsAbsent,
} from '../../storage/local-service-session.js';
import {
  isLocalAdmission,
  localPause,
} from '../../ledger/records/local-admission.js';
import { createCoordinatorQuiescenceBarrier } from '../../ledger/coordinator-quiescence-barrier.js';

/** @typedef {{artifactId: string, revisionId: string}} Release */
/** @typedef {{transitionId:string, admissionVersion:number}} DrainFence */
/** @typedef {{source:Release,target:Release} & DrainFence} DrainGuard */
/** @typedef {DrainGuard & {closedVersion?: number}} TakeoverGuard */
/** @typedef {Readonly<Record<string,any>>} Document */

/**
 * Only the original principal in the original session namespace can prove
 * both listeners of a local claim absent.
 * @param {Document} owner - Validated ownership for this app.
 * @param {string} sessionRoot - Packaged session namespace.
 * @returns {Promise<boolean>} - Whether both probes conclusively failed to connect.
 */
export async function localOwnerAbsent(owner, sessionRoot) {
  return (
    owner.scopeId === getLocalServiceSessionScopeId({ sessionRoot }) &&
    owner.principalId === getLocalServiceSessionPrincipalId() &&
    (await localSessionEndpointsAbsent({
      serviceId: owner.serviceId,
      sessionId: owner.sessionId,
      sessionRoot,
    }))
  );
}

/**
 * A legacy manual writer could survive the stop barrier. Only probe its
 * original local namespace. Bind both negative endpoint observations to
 * the entire claim without publishing session IDs or paths in status.
 * @param {Document} owner - Validated ownership for this app.
 * @param {string} sessionRoot - Packaged session namespace.
 * @returns {Promise<string | null>} - Exact absent claim, or no proof.
 */
export async function absentManualOwner(owner, sessionRoot) {
  if (
    owner.ownerKind !== 'manual' ||
    !(await localOwnerAbsent(owner, sessionRoot))
  )
    return null;
  return createCanonicalJsonSha256Id({
    domain: 'wharfie:drain-manual-owner:v1',
    prefix: 'wdmo',
    value: owner,
  });
}

/**
 * One controller intent names one guest activation and one OPEN generation.
 * The transition ID commits both release references and both activation counters.
 * @param {unknown} value - Journal evidence.
 * @returns {DrainFence} - Exact guest precondition.
 */
export function validateDrainFence(value) {
  const fence = cloneBoundedJsonObject(value, 1024, 'drain fence');
  assertLocalApplicationActivationTransitionId(fence.transitionId);
  if (
    Object.keys(fence).length !== 2 ||
    !Number.isSafeInteger(fence.admissionVersion) ||
    fence.admissionVersion < 0
  )
    throw new Error('Invalid drain admission generation.');
  return Object.freeze({
    transitionId: fence.transitionId,
    admissionVersion: fence.admissionVersion,
  });
}

/**
 * @param {Document} value - Release reference or artifact record.
 * @returns {Release} - Exact two-field reference.
 */
export function drainRelease(value) {
  assertArtifactId(value.artifactId);
  assertApplicationRevisionId(value.revisionId);
  return { artifactId: value.artifactId, revisionId: value.revisionId };
}

/**
 * @param {unknown} value - Internal authenticated controller argument.
 * @returns {DrainGuard} - Exact immutable pair and generation.
 */
export function validateDrainGuard(value) {
  const { source, target, ...rest } = cloneBoundedJsonObject(
    value,
    2048,
    'drain guard',
  );
  if (
    Object.keys(source).length !== 2 ||
    Object.keys(target).length !== 2 ||
    source.artifactId === target.artifactId
  )
    throw new Error('Invalid drain release pair.');
  return {
    ...validateDrainFence(rest),
    source: drainRelease(source),
    target: drainRelease(target),
  };
}

/**
 * A journal predating drain fences can only pin the currently observed
 * CLOSED QUIESCING request, never a future state of the same transition.
 * Keep that extra restriction out of the service update protocol.
 * @param {unknown} value - Internal coordinator argument.
 * @returns {TakeoverGuard} - Exact pinned intent.
 */
export function validateTakeoverGuard(value) {
  const input = cloneBoundedJsonObject(value, 2048, 'takeover guard');
  if (!Object.hasOwn(input, 'closedVersion')) return validateDrainGuard(input);
  const { closedVersion, ...intent } = input;
  const guard = validateDrainGuard(intent);
  if (
    !Number.isSafeInteger(closedVersion) ||
    closedVersion <= guard.admissionVersion
  )
    throw new Error('Invalid closed drain generation.');
  return { ...guard, closedVersion };
}

/**
 * @param {string} appId - Application.
 * @param {Document} generation - Durable activation counters.
 * @param {Release} source - Original source.
 * @param {Release} target - Proposed target.
 * @returns {string} - Next exact update identity.
 */
export function nextDrainId(appId, generation, source, target) {
  if (
    !Number.isSafeInteger(generation.recordVersion) ||
    generation.recordVersion < 1 ||
    !Number.isSafeInteger(generation.selectionGeneration) ||
    generation.selectionGeneration < 1
  )
    throw new Error('Missing durable drain generation.');
  return createLocalApplicationActivationTransitionId({
    appId,
    action: 'update',
    source,
    target,
    sourceRecordVersion: generation.recordVersion,
    sourceSelectionGeneration: generation.selectionGeneration,
  });
}

/**
 * Follow only the retained receipts for this managed watermark. A later
 * manual pause/resume on the same release must invalidate the proof.
 * @param {Parameters<typeof createCoordinatorQuiescenceBarrier>[0]} control - Service store.
 * @param {import('../../ledger/coordinator-quiescence-barrier.js').CoordinatorQuiescenceBarrierSnapshot|null} barrier - Observed generation.
 * @returns {Promise<Document|null>} - Exact managed close, if any.
 */
export async function managedClose(control, barrier) {
  if (!barrier || !isLocalAdmission(barrier)) return null;
  const store = createCoordinatorQuiescenceBarrier(control);
  let closed =
    barrier.state === 'OPEN' ? await store.predecessorOf(barrier) : barrier;
  const pause = localPause(closed);
  if (!pause?.drain) return null;
  while (closed?.lastAction === 'adopt') {
    const predecessor = await store.predecessorOf(closed);
    if (
      predecessor?.version !== closed.version - 1 ||
      JSON.stringify(localPause(predecessor)) !== JSON.stringify(pause)
    )
      throw new Error('Managed drain adoption does not match its pause.');
    closed = predecessor;
  }
  if (closed?.lastAction !== 'close') throw new Error('Missing managed close.');
  return {
    ...pause.drain,
    revisionId: pause.revisionId,
    admissionVersion: closed.version - 1,
  };
}

/**
 * @param {Document} actual - Observed release.
 * @param {Release} expected - Pinned release.
 * @returns {boolean} - Exact match.
 */
function matches(actual, expected) {
  return (
    actual?.artifactId === expected.artifactId &&
    actual.revisionId === expected.revisionId
  );
}

/**
 * Re-read under the service lock. OPEN after a reply loss is distinct
 * from OPEN before the pause: require the receipt's actual predecessor.
 * @param {Document} status - Redacted service proof.
 * @param {DrainGuard} guard - Exact controller intent.
 * @returns {'unstarted'|'retired'|'reopened'|'selected'|'closed'|'retained-closed'|'restoring-closed'|'restored-closed'|'superseded'|'superseded-unstarted'} - Proven state.
 */
export function identifyDrain(status, guard) {
  const {
    activation,
    retainedTransition: retained,
    admission,
    drainGeneration: generation,
  } = status;
  const { transitionId, admissionVersion, source, target } = guard;
  if (
    !Number.isSafeInteger(generation?.recordVersion) ||
    generation.recordVersion < 1 ||
    !Number.isSafeInteger(generation.selectionGeneration) ||
    generation.selectionGeneration < 1
  )
    throw new Error('Missing durable drain generation.');
  const priorId = (
    /** @type {number} */ records,
    /** @type {number} */ selections,
  ) =>
    nextDrainId(
      status.appId,
      {
        recordVersion: generation.recordVersion - records,
        selectionGeneration: generation.selectionGeneration - selections,
      },
      source,
      target,
    );
  const close = generation.managedClose;
  const exactClose =
    close?.transitionId === transitionId &&
    close.admissionVersion === admissionVersion &&
    close.revisionId === source.revisionId &&
    matches(close.target, target);
  if (
    admission?.state === 'CLOSED' &&
    exactClose &&
    admission.drain?.transitionId === transitionId &&
    matches(admission.drain.target, target) &&
    admission.revisionId === source.revisionId &&
    Number.isSafeInteger(admission.version) &&
    admission.version > admissionVersion &&
    (retained?.pending ?? retained?.last) === transitionId
  ) {
    // A can die before reopening, either after abortChange or on its way
    // back from a failed B. Only the latter selected B and then A again.
    const onSource = matches(activation?.selected, source);
    if (onSource && activation.phase === 'ACTIVE') {
      const retainedSource = activation.lastOutcome === 'source-retained';
      if (
        activation.action !== null ||
        retained.pending !== null ||
        !matches(activation.desired, source) ||
        !(retainedSource
          ? priorId(2, 0) === transitionId
          : activation.lastOutcome === 'source-restored' &&
            priorId(9, 2) === transitionId)
      )
        throw new Error('Invalid settled source drain generation.');
      return retainedSource ? 'retained-closed' : 'restored-closed';
    }
    if (onSource && activation.phase === 'ACTIVATING') {
      // Both selection cycles committed; completeActivation has not.
      if (
        activation.action !== 'update' ||
        !matches(activation.desired, source) ||
        retained.pending !== transitionId ||
        retained.last === transitionId ||
        priorId(8, 2) !== transitionId
      )
        throw new Error('Invalid restoring drain generation.');
      return 'restoring-closed';
    }
    if (
      (activation?.phase === 'QUIESCING' ||
        activation?.phase === 'QUIESCENT') &&
      onSource &&
      (activation.action !== 'update' ||
        !matches(activation.desired, target) ||
        retained.pending !== transitionId ||
        priorId(activation.phase === 'QUIESCING' ? 1 : 2, 0) !== transitionId)
    )
      throw new Error('Invalid pending drain generation.');
    return 'closed';
  }
  if (
    activation?.phase === 'ACTIVE' &&
    activation.action === null &&
    retained?.pending === null &&
    ['source-restored', 'source-retained', 'target-active'].includes(
      activation.lastOutcome,
    ) &&
    (admission?.state === 'OPEN' || admission?.state === 'CLOSED') &&
    admission.drain === null &&
    Number.isSafeInteger(admission.version) &&
    admission.version >= admissionVersion &&
    matches(activation.desired, activation.selected) &&
    (admission.version === 0
      ? admission.revisionId === null
      : admission.revisionId === activation.selected.revisionId)
  ) {
    assertLocalApplicationActivationTransitionId(retained.last);
    const onSource = matches(activation.selected, source);
    if (
      onSource &&
      admission.version === admissionVersion &&
      admission.state === 'OPEN'
    ) {
      if (
        retained.last !== transitionId &&
        nextDrainId(status.appId, generation, source, target) === transitionId
      )
        return 'unstarted';
      // A retired pre-pause request advances the activation exactly once,
      // without fabricating an admission close or reopen.
      if (
        retained.last === transitionId &&
        activation.lastOutcome === 'source-retained' &&
        nextDrainId(
          status.appId,
          { ...generation, recordVersion: generation.recordVersion - 1 },
          source,
          target,
        ) === transitionId
      )
        return 'retired';
    }
    if (
      admission.state === 'OPEN' &&
      retained.last === transitionId &&
      admission.version >= admissionVersion + 2 &&
      exactClose
    ) {
      // begin + abort, or begin + quiescent + selected + activating +
      // complete. Restoration repeats all four pre-completion writes.
      if (
        onSource &&
        ((activation.lastOutcome === 'source-retained' &&
          priorId(2, 0) === transitionId) ||
          (activation.lastOutcome === 'source-restored' &&
            priorId(9, 2) === transitionId))
      )
        return 'reopened';
      if (
        matches(activation.selected, target) &&
        activation.lastOutcome === 'target-active' &&
        priorId(5, 1) === transitionId
      )
        return 'selected';
    }
    // A later independent pause (possibly already resumed) invalidates
    // the old admission CAS. It can only settle a healthy A, never prove
    // that the managed pause ran or authorize coordinator replacement.
    if (
      onSource &&
      close === null &&
      admission.version >=
        admissionVersion + (admission.state === 'OPEN' ? 2 : 1)
    ) {
      if (retained.last !== transitionId && priorId(0, 0) === transitionId)
        return 'superseded-unstarted';
      if (
        retained.last === transitionId &&
        ((activation.lastOutcome === 'source-retained' &&
          (priorId(1, 0) === transitionId || priorId(2, 0) === transitionId)) ||
          (activation.lastOutcome === 'source-restored' &&
            priorId(9, 2) === transitionId))
      )
        return 'superseded';
    }
  }
  throw new Error('The service no longer matches the exact drain generation.');
}

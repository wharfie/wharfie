import {
  ACTIVITY_PROTOCOL_NAME,
  ACTIVITY_PROTOCOL_VERSION,
  validateActivityProtocolComponentFrame,
} from '../../contracts/activity-protocol.js';
import {
  APPLICATION_STATE_ADAPTER_DESCRIPTOR,
  APPLICATION_STATE_SUBSTANTIATED_REPLAY_PROPERTIES,
  APPLICATION_STATE_VERIFIER_DESCRIPTOR,
  normalizeApplicationStateDestination,
} from '../../ledger/destinations/application-state-effect.js';

/**
 * @param {unknown} left - Candidate exact JSON tuple.
 * @param {unknown} right - Expected exact JSON tuple.
 * @returns {boolean} - Whether the arrays are positionally equal.
 */
function hasExactArray(left, right) {
  return (
    Array.isArray(left) &&
    Array.isArray(right) &&
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  );
}

/**
 * Require the one built-in destination contract this operator knows how to
 * verify physically. Unknown adapters must not be converted into a generic
 * missing-receipt uncertainty transition.
 * @param {Record<string, any>} effect - Retained unresolved effect.
 * @param {string} appId - Persisted application scope.
 * @returns {void}
 */
export function assertRecoverableApplicationStateEffect(effect, appId) {
  const destination = normalizeApplicationStateDestination(effect.destination);
  if (
    effect.adapter?.id !== APPLICATION_STATE_ADAPTER_DESCRIPTOR.id ||
    effect.adapter?.version !== APPLICATION_STATE_ADAPTER_DESCRIPTOR.version ||
    effect.verifier?.kind !== APPLICATION_STATE_VERIFIER_DESCRIPTOR.kind ||
    effect.verifier?.version !==
      APPLICATION_STATE_VERIFIER_DESCRIPTOR.version ||
    !hasExactArray(
      effect.substantiatedReplayProperties,
      APPLICATION_STATE_SUBSTANTIATED_REPLAY_PROPERTIES,
    ) ||
    destination.configuration.provider !== 'lmdb' ||
    destination.configuration.namespace !== appId
  ) {
    throw new Error(
      `Managed effect ${effect.effectId} is not the exact built-in LMDB application-state contract recoverable by this operator.`,
    );
  }
}

/**
 * Rebuild the original component frame from the immutable ledger request and
 * retained protocol ordering. The ledger payload intentionally stores only
 * semantic request fields; destination catalogs accept the full component
 * boundary that was originally validated before STARTED.
 * @param {Record<string, any>} delivery - Verified managed-effect delivery.
 * @returns {Readonly<Record<string, any>>} - Exact retained component frame.
 */
export function reconstructOperatorManagedEffectRequest(delivery) {
  return validateActivityProtocolComponentFrame(
    {
      protocol: ACTIVITY_PROTOCOL_NAME,
      protocolVersion: ACTIVITY_PROTOCOL_VERSION,
      type: 'effect-request',
      attemptId: delivery.effect.requestedBy.attemptId,
      sequence: delivery.effect.requestedBy.protocolSequence,
      effectId: delivery.effect.effectId,
      capability: delivery.request.capability,
      operation: delivery.request.operation,
      input: delivery.request.input,
      requestedReplayProperties: delivery.request.requestedReplayProperties,
    },
    'reconcile-effect retained request',
  );
}

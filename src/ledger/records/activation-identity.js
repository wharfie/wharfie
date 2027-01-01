import { assertDomainSeparatedSha256Id } from '../../contracts/content-id.js';

export const LOCAL_APPLICATION_ACTIVATION_TRANSITION_PREFIX = 'wlat';

/* eslint-disable jsdoc/valid-types -- JSDoc's parser does not recognize TypeScript assertion signatures. */
/**
 * @param {unknown} value - Candidate transition ID.
 * @param {string} [label] - Boundary label.
 * @returns {asserts value is string} - Narrows a verified transition ID.
 */
export function assertLocalApplicationActivationTransitionId(
  value,
  label = 'transitionId',
) {
  assertDomainSeparatedSha256Id(
    value,
    LOCAL_APPLICATION_ACTIVATION_TRANSITION_PREFIX,
    label,
  );
}
/* eslint-enable jsdoc/valid-types */

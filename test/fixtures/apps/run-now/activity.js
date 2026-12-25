/** @returns {void} - Minimal fixture CLI entrypoint. */
export function main() {}

/**
 * @param {{label: string}} input - Static schedule input.
 * @returns {Promise<{label: string}>} - Deterministic output.
 */
export async function refresh(input) {
  return { label: input.label };
}

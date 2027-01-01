export const NATIVE_SOURCE_DIRECTORY = 'wharfie-native';

const NATIVE_ACTIVITY_PATH = new RegExp(
  `^${NATIVE_SOURCE_DIRECTORY}/activity-[a-f0-9]{64}\\.mjs$`,
  'u',
);
const EXPORTS = Object.freeze({ cli: 'main', activity: 'activity' });

/**
 * Name the generated Node entrypoint that serves one native program.
 * @param {'cli'|'activity'} role - How the application uses the program.
 * @param {string} digest - Hexadecimal SHA-256 of the program.
 * @returns {{kind: 'node', path: string, export: string}} - Canonical v4 entrypoint.
 */
export function createNativeEntrypoint(role, digest) {
  return {
    kind: 'node',
    path: `${NATIVE_SOURCE_DIRECTORY}/${role}-${digest}.mjs`,
    export: EXPORTS[role],
  };
}

/**
 * A native activity needs the prepared worker's supervisor even when it runs
 * from source, where an ordinary activity can run in the calling process.
 * @param {{path?: unknown, export?: unknown}} entrypoint - Canonical v4 entrypoint.
 * @returns {boolean} - Whether it serves a native activity.
 */
export function isNativeActivityEntrypoint(entrypoint) {
  return (
    typeof entrypoint.path === 'string' &&
    NATIVE_ACTIVITY_PATH.test(entrypoint.path) &&
    entrypoint.export === EXPORTS.activity
  );
}

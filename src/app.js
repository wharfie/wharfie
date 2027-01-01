import { defineApp } from './contracts/define-app.js';
import { isSea } from './host/node-sea.js';
import { createFileBatchStore } from './execution/batch/file-store.js';
import { runResumableBatch } from './execution/batch/run.js';
import { readEmbeddedAppManifest } from './host/embedded/app-manifest-asset.js';
import { readEmbeddedRevisionRuntimePair } from './host/embedded/revision-runtime-assets.js';
import { invokeManifestActivity } from './execution/app-runs.js';
import { workloadProgress } from './contracts/workload-progress.js';

const SOURCE_APP_LOADER_PATH = './packaging/revision/load-app.js';
const SOURCE_REVISION_COMPILER_PATH =
  './packaging/revision/compile-application-revision.js';

/**
 * @typedef {{kind: 'prepared-source', prepared: import('./contracts/application-revision.js').PreparedApplicationRevision} | {kind: 'embedded', manifest: any, embeddedRevision: import('./host/embedded/revision-runtime-assets.js').EmbeddedRevisionRuntimePair}} RuntimeExecution
 */

/**
 * Resolve the immutable embedded revision inside a SEA and the source manifest
 * everywhere else. Keeping the source loader behind a variable dynamic import
 * prevents packaging-only dependencies from entering the generated runtime's
 * eager module graph.
 * @param {string | undefined} dir - Source application directory.
 * @returns {Promise<{ execution: RuntimeExecution, cleanup?: () => Promise<void> }>} - Loaded immutable runtime identity.
 */
async function loadRuntimeManifest(dir) {
  if (isSea()) {
    const [manifest, embeddedRevision] = await Promise.all([
      readEmbeddedAppManifest(),
      readEmbeddedRevisionRuntimePair(),
    ]);
    return {
      execution: { kind: 'embedded', manifest, embeddedRevision },
    };
  }

  const [{ loadApp }, { prepareApplicationRevision }] = await Promise.all([
    import(SOURCE_APP_LOADER_PATH),
    import(SOURCE_REVISION_COMPILER_PATH),
  ]);
  const loaded = await loadApp({ dir });
  const prepared = await prepareApplicationRevision(loaded);
  return {
    execution: { kind: 'prepared-source', prepared },
    cleanup: prepared.cleanup,
  };
}

/**
 * Invoke a named Wharfie activity through one API in source and packaged
 * execution. Inside a SEA the immutable embedded revision wins; from source,
 * Wharfie loads `wharfie.app.js` or `wharfie.app.json` from `dir` or the current working directory.
 * Inputs must be JSON-serializable because activities are durable boundaries.
 * @param {string} activityName - Declared activity name.
 * @param {object} [options] - Invocation options.
 * @param {any} [options.input] - JSON-serializable activity input.
 * @param {Record<string, any>} [options.callerMetadata] - JSON-serializable caller metadata.
 * @param {number} [options.deadlineUnixMs] - Absolute attempt deadline in Unix milliseconds.
 * @param {string} [options.dir] - Source app directory; ignored inside a SEA.
 * @returns {Promise<any>} - Activity result.
 */
export async function invokeActivity(activityName, options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError(
      'invokeActivity options must be an object when provided.',
    );
  }
  const allowed = new Set(['input', 'callerMetadata', 'deadlineUnixMs', 'dir']);
  for (const key of Object.keys(options)) {
    if (!allowed.has(key)) {
      throw new TypeError(`invokeActivity.${key} is not supported.`);
    }
  }
  const loaded = await loadRuntimeManifest(options.dir);
  try {
    return await invokeManifestActivity({
      activityName,
      execution: loaded.execution,
      ...(Object.prototype.hasOwnProperty.call(options, 'input')
        ? { input: options.input }
        : {}),
      ...(Object.prototype.hasOwnProperty.call(options, 'callerMetadata')
        ? { callerMetadata: options.callerMetadata }
        : {}),
      ...(Object.prototype.hasOwnProperty.call(options, 'deadlineUnixMs')
        ? { deadlineUnixMs: options.deadlineUnixMs }
        : {}),
    });
  } finally {
    if (loaded.cleanup) await loaded.cleanup();
  }
}

export { defineApp, createFileBatchStore, runResumableBatch, workloadProgress };
export default {
  defineApp,
  invokeActivity,
  createFileBatchStore,
  runResumableBatch,
  workloadProgress,
};

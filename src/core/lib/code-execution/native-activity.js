import { parseNativeJson } from './native-json.js';

// Registered by the Node attempt adapter in runtime/activity-attempt.js. Keep
// this module free of that import so a generated wrapper can bundle it alone.
const NATIVE_ACTIVITY = Symbol.for('wharfie.native-activity.v1');

/**
 * Run one native program as the whole activity. The host starts and supervises
 * it. Never fall back to spawning here: ending this worker thread would
 * abandon the program.
 *
 * Return the result unchanged and let errors propagate. The host refuses an
 * outcome that differs from what the program reported.
 * @param {{executable: string, input: any, runtime: Readonly<Record<string, any>>}} options - Verified program in a private directory, and the handler's own arguments.
 * @returns {Promise<any>} - The program's completed result.
 */
export async function runNativeActivity({ executable, input, runtime }) {
  const run = runtime.helpers?.[NATIVE_ACTIVITY];
  if (typeof run !== 'function') {
    throw Object.assign(
      new Error('A native activity requires a prepared macOS or Linux worker.'),
      { code: 'native-activity-unavailable' },
    );
  }
  try {
    parseNativeJson(
      new TextEncoder().encode(JSON.stringify([input, runtime.caller])),
    );
  } catch {
    // Nothing has started, so this is an ordinary failure.
    throw Object.assign(
      new Error('The activity input has values a native program cannot read.'),
      { code: 'native-activity-input-unsupported' },
    );
  }
  return await run(executable, input);
}

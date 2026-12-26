import { runNativeActivity } from './native-activity.js';
import { withNativeProgram } from './native-program.js';

/**
 * Run an embedded program as one whole activity attempt. In a worker the
 * current directory is the attempt's private scratch, which the host removes
 * even when this worker cannot clean up after itself.
 * @param {import('./native-program.js').NativeProgram} program - Revision-bound program.
 * @param {any} input - Exact activity input.
 * @param {Readonly<Record<string, any>>} runtime - Exact handler runtime.
 * @returns {Promise<any>} - The program's own result.
 */
export async function runEmbeddedActivity(program, input, runtime) {
  return await withNativeProgram(program, process.cwd(), async (executable) => {
    // The supervisor starts programs with env(1), which would read this path
    // as a variable. Nothing has started, so this is an ordinary failure.
    if (executable.includes('=')) {
      throw Object.assign(
        new Error(
          "A native activity cannot run from a temporary directory whose path contains '='. Set TMPDIR to another directory.",
        ),
        { code: 'native-activity-scratch-unsupported' },
      );
    }
    return await runNativeActivity({ executable, input, runtime });
  });
}

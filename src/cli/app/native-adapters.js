import { promises as fs } from 'node:fs';
import path from 'node:path';
import { deflateRawSync } from 'node:zlib';

import { build } from '../../core/lib/esbuild.js';

export const NATIVE_SOURCE_DIRECTORY = 'wharfie-native';

const RUNTIMES = Object.freeze({
  cli: `export { mapNativeInput, runNativeCli } from './native-cli.js';`,
  activity: `export { withNativeProgram } from './native-program.js';
export { runNativeActivity } from './native-activity.js';`,
});
// `process.cwd()` in an activity worker is the attempt's private directory.
// The host removes it even when the worker cannot clean up after itself.
const ADAPTERS = Object.freeze({
  cli: `import { mapNativeInput, runNativeCli } from './cli.mjs';
export const main = (argv) => runNativeCli(program, argv);
export const map = (args) => mapNativeInput(program, args);`,
  activity: `import { runNativeActivity, withNativeProgram } from './activity.mjs';
export const activity = (input, runtime) =>
  withNativeProgram(program, process.cwd(), (executable) =>
    runNativeActivity({ executable, input, runtime }),
  );`,
});
// Without this, the SEA's inline source map repeats every embedded program.
const EMPTY_SOURCE_MAP = Buffer.from(
  JSON.stringify({
    version: 3,
    sources: ['program'],
    sourcesContent: [''],
    names: [],
    mappings: 'A',
  }),
).toString('base64');

/**
 * Bundle one fixed Wharfie adapter so the generated sources stay closed: they
 * name no builder path and import nothing outside their own directory.
 * @param {'cli'|'activity'} role - Adapter to bundle.
 * @returns {Promise<Uint8Array>} - Self-contained module.
 */
async function bundleRuntime(role) {
  const directory = path.resolve(
    import.meta.dirname,
    '../../core/lib/code-execution',
  );
  const { outputFiles } = await build({
    absWorkingDir: directory,
    stdin: { contents: RUNTIMES[role], resolveDir: directory },
    bundle: true,
    write: false,
    platform: 'node',
    target: 'node24',
    format: 'esm',
    minify: true,
    legalComments: 'none',
    logLevel: 'silent',
  });
  if (outputFiles?.length !== 1) {
    throw new Error('Expected exactly one native adapter bundle.');
  }
  return outputFiles[0].contents;
}

/**
 * Write the closed v4 source tree of a native application into a new revision
 * snapshot. The ordinary source digest then covers each program, its adapter
 * and every Node module.
 * @param {string} root - Absent snapshot application directory.
 * @param {import('./native-inputs.js').NativeInputs} inputs - Admitted bytes.
 * @returns {Promise<void>}
 */
export async function writeNativeSources(root, inputs) {
  const written = new Set();
  /**
   * @param {string} logicalPath - App-relative path.
   * @param {string | Uint8Array} contents - Exact contents.
   * @returns {Promise<void>}
   */
  async function write(logicalPath, contents) {
    const file = path.join(root, logicalPath);
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await fs.writeFile(file, contents, { flag: 'wx', mode: 0o600 });
    written.add(logicalPath);
  }

  await fs.mkdir(root, { mode: 0o700 });
  for (const [logicalPath, bytes] of inputs.modules) {
    await write(logicalPath, bytes);
  }
  // Stop module resolution here. Metadata above the snapshot is not part of
  // the revision and must not change what is built.
  for (const [name, contents] of [
    ['package.json', '{"type":"module"}\n'],
    ['tsconfig.json', '{}\n'],
  ]) {
    if (!written.has(name)) await write(name, contents);
  }

  for (const [digest, { bytes, roles }] of inputs.programs) {
    const program = {
      platform: process.platform,
      architecture: process.arch,
      digest,
      size: bytes.length,
      data: deflateRawSync(bytes).toString('base64'),
    };
    await write(
      `${NATIVE_SOURCE_DIRECTORY}/${digest}.mjs`,
      `export default ${JSON.stringify(program)};\n//# sourceMappingURL=data:application/json;base64,${EMPTY_SOURCE_MAP}\n`,
    );
    for (const role of roles) {
      const runtimePath = `${NATIVE_SOURCE_DIRECTORY}/${role}.mjs`;
      if (!written.has(runtimePath)) {
        await write(runtimePath, await bundleRuntime(role));
      }
      await write(
        `${NATIVE_SOURCE_DIRECTORY}/${role}-${digest}.mjs`,
        `import program from './${digest}.mjs';\n${ADAPTERS[role]}\n`,
      );
    }
  }
}

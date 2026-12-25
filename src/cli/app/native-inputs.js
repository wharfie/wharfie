import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

import { build } from '../../core/lib/esbuild.js';
import { NATIVE_SOURCE_DIRECTORY } from '../../core/runtime/native-entrypoint.js';
import {
  isSourcePathExcluded,
  readStableRegularFile,
} from './compile-application-revision.js';
import { assertNativeExecutable } from './native-executable.js';

export const NATIVE_PROGRAM_MAX_BYTES = 16 * 1024 * 1024;
export const NATIVE_APP_MAX_BYTES = 64 * 1024 * 1024;

const WHARFIE_APP_SPECIFIER = '@wharfie/wharfie/app';
const NODE_ENTRYPOINT = /\.[cm]?[jt]s$/u;

/**
 * @typedef NativeInputs
 * @property {Map<string, Buffer>} modules - Node entrypoints and the local files they import, by app-relative path.
 * @property {Map<string, {bytes: Buffer, roles: Set<'cli'|'activity'>}>} programs - Exact native programs by hexadecimal SHA-256.
 */

/**
 * Read one regular file through its real path, so neither the file nor any
 * directory above it can lead out of the application.
 * @param {string} root - Real application directory.
 * @param {string} logicalPath - Normalized app-relative path.
 * @param {string} label - Manifest path or file name for diagnostics.
 * @param {number} maxBytes - Largest admissible file.
 * @returns {Promise<{bytes: Buffer, mode: number}>} - Stable bytes and permissions.
 */
export async function readNativeInput(root, logicalPath, label, maxBytes) {
  const file = path.join(root, logicalPath);
  let stats;
  try {
    stats = await fs.lstat(file);
    if (!stats.isFile() || (await fs.realpath(file)) !== file) {
      throw new TypeError();
    }
  } catch {
    throw new TypeError(
      `${label} must name an existing regular file inside the application, without symbolic links.`,
    );
  }
  const tooLarge = `${label} exceeds ${maxBytes / (1024 * 1024)} MiB.`;
  if (stats.size > maxBytes) throw new RangeError(tooLarge);
  const bytes = await readStableRegularFile(file, label);
  if (bytes.length > maxBytes) throw new RangeError(tooLarge);
  return { bytes, mode: stats.mode };
}

/**
 * @param {unknown} value - Authored entrypoint path.
 * @param {string} label - Manifest path of the entrypoint.
 * @returns {string} - Normalized app-relative path.
 */
function parseEntrypointPath(value, label) {
  if (
    typeof value !== 'string' ||
    !value.startsWith('./') ||
    value.trim() !== value ||
    /[\\\p{Cc}]/u.test(value) ||
    value
      .slice(2)
      .split('/')
      .some((segment) => ['', '.', '..'].includes(segment))
  ) {
    throw new TypeError(
      `${label}.path must be a canonical './'-prefixed app-relative path without dot segments.`,
    );
  }
  return value.slice(2);
}

/**
 * Collect the closed set of files a native application is built from. Unlike
 * a JavaScript application, its directory is usually a compiler's workspace,
 * so only declared programs and statically imported modules are read. Nothing
 * here runs or imports application code.
 * @param {string} root - Real application directory.
 * @param {{platform: string, architecture: string}} target - Exact host target.
 * @returns {{inputs: NativeInputs, addProgram: (value: unknown, role: 'cli'|'activity', label: string) => Promise<string>, addModule: (value: unknown, label: string) => Promise<string>}} - Collector and collected bytes.
 */
export function createNativeInputs(root, target) {
  /** @type {NativeInputs} */
  const inputs = { modules: new Map(), programs: new Map() };
  /** @type {Map<string, {digest: string, size: number}>} */
  const programPaths = new Map();
  let embeddedBytes = 0;

  /** @param {number} size - Bytes that one more bundle will carry. */
  function reserve(size) {
    embeddedBytes += size;
    if (embeddedBytes > NATIVE_APP_MAX_BYTES) {
      throw new RangeError(
        `Native application inputs exceed ${NATIVE_APP_MAX_BYTES / (1024 * 1024)} MiB. A program counts once for the CLI and once for each activity that uses it.`,
      );
    }
  }

  /**
   * @param {string} file - Absolute real path chosen by the module resolver.
   * @returns {Promise<Buffer>} - Exact bytes the snapshot will contain.
   */
  async function readModule(file) {
    const logicalPath = path.relative(root, file).split(path.sep).join('/');
    if (
      logicalPath.startsWith('../') ||
      path.isAbsolute(logicalPath) ||
      isSourcePathExcluded(logicalPath) ||
      logicalPath.startsWith(`${NATIVE_SOURCE_DIRECTORY}/`)
    ) {
      throw new TypeError(
        'Node modules in a native application can import only its own source files, Node built-ins and @wharfie/wharfie/app.',
      );
    }
    const previous = inputs.modules.get(logicalPath);
    if (previous) return previous;
    const { bytes } = await readNativeInput(
      root,
      logicalPath,
      `Imported file '${logicalPath}'`,
      NATIVE_PROGRAM_MAX_BYTES,
    );
    reserve(bytes.length);
    inputs.modules.set(logicalPath, bytes);
    return bytes;
  }

  return {
    inputs,

    async addProgram(value, role, label) {
      const logicalPath = parseEntrypointPath(value, label);
      let program = programPaths.get(logicalPath);
      if (!program) {
        const { bytes, mode } = await readNativeInput(
          root,
          logicalPath,
          `${label}.path`,
          NATIVE_PROGRAM_MAX_BYTES,
        );
        if (!(mode & 0o111)) {
          throw new TypeError(`${label}.path must be executable.`);
        }
        assertNativeExecutable(bytes, target, `${label}.path`);
        const digest = createHash('sha256').update(bytes).digest('hex');
        program = { digest, size: bytes.length };
        programPaths.set(logicalPath, program);
        if (!inputs.programs.has(digest)) {
          inputs.programs.set(digest, { bytes, roles: new Set() });
        }
      }
      reserve(program.size);
      inputs.programs.get(program.digest)?.roles.add(role);
      return program.digest;
    },

    async addModule(value, label) {
      const logicalPath = parseEntrypointPath(value, label);
      if (!NODE_ENTRYPOINT.test(logicalPath)) {
        throw new TypeError(`${label}.path must be a JS or TS module.`);
      }
      await readNativeInput(
        root,
        logicalPath,
        `${label}.path`,
        NATIVE_PROGRAM_MAX_BYTES,
      );
      try {
        await build({
          absWorkingDir: root,
          entryPoints: [path.join(root, logicalPath)],
          bundle: true,
          write: false,
          platform: 'node',
          format: 'esm',
          logLevel: 'silent',
          tsconfigRaw: '{}',
          external: [WHARFIE_APP_SPECIFIER],
          plugins: [
            {
              name: 'native-app-inputs',
              setup(bundle) {
                bundle.onLoad(
                  { filter: /.*/u, namespace: 'file' },
                  async (module) => ({
                    contents: await readModule(module.path),
                    loader: 'default',
                  }),
                );
              },
            },
          ],
        });
      } catch (error) {
        throw new TypeError(
          `${label} does not form a closed module graph: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      return logicalPath;
    },
  };
}

import { promises as fs } from 'node:fs';
import path from 'node:path';

import {
  NATIVE_JSON_MAX_BYTES,
  parseNativeJson,
} from '../../core/lib/code-execution/native-json.js';
import {
  APP_MANIFEST_SCHEMA_VERSION,
  validateAppManifest,
} from '../../core/runtime/app-manifest.js';
import { getHostBuildTarget } from '../../core/runtime/host-build-target.js';
import { createNativeEntrypoint } from '../../core/runtime/native-entrypoint.js';
import { createNativeInputs, readNativeInput } from './native-inputs.js';

export const NATIVE_MANIFEST_FILE = 'wharfie.app.json';
export const NATIVE_MANIFEST_KIND = 'wharfie.native-app';
export const NATIVE_MANIFEST_SCHEMA_VERSION = 1;

const MAX_ACTIVITIES = 64;

/**
 * @param {string} file - Candidate path.
 * @returns {Promise<boolean>} - Whether an entry exists, including a broken link.
 */
async function exists(file) {
  try {
    await fs.lstat(file);
    return true;
  } catch (error) {
    const { code } = /** @type {NodeJS.ErrnoException} */ (error);
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw error;
  }
}

/**
 * @param {unknown} value - Authored JSON value.
 * @param {string[]} allowed - Supported field names.
 * @param {string} label - Path of the value in the manifest.
 * @returns {Record<string, any>} - The same value, known to be an object.
 */
function requireObject(value, allowed, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object.`);
  }
  const unknown = Object.keys(value).find((key) => !allowed.includes(key));
  if (unknown !== undefined) {
    throw new TypeError(
      `${label}.${unknown} is not supported by a native application.`,
    );
  }
  return value;
}

/**
 * Explain a mistake in the manifest. Its author can open the file, unlike the
 * private messages whose errors the shared parser keeps free of their content.
 * @param {Buffer} bytes - Manifest file.
 * @returns {any} - Parsed manifest.
 */
function parseManifest(bytes) {
  try {
    return parseNativeJson(bytes, NATIVE_MANIFEST_FILE);
  } catch (error) {
    let reason =
      'Look for a repeated key, a number that JSON readers would round or invalid Unicode.';
    try {
      JSON.parse(bytes.toString('utf8'));
    } catch (syntaxError) {
      reason = /** @type {Error} */ (syntaxError).message;
    }
    throw new TypeError(`${/** @type {Error} */ (error).message} ${reason}`);
  }
}

/**
 * A prebuilt program runs on one platform, so its manifest names exactly the
 * host that builds it. This leaves no way to label a program with a target
 * that its bytes were not checked against.
 * @param {unknown} value - Authored target.
 * @returns {ReturnType<typeof getHostBuildTarget>} - Exact v4 build target.
 */
function resolveTarget(value) {
  const label = `${NATIVE_MANIFEST_FILE}.target`;
  const target = requireObject(
    value,
    ['platform', 'architecture', 'libc'],
    label,
  );
  const host = getHostBuildTarget();
  if (
    host.platform !== 'linux' &&
    !(host.platform === 'darwin' && host.architecture === 'arm64')
  ) {
    throw new TypeError(
      'Native applications can be built on macOS arm64 or glibc Linux x64/arm64.',
    );
  }
  if (
    target.platform !== host.platform ||
    target.architecture !== host.architecture ||
    target.libc !== host.libc
  ) {
    const { platform, architecture, libc } = host;
    throw new TypeError(
      `${label} must match this host: ${JSON.stringify({ platform, architecture, libc })}.`,
    );
  }
  return host;
}

/**
 * Replace each authored entrypoint with the Node entrypoint that serves it.
 * @param {Record<string, any>} source - Parsed manifest, edited in place.
 * @param {ReturnType<typeof createNativeInputs>} collector - Admitted file bytes.
 * @returns {Promise<void>}
 */
async function lowerEntrypoints(source, collector) {
  /**
   * @param {Record<string, any>} owner - CLI or activity definition.
   * @param {'cli'|'activity'} role - Adapter for a native program.
   * @param {string} label - Path of the definition in the manifest.
   * @returns {Promise<boolean>} - Whether the entrypoint is a native program.
   */
  async function lower(owner, role, label) {
    const entrypointLabel = `${label}.entrypoint`;
    const kind = owner.entrypoint?.kind;
    if (kind !== 'native' && kind !== 'node') {
      throw new TypeError(
        `${entrypointLabel}.kind must be 'native' or 'node'.`,
      );
    }
    const native = kind === 'native';
    const entrypoint = requireObject(
      owner.entrypoint,
      native ? ['kind', 'path'] : ['kind', 'path', 'export'],
      entrypointLabel,
    );
    if (native) {
      const digest = await collector.addProgram(
        entrypoint.path,
        role,
        entrypointLabel,
      );
      owner.entrypoint = createNativeEntrypoint(role, digest);
    } else {
      entrypoint.path = await collector.addModule(
        entrypoint.path,
        entrypointLabel,
      );
    }
    return native;
  }

  const cliLabel = `${NATIVE_MANIFEST_FILE}.cli`;
  const cli = requireObject(source.cli, ['entrypoint', 'durable'], cliLabel);
  if (await lower(cli, 'cli', cliLabel)) {
    if (Object.hasOwn(cli, 'durable')) {
      requireObject(cli.durable, ['workflow'], `${cliLabel}.durable`);
      cli.durable.export = 'map';
    }
  }

  if (!Object.hasOwn(source, 'activities')) return;
  const activitiesLabel = `${NATIVE_MANIFEST_FILE}.activities`;
  const names = Object.keys(source.activities ?? {});
  const activities = requireObject(source.activities, names, activitiesLabel);
  if (names.length > MAX_ACTIVITIES) {
    throw new RangeError(
      `${activitiesLabel} supports at most ${MAX_ACTIVITIES} activities.`,
    );
  }
  for (const name of names) {
    const label = `${activitiesLabel}.${name}`;
    await lower(
      requireObject(activities[name], ['entrypoint', 'uncertainty'], label),
      'activity',
      label,
    );
  }
}

/**
 * Load `<dir>/wharfie.app.json` as data and lower it to an ordinary v4
 * manifest. Native-only fields are checked here. The v4 validator owns the
 * shared fields and every cross-reference between them.
 *
 * An existing JavaScript application keeps its own meaning for a file with
 * this name. Only a directory that declares both kinds is ambiguous.
 * @param {string} appDir - Absolute application directory.
 * @returns {Promise<{appDir: string, manifest: Record<string, any>, native: import('./native-inputs.js').NativeInputs} | undefined>} - Native application, or undefined when the directory holds none.
 */
export async function loadNativeAppIfPresent(appDir) {
  if (!(await exists(path.join(appDir, NATIVE_MANIFEST_FILE)))) {
    return undefined;
  }
  const hasModule = await exists(path.join(appDir, 'wharfie.app.js'));
  const root = await fs.realpath(appDir);
  /** @type {any} */
  let source;
  try {
    const { bytes } = await readNativeInput(
      root,
      NATIVE_MANIFEST_FILE,
      NATIVE_MANIFEST_FILE,
      NATIVE_JSON_MAX_BYTES,
    );
    source = parseManifest(bytes);
  } catch (error) {
    if (hasModule) return undefined;
    throw error;
  }
  if (hasModule) {
    if (source?.kind !== NATIVE_MANIFEST_KIND) return undefined;
    throw new Error(
      `Keep only one application manifest: ${NATIVE_MANIFEST_FILE} or wharfie.app.js.`,
    );
  }
  if (
    source?.kind !== NATIVE_MANIFEST_KIND ||
    source.schemaVersion !== NATIVE_MANIFEST_SCHEMA_VERSION
  ) {
    throw new TypeError(
      `${NATIVE_MANIFEST_FILE} must declare kind '${NATIVE_MANIFEST_KIND}' and schemaVersion ${NATIVE_MANIFEST_SCHEMA_VERSION}.`,
    );
  }
  // All other top-level keys pass through to the strict v4 validator. Only
  // `targets` would be silently overwritten when we lower the host target.
  if (Object.hasOwn(source, 'targets')) {
    throw new TypeError(
      `${NATIVE_MANIFEST_FILE}.targets is not supported by a native application.`,
    );
  }
  const target = resolveTarget(source.target);
  const collector = createNativeInputs(root, target);
  await lowerEntrypoints(source, collector);
  if (collector.inputs.programs.size === 0) {
    throw new TypeError(
      `${NATIVE_MANIFEST_FILE} must use at least one native program. Use wharfie.app.js for a JavaScript application.`,
    );
  }

  const manifest = { ...source, targets: [target] };
  delete manifest.kind;
  delete manifest.target;
  manifest.schemaVersion = APP_MANIFEST_SCHEMA_VERSION;
  return {
    appDir,
    manifest: validateAppManifest(manifest, NATIVE_MANIFEST_FILE),
    native: collector.inputs,
  };
}

import semver from 'semver';

import { WHARFIE_VERSION } from '../../../core/lib/version.js';
import { manifestFeatures } from '../../../core/runtime/app-manifest.js';
import { sortCanonicalJsonValue } from '../../../core/runtime/canonical-order.js';
import { assertLogicalId } from '../../../core/runtime/logical-id.js';

/** @typedef {import('../../../core/runtime/package-input-helpers.js').HelperDeclaration} HelperDeclaration */
/** @typedef {{app: Record<string, any>, sources: string[], assets: Map<string, string>, dependencies: string[], helpers: HelperDeclaration[]}} PackageInputs */

export const DECLARATION_FILE = 'wharfie.inputs.json';
const FIELDS = new Set([
  'schemaVersion',
  'requires',
  'app',
  'sources',
  'assets',
  'dependencies',
  'helpers',
]);

/** What `requires` in a declaration can ask of the builder running it. */
export const BUILDER = Object.freeze({
  version: WHARFIE_VERSION,
  node: process.versions.node,
  features: Object.freeze(
    [
      'activity-uncertainty',
      'embedded-assets',
      'locked-dependencies',
      'manifest-v4',
      'supervised-helpers',
      ...manifestFeatures(),
    ].sort(),
  ),
});

/**
 * @param {unknown} value - Candidate JSON value.
 * @param {string} label - Public field name.
 * @param {string[]} [fields] - Exact supported fields.
 * @returns {Record<string, any>} - Checked object.
 */
function object(value, label, fields) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object.`);
  }
  const unknown =
    fields && Object.keys(value).find((key) => !fields.includes(key));
  if (unknown !== undefined) {
    throw new TypeError(`${label} has unknown field ${unknown}.`);
  }
  return value;
}

/**
 * Compare requirements with the builder that is running, before opening any
 * other project file.
 * @param {unknown} value - Authored requirements.
 */
function checkBuilder(value) {
  const requires = object(value, 'requires', ['version', 'node', 'features']);
  for (const [name, actual] of [
    ['version', BUILDER.version],
    ['node', BUILDER.node],
  ]) {
    const range = requires[name];
    if (range === undefined) continue;
    if (typeof range !== 'string' || semver.validRange(range) === null) {
      throw new TypeError(`requires.${name} must be a semantic version range.`);
    }
    if (!semver.satisfies(actual, range)) {
      throw new Error(
        `This app requires ${name === 'node' ? 'Node' : 'Wharfie'} ${range}, but the selected builder runs ${actual}.`,
      );
    }
  }
  const features = requires.features ?? [];
  if (!Array.isArray(features)) {
    throw new TypeError('requires.features must be a list of feature names.');
  }
  for (const feature of features) assertLogicalId(feature, 'requires.features');
  const missing = features.filter((name) => !BUILDER.features.includes(name));
  if (missing.length) {
    throw new Error(
      `Wharfie ${BUILDER.version} lacks features this app requires: ${missing.join(', ')}. List what it supports with: wharfie app prepare-inputs --capabilities`,
    );
  }
}

/**
 * Names are ASCII, so two of them can only collide by case.
 * @param {unknown} value - Declared path.
 * @param {string} label - Public field name.
 * @returns {string} - Exact project-relative POSIX path.
 */
function relativeFile(value, label) {
  if (
    typeof value !== 'string' ||
    value.length > 1024 ||
    !value
      .split('/')
      .every(
        (part) =>
          /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/u.test(part) &&
          part.toLowerCase() !== 'node_modules',
      )
  ) {
    throw new TypeError(
      `${label} must be one relative file such as src/query.sql: letters, digits, dots, hyphens and underscores, without a leading ./, globs, dotfiles, .. or node_modules.`,
    );
  }
  return value;
}

/**
 * Reject paths that name one file, or one directory, on some filesystems and
 * two on others.
 * @param {string[]} files - Every declared path.
 */
function checkCollisions(files) {
  const seen = new Map();
  for (const file of files) {
    const parts = file.split('/');
    for (let length = 1; length <= parts.length; length += 1) {
      const name = parts.slice(0, length).join('/');
      const previous = seen.get(name.toLowerCase());
      if (
        previous !== undefined &&
        (previous !== name || length === parts.length)
      ) {
        throw new Error(
          previous === name
            ? `${file} is declared more than once.`
            : `${previous} and ${name} differ only by case.`,
        );
      }
      seen.set(name.toLowerCase(), name);
    }
  }
}

/**
 * @param {string} name - Declared logical name.
 * @returns {string} - Host variable that holds the helper's absolute path.
 */
export function helperVariable(name) {
  assertLogicalId(name, 'helpers');
  return `WHARFIE_HELPER_${name.toUpperCase().replaceAll('-', '_')}`;
}

/**
 * @param {string} name - Declared logical name.
 * @param {unknown} value - Authored helper.
 * @returns {HelperDeclaration} - Public declaration carried by the app.
 */
function helper(name, value) {
  const variable = helperVariable(name);
  const label = `helpers.${name}`;
  const authored = object(value, label, ['required', 'run', 'sha256']);
  const { required, run = 'copy' } = authored;
  const digests = [authored.sha256].flat();
  if (typeof required !== 'boolean') {
    throw new TypeError(`${label}.required must be true or false.`);
  }
  if (run !== 'copy' && run !== 'in-place') {
    throw new TypeError(`${label}.run must be "copy" or "in-place".`);
  }
  if (
    !digests.length ||
    digests.length > 16 ||
    !digests.every((digest) => /^[0-9a-f]{64}$/u.test(String(digest)))
  ) {
    throw new TypeError(
      `${label}.sha256 must be 1 to 16 lowercase hex SHA-256 digests, one for each accepted build.`,
    );
  }
  return {
    name,
    required,
    run,
    sha256: [...new Set(digests)].sort(),
    variable,
  };
}

/**
 * @param {Record<string, any>} value - Parsed wharfie.inputs.json.
 * @returns {PackageInputs} - Complete allowlist in canonical order.
 */
export function parseDeclaration(value) {
  if (value.schemaVersion !== 1) {
    throw new TypeError(`${DECLARATION_FILE} must have schemaVersion 1.`);
  }
  // A newer declaration can add fields. Its requirements explain that better
  // than an unknown-field error, so check them first.
  checkBuilder(value.requires ?? {});
  const input = sortCanonicalJsonValue(
    object(value, DECLARATION_FILE, [...FIELDS]),
  );

  if (!Array.isArray(input.sources) || !input.sources.length) {
    throw new TypeError('sources must list each JS, TS or JSON module.');
  }
  const sources = input.sources.map((/** @type {unknown} */ source) => {
    const file = relativeFile(source, 'sources');
    if (
      !/\.(?:[cm]?[jt]s|json)$/u.test(file) ||
      /\.d\.[cm]?ts$/u.test(file) ||
      /(?:^|\/)package\.json$/iu.test(file)
    ) {
      throw new TypeError(
        `sources cannot include ${file}. Use .js, .mjs, .cjs, .ts, .mts, .cts or .json modules, excluding package.json.`,
      );
    }
    return file;
  });
  const assets = new Map();
  for (const [name, file] of Object.entries(
    object(input.assets ?? {}, 'assets'),
  )) {
    assertLogicalId(name, 'assets');
    assets.set(name, relativeFile(file, `assets.${name}`));
  }
  const files = [...sources, ...assets.values()];
  if (files.length > 1024) {
    throw new Error('Declare at most 1024 sources and assets.');
  }
  checkCollisions(files);

  const dependencies = input.dependencies ?? [];
  if (
    !Array.isArray(dependencies) ||
    dependencies.length > 64 ||
    new Set(dependencies).size !== dependencies.length ||
    !dependencies.every(
      (name) =>
        typeof name === 'string' &&
        /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u.test(name),
    )
  ) {
    throw new TypeError(
      'dependencies must list at most 64 distinct npm package names from package-lock.json.',
    );
  }

  const app = object(input.app, 'app');
  const helpers = Object.entries(object(input.helpers ?? {}, 'helpers')).map(
    ([name, declaration]) => helper(name, declaration),
  );
  if (helpers.length > 16) throw new Error('Declare at most 16 helpers.');
  if (helpers.length && !Object.keys(app.activities ?? {}).length) {
    throw new Error(
      'Helpers run through runtime.helpers in an activity. Declare an activity or remove helpers.',
    );
  }
  return {
    app,
    sources: sources.sort(),
    assets,
    dependencies: dependencies.sort(),
    helpers,
  };
}

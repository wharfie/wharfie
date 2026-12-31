/* Cutover-only. Load reference-layout modules from a checkout at any stage. */

import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const DEFAULT_MAP = 'docs/plans/agent-reorg-map.json';

/**
 * @param {unknown} value - Candidate repository path.
 * @param {string} label - Field in the map.
 * @returns {string} - Same path, once it is known to stay in the checkout.
 */
function repositoryPath(value, label) {
  if (
    typeof value !== 'string' ||
    !value ||
    path.isAbsolute(value) ||
    path.posix.normalize(value) !== value ||
    value === '..' ||
    value.startsWith('../')
  )
    throw new Error(`${label} must be a repository-relative path.`);
  return value;
}

/**
 * @param {string} file - `{files: [{old, destinations: [new]}]}` document.
 * @returns {Map<string, string[]>} - Destinations by reference path.
 */
export function readMoveMap(file) {
  const document = JSON.parse(readFileSync(file, 'utf8'));
  if (!Array.isArray(document?.files))
    throw new Error(`${file} must contain a files array.`);
  const moves = new Map();
  for (const [index, record] of document.files.entries()) {
    const old = repositoryPath(record?.old, `${file} files[${index}].old`);
    if (!Array.isArray(record.destinations))
      throw new Error(`${file} files[${index}].destinations must be an array.`);
    if (moves.has(old)) throw new Error(`${file} maps ${old} more than once.`);
    moves.set(
      old,
      record.destinations.map((/** @type {unknown} */ entry) =>
        repositoryPath(entry, `${file} files[${index}].destinations`),
      ),
    );
  }
  return moves;
}

/**
 * Pin a checkout and its map. An explicit map wins over the checked-in one.
 * @param {string} directory - Checkout root.
 * @param {string} [mapFile] - Explicit map.
 * @returns {Readonly<{root: string, mapFile: string|null}>} - Serializable layout.
 */
export function describeLayout(directory, mapFile) {
  const root = realpathSync(directory);
  if (!existsSync(path.join(root, 'package.json')))
    throw new Error(`${root} is not a Wharfie checkout.`);
  if (!existsSync(path.join(root, 'node_modules', 'lmdb')))
    throw new Error(
      `${root} has no installed dependencies. Run npm ci --offline --ignore-scripts --no-audit --no-fund there first.`,
    );
  const local = path.join(root, DEFAULT_MAP);
  const selected = mapFile
    ? realpathSync(mapFile)
    : existsSync(local)
      ? local
      : null;
  if (selected) readMoveMap(selected);
  return Object.freeze({ root, mapFile: selected });
}

/**
 * Import named bindings by their reference paths. A module that was split is
 * searched across all its destinations. A missing or ambiguous binding is an
 * error; the proof never falls back to a similarly named file.
 * @param {Readonly<{root: string, mapFile: string|null}>} layout - Checkout.
 * @param {Readonly<Record<string, string[]>>} wanted - Names by old path.
 * @returns {Promise<Record<string, any>>} - Bindings by name.
 */
export async function loadBindings(layout, wanted) {
  const moves = layout.mapFile ? readMoveMap(layout.mapFile) : new Map();
  /** @type {Record<string, any>} */
  const bindings = {};
  for (const [old, names] of Object.entries(wanted)) {
    const destinations = (moves.get(old) ?? [old]).filter(
      (/** @type {string} */ file) => /\.m?js$/u.test(file),
    );
    if (!destinations.length)
      throw new Error(`${old} has no JavaScript destination.`);
    const modules = [];
    for (const relative of destinations) {
      const file = path.join(layout.root, relative);
      if (!existsSync(file) || !statSync(file).isFile())
        throw new Error(
          `${old} is not at ${relative} in ${layout.root}. ${layout.mapFile ? `Check ${layout.mapFile}.` : `Pass --map or add ${DEFAULT_MAP}.`}`,
        );
      modules.push(await import(pathToFileURL(file).href));
    }
    for (const name of names) {
      const found = new Set(
        modules
          .filter((module) => Object.hasOwn(module, name))
          .map((module) => module[name]),
      );
      if (found.size !== 1)
        throw new Error(
          `${old} must provide one ${name} in ${layout.root}; found ${found.size}.`,
        );
      if (Object.hasOwn(bindings, name))
        throw new Error(`The proof requested ${name} twice.`);
      [bindings[name]] = found;
    }
  }
  return bindings;
}

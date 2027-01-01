/* Cutover-only. Read closed durable state without using either checkout. */

import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const UUID = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gu;
// LMDB page allocation is not a contract: its records are compared instead. The
// holder file names the process that last opened the store for writing.
const STORE_FILES = new Set(['data.mdb', 'lock.mdb', 'wharfie-holder.json']);

/**
 * Dump every table of a closed LMDB store from a private copy of its data
 * file. The copy means that the proof never becomes a holder of the original.
 * @param {string} store - Directory containing data.mdb.
 * @param {string} scratch - Private scratch directory.
 * @returns {Promise<Record<string, any>[] | null>} - Ordered raw records.
 */
export async function readRecords(store, scratch) {
  const source = path.join(store, 'data.mdb');
  if (!existsSync(source)) return null;
  const copy = mkdtempSync(path.join(scratch, 'records-'));
  const { open } = createRequire(import.meta.url)('lmdb');
  let environment;
  try {
    copyFileSync(source, path.join(copy, 'data.mdb'));
    environment = open({ path: copy, readOnly: true });
    const records = [];
    for (const name of [...environment.getKeys()].map(String).sort()) {
      const table = environment.openDB({ name, create: false });
      for (const { key, value } of table.getRange())
        records.push({ table: name, key, value });
    }
    return JSON.parse(JSON.stringify(records));
  } finally {
    await environment?.close();
    rmSync(copy, { recursive: true, force: true });
  }
}

/**
 * List a tree without following links. The portable form is comparable
 * between pairs. The strict form also detects any rewrite in place, such as a
 * temporary file that was created and removed again.
 * @param {string} root - Tree to read.
 * @param {boolean} strict - Include inode and modification evidence.
 * @returns {Record<string, any>[]} - Entries ordered by path.
 */
export function readTree(root, strict) {
  /** @type {Record<string, any>[]} */
  const entries = [];
  /** @param {string} relative - Path below the root. */
  const visit = (relative) => {
    const file = path.join(root, relative);
    const stats = lstatSync(file, { bigint: true });
    const store = STORE_FILES.has(path.basename(relative));
    const kind = stats.isDirectory()
      ? 'directory'
      : stats.isSymbolicLink()
        ? 'link'
        : stats.isFile()
          ? 'file'
          : 'other';
    // Native readers register in lock.mdb. Everything else must stay as it is.
    const volatile = path.basename(relative) === 'lock.mdb';
    entries.push({
      path: strict ? relative : relative.replace(UUID, '<uuid>'),
      kind,
      mode: Number(stats.mode & 0o7777n).toString(8),
      ...(kind === 'link' ? { target: readlinkSync(file) } : {}),
      ...(kind === 'file' && !volatile && (strict || !store)
        ? {
            links: Number(stats.nlink),
            sha256: createHash('sha256')
              .update(readFileSync(file))
              .digest('hex'),
          }
        : {}),
      ...(strict && !volatile
        ? {
            inode: String(stats.ino),
            modified: String(stats.mtimeNs),
            changed: String(stats.ctimeNs),
          }
        : {}),
    });
    if (kind === 'directory')
      for (const name of readdirSync(file).sort())
        visit(path.join(relative, name));
  };
  if (existsSync(root)) visit('.');
  return entries;
}

/**
 * @param {any} expected - Control value.
 * @param {any} actual - Compared value.
 * @param {string} [at] - Current path.
 * @returns {string[]} - Up to a few exact difference paths.
 */
export function differences(expected, actual, at = '$') {
  if (Object.is(expected, actual)) return [];
  if (
    expected === null ||
    actual === null ||
    typeof expected !== 'object' ||
    typeof actual !== 'object' ||
    Array.isArray(expected) !== Array.isArray(actual)
  )
    return [
      `${at}: expected ${JSON.stringify(expected)?.slice(0, 400)}, received ${JSON.stringify(actual)?.slice(0, 400)}`,
    ];
  const keys = [
    ...new Set([...Object.keys(expected), ...Object.keys(actual)]),
  ].sort();
  return keys.flatMap((key) =>
    differences(expected[key], actual[key], `${at}.${key}`),
  );
}

/**
 * Preserve everything an operator or caller can act on, but not the stack.
 * @param {unknown} error - Thrown value.
 * @returns {Record<string, any>} - Comparable error.
 */
export function describeError(error) {
  if (!(error instanceof Error)) return { thrown: String(error) };
  return {
    name: error.name,
    message: error.message,
    ...Object.fromEntries(
      Object.entries(error).filter(
        ([key, value]) =>
          !['cause', 'errors', 'name'].includes(key) &&
          typeof value !== 'function',
      ),
    ),
    ...(error.cause === undefined ? {} : { cause: describeError(error.cause) }),
    ...(error instanceof AggregateError
      ? { errors: error.errors.map(describeError) }
      : {}),
  };
}

/**
 * @param {() => any} work - Operation whose exact result or error is compared.
 * @returns {Promise<{value: any} | {error: Record<string, any>}>} - Outcome.
 */
export async function outcome(work) {
  try {
    return { value: (await work()) ?? null };
  } catch (error) {
    return { error: describeError(error) };
  }
}

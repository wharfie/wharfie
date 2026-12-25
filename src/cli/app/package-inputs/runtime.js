// Bundled into prepared applications. It must stay independent of the builder
// and use only Node built-ins. Activity workers replace the `process` global,
// whose cwd() is the attempt's private scratch, so never import node:process.
import { createHash, randomUUID } from 'node:crypto';
import {
  accessSync,
  closeSync,
  constants,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs';
import path from 'node:path';

/** @typedef {{name: string, required: boolean, run: 'copy'|'in-place', sha256: string[], variable: string}} HelperDeclaration */
/** @typedef {'verified'|'unbound'|'unusable'|'mismatch'|'unsupported'} HelperStatus */

const MAX_HELPER_BYTES = 1024 * 1024 * 1024;
const CHUNK_BYTES = 1024 * 1024;

/**
 * @param {import('node:fs').BigIntStats} stat - Observed file.
 * @returns {string} - Identity that a replacement or in-place write changes.
 */
function identity(stat) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}

/**
 * Hash the bound program without running it, not even for its version. With a
 * destination, the bytes written are exactly the bytes hashed. A bound path
 * may be a link, as interpreters often are: the digest is the authority.
 * Results never carry a path or an operating-system message.
 * @param {HelperDeclaration} helper - Embedded declaration.
 * @param {string} [destination] - New private file for the same bytes.
 * @returns {{status: HelperStatus, identity?: string}} - Public status and private file identity.
 */
function verify(helper, destination) {
  const file = process.env[helper.variable];
  if (!file) return { status: 'unbound' };
  let input;
  let output;
  try {
    if (!path.isAbsolute(file)) return { status: 'unusable' };
    input = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
    const before = fstatSync(input, { bigint: true });
    if (
      !before.isFile() ||
      before.size === 0n ||
      before.size > BigInt(MAX_HELPER_BYTES)
    ) {
      return { status: 'unusable' };
    }
    accessSync(file, constants.X_OK);
    if (destination) output = openSync(destination, 'wx', 0o500);
    const hash = createHash('sha256');
    const chunk = Buffer.allocUnsafe(CHUNK_BYTES);
    for (;;) {
      const count = readSync(input, chunk, 0, chunk.length, null);
      if (count === 0) break;
      const bytes = chunk.subarray(0, count);
      hash.update(bytes);
      if (output !== undefined) {
        let offset = 0;
        while (offset < count) offset += writeSync(output, bytes, offset);
      }
    }
    const after = identity(fstatSync(input, { bigint: true }));
    if (
      after !== identity(before) ||
      !helper.sha256.includes(hash.digest('hex'))
    ) {
      return { status: 'mismatch' };
    }
    return { status: 'verified', identity: after };
  } catch {
    return { status: 'unusable' };
  } finally {
    if (input !== undefined) closeSync(input);
    if (output !== undefined) closeSync(output);
  }
}

/**
 * @param {HelperDeclaration[]} helpers - Embedded declarations.
 * @returns {{name: string, required: boolean, status: HelperStatus}[]} - Path-free status on this host.
 */
export function inspectHelpers(helpers) {
  return helpers.map((helper) => ({
    name: helper.name,
    required: helper.required,
    status: verify(helper).status,
  }));
}

/**
 * @param {HelperDeclaration} helper - Embedded declaration.
 * @param {string} [bound] - Identity observed when the bytes were hashed.
 */
function assertUnchanged(helper, bound) {
  let current;
  try {
    current = identity(
      statSync(process.env[helper.variable] || '', { bigint: true }),
    );
  } catch {
    // A missing program has changed too.
  }
  if (!bound || current !== bound) {
    throw new Error(
      `Helper '${helper.name}' changed around its run, so its result was refused.`,
    );
  }
}

/**
 * macOS kills a copy of most programs that ship with it. The supervisor sees
 * only a failed run, and verification has already succeeded, so name the fix.
 * @param {HelperDeclaration} helper - Embedded declaration.
 * @param {any} error - Failure from the supervised copy.
 * @returns {any} - The same failure, or one that explains it.
 */
function explainCopyFailure(helper, error) {
  if (
    process.platform !== 'darwin' ||
    error?.message !== 'Activity helper: failed.'
  ) {
    return error;
  }
  let program = '';
  try {
    program = realpathSync(process.env[helper.variable] || '');
  } catch {
    // The original may be gone. Keep the run's own outcome.
  }
  if (!/^\/(?:s?bin|usr\/(?:s?bin|libexec)|System)\//u.test(program)) {
    return error;
  }
  return new Error(
    `${error.message} macOS stops most copies of its own programs. Declare helper '${helper.name}' with "run": "in-place".`,
  );
}

/**
 * Replace arbitrary executables with declared names. An app that declares no
 * helpers keeps the original runtime object.
 *
 * Checking a path and later executing it are separate steps, and a program
 * replaced in between would run unverified. A `copy` helper avoids that: the
 * supervisor starts the hashed bytes from private scratch. An `in-place`
 * helper needs its own directory, so its file is compared immediately before
 * and after the run, and a changed one loses its result.
 * @param {Record<string, any>} runtime - Prepared attempt runtime.
 * @param {HelperDeclaration[]} helpers - Embedded declarations.
 * @returns {Record<string, any>} - Attempt runtime with named helpers.
 */
export function withHelpers(runtime, helpers) {
  if (!helpers.length) return runtime;
  const supervised = runtime.helpers;
  /** @type {Map<string, HelperStatus>} */
  const states = new Map();
  for (const { name, status } of inspectHelpers(helpers)) {
    states.set(name, supervised ? status : 'unsupported');
  }
  const blocked = helpers.filter(
    ({ name, required }) => required && states.get(name) !== 'verified',
  );
  if (blocked.length) {
    throw new Error(
      supervised
        ? `Required helpers are unavailable: ${blocked.map(({ name }) => `${name} (${states.get(name)})`).join(', ')}. Run this app with: wharfie inputs`
        : 'Required helpers run only in a packaged app on macOS or Linux.',
    );
  }

  /**
   * @param {Record<string, any>} request - Named helper request.
   * @returns {Promise<string>} - Supervised standard output.
   */
  async function run(request) {
    const helper = helpers.find(({ name }) => name === request?.executable);
    if (!helper) {
      throw new Error(
        'runtime.helpers.run accepts only the name of a declared helper as executable.',
      );
    }
    if (states.get(helper.name) !== 'verified') {
      throw new Error(
        `Helper '${helper.name}' is unavailable (${states.get(helper.name)}).`,
      );
    }
    if (helper.run === 'in-place') {
      const { status, identity: bound } = verify(helper);
      if (status !== 'verified') {
        throw new Error(`Helper '${helper.name}' was refused (${status}).`);
      }
      const executable = process.env[helper.variable];
      assertUnchanged(helper, bound);
      const result = await supervised.run({ ...request, executable });
      assertUnchanged(helper, bound);
      return result;
    }
    // The worker host deletes scratch after the helper's process group ends,
    // even when this isolate is terminated before the finally block.
    const directory = path.join(process.cwd(), `helper-${randomUUID()}`);
    try {
      mkdirSync(directory, { mode: 0o700 });
    } catch {
      throw new Error(`Helper '${helper.name}' has no private scratch.`);
    }
    try {
      const executable = path.join(directory, helper.name);
      const { status } = verify(helper, executable);
      if (status !== 'verified') {
        throw new Error(`Helper '${helper.name}' was refused (${status}).`);
      }
      try {
        return await supervised.run({ ...request, executable });
      } catch (error) {
        throw explainCopyFailure(helper, error);
      }
    } finally {
      try {
        rmSync(directory, { recursive: true, force: true });
      } catch {
        // Scratch disposal is the final cleanup. Keep the run's own outcome.
      }
    }
  }

  return Object.freeze({
    ...runtime,
    helpers: Object.freeze({
      available: (/** @type {string} */ name) =>
        states.get(name) === 'verified',
      run,
    }),
  });
}

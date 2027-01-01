import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';

/**
 * @typedef NativeProgram
 * @property {string} platform - Node platform the program was built for.
 * @property {string} architecture - Node architecture the program was built for.
 * @property {string} digest - Hexadecimal SHA-256 of the exact program.
 * @property {number} size - Exact program byte length.
 * @property {string} data - Base64 raw-deflate program bytes.
 */

const UNSAFE_SCRATCH = 'native-scratch-unsafe';

/**
 * Require every directory along a real path to resist replacement by another
 * user: owned by root or this user, and sticky if anyone else can write it.
 * @param {string} directory - Canonical absolute directory path.
 * @returns {Promise<void>}
 */
async function assertTrustedDirectoryTree(directory) {
  const euid = process.geteuid?.() ?? process.getuid?.();
  let current = directory;
  for (;;) {
    const stats = await fs.lstat(current);
    const othersCanWrite = (stats.mode & 0o022) !== 0;
    const sticky = (stats.mode & 0o1000) !== 0;
    if (
      !stats.isDirectory() ||
      (stats.uid !== 0 && stats.uid !== euid) ||
      (othersCanWrite && !sticky)
    ) {
      throw Object.assign(
        new Error(
          'Another user could replace files in the temporary directory or one above it. Set TMPDIR to a directory under one that only you can write to.',
        ),
        { code: UNSAFE_SCRATCH },
      );
    }
    const next = path.dirname(current);
    if (next === current) return;
    current = next;
  }
}

/**
 * Create a private directory that no other account can replace or read.
 * @param {string} parent - Existing scratch directory.
 * @returns {Promise<string>} - Fresh directory with mode 0700.
 */
async function createPrivateDirectory(parent) {
  const root = await fs.realpath(parent);
  await assertTrustedDirectoryTree(root);
  const directory = await fs.mkdtemp(path.join(root, 'wharfie-native-'));
  await fs.chmod(directory, 0o700);
  return directory;
}

/**
 * Write the embedded program, then verify the bytes that were actually stored
 * before making them executable.
 * @param {NativeProgram} program - Revision-bound program.
 * @param {string} directory - Fresh private directory.
 * @returns {Promise<string>} - Absolute executable path.
 */
async function writeVerifiedProgram(program, directory) {
  const executable = path.join(directory, 'program');
  const bytes = inflateRawSync(Buffer.from(program.data, 'base64'), {
    maxOutputLength: program.size,
  });
  await fs.writeFile(executable, bytes, { flag: 'wx', mode: 0o600 });
  const stored = await fs.readFile(executable);
  if (
    stored.length !== program.size ||
    createHash('sha256').update(stored).digest('hex') !== program.digest
  ) {
    throw new Error('Stored program does not match its digest.');
  }
  await fs.chmod(executable, 0o500);
  return executable;
}

/**
 * Lend a verified private copy of an embedded program to one invocation.
 * Cleanup never replaces that invocation's outcome: by then the program has
 * run, and reporting a failure could cause the same work to be repeated.
 * @template T
 * @param {NativeProgram} program - Revision-bound program.
 * @param {string} parent - Existing scratch directory.
 * @param {(executable: string) => Promise<T>} invoke - Complete lifetime of the invocation.
 * @returns {Promise<T>} - Result of the invocation.
 */
export async function withNativeProgram(program, parent, invoke) {
  if (
    process.platform !== program.platform ||
    process.arch !== program.architecture
  ) {
    throw new Error('The embedded native program does not match this host.');
  }
  let directory;
  try {
    let executable;
    try {
      directory = await createPrivateDirectory(parent);
      executable = await writeVerifiedProgram(program, directory);
    } catch (error) {
      if (/** @type {{code?: unknown}} */ (error)?.code === UNSAFE_SCRATCH) {
        throw error;
      }
      throw new Error(
        'Could not extract and verify the embedded native program. Check that the temporary directory is writable and has free space.',
      );
    }
    return await invoke(executable);
  } finally {
    if (directory) {
      await fs
        .rm(directory, { force: true, recursive: true, maxRetries: 3 })
        .catch(() => {});
    }
  }
}

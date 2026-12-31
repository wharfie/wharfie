import { lstatSync, promises as fsp, unlinkSync } from 'node:fs';

/**
 * @param {import('node:fs').BigIntStats | undefined} current - Observed path or descriptor.
 * @param {import('node:fs').BigIntStats} owner - Identity captured from the open file.
 * @param {boolean} [unchanged] - Also require unchanged size and timestamps.
 * @returns {boolean} - Whether the name still points to that regular file.
 */
export function matchesPrivateBuildFile(current, owner, unchanged = false) {
  return Boolean(
    current?.isFile() &&
    owner.isFile() &&
    current.dev === owner.dev &&
    current.ino === owner.ino &&
    current.birthtimeNs === owner.birthtimeNs &&
    (!unchanged ||
      (current.nlink === 1n &&
        current.size === owner.size &&
        current.mtimeNs === owner.mtimeNs &&
        current.ctimeNs === owner.ctimeNs)),
  );
}

/**
 * @param {string} filePath - Attempt-owned path.
 * @param {import('node:fs').BigIntStats} owner - Expected file identity.
 * @param {boolean} [unchanged] - Also require unchanged size and timestamps.
 * @returns {boolean} - Whether the file is still ours.
 */
export function ownsPrivateBuildFile(filePath, owner, unchanged = false) {
  const current = lstatSync(filePath, { bigint: true, throwIfNoEntry: false });
  return matchesPrivateBuildFile(current, owner, unchanged);
}

/**
 * Do not remove another writer's replacement, even on an error path.
 * @param {string} filePath - Attempt-owned path.
 * @param {import('node:fs').BigIntStats} owner - Last known file identity.
 */
export function removePrivateBuildFile(filePath, owner) {
  if (ownsPrivateBuildFile(filePath, owner)) unlinkSync(filePath);
}

/**
 * Create a private build input. Only a successful exclusive open gives this
 * attempt ownership of the path, even when a later write is only partial.
 * @param {string} filePath - Fresh path owned by this attempt.
 * @param {Uint8Array} bytes - Exact contents.
 * @param {number} mode - Final owner permissions.
 * @returns {Promise<import('node:fs').BigIntStats>} - File identity before close.
 */
export async function writePrivateBuildFile(filePath, bytes, mode) {
  const file = await fsp.open(filePath, 'wx', 0o600);
  const errors = [];
  let owner;
  try {
    await file.writeFile(bytes);
    await file.chmod(mode);
  } catch (error) {
    errors.push(error);
  }
  try {
    // Keep the descriptor open while checking and unlinking partial writes.
    owner = await file.stat({ bigint: true });
    if (errors.length > 0) removePrivateBuildFile(filePath, owner);
  } catch (error) {
    errors.push(error);
  }
  try {
    await file.close();
  } catch (error) {
    errors.push(error);
    if (errors.length === 1 && owner) {
      try {
        removePrivateBuildFile(filePath, owner);
      } catch (cleanupError) {
        errors.push(cleanupError);
      }
    }
  }
  if (errors.length === 0 && owner) {
    if (!ownsPrivateBuildFile(filePath, owner)) {
      throw new Error('Private build file was replaced during creation.');
    }
    return owner;
  }
  if (errors.length === 1) throw errors[0];
  const primary = errors[0];
  throw new AggregateError(
    errors,
    `Private build file creation failed and cleanup was incomplete: ${primary instanceof Error ? primary.message : String(primary)}`,
    { cause: primary },
  );
}

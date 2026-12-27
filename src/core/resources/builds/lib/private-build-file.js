import { promises as fsp } from 'node:fs';

/**
 * Create a private build input. Only a successful exclusive open gives this
 * attempt ownership of the path, even when a later write is only partial.
 * @param {string} filePath - Fresh path owned by this attempt.
 * @param {Uint8Array} bytes - Exact contents.
 * @param {number} mode - Final owner permissions.
 * @returns {Promise<void>} - Resolves only after the descriptor closes.
 */
export async function writePrivateBuildFile(filePath, bytes, mode) {
  const file = await fsp.open(filePath, 'wx', 0o600);
  const errors = [];
  try {
    await file.writeFile(bytes);
    await file.chmod(mode);
  } catch (error) {
    errors.push(error);
  }
  try {
    await file.close();
  } catch (error) {
    errors.push(error);
  }
  if (errors.length === 0) return;

  try {
    await fsp.rm(filePath, { force: true });
  } catch (error) {
    errors.push(error);
  }
  if (errors.length === 1) throw errors[0];
  throw new AggregateError(
    errors,
    'Private build file creation failed and cleanup was incomplete.',
  );
}

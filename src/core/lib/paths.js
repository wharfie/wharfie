import envPaths from 'env-paths';
import { promises } from 'node:fs';
import { assertMayCreateLocalStore } from './db/lmdb-holder-lock.js';

const paths = envPaths('wharfie');
const PRIVATE_DIRECTORY_MODE = 0o700;

/**
 * @returns {string} - Result.
 */
function getConfigDir() {
  const configDir = process.env.CONFIG_DIR;
  if (typeof configDir === 'string' && configDir.trim()) {
    return configDir.trim();
  }

  return paths.config;
}

/**
 * Check every destination before starting any recursive mkdir. Otherwise a
 * privileged first invocation can create its own apparent owner boundary
 * under someone else's home before the control store checks its ancestors.
 * @returns {Promise<void>} - The private CLI directories are ready.
 */
async function createWharfiePaths() {
  const directories = [paths.data, getConfigDir(), paths.log, paths.temp];
  for (const directory of directories) assertMayCreateLocalStore(directory);
  await Promise.all(
    directories.map((directory) =>
      promises.mkdir(directory, {
        recursive: true,
        mode: PRIVATE_DIRECTORY_MODE,
      }),
    ),
  );
}

export default {
  ...paths,
  createWharfiePaths,
  getConfigDir,
};

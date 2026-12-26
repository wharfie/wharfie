import { promises as fs } from 'node:fs';
import path from 'node:path';

import { createFrozenDependencyClosurePlan } from '../../../core/resources/builds/lib/frozen-dependency-closure.js';
import { installForTarget } from '../../../core/resources/builds/lib/install-deps.js';
import { getHostBuildTarget } from '../../../core/runtime/host-build-target.js';
import { createDependencyLockInput } from '../compile-application-revision.js';

const LOCK_FILE = 'package-lock.json';

/** @typedef {{location: string, name: string, version: string, integrity: string}} LockedPackage */

/**
 * A bundle holds one platform-independent copy of each module. Refuse a
 * package whose lock entry already says that it needs more, before fetching.
 * @param {Record<string, any>[]} packages - Complete locked closure.
 */
function assertBundleable(packages) {
  for (const { name, version, ...entry } of packages) {
    const label = `${name}@${version}`;
    if (entry.hasInstallScript) {
      throw new Error(
        `Cannot bundle ${label}: it has an install script, and preparation never runs one.`,
      );
    }
    const omitted = entry.edges.find(
      (/** @type {Record<string, any>} */ edge) =>
        edge.omission === 'target-incompatible',
    );
    const { os, cpu, libc } = entry.targetConstraints ?? {};
    if (os || cpu || libc || omitted) {
      throw new Error(
        `Cannot bundle ${omitted ? `${omitted.name}, used by ${label}` : label}: it supports only some platforms.`,
      );
    }
  }
}

/**
 * Extract declared packages and everything they need from the project's npm
 * lock. Each tarball comes from its locked URL and must match its locked
 * SHA-512. The project's node_modules is never read, and no package code or
 * install script runs.
 * @param {import('./files.js').ProjectFiles} files - Project reader.
 * @param {string[]} names - Declared root packages.
 * @param {string} work - Private directory that receives node_modules.
 * @returns {Promise<LockedPackage[]>} - Materialized closure.
 */
export async function materializeDependencies(files, names, work) {
  if (!names.length) return [];
  const manifest = files.json('package.json');
  const lock = files.json(LOCK_FILE);
  if (lock.lockfileVersion !== 3) {
    throw new Error(
      `${LOCK_FILE} must use lockfileVersion 3. Run npm install --lockfile-version 3, then review the lock.`,
    );
  }
  /**
   * @param {unknown} map - Candidate dependency map.
   * @param {string} key - Property name.
   * @returns {unknown} - Own value only, never Object.prototype.
   */
  const own = (map, key) =>
    map && typeof map === 'object' && Object.hasOwn(map, key)
      ? /** @type {Record<string, unknown>} */ (map)[key]
      : undefined;
  const root = /** @type {Record<string, any> | undefined} */ (
    own(lock.packages, '')
  );
  const externals = names.map((name) => {
    const range =
      own(manifest.dependencies, name) ??
      own(manifest.optionalDependencies, name);
    if (typeof range !== 'string') {
      throw new Error(
        `${name} is not in the dependencies of package.json. Add it with npm install.`,
      );
    }
    if (
      range !==
      (own(root?.dependencies, name) ?? own(root?.optionalDependencies, name))
    ) {
      throw new Error(
        `package.json and ${LOCK_FILE} disagree about ${name}. Run npm install, then review the lock.`,
      );
    }
    const locked = /** @type {Record<string, any> | undefined} */ (
      own(lock.packages, `node_modules/${name}`)
    );
    return { name, version: locked?.version };
  });

  // The closure reader authenticates a private copy against this descriptor.
  const lockPath = path.join(work, 'lock.json');
  await fs.writeFile(lockPath, JSON.stringify(lock), { mode: 0o400 });
  const input = await createDependencyLockInput(
    work,
    { activities: {} },
    { dependencyLockPath: lockPath },
  );
  const request = {
    activity: 'package-inputs',
    // Platform-specific packages are refused, so every target gets this plan.
    buildTarget: getHostBuildTarget(),
    dependencyLock: { path: lockPath, input },
    externals,
  };
  const { plan } = await createFrozenDependencyClosurePlan(request);
  assertBundleable(plan.packages);
  await installForTarget({
    ...request,
    tmpBuildDir: work,
    rejectCollisions: true,
  });
  return plan.packages;
}

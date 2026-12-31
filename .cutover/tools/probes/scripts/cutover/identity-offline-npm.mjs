import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';

import { EXPECTED_PACKAGE_NAME } from './identity-config.mjs';

export const NPM_COMMAND = process.platform === 'win32' ? 'npm.cmd' : 'npm';

/**
 * Run a bounded subprocess and require exit status 0.
 * @param {string} command - Executable name or path.
 * @param {string[]} args - Arguments.
 * @param {{ cwd: string, env?: NodeJS.ProcessEnv, timeoutMs?: number }} options - Spawn options.
 * @returns {{ stdout: string, stderr: string }} - Captured output.
 */
export function runCheckedCommand(command, args, options) {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env || process.env,
    encoding: 'utf8',
    stdio: 'pipe',
    timeout: options.timeoutMs ?? 120_000,
    killSignal: 'SIGKILL',
    maxBuffer: 20 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const details = [
      `${command} ${args.join(' ')} exited with status ${String(result.status)}`,
      result.stdout ? `stdout:\n${result.stdout}` : '',
      result.stderr ? `stderr:\n${result.stderr}` : '',
    ]
      .filter(Boolean)
      .join('\n');
    throw new Error(details);
  }
  return {
    stdout: String(result.stdout || ''),
    stderr: String(result.stderr || ''),
  };
}

/**
 * Create an isolated environment pointing HOME, XDG dirs, TMPDIR, and npm logs
 * strictly inside a private disposable root.
 * @param {string} stateRoot - Private disposable directory for isolated state.
 * @param {Record<string, string | undefined>} [extraEnv] - Additional overrides.
 * @returns {NodeJS.ProcessEnv} - Sanitized environment object.
 */
export function createIsolatedEnvironment(stateRoot, extraEnv = {}) {
  const dirs = {
    home: path.join(stateRoot, 'home'),
    tmp: path.join(stateRoot, 'tmp'),
    cache: path.join(stateRoot, 'xdg-cache'),
    config: path.join(stateRoot, 'xdg-config'),
    data: path.join(stateRoot, 'xdg-data'),
    state: path.join(stateRoot, 'xdg-state'),
    logs: path.join(stateRoot, 'npm-logs'),
  };
  for (const dir of Object.values(dirs)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
  }

  /** @type {NodeJS.ProcessEnv} */
  const env = { ...process.env };
  delete env.CONFIG_DIR;
  delete env.NODE_PATH;
  delete env.NODE_ENV;
  delete env.npm_config_omit;
  delete env.npm_config_production;
  delete env.NPM_CONFIG_REGISTRY;
  delete env.npm_config_registry;

  env.HOME = dirs.home;
  env.TMPDIR = dirs.tmp;
  env.XDG_CACHE_HOME = dirs.cache;
  env.XDG_CONFIG_HOME = dirs.config;
  env.XDG_DATA_HOME = dirs.data;
  env.XDG_STATE_HOME = dirs.state;
  env.npm_config_logs_dir = dirs.logs;
  env.npm_config_update_notifier = 'false';
  env.npm_config_audit = 'false';
  env.npm_config_fund = 'false';
  env.npm_config_ignore_scripts = 'true';
  env.npm_config_offline = 'true';

  for (const [key, value] of Object.entries(extraEnv)) {
    if (value === undefined) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }
  return env;
}

/**
 * Resolve the host's populated npm cache directory BEFORE overriding HOME.
 * @param {string} cwd - Working directory for `npm config get cache`.
 * @param {string} [overridePath] - Optional explicit cache path.
 * @returns {string} - Resolved npm cache directory.
 */
export function resolveHostNpmCache(cwd, overridePath) {
  if (typeof overridePath === 'string' && overridePath.length > 0) {
    return path.resolve(overridePath);
  }
  if (
    typeof process.env.npm_config_cache === 'string' &&
    process.env.npm_config_cache.length > 0
  ) {
    return path.resolve(process.env.npm_config_cache);
  }
  const { stdout } = runCheckedCommand(
    NPM_COMMAND,
    ['config', 'get', 'cache'],
    {
      cwd,
      env: process.env,
      timeoutMs: 30_000,
    },
  );
  const resolved = stdout.trim();
  if (!resolved) {
    throw new Error('Could not resolve host npm cache directory.');
  }
  return path.resolve(resolved);
}

/**
 * Resolve a dependency path in a lockfileVersion 3 `packages` map using Node's
 * upward `node_modules` lookup rules.
 * @param {Record<string, any>} lockPackages - Lockfile `packages` map.
 * @param {string} fromPackagePath - Requester key (`''` for root).
 * @param {string} dependencyName - Target package name.
 * @returns {string | null} - Matching lockfile key, if present.
 */
function resolveLockPackagePath(lockPackages, fromPackagePath, dependencyName) {
  let current = fromPackagePath;
  while (true) {
    const candidate = current
      ? `${current}/node_modules/${dependencyName}`
      : `node_modules/${dependencyName}`;
    if (Object.hasOwn(lockPackages, candidate)) return candidate;
    if (!current) return null;
    const nestedIndex = current.lastIndexOf('/node_modules/');
    current = nestedIndex === -1 ? '' : current.slice(0, nestedIndex);
  }
}

/**
 * Compute the exact provider-free production dependency closure of
 * `@wharfie/wharfie` from the repository's committed `package.json` and
 * `package-lock.json`. Excludes devDependencies, workspace `@wharfie/aws`,
 * and AWS/Smithy SDK packages.
 * @param {string} repoRoot - Repository root path.
 * @returns {{ repoPkg: Record<string, any>, productionPackages: Record<string, any> }} - Production lock entries.
 */
export function computeProductionLockClosure(repoRoot) {
  const repoPkg = JSON.parse(
    readFileSync(path.join(repoRoot, 'package.json'), 'utf8'),
  );
  const repoLock = JSON.parse(
    readFileSync(path.join(repoRoot, 'package-lock.json'), 'utf8'),
  );
  assert.equal(
    repoPkg.name,
    EXPECTED_PACKAGE_NAME,
    `Expected package name ${EXPECTED_PACKAGE_NAME}`,
  );
  assert.equal(
    repoLock.lockfileVersion,
    3,
    'Repository package-lock.json must use lockfileVersion 3.',
  );

  const lockPackages = repoLock.packages || {};
  /** @type {Set<string>} */
  const visited = new Set();
  /** @type {string[]} */
  const queue = [];

  for (const field of ['dependencies', 'optionalDependencies']) {
    for (const depName of Object.keys(repoPkg[field] || {})) {
      const target = resolveLockPackagePath(lockPackages, '', depName);
      assert.ok(
        target,
        `Repository package-lock.json is missing production dependency '${depName}'.`,
      );
      queue.push(target);
    }
  }

  while (queue.length > 0) {
    const pkgPath = /** @type {string} */ (queue.shift());
    if (visited.has(pkgPath)) continue;
    visited.add(pkgPath);
    const entry = lockPackages[pkgPath];
    assert.ok(entry, `Missing lockfile entry for '${pkgPath}'.`);

    for (const field of ['dependencies', 'optionalDependencies']) {
      for (const depName of Object.keys(entry[field] || {})) {
        const target = resolveLockPackagePath(lockPackages, pkgPath, depName);
        if (target && !visited.has(target)) queue.push(target);
      }
    }
    for (const depName of Object.keys(entry.peerDependencies || {})) {
      if (entry.peerDependenciesMeta?.[depName]?.optional) continue;
      const target = resolveLockPackagePath(lockPackages, pkgPath, depName);
      if (target && !visited.has(target)) queue.push(target);
    }
  }

  /** @type {Record<string, any>} */
  const productionPackages = {};
  for (const pkgPath of [...visited].sort()) {
    assert.ok(
      !/(?:^|\/)(?:@aws-sdk|@smithy|@wharfie\/aws)(?:\/|$)/u.test(pkgPath),
      `Core production closure unexpectedly included provider package '${pkgPath}'.`,
    );
    const clone = { ...lockPackages[pkgPath] };
    delete clone.dev;
    delete clone.devOptional;
    productionPackages[pkgPath] = clone;
  }

  return { repoPkg, productionPackages };
}

/**
 * Seed a private writable disposable npm cache containing only the cached
 * tarballs and index records required for the core production closure. Never
 * writes to the user's shared `$HOME/.npm` cache.
 * @param {{ hostCacheDir: string, targetCacheDir: string, productionPackages: Record<string, any> }} options - Cache seeding options.
 * @returns {{ seededBlobs: number, seededIndexes: number, usedFullIndexFallback: boolean }} - Seeding receipt.
 */
export function seedPrivateOfflineNpmCache({
  hostCacheDir,
  targetCacheDir,
  productionPackages,
}) {
  const hostCacache = path.join(hostCacheDir, '_cacache');
  if (!existsSync(hostCacache)) {
    throw new Error(
      `Host npm cache '${hostCacache}' does not exist; populate the offline npm cache first.`,
    );
  }

  const targetCacache = path.join(targetCacheDir, '_cacache');
  mkdirSync(path.join(targetCacache, 'tmp'), { recursive: true, mode: 0o700 });
  chmodSync(targetCacheDir, 0o700);

  let seededBlobs = 0;
  let seededIndexes = 0;
  let missingIndexForPresentBlob = false;

  for (const entry of Object.values(productionPackages)) {
    if (
      typeof entry.resolved !== 'string' ||
      typeof entry.integrity !== 'string'
    ) {
      continue;
    }
    const dashIndex = entry.integrity.indexOf('-');
    if (dashIndex === -1) continue;
    const algo = entry.integrity.slice(0, dashIndex);
    const b64 = entry.integrity.slice(dashIndex + 1);
    const contentHex = Buffer.from(b64, 'base64').toString('hex');
    const contentRel = path.join(
      'content-v2',
      algo,
      contentHex.slice(0, 2),
      contentHex.slice(2, 4),
      contentHex.slice(4),
    );
    const srcBlob = path.join(hostCacache, contentRel);
    if (!existsSync(srcBlob)) {
      // Platform-specific optional dependencies for foreign OS/arch are absent
      // from a single-host cache and skipped by npm during platform filtering.
      continue;
    }

    const dstBlob = path.join(targetCacache, contentRel);
    mkdirSync(path.dirname(dstBlob), { recursive: true, mode: 0o700 });
    copyFileSync(srcBlob, dstBlob);
    seededBlobs++;

    const indexKey = `make-fetch-happen:request-cache:${entry.resolved}`;
    const indexHex = createHash('sha256').update(indexKey).digest('hex');
    const indexRel = path.join(
      'index-v5',
      indexHex.slice(0, 2),
      indexHex.slice(2, 4),
      indexHex.slice(4),
    );
    const srcIndex = path.join(hostCacache, indexRel);
    if (existsSync(srcIndex)) {
      const dstIndex = path.join(targetCacache, indexRel);
      mkdirSync(path.dirname(dstIndex), { recursive: true, mode: 0o700 });
      copyFileSync(srcIndex, dstIndex);
      seededIndexes++;
    } else {
      missingIndexForPresentBlob = true;
    }
  }

  let usedFullIndexFallback = false;
  if (
    missingIndexForPresentBlob &&
    existsSync(path.join(hostCacache, 'index-v5'))
  ) {
    cpSync(
      path.join(hostCacache, 'index-v5'),
      path.join(targetCacache, 'index-v5'),
      { recursive: true, force: true },
    );
    usedFullIndexFallback = true;
  }

  if (seededBlobs === 0) {
    throw new Error(
      `No cached production dependency tarballs were found in '${hostCacache}'.`,
    );
  }

  return { seededBlobs, seededIndexes, usedFullIndexFallback };
}

/**
 * Run `npm pack --ignore-scripts --offline --json` into a private directory.
 * @param {{ repoRoot: string, packDir: string, isolatedEnv: NodeJS.ProcessEnv, packCacheDir: string, forbiddenPrefixes: string[] }} options - Pack inputs.
 * @returns {{ manifest: Record<string, any>, tarballPath: string, packedFilePaths: string[] }} - Pack result.
 */
export function packTarballOffline({
  repoRoot,
  packDir,
  isolatedEnv,
  packCacheDir,
  forbiddenPrefixes,
}) {
  mkdirSync(packDir, { recursive: true, mode: 0o700 });
  mkdirSync(packCacheDir, { recursive: true, mode: 0o700 });

  const { stdout } = runCheckedCommand(
    NPM_COMMAND,
    [
      'pack',
      '--json',
      '--offline',
      '--ignore-scripts',
      '--pack-destination',
      packDir,
    ],
    {
      cwd: repoRoot,
      env: {
        ...isolatedEnv,
        npm_config_cache: packCacheDir,
      },
      timeoutMs: 120_000,
    },
  );

  const parsed = JSON.parse(stdout);
  assert.ok(
    Array.isArray(parsed) && parsed.length === 1,
    'npm pack --json must return one manifest entry.',
  );
  const [manifest] = parsed;
  assert.equal(manifest.name, EXPECTED_PACKAGE_NAME);
  assert.match(
    String(manifest.integrity || ''),
    /^sha512-[A-Za-z0-9+/]+={0,2}$/u,
    'npm pack manifest must include a valid sha512 integrity value.',
  );

  const tarballPath = path.join(packDir, manifest.filename);
  const stat = lstatSync(tarballPath);
  assert.ok(
    stat.isFile() && !stat.isSymbolicLink(),
    `Packed tarball must be a regular non-symlink file: ${tarballPath}`,
  );

  const packedFilePaths = (manifest.files || [])
    .map((/** @type {{ path?: string }} */ file) => file.path)
    .filter((/** @type {unknown} */ p) => typeof p === 'string');

  for (const packedPath of packedFilePaths) {
    for (const prefix of forbiddenPrefixes) {
      assert.equal(
        packedPath.startsWith(prefix),
        false,
        `npm tarball unexpectedly includes repository-only path '${packedPath}'.`,
      );
    }
  }

  return { manifest, tarballPath, packedFilePaths };
}

/**
 * Extract the packed npm tarball into a clean private directory using `tar`.
 * @param {{ tarballPath: string, extractDir: string, isolatedEnv: NodeJS.ProcessEnv }} options - Extraction options.
 * @returns {string} - Extracted `package/` root path.
 */
export function extractTarball({ tarballPath, extractDir, isolatedEnv }) {
  mkdirSync(extractDir, { recursive: true, mode: 0o700 });
  runCheckedCommand(
    'tar',
    ['--extract', '--gzip', '--file', tarballPath, '--directory', extractDir],
    {
      cwd: extractDir,
      env: isolatedEnv,
      timeoutMs: 120_000,
    },
  );
  const packageRoot = path.join(extractDir, 'package');
  assert.ok(
    existsSync(path.join(packageRoot, 'package.json')),
    `Extracted tarball is missing package/package.json under ${extractDir}.`,
  );
  return packageRoot;
}

/**
 * Install the packed `@wharfie/wharfie` tarball into an isolated disposable
 * consumer directory using `npm ci --offline --ignore-scripts --omit=dev --no-audit --no-fund`
 * backed strictly by our private seeded offline cache.
 * @param {{ repoRoot: string, tarballPath: string, packManifest: Record<string, any>, consumerDir: string, hostCacheDir: string, privateCacheDir: string, isolatedEnv: NodeJS.ProcessEnv }} options - Install inputs.
 * @returns {{ installedPackageRoot: string, installedBinPath: string, cacheStats: { seededBlobs: number, seededIndexes: number, usedFullIndexFallback: boolean } }} - Isolated install paths.
 */
export function installIsolatedConsumerOffline({
  repoRoot,
  tarballPath,
  packManifest,
  consumerDir,
  hostCacheDir,
  privateCacheDir,
  isolatedEnv,
}) {
  mkdirSync(consumerDir, { recursive: true, mode: 0o700 });
  chmodSync(consumerDir, 0o700);

  const { repoPkg, productionPackages } =
    computeProductionLockClosure(repoRoot);
  const cacheStats = seedPrivateOfflineNpmCache({
    hostCacheDir,
    targetCacheDir: privateCacheDir,
    productionPackages,
  });

  const tarballUrl = `file:${tarballPath}`;
  const consumerPackageJson = {
    name: 'wharfie-cutover-identity-consumer',
    version: '0.0.0',
    private: true,
    type: 'module',
    dependencies: {
      [EXPECTED_PACKAGE_NAME]: tarballUrl,
    },
  };
  const consumerLockJson = {
    name: consumerPackageJson.name,
    version: consumerPackageJson.version,
    lockfileVersion: 3,
    requires: true,
    packages: {
      '': {
        name: consumerPackageJson.name,
        version: consumerPackageJson.version,
        dependencies: consumerPackageJson.dependencies,
      },
      [`node_modules/${EXPECTED_PACKAGE_NAME}`]: {
        version: repoPkg.version,
        resolved: tarballUrl,
        integrity: packManifest.integrity,
        license: repoPkg.license,
        dependencies: repoPkg.dependencies,
        bin: repoPkg.bin,
        engines: repoPkg.engines,
        peerDependencies: repoPkg.peerDependencies,
        peerDependenciesMeta: repoPkg.peerDependenciesMeta,
      },
      ...productionPackages,
    },
  };

  writeFileSync(
    path.join(consumerDir, 'package.json'),
    `${JSON.stringify(consumerPackageJson, null, 2)}\n`,
  );
  writeFileSync(
    path.join(consumerDir, 'package-lock.json'),
    `${JSON.stringify(consumerLockJson, null, 2)}\n`,
  );

  runCheckedCommand(
    NPM_COMMAND,
    [
      'ci',
      '--offline',
      '--ignore-scripts',
      '--omit=dev',
      '--no-audit',
      '--no-fund',
    ],
    {
      cwd: consumerDir,
      env: {
        ...isolatedEnv,
        npm_config_cache: privateCacheDir,
      },
      timeoutMs: 180_000,
    },
  );

  const nodeModulesDir = path.join(consumerDir, 'node_modules');
  const installedPackageRoot = path.join(nodeModulesDir, '@wharfie', 'wharfie');
  const installedBinPath = path.join(
    nodeModulesDir,
    '.bin',
    process.platform === 'win32' ? 'wharfie.cmd' : 'wharfie',
  );

  assert.ok(
    existsSync(path.join(installedPackageRoot, 'package.json')),
    'Isolated install is missing node_modules/@wharfie/wharfie/package.json.',
  );
  assert.ok(
    existsSync(installedBinPath),
    'Isolated install is missing node_modules/.bin/wharfie.',
  );

  const realConsumer = realpathSync(consumerDir);
  const realInstalled = realpathSync(installedPackageRoot);
  const realBinTarget = realpathSync(installedBinPath);
  const expectedBinFile = realpathSync(
    path.join(installedPackageRoot, 'bin', 'wharfie'),
  );

  assert.ok(
    realInstalled.startsWith(`${realConsumer}${path.sep}`),
    'Isolated install must not resolve @wharfie/wharfie outside the disposable consumer root.',
  );
  assert.equal(
    realBinTarget,
    expectedBinFile,
    'Installed .bin/wharfie must resolve to the installed package bin/wharfie.',
  );

  assert.equal(
    existsSync(path.join(nodeModulesDir, '@aws-sdk')),
    false,
    'Isolated core install must not install @aws-sdk.',
  );
  assert.equal(
    existsSync(path.join(nodeModulesDir, '@smithy')),
    false,
    'Isolated core install must not install @smithy.',
  );
  assert.equal(
    existsSync(path.join(nodeModulesDir, '@wharfie', 'aws')),
    false,
    'Isolated core install must not install @wharfie/aws.',
  );

  return {
    installedPackageRoot,
    installedBinPath,
    cacheStats,
  };
}

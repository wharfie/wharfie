import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  assertCompilerRootDepth,
  EXPECTED_PACKAGE_NAME,
  resolveIdentityLayout,
  RUNTIME_INPUT_FORMAT,
} from './identity-config.mjs';
import {
  assertRuntimeDescriptorsEqual,
  compareCanonicalStrings,
  describeRuntimeFiles,
} from './identity-descriptors.mjs';
import {
  createIsolatedEnvironment,
  extractTarball,
  installIsolatedConsumerOffline,
  packTarballOffline,
  resolveHostNpmCache,
} from './identity-offline-npm.mjs';
import {
  createDeterministicAuthoredApp,
  prepareIdentityFromTree,
  runInstalledBinCliSmoke,
  runInstalledTypesProbe,
  runIsolatedInstallIdentityProbe,
  runPerturbationControls,
  runPublicAndPrivateSpecifierProbe,
} from './identity-probes.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_REPO_ROOT = path.resolve(SCRIPT_DIR, '../..');

/**
 * Parse CLI flags for `scripts/cutover/identity.mjs`.
 * @param {string[]} argv - Command-line arguments after the script path.
 * @returns {{ repoRoot: string, json: boolean, keepTemp: boolean, npmCache?: string, configPath?: string, help: boolean }} - Parsed CLI options.
 */
export function parseIdentityCliArgs(argv) {
  /** @type {{ repoRoot: string, json: boolean, keepTemp: boolean, npmCache?: string, configPath?: string, help: boolean }} */
  const parsed = {
    repoRoot: DEFAULT_REPO_ROOT,
    json: false,
    keepTemp: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      parsed.help = true;
      continue;
    }
    if (arg === '--json') {
      parsed.json = true;
      continue;
    }
    if (arg === '--keep-temp') {
      parsed.keepTemp = true;
      continue;
    }
    if (arg === '--repo' && i + 1 < argv.length) {
      parsed.repoRoot = path.resolve(argv[++i]);
      continue;
    }
    if (arg === '--npm-cache' && i + 1 < argv.length) {
      parsed.npmCache = path.resolve(argv[++i]);
      continue;
    }
    if (arg === '--config' && i + 1 < argv.length) {
      parsed.configPath = path.resolve(argv[++i]);
      continue;
    }
    throw new TypeError(
      `Unknown or incomplete argument '${arg}'. Run with --help for usage.`,
    );
  }

  return parsed;
}

/**
 * Read the current Git commit SHA and worktree cleanliness when in Git.
 * @param {string} repoRoot - Repository root.
 * @returns {{ headSha: string | null, gitDirty: boolean | null }} - Git metadata.
 */
function readGitMetadata(repoRoot) {
  const head = spawnSync('git', ['rev-parse', 'HEAD'], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 15_000,
    killSignal: 'SIGKILL',
  });
  if (head.error || head.status !== 0) {
    return { headSha: null, gitDirty: null };
  }
  const status = spawnSync('git', ['status', '--porcelain'], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 15_000,
    killSignal: 'SIGKILL',
  });
  return {
    headSha: String(head.stdout || '').trim() || null,
    gitDirty:
      !status.error && status.status === 0
        ? String(status.stdout || '').trim().length > 0
        : null,
  };
}

/**
 * Execute the complete cutover-only offline identity proof comparing the
 * checkout, `npm pack --ignore-scripts` extracted tarball, and isolated
 * consumer installation on the same SHA, including perturbation controls,
 * public specifier verification, private subpath rejections, declaration
 * typechecking, and installed bin CLI smoke.
 * @param {{ repoRoot?: string, npmCache?: string, layoutOverrides?: Record<string, any>, keepTemp?: boolean }} [options] - Proof options.
 * @returns {Promise<Record<string, any>>} - Complete structured proof receipt.
 */
export async function runIdentityProof(options = {}) {
  const repoRoot = path.resolve(options.repoRoot || DEFAULT_REPO_ROOT);
  const layout = resolveIdentityLayout(options.layoutOverrides || {});
  const compilerDepth = assertCompilerRootDepth(layout.compilerModule);

  const checkoutPackageJsonPath = path.join(repoRoot, 'package.json');
  assert.ok(
    existsSync(checkoutPackageJsonPath),
    `Missing package.json at repoRoot '${repoRoot}'.`,
  );
  const packageMetadata = JSON.parse(
    readFileSync(checkoutPackageJsonPath, 'utf8'),
  );
  assert.equal(packageMetadata.name, EXPECTED_PACKAGE_NAME);

  const checkoutNodeModules = path.join(repoRoot, 'node_modules');
  assert.ok(
    existsSync(checkoutNodeModules),
    `Checkout dependencies are missing at '${checkoutNodeModules}'. Install offline with: npm ci --offline --ignore-scripts --no-audit --no-fund`,
  );

  const checkoutCompilerPath = path.join(repoRoot, layout.compilerModule);
  const checkoutLoaderPath = path.join(repoRoot, layout.appLoaderModule);
  const checkoutContractPath = path.join(
    repoRoot,
    layout.revisionContractModule,
  );
  for (const requiredFile of [
    checkoutCompilerPath,
    checkoutLoaderPath,
    checkoutContractPath,
  ]) {
    assert.ok(
      existsSync(requiredFile),
      `Configured cutover module path does not exist: ${requiredFile}`,
    );
  }

  const { headSha, gitDirty } = readGitMetadata(repoRoot);
  const hostCacheDir = resolveHostNpmCache(repoRoot, options.npmCache);

  const proofRoot = mkdtempSync(
    path.join(os.tmpdir(), 'wharfie-cutover-identity-'),
  );
  chmodSync(proofRoot, 0o700);

  try {
    const isolatedEnv = createIsolatedEnvironment(
      path.join(proofRoot, 'state'),
    );

    // 1. Pack offline tarball with --ignore-scripts and extract into a sibling root.
    const packed = packTarballOffline({
      repoRoot,
      packDir: path.join(proofRoot, 'pack'),
      packCacheDir: path.join(proofRoot, 'pack-npm-cache'),
      isolatedEnv,
      forbiddenPrefixes: layout.forbiddenRuntimePrefixes,
    });
    const extractedPackageRoot = extractTarball({
      tarballPath: packed.tarballPath,
      extractDir: path.join(proofRoot, 'extracted'),
      isolatedEnv,
    });

    // 2. Install packed tarball into an isolated disposable consumer offline.
    const consumerDir = path.join(proofRoot, 'isolated-consumer');
    const installed = installIsolatedConsumerOffline({
      repoRoot,
      tarballPath: packed.tarballPath,
      packManifest: packed.manifest,
      consumerDir,
      hostCacheDir,
      privateCacheDir: path.join(proofRoot, 'consumer-npm-cache'),
      isolatedEnv,
    });

    // 3. Collect and compare runtime file descriptors across all 3 trees.
    const descriptorOptions = {
      excludedRuntimeDocPaths: layout.excludedRuntimeDocPaths,
      forbiddenRuntimePrefixes: layout.forbiddenRuntimePrefixes,
    };
    const [checkoutDescriptors, tarballDescriptors, installDescriptors] =
      await Promise.all([
        describeRuntimeFiles(repoRoot, descriptorOptions),
        describeRuntimeFiles(extractedPackageRoot, descriptorOptions),
        describeRuntimeFiles(installed.installedPackageRoot, descriptorOptions),
      ]);

    assert.equal(
      checkoutDescriptors.binExecutable,
      true,
      `Checkout bin/wharfie must be executable (mode 0${checkoutDescriptors.binMode.toString(8)}).`,
    );
    assert.equal(
      tarballDescriptors.binExecutable,
      true,
      `Extracted tarball bin/wharfie must be executable (mode 0${tarballDescriptors.binMode.toString(8)}).`,
    );
    assert.equal(
      installDescriptors.binExecutable,
      true,
      `Isolated install bin/wharfie must be executable (mode 0${installDescriptors.binMode.toString(8)}).`,
    );

    assert.deepEqual(
      checkoutDescriptors.presentExcludedDocs,
      [...layout.excludedRuntimeDocPaths].sort(compareCanonicalStrings),
      'Configured excludedRuntimeDocPaths must match the surviving excluded runtime docs in checkout.',
    );

    assertRuntimeDescriptorsEqual(
      'checkout',
      checkoutDescriptors.files,
      'extracted-tarball',
      tarballDescriptors.files,
    );
    assert.deepEqual(
      checkoutDescriptors.presentExcludedDocs,
      [...layout.excludedRuntimeDocPaths].sort(compareCanonicalStrings),
      'Configured excludedRuntimeDocPaths must match the surviving excluded runtime docs in checkout.',
    );

    assertRuntimeDescriptorsEqual(
      'checkout',
      checkoutDescriptors.files,
      'isolated-install',
      installDescriptors.files,
    );
    assert.deepEqual(
      checkoutDescriptors.runtimeInput,
      tarballDescriptors.runtimeInput,
    );
    assert.deepEqual(
      checkoutDescriptors.runtimeInput,
      installDescriptors.runtimeInput,
    );

    // Confirm every hashed runtime file also appears in the npm pack manifest.
    const packedSet = new Set(packed.packedFilePaths);
    for (const descriptor of checkoutDescriptors.files) {
      assert.ok(
        packedSet.has(descriptor.path),
        `Hashed runtime file '${descriptor.path}' is missing from npm pack --json manifest.`,
      );
    }

    // 4. Prepare revision identity with identical authored inputs & lock across all 3 trees.
    const checkoutApp = createDeterministicAuthoredApp(
      path.join(proofRoot, 'authored-checkout'),
    );
    const tarballApp = createDeterministicAuthoredApp(
      path.join(proofRoot, 'authored-tarball'),
    );
    const installApp = createDeterministicAuthoredApp(
      path.join(proofRoot, 'authored-install'),
    );

    const checkoutIdentity = await prepareIdentityFromTree({
      compilerPath: checkoutCompilerPath,
      appLoaderPath: checkoutLoaderPath,
      revisionContractPath: checkoutContractPath,
      appDir: checkoutApp.appDir,
      assetPath: checkoutApp.assetPath,
      dependencyLockPath: checkoutApp.dependencyLockPath,
      runtimeRoot: repoRoot,
      checkDefaultRoot: true,
    });
    const tarballIdentity = await prepareIdentityFromTree({
      compilerPath: checkoutCompilerPath,
      appLoaderPath: checkoutLoaderPath,
      revisionContractPath: checkoutContractPath,
      appDir: tarballApp.appDir,
      assetPath: tarballApp.assetPath,
      dependencyLockPath: tarballApp.dependencyLockPath,
      runtimeRoot: extractedPackageRoot,
      checkDefaultRoot: false,
    });
    const installIdentity = runIsolatedInstallIdentityProbe({
      consumerDir,
      installedPackageRoot: installed.installedPackageRoot,
      extractedPackageRoot,
      appDir: installApp.appDir,
      assetPath: installApp.assetPath,
      dependencyLockPath: installApp.dependencyLockPath,
      layout,
      isolatedEnv,
    });

    // Compare compiler runtimeInput against independent file-descriptor computation.
    assert.equal(checkoutIdentity.runtimeInput.format, RUNTIME_INPUT_FORMAT);
    assert.deepEqual(
      checkoutIdentity.runtimeInput,
      checkoutDescriptors.runtimeInput,
      'Compiler createRuntimeInput() diverged from independent runtime file descriptors.',
    );
    assert.deepEqual(
      checkoutIdentity.runtimeInput,
      tarballIdentity.runtimeInput,
      'Checkout createRuntimeInput() diverged from extracted tarball.',
    );
    assert.deepEqual(
      checkoutIdentity.runtimeInput,
      installIdentity.runtimeInput,
      'Checkout createRuntimeInput() diverged from isolated install.',
    );
    assert.deepEqual(
      checkoutIdentity.runtimeInput,
      installIdentity.extractedRuntimeInput,
      'Isolated install compiler diverged when hashing extracted tarball.',
    );

    // Compare full prepared ApplicationRevisionV1 + dependency lock across all 3 trees.
    assert.deepEqual(
      checkoutIdentity.revision,
      tarballIdentity.revision,
      'Prepared revision diverged between checkout and extracted tarball.',
    );
    assert.deepEqual(
      checkoutIdentity.revision,
      installIdentity.revision,
      'Prepared revision diverged between checkout and isolated install.',
    );
    assert.deepEqual(
      checkoutIdentity.dependencyLockInput,
      tarballIdentity.dependencyLockInput,
    );
    assert.deepEqual(
      checkoutIdentity.dependencyLockInput,
      installIdentity.dependencyLockInput,
    );

    // 5. Run perturbation & non-perturbation controls in temporary copies.
    const perturbations = await runPerturbationControls({
      repoRoot,
      baseTreeRoot: extractedPackageRoot,
      scratchRoot: path.join(proofRoot, 'perturbations'),
      baselineDescriptors: tarballDescriptors,
      baselineRevisionId: checkoutIdentity.revision.revisionId,
      compilerPath: checkoutCompilerPath,
      appLoaderPath: checkoutLoaderPath,
      revisionContractPath: checkoutContractPath,
      layout,
    });

    // 6. Exercise public specifiers, private subpath rejections, declarations,
    //    and installed bin CLI smoke in the isolated consumer.
    const consumerApp = createDeterministicAuthoredApp(
      path.join(consumerDir, 'consumer-app'),
      { usePackageDefineApp: true },
    );
    const specifiers = runPublicAndPrivateSpecifierProbe({
      consumerDir,
      consumerAppDir: consumerApp.appDir,
      installedPackageRoot: installed.installedPackageRoot,
      expectedPackageMetadata: packageMetadata,
      layout,
      isolatedEnv,
    });
    const declarations = runInstalledTypesProbe({
      repoRoot,
      consumerDir,
      isolatedEnv,
    });
    const binSmoke = runInstalledBinCliSmoke({
      installedBinPath: installed.installedBinPath,
      installedPackageRoot: installed.installedPackageRoot,
      consumerAppDir: consumerApp.appDir,
      expectedManifest: consumerApp.expectedManifest,
      expectedVersion: packageMetadata.version,
      unrelatedWorkDir: path.join(proofRoot, 'unrelated-cwd'),
      isolatedEnv,
    });

    return {
      ok: true,
      headSha,
      gitDirty,
      packageName: packageMetadata.name,
      packageVersion: packageMetadata.version,
      nodeVersion: process.versions.node,
      compilerModule: layout.compilerModule,
      compilerRootDepth: compilerDepth,
      runtimeFormat: checkoutIdentity.runtimeInput.format,
      runtimeDigest: checkoutIdentity.runtimeInput.digest.value,
      runtimeFileCount: checkoutDescriptors.files.length,
      packedFileCount: packed.packedFilePaths.length,
      preparedRevisionId: checkoutIdentity.revision.revisionId,
      excludedDocsInCheckout: checkoutDescriptors.presentExcludedDocs,
      excludedDocsInTarball: tarballDescriptors.presentExcludedDocs,
      offlineCacheStats: installed.cacheStats,
      perturbations,
      specifiers,
      declarations,
      binSmoke,
    };
  } finally {
    if (!options.keepTemp) {
      rmSync(proofRoot, { recursive: true, force: true });
    }
  }
}

/**
 * Format usage text for `--help`.
 * @returns {string} - CLI help output.
 */
function formatUsage() {
  return [
    'Usage: node scripts/cutover/identity.mjs [options]',
    '',
    'Cutover-only offline identity proof comparing runtime input, file descriptors,',
    'and prepared revision identity across checkout, npm pack --ignore-scripts',
    'tarball, and isolated install on the same SHA.',
    '',
    'Options:',
    '  --json              Emit the full structured receipt as JSON',
    '  --repo <path>       Repository checkout root (default: this checkout)',
    '  --npm-cache <path>  Host npm cache directory used read-only to seed private offline cache',
    '  --config <path>     JSON file overriding path layout entries from identity-config.mjs',
    '  --keep-temp         Preserve the private disposable temp root on exit',
    '  -h, --help          Show this help text',
    '',
  ].join('\n');
}

const isDirectExecution =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  const cli = parseIdentityCliArgs(process.argv.slice(2));
  if (cli.help) {
    process.stdout.write(formatUsage());
  } else {
    const layoutOverrides = cli.configPath
      ? JSON.parse(readFileSync(cli.configPath, 'utf8'))
      : undefined;
    const receipt = await runIdentityProof({
      repoRoot: cli.repoRoot,
      npmCache: cli.npmCache,
      layoutOverrides,
      keepTemp: cli.keepTemp,
    });
    if (cli.json) {
      process.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`);
    } else {
      process.stdout.write(
        [
          `PASS cutover identity proof (${receipt.packageName}@${receipt.packageVersion}, SHA ${receipt.headSha || 'unknown'})`,
          `  runtime: ${receipt.runtimeFormat} digest=${receipt.runtimeDigest} files=${receipt.runtimeFileCount} (depth-${receipt.compilerRootDepth} root)`,
          `  prepared revision: ${receipt.preparedRevisionId} (checkout == tarball == isolated install)`,
          `  perturbations: bytes/live-verify/rename/src-agent-card/non-excluded-readme perturbed; outside agent cards & excluded docs unchanged`,
          `  specifiers: ${receipt.specifiers.publicSpecifiersVerified.length} public OK, ${receipt.specifiers.rejectedPrivateSpecifiers.length} private rejected (${receipt.specifiers.existingPrivateSubpathsVerifiedOnDisk} verified on disk), tsc declarations OK`,
          `  installed bin CLI: v${receipt.binSmoke.version} (${receipt.binSmoke.binModeOctal}), app manifest + app run + negative checks OK`,
          '',
        ].join('\n'),
      );
    }
  }
}

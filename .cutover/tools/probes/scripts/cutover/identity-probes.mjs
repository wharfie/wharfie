import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  EXPECTED_PACKAGE_NAME,
  RUNTIME_INPUT_FORMAT,
} from './identity-config.mjs';
import {
  assertRuntimeDescriptorsEqual,
  describeRuntimeFiles,
  diffRuntimeDescriptors,
} from './identity-descriptors.mjs';
import { runCheckedCommand } from './identity-offline-npm.mjs';

const REVISION_ID_PATTERN = /^wrv1_[A-Za-z0-9_-]{43}$/u;
const CANONICAL_SHA256_B64URL_PATTERN = /^[A-Za-z0-9_-]{43}$/u;
const FIXED_DEPLOYMENT_INSTANCE_ID = `wdi1_${'A'.repeat(43)}`;

/**
 * Convert a JSON-compatible object (including `Object.create(null)` records
 * produced by `sortCanonicalJsonValue`) into plain `Object.prototype` JSON data
 * for strict deep-equality comparison across in-process and child-process calls.
 * @param {any} value - JSON-compatible value.
 * @returns {any} - Plain JSON clone.
 */
function toPlainJson(value) {
  return JSON.parse(JSON.stringify(value));
}

/**
 * Create a deterministic authored app fixture in a private disposable directory.
 * All three identity comparison roots receive byte-identical authored files,
 * manifest, behavior asset, and lockfileVersion 3 dependency lock.
 * @param {string} appDir - Destination directory (created with mode 0700).
 * @param {{ usePackageDefineApp?: boolean }} [options] - Fixture mode.
 * @returns {{ appDir: string, assetPath: string, dependencyLockPath: string, expectedManifest: Record<string, any> }} - Fixture paths and canonical manifest.
 */
export function createDeterministicAuthoredApp(appDir, options = {}) {
  const usePackageDefineApp = options.usePackageDefineApp === true;
  mkdirSync(path.join(appDir, 'src'), { recursive: true, mode: 0o700 });
  mkdirSync(path.join(appDir, 'assets'), { recursive: true, mode: 0o700 });
  chmodSync(appDir, 0o700);

  const packageJson = {
    name: 'cutover-identity-fixture',
    version: '0.0.0',
    private: true,
    type: 'module',
  };
  const lockJson = {
    name: 'cutover-identity-fixture',
    version: '0.0.0',
    lockfileVersion: 3,
    requires: true,
    packages: {
      '': {
        name: 'cutover-identity-fixture',
        version: '0.0.0',
      },
    },
  };

  const manifestSource = usePackageDefineApp
    ? [
        "import { defineApp } from '@wharfie/wharfie/app';",
        '',
        'export default defineApp({',
        "  id: 'cutover-identity-fixture',",
        "  main: './src/cli.js',",
        "  activityModule: './src/activity.js',",
        '  targets: [',
        '    {',
        "      nodeVersion: '24.13.1',",
        "      platform: 'linux',",
        "      architecture: 'x64',",
        "      libc: 'glibc',",
        '    },',
        '  ],',
        '  activities: {',
        '    greet: {},',
        '  },',
        '});',
        '',
      ].join('\n')
    : [
        'export default {',
        '  schemaVersion: 4,',
        "  app: { id: 'cutover-identity-fixture' },",
        '  cli: {',
        '    entrypoint: {',
        "      kind: 'node',",
        "      path: './src/cli.js',",
        "      export: 'main',",
        '    },',
        '  },',
        '  targets: [',
        '    {',
        "      nodeVersion: '24.13.1',",
        "      platform: 'linux',",
        "      architecture: 'x64',",
        "      libc: 'glibc',",
        '    },',
        '  ],',
        '  activities: {',
        '    greet: {',
        '      entrypoint: {',
        "        kind: 'node',",
        "        path: './src/activity.js',",
        "        export: 'greet',",
        '      },',
        '    },',
        '  },',
        '};',
        '',
      ].join('\n');

  const activitySource = usePackageDefineApp
    ? [
        "import { workloadProgress } from '@wharfie/wharfie/app';",
        '',
        'export async function greet(input = {}) {',
        "  const name = typeof input?.name === 'string' ? input.name : 'world';",
        '  return {',
        '    greeting: `Hello, ${name}!`,',
        '    ...workloadProgress({',
        '      checkedThrough: 1000,',
        '      counts: { completed: 1 },',
        '    }),',
        '  };',
        '}',
        '',
      ].join('\n')
    : [
        'export async function greet(input = {}) {',
        "  const name = typeof input?.name === 'string' ? input.name : 'world';",
        '  return { greeting: `Hello, ${name}!` };',
        '}',
        '',
      ].join('\n');

  const cliSource = [
    'export async function main(argv = process.argv) {',
    "  const target = argv[2] || 'world';",
    '  process.stdout.write(`Hello, ${target}!\\n`);',
    '}',
    '',
  ].join('\n');

  const assetPath = path.join(appDir, 'assets', 'policy.txt');
  const dependencyLockPath = path.join(appDir, 'package-lock.json');

  writeFileSync(
    path.join(appDir, 'package.json'),
    `${JSON.stringify(packageJson, null, 2)}\n`,
  );
  writeFileSync(dependencyLockPath, `${JSON.stringify(lockJson, null, 2)}\n`);
  writeFileSync(path.join(appDir, 'wharfie.app.js'), manifestSource);
  writeFileSync(path.join(appDir, 'src', 'cli.js'), cliSource);
  writeFileSync(path.join(appDir, 'src', 'activity.js'), activitySource);
  writeFileSync(assetPath, 'allow cutover-identity-v1\n');

  const expectedManifest = {
    schemaVersion: 4,
    app: { id: 'cutover-identity-fixture' },
    cli: {
      entrypoint: {
        kind: 'node',
        path: 'src/cli.js',
        export: 'main',
      },
    },
    targets: [
      {
        nodeVersion: '24.13.1',
        platform: 'linux',
        architecture: 'x64',
        libc: 'glibc',
      },
    ],
    activities: {
      greet: {
        entrypoint: {
          kind: 'node',
          path: 'src/activity.js',
          export: 'greet',
        },
      },
    },
  };

  return { appDir, assetPath, dependencyLockPath, expectedManifest };
}

/**
 * Validate core invariants of a `wharfie-runtime-v1` runtime input object.
 * @param {{ format?: unknown, digest?: { algorithm?: unknown, value?: unknown } }} runtimeInput - Runtime input descriptor.
 * @param {string} label - Diagnostic label.
 * @returns {void}
 */
export function assertValidRuntimeInput(runtimeInput, label) {
  assert.equal(
    runtimeInput?.format,
    RUNTIME_INPUT_FORMAT,
    `${label} runtime input format must stay '${RUNTIME_INPUT_FORMAT}'.`,
  );
  assert.equal(
    runtimeInput?.digest?.algorithm,
    'sha256',
    `${label} runtime input digest algorithm must be 'sha256'.`,
  );
  assert.match(
    String(runtimeInput?.digest?.value || ''),
    CANONICAL_SHA256_B64URL_PATTERN,
    `${label} runtime input digest must be canonical unpadded base64url SHA-256.`,
  );
}

/**
 * Load the compiler/loader modules from a tree and prepare a revision using the
 * deterministic authored fixture.
 * @param {{ compilerPath: string, appLoaderPath: string, revisionContractPath: string, appDir: string, assetPath: string, dependencyLockPath: string, runtimeRoot?: string, checkDefaultRoot?: boolean }} options - Preparation options.
 * @returns {Promise<{ runtimeInput: { format: string, digest: { algorithm: string, value: string } }, revision: Record<string, any>, dependencyLockInput: Record<string, any> }>} - Captured identity output.
 */
export async function prepareIdentityFromTree(options) {
  const compiler = await import(pathToFileURL(options.compilerPath).href);
  const loader = await import(pathToFileURL(options.appLoaderPath).href);
  const revisionContract = await import(
    pathToFileURL(options.revisionContractPath).href
  );

  const loaded = await loader.loadApp({ dir: options.appDir });
  let runtimeInput;
  if (options.checkDefaultRoot) {
    const defaultRuntime = await compiler.createRuntimeInput();
    assertValidRuntimeInput(defaultRuntime, 'default-root createRuntimeInput');
    if (options.runtimeRoot) {
      const explicitRuntime = await compiler.createRuntimeInput(
        options.runtimeRoot,
      );
      assert.deepEqual(
        defaultRuntime,
        explicitRuntime,
        'Depth-three default createRuntimeInput() must match explicit runtimeRoot.',
      );
    }
    runtimeInput = defaultRuntime;
  } else {
    runtimeInput = await compiler.createRuntimeInput(options.runtimeRoot);
    assertValidRuntimeInput(runtimeInput, 'explicit-root createRuntimeInput');
  }

  const prepareArgs = {
    appDir: loaded.appDir,
    manifest: loaded.manifest,
    assets: { policy: options.assetPath },
    dependencyLockPath: options.dependencyLockPath,
    ...(options.checkDefaultRoot ? {} : { runtimeRoot: options.runtimeRoot }),
  };

  const prepared = await compiler.prepareApplicationRevision(prepareArgs);
  try {
    await prepared.verifyRuntime();
    assert.match(
      prepared.revision.revisionId,
      REVISION_ID_PATTERN,
      'Prepared revisionId must match wrv1_<base64url sha256>.',
    );
    const plainRevision = toPlainJson(prepared.revision);
    assert.deepEqual(
      plainRevision.inputs.runtime,
      toPlainJson(runtimeInput),
      'Prepared revision runtime input must equal createRuntimeInput().',
    );
    const validated = revisionContract.validateApplicationRevision(
      prepared.revision,
    );
    assert.equal(
      revisionContract.getApplicationRevisionId(validated),
      prepared.revision.revisionId,
      'Recomputed application revision ID must match prepared.revision.revisionId.',
    );

    return {
      runtimeInput: toPlainJson(runtimeInput),
      revision: plainRevision,
      dependencyLockInput: toPlainJson(prepared.dependencyLock.input),
    };
  } finally {
    await prepared.cleanup();
    assert.equal(
      existsSync(path.join(options.appDir, '.wharfie')),
      false,
      `prepareApplicationRevision cleanup left '.wharfie' behind in ${options.appDir}.`,
    );
  }
}

/**
 * Run a fresh Node child process inside the isolated consumer directory so
 * module resolution is 100% decoupled from the checkout tree.
 * @param {string} scriptSource - ESM source to execute via `--input-type=module`.
 * @param {{ cwd: string, env: NodeJS.ProcessEnv, timeoutMs?: number }} options - Child options.
 * @returns {any} - Parsed JSON printed on stdout by the child probe.
 */
function runIsolatedJsonProbe(scriptSource, options) {
  const { stdout, stderr } = runCheckedCommand(
    process.execPath,
    ['--input-type=module', '--eval', scriptSource],
    {
      cwd: options.cwd,
      env: options.env,
      timeoutMs: options.timeoutMs ?? 60_000,
    },
  );
  assert.equal(
    stderr.trim(),
    '',
    `Isolated probe produced unexpected stderr:\n${stderr}`,
  );
  return JSON.parse(stdout);
}

/**
 * Execute `createRuntimeInput()` (default depth-three root, explicit installed
 * root, and explicit extracted tarball root) plus `prepareApplicationRevision()`
 * inside a fresh Node child process rooted at the isolated consumer install.
 * @param {{ consumerDir: string, installedPackageRoot: string, extractedPackageRoot: string, appDir: string, assetPath: string, dependencyLockPath: string, layout: Record<string, any>, isolatedEnv: NodeJS.ProcessEnv }} options - Probe inputs.
 * @returns {{ runtimeInput: { format: string, digest: { algorithm: string, value: string } }, extractedRuntimeInput: { format: string, digest: { algorithm: string, value: string } }, revision: Record<string, any>, dependencyLockInput: Record<string, any> }} - Isolated install identity results.
 */
export function runIsolatedInstallIdentityProbe({
  consumerDir,
  installedPackageRoot,
  extractedPackageRoot,
  appDir,
  assetPath,
  dependencyLockPath,
  layout,
  isolatedEnv,
}) {
  const compilerUrl = pathToFileURL(
    path.join(installedPackageRoot, layout.compilerModule),
  ).href;
  const loaderUrl = pathToFileURL(
    path.join(installedPackageRoot, layout.appLoaderModule),
  ).href;
  const contractUrl = pathToFileURL(
    path.join(installedPackageRoot, layout.revisionContractModule),
  ).href;

  const script = [
    "import assert from 'node:assert/strict';",
    "import { existsSync } from 'node:fs';",
    "import path from 'node:path';",
    `const compiler = await import(${JSON.stringify(compilerUrl)});`,
    `const loader = await import(${JSON.stringify(loaderUrl)});`,
    `const contract = await import(${JSON.stringify(contractUrl)});`,
    `const installedRoot = ${JSON.stringify(installedPackageRoot)};`,
    `const extractedRoot = ${JSON.stringify(extractedPackageRoot)};`,
    `const appDir = ${JSON.stringify(appDir)};`,
    `const assetPath = ${JSON.stringify(assetPath)};`,
    `const dependencyLockPath = ${JSON.stringify(dependencyLockPath)};`,
    'const defaultRuntime = await compiler.createRuntimeInput();',
    'const explicitRuntime = await compiler.createRuntimeInput(installedRoot);',
    'const extractedRuntime = await compiler.createRuntimeInput(extractedRoot);',
    "assert.deepEqual(defaultRuntime, explicitRuntime, 'Installed default createRuntimeInput() drifted from explicit installed root.');",
    "assert.deepEqual(defaultRuntime, extractedRuntime, 'Installed compiler saw different runtime input for extracted tarball.');",
    'const loaded = await loader.loadApp({ dir: appDir });',
    'const prepared = await compiler.prepareApplicationRevision({',
    '  appDir: loaded.appDir,',
    '  manifest: loaded.manifest,',
    '  assets: { policy: assetPath },',
    '  dependencyLockPath,',
    '});',
    'try {',
    '  await prepared.verifyRuntime();',
    '  const validated = contract.validateApplicationRevision(prepared.revision);',
    '  assert.equal(contract.getApplicationRevisionId(validated), prepared.revision.revisionId);',
    '  assert.deepEqual(JSON.parse(JSON.stringify(prepared.revision.inputs.runtime)), defaultRuntime);',
    '  process.stdout.write(JSON.stringify({',
    '    runtimeInput: defaultRuntime,',
    '    extractedRuntimeInput: extractedRuntime,',
    '    revision: prepared.revision,',
    '    dependencyLockInput: prepared.dependencyLock.input,',
    '  }));',
    '} finally {',
    '  await prepared.cleanup();',
    "  assert.equal(existsSync(path.join(appDir, '.wharfie')), false);",
    '}',
  ].join('\n');

  const result = runIsolatedJsonProbe(script, {
    cwd: consumerDir,
    env: isolatedEnv,
  });
  assertValidRuntimeInput(result.runtimeInput, 'isolated-install');
  return result;
}

/**
 * Run all perturbation and non-perturbation controls strictly inside private
 * temporary copies of the extracted runtime tree. Never mutates the checkout
 * or the installed consumer package.
 * @param {{ repoRoot?: string, baseTreeRoot: string, scratchRoot: string, baselineDescriptors: import('./identity-descriptors.mjs').RuntimeTreeSnapshot, baselineRevisionId: string, compilerPath: string, appLoaderPath: string, revisionContractPath: string, layout: Record<string, any> }} options - Control inputs.
 * @returns {Promise<Record<string, any>>} - Structured receipts for every control.
 */
export async function runPerturbationControls({
  repoRoot,
  baseTreeRoot,
  scratchRoot,
  baselineDescriptors,
  baselineRevisionId,
  compilerPath,
  appLoaderPath,
  revisionContractPath,
  layout,
}) {
  mkdirSync(scratchRoot, { recursive: true, mode: 0o700 });
  const compiler = await import(pathToFileURL(compilerPath).href);
  const loader = await import(pathToFileURL(appLoaderPath).href);
  const baselineDigest = baselineDescriptors.runtimeInput.digest.value;

  /**
   * Copy the base runtime tree and create a matching clean authored app fixture.
   * @param {string} name - Control subdirectory name.
   * @returns {{ copyRoot: string, appFixture: ReturnType<typeof createDeterministicAuthoredApp> }} - Private copy paths.
   */
  function makeControlCopy(name) {
    const dir = path.join(scratchRoot, name);
    const copyRoot = path.join(dir, 'runtime');
    const appDir = path.join(dir, 'app');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    cpSync(baseTreeRoot, copyRoot, {
      recursive: true,
      errorOnExist: true,
      force: false,
    });
    const appFixture = createDeterministicAuthoredApp(appDir);
    return { copyRoot, appFixture };
  }

  // 1. Runtime bytes perturbation (MUST perturb)
  const bytesCase = makeControlCopy('perturb-runtime-bytes');
  const bytesTargetPath = path.join(
    bytesCase.copyRoot,
    layout.bytePerturbationTarget,
  );
  assert.ok(
    existsSync(bytesTargetPath),
    `Byte perturbation target '${layout.bytePerturbationTarget}' does not exist in runtime copy.`,
  );
  writeFileSync(
    bytesTargetPath,
    `${readFileSync(bytesTargetPath, 'utf8')}\n// cutover byte perturbation probe\n`,
  );
  const bytesDescriptors = await describeRuntimeFiles(bytesCase.copyRoot, {
    excludedRuntimeDocPaths: layout.excludedRuntimeDocPaths,
    forbiddenRuntimePrefixes: layout.forbiddenRuntimePrefixes,
  });
  const bytesDiff = diffRuntimeDescriptors(
    baselineDescriptors.files,
    bytesDescriptors.files,
  );
  assert.equal(bytesDiff.added.length, 0);
  assert.equal(bytesDiff.removed.length, 0);
  assert.deepEqual(
    bytesDiff.changed.map((entry) => entry.path),
    [layout.bytePerturbationTarget],
    'Byte perturbation must change exactly the mutated runtime file descriptor.',
  );
  const bytesPrepared = await prepareIdentityFromTree({
    compilerPath,
    appLoaderPath,
    revisionContractPath,
    appDir: bytesCase.appFixture.appDir,
    assetPath: bytesCase.appFixture.assetPath,
    dependencyLockPath: bytesCase.appFixture.dependencyLockPath,
    runtimeRoot: bytesCase.copyRoot,
  });
  assert.deepEqual(bytesPrepared.runtimeInput, bytesDescriptors.runtimeInput);
  assert.notEqual(
    bytesPrepared.runtimeInput.digest.value,
    baselineDigest,
    'Modifying runtime file bytes MUST perturb the runtime digest.',
  );
  assert.notEqual(
    bytesPrepared.revision.revisionId,
    baselineRevisionId,
    'Modifying runtime file bytes MUST perturb the prepared revisionId.',
  );

  // 2. Live verifyRuntime() drift detection after prepareApplicationRevision
  const driftCase = makeControlCopy('perturb-live-verify-runtime');
  const driftLoaded = await loader.loadApp({
    dir: driftCase.appFixture.appDir,
  });
  const driftPrepared = await compiler.prepareApplicationRevision({
    appDir: driftLoaded.appDir,
    manifest: driftLoaded.manifest,
    assets: { policy: driftCase.appFixture.assetPath },
    dependencyLockPath: driftCase.appFixture.dependencyLockPath,
    runtimeRoot: driftCase.copyRoot,
  });
  let driftRejectedMessage = '';
  try {
    const driftTarget = path.join(
      driftCase.copyRoot,
      layout.bytePerturbationTarget,
    );
    writeFileSync(
      driftTarget,
      `${readFileSync(driftTarget, 'utf8')}\n// live runtime mutation probe\n`,
    );
    await assert.rejects(
      () => driftPrepared.verifyRuntime(),
      (err) => {
        driftRejectedMessage = err instanceof Error ? err.message : String(err);
        return /Wharfie runtime files changed/u.test(driftRejectedMessage);
      },
      'verifyRuntime() must reject when runtime files mutate after prepareApplicationRevision().',
    );
  } finally {
    await driftPrepared.cleanup();
  }

  // 3. Runtime file rename with identical bytes (MUST perturb)
  const renameCase = makeControlCopy('perturb-runtime-rename');
  const renameSrc = path.join(
    renameCase.copyRoot,
    layout.renamePerturbationTarget,
  );
  const renameDst = path.join(
    renameCase.copyRoot,
    layout.renamePerturbationDestination,
  );
  assert.ok(
    existsSync(renameSrc),
    `Rename perturbation target '${layout.renamePerturbationTarget}' does not exist in runtime copy.`,
  );
  assert.equal(
    existsSync(renameDst),
    false,
    `Rename perturbation destination '${layout.renamePerturbationDestination}' already exists.`,
  );
  renameSync(renameSrc, renameDst);
  const renameDescriptors = await describeRuntimeFiles(renameCase.copyRoot, {
    excludedRuntimeDocPaths: layout.excludedRuntimeDocPaths,
    forbiddenRuntimePrefixes: layout.forbiddenRuntimePrefixes,
  });
  const renameDiff = diffRuntimeDescriptors(
    baselineDescriptors.files,
    renameDescriptors.files,
  );
  assert.equal(renameDiff.changed.length, 0);
  assert.deepEqual(
    renameDiff.removed.map((entry) => entry.path),
    [layout.renamePerturbationTarget],
  );
  assert.deepEqual(
    renameDiff.added.map((entry) => entry.path),
    [layout.renamePerturbationDestination],
  );
  assert.deepEqual(
    renameDiff.added[0].digest,
    renameDiff.removed[0].digest,
    'Rename control must preserve identical file bytes while changing only the path.',
  );
  const renamePrepared = await prepareIdentityFromTree({
    compilerPath,
    appLoaderPath,
    revisionContractPath,
    appDir: renameCase.appFixture.appDir,
    assetPath: renameCase.appFixture.assetPath,
    dependencyLockPath: renameCase.appFixture.dependencyLockPath,
    runtimeRoot: renameCase.copyRoot,
  });
  assert.deepEqual(renamePrepared.runtimeInput, renameDescriptors.runtimeInput);
  assert.notEqual(
    renamePrepared.runtimeInput.digest.value,
    baselineDigest,
    'Renaming a runtime file with identical bytes MUST perturb the runtime digest.',
  );
  assert.notEqual(
    renamePrepared.revision.revisionId,
    baselineRevisionId,
    'Renaming a runtime file MUST perturb the prepared revisionId.',
  );

  // 4. Agent cards outside src/ created AND edited (MUST NOT perturb).
  //    Also edit any real root AGENTS.md or docs/agents/*.md present in repoRoot.
  const agentCardCase = makeControlCopy('control-agent-cards-outside-src');
  const agentCardPaths = new Set(layout.agentCardsOutsideSrc);
  if (repoRoot) {
    if (existsSync(path.join(repoRoot, 'AGENTS.md'))) {
      agentCardPaths.add('AGENTS.md');
    }
    const repoAgentDocsDir = path.join(repoRoot, 'docs', 'agents');
    if (existsSync(repoAgentDocsDir)) {
      const { readdirSync } = await import('node:fs');
      for (const entry of readdirSync(repoAgentDocsDir, {
        withFileTypes: true,
      })) {
        if (entry.isFile() && entry.name.endsWith('.md')) {
          agentCardPaths.add(`docs/agents/${entry.name}`);
        }
      }
    }
  }
  const orderedAgentCardPaths = [...agentCardPaths].sort();
  for (const versionLabel of ['v1', 'v2-edited']) {
    for (const cardRelPath of orderedAgentCardPaths) {
      const cardPath = path.join(agentCardCase.copyRoot, cardRelPath);
      mkdirSync(path.dirname(cardPath), { recursive: true, mode: 0o700 });
      writeFileSync(
        cardPath,
        `# Cutover agent card (${versionLabel})\nNo runtime bytes here.\n`,
      );
    }
    const cardDescriptors = await describeRuntimeFiles(agentCardCase.copyRoot, {
      excludedRuntimeDocPaths: layout.excludedRuntimeDocPaths,
      forbiddenRuntimePrefixes: layout.forbiddenRuntimePrefixes,
    });
    assertRuntimeDescriptorsEqual(
      'baseline',
      baselineDescriptors.files,
      `agent-card-outside-src-${versionLabel}`,
      cardDescriptors.files,
    );
    const cardPrepared = await prepareIdentityFromTree({
      compilerPath,
      appLoaderPath,
      revisionContractPath,
      appDir: agentCardCase.appFixture.appDir,
      assetPath: agentCardCase.appFixture.assetPath,
      dependencyLockPath: agentCardCase.appFixture.dependencyLockPath,
      runtimeRoot: agentCardCase.copyRoot,
    });
    assert.equal(
      cardPrepared.runtimeInput.digest.value,
      baselineDigest,
      `Editing agent cards outside src/ (${versionLabel}) must NOT perturb runtime digest.`,
    );
    assert.equal(
      cardPrepared.revision.revisionId,
      baselineRevisionId,
      `Editing agent cards outside src/ (${versionLabel}) must NOT perturb prepared revisionId.`,
    );
  }

  // 5. Agent card placed inside src/ (MUST perturb - negative control)
  const insideAgentCardCase = makeControlCopy('perturb-agent-card-inside-src');
  const insideCardPath = path.join(
    insideAgentCardCase.copyRoot,
    layout.agentCardInsideSrcProbe,
  );
  mkdirSync(path.dirname(insideCardPath), { recursive: true, mode: 0o700 });
  writeFileSync(insideCardPath, 'probe\n');
  const insideCardDescriptors = await describeRuntimeFiles(
    insideAgentCardCase.copyRoot,
    {
      excludedRuntimeDocPaths: layout.excludedRuntimeDocPaths,
      forbiddenRuntimePrefixes: layout.forbiddenRuntimePrefixes,
    },
  );
  const insideCardDiff = diffRuntimeDescriptors(
    baselineDescriptors.files,
    insideCardDescriptors.files,
  );
  assert.deepEqual(
    insideCardDiff.added.map((entry) => entry.path),
    [layout.agentCardInsideSrcProbe],
  );
  const insideCardPrepared = await prepareIdentityFromTree({
    compilerPath,
    appLoaderPath,
    revisionContractPath,
    appDir: insideAgentCardCase.appFixture.appDir,
    assetPath: insideAgentCardCase.appFixture.assetPath,
    dependencyLockPath: insideAgentCardCase.appFixture.dependencyLockPath,
    runtimeRoot: insideAgentCardCase.copyRoot,
  });
  assert.deepEqual(
    insideCardPrepared.runtimeInput,
    insideCardDescriptors.runtimeInput,
  );
  assert.notEqual(
    insideCardPrepared.runtimeInput.digest.value,
    baselineDigest,
    `Adding an agent card inside src/ (${layout.agentCardInsideSrcProbe}) MUST perturb runtime digest.`,
  );
  assert.notEqual(
    insideCardPrepared.revision.revisionId,
    baselineRevisionId,
    `Adding an agent card inside src/ (${layout.agentCardInsideSrcProbe}) MUST perturb prepared revisionId.`,
  );

  // 6. Exact surviving runtime documentation exclusions (MUST NOT perturb),
  //    followed by a non-excluded README inside src/ (MUST perturb).
  const docsCase = makeControlCopy('control-excluded-runtime-docs');
  for (const docRelPath of layout.excludedRuntimeDocPaths) {
    const docPath = path.join(docsCase.copyRoot, docRelPath);
    mkdirSync(path.dirname(docPath), { recursive: true, mode: 0o700 });
    writeFileSync(docPath, `# Mutated excluded runtime doc ${docRelPath}\n`);
  }
  const excludedDocsDescriptors = await describeRuntimeFiles(
    docsCase.copyRoot,
    {
      excludedRuntimeDocPaths: layout.excludedRuntimeDocPaths,
      forbiddenRuntimePrefixes: layout.forbiddenRuntimePrefixes,
    },
  );
  assertRuntimeDescriptorsEqual(
    'baseline',
    baselineDescriptors.files,
    'mutated-excluded-runtime-docs',
    excludedDocsDescriptors.files,
  );
  const excludedDocsPrepared = await prepareIdentityFromTree({
    compilerPath,
    appLoaderPath,
    revisionContractPath,
    appDir: docsCase.appFixture.appDir,
    assetPath: docsCase.appFixture.assetPath,
    dependencyLockPath: docsCase.appFixture.dependencyLockPath,
    runtimeRoot: docsCase.copyRoot,
  });
  assert.equal(
    excludedDocsPrepared.runtimeInput.digest.value,
    baselineDigest,
    'Editing configured excluded runtime documentation files must NOT perturb runtime digest.',
  );
  assert.equal(
    excludedDocsPrepared.revision.revisionId,
    baselineRevisionId,
    'Editing configured excluded runtime documentation files must NOT perturb prepared revisionId.',
  );

  const nonExcludedDocPath = path.join(
    docsCase.copyRoot,
    layout.nonExcludedRuntimeDocProbe,
  );
  mkdirSync(path.dirname(nonExcludedDocPath), { recursive: true, mode: 0o700 });
  writeFileSync(nonExcludedDocPath, '# Non-excluded runtime README probe\n');
  const nonExcludedDocPrepared = await prepareIdentityFromTree({
    compilerPath,
    appLoaderPath,
    revisionContractPath,
    appDir: docsCase.appFixture.appDir,
    assetPath: docsCase.appFixture.assetPath,
    dependencyLockPath: docsCase.appFixture.dependencyLockPath,
    runtimeRoot: docsCase.copyRoot,
  });
  assert.notEqual(
    nonExcludedDocPrepared.runtimeInput.digest.value,
    baselineDigest,
    `Adding non-excluded README '${layout.nonExcludedRuntimeDocProbe}' inside src/ MUST perturb runtime digest.`,
  );

  /** @type {Record<string, string>} */
  const retiredDocProbesPerturbed = {};
  for (const retiredRelPath of layout.retiredRuntimeDocPaths || []) {
    const retiredCase = makeControlCopy(
      `perturb-retired-doc-${retiredRelPath.replaceAll('/', '_')}`,
    );
    const retiredPath = path.join(retiredCase.copyRoot, retiredRelPath);
    mkdirSync(path.dirname(retiredPath), { recursive: true, mode: 0o700 });
    writeFileSync(
      retiredPath,
      `# Retired runtime doc probe ${retiredRelPath}\n`,
    );
    const retiredPrepared = await prepareIdentityFromTree({
      compilerPath,
      appLoaderPath,
      revisionContractPath,
      appDir: retiredCase.appFixture.appDir,
      assetPath: retiredCase.appFixture.assetPath,
      dependencyLockPath: retiredCase.appFixture.dependencyLockPath,
      runtimeRoot: retiredCase.copyRoot,
    });
    assert.notEqual(
      retiredPrepared.runtimeInput.digest.value,
      baselineDigest,
      `Re-adding retired runtime doc '${retiredRelPath}' MUST perturb runtime digest.`,
    );
    retiredDocProbesPerturbed[retiredRelPath] =
      retiredPrepared.runtimeInput.digest.value;
  }

  return {
    runtimeBytesPerturbed: {
      target: layout.bytePerturbationTarget,
      digest: bytesPrepared.runtimeInput.digest.value,
      revisionId: bytesPrepared.revision.revisionId,
    },
    liveVerifyRuntimeRejected: {
      target: layout.bytePerturbationTarget,
      error: driftRejectedMessage,
    },
    runtimeRenamePerturbed: {
      from: layout.renamePerturbationTarget,
      to: layout.renamePerturbationDestination,
      digest: renamePrepared.runtimeInput.digest.value,
      revisionId: renamePrepared.revision.revisionId,
    },
    agentCardsOutsideSrcUnchanged: {
      paths: orderedAgentCardPaths,
      digest: baselineDigest,
      revisionId: baselineRevisionId,
    },
    agentCardInsideSrcPerturbed: {
      path: layout.agentCardInsideSrcProbe,
      digest: insideCardPrepared.runtimeInput.digest.value,
      revisionId: insideCardPrepared.revision.revisionId,
    },
    excludedRuntimeDocsUnchanged: {
      paths: [...layout.excludedRuntimeDocPaths],
      nonExcludedProbePerturbed: layout.nonExcludedRuntimeDocProbe,
      nonExcludedProbeDigest: nonExcludedDocPrepared.runtimeInput.digest.value,
      retiredDocProbesPerturbed,
    },
  };
}

/**
 * Exercise every public specifier exported by the installed `@wharfie/wharfie`
 * package and verify every private subpath is rejected with
 * `ERR_PACKAGE_PATH_NOT_EXPORTED` from an isolated consumer process.
 * @param {{ consumerDir: string, consumerAppDir: string, installedPackageRoot: string, expectedPackageMetadata: Record<string, any>, layout: Record<string, any>, isolatedEnv: NodeJS.ProcessEnv }} options - Probe inputs.
 * @returns {Record<string, any>} - Verified specifier receipt.
 */
export function runPublicAndPrivateSpecifierProbe({
  consumerDir,
  consumerAppDir,
  installedPackageRoot,
  expectedPackageMetadata,
  layout,
  isolatedEnv,
}) {
  const batchDir = path.join(consumerDir, 'batch-smoke-store');
  mkdirSync(batchDir, { recursive: true, mode: 0o700 });
  chmodSync(batchDir, 0o700);

  const script = [
    "import assert from 'node:assert/strict';",
    "import { existsSync } from 'node:fs';",
    "import { createRequire } from 'node:module';",
    "import path from 'node:path';",
    `const installedRoot = ${JSON.stringify(installedPackageRoot)};`,
    `const consumerAppDir = ${JSON.stringify(consumerAppDir)};`,
    `const batchDir = ${JSON.stringify(batchDir)};`,
    `const expectedVersion = ${JSON.stringify(expectedPackageMetadata.version)};`,
    `const expectedExports = ${JSON.stringify(expectedPackageMetadata.exports)};`,
    `const existingPrivateSubpaths = ${JSON.stringify(layout.existingPrivateSubpaths)};`,
    `const allRejectedPrivateSubpaths = ${JSON.stringify(layout.allRejectedPrivateSubpaths)};`,
    '',
    '// 1. Public specifier: @wharfie/wharfie',
    "const rootMod = await import('@wharfie/wharfie');",
    "assert.equal(typeof rootMod.createProgram, 'function');",
    "assert.equal(typeof rootMod.main, 'function');",
    'const program = rootMod.createProgram();',
    "assert.equal(program.name(), 'wharfie');",
    'assert.equal(program.version(), expectedVersion);',
    'const commandNames = program.commands.map((cmd) => cmd.name()).sort();',
    "assert.deepEqual(commandNames, ['app', 'ops']);",
    '',
    '// 2. Public specifier: @wharfie/wharfie/app (including source loaders via invokeActivity)',
    "const appMod = await import('@wharfie/wharfie/app');",
    "for (const fn of ['defineApp', 'invokeActivity', 'createFileBatchStore', 'runResumableBatch', 'workloadProgress']) {",
    "  assert.equal(typeof appMod[fn], 'function', `Missing named export ${fn}`);",
    "  assert.equal(typeof appMod.default?.[fn], 'function', `Missing default export ${fn}`);",
    '}',
    "const expanded = appMod.defineApp({ id: 'specifier-demo', main: './cli.js', activityModule: './act.js', activities: { ping: {} } });",
    'assert.equal(expanded.schemaVersion, 4);',
    "assert.equal(expanded.app.id, 'specifier-demo');",
    "assert.equal(expanded.activities.ping.entrypoint.export, 'ping');",
    'const progress = appMod.workloadProgress({ checkedThrough: 1000, counts: { completed: 1 } });',
    'assert.equal(progress.wharfieWorkloadProgress.schemaVersion, 1);',
    "const invoked = await appMod.invokeActivity('greet', { dir: consumerAppDir, input: { name: 'public-specifier' } });",
    "assert.equal(invoked.greeting, 'Hello, public-specifier!');",
    'assert.equal(invoked.wharfieWorkloadProgress.counts.completed, 1);',
    'const store = appMod.createFileBatchStore(batchDir);',
    'const batchResult = await appMod.runResumableBatch({',
    "  queue: 'cutover-specifier-smoke',",
    '  store,',
    '  maxItems: 2,',
    '  totalBudgetMs: 5000,',
    '  itemBudgetMs: 1000,',
    "  next: ({ after }) => (after === null ? { key: 'k1', workId: 'w1' } : null),",
    '  perform: () => undefined,',
    '});',
    "assert.equal(batchResult.reason, 'exhausted');",
    'assert.equal(batchResult.completed, 1);',
    '',
    '// 3. Public specifier: @wharfie/wharfie/single-node-deployment',
    "const deployMod = await import('@wharfie/wharfie/single-node-deployment');",
    "assert.equal(deployMod.SINGLE_NODE_DEPLOYMENT_MODE.kind, 'single-node-systemd-user');",
    "assert.equal(deployMod.SINGLE_NODE_MACHINE.class, 'small');",
    "const awsProvider = deployMod.createAwsSingleNodeDeploymentProvider('us-east-1');",
    "const hetznerProvider = deployMod.createHetznerSingleNodeDeploymentProvider('ash');",
    'const baseIntentInput = {',
    "  deployment: { id: 'cutover-smoke' },",
    "  appId: 'cutover-identity-fixture',",
    "  target: { nodeVersion: '24.13.1', platform: 'linux', architecture: 'x64', libc: 'glibc' },",
    '  mode: deployMod.SINGLE_NODE_DEPLOYMENT_MODE,',
    '  machine: deployMod.SINGLE_NODE_MACHINE,',
    "  access: { kind: 'public-ssh', allowedIpv4: ['198.51.100.9/32'] },",
    '};',
    'const awsIntent = deployMod.createSingleNodeDeploymentIntent({ ...baseIntentInput, provider: awsProvider });',
    'const hetznerIntent = deployMod.createSingleNodeDeploymentIntent({ ...baseIntentInput, provider: hetznerProvider });',
    "assert.equal(awsIntent.kind, 'singleNodeDeploymentIntent');",
    "assert.equal(hetznerIntent.kind, 'singleNodeDeploymentIntent');",
    'assert.notEqual(awsIntent.intentRevisionId, hetznerIntent.intentRevisionId);',
    '',
    '// 4. Public specifier: @wharfie/wharfie/package.json',
    "const pkgMod = await import('@wharfie/wharfie/package.json', { with: { type: 'json' } });",
    `assert.equal(pkgMod.default.name, ${JSON.stringify(EXPECTED_PACKAGE_NAME)});`,
    'assert.equal(pkgMod.default.version, expectedVersion);',
    'assert.deepEqual(pkgMod.default.exports, expectedExports);',
    '',
    '// 5. Private subpath rejections (both ESM import and CJS require.resolve)',
    'for (const rel of existingPrivateSubpaths) {',
    '  const filePath = path.join(installedRoot, rel);',
    '  assert.equal(existsSync(filePath), true, `Expected existing private file in installed package: ${rel}`);',
    '}',
    'const requireFromConsumer = createRequire(path.join(process.cwd(), "package.json"));',
    'const rejected = [];',
    'for (const rel of allRejectedPrivateSubpaths) {',
    `  const specifier = ${JSON.stringify(`${EXPECTED_PACKAGE_NAME}/`)} + rel;`,
    '  let importCode = null;',
    '  try {',
    '    await import(specifier);',
    '  } catch (err) {',
    '    importCode = err?.code || String(err);',
    '  }',
    "  assert.equal(importCode, 'ERR_PACKAGE_PATH_NOT_EXPORTED', `Private ESM import '${specifier}' was not rejected with ERR_PACKAGE_PATH_NOT_EXPORTED (got ${importCode})`);",
    '  let requireCode = null;',
    '  try {',
    '    requireFromConsumer.resolve(specifier);',
    '  } catch (err) {',
    '    requireCode = err?.code || String(err);',
    '  }',
    "  assert.equal(requireCode, 'ERR_PACKAGE_PATH_NOT_EXPORTED', `Private require.resolve('${specifier}') was not rejected with ERR_PACKAGE_PATH_NOT_EXPORTED (got ${requireCode})`);",
    '  rejected.push(specifier);',
    '}',
    '',
    'process.stdout.write(JSON.stringify({',
    '  publicSpecifiersVerified: [',
    "    '@wharfie/wharfie',",
    "    '@wharfie/wharfie/app',",
    "    '@wharfie/wharfie/single-node-deployment',",
    "    '@wharfie/wharfie/package.json',",
    '  ],',
    '  cliVersion: program.version(),',
    '  cliCommands: commandNames,',
    '  invokeActivityGreeting: invoked.greeting,',
    '  batchCompleted: batchResult.completed,',
    '  awsIntentRevisionId: awsIntent.intentRevisionId,',
    '  hetznerIntentRevisionId: hetznerIntent.intentRevisionId,',
    '  existingPrivateSubpathsVerifiedOnDisk: existingPrivateSubpaths.length,',
    '  rejectedPrivateSpecifiers: rejected,',
    '}));',
  ].join('\n');

  return runIsolatedJsonProbe(script, {
    cwd: consumerDir,
    env: isolatedEnv,
  });
}

/**
 * Typecheck an isolated TypeScript consumer against the installed package's
 * public declarations (`src/app.d.ts` including `batch/types.d.ts`, and
 * `src/single-node-deployment.d.ts`) using the repository's existing `tsc`.
 * @param {{ repoRoot: string, consumerDir: string, isolatedEnv: NodeJS.ProcessEnv }} options - Type probe inputs.
 * @returns {{ checked: boolean, probeFile: string }} - Verification receipt.
 */
export function runInstalledTypesProbe({ repoRoot, consumerDir, isolatedEnv }) {
  const tscBin = path.join(
    repoRoot,
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'tsc.cmd' : 'tsc',
  );
  assert.ok(
    existsSync(tscBin),
    `Existing TypeScript compiler not found at '${tscBin}'. Run offline npm ci first.`,
  );

  const probeDir = path.join(consumerDir, 'typecheck-probe');
  mkdirSync(probeDir, { recursive: true, mode: 0o700 });
  const tsconfigPath = path.join(probeDir, 'tsconfig.json');
  const probeFile = path.join(probeDir, 'consumer.ts');

  writeFileSync(
    tsconfigPath,
    `${JSON.stringify(
      {
        compilerOptions: {
          module: 'nodenext',
          moduleResolution: 'nodenext',
          target: 'ES2023',
          lib: ['ES2023', 'DOM', 'DOM.AsyncIterable'],
          strict: true,
          noEmit: true,
          skipLibCheck: false,
          types: [],
        },
        include: ['consumer.ts'],
      },
      null,
      2,
    )}\n`,
  );

  writeFileSync(
    probeFile,
    [
      'import appApi, {',
      '  createFileBatchStore,',
      '  defineApp,',
      '  invokeActivity,',
      '  runResumableBatch,',
      '  workloadProgress,',
      '  type BatchError,',
      '  type BatchProgress,',
      '  type BatchStore,',
      '  type ResumableBatchOptions,',
      "} from '@wharfie/wharfie/app';",
      'import {',
      '  SINGLE_NODE_DEPLOYMENT_MODE,',
      '  SINGLE_NODE_MACHINE,',
      '  createAwsSingleNodeDeploymentProvider,',
      '  createHetznerSingleNodeDeploymentProvider,',
      '  createSingleNodeDeploymentIntent,',
      '  type SingleNodeDeploymentIntent,',
      "} from '@wharfie/wharfie/single-node-deployment';",
      '',
      'const manifest = defineApp({',
      "  id: 'typed-consumer',",
      "  main: './cli.js',",
      "  activityModule: './activities.js',",
      '  activities: { greet: {} },',
      '});',
      'const store: BatchStore = createFileBatchStore("/tmp/unused");',
      'const batchOptions: ResumableBatchOptions = {',
      "  queue: 'q',",
      '  store,',
      '  maxItems: 1,',
      '  totalBudgetMs: 1000,',
      '  itemBudgetMs: 100,',
      "  next: () => ({ key: 'k', workId: 'w' }),",
      '  perform: () => undefined,',
      '};',
      'const progressPromise: Promise<BatchProgress> = runResumableBatch(batchOptions);',
      'const invokedPromise: Promise<string> = invokeActivity<string>("greet", { input: { name: "x" } });',
      'const progress = workloadProgress({ checkedThrough: 1000, counts: { completed: 1 } });',
      'const intent: Readonly<SingleNodeDeploymentIntent> = createSingleNodeDeploymentIntent({',
      "  deployment: { id: 'typed-deploy' },",
      "  appId: 'typed-consumer',",
      "  target: { nodeVersion: '24.13.1', platform: 'linux', architecture: 'x64', libc: 'glibc' },",
      '  mode: SINGLE_NODE_DEPLOYMENT_MODE,',
      '  machine: SINGLE_NODE_MACHINE,',
      "  access: { kind: 'public-ssh', allowedIpv4: ['198.51.100.9/32'] },",
      "  provider: createAwsSingleNodeDeploymentProvider('us-east-1'),",
      '});',
      "const hetzner = createHetznerSingleNodeDeploymentProvider('ash');",
      'declare const batchErr: BatchError;',
      'void [appApi, manifest, progressPromise, invokedPromise, progress, intent, hetzner, batchErr.code];',
      '',
      '// @ts-expect-error Unsupported defineApp shorthand field must be rejected.',
      "defineApp({ id: 'bad', main: './cli.js', unknownField: true });",
      '// @ts-expect-error BatchError codes remain a closed union.',
      "if (batchErr.code === 'batch-store-unknown') void batchErr.message;",
      '',
    ].join('\n'),
  );

  try {
    runCheckedCommand(tscBin, ['-p', tsconfigPath], {
      cwd: probeDir,
      env: isolatedEnv,
      timeoutMs: 60_000,
    });
  } finally {
    rmSync(probeDir, { recursive: true, force: true });
  }

  return { checked: true, probeFile: 'consumer.ts' };
}

/**
 * Exercise the installed `node_modules/.bin/wharfie` CLI from an unrelated
 * disposable working directory (outside both the checkout and consumer roots).
 * @param {{ installedBinPath: string, installedPackageRoot: string, consumerAppDir: string, expectedManifest: Record<string, any>, expectedVersion: string, unrelatedWorkDir: string, isolatedEnv: NodeJS.ProcessEnv }} options - CLI smoke options.
 * @returns {Record<string, any>} - CLI smoke verification receipt.
 */
export function runInstalledBinCliSmoke({
  installedBinPath,
  installedPackageRoot,
  consumerAppDir,
  expectedManifest,
  expectedVersion,
  unrelatedWorkDir,
  isolatedEnv,
}) {
  mkdirSync(unrelatedWorkDir, { recursive: true, mode: 0o700 });
  chmodSync(unrelatedWorkDir, 0o700);

  const binSourcePath = path.join(installedPackageRoot, 'bin', 'wharfie');
  const binStat = statSync(binSourcePath);
  assert.ok(
    (binStat.mode & 0o111) !== 0,
    `Installed bin/wharfie must retain executable mode bits (got 0${(binStat.mode & 0o777).toString(8)}).`,
  );

  const binEnv = {
    ...isolatedEnv,
    PATH: `${path.dirname(process.execPath)}${path.delimiter}${isolatedEnv.PATH || ''}`,
  };

  // 1. --version via installed .bin/wharfie shebang and direct node launch
  const versionRes = runCheckedCommand(installedBinPath, ['--version'], {
    cwd: unrelatedWorkDir,
    env: binEnv,
    timeoutMs: 30_000,
  });
  assert.equal(
    versionRes.stderr,
    '',
    'wharfie --version stderr must be empty.',
  );
  assert.equal(
    versionRes.stdout.trim(),
    expectedVersion,
    'Installed bin --version must match package.json version.',
  );
  const directVersionRes = runCheckedCommand(
    process.execPath,
    [binSourcePath, '--version'],
    {
      cwd: unrelatedWorkDir,
      env: binEnv,
      timeoutMs: 30_000,
    },
  );
  assert.equal(directVersionRes.stderr, '');
  assert.equal(directVersionRes.stdout.trim(), expectedVersion);

  // 2. --help
  const helpRes = runCheckedCommand(installedBinPath, ['--help'], {
    cwd: unrelatedWorkDir,
    env: binEnv,
    timeoutMs: 30_000,
  });
  assert.equal(helpRes.stderr, '', 'wharfie --help stderr must be empty.');
  assert.match(helpRes.stdout, /Usage:\s+wharfie/u);
  assert.match(helpRes.stdout, /\bapp\b/u);
  assert.match(helpRes.stdout, /\bops\b/u);

  // 3. app manifest <consumerAppDir> --no-pretty
  const manifestRes = runCheckedCommand(
    installedBinPath,
    ['app', 'manifest', consumerAppDir, '--no-pretty'],
    {
      cwd: unrelatedWorkDir,
      env: binEnv,
      timeoutMs: 30_000,
    },
  );
  assert.equal(
    manifestRes.stderr,
    '',
    'wharfie app manifest stderr must be empty.',
  );
  assert.deepEqual(
    JSON.parse(manifestRes.stdout),
    expectedManifest,
    'Installed bin app manifest output must match expected canonical v4 manifest.',
  );

  // 4. app run greet --dir <consumerAppDir> --input ... --no-pretty
  const runRes = runCheckedCommand(
    installedBinPath,
    [
      'app',
      'run',
      'greet',
      '--dir',
      consumerAppDir,
      '--input',
      JSON.stringify({ name: 'installed-bin' }),
      '--no-pretty',
    ],
    {
      cwd: unrelatedWorkDir,
      env: binEnv,
      timeoutMs: 60_000,
    },
  );
  assert.equal(runRes.stderr, '', 'wharfie app run stderr must be empty.');
  const runOutput = JSON.parse(runRes.stdout);
  assert.equal(runOutput.greeting, 'Hello, installed-bin!');
  assert.equal(runOutput.wharfieWorkloadProgress.counts.completed, 1);

  // 5. No-arg invocation exits 1 with usage help
  const noArgs = spawnSync(installedBinPath, [], {
    cwd: unrelatedWorkDir,
    env: binEnv,
    encoding: 'utf8',
    timeout: 30_000,
    killSignal: 'SIGKILL',
  });
  if (noArgs.error) throw noArgs.error;
  assert.equal(noArgs.status, 1, 'wharfie with no args must exit with code 1.');
  assert.match(
    `${noArgs.stdout || ''}${noArgs.stderr || ''}`,
    /Usage:\s+wharfie/u,
  );

  // 6. Removed source deployment command fails closed with exact error
  const removedDeployment = spawnSync(
    installedBinPath,
    [
      'deployment',
      'inspect',
      FIXED_DEPLOYMENT_INSTANCE_ID,
      '--region',
      'us-east-1',
    ],
    {
      cwd: unrelatedWorkDir,
      env: binEnv,
      encoding: 'utf8',
      timeout: 30_000,
      killSignal: 'SIGKILL',
    },
  );
  if (removedDeployment.error) throw removedDeployment.error;
  assert.equal(
    removedDeployment.status,
    1,
    'Removed deployment command must exit with status 1.',
  );
  assert.equal(
    `${removedDeployment.stdout || ''}${removedDeployment.stderr || ''}`.trim(),
    "error: unknown command 'deployment'",
  );

  return {
    binModeOctal: `0${(binStat.mode & 0o777).toString(8)}`,
    version: versionRes.stdout.trim(),
    appManifestVerified: true,
    appRunGreeting: runOutput.greeting,
    noArgsExitCode: noArgs.status,
    removedDeploymentExitCode: removedDeployment.status,
  };
}

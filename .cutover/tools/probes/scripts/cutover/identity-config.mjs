import path from 'node:path';

export const RUNTIME_INPUT_FORMAT = 'wharfie-runtime-v1';
export const EXPECTED_COMPILER_ROOT_DEPTH = 3;
export const EXPECTED_PACKAGE_NAME = '@wharfie/wharfie';

/**
 * Single adaptation surface for path moves during cutover.
 *
 * Pre-cutover paths match the baseline layout (before M). After moving files
 * into domain roots, update the module paths and surviving documentation
 * exclusions here (or pass `--config <json>` to `scripts/cutover/identity.mjs`).
 *
 * Expected post-cutover adaptations from `docs/plans/agent-reorg-map.md`:
 * - compilerModule: 'src/packaging/revision/compile-application-revision.js'
 * - appLoaderModule: 'src/packaging/revision/load-app.js'
 * - revisionContractModule: 'src/contracts/application-revision.js'
 * - versionModule: 'src/host/version.js'
 * - excludedRuntimeDocPaths: ['src/README.md', 'src/cli/README.md']
 * - retiredRuntimeDocPaths: ['src/core/README.md']
 */
export const DEFAULT_IDENTITY_LAYOUT = Object.freeze({
  compilerModule: 'src/cli/app/compile-application-revision.js',
  appLoaderModule: 'src/cli/app/load-app.js',
  revisionContractModule: 'src/core/runtime/application-revision.js',
  versionModule: 'src/core/lib/version.js',
  excludedRuntimeDocPaths: Object.freeze([
    'src/README.md',
    'src/cli/README.md',
    'src/core/README.md',
  ]),
  retiredRuntimeDocPaths: Object.freeze([]),
  bytePerturbationTarget: 'src/app.js',
  renamePerturbationTarget: 'src/cli/output/basic.js',
  renamePerturbationDestination: 'src/cli/output/basic.cutover-rename-probe.js',
  nonExcludedRuntimeDocProbe: 'src/cli/cmds/README.md',
  agentCardInsideSrcProbe: 'src/cli/AGENTS.md',
  agentCardsOutsideSrc: Object.freeze([
    'AGENTS.md',
    'docs/agents/contracts.md',
  ]),
  extraExistingPrivateSubpaths: Object.freeze([
    'src/app.js',
    'src/cli/entry.js',
    'bin/wharfie',
    'wharfie.app.js',
  ]),
  extraRejectedPrivateSubpaths: Object.freeze([
    'src/core/runtime/aws-provider-module.js',
    'src/contracts/application-revision.js',
    'src/host/version.js',
    'src/packaging/revision/compile-application-revision.js',
    'examples/hello-world/app/wharfie.app.js',
  ]),
  publicSpecifiers: Object.freeze([
    '@wharfie/wharfie',
    '@wharfie/wharfie/app',
    '@wharfie/wharfie/single-node-deployment',
    '@wharfie/wharfie/package.json',
  ]),
  forbiddenRuntimePrefixes: Object.freeze([
    'apps/',
    'docs/',
    'llm/',
    'quarantine/',
    'scratch/',
    'scripts/',
    'test/',
  ]),
});

/**
 * @typedef IdentityLayout
 * @property {string} compilerModule - Revision compiler relative path.
 * @property {string} appLoaderModule - App loader relative path.
 * @property {string} revisionContractModule - Revision contract relative path.
 * @property {string} versionModule - Version helper relative path.
 * @property {string[]} excludedRuntimeDocPaths - Exact excluded runtime docs.
 * @property {string[]} retiredRuntimeDocPaths - Retired docs that must perturb if re-added.
 * @property {string} bytePerturbationTarget - Runtime JS file mutated by byte control.
 * @property {string} renamePerturbationTarget - Runtime JS file moved by rename control.
 * @property {string} renamePerturbationDestination - Destination path for rename control.
 * @property {string} nonExcludedRuntimeDocProbe - Non-excluded README inside src/.
 * @property {string} agentCardInsideSrcProbe - Agent card inside src/ negative control.
 * @property {string[]} agentCardsOutsideSrc - Agent cards outside src/ that must not perturb.
 * @property {string[]} extraExistingPrivateSubpaths - Always-present private subpaths.
 * @property {string[]} extraRejectedPrivateSubpaths - Extra private subpaths rejected by exports.
 * @property {string[]} publicSpecifiers - Public package specifiers.
 * @property {string[]} forbiddenRuntimePrefixes - Repository-only prefixes banned from runtime/pack.
 * @property {string[]} existingPrivateSubpaths - Existing private subpaths verified on disk.
 * @property {string[]} allRejectedPrivateSubpaths - All private subpaths rejected by exports.
 */

/**
 * Normalize and validate an identity proof layout configuration.
 * @param {Partial<Record<string, any>>} [overrides] - Optional path overrides.
 * @returns {Readonly<IdentityLayout>} - Frozen layout configuration.
 */
export function resolveIdentityLayout(overrides = {}) {
  /** @type {Record<string, any>} */
  const merged = {
    ...DEFAULT_IDENTITY_LAYOUT,
    ...overrides,
  };

  for (const key of [
    'compilerModule',
    'appLoaderModule',
    'revisionContractModule',
    'versionModule',
    'bytePerturbationTarget',
    'renamePerturbationTarget',
    'renamePerturbationDestination',
    'nonExcludedRuntimeDocProbe',
    'agentCardInsideSrcProbe',
  ]) {
    if (typeof merged[key] !== 'string' || merged[key].length === 0) {
      throw new TypeError(`identity layout.${key} must be a nonempty string.`);
    }
  }

  const excludedRuntimeDocPaths = /** @type {string[]} */ (
    Object.freeze([...new Set(merged.excludedRuntimeDocPaths)])
  );
  const retiredRuntimeDocPaths = /** @type {string[]} */ (
    Object.freeze([...new Set(merged.retiredRuntimeDocPaths)])
  );
  const agentCardsOutsideSrc = /** @type {string[]} */ (
    Object.freeze([...new Set(merged.agentCardsOutsideSrc)])
  );
  const existingPrivateSubpaths = /** @type {string[]} */ (
    Object.freeze([
      ...new Set([
        ...merged.extraExistingPrivateSubpaths,
        merged.compilerModule,
        merged.appLoaderModule,
        merged.revisionContractModule,
        merged.versionModule,
      ]),
    ])
  );
  const allRejectedPrivateSubpaths = /** @type {string[]} */ (
    Object.freeze([
      ...new Set([
        ...existingPrivateSubpaths,
        ...merged.extraRejectedPrivateSubpaths,
      ]),
    ])
  );

  return Object.freeze(
    /** @type {IdentityLayout} */ ({
      ...merged,
      excludedRuntimeDocPaths,
      retiredRuntimeDocPaths,
      agentCardsOutsideSrc,
      existingPrivateSubpaths,
      allRejectedPrivateSubpaths,
    }),
  );
}

/**
 * Verify that the configured compiler module sits at the expected directory
 * depth below the package root so `path.resolve(moduleDir, '../../..')`
 * continues to resolve the Wharfie package root.
 * @param {string} compilerRelativePath - POSIX package-relative path to the compiler module.
 * @param {number} [expectedDepth] - Expected parent-directory hops to package root.
 * @returns {number} - Verified directory depth.
 */
export function assertCompilerRootDepth(
  compilerRelativePath,
  expectedDepth = EXPECTED_COMPILER_ROOT_DEPTH,
) {
  const normalized = compilerRelativePath.split('\\').join('/');
  const dir = path.posix.dirname(normalized);
  const segments = dir === '.' ? [] : dir.split('/').filter(Boolean);
  if (segments.length !== expectedDepth) {
    throw new Error(
      `Compiler module '${compilerRelativePath}' has directory depth ${segments.length}, expected ${expectedDepth} so default runtime root resolution stays depth-${expectedDepth}.`,
    );
  }
  return segments.length;
}

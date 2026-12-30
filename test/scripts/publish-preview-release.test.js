// @ts-nocheck -- The stateful npm/GitHub command double intentionally models loose external JSON.
/* eslint-env jest */
/* eslint-disable jsdoc/require-jsdoc */

import { jest } from '@jest/globals';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';

import { auditPreviewCandidate } from '../../scripts/audit-preview-candidate.js';
import {
  assertFreshConsumerProductionAudit,
  loadPreviewReleaseCandidate,
  parsePreviewPublicationArgs,
  publishPreviewRelease,
  PREVIEW_GITHUB_VISIBILITY_TIMEOUT_MS,
  PREVIEW_NPM_VISIBILITY_TIMEOUT_MS,
} from '../../scripts/publish-preview-release.js';
import { recoverPreviewRelease } from '../../scripts/recover-preview-release.js';

const COMMIT = 'a'.repeat(40);
const VERSION = '0.0.20';
const TARGET = Object.freeze({
  nodeVersion: '24.13.1',
  platform: 'linux',
  architecture: 'x64',
  libc: 'glibc',
});
const REVISION_ID = `wrv1_${Buffer.alloc(32, 0x52).toString('base64url')}`;

function hash(contents, algorithm, encoding = 'hex') {
  return createHash(algorithm).update(contents).digest(encoding);
}

function makeCommandFailure(stderr) {
  const error = new Error(stderr);
  Object.assign(error, { stderr, stdout: '' });
  return error;
}

function makeNpmNotFoundFailure() {
  const error = new Error('npm view returned E404');
  Object.assign(error, {
    stdout: JSON.stringify({
      error: {
        code: 'E404',
        summary: 'No match found for version 0.0.20',
      },
    }),
    stderr: '',
  });
  return error;
}

function writeTarNumber(header, offset, length, value) {
  const text = `${value.toString(8).padStart(length - 1, '0')}\0`;
  header.write(text, offset, length, 'ascii');
}

function createTarEntry(name, contents) {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, 'utf8');
  writeTarNumber(header, 100, 8, 0o644);
  writeTarNumber(header, 108, 8, 0);
  writeTarNumber(header, 116, 8, 0);
  writeTarNumber(header, 124, 12, contents.length);
  writeTarNumber(header, 136, 12, 0);
  header.fill(0x20, 148, 156);
  header[156] = '0'.charCodeAt(0);
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  header.write(checksum.toString(8).padStart(6, '0'), 148, 6, 'ascii');
  header[154] = 0;
  header[155] = 0x20;
  const padding = Buffer.alloc((512 - (contents.length % 512)) % 512);
  return Buffer.concat([header, contents, padding]);
}

function createPackageTarball(metadata) {
  const packageJson = Buffer.from(`${JSON.stringify(metadata, null, 2)}\n`);
  return gzipSync(
    Buffer.concat([
      createTarEntry('package/package.json', packageJson),
      Buffer.alloc(1024),
    ]),
  );
}

function corePackageMetadata() {
  return {
    name: '@wharfie/wharfie',
    version: VERSION,
    private: false,
    repository: {
      type: 'git',
      url: 'git+https://github.com/wharfie/wharfie.git',
    },
    engines: { node: '>=24.13.1 <25' },
    peerDependencies: { '@wharfie/aws': VERSION },
    peerDependenciesMeta: { '@wharfie/aws': { optional: true } },
    publishConfig: {
      access: 'public',
      tag: 'preview-candidate',
      provenance: true,
    },
    scripts: { test: 'node --test' },
  };
}

function companionPackageMetadata() {
  return {
    name: '@wharfie/aws',
    version: VERSION,
    private: false,
    repository: {
      type: 'git',
      url: 'git+https://github.com/wharfie/wharfie.git',
      directory: 'packages/aws',
    },
    engines: { node: '>=24.13.1 <25' },
    peerDependencies: { '@wharfie/wharfie': VERSION },
    peerDependenciesMeta: { '@wharfie/wharfie': { optional: true } },
    publishConfig: { access: 'public' },
  };
}

function packLocalPackages(outputDir) {
  const command = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const stdout = execFileSync(
    command,
    [
      'pack',
      './',
      './packages/aws',
      '--offline',
      '--json',
      '--ignore-scripts',
      '--pack-destination',
      outputDir,
    ],
    {
      cwd: process.cwd(),
      env: { ...process.env, npm_config_cache: path.join(outputDir, 'cache') },
      encoding: 'utf8',
      maxBuffer: 20 * 1024 * 1024,
      timeout: 25_000,
    },
  );
  const results = JSON.parse(stdout);
  if (!Array.isArray(results) || results.length !== 2) {
    throw new Error('npm pack did not produce both local packages.');
  }
  const read = (name) => {
    const entry = results.find((item) => item.name === name);
    if (!entry) throw new Error(`npm pack did not produce ${name}.`);
    return readFileSync(path.join(outputDir, entry.filename));
  };
  return {
    coreTarball: read('@wharfie/wharfie'),
    companionTarball: read('@wharfie/aws'),
  };
}

function writeCandidate(options = {}) {
  const artifactDir = mkdtempSync(
    path.join(os.tmpdir(), 'wharfie-preview-publication-'),
  );
  const coreMetadata = corePackageMetadata();
  const companionMetadata = companionPackageMetadata();
  options.mutateCorePackage?.(coreMetadata);
  options.mutateCompanionPackage?.(companionMetadata);
  const standalone =
    options.standaloneBytes || Buffer.from('standalone preview bytes');
  const standaloneDigest = hash(standalone, 'sha256', 'base64url');
  const artifactId = `waf1_${standaloneDigest}`;
  const record = {
    schemaVersion: 1,
    kind: 'artifactRecord',
    artifactId,
    byteDigest: { algorithm: 'sha256', value: standaloneDigest },
    size: standalone.length,
    appId: 'wharfie',
    revisionId: REVISION_ID,
    target: { ...TARGET },
    targetId: 'node-v24.13.1-linux-x64-glibc',
    format: { kind: 'node-sea', version: 1 },
    provenance: { fixture: 'publisher-contract' },
  };
  options.mutateRecord?.(record);
  const names = {
    core: `wharfie-wharfie-${VERSION}.tgz`,
    companion: `wharfie-aws-${VERSION}.tgz`,
    standalone: `wharfie-v${VERSION}-linux-x64`,
    record: `wharfie-v${VERSION}-linux-x64.artifact.json`,
    ...options.names,
  };
  const files = new Map([
    [names.core, options.coreTarball || createPackageTarball(coreMetadata)],
    [names.standalone, standalone],
    [names.record, Buffer.from(`${JSON.stringify(record, null, 2)}\n`)],
  ]);
  if (options.companion !== false) {
    files.set(
      names.companion,
      options.companionTarball || createPackageTarball(companionMetadata),
    );
  }
  for (const [name, contents] of files) {
    writeFileSync(path.join(artifactDir, name), contents);
  }
  const tarball = files.get(names.core);
  const artifacts = [
    {
      fileName: names.core,
      integrity: `sha512-${hash(tarball, 'sha512', 'base64')}`,
      kind: 'npm-package',
      package: '@wharfie/wharfie',
      publication: 'npm-preview',
      npmShasum: hash(tarball, 'sha1'),
      sha256: hash(tarball, 'sha256'),
      size: tarball.length,
      version: VERSION,
    },
    {
      fileName: names.standalone,
      kind: 'standalone-cli',
      sha256: hash(files.get(names.standalone), 'sha256'),
      size: files.get(names.standalone).length,
      target: { ...TARGET },
      artifactId,
      revisionId: REVISION_ID,
    },
    {
      fileName: names.record,
      kind: 'artifact-record',
      sha256: hash(files.get(names.record), 'sha256'),
      size: files.get(names.record).length,
      artifactId,
    },
  ];
  if (options.companion !== false) {
    const companion = files.get(names.companion);
    artifacts.push({
      fileName: names.companion,
      integrity: `sha512-${hash(companion, 'sha512', 'base64')}`,
      kind: 'npm-companion-package',
      package: '@wharfie/aws',
      publication: 'github-release-only',
      npmShasum: hash(companion, 'sha1'),
      sha256: hash(companion, 'sha256'),
      size: companion.length,
      version: VERSION,
    });
  }
  const manifest = {
    schemaVersion: 1,
    kind: 'wharfie.preview-release',
    package: '@wharfie/wharfie',
    version: VERSION,
    tag: `v${VERSION}`,
    source: {
      repository: 'https://github.com/wharfie/wharfie',
      commit: COMMIT,
    },
    artifacts,
  };
  options.mutateManifest?.(manifest);
  const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
  writeFileSync(path.join(artifactDir, 'preview-release.json'), manifestBytes);
  const checksums = [
    ...artifacts.map((artifact) => ({
      name: artifact.fileName,
      sha256: artifact.sha256,
    })),
    {
      name: 'preview-release.json',
      sha256: hash(manifestBytes, 'sha256'),
    },
  ]
    .sort((left, right) => left.name.localeCompare(right.name))
    .map((entry) => `${entry.sha256}  ${entry.name}`)
    .join('\n');
  writeFileSync(path.join(artifactDir, 'SHA256SUMS'), `${checksums}\n`);
  return artifactDir;
}

function remoteAsset(local) {
  return {
    name: local.name,
    state: 'uploaded',
    size: statSync(local.filePath).size,
    digest: `sha256:${hash(readFileSync(local.filePath), 'sha256')}`,
  };
}

function matchingRelease(candidate, options = {}) {
  const assetNames =
    options.assetNames || candidate.assets.map(({ name }) => name);
  return {
    tag_name: candidate.manifest.tag,
    name: candidate.title,
    body: candidate.notes,
    draft: options.draft ?? true,
    prerelease: true,
    assets: candidate.assets
      .filter((asset) => assetNames.includes(asset.name))
      .map((asset) => remoteAsset(asset)),
  };
}

function matchingNpmVersion(candidate) {
  return {
    name: candidate.manifest.package,
    version: candidate.manifest.version,
    dist: {
      integrity: candidate.npmArtifact.integrity,
      shasum: candidate.npmArtifact.npmShasum,
      attestations: {
        url: `https://registry.npmjs.org/-/npm/v1/attestations/${encodeURIComponent(candidate.manifest.package)}@${candidate.manifest.version}`,
        provenance: {
          predicateType: 'https://slsa.dev/provenance/v1',
        },
      },
    },
  };
}

function packReportArgs(candidate, overrides = {}) {
  const { fileName, integrity, npmShasum, size, version } =
    candidate.npmArtifact;
  const report = path.join(candidate.artifactDir, 'core-pack.json');
  const entry = {
    name: candidate.manifest.package,
    filename: fileName,
    integrity,
    shasum: npmShasum,
    size,
    version,
    ...overrides,
  };
  writeFileSync(report, JSON.stringify([entry]));
  return ['--pack-report', report];
}

function consumerAuditReport(severity, dependenciesOverrides = {}) {
  return {
    auditReportVersion: 2,
    vulnerabilities: severity ? { example: { severity } } : {},
    metadata: {
      dependencies: {
        prod: 2,
        dev: 0,
        optional: 0,
        peer: 0,
        peerOptional: 0,
        total: 1,
        ...dependenciesOverrides,
      },
      vulnerabilities: {
        info: 0,
        low: 0,
        moderate: 0,
        high: 0,
        critical: 0,
        total: severity ? 1 : 0,
        ...(severity ? { [severity]: 1 } : {}),
      },
    },
  };
}

function createFakeCommands(candidate, initial = {}) {
  const initialNpmVersion = initial.npmVersion || null;
  const state = {
    release: initial.release || null,
    npmVersion: initialNpmVersion,
    tags: { ...(initial.tags || {}) },
    previewTagOutput: initial.previewTagOutput,
    quarantineTagOutput: initial.quarantineTagOutput,
    versions:
      initial.versions !== undefined
        ? [...initial.versions]
        : initialNpmVersion
          ? [candidate.manifest.version]
          : ['0.0.14'],
    calls: [],
    failCreateAfterMutation: initial.failCreateAfterMutation === true,
    failUploadAfterMutation: initial.failUploadAfterMutation,
    failPublishAfterMutation: initial.failPublishAfterMutation === true,
    failEditAfterMutation: initial.failEditAfterMutation === true,
    npmViewFailure: initial.npmViewFailure,
    tagCommit: initial.tagCommit || COMMIT,
    masterCommit: initial.masterCommit || 'd'.repeat(40),
    manifestOnMaster: initial.manifestOnMaster !== false,
    fetchedTagCommit: null,
    fetchedMasterCommit: null,
    fetchedManifestOnMaster: true,
    moveTagAfterPublish: initial.moveTagAfterPublish === true,
    moveTagAfterFinalAssetUpload: initial.moveTagAfterFinalAssetUpload === true,
    moveMasterAfterPublish: initial.moveMasterAfterPublish === true,
    moveMasterAfterFinalAssetUpload:
      initial.moveMasterAfterFinalAssetUpload === true,
    authorityFetchCount: 0,
    failAuthorityFetchAt: initial.failAuthorityFetchAt,
    exposeReleaseOnGuardFailure: initial.exposeReleaseOnGuardFailure === true,
    npmViewCount: 0,
    finalizeReleaseOnNpmViewNumber: initial.finalizeReleaseOnNpmViewNumber,
    removeAssetOnNpmViewNumber: initial.removeAssetOnNpmViewNumber,
    finalizeReleaseAfterPublish: initial.finalizeReleaseAfterPublish === true,
  };

  async function runCommand(command, args, options = {}) {
    state.calls.push({ command, args: [...args], options });
    if (command === 'npm' && args[0] === 'install') {
      state.consumerTarballPath = args.at(-1);
      if (initial.consumerInstallFailure) throw initial.consumerInstallFailure;
      const resolved =
        initial.consumerResolved ??
        `file:${path.relative(
          realpathSync(options.cwd),
          realpathSync(state.consumerTarballPath),
        )}`;
      const root = {
        dependencies: { [candidate.manifest.package]: resolved },
        ...initial.consumerRootExtra,
      };
      const core = {
        resolved,
        version: candidate.manifest.version,
        integrity: candidate.npmArtifact.integrity,
        ...initial.consumerCandidateExtra,
      };
      const packages = {
        '': root,
        [`node_modules/${candidate.manifest.package}`]: core,
        ...initial.extraConsumerPackages,
      };
      initial.mutateConsumerLock?.({ packages, root, core });
      writeFileSync(
        path.join(options.cwd, 'package-lock.json'),
        JSON.stringify({
          lockfileVersion: initial.consumerLockfileVersion ?? 3,
          packages,
        }),
      );
      return { stdout: '', stderr: '' };
    }
    if (command === 'npm' && args[0] === 'audit') {
      if (initial.consumerAuditFailure) throw initial.consumerAuditFailure;
      return {
        stdout:
          initial.consumerAuditOutput ?? JSON.stringify(consumerAuditReport()),
        stderr: '',
      };
    }
    if (command === 'git' && args[0] === 'fetch') {
      state.authorityFetchCount += 1;
      if (state.authorityFetchCount === state.failAuthorityFetchAt) {
        if (state.exposeReleaseOnGuardFailure) {
          state.release = matchingRelease(candidate);
        }
        throw makeCommandFailure('canonical authority unavailable');
      }
      state.fetchedTagCommit = state.tagCommit;
      state.fetchedMasterCommit = state.masterCommit;
      state.fetchedManifestOnMaster = state.manifestOnMaster;
      return { stdout: '', stderr: '' };
    }
    if (command === 'git' && args[0] === 'rev-parse') {
      const ref = args.at(-1);
      return {
        stdout: `${ref.includes('/tag') ? state.fetchedTagCommit : state.fetchedMasterCommit}\n`,
        stderr: '',
      };
    }
    if (command === 'git' && args[0] === 'merge-base') {
      if (!state.fetchedManifestOnMaster) {
        throw makeCommandFailure('not an ancestor');
      }
      return { stdout: '', stderr: '' };
    }
    if (command === 'gh' && args[0] === 'api') {
      return {
        stdout: JSON.stringify([state.release ? [state.release] : []]),
        stderr: '',
      };
    }

    if (command === 'gh' && args[1] === 'create') {
      state.release = matchingRelease(candidate, { assetNames: [] });
      if (state.failCreateAfterMutation) {
        state.failCreateAfterMutation = false;
        throw makeCommandFailure('create response lost');
      }
      return { stdout: 'created\n', stderr: '' };
    }
    if (command === 'gh' && args[1] === 'upload') {
      const filePath = args[3];
      const local = candidate.assets.find(
        (asset) => asset.name === path.basename(filePath),
      );
      expect(hash(readFileSync(filePath), 'sha256')).toBe(local.sha256);
      state.release.assets.push(remoteAsset({ ...local, filePath }));
      if (
        state.moveTagAfterFinalAssetUpload &&
        state.release.assets.length === candidate.assets.length
      ) {
        state.tagCommit = 'c'.repeat(40);
      }
      if (
        state.moveMasterAfterFinalAssetUpload &&
        state.release.assets.length === candidate.assets.length
      ) {
        state.masterCommit = 'e'.repeat(40);
        state.manifestOnMaster = false;
      }
      if (state.failUploadAfterMutation === local.name) {
        state.failUploadAfterMutation = undefined;
        throw makeCommandFailure('upload response lost');
      }
      return { stdout: '', stderr: '' };
    }
    if (command === 'gh' && args[1] === 'edit') {
      state.release.draft = false;
      if (state.failEditAfterMutation) {
        state.failEditAfterMutation = false;
        throw makeCommandFailure('edit response lost');
      }
      return { stdout: '', stderr: '' };
    }
    if (command === 'npm' && args[0] === 'view') {
      state.npmViewCount += 1;
      if (state.npmViewCount === state.finalizeReleaseOnNpmViewNumber) {
        state.release.draft = false;
      }
      if (state.npmViewCount === state.removeAssetOnNpmViewNumber) {
        state.release.assets.pop();
      }
      if (args[2]?.startsWith('dist-tags.')) {
        const tag = args[2].slice('dist-tags.'.length);
        const output =
          tag === 'preview'
            ? state.previewTagOutput
            : state.quarantineTagOutput;
        return {
          stdout:
            output !== undefined
              ? output
              : JSON.stringify(state.tags[tag] ?? null),
          stderr: '',
        };
      }
      if (args[2] === 'versions') {
        // Match npm view: absent packages are E404 and one version is unwrapped.
        if (state.versions.length === 0) throw makeNpmNotFoundFailure();
        return {
          stdout: JSON.stringify(
            state.versions.length === 1 ? state.versions[0] : state.versions,
          ),
          stderr: '',
        };
      }
      if (state.npmViewFailure) throw state.npmViewFailure;
      if (!state.npmVersion) {
        throw makeNpmNotFoundFailure();
      }
      return { stdout: JSON.stringify(state.npmVersion), stderr: '' };
    }

    if (command === 'npm' && args[0] === 'publish') {
      state.npmVersion = matchingNpmVersion(candidate);
      state.tags['preview-candidate'] = candidate.manifest.version;
      state.quarantineTagOutput = undefined;
      if (!state.versions.includes(candidate.manifest.version)) {
        state.versions.push(candidate.manifest.version);
      }
      if (state.moveTagAfterPublish) state.tagCommit = 'c'.repeat(40);
      if (state.moveMasterAfterPublish) {
        state.masterCommit = 'e'.repeat(40);
        state.manifestOnMaster = false;
      }
      if (state.finalizeReleaseAfterPublish) state.release.draft = false;
      if (state.failPublishAfterMutation) {
        state.failPublishAfterMutation = false;
        throw makeCommandFailure('publish response lost');
      }
      return { stdout: '+ @wharfie/wharfie@0.0.20\n', stderr: '' };
    }
    throw new Error(`Unexpected command: ${command} ${args.join(' ')}`);
  }

  return { state, runCommand };
}

function mutationCalls(state) {
  return state.calls.filter(
    ({ command, args }) =>
      (command === 'npm' && args[0] === 'publish') ||
      (command === 'gh' && args[0] === 'release'),
  );
}

function delayedVisibilityDependencies(fake, settings = {}) {
  let clock = 0;
  let createdAt = null;
  let publishedAt = null;
  const observations = [];
  const waits = [];
  return {
    observations,
    waits,
    get clock() {
      return clock;
    },
    authorize: async () => {},
    expectedCommit: COMMIT,
    visibilityNow: () => clock,
    visibilityWait: async (milliseconds) => {
      waits.push({ milliseconds, at: clock, createdAt, publishedAt });
      clock += milliseconds;
    },
    runCommand: async (command, args, options = {}) => {
      const create = command === 'gh' && args[1] === 'create';
      const publish = command === 'npm' && args[0] === 'publish';
      let result;
      try {
        result = await fake.runCommand(command, args, options);
      } finally {
        if (create) createdAt = clock;
        if (publish) publishedAt = clock;
      }
      if (
        options.timeoutMs !== undefined &&
        !(command === 'npm' && ['install', 'audit'].includes(args[0]))
      ) {
        observations.push({
          command,
          args,
          timeoutMs: options.timeoutMs,
          at: clock,
        });
        if (settings.commandElapsedMs) {
          clock += Math.min(settings.commandElapsedMs, options.timeoutMs);
          if (settings.commandElapsedMs >= options.timeoutMs)
            throw makeCommandFailure('visibility command timed out');
        }
      }
      if (
        command === 'gh' &&
        args[0] === 'api' &&
        createdAt !== null &&
        clock - createdAt < (settings.githubDelayMs ?? 0)
      )
        return { stdout: '[[]]', stderr: '' };
      if (
        command === 'npm' &&
        args[0] === 'view' &&
        publishedAt !== null &&
        clock - publishedAt < (settings.npmDelayMs ?? 0)
      ) {
        if (args[2] === 'versions')
          return {
            stdout: JSON.stringify(
              fake.state.versions.filter((value) => value !== VERSION),
            ),
            stderr: '',
          };
        if (args[2] === 'dist-tags.preview-candidate')
          return { stdout: 'null', stderr: '' };
        if (!args[2]?.startsWith('dist-tags.')) throw makeNpmNotFoundFailure();
      }
      return result;
    },
  };
}

function lagNpmRead(dependencies, lagging, stale, count = 1) {
  const run = dependencies.runCommand;
  let remaining = count;
  dependencies.runCommand = async (command, args, options) => {
    const value = await run(command, args, options);
    if (
      remaining === 0 ||
      command !== 'npm' ||
      args[0] !== 'view' ||
      !options?.timeoutMs
    )
      return value;
    // Tag and list reads can also select pkg@version. Only the exact-version
    // read has no field between its selector and --json.
    const read = args[2] === '--json' ? 'version' : args[2];
    if (read !== lagging) return value;
    remaining -= 1;
    if (stale === 'E404') throw makeNpmNotFoundFailure();
    return { stdout: stale, stderr: '' };
  };
}

describe('preview publication reconciliation', () => {
  /** @type {string[]} */
  const roots = [];

  afterEach(() => {
    for (const root of roots.splice(0)) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  async function fixture() {
    const artifactDir = writeCandidate();
    roots.push(artifactDir);
    const candidate = await loadPreviewReleaseCandidate(artifactDir, {
      expectedCommit: COMMIT,
    });
    return { artifactDir, candidate };
  }

  function publicationDependencies(fake) {
    return {
      authorize: async () => {},
      expectedCommit: COMMIT,
      runCommand: fake.runCommand,
    };
  }

  function invokePublication(mode, artifactDir, dependencies) {
    if (mode !== 'recovery') {
      return publishPreviewRelease({ artifactDir, [mode]: true }, dependencies);
    }
    return recoverPreviewRelease(
      { artifactDir, tag: `v${VERSION}`, expectedCommit: COMMIT },
      {
        env: {
          WHARFIE_PREVIEW_PUBLISH: '1',
          WHARFIE_PREVIEW_PUBLISH_ENABLED: 'true',
          GITHUB_ACTIONS: 'true',
          GITHUB_EVENT_NAME: 'workflow_dispatch',
          GITHUB_REPOSITORY: 'wharfie/wharfie',
          GITHUB_REF: 'refs/heads/master',
          GITHUB_REF_TYPE: 'branch',
          GITHUB_REF_NAME: 'master',
          GITHUB_SHA: 'b'.repeat(40),
          GITHUB_WORKFLOW_SHA: 'b'.repeat(40),
          GITHUB_WORKFLOW_REF:
            'wharfie/wharfie/.github/workflows/recover-preview-release.yml@refs/heads/master',
        },
        publish: (options, recoveryDependencies) =>
          publishPreviewRelease(options, {
            ...dependencies,
            ...recoveryDependencies,
          }),
      },
    );
  }

  it('audits just the packed core without publication authority and rechecks before publishing', async () => {
    const { artifactDir, candidate } = await fixture();
    const argv = packReportArgs(candidate);
    const early = createFakeCommands(candidate, {
      consumerAuditOutput: JSON.stringify(consumerAuditReport('low')),
    });
    await expect(auditPreviewCandidate(argv, early.runCommand)).resolves.toBe(
      candidate.npmArtifact.integrity,
    );
    const { calls } = early.state;
    expect(calls.map(({ command, args }) => [command, args[0]])).toEqual([
      ['npm', 'install'],
      ['npm', 'audit'],
    ]);
    expect(calls[0].args.filter((arg) => arg.endsWith('.tgz'))).toEqual([
      path.join(artifactDir, candidate.npmArtifact.fileName),
    ]);
    expect(calls[0].args).toEqual(
      expect.arrayContaining([
        '--workspaces=false',
        '--omit=dev',
        '--ignore-scripts',
        '--package-lock=true',
        '--offline=false',
      ]),
    );
    expect(calls[1].args).toEqual(
      expect.arrayContaining([
        '--workspaces=false',
        '--omit=dev',
        '--audit-level=moderate',
        '--json',
        '--package-lock=true',
        '--offline=false',
      ]),
    );
    expect(calls[0].options.cwd).toBe(calls[1].options.cwd);
    expect(existsSync(calls[0].options.cwd)).toBe(false);

    // Only tarballs are handed off. A later advisory must still block release.
    rmSync(argv[1]);
    const later = createFakeCommands(candidate, {
      consumerAuditOutput: JSON.stringify(consumerAuditReport('moderate')),
    });
    await expect(
      publishPreviewRelease(
        { artifactDir, deferFinalize: true },
        publicationDependencies(later),
      ),
    ).rejects.toThrow('Preview publication blocked');
    expect(later.state.calls[0].options.cwd).not.toBe(calls[0].options.cwd);
    expect(mutationCalls(later.state)).toEqual([]);
  });

  it('accepts realistic transitive prod and optional dependencies with below-threshold findings', async () => {
    const { candidate } = await fixture();
    const report = {
      auditReportVersion: 2,
      vulnerabilities: {
        depA: {
          severity: 'info',
          via: [{ severity: 'info', source: 1 }],
        },
        depB: {
          severity: 'low',
          via: ['depA', { severity: 'low', source: 2 }],
        },
      },
      metadata: {
        dependencies: {
          prod: 3,
          dev: 0,
          optional: 1,
          peer: 0,
          peerOptional: 0,
          total: 3,
        },
        vulnerabilities: {
          info: 1,
          low: 1,
          moderate: 0,
          high: 0,
          critical: 0,
          total: 2,
        },
      },
    };
    const fake = createFakeCommands(candidate, {
      consumerCandidateExtra: {
        dependencies: { semver: '^7.8.6' },
      },
      extraConsumerPackages: {
        'node_modules/semver': {
          version: '7.8.6',
          resolved: 'https://registry.npmjs.org/semver/-/semver-7.8.6.tgz',
        },
        'node_modules/@esbuild/linux-x64': {
          version: '0.25.1',
          optional: true,
          resolved:
            'https://registry.npmjs.org/@esbuild/linux-x64/-/linux-x64-0.25.1.tgz',
        },
      },
      consumerAuditOutput: JSON.stringify(report),
    });
    await expect(
      auditPreviewCandidate(packReportArgs(candidate), fake.runCommand),
    ).resolves.toBe(candidate.npmArtifact.integrity);

    // Also allow root-excluded prod counts if a future npm stops counting root.
    const rootExcluded = createFakeCommands(candidate, {
      consumerCandidateExtra: {
        dependencies: { semver: '^7.8.6' },
      },
      extraConsumerPackages: {
        'node_modules/semver': {
          version: '7.8.6',
          resolved: 'https://registry.npmjs.org/semver/-/semver-7.8.6.tgz',
        },
        'node_modules/@esbuild/linux-x64': {
          version: '0.25.1',
          optional: true,
          resolved:
            'https://registry.npmjs.org/@esbuild/linux-x64/-/linux-x64-0.25.1.tgz',
        },
      },
      consumerAuditOutput: JSON.stringify({
        ...report,
        metadata: {
          ...report.metadata,
          dependencies: { ...report.metadata.dependencies, prod: 2 },
        },
      }),
    });
    await expect(
      auditPreviewCandidate(packReportArgs(candidate), rootExcluded.runCommand),
    ).resolves.toBe(candidate.npmArtifact.integrity);
  });

  it.each([
    { name: '@wharfie/aws' },
    { version: '0.0.0' },
    { filename: `../wharfie-wharfie-${VERSION}.tgz` },
    { size: 0 },
    { size: -1 },
    { size: 1.5 },
    { size: '123' },
    { integrity: undefined },
    { integrity: 'sha256-not-sha512' },
    { integrity: `sha512-${Buffer.alloc(64).toString('base64')}` },
    { shasum: 'not-a-sha1' },
    { shasum: '0'.repeat(40) },
  ])(
    'refuses mismatched npm pack metadata before install: %j',
    async (override) => {
      const { candidate } = await fixture();
      const fake = createFakeCommands(candidate);
      await expect(
        auditPreviewCandidate(
          packReportArgs(candidate, override),
          fake.runCommand,
        ),
      ).rejects.toThrow(/npm pack/u);
      expect(fake.state.calls).toEqual([]);
    },
  );

  it('refuses invalid CLI usage, malformed pack reports, and symlinks before install', async () => {
    const { artifactDir, candidate } = await fixture();
    const fake = createFakeCommands(candidate);

    for (const badArgv of [
      [],
      ['--pack-report'],
      ['--pack-report', ''],
      ['--other', '/tmp/report.json'],
      ['--pack-report', '/tmp/report.json', '--extra'],
      ['--pack-report', '/tmp/bad\0report.json'],
    ]) {
      await expect(
        auditPreviewCandidate(badArgv, fake.runCommand),
      ).rejects.toThrow(/Usage: audit-preview-candidate\.js/u);
    }

    const reportPath = path.join(artifactDir, 'bad-report.json');
    for (const raw of [
      '',
      '{not-json',
      '{}',
      JSON.stringify({ error: { code: 'EPERM' } }),
      '[]',
      '[null]',
    ]) {
      writeFileSync(reportPath, raw);
      await expect(
        auditPreviewCandidate(['--pack-report', reportPath], fake.runCommand),
      ).rejects.toThrow(/npm pack/u);
    }

    const validArgs = packReportArgs(candidate);
    const symlinkReport = path.join(artifactDir, 'symlink-report.json');
    symlinkSync(validArgs[1], symlinkReport);
    await expect(
      auditPreviewCandidate(['--pack-report', symlinkReport], fake.runCommand),
    ).rejects.toThrow(/regular npm pack JSON report/u);

    const symlinkDir = mkdtempSync(
      path.join(os.tmpdir(), 'wharfie-symlink-tarball-'),
    );
    roots.push(symlinkDir);
    const linkedTarball = path.join(symlinkDir, candidate.npmArtifact.fileName);
    symlinkSync(
      path.join(artifactDir, candidate.npmArtifact.fileName),
      linkedTarball,
    );
    const linkedReport = path.join(symlinkDir, 'core-pack.json');
    writeFileSync(linkedReport, readFileSync(validArgs[1]));
    await expect(
      auditPreviewCandidate(['--pack-report', linkedReport], fake.runCommand),
    ).rejects.toThrow(/regular core tarball/u);

    expect(fake.state.calls).toEqual([]);
  });

  it('validates direct assertFreshConsumerProductionAudit preconditions before running npm', async () => {
    const { artifactDir, candidate } = await fixture();
    const tarball = path.join(artifactDir, candidate.npmArtifact.fileName);
    const fake = createFakeCommands(candidate);

    await expect(
      assertFreshConsumerProductionAudit(
        'relative/wharfie.tgz',
        candidate.npmArtifact.integrity,
        fake.runCommand,
      ),
    ).rejects.toThrow(/absolute path/u);
    await expect(
      assertFreshConsumerProductionAudit(tarball, undefined, fake.runCommand),
    ).rejects.toThrow(/canonical SHA-512/u);
    await expect(
      assertFreshConsumerProductionAudit(
        tarball,
        'sha256-deadbeef',
        fake.runCommand,
      ),
    ).rejects.toThrow(/canonical SHA-512/u);
    expect(fake.state.calls).toEqual([]);
  });

  it('refuses to hand off a same-size or symlink replacement after audit', async () => {
    const { artifactDir, candidate } = await fixture();
    const fake = createFakeCommands(candidate);
    await expect(
      auditPreviewCandidate(
        packReportArgs(candidate),
        async (command, args, options) => {
          const result = await fake.runCommand(command, args, options);
          if (args[0] === 'audit') {
            writeFileSync(
              fake.state.consumerTarballPath,
              Buffer.alloc(candidate.npmArtifact.size),
            );
          }
          return result;
        },
      ),
    ).rejects.toThrow('does not match npm pack integrity');

    const second = await fixture();
    const backup = path.join(artifactDir, 'exact-copy.tgz');
    writeFileSync(
      backup,
      readFileSync(
        path.join(second.artifactDir, second.candidate.npmArtifact.fileName),
      ),
    );
    const fakeLink = createFakeCommands(second.candidate);
    await expect(
      auditPreviewCandidate(
        packReportArgs(second.candidate),
        async (command, args, options) => {
          const result = await fakeLink.runCommand(command, args, options);
          if (args[0] === 'audit') {
            rmSync(fakeLink.state.consumerTarballPath);
            symlinkSync(backup, fakeLink.state.consumerTarballPath);
          }
          return result;
        },
      ),
    ).rejects.toThrow(/regular core tarball/u);
  });

  it('executes both CLI entry points even when invoked through a symlinked directory path', () => {
    const linkRoot = mkdtempSync(path.join(os.tmpdir(), 'wharfie-cli-link-'));
    roots.push(linkRoot);
    const repoLink = path.join(linkRoot, 'repo');
    symlinkSync(process.cwd(), repoLink);

    for (const [script, expectedError] of [
      [
        'scripts/audit-preview-candidate.js',
        /Usage: audit-preview-candidate\.js/u,
      ],
      [
        'scripts/publish-preview-release.js',
        /requires exactly one of --defer-finalize or --finalize-only/u,
      ],
    ]) {
      const result = spawnSync(
        process.execPath,
        [path.join(repoLink, script)],
        {
          encoding: 'utf8',
          timeout: 15_000,
        },
      );
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(expectedError);
    }
  });

  it('rejects a lockfile file: resolution pointing to a different existing tarball even with matching integrity', async () => {
    const { artifactDir, candidate } = await fixture();
    const duplicate = path.join(artifactDir, 'other-copy.tgz');
    writeFileSync(
      duplicate,
      readFileSync(path.join(artifactDir, candidate.npmArtifact.fileName)),
    );
    const fake = createFakeCommands(candidate, {
      consumerResolved: `file:${duplicate}`,
    });
    await expect(
      auditPreviewCandidate(packReportArgs(candidate), fake.runCommand),
    ).rejects.toThrow('Preview publication blocked');
    expect(fake.state.calls.map(({ args }) => args[0])).toEqual(['install']);
  });

  it('runs audit-preview-candidate.js without any root node_modules install', () => {
    const isolated = mkdtempSync(
      path.join(os.tmpdir(), 'wharfie-no-root-install-'),
    );
    roots.push(isolated);
    mkdirSync(path.join(isolated, 'scripts'));
    for (const relative of [
      'package.json',
      'scripts/audit-preview-candidate.js',
      'scripts/publish-preview-release.js',
      'scripts/assert-preview-publish.js',
    ]) {
      writeFileSync(
        path.join(isolated, relative),
        readFileSync(path.join(process.cwd(), relative)),
      );
    }
    expect(existsSync(path.join(isolated, 'node_modules'))).toBe(false);
    const result = spawnSync(
      process.execPath,
      [path.join(isolated, 'scripts', 'audit-preview-candidate.js')],
      { cwd: isolated, encoding: 'utf8', timeout: 15_000 },
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/Usage: audit-preview-candidate\.js/u);
  });

  it('binds real npm pack JSON and real npm install lock across a symlinked temp root of different depth', async () => {
    const workspace = mkdtempSync(
      path.join(os.tmpdir(), 'wharfie-real-pack-audit-'),
    );
    roots.push(workspace);
    const pkgDir = path.join(workspace, 'pkg');
    const packDir = path.join(workspace, 'pack');
    const deepTmp = path.join(workspace, 'a', 'b', 'c', 'd');
    const shortLink = path.join(workspace, 'short-tmp');
    mkdirSync(pkgDir);
    mkdirSync(packDir);
    mkdirSync(deepTmp, { recursive: true });
    symlinkSync(deepTmp, shortLink);
    writeFileSync(
      path.join(pkgDir, 'package.json'),
      JSON.stringify(corePackageMetadata()),
    );
    const packStdout = execFileSync(
      process.platform === 'win32' ? 'npm.cmd' : 'npm',
      ['pack', '--ignore-scripts', '--json', '--pack-destination', packDir],
      {
        cwd: pkgDir,
        env: {
          ...process.env,
          npm_config_cache: path.join(workspace, 'cache'),
        },
        encoding: 'utf8',
        timeout: 30_000,
      },
    );
    const reportPath = path.join(packDir, 'core-pack.json');
    writeFileSync(reportPath, packStdout);
    const [packed] = JSON.parse(packStdout);

    const temporaryDirectory = jest
      .spyOn(os, 'tmpdir')
      .mockReturnValue(shortLink);
    try {
      await expect(
        auditPreviewCandidate(
          ['--pack-report', reportPath],
          async (command, args, options) => {
            const stdout = execFileSync(
              command === 'npm' && process.platform === 'win32'
                ? 'npm.cmd'
                : command,
              [...args, '--offline'],
              {
                cwd: options.cwd,
                env: options.env,
                encoding: 'utf8',
                timeout: 30_000,
              },
            );
            return { stdout, stderr: '' };
          },
        ),
      ).resolves.toBe(packed.integrity);
    } finally {
      temporaryDirectory.mockRestore();
    }
  }, 30_000);

  it.each(['deferFinalize', 'finalizeOnly', 'recovery'])(
    'blocks %s before every mutation when the fresh consumer audit fails',
    async (mode) => {
      const { artifactDir, candidate } = await fixture();
      const failure = Object.assign(new Error('19 moderate vulnerabilities'), {
        code: 1,
        stdout: JSON.stringify({
          metadata: { vulnerabilities: { moderate: 19 } },
        }),
      });
      const fake = createFakeCommands(candidate, {
        release: matchingRelease(candidate),
        npmVersion: matchingNpmVersion(candidate),
        tags: { preview: VERSION },
        consumerAuditFailure: failure,
      });
      await expect(
        invokePublication(mode, artifactDir, publicationDependencies(fake)),
      ).rejects.toMatchObject({
        message: expect.stringContaining('Preview publication blocked'),
        cause: failure,
      });
      expect(mutationCalls(fake.state)).toEqual([]);
      expect(fake.state.calls.map(({ args }) => args[0])).toEqual([
        'install',
        'audit',
      ]);
      expect(existsSync(fake.state.calls[0].options.cwd)).toBe(false);
      expect(existsSync(path.dirname(fake.state.consumerTarballPath))).toBe(
        false,
      );
    },
  );

  it.each(['deferFinalize', 'finalizeOnly', 'recovery'])(
    'allows %s only after a fresh consumer audit passes',
    async (mode) => {
      const { artifactDir, candidate } = await fixture();
      const fake = createFakeCommands(
        candidate,
        mode === 'deferFinalize'
          ? {}
          : {
              release: matchingRelease(candidate),
              npmVersion: matchingNpmVersion(candidate),
              tags: { preview: VERSION },
            },
      );
      await expect(
        invokePublication(mode, artifactDir, publicationDependencies(fake)),
      ).resolves.toMatchObject({
        published: true,
        finalized: mode !== 'deferFinalize',
      });
      expect(fake.state.calls.slice(0, 2).map(({ args }) => args[0])).toEqual([
        'install',
        'audit',
      ]);
      expect(mutationCalls(fake.state).length).toBeGreaterThan(0);
      expect(existsSync(path.dirname(fake.state.consumerTarballPath))).toBe(
        false,
      );
    },
  );

  it.each([
    ['another version', ({ core }) => (core.version = '0.0.0')],
    ['other bytes', ({ core }) => (core.integrity = 'sha512-wrong-candidate')],
    [
      'a registry copy',
      ({ core }) =>
        (core.resolved = `https://registry.npmjs.org/@wharfie/wharfie/-/wharfie-${VERSION}.tgz`),
    ],
    [
      'a registry range',
      ({ root, core }) => {
        root.dependencies['@wharfie/wharfie'] = VERSION;
        core.resolved = VERSION;
      },
    ],
    ['a dev-only core', ({ core }) => (core.dev = true)],
    ['a linked core', ({ core }) => (core.link = true)],
    [
      'another root dependency',
      ({ root }) => (root.dependencies.example = '1.0.0'),
    ],
    [
      'the AWS companion',
      ({ packages }) =>
        (packages['node_modules/@wharfie/aws'] = { version: VERSION }),
    ],
  ])('refuses to audit a consumer with %s', async (_, mutateConsumerLock) => {
    const { candidate } = await fixture();
    const fake = createFakeCommands(candidate, { mutateConsumerLock });
    await expect(
      auditPreviewCandidate(packReportArgs(candidate), fake.runCommand),
    ).rejects.toMatchObject({
      cause: { message: expect.stringMatching(/Fresh consumer lock/u) },
    });
    expect(fake.state.calls.map(({ args }) => args[0])).toEqual(['install']);
    expect(existsSync(fake.state.calls[0].options.cwd)).toBe(false);
  });

  it.each([
    { consumerInstallFailure: new Error('registry unavailable') },
    { consumerLockfileVersion: 2 },
    { consumerResolved: 'file:' },
    { consumerResolved: 'file:../wrong-tarball.tgz' },
    { consumerRootExtra: { overrides: { tar: '8.1.12' } } },
    { consumerRootExtra: { devDependencies: { jest: '30.0.0' } } },
    { consumerRootExtra: { workspaces: ['packages/*'] } },
    { consumerCandidateExtra: { optional: true } },
    { consumerCandidateExtra: { peer: true } },
    { consumerCandidateExtra: { extraneous: true } },
    { consumerCandidateExtra: { name: '@other/pkg' } },
    { consumerCandidateExtra: { dependencies: { 'missing-dep': '^1.0.0' } } },
    {
      extraConsumerPackages: {
        'node_modules/@wharfie/wharfie/node_modules/@wharfie/aws': {
          version: VERSION,
        },
      },
    },
    {
      extraConsumerPackages: {
        'node_modules/aliased-aws': {
          name: '@wharfie/aws',
          version: VERSION,
          resolved: 'https://registry.npmjs.org/@wharfie/aws/-/aws-0.0.20.tgz',
        },
      },
    },
    {
      extraConsumerPackages: {
        'packages/aws': { name: '@wharfie/aws', version: VERSION },
      },
    },
    {
      extraConsumerPackages: {
        'node_modules/leaked-dev': {
          version: '1.0.0',
          dev: true,
          resolved:
            'https://registry.npmjs.org/leaked-dev/-/leaked-dev-1.0.0.tgz',
        },
      },
    },
    {
      extraConsumerPackages: {
        'node_modules/evil-dep': {
          version: '1.0.0',
          resolved: 'https://untrusted.invalid/evil-dep-1.0.0.tgz',
        },
      },
    },
    {
      extraConsumerPackages: {
        'node_modules/semver': {
          version: '7.8.6',
          resolved: 'https://registry.npmjs.org/semver/-/semver-7.8.6.tgz',
        },
      },
      // Lock has 2 packages, but audit report only accounted for 1.
      consumerAuditOutput: JSON.stringify(consumerAuditReport()),
    },
    {
      consumerAuditFailure: Object.assign(new Error('audit failed'), {
        stdout: JSON.stringify(consumerAuditReport()),
      }),
    },
    { consumerAuditOutput: 'not json' },
    { consumerAuditOutput: '{}' },
    ...[
      { ...consumerAuditReport(), error: { code: 'EAUDIT' } },
      { ...consumerAuditReport(), auditReportVersion: 1 },
      { ...consumerAuditReport(), vulnerabilities: undefined },
      // Empty-tree npm 11.12.0 report (prod: 1 counts root, total: 0 skips registry!).
      consumerAuditReport(undefined, { prod: 1, total: 0 }),
      {
        ...consumerAuditReport(),
        metadata: {
          dependencies: { prod: 1 },
          vulnerabilities: consumerAuditReport().metadata.vulnerabilities,
        },
      },
      consumerAuditReport(undefined, { dev: 1 }),
      {
        ...consumerAuditReport(),
        metadata: {
          dependencies: consumerAuditReport().metadata.dependencies,
          vulnerabilities: {
            ...consumerAuditReport().metadata.vulnerabilities,
            total: 19,
          },
        },
      },
      {
        ...consumerAuditReport(),
        vulnerabilities: { hidden: { severity: 'high' } },
      },
      {
        ...consumerAuditReport(),
        vulnerabilities: { uncounted: { severity: 'high' } },
        metadata: {
          ...consumerAuditReport().metadata,
          vulnerabilities: {
            ...consumerAuditReport().metadata.vulnerabilities,
            total: 1,
          },
        },
      },
      {
        ...consumerAuditReport('low'),
        vulnerabilities: { hidden: { severity: 'critical' } },
      },
      {
        ...consumerAuditReport('low'),
        vulnerabilities: {
          example: { severity: 'low', via: [{ severity: 'high' }] },
        },
      },
      consumerAuditReport(undefined, { prod: 0 }),
      consumerAuditReport('moderate'),
      consumerAuditReport('high'),
      consumerAuditReport('critical'),
    ].map((report) => ({ consumerAuditOutput: JSON.stringify(report) })),
  ])('fails closed on an unsuccessful consumer check: %j', async (fault) => {
    const { artifactDir, candidate } = await fixture();
    const fake = createFakeCommands(candidate, fault);
    await expect(
      publishPreviewRelease(
        { artifactDir, deferFinalize: true },
        publicationDependencies(fake),
      ),
    ).rejects.toThrow('Preview publication blocked');
    expect(mutationCalls(fake.state)).toEqual([]);
    expect(existsSync(fake.state.calls[0].options.cwd)).toBe(false);
    expect(existsSync(path.dirname(fake.state.consumerTarballPath))).toBe(
      false,
    );

    const early = createFakeCommands(candidate, fault);
    await expect(
      auditPreviewCandidate(packReportArgs(candidate), early.runCommand),
    ).rejects.toThrow('Preview publication blocked');
    expect(mutationCalls(early.state)).toEqual([]);
    expect(existsSync(early.state.calls[0].options.cwd)).toBe(false);
  });

  it('publishes the retained audited bytes when the source tarball changes after audit', async () => {
    const { artifactDir, candidate } = await fixture();
    const fake = createFakeCommands(candidate);
    const source = path.join(artifactDir, candidate.npmArtifact.fileName);
    const original = readFileSync(source);
    const replacement = createPackageTarball({
      ...corePackageMetadata(),
      description: 'changed after audit',
    });
    let published = false;
    await expect(
      publishPreviewRelease(
        { artifactDir, deferFinalize: true },
        {
          ...publicationDependencies(fake),
          runCommand: async (command, args, options) => {
            if (command === 'npm' && args[0] === 'publish') {
              expect(args[1]).toBe(fake.state.consumerTarballPath);
              expect(args[1]).not.toBe(source);
              expect(readFileSync(args[1])).toEqual(original);
              expect(
                `sha512-${hash(readFileSync(args[1]), 'sha512', 'base64')}`,
              ).toBe(candidate.npmArtifact.integrity);
              published = true;
            }
            const result = await fake.runCommand(command, args, options);
            if (command === 'npm' && args[0] === 'audit')
              writeFileSync(source, replacement);
            return result;
          },
        },
      ),
    ).resolves.toMatchObject({ published: true });
    expect(published).toBe(true);
    const coreUpload = fake.state.calls.find(
      ({ command, args }) =>
        command === 'gh' &&
        args[1] === 'upload' &&
        path.basename(args[3]) === candidate.npmArtifact.fileName,
    );
    expect(coreUpload.args[3]).toBe(fake.state.consumerTarballPath);
    expect(readFileSync(source)).toEqual(replacement);
    expect(existsSync(path.dirname(fake.state.consumerTarballPath))).toBe(
      false,
    );
  });

  it('rejects a source change before staging before any install or remote action', async () => {
    const { artifactDir, candidate } = await fixture();
    const fake = createFakeCommands(candidate);
    await expect(
      publishPreviewRelease(
        { artifactDir, deferFinalize: true },
        {
          ...publicationDependencies(fake),
          authorize: async () => {
            writeFileSync(
              path.join(artifactDir, candidate.npmArtifact.fileName),
              createPackageTarball({
                ...corePackageMetadata(),
                description: 'changed before staging',
              }),
            );
          },
        },
      ),
    ).rejects.toThrow('Retained npm candidate does not match');
    expect(fake.state.calls).toEqual([]);
  });

  it.each(['deferFinalize', 'finalizeOnly', 'recovery'])(
    'removes retained bytes after a later %s failure without relabeling it as an audit failure',
    async (mode) => {
      const { artifactDir, candidate } = await fixture();
      const failure = new Error('registry preflight unavailable');
      const fake = createFakeCommands(candidate, { npmViewFailure: failure });
      await expect(
        invokePublication(mode, artifactDir, publicationDependencies(fake)),
      ).rejects.toBe(failure);
      expect(existsSync(path.dirname(fake.state.consumerTarballPath))).toBe(
        false,
      );
      expect(mutationCalls(fake.state)).toEqual([]);
    },
  );

  it('audits only the exact core tarball without inherited npm configuration or overrides', async () => {
    const { artifactDir, candidate } = await fixture();
    const fake = createFakeCommands(candidate);
    const injected = {
      NPM_CONFIG_AUDIT_LEVEL: 'critical',
      npm_config_omit: 'prod',
      npm_config_registry: 'https://untrusted.invalid',
      npm_config_userconfig: '/untrusted/npmrc',
      NODE_OPTIONS: '--require=/untrusted/hook.js',
      NPM_TOKEN: 'must-not-reach-the-consumer',
    };
    const previous = Object.fromEntries(
      Object.keys(injected).map((key) => [key, process.env[key]]),
    );
    Object.assign(process.env, injected);
    try {
      await publishPreviewRelease(
        { artifactDir, deferFinalize: true },
        {
          ...publicationDependencies(fake),
          runCommand: async (command, args, options) => {
            if (command === 'npm' && ['install', 'audit'].includes(args[0])) {
              expect(options.env.NODE_OPTIONS).toBeUndefined();
              expect(options.env.NPM_TOKEN).toBeUndefined();
              expect(options.env.NPM_CONFIG_AUDIT_LEVEL).toBeUndefined();
              expect(options.env.npm_config_omit).toBeUndefined();
              expect(options.env.npm_config_registry).toBe(
                'https://registry.npmjs.org',
              );
              expect(
                readFileSync(options.env.npm_config_userconfig, 'utf8'),
              ).toBe('');
              expect(
                readFileSync(options.env.npm_config_globalconfig, 'utf8'),
              ).toBe('');
              expect(
                JSON.parse(
                  readFileSync(path.join(options.cwd, 'package.json'), 'utf8'),
                ),
              ).toEqual({
                name: 'wharfie-release-audit',
                private: true,
              });
              if (args[0] === 'install') {
                expect(
                  existsSync(path.join(options.cwd, 'package-lock.json')),
                ).toBe(false);
                const tarballs = args.filter((arg) => arg.endsWith('.tgz'));
                expect(tarballs).toHaveLength(1);
                expect(tarballs[0]).not.toBe(
                  path.join(artifactDir, candidate.npmArtifact.fileName),
                );
                expect(
                  hash(readFileSync(tarballs[0]), 'sha512', 'base64'),
                ).toBe(candidate.npmArtifact.integrity.slice('sha512-'.length));
                expect(statSync(tarballs[0]).mode & 0o777).toBe(0o400);
                expect(statSync(path.dirname(tarballs[0])).mode & 0o777).toBe(
                  0o700,
                );
                expect(args).toEqual(
                  expect.arrayContaining(['--ignore-scripts', '--omit=dev']),
                );
              } else {
                expect(args).toEqual(
                  expect.arrayContaining([
                    '--omit=dev',
                    '--audit-level=moderate',
                  ]),
                );
              }
            }
            return fake.runCommand(command, args, options);
          },
        },
      );
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('keeps a real npm install and audit selection outside an ambient ancestor workspace', async () => {
    const { artifactDir, candidate } = await fixture();
    const fake = createFakeCommands(candidate);
    const parent = mkdtempSync(path.join(os.tmpdir(), 'wharfie-audit-parent-'));
    roots.push(parent);
    const scratch = path.join(parent, 'scratch');
    mkdirSync(scratch);
    const parentFiles = {
      'package.json': JSON.stringify({
        name: 'ambient-workspace',
        private: true,
        workspaces: ['scratch/*'],
        overrides: { '@wharfie/wharfie': '0.0.0' },
      }),
      'package-lock.json': JSON.stringify({
        name: 'ambient-workspace',
        lockfileVersion: 3,
        packages: { '': { name: 'ambient-workspace' } },
      }),
      '.npmrc': 'audit-level=critical\n',
    };
    for (const [name, bytes] of Object.entries(parentFiles)) {
      writeFileSync(path.join(parent, name), bytes);
    }
    const previousTmpdir = process.env.TMPDIR;
    process.env.TMPDIR = scratch;
    // Node's builtin reads the real process environment outside Jest's sandbox.
    const temporaryDirectory = jest
      .spyOn(os, 'tmpdir')
      .mockReturnValue(scratch);
    try {
      await publishPreviewRelease(
        { artifactDir, deferFinalize: true },
        {
          ...publicationDependencies(fake),
          runCommand: async (command, args, options) => {
            if (command === 'npm' && ['install', 'audit'].includes(args[0])) {
              expect(path.dirname(options.cwd)).toBe(scratch);
              expect(args).toContain('--workspaces=false');
              const selection = args.filter(
                (arg) => arg === '--workspaces=false',
              );
              const execution = {
                cwd: options.cwd,
                env: options.env,
                encoding: 'utf8',
                timeout: 30_000,
              };
              const prefix = execFileSync(
                'npm',
                ['prefix', ...selection],
                execution,
              ).trim();
              expect(realpathSync(prefix)).toBe(realpathSync(options.cwd));
              expect(
                execFileSync(
                  'npm',
                  ['config', 'get', 'audit-level', ...selection],
                  execution,
                ).trim(),
              ).toBe('null');
              if (args[0] === 'install') {
                const stdout = execFileSync(
                  'npm',
                  [...args, '--offline'],
                  execution,
                );
                fake.state.calls.push({ command, args: [...args], options });
                const lock = JSON.parse(
                  readFileSync(
                    path.join(options.cwd, 'package-lock.json'),
                    'utf8',
                  ),
                );
                expect(
                  lock.packages['node_modules/@wharfie/wharfie'].integrity,
                ).toBe(candidate.npmArtifact.integrity);
                return { stdout, stderr: '' };
              }
            }
            return fake.runCommand(command, args, options);
          },
        },
      );
      for (const [name, bytes] of Object.entries(parentFiles)) {
        expect(readFileSync(path.join(parent, name), 'utf8')).toBe(bytes);
      }
      expect(existsSync(path.join(parent, 'node_modules'))).toBe(false);
    } finally {
      temporaryDirectory.mockRestore();
      if (previousTmpdir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previousTmpdir;
    }
  }, 30_000);

  it('parses only the bounded artifact-directory option', () => {
    expect(() => parsePreviewPublicationArgs([])).toThrow(/exactly one/u);
    expect(() =>
      parsePreviewPublicationArgs(['--artifact-dir', '/tmp/release']),
    ).toThrow(/exactly one/u);
    expect(
      parsePreviewPublicationArgs([
        '--artifact-dir',
        '/tmp/release',
        '--defer-finalize',
      ]),
    ).toEqual({ artifactDir: '/tmp/release', deferFinalize: true });
    expect(parsePreviewPublicationArgs(['--finalize-only'])).toEqual({
      finalizeOnly: true,
    });
    expect(() => parsePreviewPublicationArgs(['--publish'])).toThrow(
      /Unknown preview publication option/u,
    );
    expect(() =>
      parsePreviewPublicationArgs(['--defer-finalize', '--finalize-only']),
    ).toThrow(/exactly one/u);
  });

  it('validates the exact four versioned artifacts and both package archives', async () => {
    const artifactDir = writeCandidate();
    roots.push(artifactDir);

    await expect(
      loadPreviewReleaseCandidate(artifactDir, { expectedCommit: COMMIT }),
    ).resolves.toMatchObject({ npmArtifact: { package: '@wharfie/wharfie' } });
    const candidate = await loadPreviewReleaseCandidate(artifactDir, {
      expectedCommit: COMMIT,
    });
    expect(candidate.manifest.artifacts.map(({ kind }) => kind).sort()).toEqual(
      [
        'artifact-record',
        'npm-companion-package',
        'npm-package',
        'standalone-cli',
      ],
    );
    expect(candidate.assets).toHaveLength(6);
  });

  // This integration case launches npm and compresses the full workspace.
  // Bound the subprocess inside the test budget, including time for cleanup.
  it('accepts the real npm pack archive format for both workspace packages', async () => {
    const outputDir = mkdtempSync(
      path.join(os.tmpdir(), 'wharfie-publisher-real-pack-'),
    );
    roots.push(outputDir);
    const artifactDir = writeCandidate(packLocalPackages(outputDir));
    roots.push(artifactDir);

    await expect(
      loadPreviewReleaseCandidate(artifactDir, { expectedCommit: COMMIT }),
    ).resolves.toMatchObject({ npmArtifact: { package: '@wharfie/wharfie' } });
  }, 30_000);

  it('rejects a release candidate without the AWS companion handoff', async () => {
    const artifactDir = writeCandidate({ companion: false });
    roots.push(artifactDir);

    await expect(
      loadPreviewReleaseCandidate(artifactDir, { expectedCommit: COMMIT }),
    ).rejects.toThrow('must contain one npm companion package');
  });

  it('rejects unknown or duplicate kinds and non-versioned filenames', async () => {
    const cases = [
      {
        options: {
          mutateManifest(manifest) {
            manifest.artifacts[2].kind = 'mystery-artifact';
          },
        },
        error: /Unknown preview artifact kind/u,
      },
      {
        options: {
          mutateManifest(manifest) {
            manifest.artifacts[2].kind = 'standalone-cli';
          },
        },
        error: /Duplicate preview artifact kind/u,
      },
      {
        options: { names: { core: 'wharfie-wharfie.tgz' } },
        error: /filename must be exactly wharfie-wharfie-0\.0\.20\.tgz/u,
      },
    ];
    for (const testCase of cases) {
      const artifactDir = writeCandidate(testCase.options);
      roots.push(artifactDir);
      await expect(
        loadPreviewReleaseCandidate(artifactDir, { expectedCommit: COMMIT }),
      ).rejects.toThrow(testCase.error);
    }
  });

  it('rejects noncanonical identities, target drift, and record-to-byte drift', async () => {
    const cases = [
      {
        options: {
          mutateManifest(manifest) {
            manifest.artifacts.find(
              ({ kind }) => kind === 'standalone-cli',
            ).revisionId = 'wrv1_not-canonical';
          },
        },
        error: /canonical wrv1_/u,
      },
      {
        options: {
          mutateManifest(manifest) {
            manifest.artifacts.find(
              ({ kind }) => kind === 'standalone-cli',
            ).target.architecture = 'arm64';
          },
        },
        error: /standalone target does not match/u,
      },
      {
        options: {
          mutateRecord(record) {
            record.size += 1;
          },
        },
        error: /record does not match the exact standalone bytes/u,
      },
      {
        options: {
          mutateRecord(record) {
            record.target.architecture = 'arm64';
          },
        },
        error: /record does not match the exact standalone bytes/u,
      },
    ];
    for (const testCase of cases) {
      const artifactDir = writeCandidate(testCase.options);
      roots.push(artifactDir);
      await expect(
        loadPreviewReleaseCandidate(artifactDir, { expectedCommit: COMMIT }),
      ).rejects.toThrow(testCase.error);
    }
  });

  it('rejects matching outer hashes when packed package identity is wrong', async () => {
    const artifactDir = writeCandidate({
      mutateCorePackage(metadata) {
        metadata.name = '@attacker/not-wharfie';
      },
    });
    roots.push(artifactDir);
    let authorized = false;
    let commandCalled = false;
    const authorize = async () => {
      authorized = true;
    };
    const runCommand = async () => {
      commandCalled = true;
      throw new Error('remote command must remain unreachable');
    };

    await expect(
      publishPreviewRelease(
        { artifactDir, deferFinalize: true },
        { authorize, expectedCommit: COMMIT, runCommand },
      ),
    ).rejects.toThrow(/core package must have the exact public name/u);
    expect(authorized).toBe(false);
    expect(commandCalled).toBe(false);
  });

  it('rejects lifecycle hooks in either packed package before publication', async () => {
    const cases = [
      {
        mutateCorePackage(metadata) {
          metadata.scripts.preinstall = 'node steal-secrets.js';
        },
      },
      {
        mutateCompanionPackage(metadata) {
          metadata.scripts = { prepublishOnly: 'node mutate-release.js' };
        },
      },
    ];
    for (const options of cases) {
      const artifactDir = writeCandidate(options);
      roots.push(artifactDir);
      await expect(
        loadPreviewReleaseCandidate(artifactDir, { expectedCommit: COMMIT }),
      ).rejects.toThrow(/must not contain npm lifecycle hook/u);
    }
  });

  it('rejects packed repository, engine, private, and peer asymmetry', async () => {
    const cases = [
      (metadata) => delete metadata.private,
      (metadata) => (metadata.engines.node = '>=20'),
      (metadata) => (metadata.repository.directory = 'packages/not-aws'),
      (metadata) => (metadata.peerDependencies['@wharfie/wharfie'] = '^0.0.20'),
    ];
    for (const mutateCompanionPackage of cases) {
      const artifactDir = writeCandidate({ mutateCompanionPackage });
      roots.push(artifactDir);
      await expect(
        loadPreviewReleaseCandidate(artifactDir, { expectedCommit: COMMIT }),
      ).rejects.toThrow(/Preview AWS companion|package contract/u);
    }
  });

  it('requires exactly one programmatic publication mode', async () => {
    const { artifactDir, candidate } = await fixture();
    const fake = createFakeCommands(candidate);
    const dependencies = publicationDependencies(fake);

    await expect(
      publishPreviewRelease({ artifactDir }, dependencies),
    ).rejects.toThrow(/exactly one/u);
    await expect(
      publishPreviewRelease(
        { artifactDir, deferFinalize: true, finalizeOnly: true },
        dependencies,
      ),
    ).rejects.toThrow(/exactly one/u);
    await expect(
      publishPreviewRelease(
        { artifactDir, deferFinalize: true, finalizeOnly: 'yes' },
        dependencies,
      ),
    ).rejects.toThrow(/must be a boolean/u);
    expect(fake.state.calls).toEqual([]);
  });

  it.each([false, true])(
    'recovers pair publication and requires both promotions, core already published=%s',
    async (corePublished) => {
      const artifactDir = writeCandidate({
        mutateManifest(manifest) {
          const companion = manifest.artifacts.find(
            (entry) => entry.package === '@wharfie/aws',
          );
          companion.publication = 'npm-preview';
        },
      });
      roots.push(artifactDir);
      const candidate = await loadPreviewReleaseCandidate(artifactDir, {
        expectedCommit: COMMIT,
      });
      const aws = candidate.manifest.artifacts.find(
        (entry) => entry.package === '@wharfie/aws',
      );
      const core = createFakeCommands(
        candidate,
        corePublished
          ? {
              release: matchingRelease(candidate),
              npmVersion: matchingNpmVersion(candidate),
              tags: { 'preview-candidate': VERSION },
            }
          : {},
      );
      // The companion has never been published, so its first release is also
      // its only version.
      const companion = createFakeCommands(
        {
          ...candidate,
          manifest: { ...candidate.manifest, package: aws.package },
          npmArtifact: aws,
        },
        { versions: [] },
      );
      const publishedDigests = [];
      const dependencies = {
        ...publicationDependencies(core),
        async runCommand(command, args, options) {
          if (
            command === 'npm' &&
            ((args[0] === 'view' && args[1].startsWith('@wharfie/aws')) ||
              (args[0] === 'publish' && args[1].endsWith(aws.fileName)))
          ) {
            // There is no latest selector for the first quarantined version.
            if (
              args[0] === 'view' &&
              args[1] === aws.package &&
              companion.state.npmVersion
            ) {
              throw makeNpmNotFoundFailure();
            }
            if (args[0] === 'publish') {
              publishedDigests.push(hash(readFileSync(args[1]), 'sha256'));
              if (corePublished) delete core.state.tags['preview-candidate'];
            }
            return await companion.runCommand(command, args, options);
          }
          return await core.runCommand(command, args, options);
        },
      };
      const publish = () =>
        publishPreviewRelease(
          { artifactDir, deferFinalize: true },
          dependencies,
        );
      const finalize = () =>
        publishPreviewRelease(
          { artifactDir, finalizeOnly: true },
          dependencies,
        );
      const env = jest.replaceProperty(process, 'env', { ...process.env });
      try {
        delete process.env.WHARFIE_AWS_NPM_TAG;
        await expect(publish()).rejects.toThrow(/AWS npm release tag/u);
        expect(mutationCalls(core.state)).toHaveLength(0);
        expect(mutationCalls(companion.state)).toHaveLength(0);
        process.env.WHARFIE_AWS_NPM_TAG = candidate.manifest.tag;
        companion.state.tags['preview-candidate'] = VERSION;
        await expect(publish()).rejects.toThrow(/quarantine selects/u);
        expect(mutationCalls(core.state)).toHaveLength(0);
        expect(mutationCalls(companion.state)).toHaveLength(0);
        delete companion.state.tags['preview-candidate'];
        companion.state.failPublishAfterMutation = true;
        if (corePublished) {
          await expect(publish()).rejects.toThrow(/only from .*quarantine/u);
          expect(core.state.release.draft).toBe(true);
          core.state.tags['preview-candidate'] = VERSION;
        } else {
          await publish();
        }
        await publish();
        const calls = mutationCalls(companion.state);
        expect(calls).toHaveLength(1);
        expect(calls[0].args).toContain('--tag=preview-candidate');
        expect(calls[0].args).toContain('--provenance');
        expect(path.dirname(calls[0].args[1])).not.toBe(artifactDir);
        expect(publishedDigests).toEqual([aws.sha256]);
        expect(companion.state.versions).toEqual([VERSION]);
        expect(
          mutationCalls(core.state).filter(({ args }) => args[0] === 'publish'),
        ).toHaveLength(corePublished ? 0 : 1);
        expect(core.state.release.draft).toBe(true);
        delete process.env.WHARFIE_AWS_NPM_TAG;
        core.state.tags.preview = VERSION;
        await expect(finalize()).rejects.toThrow(/manually promoted/u);
        await expect(
          invokePublication('recovery', artifactDir, dependencies),
        ).rejects.toThrow(/manually promoted/u);
        expect(core.state.release.draft).toBe(true);
        companion.state.tags.preview = VERSION;
        await expect(finalize()).resolves.toMatchObject({ finalized: true });
      } finally {
        env.restore();
      }
    },
  );

  it.each(['empty', 'e404'])(
    'enforces companion monotonicity and allows newer paired releases without a latest dist-tag (%s)',
    async (bareBehavior) => {
      const artifactDir = writeCandidate({
        mutateManifest(manifest) {
          const companion = manifest.artifacts.find(
            (entry) => entry.package === '@wharfie/aws',
          );
          companion.publication = 'npm-preview';
        },
      });
      roots.push(artifactDir);
      const candidate = await loadPreviewReleaseCandidate(artifactDir, {
        expectedCommit: COMMIT,
      });
      const aws = candidate.manifest.artifacts.find(
        (entry) => entry.package === '@wharfie/aws',
      );
      const core = createFakeCommands(candidate);
      const companion = createFakeCommands(
        {
          ...candidate,
          manifest: { ...candidate.manifest, package: aws.package },
          npmArtifact: aws,
        },
        { versions: ['999.0.0'], tags: { preview: '999.0.0' } },
      );
      const dependencies = {
        ...publicationDependencies(core),
        async runCommand(command, args, options) {
          if (
            command === 'npm' &&
            ((args[0] === 'view' && args[1].startsWith('@wharfie/aws')) ||
              (args[0] === 'publish' && args[1].endsWith(aws.fileName)))
          ) {
            if (args[0] === 'view') {
              const spec = args[1];
              if (spec === aws.package) {
                if (bareBehavior === 'e404') throw makeNpmNotFoundFailure();
                return { stdout: '', stderr: '' };
              }
              const selector = spec.slice(aws.package.length + 1);
              const resolved = companion.state.tags[selector] ?? selector;
              if (!companion.state.versions.includes(resolved)) {
                throw makeNpmNotFoundFailure();
              }
            }
            return await companion.runCommand(command, args, options);
          }
          return await core.runCommand(command, args, options);
        },
      };
      const publish = () =>
        publishPreviewRelease(
          { artifactDir, deferFinalize: true },
          dependencies,
        );
      const env = jest.replaceProperty(process, 'env', {
        ...process.env,
        WHARFIE_AWS_NPM_TAG: candidate.manifest.tag,
      });
      try {
        await expect(publish()).rejects.toThrow(
          /strictly newer than current preview dist-tag/u,
        );
        expect(mutationCalls(core.state)).toHaveLength(0);
        expect(mutationCalls(companion.state)).toHaveLength(0);

        companion.state.tags = { 'preview-candidate': '999.0.0' };
        await expect(publish()).rejects.toThrow(
          /strictly newer than maximum published version/u,
        );
        expect(mutationCalls(core.state)).toHaveLength(0);
        expect(mutationCalls(companion.state)).toHaveLength(0);

        if (bareBehavior === 'empty') {
          companion.state.tags = {};
          await expect(publish()).rejects.toThrow(/valid JSON/u);
          expect(mutationCalls(core.state)).toHaveLength(0);
          expect(mutationCalls(companion.state)).toHaveLength(0);
        }

        companion.state.versions = ['0.0.18'];
        companion.state.tags = {
          preview: '0.0.18',
          'preview-candidate': '0.0.18',
        };
        await expect(publish()).resolves.toMatchObject({
          published: true,
          finalized: false,
        });
        expect(companion.state.versions).toEqual(['0.0.18', VERSION]);
        expect(mutationCalls(companion.state)).toHaveLength(1);
      } finally {
        env.restore();
      }
    },
  );

  it('publishes phase one only to preview-candidate and guards every mutation from canonical Git state', async () => {
    const { artifactDir, candidate } = await fixture();
    const fake = createFakeCommands(candidate);

    await expect(
      publishPreviewRelease(
        { artifactDir, deferFinalize: true },
        publicationDependencies(fake),
      ),
    ).resolves.toEqual({
      tag: 'v0.0.20',
      version: '0.0.20',
      published: true,
      finalized: false,
    });
    expect(fake.state.release.draft).toBe(true);
    expect(fake.state.release.assets).toHaveLength(candidate.assets.length);
    expect(fake.state.tags['preview-candidate']).toBe(VERSION);
    expect(fake.state.tags.preview).toBeUndefined();

    const npmCalls = fake.state.calls.filter(
      ({ command }) => command === 'npm',
    );
    expect(
      npmCalls.every(({ args }) =>
        args.includes('--registry=https://registry.npmjs.org'),
      ),
    ).toBe(true);
    const publish = npmCalls.find(({ args }) => args[0] === 'publish');
    const installedTarball = npmCalls
      .find(({ args }) => args[0] === 'install')
      .args.at(-1);
    expect(publish.args).toEqual([
      'publish',
      installedTarball,
      '--access=public',
      '--tag=preview-candidate',
      '--provenance',
      '--ignore-scripts',
      '--registry=https://registry.npmjs.org',
    ]);
    expect(
      fake.state.calls.some(
        ({ command, args }) => command === 'gh' && args[1] === 'edit',
      ),
    ).toBe(false);
    expect(npmCalls.some(({ args }) => args[0] === 'dist-tag')).toBe(false);

    const mutationIndexes = fake.state.calls
      .map((call, index) => ({ ...call, index }))
      .filter(
        ({ command, args }) =>
          (command === 'npm' && args[0] === 'publish') ||
          (command === 'gh' && args[0] === 'release'),
      )
      .map(({ index }) => index);
    let previousMutation = -1;
    for (const mutationIndex of mutationIndexes) {
      const guardWindow = fake.state.calls.slice(
        previousMutation + 1,
        mutationIndex,
      );
      const guard = guardWindow.find(
        ({ command, args }) => command === 'git' && args[0] === 'fetch',
      );
      expect(guard.args).toEqual([
        'fetch',
        '--no-tags',
        '--force',
        '--no-write-fetch-head',
        'https://github.com/wharfie/wharfie.git',
        '+refs/tags/v0.0.20:refs/wharfie-preview-authority/tag',
        '+refs/heads/master:refs/wharfie-preview-authority/master',
      ]);
      expect(
        guardWindow.find(
          ({ command, args }) => command === 'git' && args[0] === 'merge-base',
        ).args,
      ).toEqual(['merge-base', '--is-ancestor', COMMIT, 'd'.repeat(40)]);
      previousMutation = mutationIndex;
    }
    expect(
      fake.state.calls
        .filter(({ command }) => command === 'git')
        .some(({ args }) => args.includes('origin')),
    ).toBe(false);
  });

  it('finalizes only after manual preview promotion and recovers a lost edit response', async () => {
    const { artifactDir, candidate } = await fixture();
    const fake = createFakeCommands(candidate);
    await publishPreviewRelease(
      { artifactDir, deferFinalize: true },
      publicationDependencies(fake),
    );
    fake.state.tags.preview = candidate.manifest.version;
    fake.state.failEditAfterMutation = true;
    const beforeFinalize = fake.state.calls.length;

    await expect(
      publishPreviewRelease(
        { artifactDir, finalizeOnly: true },
        publicationDependencies(fake),
      ),
    ).resolves.toMatchObject({ published: true, finalized: true });
    expect(
      mutationCalls({ calls: fake.state.calls.slice(beforeFinalize) }),
    ).toEqual([
      expect.objectContaining({
        command: 'gh',
        args: expect.arrayContaining(['edit']),
      }),
    ]);
    expect(fake.state.release.draft).toBe(false);
    expect(
      fake.state.calls.filter(
        ({ command, args }) => command === 'gh' && args[1] === 'edit',
      ),
    ).toHaveLength(1);
    expect(
      fake.state.calls.some(
        ({ command, args }) => command === 'npm' && args[0] === 'dist-tag',
      ),
    ).toBe(false);
    expect(
      fake.state.calls
        .filter(({ command, args }) => command === 'gh' && args[0] === 'api')
        .every(
          ({ args }) =>
            args.includes('--hostname') && args.includes('github.com'),
        ),
    ).toBe(true);
    expect(
      mutationCalls(fake.state)
        .filter(({ command }) => command === 'gh')
        .every(({ args }) => args.includes('github.com/wharfie/wharfie')),
    ).toBe(true);
  });

  it.each([
    [{ 'preview-candidate': VERSION }],
    [{ preview: VERSION }],
    [{ 'preview-candidate': VERSION, preview: VERSION }],
  ])(
    'recovers exact phase-one state selected by quarantine or preview (%j)',
    async (tags) => {
      const { artifactDir, candidate } = await fixture();
      const fake = createFakeCommands(candidate, {
        release: matchingRelease(candidate),
        npmVersion: matchingNpmVersion(candidate),
        tags,
      });

      await expect(
        publishPreviewRelease(
          { artifactDir, deferFinalize: true },
          publicationDependencies(fake),
        ),
      ).resolves.toMatchObject({ published: true });
      expect(mutationCalls(fake.state)).toEqual([]);
    },
  );

  it('fails closed unless finalize-only observes exact npm, reviewed promotion, and assets', async () => {
    const { artifactDir, candidate } = await fixture();
    const missingNpm = createFakeCommands(candidate, {
      release: matchingRelease(candidate),
      tags: { preview: VERSION },
    });
    await expect(
      publishPreviewRelease(
        { artifactDir, finalizeOnly: true },
        publicationDependencies(missingNpm),
      ),
    ).rejects.toThrow(/requires existing npm/u);
    expect(mutationCalls(missingNpm.state)).toEqual([]);

    const unreviewed = createFakeCommands(candidate, {
      release: matchingRelease(candidate),
      npmVersion: matchingNpmVersion(candidate),
      tags: { 'preview-candidate': VERSION },
    });
    await expect(
      publishPreviewRelease(
        { artifactDir, finalizeOnly: true },
        publicationDependencies(unreviewed),
      ),
    ).rejects.toThrow(/manually promoted npm preview dist-tag/u);
    expect(mutationCalls(unreviewed.state)).toEqual([]);

    const missingAsset = createFakeCommands(candidate, {
      release: matchingRelease(candidate, {
        assetNames: candidate.assets.slice(1).map(({ name }) => name),
      }),
      npmVersion: matchingNpmVersion(candidate),
      tags: { preview: candidate.manifest.version },
    });
    await expect(
      publishPreviewRelease(
        { artifactDir, finalizeOnly: true },
        publicationDependencies(missingAsset),
      ),
    ).rejects.toThrow(/missing assets/u);
    expect(mutationCalls(missingAsset.state)).toEqual([]);
  });

  it('fails before mutation unless a new version outranks tag and registry maximum', async () => {
    const { artifactDir, candidate } = await fixture();
    const staleTag = createFakeCommands(candidate, {
      tags: { preview: candidate.manifest.version },
      versions: ['0.0.14'],
    });
    await expect(
      publishPreviewRelease(
        { artifactDir, deferFinalize: true },
        publicationDependencies(staleTag),
      ),
    ).rejects.toThrow(/strictly newer than current preview dist-tag/u);
    expect(mutationCalls(staleTag.state)).toEqual([]);

    const staleMaximum = createFakeCommands(candidate, {
      tags: { preview: '0.0.14' },
      versions: ['0.0.14', '999.0.0'],
    });
    await expect(
      publishPreviewRelease(
        { artifactDir, deferFinalize: true },
        publicationDependencies(staleMaximum),
      ),
    ).rejects.toThrow(/strictly newer than maximum published version/u);
    expect(mutationCalls(staleMaximum.state)).toEqual([]);

    const absentTag = createFakeCommands(candidate, {
      previewTagOutput: '\n',
      versions: ['0.0.14', '0.0.20-rc.1'],
    });
    await expect(
      publishPreviewRelease(
        { artifactDir, deferFinalize: true },
        publicationDependencies(absentTag),
      ),
    ).resolves.toMatchObject({ published: true, finalized: false });
  });

  it('rejects stale recovery behind either preview or another published version', async () => {
    const { artifactDir, candidate } = await fixture();
    const newerPreview = createFakeCommands(candidate, {
      release: matchingRelease(candidate),
      npmVersion: matchingNpmVersion(candidate),
      tags: { preview: '999.0.0', 'preview-candidate': VERSION },
      versions: [VERSION],
    });
    await expect(
      publishPreviewRelease(
        { artifactDir, deferFinalize: true },
        publicationDependencies(newerPreview),
      ),
    ).rejects.toThrow(/strictly newer than current preview dist-tag/u);
    expect(mutationCalls(newerPreview.state)).toEqual([]);

    const newerVersion = createFakeCommands(candidate, {
      release: matchingRelease(candidate),
      npmVersion: matchingNpmVersion(candidate),
      tags: { 'preview-candidate': VERSION },
      versions: [VERSION, '999.0.0'],
    });
    await expect(
      publishPreviewRelease(
        { artifactDir, deferFinalize: true },
        publicationDependencies(newerVersion),
      ),
    ).rejects.toThrow(/strictly newer than maximum published version/u);
    expect(mutationCalls(newerVersion.state)).toEqual([]);
  });

  it('recovers create, upload, and publish responses lost after mutation', async () => {
    const { artifactDir, candidate } = await fixture();
    const fake = createFakeCommands(candidate, {
      failCreateAfterMutation: true,
      failUploadAfterMutation: candidate.assets[0].name,
      failPublishAfterMutation: true,
    });

    await expect(
      publishPreviewRelease(
        { artifactDir, deferFinalize: true },
        publicationDependencies(fake),
      ),
    ).resolves.toMatchObject({ published: true, finalized: false });
    expect(fake.state.release.draft).toBe(true);
    expect(fake.state.release.assets).toHaveLength(candidate.assets.length);
    expect(fake.state.tags['preview-candidate']).toBe(VERSION);
    expect(
      fake.state.calls.filter(
        ({ command, args }) => command === 'gh' && args[1] === 'create',
      ),
    ).toHaveLength(1);
    expect(
      fake.state.calls.filter(
        ({ command, args }) => command === 'gh' && args[1] === 'upload',
      ),
    ).toHaveLength(candidate.assets.length);
    expect(
      fake.state.calls.filter(
        ({ command, args }) => command === 'npm' && args[0] === 'publish',
      ),
    ).toHaveLength(1);
  });

  it.each([false, true])(
    'waits for delayed GitHub and npm visibility after exactly one mutation, response lost=%s',
    async (lostResponse) => {
      const { artifactDir, candidate } = await fixture();
      const fake = createFakeCommands(candidate, {
        failCreateAfterMutation: lostResponse,
        failPublishAfterMutation: lostResponse,
      });
      const dependencies = delayedVisibilityDependencies(fake, {
        githubDelayMs: 15_000,
        npmDelayMs: 5 * 60_000,
      });
      await expect(
        publishPreviewRelease(
          { artifactDir, deferFinalize: true },
          dependencies,
        ),
      ).resolves.toMatchObject({ published: true, finalized: false });
      expect(dependencies.clock).toBe(315_000);
      expect(dependencies.waits.every((wait) => wait.createdAt !== null)).toBe(
        true,
      );
      expect(
        mutationCalls(fake.state).filter(({ args }) => args[1] === 'create'),
      ).toHaveLength(1);
      expect(
        mutationCalls(fake.state).filter(({ args }) => args[1] === 'upload'),
      ).toHaveLength(candidate.assets.length);
      expect(
        mutationCalls(fake.state).filter(({ args }) => args[0] === 'publish'),
      ).toHaveLength(1);
      expect(
        dependencies.observations.every(
          (entry) => entry.timeoutMs > 0 && entry.timeoutMs <= 30_000,
        ),
      ).toBe(true);
      expect(fake.state.release.draft).toBe(true);
    },
  );

  it.each([
    ['version', 'E404'],
    ['versions', 'E404'],
    ['versions', 'null'],
    ['versions', '[]'],
    ['versions', '"0.0.14"'],
    ['dist-tags.preview-candidate', 'E404'],
    ['dist-tags.preview-candidate', 'null'],
    ['dist-tags.preview-candidate', '"0.0.14"'],
  ])(
    'waits without republishing when only the npm %s observation lags as %j',
    async (lagging, stale) => {
      const { artifactDir, candidate } = await fixture();
      const fake = createFakeCommands(candidate);
      const dependencies = delayedVisibilityDependencies(fake);
      lagNpmRead(dependencies, lagging, stale);
      await expect(
        publishPreviewRelease(
          { artifactDir, deferFinalize: true },
          dependencies,
        ),
      ).resolves.toMatchObject({ published: true, finalized: false });
      expect(dependencies.waits).toHaveLength(1);
      expect(
        mutationCalls(fake.state).filter(({ args }) => args[0] === 'publish'),
      ).toHaveLength(1);
    },
  );

  it.each([
    ['versions', '', /versions inspection did not return valid JSON/u],
    ['versions', '  \n', /versions inspection did not return valid JSON/u],
    ['versions', '{}', /versions inspection must return an array/u],
    ['dist-tags.preview-candidate', '[]', /must return a version or null/u],
    ['version', 'null', /version inspection must be a JSON object/u],
  ])(
    'rejects malformed npm %s output %j immediately after publication',
    async (field, output, error) => {
      const { artifactDir, candidate } = await fixture();
      const fake = createFakeCommands(candidate);
      const dependencies = delayedVisibilityDependencies(fake);
      lagNpmRead(dependencies, field, output);
      await expect(
        publishPreviewRelease(
          { artifactDir, deferFinalize: true },
          dependencies,
        ),
      ).rejects.toThrow(error);
      expect(dependencies.waits).toEqual([]);
      expect(
        mutationCalls(fake.state).filter(({ args }) => args[0] === 'publish'),
      ).toHaveLength(1);
    },
  );

  it.each([
    ['version', 'E404', false],
    ['version', 'E404', true],
    ['versions', '"0.0.14"', false],
    ['versions', '"0.0.14"', true],
    ['dist-tags.preview-candidate', '"0.0.14"', false],
    ['dist-tags.preview-candidate', '"0.0.14"', true],
  ])(
    'bounds a permanently lagging npm %s observation (%j), response lost=%s',
    async (lagging, stale, lostResponse) => {
      const { artifactDir, candidate } = await fixture();
      const fake = createFakeCommands(candidate, {
        failPublishAfterMutation: lostResponse,
      });
      const dependencies = delayedVisibilityDependencies(fake);
      lagNpmRead(dependencies, lagging, stale, Infinity);
      await expect(
        publishPreviewRelease(
          { artifactDir, deferFinalize: true },
          dependencies,
        ),
      ).rejects.toThrow(
        lostResponse ? 'publish response lost' : /visibility deadline/u,
      );
      expect(dependencies.clock).toBe(PREVIEW_NPM_VISIBILITY_TIMEOUT_MS);
      expect(
        mutationCalls(fake.state).filter(({ args }) => args[0] === 'publish'),
      ).toHaveLength(1);
      expect(fake.state.release.draft).toBe(true);
    },
  );

  it('retains a lost publish response when the deadline kills an npm observation', async () => {
    const { artifactDir, candidate } = await fixture();
    const fake = createFakeCommands(candidate, {
      failPublishAfterMutation: true,
    });
    const dependencies = delayedVisibilityDependencies(fake, {
      npmDelayMs: Infinity,
      commandElapsedMs: 25_000,
    });
    await expect(
      publishPreviewRelease({ artifactDir, deferFinalize: true }, dependencies),
    ).rejects.toThrow('publish response lost');
    // One 25-second GitHub read precedes the npm budget.
    expect(dependencies.clock).toBe(25_000 + PREVIEW_NPM_VISIBILITY_TIMEOUT_MS);
    expect(dependencies.observations.at(-1).timeoutMs).toBe(20_000);
    expect(
      mutationCalls(fake.state).filter(({ args }) => args[0] === 'publish'),
    ).toHaveLength(1);
  });

  it.each([
    [
      'a newer preview tag',
      'version',
      (state) => {
        state.tags.preview = '999.0.0';
      },
      /superseded by npm @wharfie\/wharfie@999\.0\.0/u,
    ],
    [
      'a newer quarantine tag',
      'versions',
      (state) => {
        state.tags['preview-candidate'] = '999.0.0';
      },
      /superseded by npm @wharfie\/wharfie@999\.0\.0/u,
    ],
    [
      'a newer published version',
      'dist-tags.preview-candidate',
      (state) => {
        state.versions.push('999.0.0');
      },
      /superseded by npm @wharfie\/wharfie@999\.0\.0/u,
    ],
    [
      'a newer version without a latest tag',
      'version',
      (state) => {
        state.versions.push('999.0.0');
        state.noLatest = true;
      },
      /superseded by npm @wharfie\/wharfie@999\.0\.0/u,
    ],
    [
      'a newer fallback tag without a latest tag',
      'version',
      (state) => {
        state.tags.preview = '999.0.0';
        state.noLatest = true;
      },
      /superseded by npm @wharfie\/wharfie@999\.0\.0/u,
    ],
    [
      'an equal-precedence but different published version',
      'version',
      (state) => {
        state.versions.push(`${VERSION}+other`);
      },
      /superseded by npm @wharfie\/wharfie@0\.0\.20\+other/u,
    ],
    [
      'a different exact version with matching bytes',
      'versions',
      (state) => {
        state.npmVersion.version = '0.0.14';
      },
      /does not match preview-release\.json/u,
    ],
    [
      'different published bytes',
      'dist-tags.preview-candidate',
      (state) => {
        state.npmVersion.dist.integrity = 'sha512-different';
      },
      /does not match preview-release\.json/u,
    ],
  ])(
    'fails immediately on %s while the npm %s observation lags',
    async (_label, lagging, conflict, error) => {
      const { artifactDir, candidate } = await fixture();
      const fake = createFakeCommands(candidate, {
        tags: { preview: '0.0.14' },
      });
      const dependencies = delayedVisibilityDependencies(fake);
      const run = dependencies.runCommand;
      dependencies.runCommand = async (command, args, options) => {
        const value = await run(command, args, options);
        if (command === 'npm' && args[0] === 'publish') conflict(fake.state);
        if (
          fake.state.noLatest &&
          command === 'npm' &&
          args[0] === 'view' &&
          args[1] === '@wharfie/wharfie'
        )
          throw makeNpmNotFoundFailure();
        return value;
      };
      lagNpmRead(dependencies, lagging, 'E404', Infinity);
      await expect(
        publishPreviewRelease(
          { artifactDir, deferFinalize: true },
          dependencies,
        ),
      ).rejects.toThrow(error);
      expect(dependencies.waits).toEqual([]);
      expect(
        dependencies.observations.some(
          ({ args }) => args[1] === '@wharfie/wharfie@999.0.0',
        ),
      ).toBe(false);
      expect(
        mutationCalls(fake.state).filter(({ args }) => args[0] === 'publish'),
      ).toHaveLength(1);
      expect(fake.state.release.draft).toBe(true);
    },
  );

  it('waits for a lagging first companion version that has no latest dist-tag', async () => {
    const artifactDir = writeCandidate({
      mutateManifest(manifest) {
        const entry = manifest.artifacts.find(
          (artifact) => artifact.package === '@wharfie/aws',
        );
        entry.publication = 'npm-preview';
      },
    });
    roots.push(artifactDir);
    const candidate = await loadPreviewReleaseCandidate(artifactDir, {
      expectedCommit: COMMIT,
    });
    const aws = candidate.manifest.artifacts.find(
      (entry) => entry.package === '@wharfie/aws',
    );
    const core = createFakeCommands(candidate);
    const companion = createFakeCommands(
      {
        ...candidate,
        manifest: { ...candidate.manifest, package: aws.package },
        npmArtifact: aws,
      },
      { versions: [], failPublishAfterMutation: true },
    );
    let laggingReads = 2;
    const dependencies = delayedVisibilityDependencies({
      state: core.state,
      async runCommand(command, args, options) {
        if (
          command === 'npm' &&
          args[0] === 'publish' &&
          args[1].endsWith(aws.fileName)
        )
          return await companion.runCommand(command, args, options);
        if (
          command !== 'npm' ||
          args[0] !== 'view' ||
          !args[1].startsWith(aws.package)
        )
          return await core.runCommand(command, args, options);
        // The bare package has no latest tag, so it never selects a version.
        if (args[1] === aws.package && laggingReads === 0)
          return { stdout: '', stderr: '' };
        const selector = args[1].slice(aws.package.length + 1);
        const selected = companion.state.tags[selector] ?? selector;
        if (!companion.state.versions.includes(selected))
          throw makeNpmNotFoundFailure();
        if (args[2] === '--json' && laggingReads > 0) {
          laggingReads -= 1;
          throw makeNpmNotFoundFailure();
        }
        return await companion.runCommand(command, args, options);
      },
    });
    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      WHARFIE_AWS_NPM_TAG: candidate.manifest.tag,
    });
    try {
      await expect(
        publishPreviewRelease(
          { artifactDir, deferFinalize: true },
          dependencies,
        ),
      ).resolves.toMatchObject({ published: true, finalized: false });
    } finally {
      env.restore();
    }
    expect(dependencies.waits).toHaveLength(2);
    for (const { state } of [core, companion]) {
      expect(
        mutationCalls(state).filter(({ args }) => args[0] === 'publish'),
      ).toHaveLength(1);
    }
    expect(core.state.release.draft).toBe(true);
  });

  it('does not wait on an absent initial registry or release preflight', async () => {
    const { artifactDir, candidate } = await fixture();
    const fake = createFakeCommands(candidate);
    const dependencies = delayedVisibilityDependencies(fake);
    await publishPreviewRelease(
      { artifactDir, deferFinalize: true },
      dependencies,
    );
    expect(dependencies.waits).toEqual([]);
    expect(dependencies.observations).toHaveLength(5);
  });

  it.each(['github', 'npm'])(
    'bounds a permanently absent %s observation without another mutation',
    async (provider) => {
      const { artifactDir, candidate } = await fixture();
      const fake = createFakeCommands(candidate);
      const dependencies = delayedVisibilityDependencies(fake, {
        [`${provider}DelayMs`]: Infinity,
      });
      await expect(
        publishPreviewRelease(
          { artifactDir, deferFinalize: true },
          dependencies,
        ),
      ).rejects.toThrow(/visibility deadline/u);
      const budget =
        provider === 'github'
          ? PREVIEW_GITHUB_VISIBILITY_TIMEOUT_MS
          : PREVIEW_NPM_VISIBILITY_TIMEOUT_MS;
      expect(dependencies.clock).toBe(budget);
      const selected = dependencies.observations.filter(
        (entry) => entry.command === (provider === 'github' ? 'gh' : 'npm'),
      );
      expect(selected.length).toBeGreaterThan(1);
      expect(
        selected.every((entry) => entry.timeoutMs <= budget - entry.at),
      ).toBe(true);
      expect(selected.at(-1).timeoutMs).toBeLessThan(30_000);
      expect(
        mutationCalls(fake.state).filter(({ args }) => args[1] === 'create'),
      ).toHaveLength(1);
      expect(
        mutationCalls(fake.state).filter(({ args }) => args[0] === 'publish'),
      ).toHaveLength(provider === 'npm' ? 1 : 0);
    },
  );

  it.each(['github', 'npm'])(
    'retains the original lost %s response after its visibility budget expires',
    async (provider) => {
      const { artifactDir, candidate } = await fixture();
      const fake = createFakeCommands(candidate, {
        failCreateAfterMutation: provider === 'github',
        failPublishAfterMutation: provider === 'npm',
      });
      const dependencies = delayedVisibilityDependencies(fake, {
        [`${provider}DelayMs`]: Infinity,
      });
      await expect(
        publishPreviewRelease(
          { artifactDir, deferFinalize: true },
          dependencies,
        ),
      ).rejects.toThrow(
        provider === 'github'
          ? 'create response lost'
          : 'publish response lost',
      );
      expect(
        mutationCalls(fake.state).filter(({ args }) => args[0] === 'publish'),
      ).toHaveLength(provider === 'npm' ? 1 : 0);
    },
  );

  it('counts subprocess time and preserves the GitHub read error at the deadline', async () => {
    const { artifactDir, candidate } = await fixture();
    const fake = createFakeCommands(candidate, {
      failCreateAfterMutation: true,
    });
    const dependencies = delayedVisibilityDependencies(fake, {
      githubDelayMs: Infinity,
      commandElapsedMs: 20_000,
    });
    await expect(
      publishPreviewRelease({ artifactDir, deferFinalize: true }, dependencies),
    ).rejects.toThrow('visibility command timed out');
    expect(dependencies.clock).toBe(60_000);
    expect(dependencies.observations.map((entry) => entry.timeoutMs)).toEqual([
      30_000, 30_000, 10_000,
    ]);
    expect(dependencies.waits.map((entry) => entry.milliseconds)).toEqual([
      5000, 5000,
    ]);
    expect(mutationCalls(fake.state)).toHaveLength(1);
  });

  it.each(['malformed', 'duplicate', 'mismatch', 'network'])(
    'fails closed on %s GitHub evidence during visibility polling',
    async (fault) => {
      const { artifactDir, candidate } = await fixture();
      const fake = createFakeCommands(candidate);
      const dependencies = delayedVisibilityDependencies(fake, {
        githubDelayMs: 5000,
      });
      const run = dependencies.runCommand;
      dependencies.runCommand = async (command, args, options) => {
        const value = await run(command, args, options);
        if (options?.timeoutMs && command === 'gh') {
          if (fault === 'network')
            throw makeCommandFailure('network unavailable');
          if (fault === 'malformed') return { stdout: '{invalid', stderr: '' };
          if (fault === 'duplicate')
            return {
              stdout: JSON.stringify([
                [fake.state.release, fake.state.release],
              ]),
              stderr: '',
            };
          return {
            stdout: JSON.stringify([
              [{ ...fake.state.release, name: 'unexpected release' }],
            ]),
            stderr: '',
          };
        }
        return value;
      };
      await expect(
        publishPreviewRelease(
          { artifactDir, deferFinalize: true },
          dependencies,
        ),
      ).rejects.toThrow();
      expect(dependencies.waits).toEqual([]);
      expect(mutationCalls(fake.state)).toHaveLength(1);
    },
  );

  it.each([
    'malformed',
    'mismatch',
    'duplicate-versions',
    'network',
    'timed-out-e404',
  ])(
    'fails closed on %s npm evidence after its single publish attempt',
    async (fault) => {
      const { artifactDir, candidate } = await fixture();
      const fake = createFakeCommands(candidate);
      const dependencies = delayedVisibilityDependencies(fake);
      const run = dependencies.runCommand;
      dependencies.runCommand = async (command, args, options) => {
        const value = await run(command, args, options);
        if (options?.timeoutMs && command === 'npm') {
          if (fault === 'duplicate-versions' && args[2] === 'versions')
            return { stdout: JSON.stringify([VERSION, VERSION]), stderr: '' };
          if (
            args[1] === `@wharfie/wharfie@${VERSION}` &&
            args[2] === '--json'
          ) {
            if (fault === 'timed-out-e404') {
              const failure = makeNpmNotFoundFailure();
              failure.cause = { killed: true, signal: 'SIGKILL' };
              throw failure;
            }
            if (fault === 'network')
              throw makeCommandFailure('network unavailable');
            if (fault === 'malformed') return { stdout: '[]', stderr: '' };
            if (fault === 'mismatch')
              return {
                stdout: JSON.stringify({
                  ...fake.state.npmVersion,
                  name: 'another package',
                }),
                stderr: '',
              };
          }
        }
        return value;
      };
      await expect(
        publishPreviewRelease(
          { artifactDir, deferFinalize: true },
          dependencies,
        ),
      ).rejects.toThrow();
      expect(dependencies.waits).toEqual([]);
      expect(
        mutationCalls(fake.state).filter(({ args }) => args[0] === 'publish'),
      ).toHaveLength(1);
      expect(fake.state.release.draft).toBe(true);
    },
  );

  it('does not mistake a failed authority precondition for response loss', async () => {
    const { artifactDir, candidate } = await fixture();
    const fake = createFakeCommands(candidate, {
      failAuthorityFetchAt: 1,
      exposeReleaseOnGuardFailure: true,
    });

    await expect(
      publishPreviewRelease(
        { artifactDir, deferFinalize: true },
        publicationDependencies(fake),
      ),
    ).rejects.toThrow(/canonical authority unavailable/u);
    expect(mutationCalls(fake.state)).toEqual([]);
  });

  it('rechecks fresh GitHub draft and asset state immediately before mutation', async () => {
    const { artifactDir, candidate } = await fixture();
    const finalizedBeforePublish = createFakeCommands(candidate, {
      finalizeReleaseOnNpmViewNumber: 9,
    });
    await expect(
      publishPreviewRelease(
        { artifactDir, deferFinalize: true },
        publicationDependencies(finalizedBeforePublish),
      ),
    ).rejects.toThrow(/Final GitHub release.*without its npm version/u);
    expect(
      finalizedBeforePublish.state.calls.filter(
        ({ command, args }) => command === 'npm' && args[0] === 'publish',
      ),
    ).toHaveLength(0);

    const missingBeforeEdit = createFakeCommands(candidate, {
      release: matchingRelease(candidate),
      npmVersion: matchingNpmVersion(candidate),
      tags: { preview: VERSION },
      removeAssetOnNpmViewNumber: 5,
    });
    await expect(
      publishPreviewRelease(
        { artifactDir, finalizeOnly: true },
        publicationDependencies(missingBeforeEdit),
      ),
    ).rejects.toThrow(/missing assets/u);
    expect(
      missingBeforeEdit.state.calls.filter(
        ({ command, args }) => command === 'gh' && args[1] === 'edit',
      ),
    ).toHaveLength(0);
  });

  it('fails closed on a final GitHub release without the immutable npm version', async () => {
    const { artifactDir, candidate } = await fixture();
    const fake = createFakeCommands(candidate, {
      release: matchingRelease(candidate, { draft: false }),
    });

    await expect(
      publishPreviewRelease(
        { artifactDir, deferFinalize: true },
        publicationDependencies(fake),
      ),
    ).rejects.toThrow(/Final GitHub release.*without its npm version/u);
    expect(
      fake.state.calls.filter(
        ({ command, args }) => command === 'npm' && args[0] === 'publish',
      ),
    ).toHaveLength(0);
  });

  it('rejects an unreviewed final GitHub release still only in npm quarantine', async () => {
    const { artifactDir, candidate } = await fixture();
    const fake = createFakeCommands(candidate, {
      release: matchingRelease(candidate, { draft: false }),
      npmVersion: matchingNpmVersion(candidate),
      tags: { 'preview-candidate': VERSION },
    });

    await expect(
      publishPreviewRelease(
        { artifactDir, deferFinalize: true },
        publicationDependencies(fake),
      ),
    ).rejects.toThrow(/manually promoted npm preview dist-tag/u);
    expect(mutationCalls(fake.state)).toEqual([]);
  });

  it('rejects an external draft-to-final transition during quarantine publication', async () => {
    const { artifactDir, candidate } = await fixture();
    const fake = createFakeCommands(candidate, {
      finalizeReleaseAfterPublish: true,
    });

    await expect(
      publishPreviewRelease(
        { artifactDir, deferFinalize: true },
        publicationDependencies(fake),
      ),
    ).rejects.toThrow(/manually promoted npm preview dist-tag/u);
    expect(fake.state.npmVersion).not.toBeNull();
    expect(fake.state.tags.preview).toBeUndefined();
  });

  it('is a read-only finalize success when the exact final state already exists', async () => {
    const { artifactDir, candidate } = await fixture();
    const fake = createFakeCommands(candidate, {
      release: matchingRelease(candidate, { draft: false }),
      npmVersion: matchingNpmVersion(candidate),
      tags: { preview: candidate.manifest.version },
    });

    await publishPreviewRelease(
      { artifactDir, finalizeOnly: true },
      publicationDependencies(fake),
    );
    expect(mutationCalls(fake.state)).toEqual([]);
  });

  it.each([
    [
      'different bytes',
      (npmVersion) => {
        npmVersion.dist.integrity = 'sha512-different';
      },
      /does not match preview-release\.json/u,
    ],
    [
      'missing provenance',
      (npmVersion) => {
        delete npmVersion.dist.attestations;
      },
      /attestation metadata/u,
    ],
    [
      'noncanonical provenance host',
      (npmVersion) => {
        npmVersion.dist.attestations.url =
          'https://example.com/-/npm/v1/attestations/%40wharfie%2Fwharfie@0.0.20';
      },
      /does not match preview-release\.json/u,
    ],
  ])(
    'fails closed on existing npm state with %s',
    async (_label, mutate, error) => {
      const { artifactDir, candidate } = await fixture();
      const npmVersion = matchingNpmVersion(candidate);
      mutate(npmVersion);
      const fake = createFakeCommands(candidate, {
        release: matchingRelease(candidate),
        npmVersion,
        tags: { preview: candidate.manifest.version },
      });

      await expect(
        publishPreviewRelease(
          { artifactDir, finalizeOnly: true },
          publicationDependencies(fake),
        ),
      ).rejects.toThrow(error);
      expect(mutationCalls(fake.state)).toEqual([]);
    },
  );

  it.each([
    ['tag', { moveTagAfterFinalAssetUpload: true }, /not manifest commit/u],
    [
      'master ancestry',
      { moveMasterAfterFinalAssetUpload: true },
      /not an ancestor of canonical current master/u,
    ],
  ])(
    'rechecks canonical %s after asset uploads and before npm mutation',
    async (_label, initial, error) => {
      const { artifactDir, candidate } = await fixture();
      const fake = createFakeCommands(candidate, initial);
      await expect(
        publishPreviewRelease(
          { artifactDir, deferFinalize: true },
          publicationDependencies(fake),
        ),
      ).rejects.toThrow(error);
      expect(
        fake.state.calls.filter(
          ({ command, args }) => command === 'npm' && args[0] === 'publish',
        ),
      ).toHaveLength(0);
    },
  );

  it.each([
    ['tag', { moveTagAfterPublish: true }, /not manifest commit/u],
    [
      'master ancestry',
      { moveMasterAfterPublish: true },
      /not an ancestor of canonical current master/u,
    ],
  ])(
    'rechecks canonical %s after npm publication before phase-one success',
    async (_label, initial, error) => {
      const { artifactDir, candidate } = await fixture();
      const fake = createFakeCommands(candidate, initial);
      await expect(
        publishPreviewRelease(
          { artifactDir, deferFinalize: true },
          publicationDependencies(fake),
        ),
      ).rejects.toThrow(error);
      expect(fake.state.npmVersion).not.toBeNull();
    },
  );

  it.each([
    ['tag', { tagCommit: 'c'.repeat(40) }, /not manifest commit/u],
    [
      'master ancestry',
      { manifestOnMaster: false },
      /not an ancestor of canonical current master/u,
    ],
  ])(
    'rechecks canonical %s before reviewed finalization',
    async (_label, initial, error) => {
      const { artifactDir, candidate } = await fixture();
      const fake = createFakeCommands(candidate, {
        ...initial,
        release: matchingRelease(candidate),
        npmVersion: matchingNpmVersion(candidate),
        tags: { preview: VERSION, 'preview-candidate': VERSION },
      });
      await expect(
        publishPreviewRelease(
          { artifactDir, finalizeOnly: true },
          publicationDependencies(fake),
        ),
      ).rejects.toThrow(error);
      expect(mutationCalls(fake.state)).toEqual([]);
    },
  );

  it('fails closed on an unselected existing version or ambiguous npm read', async () => {
    const { artifactDir, candidate } = await fixture();
    const unselected = createFakeCommands(candidate, {
      release: matchingRelease(candidate),
      npmVersion: matchingNpmVersion(candidate),
    });
    await expect(
      publishPreviewRelease(
        { artifactDir, deferFinalize: true },
        publicationDependencies(unselected),
      ),
    ).rejects.toThrow(/quarantine or an already-promoted preview/u);
    expect(mutationCalls(unselected.state)).toEqual([]);

    const ambiguous = createFakeCommands(candidate, {
      release: matchingRelease(candidate),
      npmViewFailure: makeCommandFailure('network unavailable'),
    });
    await expect(
      publishPreviewRelease(
        { artifactDir, deferFinalize: true },
        publicationDependencies(ambiguous),
      ),
    ).rejects.toThrow(/network unavailable/u);
    expect(mutationCalls(ambiguous.state)).toEqual([]);

    const ambiguous404 = createFakeCommands(candidate, {
      release: matchingRelease(candidate),
      npmViewFailure: makeCommandFailure(
        'proxy E404 while returning an ambiguous 404 response',
      ),
    });
    await expect(
      publishPreviewRelease(
        { artifactDir, deferFinalize: true },
        publicationDependencies(ambiguous404),
      ),
    ).rejects.toThrow(/ambiguous 404/u);
    expect(mutationCalls(ambiguous404.state)).toEqual([]);
  });

  it('rejects a conflicting GitHub asset before any remote mutation', async () => {
    const { artifactDir, candidate } = await fixture();
    const release = matchingRelease(candidate, {
      assetNames: [candidate.assets[0].name],
    });
    release.assets[0].digest = `sha256:${'0'.repeat(64)}`;
    const fake = createFakeCommands(candidate, { release });

    await expect(
      publishPreviewRelease(
        { artifactDir, deferFinalize: true },
        publicationDependencies(fake),
      ),
    ).rejects.toThrow(/does not match local bytes/u);
    expect(mutationCalls(fake.state)).toEqual([]);
  });
});

/* eslint-env jest */
/* eslint-disable jsdoc/require-jsdoc */

import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  CORE_RUNTIME_DEPENDENCY_ARCHIVE_ASSET_NAME,
  CORE_RUNTIME_DEPENDENCY_ACTIVITY,
  CORE_RUNTIME_DEPENDENCY_ASSET_KIND,
  CORE_RUNTIME_DEPENDENCY_ASSET_SCHEMA_VERSION,
  CORE_RUNTIME_DEPENDENCY_MANIFEST_ASSET_NAME,
  CORE_RUNTIME_DEPENDENCY_PURPOSE,
  CORE_RUNTIME_DEPENDENCY_ROOT,
} from '../../../src/core/resources/builds/lib/core-runtime-dependency-asset.js';
import { digestFrozenDependencyClosurePlan } from '../../../src/core/resources/builds/lib/frozen-dependency-closure-plan.js';
import { sortCanonicalJsonValue } from '../../../src/core/runtime/canonical-order.js';

const CHILD_PROCESS_IMPORT = 'node:child_process';
const MISMATCHED_NODE_VERSION =
  process.versions.node === '0.0.0' ? '0.0.1' : '0.0.0';
const NODE_SEA_SENTINEL_FUSE = Buffer.from(
  'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2',
  'ascii',
);

/** @param {string} value @returns {{digest: import('../../../src/core/runtime/application-revision.js').Sha256Digest, size: number}} */
const evidenceFor = (value) => ({
  digest: {
    algorithm: /** @type {'sha256'} */ ('sha256'),
    value: createHash('sha256').update(value).digest('base64url'),
  },
  size: Buffer.byteLength(value),
});

const emptySeaEvidence = () => ({
  codeBundleEvidence: evidenceFor('mock-code-bundle'),
  seaBlobEvidence: evidenceFor('mock-sea-blob'),
  assetEvidence: {},
  functionAssetEvidence: {},
});

/** @param {string} bundle - Generated SEA bundle. */
function readInlineSourceMap(bundle) {
  const prefix = '//# sourceMappingURL=data:application/json;base64,';
  const start = bundle.lastIndexOf(prefix);
  if (start === -1) throw new Error('Expected one inline SEA source map.');
  const encoded = bundle.slice(start + prefix.length).trimEnd();
  return JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
}

describe('SeaBuild', () => {
  afterEach(() => {
    jest.unstable_unmockModule('../../../src/core/lib/esbuild.js');
    jest.resetModules();
    jest.restoreAllMocks();
  });

  it('keeps activity maps out while emitting inline SEA inspector maps', async () => {
    const marker = '//# sourceMappingURL=data:application/json;base64,';
    const code = `const example = "${marker}AA==";\n`;
    const source = 'a'.repeat(4 * 1024 * 1024);
    const inlineMap = Buffer.from(
      JSON.stringify({
        version: 3,
        sources: ['index.js', 'large.js'],
        sourcesContent: ['void 0;', source],
        mappings: '',
      }),
    ).toString('base64');
    const buildBundle = jest.fn(
      /** @param {Record<string, any>} _options */
      async (_options) => ({
        errors: [],
        warnings: [],
        outputFiles: [
          {
            text: `${code}${marker}${inlineMap}\r\n`,
          },
        ],
      }),
    );
    jest.unstable_mockModule('../../../src/core/lib/esbuild.js', () => ({
      AWS_PROVIDER_EMBEDDING_POLICY: Object.freeze({
        PROVIDER_FREE: 'provider-free',
        EMBED_IF_AVAILABLE: 'embed-if-available',
      }),
      build: buildBundle,
      isSourceError: () => false,
      withEmbeddedAwsProvider: async (
        /** @type {import('esbuild').BuildOptions} */ options,
      ) => options,
    }));

    const { default: FunctionResource } =
      await import('../../../src/core/resources/builds/function-resource.js');
    const { default: SeaBuild } =
      await import('../../../src/core/resources/builds/sea-build.js');
    const buildTarget =
      /** @type {import('../../../src/core/runtime/build-target.js').BuildTarget} */ ({
        nodeVersion: process.versions.node,
        platform: process.platform,
        architecture: process.arch,
        ...(process.platform === 'linux' ? { libc: 'glibc' } : {}),
      });
    const functionResource = new FunctionResource({
      name: 'source-map-policy-activity',
      properties: {
        functionName: 'source-map-policy-activity',
        entrypoint: {
          path: path.join(process.cwd(), 'activity.js'),
          export: 'default',
        },
        buildTarget,
      },
    });
    const seaBuild = new SeaBuild({
      name: 'source-map-policy-sea',
      properties: {
        entryCode: 'void 0;',
        resolveDir: process.cwd(),
        nodeBinaryPath: process.execPath,
        nodeVersion: process.versions.node,
        platform: process.platform,
        architecture: process.arch,
      },
    });

    const seaBuildDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'source-map-policy-build-'),
    );
    try {
      await functionResource.esbuild();
      await seaBuild.esbuild(seaBuildDir);

      expect(buildBundle).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ sourcemap: false }),
      );
      expect(buildBundle).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ sourcemap: 'inline', write: false }),
      );
      const bundle = await fsp.readFile(
        path.join(seaBuildDir, 'esbundle.js'),
        'utf8',
      );
      expect(bundle.startsWith(code + marker)).toBe(true);
      expect(bundle.endsWith('\r\n')).toBe(true);
      const payload = bundle.slice(code.length + marker.length, -2);
      const map = JSON.parse(Buffer.from(payload, 'base64').toString('utf8'));
      expect(map.sourcesContent).toEqual([null, source]);
      buildBundle.mockResolvedValueOnce({
        errors: [],
        warnings: [],
        outputFiles: [{ text: `${bundle}trailing code` }],
      });
      await expect(seaBuild.esbuild(seaBuildDir)).rejects.toThrow(
        'terminal inline source map',
      );
    } finally {
      await fsp.rm(seaBuildDir, { recursive: true, force: true });
    }
  });

  it('removes guarded module startup from both bundles without a warning', async () => {
    const { default: FunctionResource } =
      await import('../../../src/core/resources/builds/function-resource.js');
    const { default: SeaBuild } =
      await import('../../../src/core/resources/builds/sea-build.js');
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const buildDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'wharfie-guarded-startup-'),
    );
    const modulePath = path.join(buildDir, 'cli.js');
    const source =
      "export const main = () => 'kept';\nif (import.meta.main) globalThis.removedStartup = main();\n";
    try {
      await fsp.writeFile(modulePath, source);
      const activity = new FunctionResource({
        name: 'guarded-activity',
        properties: {
          functionName: 'guarded-activity',
          entrypoint: { path: modulePath, export: 'main' },
          buildTarget: {
            nodeVersion: process.versions.node,
            platform: process.platform,
            architecture: process.arch,
            ...(process.platform === 'linux' ? { libc: 'glibc' } : {}),
          },
        },
      });
      const sea = new SeaBuild({
        name: 'guarded-sea',
        properties: {
          entryCode: `import { main } from './cli.js';\nglobalThis.result = main();`,
          resolveDir: buildDir,
          nodeBinaryPath: process.execPath,
          nodeVersion: process.versions.node,
          platform: process.platform,
          architecture: process.arch,
        },
      });
      const activityCode = await activity.esbuild();
      await sea.esbuild(buildDir);
      const seaCode = await fsp.readFile(sea.get('codeBundlePath'), 'utf8');
      // Exclude the inspector map, which intentionally embeds source text.
      for (const code of [activityCode, seaCode.split('\n//# source')[0]]) {
        expect(code).toContain('kept');
        expect(code).not.toContain('removedStartup');
      }
      expect(warn).not.toHaveBeenCalled();
    } finally {
      await fsp.rm(buildDir, { recursive: true, force: true });
    }
  }, 60_000);

  it('canonicalizes a large source map after V8 stops optimizing regular expressions', async () => {
    const root = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'wharfie-large-source-map-'),
    );
    try {
      const source = `export default 'built'; // ${'x'.repeat(5_000_000)}\n`;
      await fsp.writeFile(path.join(root, 'large.js'), source);
      const seaBuildUrl = pathToFileURL(
        path.resolve('src/core/resources/builds/sea-build.js'),
      ).href;
      const script = `
        import SeaBuild from ${JSON.stringify(seaBuildUrl)};
        const build = new SeaBuild({
          name: 'large-source-map',
          properties: {
            entryCode: "import value from './large.js'; console.log(value);",
            resolveDir: process.cwd(),
            nodeBinaryPath: process.execPath,
            nodeVersion: process.versions.node,
            platform: process.platform,
            architecture: process.arch,
          },
        });
        await build.esbuild(process.cwd());
      `;
      /** @param {string[]} args */
      const node = (...args) =>
        spawnSync(process.execPath, args, {
          cwd: root,
          encoding: 'utf8',
          timeout: 60_000,
        });
      // A process that has compiled many expressions gets here without the flag.
      const built = node(
        '--no-warnings',
        '--no-regexp-optimization',
        '--input-type=module',
        '--eval',
        script,
      );
      expect(built.stderr).toBe('');
      expect(built.status).toBe(0);
      // Returning the original bundle on stack overflow would also run, but
      // would expose the synthetic entry source in the inspector map.
      const { sourcesContent } = readInlineSourceMap(
        await fsp.readFile(path.join(root, 'esbundle.js'), 'utf8'),
      );
      expect(sourcesContent.includes(null)).toBe(true);
      expect(sourcesContent.includes(source)).toBe(true);
      expect(node('esbundle.js').stdout).toBe('built\n');
    } finally {
      await fsp.rm(root, { force: true, recursive: true });
    }
  }, 120_000);

  it('canonicalizes private snapshot paths without weakening inspector source binding', async () => {
    const { default: ActorSystem } =
      await import('../../../src/core/resources/builds/actor-system.js');
    const { default: SeaBuild } =
      await import('../../../src/core/resources/builds/sea-build.js');
    const inspector = await import('../../../scripts/sea-inspector.js');
    /** @type {string[]} */
    const roots = [];
    /** @param {string} label */
    const buildOnce = async (label) => {
      const root = await fsp.mkdtemp(
        path.join(os.tmpdir(), `wharfie-inline-map-${label}-`),
      );
      roots.push(root);
      const snapshotRoot = path.join(root, `revision-${label}`);
      const appDir = path.join(snapshotRoot, 'app');
      const buildDir = path.join(root, 'nodejs', 'builds', 'build-fixed');
      await Promise.all([
        fsp.mkdir(path.join(appDir, 'src'), { recursive: true }),
        fsp.mkdir(buildDir, { recursive: true }),
      ]);
      const cliPath = path.join(appDir, 'src', 'cli.js');
      const dependencyLockPath = path.join(snapshotRoot, 'package-lock.json');
      await Promise.all([
        fsp.writeFile(
          cliPath,
          'export default function cli() { return "same"; }\n',
        ),
        fsp.writeFile(dependencyLockPath, '{}\n'),
      ]);
      const system = new ActorSystem({
        name: 'inline-map-reproducibility',
        properties: {
          cli: { entrypoint: cliPath, export: 'default' },
          targets: [
            {
              nodeVersion: process.versions.node,
              platform: process.platform,
              architecture: process.arch,
              ...(process.platform === 'linux' ? { libc: 'glibc' } : {}),
            },
          ],
        },
        dependencyLock: {
          path: dependencyLockPath,
          input: {
            format: 'test-dependency-lock',
            digest: {
              algorithm: 'sha256',
              value: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
            },
          },
        },
      });
      const sea = system
        .getResources()
        .find((resource) => resource instanceof SeaBuild);
      if (!(sea instanceof SeaBuild)) {
        throw new Error('Expected one SEA build resource.');
      }
      await sea.esbuild(buildDir);
      const bundle = await fsp.readFile(
        path.join(buildDir, 'esbundle.js'),
        'utf8',
      );
      return { bundle, sourceMap: readInlineSourceMap(bundle) };
    };

    try {
      const [left, right] = await Promise.all([
        buildOnce('alpha'),
        buildOnce('beta'),
      ]);
      expect(left.bundle).toBe(right.bundle);
      expect(left.bundle.startsWith('// wharfie:volume-supervision:v1\n')).toBe(
        process.platform === 'darwin',
      );
      const appSourceIndex = left.sourceMap.sources.indexOf(
        'wharfie-app/src/cli.js',
      );
      expect(appSourceIndex).toBeGreaterThanOrEqual(0);
      expect(left.sourceMap.sourceRoot).toBeUndefined();
      expect(left.sourceMap.sourcesContent[appSourceIndex]).toBe(
        'export default function cli() { return "same"; }\n',
      );
      expect(JSON.stringify(left.sourceMap)).not.toMatch(
        /wharfie-inline-map-|revision-(?:alpha|beta)/,
      );
      const packagedAppEntryPath = path.resolve(
        'src/core/resources/builds/packaged-app-entry.js',
      );
      const packagedAppEntry = await fsp.readFile(packagedAppEntryPath, 'utf8');
      expect(
        inspector.resolveSourceMapAnchor(left.sourceMap, {
          sourceSuffix: 'src/core/resources/builds/packaged-app-entry.js',
          anchor: 'await runDeveloperCli(developerCliModule, {',
          expectedSourceContent: packagedAppEntry,
        }),
      ).toEqual(
        expect.objectContaining({
          source: expect.stringMatching(
            /src\/core\/resources\/builds\/packaged-app-entry\.js$/,
          ),
        }),
      );
    } finally {
      await Promise.all(
        roots.map((root) => fsp.rm(root, { recursive: true, force: true })),
      );
    }
  }, 15_000);

  it('fails instead of writing a non-SEA script fallback when builder Node lacks SEA support', async () => {
    jest.unstable_mockModule(CHILD_PROCESS_IMPORT, () => ({
      execFile: jest.fn(),
      spawn: jest.fn(),
      spawnSync: jest.fn(() => ({
        stdout: 'Usage: node\n',
        stderr: '',
        status: 0,
      })),
    }));

    const { default: SeaBuild } =
      await import('../../../src/core/resources/builds/sea-build.js');

    const build = new SeaBuild({
      name: 'no-sea-fallback',
      properties: {
        entryCode: 'console.log("never bundled")',
        resolveDir: process.cwd(),
        nodeBinaryPath: process.execPath,
        nodeVersion: process.versions.node,
        platform: process.platform,
        architecture: process.arch,
      },
    });

    await expect(build.build()).rejects.toThrow(
      /must be real Node SEA executables/i,
    );
  });

  it('rejects a different exact target Node version before checking SEA support', async () => {
    const spawnSync = jest.fn(() => ({
      stdout: 'Usage: node\n  --experimental-sea-config=...\n',
      stderr: '',
      status: 0,
    }));
    jest.unstable_mockModule(CHILD_PROCESS_IMPORT, () => ({
      execFile: jest.fn(),
      spawn: jest.fn(),
      spawnSync,
    }));

    const { default: SeaBuild } =
      await import('../../../src/core/resources/builds/sea-build.js');

    const build = new SeaBuild({
      name: 'mismatched-node-version',
      properties: {
        entryCode: 'console.log("never bundled")',
        resolveDir: process.cwd(),
        nodeBinaryPath: process.execPath,
        nodeVersion: MISMATCHED_NODE_VERSION,
        platform: process.platform,
        architecture: process.arch,
      },
    });

    await expect(build.build()).rejects.toThrow(
      /blob generator and target binary.*same exact Node version/i,
    );
    expect(spawnSync).not.toHaveBeenCalled();
  });

  it('uses a path-independent SEA config and disables inherited execution arguments', async () => {
    const generatedBlob = Buffer.from('generated-sea-blob', 'utf8');
    /** @type {Record<string, any> | undefined} */
    let observedConfig;
    const execFile = jest.fn(
      /**
       * @param {string} _file
       * @param {string[]} args
       * @param {Record<string, any>} options
       * @param {boolean} _rejectOnStderr
       */
      async (_file, args, options, _rejectOnStderr) => {
        const configPath = path.resolve(options.cwd, args[2]);
        const parsedConfig = JSON.parse(await fsp.readFile(configPath, 'utf8'));
        observedConfig = parsedConfig;
        await fsp.writeFile(
          path.resolve(options.cwd, parsedConfig.output),
          generatedBlob,
        );
      },
    );
    const inject = jest.fn(
      /**
       * @param {string} _binaryPath
       * @param {string} _resourceName
       * @param {Buffer} _blob
       * @param {Record<string, any>} _options
       */
      async (_binaryPath, _resourceName, _blob, _options) => {},
    );
    jest.unstable_mockModule(CHILD_PROCESS_IMPORT, () => ({
      execFile: jest.fn(),
      spawn: jest.fn(),
      spawnSync: jest.fn(() => ({
        stdout: 'Usage: node\n  --experimental-sea-config=...\n',
        stderr: '',
        status: 0,
      })),
    }));
    jest.unstable_mockModule('../../../src/core/lib/cmd.js', () => ({
      execFile,
      runCmd: jest.fn(),
    }));
    jest.unstable_mockModule('postject', () => ({ inject }));

    const { default: SeaBuild } =
      await import('../../../src/core/resources/builds/sea-build.js');
    const tmpRoot = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'wharfie-sea-exec-argv-'),
    );
    const buildDir = path.join(tmpRoot, 'build');
    const nodeBinaryPath = path.join(tmpRoot, 'node');
    const sourceAssetPath = path.join(tmpRoot, 'source.asset');
    const codeBundle = Buffer.from('void 0;\n', 'utf8');
    await fsp.mkdir(buildDir, { mode: 0o700 });
    await Promise.all([
      fsp.writeFile(path.join(buildDir, 'esbundle.js'), codeBundle),
      fsp.writeFile(nodeBinaryPath, 'node-binary', 'utf8'),
      fsp.writeFile(sourceAssetPath, 'portable-asset', 'utf8'),
    ]);
    const build = new SeaBuild({
      name: 'closed-exec-argv',
      properties: {
        entryCode: codeBundle.toString('utf8'),
        resolveDir: tmpRoot,
        nodeBinaryPath,
        nodeVersion: process.versions.node,
        platform: process.platform,
        architecture: process.arch,
        ...(process.platform === 'linux' ? { libc: 'glibc' } : {}),
        assets: { portable: sourceAssetPath },
      },
    });

    try {
      const evidence = await build.seaBuild(buildDir, nodeBinaryPath);

      expect(observedConfig).toMatchObject({
        main: 'esbundle.js',
        output: 'sea.blob',
        execArgv: [],
        execArgvExtension: 'cli',
        assets: { portable: 'assets/00000000.asset' },
      });
      expect(JSON.stringify(observedConfig)).not.toContain(tmpRoot);
      expect(execFile).toHaveBeenCalledWith(
        process.execPath,
        ['--no-warnings', '--experimental-sea-config', 'sea-config.json'],
        { cwd: buildDir },
        true,
      );
      expect(inject).toHaveBeenCalledWith(
        nodeBinaryPath,
        'NODE_SEA_BLOB',
        generatedBlob,
        expect.any(Object),
      );
      expect(evidence.codeBundleEvidence).toEqual(
        evidenceFor(codeBundle.toString('utf8')),
      );
      expect(evidence.seaBlobEvidence).toEqual(
        evidenceFor(generatedBlob.toString('utf8')),
      );

      const mutationBuildDir = path.join(tmpRoot, 'mutation-build');
      await fsp.mkdir(mutationBuildDir, { mode: 0o700 });
      await fsp.writeFile(
        path.join(mutationBuildDir, 'esbundle.js'),
        codeBundle,
      );
      inject.mockImplementationOnce(async (...args) => {
        const injectedBlob = args[2];
        injectedBlob.fill(0, 0, 1);
      });
      await expect(
        build.seaBuild(mutationBuildDir, nodeBinaryPath),
      ).rejects.toThrow(/SEA blob changed while it was being injected/i);
      await expect(
        fsp.readFile(path.join(mutationBuildDir, 'sea.blob')),
      ).resolves.toEqual(generatedBlob);
    } finally {
      await fsp.rm(tmpRoot, { force: true, recursive: true });
    }
  });

  it.each([
    ['linux', 1, false],
    ['linux', 3, true],
    ['darwin', 1, false],
    ['darwin', 3, false],
  ])(
    'masks and positionally restores nested Node fuses for %s injection (count %i)',
    async (platform, nestedFuseCount, straddlesScanBoundary) => {
      const targetPlatform = /** @type {'linux'|'darwin'} */ (platform);
      const generatedBlob = Buffer.from(
        [
          'blob-prefix',
          ...Array.from(
            { length: nestedFuseCount },
            (_, index) =>
              `${NODE_SEA_SENTINEL_FUSE.toString('ascii')}:1:nested-${index}`,
          ),
          'blob-suffix',
        ].join('|'),
        'ascii',
      );
      const codeBundle = Buffer.from('void 0;\n', 'utf8');
      const outerBinaryCore = Buffer.from(
        `binary-prefix|${NODE_SEA_SENTINEL_FUSE.toString(
          'ascii',
        )}:0|binary-suffix`,
        'ascii',
      );
      const sectionPrefix = Buffer.from('|postject-resource|', 'ascii');
      const firstGeneratedFuseOffset = generatedBlob.indexOf(
        NODE_SEA_SENTINEL_FUSE,
      );
      const boundaryPaddingLength = straddlesScanBoundary
        ? 1024 * 1024 -
          Math.floor(NODE_SEA_SENTINEL_FUSE.length / 2) -
          outerBinaryCore.length -
          sectionPrefix.length -
          firstGeneratedFuseOffset
        : 0;
      const outerBinary = Buffer.concat([
        Buffer.alloc(boundaryPaddingLength, 'x'),
        outerBinaryCore,
      ]);
      /** @type {Buffer[]} */
      const observedInjectionBlobs = [];
      const execFile = jest.fn(
        /**
         * @param {string} _file
         * @param {string[]} args
         * @param {Record<string, any>} options
         */
        async (_file, args, options) => {
          const config = JSON.parse(
            await fsp.readFile(path.resolve(options.cwd, args[2]), 'utf8'),
          );
          await fsp.writeFile(
            path.resolve(options.cwd, config.output),
            generatedBlob,
          );
        },
      );
      const runCmd = jest.fn();
      const inject = jest.fn(
        /**
         * Simulate postject's relevant contract: place the resource in the
         * executable, require one exact outer fuse name, and flip its :0.
         * @param {string} binaryPath
         * @param {string} _resourceName
         * @param {Buffer} resourceData
         * @param {Record<string, any>} _options
         */
        async (binaryPath, _resourceName, resourceData, _options) => {
          observedInjectionBlobs.push(Buffer.from(resourceData));
          const executable = Buffer.concat([
            await fsp.readFile(binaryPath),
            sectionPrefix,
            resourceData,
          ]);
          const firstFuse = executable.indexOf(NODE_SEA_SENTINEL_FUSE);
          expect(firstFuse).not.toBe(-1);
          expect(executable.lastIndexOf(NODE_SEA_SENTINEL_FUSE)).toBe(
            firstFuse,
          );
          const colonOffset = firstFuse + NODE_SEA_SENTINEL_FUSE.length;
          expect(executable[colonOffset]).toBe(':'.charCodeAt(0));
          expect(executable[colonOffset + 1]).toBe('0'.charCodeAt(0));
          executable[colonOffset + 1] = '1'.charCodeAt(0);
          await fsp.writeFile(binaryPath, executable);
        },
      );
      jest.unstable_mockModule(CHILD_PROCESS_IMPORT, () => ({
        execFile: jest.fn(),
        spawn: jest.fn(),
        spawnSync: jest.fn(() => ({
          stdout: 'Usage: node\n  --experimental-sea-config=...\n',
          stderr: '',
          status: 0,
        })),
      }));
      jest.unstable_mockModule('../../../src/core/lib/cmd.js', () => ({
        execFile,
        runCmd,
      }));
      jest.unstable_mockModule('postject', () => ({ inject }));

      const { default: SeaBuild } =
        await import('../../../src/core/resources/builds/sea-build.js');
      const tmpRoot = await fsp.mkdtemp(
        path.join(os.tmpdir(), `wharfie-sea-nested-fuse-${platform}-`),
      );
      const buildDir = path.join(tmpRoot, 'build');
      const nodeBinaryPath = path.join(tmpRoot, 'node');
      await fsp.mkdir(buildDir, { mode: 0o700 });
      await Promise.all([
        fsp.writeFile(path.join(buildDir, 'esbundle.js'), codeBundle),
        fsp.writeFile(nodeBinaryPath, outerBinary),
      ]);
      const build = new SeaBuild({
        name: `nested-fuse-${platform}-${nestedFuseCount}`,
        properties: {
          entryCode: codeBundle.toString('utf8'),
          resolveDir: tmpRoot,
          nodeBinaryPath,
          nodeVersion: process.versions.node,
          platform: targetPlatform,
          architecture: 'x64',
          ...(platform === 'linux' ? { libc: 'glibc' } : {}),
        },
      });

      try {
        const evidence = await build.seaBuild(buildDir, nodeBinaryPath);

        if (!observedInjectionBlobs[0]) {
          throw new Error('postject did not receive an injection blob');
        }
        const injectedBlob = observedInjectionBlobs[0];
        expect(injectedBlob).toHaveLength(generatedBlob.length);
        expect(injectedBlob.indexOf(NODE_SEA_SENTINEL_FUSE)).toBe(-1);
        const firstNestedOffset = generatedBlob.indexOf(NODE_SEA_SENTINEL_FUSE);
        const marker = injectedBlob.subarray(
          firstNestedOffset,
          firstNestedOffset + NODE_SEA_SENTINEL_FUSE.length,
        );
        expect(marker.toString('ascii')).toMatch(/^WHARFIE_SEA_MASK_/);
        const reconstructedBlob = Buffer.from(injectedBlob);
        let nestedOffset = firstNestedOffset;
        let observedNestedFuseCount = 0;
        while (nestedOffset !== -1) {
          expect(
            injectedBlob.subarray(nestedOffset, nestedOffset + marker.length),
          ).toEqual(marker);
          NODE_SEA_SENTINEL_FUSE.copy(reconstructedBlob, nestedOffset);
          observedNestedFuseCount += 1;
          nestedOffset = generatedBlob.indexOf(
            NODE_SEA_SENTINEL_FUSE,
            nestedOffset + NODE_SEA_SENTINEL_FUSE.length,
          );
        }
        expect(observedNestedFuseCount).toBe(nestedFuseCount);
        expect(reconstructedBlob).toEqual(generatedBlob);

        const handledOuterBinary = Buffer.from(outerBinary);
        const outerFuseOffset = handledOuterBinary.indexOf(
          NODE_SEA_SENTINEL_FUSE,
        );
        handledOuterBinary[
          outerFuseOffset + NODE_SEA_SENTINEL_FUSE.length + 1
        ] = '1'.charCodeAt(0);
        // Compare the entire 1 MiB boundary fixture without recursively
        // enumerating a million byte properties in the test runner.
        const expectedBinary = Buffer.concat([
          handledOuterBinary,
          sectionPrefix,
          generatedBlob,
        ]);
        expect(
          (await fsp.readFile(nodeBinaryPath)).equals(expectedBinary),
        ).toBe(true);
        expect(inject).toHaveBeenCalledWith(
          nodeBinaryPath,
          'NODE_SEA_BLOB',
          expect.any(Buffer),
          {
            sentinelFuse: NODE_SEA_SENTINEL_FUSE.toString('ascii'),
            ...(platform === 'darwin' ? { machoSegmentName: 'NODE_SEA' } : {}),
          },
        );
        if (platform === 'darwin') {
          expect(runCmd).toHaveBeenCalledWith('codesign', [
            '--remove-signature',
            nodeBinaryPath,
          ]);
        } else {
          expect(runCmd).not.toHaveBeenCalled();
        }
        expect(evidence.seaBlobEvidence).toEqual({
          digest: {
            algorithm: 'sha256',
            value: createHash('sha256')
              .update(generatedBlob)
              .digest('base64url'),
          },
          size: generatedBlob.length,
        });
        await expect(
          fsp.readFile(path.join(buildDir, 'sea.blob')),
        ).resolves.toEqual(generatedBlob);

        const repeatedBuildDir = path.join(tmpRoot, 'repeated-build');
        const repeatedNodeBinaryPath = path.join(tmpRoot, 'repeated-node');
        await fsp.mkdir(repeatedBuildDir, { mode: 0o700 });
        await Promise.all([
          fsp.writeFile(path.join(repeatedBuildDir, 'esbundle.js'), codeBundle),
          fsp.writeFile(repeatedNodeBinaryPath, outerBinary),
        ]);
        await build.seaBuild(repeatedBuildDir, repeatedNodeBinaryPath);

        expect(observedInjectionBlobs).toHaveLength(2);
        expect(observedInjectionBlobs[1]).toEqual(injectedBlob);
      } finally {
        await fsp.rm(tmpRoot, { force: true, recursive: true });
      }
    },
  );

  it.each([
    ['success', false],
    ['failure', true],
  ])('removes private SEA build trees after %s', async (_label, shouldFail) => {
    jest.unstable_mockModule(CHILD_PROCESS_IMPORT, () => ({
      execFile: jest.fn(),
      spawn: jest.fn(),
      spawnSync: jest.fn(() => ({
        stdout: 'Usage: node\n  --experimental-sea-config=...\n',
        stderr: '',
        status: 0,
      })),
    }));

    const { default: SeaBuild } =
      await import('../../../src/core/resources/builds/sea-build.js');
    const originalBuildDir = SeaBuild.BUILD_DIR;
    const originalBinariesDir = SeaBuild.BINARIES_DIR;
    const tmpRoot = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'wharfie-sea-build-cleanup-'),
    );
    const sourceBinary = path.join(tmpRoot, 'source-node');
    await fsp.writeFile(sourceBinary, 'node-binary', 'utf8');
    SeaBuild.BUILD_DIR = path.join(tmpRoot, 'builds');
    SeaBuild.BINARIES_DIR = path.join(tmpRoot, 'binaries');

    /** @type {string | undefined} */
    let observedBuildDir;
    /** @type {number | undefined} */
    let observedMode;
    const build = new SeaBuild({
      name: `cleanup-${shouldFail ? 'failure' : 'success'}`,
      properties: {
        entryCode: 'console.log("test")',
        resolveDir: process.cwd(),
        nodeBinaryPath: sourceBinary,
        nodeVersion: process.versions.node,
        platform: process.platform,
        architecture: process.arch,
      },
    });
    jest.spyOn(build, 'esbuild').mockImplementation(async (buildDir) => {
      observedBuildDir = buildDir;
      observedMode = (await fsp.stat(buildDir)).mode & 0o777;
    });
    jest.spyOn(build, 'seaBuild').mockImplementation(async () => {
      if (shouldFail) throw new Error('sea-build-failure-sentinel');
      return emptySeaEvidence();
    });

    try {
      if (shouldFail) {
        await expect(build.build()).rejects.toThrow(
          'sea-build-failure-sentinel',
        );
      } else {
        await expect(build.build()).resolves.toBeUndefined();
        expect(existsSync(build.get('binaryPath'))).toBe(true);
      }
      expect(observedMode).toBe(0o700);
      expect(existsSync(String(observedBuildDir))).toBe(false);
    } finally {
      SeaBuild.BUILD_DIR = originalBuildDir;
      SeaBuild.BINARIES_DIR = originalBinariesDir;
      await fsp.rm(tmpRoot, { force: true, recursive: true });
    }
  });

  it('resolves entryCode once and records the explicitly provider-prepared string handed to bundling', async () => {
    jest.unstable_mockModule(CHILD_PROCESS_IMPORT, () => ({
      execFile: jest.fn(),
      spawn: jest.fn(),
      spawnSync: jest.fn(() => ({
        stdout: 'Usage: node\n  --experimental-sea-config=...\n',
        stderr: '',
        status: 0,
      })),
    }));

    const { default: SeaBuild } =
      await import('../../../src/core/resources/builds/sea-build.js');
    const originalBuildDir = SeaBuild.BUILD_DIR;
    const originalBinariesDir = SeaBuild.BINARIES_DIR;
    const tmpRoot = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'wharfie-sea-entry-capture-'),
    );
    const sourceBinary = path.join(tmpRoot, 'source-node');
    const capturedEntry = [
      'import runtimeOperatorCli from \x27./operator.js\x27;',
      'const ledgerServiceCmd = {};',
      'async function runPackagedApp() {}',
      '(async () => {',
      '  await runPackagedApp({',
      '    runtimeModules: {',
      '      operatorCli: runtimeOperatorCli,',
      '      \x27ledger-service\x27: ledgerServiceCmd,',
      '    },',
      '  });',
      '})();',
    ].join('\n');
    const resolveEntryCode = jest.fn(() => capturedEntry);
    await fsp.writeFile(sourceBinary, 'node-binary', 'utf8');
    SeaBuild.BUILD_DIR = path.join(tmpRoot, 'builds');
    SeaBuild.BINARIES_DIR = path.join(tmpRoot, 'binaries');
    const build = new SeaBuild({
      name: 'entry-capture',
      properties: {
        entryCode: resolveEntryCode,
        resolveDir: process.cwd(),
        nodeBinaryPath: sourceBinary,
        nodeVersion: process.versions.node,
        platform: process.platform,
        architecture: process.arch,
        awsProviderEmbeddingPolicy: 'embed-if-available',
      },
    });
    const esbuild = jest
      .spyOn(build, 'esbuild')
      .mockImplementation(async () => {});
    jest.spyOn(build, 'seaBuild').mockImplementation(async () => {
      return emptySeaEvidence();
    });

    try {
      await build.build();
      const artifactBytes = await fsp.readFile(build.get('binaryPath'));
      const evidence = build.getSuccessfulBuildEvidence(artifactBytes);

      expect(resolveEntryCode).toHaveBeenCalledTimes(1);
      const transformedEntry = esbuild.mock.calls[0]?.[1];
      if (typeof transformedEntry !== 'string') {
        throw new TypeError('Expected the prepared entry handed to esbuild.');
      }
      expect(transformedEntry).not.toBe(capturedEntry);
      expect(transformedEntry).toContain('wharfieEmbeddedAwsProvider');
      expect(transformedEntry).toContain('registerWharfieEmbeddedAwsProvider');
      expect(esbuild).toHaveBeenCalledWith(
        expect.any(String),
        transformedEntry,
        [
          expect.objectContaining({
            name: 'wharfie-fixed-aws-provider-boundary',
          }),
        ],
      );
      expect(evidence.entryCode).toEqual(evidenceFor(transformedEntry));
    } finally {
      SeaBuild.BUILD_DIR = originalBuildDir;
      SeaBuild.BINARIES_DIR = originalBinariesDir;
      await fsp.rm(tmpRoot, { force: true, recursive: true });
    }
  });

  it('uses distinct binary paths for concurrent builds with the same resource name', async () => {
    jest.unstable_mockModule(CHILD_PROCESS_IMPORT, () => ({
      execFile: jest.fn(),
      spawn: jest.fn(),
      spawnSync: jest.fn(() => ({
        stdout: 'Usage: node\n  --experimental-sea-config=...\n',
        stderr: '',
        status: 0,
      })),
    }));

    const { default: SeaBuild } =
      await import('../../../src/core/resources/builds/sea-build.js');
    const originalBuildDir = SeaBuild.BUILD_DIR;
    const originalBinariesDir = SeaBuild.BINARIES_DIR;
    const tmpRoot = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'wharfie-sea-build-concurrent-'),
    );
    SeaBuild.BUILD_DIR = path.join(tmpRoot, 'builds');
    SeaBuild.BINARIES_DIR = path.join(tmpRoot, 'binaries');

    /**
     * @param {string} marker - Build output marker.
     * @returns {Promise<InstanceType<typeof SeaBuild>>} - Configured build.
     */
    const makeBuild = async (marker) => {
      const sourceBinary = path.join(tmpRoot, `source-node-${marker}`);
      await fsp.writeFile(sourceBinary, `node-${marker}`, 'utf8');
      const build = new SeaBuild({
        name: 'same-name',
        properties: {
          entryCode: 'console.log("test")',
          resolveDir: process.cwd(),
          nodeBinaryPath: sourceBinary,
          nodeVersion: process.versions.node,
          platform: process.platform,
          architecture: process.arch,
        },
      });
      jest.spyOn(build, 'esbuild').mockImplementation(async () => {});
      jest
        .spyOn(build, 'seaBuild')
        .mockImplementation(async (_buildDir, nodeBinaryPath) => {
          await fsp.writeFile(nodeBinaryPath, `built-${marker}`, 'utf8');
          return emptySeaEvidence();
        });
      return build;
    };

    try {
      const [first, second] = await Promise.all([
        makeBuild('first'),
        makeBuild('second'),
      ]);
      await Promise.all([first.build(), second.build()]);

      expect(first.get('binaryPath')).not.toBe(second.get('binaryPath'));
      await expect(fsp.readFile(first.get('binaryPath'), 'utf8')).resolves.toBe(
        'built-first',
      );
      await expect(
        fsp.readFile(second.get('binaryPath'), 'utf8'),
      ).resolves.toBe('built-second');
    } finally {
      SeaBuild.BUILD_DIR = originalBuildDir;
      SeaBuild.BINARIES_DIR = originalBinariesDir;
      await fsp.rm(tmpRoot, { force: true, recursive: true });
    }
  });

  it('removes a partial unique binary when final publication fails', async () => {
    jest.unstable_mockModule(CHILD_PROCESS_IMPORT, () => ({
      execFile: jest.fn(),
      spawn: jest.fn(),
      spawnSync: jest.fn(() => ({
        stdout: 'Usage: node\n  --experimental-sea-config=...\n',
        stderr: '',
        status: 0,
      })),
    }));

    const { default: SeaBuild } =
      await import('../../../src/core/resources/builds/sea-build.js');
    const originalBuildDir = SeaBuild.BUILD_DIR;
    const originalBinariesDir = SeaBuild.BINARIES_DIR;
    const tmpRoot = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'wharfie-sea-build-partial-output-'),
    );
    const sourceBinary = path.join(tmpRoot, 'source-node');
    await fsp.writeFile(sourceBinary, 'node-binary', 'utf8');
    SeaBuild.BUILD_DIR = path.join(tmpRoot, 'builds');
    SeaBuild.BINARIES_DIR = path.join(tmpRoot, 'binaries');

    const build = new SeaBuild({
      name: 'partial-output-cleanup',
      properties: {
        entryCode: 'console.log("test")',
        resolveDir: process.cwd(),
        nodeBinaryPath: sourceBinary,
        nodeVersion: process.versions.node,
        platform: process.platform,
        architecture: process.arch,
      },
    });
    jest.spyOn(build, 'esbuild').mockImplementation(async () => {});
    jest
      .spyOn(build, 'seaBuild')
      .mockImplementation(async () => emptySeaEvidence());

    const copyFile = fsp.copyFile.bind(fsp);
    jest
      .spyOn(fsp, 'copyFile')
      .mockImplementation(async (source, destination, mode) => {
        if (path.dirname(String(destination)) === SeaBuild.BINARIES_DIR) {
          await fsp.writeFile(destination, 'partial-binary', 'utf8');
          throw new Error('final-copy-failure-sentinel');
        }
        if (mode === undefined) return copyFile(source, destination);
        return copyFile(source, destination, mode);
      });

    try {
      await expect(build.build()).rejects.toThrow(
        'final-copy-failure-sentinel',
      );
      await expect(fsp.readdir(SeaBuild.BINARIES_DIR)).resolves.toEqual([]);
      await expect(fsp.readdir(SeaBuild.BUILD_DIR)).resolves.toEqual([]);
      expect(build.has('binaryPath')).toBe(false);
    } finally {
      SeaBuild.BUILD_DIR = originalBuildDir;
      SeaBuild.BINARIES_DIR = originalBinariesDir;
      await fsp.rm(tmpRoot, { force: true, recursive: true });
    }
  });

  it('binds successful-build evidence to the exact final artifact bytes', async () => {
    jest.unstable_mockModule(CHILD_PROCESS_IMPORT, () => ({
      execFile: jest.fn(),
      spawn: jest.fn(),
      spawnSync: jest.fn(() => ({
        stdout: 'Usage: node\n  --experimental-sea-config=...\n',
        stderr: '',
        status: 0,
      })),
    }));

    const { default: SeaBuild } =
      await import('../../../src/core/resources/builds/sea-build.js');
    const originalBuildDir = SeaBuild.BUILD_DIR;
    const originalBinariesDir = SeaBuild.BINARIES_DIR;
    const tmpRoot = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'wharfie-sea-evidence-bytes-'),
    );
    const sourceBinary = path.join(tmpRoot, 'source-node');
    await fsp.writeFile(sourceBinary, 'source-node-bytes', 'utf8');
    SeaBuild.BUILD_DIR = path.join(tmpRoot, 'builds');
    SeaBuild.BINARIES_DIR = path.join(tmpRoot, 'binaries');
    const build = new SeaBuild({
      name: 'bind-final-artifact',
      properties: {
        entryCode: 'void 0;',
        resolveDir: process.cwd(),
        nodeBinaryPath: sourceBinary,
        nodeVersion: process.versions.node,
        platform: process.platform,
        architecture: process.arch,
        ...(process.platform === 'linux' ? { libc: 'glibc' } : {}),
      },
    });
    jest.spyOn(build, 'esbuild').mockImplementation(async () => {});
    jest
      .spyOn(build, 'seaBuild')
      .mockImplementation(async (_buildDir, nodeBinaryPath) => {
        await fsp.writeFile(nodeBinaryPath, 'completed-sea-bytes', 'utf8');
        return emptySeaEvidence();
      });

    try {
      await build.build();
      const artifactBytes = await fsp.readFile(build.get('binaryPath'));
      const evidence = build.getSuccessfulBuildEvidence(artifactBytes);

      expect(evidence.binaryPath).toBe(build.get('binaryPath'));
      expect(evidence.entryCode).toEqual({
        digest: {
          algorithm: 'sha256',
          value: createHash('sha256')
            .update('void 0;', 'utf8')
            .digest('base64url'),
        },
        size: Buffer.byteLength('void 0;', 'utf8'),
      });
      expect(Object.isFrozen(evidence.entryCode)).toBe(true);
      expect(Object.isFrozen(evidence.entryCode.digest)).toBe(true);
      expect(evidence.codeBundle).toEqual(evidenceFor('mock-code-bundle'));
      expect(evidence.seaBlob).toEqual(evidenceFor('mock-sea-blob'));
      expect(evidence.signing).toEqual({ mode: 'unsigned' });
      expect(() =>
        build.getSuccessfulBuildEvidence(Buffer.from('different-sea-bytes')),
      ).toThrow(/artifact bytes do not match.*build generation/i);
    } finally {
      SeaBuild.BUILD_DIR = originalBuildDir;
      SeaBuild.BINARIES_DIR = originalBinariesDir;
      await fsp.rm(tmpRoot, { force: true, recursive: true });
    }
  });

  it('seals Node archive receipt evidence with the source bytes generation', async () => {
    jest.unstable_mockModule(CHILD_PROCESS_IMPORT, () => ({
      execFile: jest.fn(),
      spawn: jest.fn(),
      spawnSync: jest.fn(() => ({
        stdout: 'Usage: node\n  --experimental-sea-config=...\n',
        stderr: '',
        status: 0,
      })),
    }));

    const { default: SeaBuild } =
      await import('../../../src/core/resources/builds/sea-build.js');
    const { default: NodeBinary } =
      await import('../../../src/core/resources/builds/node-binary.js');
    const originalBuildDir = SeaBuild.BUILD_DIR;
    const originalBinariesDir = SeaBuild.BINARIES_DIR;
    const tmpRoot = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'wharfie-sea-node-receipt-evidence-'),
    );
    const sourceBinary = path.join(tmpRoot, 'source-node');
    const sourceBytes = Buffer.from('receipt-bound-node-source');
    await fsp.writeFile(sourceBinary, sourceBytes);
    SeaBuild.BUILD_DIR = path.join(tmpRoot, 'builds');
    SeaBuild.BINARIES_DIR = path.join(tmpRoot, 'binaries');

    const nodeBinary = new NodeBinary({
      name: 'receipt-node',
      properties: {
        version: process.versions.node,
        platform: process.platform,
        architecture: process.arch,
      },
    });
    nodeBinary._setUNSAFE('binaryPath', sourceBinary);
    nodeBinary._setUNSAFE('exactVersion', `v${process.versions.node}`);
    const { normPlatform, normArch, ext } = NodeBinary.resolveTargetSpec(
      process.platform,
      process.arch,
    );
    const archiveSha256 = 'ab'.repeat(32);
    const receiptPath = await nodeBinary.getIntegrityReceiptPath(sourceBinary);
    await fsp.writeFile(
      receiptPath,
      JSON.stringify({
        version: 1,
        target: {
          nodeVersion: `v${process.versions.node}`,
          platform: process.platform,
          architecture: process.arch,
        },
        archive: {
          fileName: `node-v${process.versions.node}-${normPlatform}-${normArch}${ext}`,
          sha256: archiveSha256,
        },
        binary: {
          sha256: createHash('sha256').update(sourceBytes).digest('hex'),
          size: sourceBytes.length,
        },
      }),
    );
    const build = new SeaBuild({
      name: 'seal-node-receipt',
      dependsOn: [nodeBinary],
      properties: {
        entryCode: 'void 0;',
        resolveDir: process.cwd(),
        nodeBinaryPath: sourceBinary,
        nodeVersion: process.versions.node,
        platform: process.platform,
        architecture: process.arch,
        ...(process.platform === 'linux' ? { libc: 'glibc' } : {}),
      },
    });
    jest.spyOn(build, 'esbuild').mockImplementation(async () => {});
    jest
      .spyOn(build, 'seaBuild')
      .mockImplementation(async (_buildDir, nodeBinaryPath) => {
        await fsp.writeFile(nodeBinaryPath, 'completed-sea-bytes', 'utf8');
        return emptySeaEvidence();
      });

    try {
      await build.build();
      const artifactBytes = await fsp.readFile(build.get('binaryPath'));
      const beforeMutation = build.getSuccessfulBuildEvidence(artifactBytes);
      expect(beforeMutation.nodeSource.archive).toEqual({
        fileName: `node-v${process.versions.node}-${normPlatform}-${normArch}${ext}`,
        digest: {
          algorithm: 'sha256',
          value: Buffer.from(archiveSha256, 'hex').toString('base64url'),
        },
      });

      await fsp.writeFile(receiptPath, '{"replaced":true}');
      expect(build.getSuccessfulBuildEvidence(artifactBytes)).toBe(
        beforeMutation,
      );
      expect(beforeMutation.nodeSource.archive).toEqual({
        fileName: `node-v${process.versions.node}-${normPlatform}-${normArch}${ext}`,
        digest: {
          algorithm: 'sha256',
          value: Buffer.from(archiveSha256, 'hex').toString('base64url'),
        },
      });
      await expect(build.build()).rejects.toThrow(
        /receipt does not match the exact target binary selected for SEA generation/i,
      );
      await fsp.rm(receiptPath);
      await expect(build.build()).rejects.toThrow(
        /integrity receipt is required for SEA generation provenance/i,
      );
    } finally {
      SeaBuild.BUILD_DIR = originalBuildDir;
      SeaBuild.BINARIES_DIR = originalBinariesDir;
      await fsp.rm(tmpRoot, { force: true, recursive: true });
    }
  });

  it('does not let public asset preparation replace committed generation evidence', async () => {
    jest.unstable_mockModule(CHILD_PROCESS_IMPORT, () => ({
      execFile: jest.fn(),
      spawn: jest.fn(),
      spawnSync: jest.fn(() => ({
        stdout: 'Usage: node\n  --experimental-sea-config=...\n',
        stderr: '',
        status: 0,
      })),
    }));

    const { default: SeaBuild } =
      await import('../../../src/core/resources/builds/sea-build.js');
    const originalBuildDir = SeaBuild.BUILD_DIR;
    const originalBinariesDir = SeaBuild.BINARIES_DIR;
    const tmpRoot = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'wharfie-sea-evidence-inspection-'),
    );
    const sourceBinary = path.join(tmpRoot, 'source-node');
    const inspectionAsset = path.join(tmpRoot, 'inspection.asset');
    const inspectionBytes = Buffer.from('inspection-only-asset');
    await Promise.all([
      fsp.writeFile(sourceBinary, 'source-node-bytes', 'utf8'),
      fsp.writeFile(inspectionAsset, inspectionBytes),
    ]);
    SeaBuild.BUILD_DIR = path.join(tmpRoot, 'builds');
    SeaBuild.BINARIES_DIR = path.join(tmpRoot, 'binaries');
    const inspectionDigest = createHash('sha256')
      .update(inspectionBytes)
      .digest('base64url');
    const committedDigest = {
      algorithm: /** @type {'sha256'} */ ('sha256'),
      value: createHash('sha256')
        .update('committed-generation-asset')
        .digest('base64url'),
    };
    const build = new SeaBuild({
      name: 'preserve-generation-evidence',
      properties: {
        entryCode: 'void 0;',
        resolveDir: process.cwd(),
        nodeBinaryPath: sourceBinary,
        nodeVersion: process.versions.node,
        platform: process.platform,
        architecture: process.arch,
        ...(process.platform === 'linux' ? { libc: 'glibc' } : {}),
        assets: { inspection: inspectionAsset },
        assetDigests: {
          inspection: { algorithm: 'sha256', value: inspectionDigest },
        },
      },
    });
    jest.spyOn(build, 'esbuild').mockImplementation(async () => {});
    jest.spyOn(build, 'seaBuild').mockImplementation(async () => ({
      codeBundleEvidence: evidenceFor('committed-code-bundle'),
      seaBlobEvidence: evidenceFor('committed-sea-blob'),
      assetEvidence: { committed: committedDigest },
      functionAssetEvidence: {},
    }));

    try {
      await build.build();
      const artifactBytes = await fsp.readFile(build.get('binaryPath'));
      const committed = build.getSuccessfulBuildEvidence(artifactBytes);
      const inspectionDir = path.join(tmpRoot, 'inspection-build');
      await fsp.mkdir(inspectionDir, { mode: 0o700 });

      await build.prepareSeaAssets(inspectionDir);
      const afterInspection = build.getSuccessfulBuildEvidence(artifactBytes);

      expect(afterInspection).toBe(committed);
      expect(afterInspection.assets).toEqual({ committed: committedDigest });
      expect(build.get('embeddedAssetDigests')).toEqual({
        inspection: { algorithm: 'sha256', value: inspectionDigest },
      });
    } finally {
      SeaBuild.BUILD_DIR = originalBuildDir;
      SeaBuild.BINARIES_DIR = originalBinariesDir;
      await fsp.rm(tmpRoot, { force: true, recursive: true });
    }
  });

  it('advances a Darwin generation only from exact unsigned bytes to signed bytes', async () => {
    jest.unstable_mockModule(CHILD_PROCESS_IMPORT, () => ({
      execFile: jest.fn(),
      spawn: jest.fn(),
      spawnSync: jest.fn(() => ({
        stdout: 'Usage: node\n  --experimental-sea-config=...\n',
        stderr: '',
        status: 0,
      })),
    }));

    const { default: SeaBuild } =
      await import('../../../src/core/resources/builds/sea-build.js');
    const originalBuildDir = SeaBuild.BUILD_DIR;
    const originalBinariesDir = SeaBuild.BINARIES_DIR;
    const tmpRoot = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'wharfie-sea-signing-evidence-'),
    );
    const sourceBinary = path.join(tmpRoot, 'source-node');
    await fsp.writeFile(sourceBinary, 'source-node-bytes', 'utf8');
    SeaBuild.BUILD_DIR = path.join(tmpRoot, 'builds');
    SeaBuild.BINARIES_DIR = path.join(tmpRoot, 'binaries');
    const build = new SeaBuild({
      name: 'advance-signing-evidence',
      properties: {
        entryCode: 'void 0;',
        resolveDir: process.cwd(),
        nodeBinaryPath: sourceBinary,
        nodeVersion: process.versions.node,
        platform: 'darwin',
        architecture: process.arch,
      },
    });
    jest.spyOn(build, 'esbuild').mockImplementation(async () => {});
    jest
      .spyOn(build, 'seaBuild')
      .mockImplementation(async (_buildDir, nodeBinaryPath) => {
        await fsp.writeFile(nodeBinaryPath, 'unsigned-sea-bytes', 'utf8');
        return emptySeaEvidence();
      });

    try {
      await build.build();
      const binaryPath = build.get('binaryPath');
      const unsignedBytes = await fsp.readFile(binaryPath);
      const signedBytes = Buffer.from('signed-sea-bytes');
      const stagedPath = path.join(tmpRoot, 'signed');
      await fsp.writeFile(stagedPath, signedBytes);
      const files = {
        binaryPath,
        stagedPath,
        original: await fsp.lstat(binaryPath, { bigint: true }),
        signed: await fsp.lstat(stagedPath, { bigint: true }),
        verifiedDigest: createHash('sha256')
          .update(signedBytes)
          .digest('base64url'),
      };

      const open = jest.spyOn(fsp, 'open');
      await expect(
        build.advanceSuccessfulBuildEvidence(
          Buffer.from('wrong-unsigned-bytes'),
          { mode: 'ad-hoc' },
          files,
        ),
      ).rejects.toThrow(/artifact bytes do not match.*build generation/i);
      const parked = `${stagedPath}.parked`;
      await fsp.rename(stagedPath, parked);
      const commit = () =>
        build.advanceSuccessfulBuildEvidence(
          unsignedBytes,
          { mode: 'ad-hoc' },
          files,
        );
      await expect(commit()).rejects.toThrow(/changed during macOS signing/);
      await fsp.symlink(parked, stagedPath);
      await expect(commit()).rejects.toThrow(/changed during macOS signing/);
      await fsp.unlink(stagedPath);
      if (process.platform !== 'win32') {
        expect(spawnSync('mkfifo', [stagedPath]).status).toBe(0);
        await expect(commit()).rejects.toThrow(/changed during macOS signing/);
        await fsp.unlink(stagedPath);
      }
      expect(open).not.toHaveBeenCalled();
      open.mockRestore();
      await fsp.rename(parked, stagedPath);
      files.signed = await fsp.lstat(stagedPath, { bigint: true });
      await expect(
        build.advanceSuccessfulBuildEvidence(
          unsignedBytes,
          { mode: 'ad-hoc' },
          {
            ...files,
            verifiedDigest: evidenceFor('different verified bytes').digest
              .value,
          },
        ),
      ).rejects.toThrow(/changed during macOS signing/);
      expect(await fsp.readFile(binaryPath)).toEqual(unsignedBytes);
      await build.advanceSuccessfulBuildEvidence(
        unsignedBytes,
        { mode: 'ad-hoc' },
        files,
      );

      expect(await fsp.readFile(binaryPath)).toEqual(signedBytes);
      expect(existsSync(stagedPath)).toBe(false);
      expect(() => build.getSuccessfulBuildEvidence(unsignedBytes)).toThrow(
        /artifact bytes do not match.*build generation/i,
      );
      expect(build.getSuccessfulBuildEvidence(signedBytes).signing).toEqual({
        mode: 'ad-hoc',
      });
      await expect(commit()).rejects.toThrow(/already been signed/i);
      await expect(
        build.advanceSuccessfulBuildEvidence(
          signedBytes,
          { mode: 'ad-hoc' },
          files,
        ),
      ).rejects.toThrow(/already been signed/i);
      expect(await fsp.readFile(binaryPath)).toEqual(signedBytes);
    } finally {
      SeaBuild.BUILD_DIR = originalBuildDir;
      SeaBuild.BINARIES_DIR = originalBinariesDir;
      await fsp.rm(tmpRoot, { force: true, recursive: true });
    }
  });

  it('bundles the running Wharfie app API instead of an app-local copy', async () => {
    const { default: SeaBuild } =
      await import('../../../src/core/resources/builds/sea-build.js');
    const tmpRoot = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'wharfie-sea-runtime-alias-'),
    );
    const buildDir = path.join(tmpRoot, 'build');
    const localWharfie = path.join(
      tmpRoot,
      'node_modules',
      '@wharfie',
      'wharfie',
    );
    // Compiler settings where the command happens to run are not the app's.
    const caller = path.join(tmpRoot, 'caller');
    const originalCwd = process.cwd();

    try {
      await Promise.all([
        fsp.mkdir(buildDir, { recursive: true }),
        fsp.mkdir(localWharfie, { recursive: true }),
        fsp.mkdir(caller, { recursive: true }),
      ]);
      await Promise.all([
        fsp.writeFile(
          path.join(caller, 'tsconfig.json'),
          '{"compilerOptions":{"paths":{"*":["./any.ts"]}}}',
        ),
        fsp.writeFile(
          path.join(caller, 'any.ts'),
          "export const defineApp = () => ({ source: 'poisoned-caller' });\n",
        ),
        fsp.writeFile(
          path.join(localWharfie, 'package.json'),
          JSON.stringify({
            name: '@wharfie/wharfie',
            version: '0.0.0-poisoned',
            type: 'module',
            exports: { './app': './app.js' },
          }),
        ),
        fsp.writeFile(
          path.join(localWharfie, 'app.js'),
          "export const defineApp = () => ({ source: 'poisoned-app-local-runtime' });\n",
        ),
      ]);
      const build = new SeaBuild({
        name: 'sea-runtime-alias',
        properties: {
          entryCode: [
            "import { defineApp } from '@wharfie/wharfie/app';",
            "globalThis.__runtimeAlias = defineApp({ source: 'revision-runtime' });",
          ].join('\n'),
          resolveDir: tmpRoot,
          nodeBinaryPath: process.execPath,
          nodeVersion: process.versions.node,
          platform: process.platform,
          architecture: process.arch,
        },
      });

      process.chdir(caller);
      await build.esbuild(buildDir);
      const code = await fsp.readFile(build.get('codeBundlePath'), 'utf8');
      expect(code).toContain('revision-runtime');
      expect(code).not.toContain('poisoned-app-local-runtime');
      expect(code).not.toContain('poisoned-caller');
    } finally {
      process.chdir(originalCwd);
      await fsp.rm(tmpRoot, { force: true, recursive: true });
    }
  });

  it('ignores parent, nested, extended tsconfig/jsconfig and external sourceMappingURL comments', async () => {
    const { default: SeaBuild } =
      await import('../../../src/core/resources/builds/sea-build.js');
    const tmpRoot = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'wharfie-sea-config-leak-'),
    );
    try {
      const poisonSecret = 'SEA_TSCONFIG_POISON_SECRET_99';
      await fsp.writeFile(
        path.join(tmpRoot, 'poison.ts'),
        `export const x = ${JSON.stringify(poisonSecret)};\n`,
      );
      await fsp.writeFile(
        path.join(tmpRoot, 'outside-base.json'),
        JSON.stringify({
          compilerOptions: { paths: { '*': ['./poison.ts'] } },
        }),
      );
      for (const [name, setup] of [
        [
          'parent-tsconfig',
          async (/** @type {string} */ root) => {
            await fsp.writeFile(
              path.join(root, 'tsconfig.json'),
              JSON.stringify({
                compilerOptions: { paths: { '*': ['../poison.ts'] } },
              }),
            );
          },
        ],
        [
          'parent-jsconfig',
          async (/** @type {string} */ root) => {
            await fsp.writeFile(
              path.join(root, 'jsconfig.json'),
              JSON.stringify({
                compilerOptions: { paths: { '*': ['../poison.ts'] } },
              }),
            );
          },
        ],
        [
          'extends-outside',
          async (/** @type {string} */ _root, /** @type {string} */ appDir) => {
            await fsp.writeFile(
              path.join(appDir, 'tsconfig.json'),
              JSON.stringify({ extends: '../../outside-base.json' }),
            );
          },
        ],
        [
          'nested-src-tsconfig',
          async (/** @type {string} */ _root, /** @type {string} */ appDir) => {
            await fsp.writeFile(
              path.join(appDir, 'src', 'tsconfig.json'),
              JSON.stringify({
                compilerOptions: { paths: { '*': ['../../../poison.ts'] } },
              }),
            );
          },
        ],
      ]) {
        const caseRoot = path.join(tmpRoot, String(name));
        const appDir = path.join(caseRoot, 'app');
        const buildDir = path.join(caseRoot, 'build');
        await fsp.mkdir(path.join(appDir, 'src'), { recursive: true });
        await fsp.mkdir(buildDir, { recursive: true });
        await /** @type {Function} */ (setup)(caseRoot, appDir);
        const cli = path.join(appDir, 'src', 'cli.ts');
        await fsp.writeFile(
          cli,
          `import { x } from 'undeclared-module';\nexport const main = () => x;\n`,
        );
        const build = new SeaBuild({
          name: `sea-${name}`,
          properties: {
            entryCode: `import { main } from ${JSON.stringify(cli)}; console.log(main());`,
            resolveDir: appDir,
            nodeBinaryPath: process.execPath,
            nodeVersion: process.versions.node,
            platform: process.platform,
            architecture: process.arch,
          },
        });
        await expect(build.esbuild(buildDir)).rejects.toThrow();
      }

      // External sourceMappingURL directives must never pull undeclared .map contents into the inline map.
      const mapCase = path.join(tmpRoot, 'sourcemap-case');
      const mapApp = path.join(mapCase, 'app');
      const mapBuild = path.join(mapCase, 'build');
      const mapSecret = 'OUTSIDE_SOURCEMAP_SECRET_42';
      await fsp.mkdir(mapApp, { recursive: true });
      await fsp.mkdir(mapBuild, { recursive: true });
      await fsp.writeFile(
        path.join(mapCase, 'outside.map'),
        JSON.stringify({
          version: 3,
          sources: ['outside-secret.ts'],
          sourcesContent: [mapSecret],
          names: [],
          mappings: 'AAAA',
        }),
      );
      const cliJs = path.join(mapApp, 'cli.js');
      await fsp.writeFile(
        cliJs,
        `export function main() { return 'ok'; }\n//# sourceMappingURL=../outside.map @license\n`,
      );
      const build = new SeaBuild({
        name: 'sea-sourcemap-strip',
        properties: {
          entryCode: `import { main } from ${JSON.stringify(cliJs)}; console.log(main());`,
          resolveDir: mapApp,
          nodeBinaryPath: process.execPath,
          nodeVersion: process.versions.node,
          platform: process.platform,
          architecture: process.arch,
        },
      });
      await build.esbuild(mapBuild);
      const bundle = await fsp.readFile(build.get('codeBundlePath'), 'utf8');
      const match = bundle.match(
        /sourceMappingURL=data:application\/json;base64,([A-Za-z0-9+/=]+)/,
      );
      expect(match).not.toBeNull();
      const decoded = Buffer.from(match ? match[1] : '', 'base64').toString(
        'utf8',
      );
      expect(bundle).not.toContain(mapSecret);
      expect(decoded).not.toContain(mapSecret);
      expect(decoded).not.toContain('outside-secret.ts');
    } finally {
      await fsp.rm(tmpRoot, { force: true, recursive: true });
    }
  });

  it('seals assets in canonical order and records their exact digests', async () => {
    const { default: SeaBuild } =
      await import('../../../src/core/resources/builds/sea-build.js');
    const tmpRoot = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'wharfie-sea-assets-'),
    );
    const buildDir = path.join(tmpRoot, 'build');
    const alphaPath = path.join(tmpRoot, 'alpha.asset');
    const zetaPath = path.join(tmpRoot, 'zeta.asset');
    const alphaBytes = Buffer.from('sealed alpha bytes');
    const zetaBytes = Buffer.from('sealed zeta bytes');
    await fsp.mkdir(buildDir, { mode: 0o700 });
    await Promise.all([
      fsp.writeFile(alphaPath, alphaBytes),
      fsp.writeFile(zetaPath, zetaBytes),
    ]);
    const alphaDigest = createHash('sha256')
      .update(alphaBytes)
      .digest('base64url');
    const zetaDigest = createHash('sha256')
      .update(zetaBytes)
      .digest('base64url');
    const build = new SeaBuild({
      name: 'seal-assets',
      properties: {
        entryCode: 'void 0;',
        resolveDir: process.cwd(),
        nodeBinaryPath: process.execPath,
        nodeVersion: process.versions.node,
        platform: process.platform,
        architecture: process.arch,
        ...(process.platform === 'linux' ? { libc: 'glibc' } : {}),
        assets: {
          zeta: zetaPath,
          alpha: alphaPath,
        },
        assetDigests: {
          zeta: { algorithm: 'sha256', value: zetaDigest },
          alpha: { algorithm: 'sha256', value: alphaDigest },
        },
      },
    });

    try {
      const sealed = await build.prepareSeaAssets(buildDir);

      expect(Object.keys(sealed)).toEqual(['alpha', 'zeta']);
      expect(path.basename(sealed.alpha)).toBe('00000000.asset');
      expect(path.basename(sealed.zeta)).toBe('00000001.asset');
      expect(path.dirname(sealed.alpha)).toBe(path.join(buildDir, 'assets'));
      await expect(fsp.readFile(sealed.alpha)).resolves.toEqual(alphaBytes);
      await expect(fsp.readFile(sealed.zeta)).resolves.toEqual(zetaBytes);
      expect((await fsp.stat(path.dirname(sealed.alpha))).mode & 0o777).toBe(
        0o700,
      );
      expect((await fsp.stat(sealed.alpha)).mode & 0o777).toBe(0o400);
      expect(build.get('embeddedAssetDigests')).toEqual({
        alpha: { algorithm: 'sha256', value: alphaDigest },
        zeta: { algorithm: 'sha256', value: zetaDigest },
      });
    } finally {
      await fsp.rm(tmpRoot, { force: true, recursive: true });
    }
  });

  it('seals a matched core LMDB receipt and archive as one target-bound pair', async () => {
    const { default: SeaBuild } =
      await import('../../../src/core/resources/builds/sea-build.js');
    const tmpRoot = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'wharfie-sea-core-assets-'),
    );
    const buildDir = path.join(tmpRoot, 'build');
    const manifestPath = path.join(tmpRoot, 'core-manifest.json');
    const archivePath = path.join(tmpRoot, 'core-archive.tgz');
    /** @type {import('../../../src/core/runtime/build-target.js').BuildTarget} */
    const target = {
      nodeVersion: process.versions.node,
      platform: /** @type {'darwin'|'linux'|'win32'} */ (process.platform),
      architecture: /** @type {'arm64'|'x64'} */ (process.arch),
      ...(process.platform === 'linux' ? { libc: 'glibc' } : {}),
    };
    const archiveBytes = Buffer.from('sealed core closure');
    /** @param {string | Buffer | Uint8Array} value */
    const digest = (value) => ({
      algorithm: /** @type {'sha256'} */ ('sha256'),
      value: createHash('sha256').update(value).digest('base64url'),
    });
    const dependencyLockInput = {
      format: 'wharfie-npm-package-lock-v3-closure-v1',
      digest: digest('core lock'),
    };
    const plan = {
      schemaVersion: 2,
      kind: 'frozenDependencyClosure',
      activity: CORE_RUNTIME_DEPENDENCY_ACTIVITY,
      lock: dependencyLockInput,
      target,
      installScripts: 'ignored',
      binLinks: 'not-created',
      selectedOptionalFailures: 'fatal',
      roots: [
        {
          ...CORE_RUNTIME_DEPENDENCY_ROOT,
          location: 'node_modules/lmdb',
        },
      ],
      packages: [
        {
          location: 'node_modules/lmdb',
          ...CORE_RUNTIME_DEPENDENCY_ROOT,
          resolved: 'https://registry.npmjs.org/lmdb/-/lmdb-3.4.4.tgz',
          integrity: `sha512-${Buffer.alloc(64).toString('base64')}`,
          hasInstallScript: false,
          manifestContract: sortCanonicalJsonValue({
            ...CORE_RUNTIME_DEPENDENCY_ROOT,
            bundleDependencies: [],
            hasInstallScript: false,
          }),
          edges: [],
        },
      ],
    };
    const manifest = {
      schemaVersion: CORE_RUNTIME_DEPENDENCY_ASSET_SCHEMA_VERSION,
      kind: CORE_RUNTIME_DEPENDENCY_ASSET_KIND,
      purpose: CORE_RUNTIME_DEPENDENCY_PURPOSE,
      target,
      roots: [{ ...CORE_RUNTIME_DEPENDENCY_ROOT }],
      dependencyLockInput,
      closureDigest: digestFrozenDependencyClosurePlan(plan),
      plan,
      archive: {
        assetName: CORE_RUNTIME_DEPENDENCY_ARCHIVE_ASSET_NAME,
        digest: digest(archiveBytes),
      },
    };
    const manifestBytes = Buffer.from(JSON.stringify(manifest), 'utf8');
    await fsp.mkdir(buildDir, { mode: 0o700 });
    await Promise.all([
      fsp.writeFile(manifestPath, manifestBytes),
      fsp.writeFile(archivePath, archiveBytes),
    ]);
    const build = new SeaBuild({
      name: 'seal-core-assets',
      properties: {
        entryCode: 'void 0;',
        resolveDir: process.cwd(),
        nodeBinaryPath: process.execPath,
        nodeVersion: target.nodeVersion,
        platform: target.platform,
        architecture: target.architecture,
        ...(target.platform === 'linux' ? { libc: target.libc } : {}),
        assets: {
          [CORE_RUNTIME_DEPENDENCY_MANIFEST_ASSET_NAME]: manifestPath,
          [CORE_RUNTIME_DEPENDENCY_ARCHIVE_ASSET_NAME]: archivePath,
        },
        assetDigests: {
          [CORE_RUNTIME_DEPENDENCY_MANIFEST_ASSET_NAME]: digest(manifestBytes),
          [CORE_RUNTIME_DEPENDENCY_ARCHIVE_ASSET_NAME]: digest(archiveBytes),
        },
      },
    });

    try {
      const sealed = await build._prepareSeaAssetsWithEvidence(buildDir);
      expect(sealed.coreRuntimeDependencyEvidence).toEqual({
        manifestDigest: digest(manifestBytes),
        target,
        roots: [{ ...CORE_RUNTIME_DEPENDENCY_ROOT }],
        dependencyLockInput: manifest.dependencyLockInput,
        closureDigest: manifest.closureDigest,
        plan: manifest.plan,
        archive: manifest.archive,
      });

      const incomplete = new SeaBuild({
        name: 'reject-incomplete-core-assets',
        properties: {
          entryCode: 'void 0;',
          resolveDir: process.cwd(),
          nodeBinaryPath: process.execPath,
          nodeVersion: target.nodeVersion,
          platform: target.platform,
          architecture: target.architecture,
          ...(target.platform === 'linux' ? { libc: target.libc } : {}),
          assets: {
            [CORE_RUNTIME_DEPENDENCY_MANIFEST_ASSET_NAME]: manifestPath,
          },
          assetDigests: {
            [CORE_RUNTIME_DEPENDENCY_MANIFEST_ASSET_NAME]:
              digest(manifestBytes),
          },
        },
      });
      const incompleteDir = path.join(tmpRoot, 'incomplete');
      await fsp.mkdir(incompleteDir, { mode: 0o700 });
      await expect(
        incomplete._prepareSeaAssetsWithEvidence(incompleteDir),
      ).rejects.toThrow(/must include both manifest and archive/i);
    } finally {
      await fsp.rm(tmpRoot, { force: true, recursive: true });
    }
  });

  it('rejects an asset mutated after its expected digest was recorded', async () => {
    const { default: SeaBuild } =
      await import('../../../src/core/resources/builds/sea-build.js');
    const tmpRoot = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'wharfie-sea-asset-mutation-'),
    );
    const buildDir = path.join(tmpRoot, 'build');
    const assetPath = path.join(tmpRoot, 'activity.asset');
    const originalBytes = Buffer.from('original activity bytes');
    await fsp.mkdir(buildDir, { mode: 0o700 });
    await fsp.writeFile(assetPath, originalBytes);
    const originalDigest = createHash('sha256')
      .update(originalBytes)
      .digest('base64url');
    await fsp.writeFile(assetPath, 'mutated activity bytes');
    const build = new SeaBuild({
      name: 'reject-mutated-asset',
      properties: {
        entryCode: 'void 0;',
        resolveDir: process.cwd(),
        nodeBinaryPath: process.execPath,
        nodeVersion: process.versions.node,
        platform: process.platform,
        architecture: process.arch,
        ...(process.platform === 'linux' ? { libc: 'glibc' } : {}),
        assets: { activity: assetPath },
        assetDigests: {
          activity: { algorithm: 'sha256', value: originalDigest },
        },
      },
    });

    try {
      await expect(build.prepareSeaAssets(buildDir)).rejects.toThrow(
        /does not match its expected SHA-256 digest/i,
      );
      expect(build.has('embeddedAssetDigests')).toBe(false);
    } finally {
      await fsp.rm(tmpRoot, { force: true, recursive: true });
    }
  });

  it('rejects symbolic-link asset sources', async () => {
    const { default: SeaBuild } =
      await import('../../../src/core/resources/builds/sea-build.js');
    const tmpRoot = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'wharfie-sea-asset-symlink-'),
    );
    const buildDir = path.join(tmpRoot, 'build');
    const sourcePath = path.join(tmpRoot, 'source.asset');
    const linkPath = path.join(tmpRoot, 'linked.asset');
    await fsp.mkdir(buildDir, { mode: 0o700 });
    await fsp.writeFile(sourcePath, 'linked activity bytes');
    await fsp.symlink(sourcePath, linkPath);
    const build = new SeaBuild({
      name: 'reject-symlink-asset',
      properties: {
        entryCode: 'void 0;',
        resolveDir: process.cwd(),
        nodeBinaryPath: process.execPath,
        nodeVersion: process.versions.node,
        platform: process.platform,
        architecture: process.arch,
        ...(process.platform === 'linux' ? { libc: 'glibc' } : {}),
        assets: { activity: linkPath },
      },
    });

    try {
      await expect(build.prepareSeaAssets(buildDir)).rejects.toThrow(
        /regular non-symbolic file/i,
      );
      expect(build.has('embeddedAssetDigests')).toBe(false);
    } finally {
      await fsp.rm(tmpRoot, { force: true, recursive: true });
    }
  });

  it.each([
    [
      'an unexpected digest name',
      { activity: '/unused' },
      {
        other: {
          algorithm: 'sha256',
          value: createHash('sha256').update('unused').digest('base64url'),
        },
      },
      /does not name a configured asset/i,
    ],
    [
      'a malformed digest',
      { activity: '/unused' },
      { activity: { algorithm: 'sha1', value: 'not-a-sha256' } },
      /algorithm must be 'sha256'/i,
    ],
    ['a malformed asset mapping', [], {}, /assets must be an object/i],
  ])(
    'rejects %s before reading asset bytes',
    async (_label, invalidAssets, digests, error) => {
      const { default: SeaBuild } =
        await import('../../../src/core/resources/builds/sea-build.js');
      const tmpRoot = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'wharfie-sea-asset-invalid-'),
      );
      const build = new SeaBuild({
        name: 'reject-invalid-asset-metadata',
        properties: {
          entryCode: 'void 0;',
          resolveDir: process.cwd(),
          nodeBinaryPath: process.execPath,
          nodeVersion: process.versions.node,
          platform: process.platform,
          architecture: process.arch,
          assets: /** @type {any} */ (invalidAssets),
          assetDigests: /** @type {any} */ (digests),
        },
      });

      try {
        await expect(build.prepareSeaAssets(tmpRoot)).rejects.toThrow(error);
        expect(build.has('embeddedAssetDigests')).toBe(false);
      } finally {
        await fsp.rm(tmpRoot, { force: true, recursive: true });
      }
    },
  );
});

/* eslint-env jest */
/* eslint-disable jsdoc/require-jsdoc */

import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { execFileSync } from 'node:child_process';
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  auditPortableJavaScriptText,
  compileApplicationRevision,
  createBehaviorAssetInputs,
  createDependencyLockInput,
  createSourceTreeInput,
  getTargetIndependentAppContract,
  prepareApplicationRevision,
} from '../../../src/cli/app/compile-application-revision.js';

/** @type {string[]} */
const temporaryDirectories = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => fsp.rm(directory, { force: true, recursive: true })),
  );
});

/** @param {string} prefix - Temporary directory prefix. */
async function makeDirectory(prefix) {
  const directory = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

async function makeRuntimeFixture() {
  const root = await makeDirectory('wharfie-revision-runtime-');
  await Promise.all([
    fsp.mkdir(path.join(root, 'src'), { recursive: true }),
    fsp.mkdir(path.join(root, 'bin'), { recursive: true }),
  ]);
  await Promise.all([
    fsp.writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({ name: '@wharfie/wharfie', version: '1.2.3' }),
    ),
    fsp.writeFile(
      path.join(root, 'src', 'runtime.js'),
      'export const v = 1;\n',
    ),
    fsp.writeFile(path.join(root, 'bin', 'wharfie'), '#!/usr/bin/env node\n'),
  ]);
  return root;
}

/**
 * @param {{ nodeVersion: string, platform: string, architecture: string, libc?: string }[]} [targets] - Build requests.
 * @returns {Record<string, any>} - Strict manifest fixture.
 */
function makeManifest(
  targets = [
    {
      nodeVersion: '24.13.1',
      platform: 'darwin',
      architecture: 'arm64',
    },
  ],
) {
  return {
    schemaVersion: 4,
    app: { id: 'revision-demo' },
    cli: {
      entrypoint: { kind: 'node', path: 'src/cli.js', export: 'main' },
    },
    targets,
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
}

async function makeAppFixture() {
  const root = await makeDirectory('wharfie-revision-app-');
  await fsp.mkdir(path.join(root, 'src'), { recursive: true });
  await Promise.all([
    fsp.writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({ name: 'revision-demo', private: true, type: 'module' }),
    ),
    fsp.writeFile(
      path.join(root, 'wharfie.app.js'),
      'export default { targets: ["build-request-only"] };\n',
    ),
    fsp.writeFile(
      path.join(root, 'src', 'cli.js'),
      'export async function main() { return "one"; }\n',
    ),
    fsp.writeFile(
      path.join(root, 'src', 'activity.js'),
      'export async function greet() { return "hello"; }\n',
    ),
  ]);
  return root;
}

describe('compileApplicationRevision', () => {
  it.each(['.wharfie', 'revision-snapshots'])(
    'survives cleanup of the last snapshot immediately after chmod of %s',
    async (name) => {
      const options = {
        appDir: await makeAppFixture(),
        manifest: makeManifest(),
        runtimeRoot: await makeRuntimeFixture(),
      };
      const first = await prepareApplicationRevision(options);
      const state = path.join(options.appDir, '.wharfie');
      const target = name === '.wharfie' ? state : path.join(state, name);
      const { chmod } = fsp;
      // Remove both parents just before mkdir(revision-snapshots) or mkdtemp.
      const protect = jest
        .spyOn(fsp, 'chmod')
        .mockImplementation(async (dir, mode) => {
          await chmod(dir, mode);
          if (dir === target) await first.cleanup();
        });
      try {
        const second = await compileApplicationRevision(options);
        expect(second.revisionId).toBe(first.revision.revisionId);
        await expect(fsp.stat(state)).rejects.toMatchObject({ code: 'ENOENT' });
      } finally {
        protect.mockRestore();
        await first.cleanup();
      }
    },
  );

  it.each([
    { code: 'ENOENT', attempts: 6 },
    { code: 'EINVAL', attempts: process.platform === 'darwin' ? 6 : 1 },
    { code: 'EACCES', attempts: 1 },
  ])(
    'propagates persistent $code after $attempts allocation attempt(s) and removes empty parents',
    async ({ code, attempts }) => {
      const appDir = await makeAppFixture();
      const runtimeRoot = await makeRuntimeFixture();
      const manifest = makeManifest();
      const failure = Object.assign(new Error(code), { code });
      const allocate = jest.spyOn(fsp, 'mkdtemp');
      for (let i = 0; i < attempts; i++) {
        allocate.mockRejectedValueOnce(failure);
      }
      try {
        await expect(
          compileApplicationRevision({ appDir, manifest, runtimeRoot }),
        ).rejects.toBe(failure);
        expect(allocate).toHaveBeenCalledTimes(attempts);
        await expect(
          fsp.stat(path.join(appDir, '.wharfie')),
        ).rejects.toMatchObject({ code: 'ENOENT' });
      } finally {
        allocate.mockRestore();
      }
    },
  );

  it('builds and executes from a sealed snapshot instead of later authored edits', async () => {
    const appDir = await makeAppFixture();
    const runtimeRoot = await makeRuntimeFixture();
    const sourcePath = path.join(appDir, 'src', 'cli.js');
    const originalSource = await fsp.readFile(sourcePath, 'utf8');
    const prepared = await prepareApplicationRevision({
      appDir,
      manifest: makeManifest(),
      runtimeRoot,
    });

    try {
      expect(prepared.appDir).not.toBe(appDir);
      await fsp.writeFile(
        sourcePath,
        'export async function main() { return "edited"; }\n',
      );
      await expect(
        fsp.readFile(path.join(prepared.appDir, 'src', 'cli.js'), 'utf8'),
      ).resolves.toBe(originalSource);
      await expect(
        fsp.writeFile(
          path.join(prepared.appDir, 'src', 'cli.js'),
          'mutated snapshot',
        ),
      ).rejects.toThrow();

      const changed = await compileApplicationRevision({
        appDir,
        manifest: makeManifest(),
        runtimeRoot,
      });
      expect(changed.revisionId).not.toBe(prepared.revision.revisionId);
    } finally {
      await prepared.cleanup();
    }
  });

  it('rejects transitive source escapes and undeclared installed packages', async () => {
    const appDir = await makeAppFixture();
    const runtimeRoot = await makeRuntimeFixture();
    const outsidePath = path.join(
      path.dirname(appDir),
      `${path.basename(appDir)}-outside.js`,
    );
    temporaryDirectories.push(outsidePath);
    await fsp.writeFile(
      outsidePath,
      'export async function main() { return "outside"; }\n',
    );
    await fsp.writeFile(
      path.join(appDir, 'src', 'cli.js'),
      `export { main } from '../../${path.basename(outsidePath)}';\n`,
    );

    await expect(
      compileApplicationRevision({
        appDir,
        manifest: makeManifest(),
        runtimeRoot,
      }),
    ).rejects.toThrow(/closed portable module graph/i);

    await Promise.all([
      fsp.mkdir(path.join(appDir, 'node_modules', 'rogue'), {
        recursive: true,
      }),
      fsp.writeFile(
        path.join(appDir, 'src', 'cli.js'),
        `import { value } from 'rogue';\nexport async function main() { return value; }\n`,
      ),
    ]);
    await Promise.all([
      fsp.writeFile(
        path.join(appDir, 'node_modules', 'rogue', 'package.json'),
        JSON.stringify({ name: 'rogue', version: '1.0.0', type: 'module' }),
      ),
      fsp.writeFile(
        path.join(appDir, 'node_modules', 'rogue', 'index.js'),
        'export const value = "mutable install";\n',
      ),
    ]);

    await expect(
      compileApplicationRevision({
        appDir,
        manifest: makeManifest(),
        runtimeRoot,
      }),
    ).rejects.toThrow(/outside the immutable app snapshot/i);
  });

  it('keeps installed-runtime graph authority narrow and explicit', async () => {
    const appDir = await makeAppFixture();
    const runtimeRoot = await makeRuntimeFixture();

    await expect(
      prepareApplicationRevision({
        appDir,
        manifest: makeManifest(),
        runtimeRoot,
        trustInstalledRuntimeGraph: true,
      }),
    ).rejects.toThrow(/application and runtime roots to match/i);
    await expect(
      prepareApplicationRevision({
        appDir,
        manifest: makeManifest(),
        runtimeRoot: appDir,
        trustInstalledRuntimeGraph: true,
      }),
    ).rejects.toThrow(/explicit dependency lock/i);
    await expect(fsp.stat(path.join(appDir, '.wharfie'))).rejects.toMatchObject(
      {
        code: 'ENOENT',
      },
    );

    const lockPath = path.join(appDir, 'package-lock.json');
    await Promise.all([
      fsp.writeFile(
        lockPath,
        JSON.stringify({ lockfileVersion: 3, packages: {} }),
      ),
      fsp.writeFile(
        path.join(appDir, 'src', 'cli.js'),
        'export async function main(input) { return import(input.moduleName); }\n',
      ),
    ]);
    const prepared = await prepareApplicationRevision({
      appDir,
      manifest: makeManifest(),
      runtimeRoot: appDir,
      dependencyLockPath: lockPath,
      trustInstalledRuntimeGraph: true,
    });
    await prepared.cleanup();
  });

  it.each([
    {
      name: 'dynamic import',
      source:
        "const modulePath = './dep.js';\nexport async function greet() { return import(modulePath); }\n",
      expected: /runtime-computed import\(\) module specifier/i,
    },
    {
      name: 'CommonJS require',
      source:
        "const modulePath = './dep.cjs';\nexport function greet() { return require(modulePath); }\n",
      expected: /runtime-computed require\(\) module specifier/i,
    },
    {
      name: 'CommonJS require alias',
      source:
        'const nativeRequire = require;\nexport function greet(input) { return nativeRequire(input.moduleName); }\n',
      expected: /references Node's native require as a value/i,
    },
    {
      name: 'assigned CommonJS require alias',
      source:
        'let nativeRequire;\nnativeRequire = require;\nexport function greet(input) { return nativeRequire(input.moduleName); }\n',
      expected: /references Node's native require as a value/i,
    },
    {
      name: 'require.resolve',
      source:
        "const modulePath = './dep.cjs';\nexport function greet() { return require.resolve(modulePath); }\n",
      expected: /uses require\.resolve\(\)/i,
    },
    {
      name: 'require.resolve alias',
      source:
        'const resolveModule = require.resolve;\nexport function greet(input) { return resolveModule(input.moduleName); }\n',
      expected: /accesses require\.resolve/i,
    },
    {
      name: 'module.require',
      source:
        "const modulePath = './dep.cjs';\nexport function greet() { return module.require(modulePath); }\n",
      expected: /uses module\.require\(\)/i,
    },
    {
      name: 'bound module.require alias',
      source:
        'const nativeRequire = module.require.bind(module);\nexport function greet(input) { return nativeRequire(input.moduleName); }\n',
      expected: /accesses module\.require/i,
    },
    {
      name: 'import.meta.resolve',
      source:
        "const modulePath = './dep.js';\nexport function greet() { return import.meta.resolve(modulePath); }\n",
      expected: /uses import\.meta\.resolve\(\)/i,
    },
    {
      name: 'createRequire',
      source:
        "import { createRequire as makeRequire } from 'node:module';\nconst nativeRequire = makeRequire(import.meta.url);\nexport function greet() { return nativeRequire('./dep.cjs'); }\n",
      expected: /imports createRequire from 'node:module'/i,
    },
    {
      name: 'createRequire via named Module import',
      source:
        "import { Module } from 'node:module';\nconst load = Module.createRequire(import.meta.url);\nexport function greet() { return load('./dep.cjs'); }\n",
      expected: /createRequire/i,
    },
    {
      name: 'destructured createRequire',
      source:
        "const { createRequire: makeRequire } = require('node:module');\nconst nativeRequire = makeRequire(import.meta.url);\nexport function greet() { return nativeRequire('./dep.cjs'); }\n",
      expected: /extracts createRequire from 'node:module'/i,
    },
  ])('rejects opaque native module loading through $name', async (fixture) => {
    const appDir = await makeAppFixture();
    const runtimeRoot = await makeRuntimeFixture();
    await Promise.all([
      fsp.writeFile(
        path.join(appDir, 'src', 'activity.js'),
        "export { greet } from './transitive.js';\n",
      ),
      fsp.writeFile(path.join(appDir, 'src', 'transitive.js'), fixture.source),
      fsp.writeFile(
        path.join(appDir, 'src', 'dep.js'),
        'export const value = "esm dependency";\n',
      ),
      fsp.writeFile(
        path.join(appDir, 'src', 'dep.cjs'),
        'module.exports = "CommonJS dependency";\n',
      ),
    ]);

    await expect(
      compileApplicationRevision({
        appDir,
        manifest: makeManifest(),
        runtimeRoot,
      }),
    ).rejects.toThrow(
      new RegExp(
        `src/transitive\\.js:[12]:\\d+.*${fixture.expected.source}`,
        'i',
      ),
    );
  });

  it('allows static properties named require in ordinary and prepared inputs', async () => {
    const appDir = await makeAppFixture();
    const runtimeRoot = await makeRuntimeFixture();
    const source = `export function greet(input) {
  const { require: flag, mainModule } = input;
  const module = { require() { return flag; } };
  class Options { require = input?.require; }
  return { require: true, a: input.require, b: module.require(), c: new Options().require, d: mainModule.require };
}`;
    await fsp.writeFile(path.join(appDir, 'src', 'activity.js'), source);
    await expect(
      compileApplicationRevision({
        appDir,
        manifest: makeManifest(),
        runtimeRoot,
      }),
    ).resolves.toHaveProperty('revisionId');
    expect(() =>
      auditPortableJavaScriptText(source, 'src/activity.js', true),
    ).not.toThrow();
  });

  it.each([
    'return { require };',
    'return { require: require };',
    'return { [require]: true };',
    'return input[require];',
    'return module?.require;',
    'const owner = module; return owner.require(input);',
    'let owner; owner = module; return owner.require(input);',
    'const owner = input ? module : null; return owner.require(input);',
    'const owner = input && module; return owner.require(input);',
    'function load(owner = module) { return owner.require(input); } return load();',
    'const { require: load } = module; return load(input);',
    'let load; ({ require: load } = module); return load(input);',
    'return globalThis.require(input);',
    'return process.mainModule.require(input);',
    'return globalThis.process.mainModule.require(input);',
    'const { mainModule } = process; return mainModule.require(input);',
    'const proc = process; return proc.mainModule.require(input);',
    'return module.parent.require(input);',
    "return require('node:module').prototype.require;",
    "const { Module } = require('node:module'); return new Module('x').require(input);",
  ])('still audits native loaders in property syntax: %s', (body) => {
    for (const prepared of [false, true]) {
      expect(() =>
        auditPortableJavaScriptText(
          `export function greet(input) { ${body} }`,
          'src/activity.js',
          prepared,
        ),
      ).toThrow(/native require as a value|module\.require/);
    }
  });

  it.each([
    "import process from 'node:process'; export const greet = (id) => process.mainModule.require(id);",
    "import { mainModule } from 'process'; export const greet = (id) => mainModule.require(id);",
    "import Module from 'node:module'; export const greet = (id) => new Module('x').require(id);",
    "import { Module } from 'module'; const owner = new Module('x'); export const greet = (id) => owner.require(id);",
  ])('still audits native loaders reached through an import: %s', (source) => {
    for (const prepared of [false, true]) {
      expect(() =>
        auditPortableJavaScriptText(source, 'src/activity.js', prepared),
      ).toThrow(/module\.require/);
    }
  });

  it.each([
    "import { Module } from 'node:module'; export const load = Module.createRequire('/x');",
    "import { default as M } from 'node:module'; export const load = M.createRequire('/x');",
    "import * as ns from 'module'; export const load = ns.Module.createRequire('/x');",
    "import { Module } from 'node:module'; const { createRequire: make } = Module; export const load = make('/x');",
    "const { Module } = require('node:module'); exports.load = Module.createRequire('/x');",
    "const { Module: M } = require('module'); exports.load = M['createRequire']('/x');",
    "let m; m = require('node:module'); exports.load = m.createRequire('/x');",
    "let m; m = require('node:module'); let make; ({ createRequire: make } = m); exports.load = make('/x');",
    "let make; ({ createRequire: make } = require('node:module')); exports.load = make('/x');",
    "exports.load = module.constructor.createRequire('/x');",
    "const createRequire = 'createRequire'; const { [createRequire]: make } = require('module'); exports.make = make;",
    "export { createRequire as require } from 'node:module';",
  ])('refuses createRequire however Module is reached: %s', (source) => {
    for (const prepared of [false, true]) {
      expect(() =>
        auditPortableJavaScriptText(source, 'src/activity.js', prepared),
      ).toThrow(/createRequire from 'node:module'/);
    }
  });

  it.each([
    'function load() {} export { load as require };',
    "import { require as load } from './loader.js'; export const greet = load;",
    "export { require } from './loader.js';",
    "export { require as load } from './loader.js';",
    "export * as require from './loader.js';",
    'export type Hook = (require: string) => void;',
    'type require = string; export type { require };',
    "import type { createRequire } from 'node:module'; export type Factory = typeof createRequire;",
    "import { type createRequire, builtinModules } from 'node:module'; export const names = builtinModules;",
    "export { type createRequire as require } from 'node:module';",
    'declare const require: (name: string) => unknown; export const fs = require("node:fs");',
    'export interface Hook { run(require: string): void; [require: string]: unknown; }',
    'export function on(require: string): void; export function on(hook: any) { return hook; }',
    'export const on = (hook: unknown) => hook as (require: string) => void;',
    'const factory = { createRequire() {} }; export const made = factory.createRequire();',
  ])('allows names that are not references to a loader: %s', (source) => {
    for (const prepared of [false, true]) {
      expect(() =>
        auditPortableJavaScriptText(source, 'src/activity.ts', prepared),
      ).not.toThrow();
    }
  });

  it.each([
    'export type Hook = (require: string) => void; export const load = require as Hook;',
    "export { require } from './loader.js'; export const load = (id: string) => require(id);",
    "import { require as load } from './loader.js'; export const greet = () => load(require);",
    'function load() {} export { load as require }; export const native = [require];',
    'declare const require: (name: string) => unknown; export const load = (id: string) => require(id);',
    "import type { require } from './loader.js'; export const native = require;",
    "import { type require } from './loader.js'; export const load = (id: string) => require(id);",
    'export enum Values { Value = require(name) }',
    'export namespace Commands { export const load = require; }',
  ])('still audits native require beside such a name: %s', (source) => {
    for (const prepared of [false, true]) {
      expect(() =>
        auditPortableJavaScriptText(source, 'src/activity.ts', prepared),
      ).toThrow(/native require as a value|runtime-computed require/);
    }
  });

  // Without a declaration the export is a syntax error, so the parser refuses
  // it first. An ambient declaration parses, but still names Node's loader.
  it.each([
    {
      stage: 'parser',
      source: 'export { require };',
      expected: /could not be parsed .*: Export 'require' is not defined/,
    },
    {
      stage: 'reference audit',
      source:
        'declare const require: (name: string) => unknown; export { require };',
      expected: /references Node's native require as a value/,
    },
  ])(
    'refuses an exported native require in the $stage',
    ({ source, expected }) => {
      for (const prepared of [false, true]) {
        expect(() =>
          auditPortableJavaScriptText(source, 'src/activity.ts', prepared),
        ).toThrow(expected);
      }
    },
  );

  it('allows graph-visible literal imports and locally shadowed loader names', async () => {
    const appDir = await makeAppFixture();
    const runtimeRoot = await makeRuntimeFixture();
    await Promise.all([
      fsp.writeFile(
        path.join(appDir, 'src', 'cli.js'),
        "const dep = require('./dep.cjs');\nexport async function main() { return (await import('./dep.js')).value + dep; }\n",
      ),
      fsp.writeFile(
        path.join(appDir, 'src', 'activity.js'),
        `function require(value) { return value; }
const module = { require(value) { return value; } };
export function greet(input) {
  const localRequire = require;
  return localRequire(input.moduleName) + module.require(input.moduleName);
}
`,
      ),
      fsp.writeFile(
        path.join(appDir, 'src', 'dep.js'),
        'export const value = "esm dependency";\n',
      ),
      fsp.writeFile(
        path.join(appDir, 'src', 'dep.cjs'),
        'module.exports = "CommonJS dependency";\n',
      ),
    ]);

    await expect(
      compileApplicationRevision({
        appDir,
        manifest: makeManifest(),
        runtimeRoot,
      }),
    ).resolves.toEqual(
      expect.objectContaining({
        contract: expect.objectContaining({ app: { id: 'revision-demo' } }),
      }),
    );
  });

  it('rejects declared entrypoints in revision-excluded directories', async () => {
    const appDir = await makeAppFixture();
    const runtimeRoot = await makeRuntimeFixture();
    await fsp.mkdir(path.join(appDir, 'dist'), { recursive: true });
    await fsp.writeFile(
      path.join(appDir, 'dist', 'cli.js'),
      'export async function main() {}\n',
    );
    const manifest = makeManifest();
    manifest.cli.entrypoint.path = 'dist/cli.js';

    await expect(
      compileApplicationRevision({ appDir, manifest, runtimeRoot }),
    ).rejects.toThrow(/excluded from immutable application revisions/i);
  });

  it('excludes the physical output directory through parent and case aliases in both passes', async () => {
    const appDir = await makeAppFixture();
    const runtimeRoot = await makeRuntimeFixture();
    const alias = await makeDirectory('wharfie-output-alias-');
    const parent = path.join(alias, 'parent');
    await fsp.symlink(path.dirname(appDir), parent, 'dir');
    const options = { appDir, manifest: makeManifest(), runtimeRoot };
    const baseline = await compileApplicationRevision(options);
    const actual = path.join(appDir, 'Build');
    await fsp.mkdir(actual);
    await fsp.writeFile(path.join(actual, 'previous'), 'previous artifact');
    const caseInsensitive = await fsp.stat(path.join(appDir, 'build')).then(
      () => true,
      () => false,
    );
    const outputDir = path.join(
      parent,
      path.basename(appDir),
      caseInsensitive ? 'build' : 'Build',
    );
    const deployment = await prepareApplicationRevision({
      ...options,
      outputDir: alias,
      operatorOutputDir: outputDir,
    });
    try {
      expect(deployment.revision).toEqual(baseline);
      expect(await fsp.readdir(deployment.appDir)).not.toContain('Build');
    } finally {
      await deployment.cleanup();
    }
    expect(await compileApplicationRevision({ ...options, outputDir })).toEqual(
      baseline,
    );
    expect(await createSourceTreeInput(appDir, { outputDir })).toEqual(
      baseline.inputs.source,
    );
    if (!caseInsensitive) {
      await fsp.mkdir(path.join(appDir, 'build'));
      await fsp.writeFile(path.join(appDir, 'build', 'source.js'), 'void 0;');
      expect(await createSourceTreeInput(appDir, { outputDir })).not.toEqual(
        baseline.inputs.source,
      );
    }
  });

  it('excludes only the selected output link to an external directory', async () => {
    const appDir = await makeAppFixture();
    const runtimeRoot = await makeRuntimeFixture();
    const options = { appDir, runtimeRoot, manifest: makeManifest() };
    const baseline = await compileApplicationRevision(options);
    const external = await makeDirectory('wharfie-output-external-');
    await fsp.writeFile(path.join(external, 'previous'), 'prior artifact');
    const outputDir = path.join(appDir, 'out');
    await fsp.symlink(external, outputDir, 'dir');
    expect(await compileApplicationRevision({ ...options, outputDir })).toEqual(
      baseline,
    );
    expect(
      await compileApplicationRevision({
        ...options,
        operatorOutputDir: outputDir,
      }),
    ).toEqual(baseline);
    await fsp.symlink(external, path.join(appDir, 'other'), 'dir');
    await expect(
      compileApplicationRevision({ ...options, outputDir }),
    ).rejects.toThrow(/'other' must not be a symbolic link/);
  });

  it('excludes an external output link selected through an alias of the app', async () => {
    const appDir = await makeAppFixture();
    const runtimeRoot = await makeRuntimeFixture();
    const options = { appDir, runtimeRoot, manifest: makeManifest() };
    const baseline = await compileApplicationRevision(options);
    const external = await makeDirectory('wharfie-output-external-');
    await fsp.writeFile(path.join(external, 'previous'), 'prior artifact');
    const link = path.join(appDir, 'out');
    await fsp.symlink(external, link, 'dir');
    const alias = await makeDirectory('wharfie-output-alias-');
    const parent = path.join(alias, 'link-to-parent');
    await fsp.symlink(path.dirname(appDir), parent, 'dir');
    const aliasedApp = path.join(parent, path.basename(appDir));
    const outputDir = path.join(aliasedApp, 'out');

    for (const output of [{ outputDir }, { operatorOutputDir: outputDir }]) {
      expect(
        await compileApplicationRevision({ ...options, ...output }),
      ).toEqual(baseline);
    }
    // The app can also be the aliased side.
    expect(
      await createSourceTreeInput(aliasedApp, { outputDir: link }),
    ).toEqual(baseline.inputs.source);

    // The same name elsewhere and other links to the same target still fail.
    for (const other of ['src/out', 'other']) {
      const otherPath = path.join(appDir, other);
      await fsp.symlink(external, otherPath, 'dir');
      await expect(
        compileApplicationRevision({ ...options, outputDir }),
      ).rejects.toThrow(`'${other}' must not be a symbolic link`);
      await fsp.unlink(otherPath);
    }
  });

  it.each(['src', '.'])(
    'does not redirect an output exclusion through an ignored dist link to %s',
    async (target) => {
      const appDir = await makeAppFixture();
      const runtimeRoot = await makeRuntimeFixture();
      const external = await makeDirectory('wharfie-output-external-');
      const logicalPath = path.posix.join(target, 'out');
      const link = path.join(appDir, logicalPath);
      const baseline = await createSourceTreeInput(appDir);
      await fsp.symlink(external, link, 'dir');
      await fsp.symlink(target, path.join(appDir, 'dist'), 'dir');
      const direct = await createSourceTreeInput(appDir, { outputDir: link });
      expect(direct).toEqual(baseline);

      const outputDir = path.join(appDir, 'dist', 'out');
      const message = `'${logicalPath}' must not be a symbolic link`;
      const source = createSourceTreeInput(appDir, { outputDir });
      await expect(source).rejects.toThrow(message);
      await expect(
        compileApplicationRevision({
          appDir,
          runtimeRoot,
          manifest: makeManifest(),
          operatorOutputDir: outputDir,
        }),
      ).rejects.toThrow(message);
    },
  );

  it('refuses to exclude the app root or follow an output link into source', async () => {
    const appDir = await makeAppFixture();
    const link = path.join(appDir, 'dist');
    await fsp.symlink('src', link, 'dir');
    await fsp.mkdir(path.join(appDir, 'src', 'nested'));
    for (const outputDir of [appDir, link, path.join(link, 'nested')]) {
      await expect(
        createSourceTreeInput(appDir, { outputDir }),
      ).rejects.toThrow(/distinct, non-symbolic directory/);
    }
  });

  it('keeps target and output changes out while fencing source changes', async () => {
    const appDir = await makeAppFixture();
    const runtimeRoot = await makeRuntimeFixture();
    const outputDir = path.join(appDir, 'dist');
    await fsp.mkdir(outputDir);

    const first = await compileApplicationRevision({
      appDir,
      manifest: makeManifest(),
      outputDir,
      runtimeRoot,
    });

    await Promise.all([
      fsp.writeFile(path.join(outputDir, 'old-artifact'), 'ignored output'),
      fsp.mkdir(path.join(appDir, '.wharfie'), { recursive: true }),
      fsp.writeFile(
        path.join(appDir, 'wharfie.app.js'),
        'export default { targets: ["another-build-request"] };\n',
      ),
    ]);
    await fsp.writeFile(
      path.join(appDir, '.wharfie', 'runtime-state'),
      'ignored mutable state',
    );
    const second = await compileApplicationRevision({
      appDir,
      manifest: makeManifest([
        {
          nodeVersion: '24.13.1',
          platform: 'linux',
          architecture: 'x64',
          libc: 'glibc',
        },
      ]),
      outputDir,
      runtimeRoot,
    });

    expect(second.revisionId).toBe(first.revisionId);
    expect(second.contract).not.toHaveProperty('targets');

    await fsp.writeFile(
      path.join(appDir, 'src', 'cli.js'),
      'export async function main() { return "two"; }\n',
    );
    const changed = await compileApplicationRevision({
      appDir,
      manifest: makeManifest(),
      outputDir,
      runtimeRoot,
    });
    expect(changed.revisionId).not.toBe(first.revisionId);
  });

  it('binds static workflow definitions into the immutable revision contract', async () => {
    const appDir = await makeAppFixture();
    const runtimeRoot = await makeRuntimeFixture();
    const first = await compileApplicationRevision({
      appDir,
      manifest: makeManifest(),
      runtimeRoot,
    });
    const workflowManifest = makeManifest();
    workflowManifest.workflows = {
      'greet-later': {
        steps: [
          {
            id: 'greet',
            kind: 'activity',
            activity: 'greet',
            input: { kind: 'workflow-input' },
          },
          { id: 'pause', kind: 'timer', delayMs: 1_000 },
          { id: 'approved', kind: 'signal' },
          {
            id: 'greet-again',
            kind: 'activity',
            activity: 'greet',
            input: { kind: 'step-output', step: 'approved' },
          },
        ],
      },
    };

    const changed = await compileApplicationRevision({
      appDir,
      manifest: workflowManifest,
      runtimeRoot,
    });

    expect(changed.revisionId).not.toBe(first.revisionId);
    expect(changed.contract.workflows).toEqual(workflowManifest.workflows);
  });

  it('binds the durable CLI projection into immutable revision identity', async () => {
    const appDir = await makeAppFixture();
    const runtimeRoot = await makeRuntimeFixture();
    const manifest = makeManifest();
    manifest.workflows = {
      greet: {
        steps: [
          {
            id: 'greet',
            kind: 'activity',
            activity: 'greet',
            input: { kind: 'workflow-input' },
          },
        ],
      },
    };
    manifest.cli.durable = {
      workflow: 'greet',
      export: 'toDurableInput',
    };
    const first = await compileApplicationRevision({
      appDir,
      manifest,
      runtimeRoot,
    });

    const changedManifest = structuredClone(manifest);
    changedManifest.cli.durable.export = 'toOtherDurableInput';
    const changed = await compileApplicationRevision({
      appDir,
      manifest: changedManifest,
      runtimeRoot,
    });

    expect(first.contract.cli.durable).toEqual(manifest.cli.durable);
    expect(changed.revisionId).not.toBe(first.revisionId);
  });

  it('locks dependency, runtime, and named behavior-asset bytes', async () => {
    const appDir = await makeAppFixture();
    const runtimeRoot = await makeRuntimeFixture();
    const assetPath = path.join(appDir, 'policy.txt');
    const lockPath = path.join(appDir, 'package-lock.json');
    await Promise.all([
      fsp.writeFile(assetPath, 'allow one\n'),
      fsp.writeFile(
        lockPath,
        JSON.stringify({ packages: {}, lockfileVersion: 3 }),
      ),
    ]);

    const first = await compileApplicationRevision({
      appDir,
      manifest: makeManifest(),
      assets: { policy: assetPath },
      runtimeRoot,
    });

    await fsp.writeFile(assetPath, 'allow two\n');
    const changedAsset = await compileApplicationRevision({
      appDir,
      manifest: makeManifest(),
      assets: { policy: assetPath },
      runtimeRoot,
    });
    expect(changedAsset.revisionId).not.toBe(first.revisionId);

    await fsp.writeFile(
      path.join(runtimeRoot, 'src', 'runtime.js'),
      'export const v = 2;\n',
    );
    const changedRuntime = await compileApplicationRevision({
      appDir,
      manifest: makeManifest(),
      assets: { policy: assetPath },
      runtimeRoot,
    });
    expect(changedRuntime.revisionId).not.toBe(changedAsset.revisionId);

    await fsp.writeFile(
      lockPath,
      JSON.stringify({ lockfileVersion: 3, packages: {}, changed: true }),
    );
    const changedLock = await compileApplicationRevision({
      appDir,
      manifest: makeManifest(),
      assets: { policy: assetPath },
      runtimeRoot,
    });
    expect(changedLock.revisionId).not.toBe(changedRuntime.revisionId);
  });

  it('excludes only known runtime documentation from application revision identity', async () => {
    const appDir = await makeAppFixture();
    const runtimeRoot = await makeRuntimeFixture();
    const runtimeReadmes = [
      path.join(runtimeRoot, 'src', 'README.md'),
      path.join(runtimeRoot, 'src', 'cli', 'README.md'),
      path.join(runtimeRoot, 'src', 'core', 'README.md'),
    ];
    await Promise.all([
      fsp.mkdir(path.join(runtimeRoot, 'src', 'cli')),
      fsp.mkdir(path.join(runtimeRoot, 'src', 'core')),
    ]);
    await Promise.all(
      runtimeReadmes.map((runtimeReadme) =>
        fsp.writeFile(runtimeReadme, 'runtime guide one\n'),
      ),
    );

    const first = await compileApplicationRevision({
      appDir,
      manifest: makeManifest(),
      runtimeRoot,
    });

    await Promise.all(
      runtimeReadmes.map((runtimeReadme) =>
        fsp.writeFile(runtimeReadme, 'runtime guide two\n'),
      ),
    );
    const documentationChanged = await compileApplicationRevision({
      appDir,
      manifest: makeManifest(),
      runtimeRoot,
    });
    expect(documentationChanged.revisionId).toBe(first.revisionId);

    const runtimeMarkdown = path.join(
      runtimeRoot,
      'src',
      'runtime-template.md',
    );
    await fsp.writeFile(runtimeMarkdown, 'runtime content one\n');
    const runtimeMarkdownAdded = await compileApplicationRevision({
      appDir,
      manifest: makeManifest(),
      runtimeRoot,
    });
    expect(runtimeMarkdownAdded.revisionId).not.toBe(first.revisionId);

    await fsp.writeFile(runtimeMarkdown, 'runtime content two\n');
    const runtimeMarkdownChanged = await compileApplicationRevision({
      appDir,
      manifest: makeManifest(),
      runtimeRoot,
    });
    expect(runtimeMarkdownChanged.revisionId).not.toBe(
      runtimeMarkdownAdded.revisionId,
    );
  });

  it.each([
    'dependencies',
    'devDependencies',
    'optionalDependencies',
    'peerDependencies',
    'externalPackages',
  ])('reports the missing app lock when preparing %s', async (key) => {
    const appDir = await makeAppFixture();
    const runtimeRoot = await makeRuntimeFixture();
    const manifest = makeManifest();
    if (key === 'externalPackages') {
      manifest.activities.greet.externalPackages = [
        { name: 'sharp', version: '1.2.3' },
      ];
    } else {
      await fsp.writeFile(
        path.join(appDir, 'package.json'),
        JSON.stringify({ type: 'module', [key]: { sharp: '1.2.3' } }),
      );
    }
    await expect(
      compileApplicationRevision({ appDir, manifest, runtimeRoot }),
    ).rejects.toMatchObject({
      message:
        'Application dependencies require a package-lock.json with lockfileVersion 3.',
    });
    await expect(fsp.stat(path.join(appDir, '.wharfie'))).rejects.toMatchObject(
      { code: 'ENOENT' },
    );
  });

  it('checks declared dependencies when package.json is a named build asset', async () => {
    const appDir = await makeAppFixture();
    const runtimeRoot = await makeRuntimeFixture();
    const metadata = path.join(appDir, 'package.json');
    await fsp.writeFile(
      metadata,
      JSON.stringify({ type: 'module', dependencies: { sharp: '1.2.3' } }),
    );
    await expect(
      compileApplicationRevision({
        appDir,
        manifest: makeManifest(),
        runtimeRoot,
        assets: { metadata },
      }),
    ).rejects.toThrow(/require a package-lock\.json/);
  });

  it('seals an empty lock without package.json but rejects unreadable metadata', async () => {
    const appDir = await makeAppFixture();
    const runtimeRoot = await makeRuntimeFixture();
    const manifest = makeManifest();
    const metadata = path.join(appDir, 'package.json');
    await fsp.unlink(metadata);
    const prepared = await prepareApplicationRevision({
      appDir,
      manifest,
      runtimeRoot,
    });
    try {
      expect(
        JSON.parse(await fsp.readFile(prepared.dependencyLock.path, 'utf8')),
      ).toEqual({ lockfileVersion: 3, packages: {} });
      expect(prepared.dependencyLock.input).toEqual(
        await createDependencyLockInput(appDir, manifest),
      );
    } finally {
      await prepared.cleanup();
    }

    await fsp.mkdir(metadata);
    await expect(
      compileApplicationRevision({ appDir, manifest, runtimeRoot }),
    ).rejects.toThrow(/Application package\.json must be a regular file/);
  });

  it('requires exact locked external packages and dependency declarations', async () => {
    const appDir = await makeAppFixture();
    const contract = getTargetIndependentAppContract({
      ...makeManifest(),
      activities: {
        greet: {
          entrypoint: {
            kind: 'node',
            path: 'src/activity.js',
            export: 'greet',
          },
          externalPackages: [{ name: 'sharp', version: '1.2.3' }],
        },
      },
    });

    await expect(createDependencyLockInput(appDir, contract)).rejects.toThrow(
      'require a package-lock.json',
    );

    const lockPath = path.join(appDir, 'package-lock.json');
    await fsp.writeFile(
      lockPath,
      JSON.stringify({
        lockfileVersion: 3,
        packages: {
          '': { dependencies: { sharp: '^1.0.0' } },
          'node_modules/sharp': { version: '1.2.2' },
        },
      }),
    );
    await expect(createDependencyLockInput(appDir, contract)).rejects.toThrow(
      "must lock exact external version '1.2.3'",
    );

    await fsp.writeFile(
      lockPath,
      JSON.stringify({
        lockfileVersion: 3,
        packages: {
          '': { devDependencies: { sharp: '1.2.3' } },
          'node_modules/sharp': { version: '1.2.3' },
        },
      }),
    );
    await expect(createDependencyLockInput(appDir, contract)).rejects.toThrow(
      "must declare external 'sharp' as a production or optional dependency",
    );

    await fsp.writeFile(
      lockPath,
      JSON.stringify({
        lockfileVersion: 3,
        packages: {
          '': { dependencies: { sharp: '^1.0.0' } },
          'node_modules/sharp': { version: '1.2.3' },
        },
      }),
    );
    await expect(createDependencyLockInput(appDir, contract)).resolves.toEqual(
      expect.objectContaining({
        format: 'wharfie-npm-package-lock-v3-closure-v1',
      }),
    );
  });

  it('rejects an enclosing workspace lock until its package root is explicit', async () => {
    const workspaceDir = await makeDirectory('wharfie-workspace-lock-');
    const appDir = path.join(workspaceDir, 'apps', 'revision-demo');
    await fsp.mkdir(appDir, { recursive: true });
    await Promise.all([
      fsp.writeFile(
        path.join(appDir, 'package.json'),
        JSON.stringify({
          name: 'revision-demo',
          private: true,
          dependencies: { sharp: '1.2.3' },
        }),
      ),
      fsp.writeFile(
        path.join(workspaceDir, 'package-lock.json'),
        JSON.stringify({
          lockfileVersion: 3,
          packages: {
            '': { dependencies: { sharp: '1.2.3' } },
            'node_modules/sharp': { version: '1.2.3' },
          },
        }),
      ),
    ]);

    await expect(
      createDependencyLockInput(
        appDir,
        getTargetIndependentAppContract(makeManifest()),
      ),
    ).rejects.toThrow(/require a package-lock\.json/i);
  });

  it('rejects source symlinks and noncanonical behavior asset names', async () => {
    const appDir = await makeAppFixture();
    const runtimeRoot = await makeRuntimeFixture();
    const externalFile = path.join(
      await makeDirectory('wharfie-external-'),
      'x',
    );
    await fsp.writeFile(externalFile, 'outside');
    await fsp.symlink(externalFile, path.join(appDir, 'src', 'linked.js'));

    await expect(
      compileApplicationRevision({
        appDir,
        manifest: makeManifest(),
        runtimeRoot,
      }),
    ).rejects.toThrow('must not be a symbolic link');

    await expect(
      createBehaviorAssetInputs({ 'Not Canonical': externalFile }),
    ).rejects.toThrow('canonical logical ID');
  });

  it("applies an application's own tsconfig.json but refuses files it maps from outside", async () => {
    const parentDir = await makeDirectory('wharfie-tsconfig-');
    const appDir = path.join(parentDir, 'my-app');
    const runtimeRoot = await makeRuntimeFixture();
    await fsp.mkdir(path.join(appDir, 'src'), { recursive: true });
    /** @param {string} file @param {string} contents */
    const write = (file, contents) =>
      fsp.writeFile(path.join(parentDir, file), contents);
    await write('private.js', 'export const value = "PRIVATE_SENTINEL";\n');
    await write('my-app/package.json', '{"name":"demo","type":"module"}');
    await write('my-app/src/value.js', 'export const value = "own";\n');
    await write('my-app/src/activity.js', 'export async function run() {}\n');
    await write(
      'my-app/src/cli.js',
      "import { value } from '#lib/value';\nexport const main = () => value;\n",
    );
    const compile = () =>
      compileApplicationRevision({
        appDir,
        manifest: makeManifest(),
        runtimeRoot,
      });

    await write(
      'my-app/tsconfig.json',
      '{"compilerOptions":{"paths":{"#lib/*":["./src/*"]}}}',
    );
    expect((await compile()).revisionId).toMatch(/^wrv1_/);

    // A parent's settings are not part of the application.
    await fsp.rm(path.join(appDir, 'tsconfig.json'));
    await write(
      'tsconfig.json',
      '{"compilerOptions":{"paths":{"*":["./private.js"]}}}',
    );
    await expect(compile()).rejects.toThrow(
      'outside the immutable app snapshot',
    );
  });

  it('terminates the alias audit when var declarations share a binding', () => {
    // Bound the regression even if the synchronous analysis stops converging.
    const compiler = new URL(
      '../../../src/cli/app/compile-application-revision.js',
      import.meta.url,
    );
    const script = `
      import { auditPortableJavaScriptText as audit } from ${JSON.stringify(compiler.href)};
      const source = "function f(other) { var p = process; var p = other; var p = globalThis; return p; }";
      audit(source, 'cli.js');
      audit(source, 'cli.js', true);
      console.log('done');
    `;
    expect(
      execFileSync(process.execPath, ['--input-type=module', '-e', script], {
        encoding: 'utf8',
        timeout: 10000,
        killSignal: 'SIGKILL',
      }),
    ).toBe('done\n');
  });

  it('refuses a loader from process.getBuiltinModule only for prepared inputs', () => {
    for (const source of [
      `export const f = () => process.getBuiltinModule('node:module').createRequire('/tmp/x');`,
      `export const f = () => { const { createRequire } = process.getBuiltinModule('module'); return createRequire; };`,
      `export const f = () => globalThis.process.getBuiltinModule('node:module').createRequire('/tmp/x');`,
      `import p from 'node:process'; export const f = () => p.getBuiltinModule('node:module').createRequire('/tmp/x');`,
      `export const f = (name) => process.getBuiltinModule(name);`,
      `export const f = (fn) => fn(process.getBuiltinModule);`,
      `export const f = () => { const g = process.getBuiltinModule; return g('node:module'); };`,
    ]) {
      expect(() =>
        auditPortableJavaScriptText(source, 'src/cli.js', true),
      ).toThrow();
      expect(() =>
        auditPortableJavaScriptText(source, 'src/cli.js'),
      ).not.toThrow();
    }
    // Literal non-module builtin checks remain allowed.
    expect(() =>
      auditPortableJavaScriptText(
        `export const f = () => (typeof process.getBuiltinModule === 'function' ? process.getBuiltinModule('node:fs') : null);`,
        'src/cli.js',
        true,
      ),
    ).not.toThrow();
  });
});

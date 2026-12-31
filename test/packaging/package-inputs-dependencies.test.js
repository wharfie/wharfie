/* eslint-env jest */

import { jest } from '@jest/globals';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { prepareInputs } from '../../../src/cli/app/package-inputs/prepare.js';
import {
  createProject,
  publishPackages,
  SENTINEL,
} from '../../helpers/package-inputs-project.js';

jest.setTimeout(60_000);

/** @type {import('../../helpers/package-inputs-project.js').Project} */
let project;

beforeEach(() => {
  project = createProject();
  project.declaration.assets = {};
  project.declaration.dependencies = ['zip'];
  project.write(
    'src/cli.ts',
    `import zip from 'zip'; export const main = () => console.log(zip());`,
  );
  project.save();
});

afterEach(() => {
  jest.restoreAllMocks();
  project.remove();
});

/**
 * @param {Record<string, import('../../helpers/package-inputs-project.js').Package>} packages
 * @param {string[]} [roots]
 */
async function publish(packages, roots = ['zip']) {
  return jest
    .spyOn(globalThis, 'fetch')
    .mockImplementation(await publishPackages(project, packages, roots));
}

test('bundles the locked closure without running it or reading node_modules', async () => {
  await publish({
    zip: {
      manifest: { dependencies: { bytes: '^1.0.0' } },
      files: {
        'index.js': `const { inspect } = require('node:util');
          module.exports = () => inspect(require('bytes').list);`,
        'unused.js': SENTINEL,
      },
    },
    bytes: {
      manifest: {
        type: 'module',
        exports: './main.js',
        scripts: { prepare: 'exit 1', test: 'exit 1' },
      },
      files: {
        'main.js': `import fs from 'node:fs';
          globalThis.loaded = fs.existsSync(${JSON.stringify(project.root)});
          export const list = ['locked'];`,
      },
    },
    unrelated: { files: { 'index.js': SENTINEL } },
  });
  // A modified installation must neither be used nor noticed.
  project.write('node_modules/zip/index.js', project.probe);
  project.write('node_modules/zip/package.json', '{"version":"9.9.9"}');

  const receipt = await prepareInputs(project.dir, 'prepared');
  expect(receipt.embedded.packages).toEqual([
    {
      name: 'bytes',
      version: '1.2.3',
      integrity: expect.stringMatching(/^sha512-/u),
    },
    {
      name: 'zip',
      version: '1.2.3',
      integrity: expect.stringMatching(/^sha512-/u),
    },
  ]);
  expect(JSON.stringify(receipt)).not.toContain('registry.example');
  expect(globalThis).not.toHaveProperty('loaded');
  expect(existsSync(project.ran)).toBe(false);
  expect(project.read('prepared/cli.cjs')).not.toContain(SENTINEL);

  const module = pathToFileURL(path.join(project.dir, 'prepared/cli.cjs')).href;
  expect(
    execFileSync(
      process.execPath,
      ['--input-type=module', '-e', `(await import('${module}')).main([])`],
      { cwd: '/', encoding: 'utf8' },
    ),
  ).toBe("[ 'locked' ]\n");
});

test('imports a compiled CommonJS package as Node does from each ES module', async () => {
  await publish(
    {
      zip: {
        files: {
          'index.js': `Object.defineProperty(exports, '__esModule', { value: true });
            exports.default = class Queue {};`,
        },
      },
      relay: {
        manifest: {
          type: 'module',
          exports: './main.js',
          dependencies: { zip: '^1.0.0' },
        },
        files: {
          'main.js': `import zip from 'zip'; export const kind = typeof zip;`,
        },
      },
    },
    ['relay', 'zip'],
  );
  project.declaration.dependencies = ['relay', 'zip'];
  project.write(
    'src/cli.ts',
    `import zip from 'zip';
     import { kind } from 'relay';
     export const main = () => console.log(typeof zip, typeof zip.default, kind);`,
  );
  project.save();
  await prepareInputs(project.dir, 'prepared');
  const module = pathToFileURL(path.join(project.dir, 'prepared/cli.cjs')).href;
  expect(
    execFileSync(
      process.execPath,
      ['--input-type=module', '-e', `(await import('${module}')).main([])`],
      { cwd: '/', encoding: 'utf8' },
    ),
  ).toBe('object function object\n');
});

const simple = { 'index.js': 'module.exports = () => 1;' };
test.each([
  [
    'an archive that differs from the lock',
    { zip: { files: simple, tamper: true } },
    /SHA-512 integrity mismatch/u,
  ],
  [
    'an install script',
    { zip: { files: simple, lock: { hasInstallScript: true } } },
    /zip@1\.2\.3: it has an install script/u,
  ],
  [
    'a platform-specific package',
    { zip: { files: simple, manifest: { os: [process.platform] } } },
    /only some platforms/u,
  ],
  [
    'a dependency for another platform',
    {
      zip: {
        files: simple,
        manifest: { optionalDependencies: { watcher: '^1.0.0' } },
      },
      watcher: { files: simple, manifest: { os: ['aix'] } },
    },
    /watcher, used by zip@1\.2\.3: it supports only some platforms/u,
  ],
  [
    'a native addon',
    {
      zip: {
        files: {
          'index.js': `module.exports = require('./addon.node');`,
          'addon.node': 'x',
        },
      },
    },
    /Cannot bundle .*addon\.node/u,
  ],
  [
    'a computed import',
    {
      zip: {
        files: {
          'index.js': `module.exports = () => require(process.argv[2]);`,
        },
      },
    },
    /node_modules\/zip\/index\.js.*runtime-computed require/u,
  ],
  [
    'code that finds its own files',
    {
      zip: {
        files: {
          'index.js': `module.exports = () => require('fs').readFileSync(__dirname + '/data');`,
        },
      },
    },
    /uses __dirname to find its own files/u,
  ],
  [
    'a dependency that reads its own location through a suffixed import',
    {
      zip: {
        files: {
          'index.js': `module.exports = require('./read.js?variant');`,
          'read.js': `module.exports = () => __dirname;`,
        },
      },
    },
    /node_modules\/zip\/read\.js:1 uses __dirname/u,
  ],
  [
    'an optional package missing from the lock',
    {
      zip: {
        files: {
          'index.js': `let x; try { x = require('faster-zip'); } catch {} module.exports = () => x;`,
        },
      },
    },
    /can load faster-zip, which package-lock\.json does not provide/u,
  ],
  [
    'archive paths that differ only by Unicode form',
    {
      zip: {
        files: { ...simple, 'a.js': '1', 'b.js': '2' },
        rename: {
          'package/a.js': 'package/caf\u00e9.js',
          'package/b.js': 'package/cafe\u0301.js',
        },
      },
    },
    /only by case or Unicode form/u,
  ],
  [
    'archive paths that differ only by case',
    {
      zip: {
        files: { ...simple, 'other.js': '1' },
        rename: { 'package/other.js': 'package/INDEX.js' },
      },
    },
    /only by case or Unicode form/u,
  ],
])('refuses %s', async (_name, packages, message) => {
  await publish(packages);
  const failure = await prepareInputs(project.dir, 'prepared').catch(
    (error) => error,
  );
  expect(failure.message).toMatch(message);
  expect(failure.message).not.toContain(project.root);
  expect(existsSync(path.join(project.dir, 'prepared'))).toBe(false);
});

test('refuses an older lock format and says how to convert it', async () => {
  const fetch = await publish({ zip: { files: simple } });
  const lock = JSON.parse(project.read('package-lock.json'));
  for (const older of [
    { ...lock, lockfileVersion: 2 },
    { lockfileVersion: 1 },
  ]) {
    project.write('package-lock.json', JSON.stringify(older));
    await expect(prepareInputs(project.dir)).rejects.toThrow(
      /^package-lock\.json must use lockfileVersion 3\. Run npm install --lockfile-version 3/u,
    );
  }
  expect(fetch).not.toHaveBeenCalled();
});

test('requires package.json and package-lock.json to agree on each package', async () => {
  const fetch = await publish({ zip: { files: simple } });
  const manifest = JSON.parse(project.read('package.json'));
  project.write(
    'package.json',
    JSON.stringify({ ...manifest, dependencies: { zip: '^2.0.0' } }),
  );
  await expect(prepareInputs(project.dir)).rejects.toThrow(
    /disagree about zip/u,
  );
  project.write(
    'package.json',
    JSON.stringify({ devDependencies: { zip: '^1.0.0' } }),
  );
  await expect(prepareInputs(project.dir)).rejects.toThrow(
    /zip is not in the dependencies/u,
  );
  expect(fetch).not.toHaveBeenCalled();
});

test('refuses a declared package that the app never imports', async () => {
  await publish({ zip: { files: simple } });
  project.write('src/cli.ts', 'export function main() {}');
  await expect(prepareInputs(project.dir)).rejects.toThrow(
    /Nothing in the app uses: zip/u,
  );
});

test('audits extensionless dependency modules for location and dynamic loader use', async () => {
  await publish({
    zip: {
      manifest: { main: './main' },
      files: {
        main: `module.exports = () => require('fs').readFileSync(__dirname + '/data');`,
      },
    },
  });
  await expect(prepareInputs(project.dir, 'prepared')).rejects.toThrow(
    /uses __dirname to find its own files/u,
  );
  expect(existsSync(path.join(project.dir, 'prepared'))).toBe(false);
});

test('never opens undeclared host files referenced by dependency package.json main or module', async () => {
  const outsideDir = path.join(project.root, 'outside-dep-escape');
  const outsideFile = path.join(outsideDir, 'secret.json');
  const secretToken = 'SECRET_DEP_MAIN_ESCAPE_42';
  const badPkgToken = 'SECRET_MALFORMED_OUTSIDE_PKG_77';
  const { mkdirSync, writeFileSync } = await import('node:fs');
  mkdirSync(outsideDir, { recursive: true });
  writeFileSync(outsideFile, secretToken);
  writeFileSync(path.join(outsideDir, 'package.json'), `{ ${badPkgToken} }`);
  const relativeEscape = `../../../${path.basename(project.root)}/outside-dep-escape/secret.json`;
  for (const field of ['main', 'module']) {
    await publish({
      zip: {
        manifest: { [field]: relativeEscape },
        files: simple,
      },
    });
    const failure = await prepareInputs(project.dir, 'prepared').catch(
      (error) => error,
    );
    expect(failure.message).toMatch(/Cannot resolve outside declared inputs/u);
    expect(failure.message).not.toContain(secretToken);
    expect(failure.message).not.toContain(badPkgToken);
    expect(failure.message).not.toContain('outside-dep-escape');
    expect(existsSync(path.join(project.dir, 'prepared'))).toBe(false);
  }

  // Bare-specifier traversal must also be blocked before esbuild reads outside package.json.
  await publish({ zip: { files: simple } });
  project.write(
    'src/cli.ts',
    `import leaked from ${JSON.stringify(`zip/${relativeEscape}`)};\nexport const main = () => console.log(leaked);`,
  );
  const failure = await prepareInputs(project.dir, 'prepared').catch(
    (error) => error,
  );
  expect(failure.message).toMatch(/Cannot resolve outside declared inputs/u);
  expect(failure.message).not.toContain(secretToken);
  expect(failure.message).not.toContain(badPkgToken);
  expect(failure.message).not.toContain('outside-dep-escape');
  expect(existsSync(path.join(project.dir, 'prepared'))).toBe(false);
});

test('supports optional dependencies whose name matches an Object.prototype property', async () => {
  const { createHash } = await import('node:crypto');
  const { mkdirSync, readFileSync, writeFileSync } = await import('node:fs');
  const { create: createTar } = await import('tar');
  const parent = path.join(project.root, 'ctor-registry');
  mkdirSync(path.join(parent, 'package'), { recursive: true });
  writeFileSync(
    path.join(parent, 'package/package.json'),
    JSON.stringify({ name: 'constructor', version: '1.0.0' }),
  );
  writeFileSync(
    path.join(parent, 'package/index.js'),
    'module.exports = "from-constructor";',
  );
  const archive = path.join(parent, 'pkg.tgz');
  await createTar({ cwd: parent, file: archive, gzip: true, portable: true }, [
    'package/package.json',
    'package/index.js',
  ]);
  const tgz = readFileSync(archive);
  const url = 'https://registry.example/constructor/-/constructor-1.0.0.tgz';
  project.declaration.dependencies = ['constructor'];
  project.write(
    'src/cli.ts',
    `import ctor from 'constructor'; export const main = () => console.log(ctor);`,
  );
  project.write(
    'package.json',
    JSON.stringify({
      type: 'module',
      dependencies: {},
      optionalDependencies: { constructor: '^1.0.0' },
    }),
  );
  project.write(
    'package-lock.json',
    JSON.stringify({
      lockfileVersion: 3,
      packages: {
        '': {
          dependencies: {},
          optionalDependencies: { constructor: '^1.0.0' },
        },
        'node_modules/constructor': {
          version: '1.0.0',
          resolved: url,
          integrity: `sha512-${createHash('sha512').update(tgz).digest('base64')}`,
        },
      },
    }),
  );
  project.save();
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (requested) => {
    if (String(requested) !== url) throw new Error(`Unexpected: ${requested}`);
    return new Response(new Uint8Array(tgz));
  });
  const receipt = await prepareInputs(project.dir, 'prepared');
  expect(receipt.embedded.packages).toEqual([
    expect.objectContaining({ name: 'constructor', version: '1.0.0' }),
  ]);
});

test('refuses an unused top-level dependency even when another package nests the same name', async () => {
  const { createHash } = await import('node:crypto');
  const { mkdirSync, readFileSync, writeFileSync } = await import('node:fs');
  const { create: createTar } = await import('tar');
  /**
   * @param {string} folder
   * @param {Record<string, any>} manifest
   * @param {Record<string, string>} files
   */
  const pack = async (folder, manifest, files) => {
    const parent = path.join(project.root, 'nested-registry', folder);
    const all = { 'package.json': JSON.stringify(manifest), ...files };
    for (const [file, contents] of Object.entries(all)) {
      mkdirSync(path.dirname(path.join(parent, 'package', file)), {
        recursive: true,
      });
      writeFileSync(path.join(parent, 'package', file), contents);
    }
    const archive = path.join(parent, 'pkg.tgz');
    await createTar(
      { cwd: parent, file: archive, gzip: true, portable: true },
      Object.keys(all).map((file) => `package/${file}`),
    );
    return readFileSync(archive);
  };
  const tgzA = await pack(
    'a',
    { name: 'a', version: '1.0.0', dependencies: { b: '^1.0.0' } },
    { 'index.js': 'module.exports = () => require("b");' },
  );
  const tgzB1 = await pack(
    'b1',
    { name: 'b', version: '1.0.0' },
    { 'index.js': 'module.exports = "nested-b";' },
  );
  const tgzB2 = await pack(
    'b2',
    { name: 'b', version: '2.0.0' },
    { 'index.js': 'module.exports = "unused-root-b";' },
  );
  /** @param {Buffer} bytes */
  const sri = (bytes) =>
    `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
  const archives = new Map([
    ['https://registry.example/a/-/a-1.0.0.tgz', tgzA],
    ['https://registry.example/b/-/b-1.0.0.tgz', tgzB1],
    ['https://registry.example/b/-/b-2.0.0.tgz', tgzB2],
  ]);
  project.declaration.dependencies = ['a', 'b'];
  project.write(
    'src/cli.ts',
    `import a from 'a'; export const main = () => console.log(a());`,
  );
  project.write(
    'package.json',
    JSON.stringify({
      type: 'module',
      dependencies: { a: '^1.0.0', b: '^2.0.0' },
    }),
  );
  project.write(
    'package-lock.json',
    JSON.stringify({
      lockfileVersion: 3,
      packages: {
        '': { dependencies: { a: '^1.0.0', b: '^2.0.0' } },
        'node_modules/a': {
          version: '1.0.0',
          resolved: 'https://registry.example/a/-/a-1.0.0.tgz',
          integrity: sri(tgzA),
          dependencies: { b: '^1.0.0' },
        },
        'node_modules/a/node_modules/b': {
          version: '1.0.0',
          resolved: 'https://registry.example/b/-/b-1.0.0.tgz',
          integrity: sri(tgzB1),
        },
        'node_modules/b': {
          version: '2.0.0',
          resolved: 'https://registry.example/b/-/b-2.0.0.tgz',
          integrity: sri(tgzB2),
        },
      },
    }),
  );
  project.save();
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
    const bytes = archives.get(String(url));
    if (!bytes) throw new Error(`Unexpected download: ${url}`);
    return new Response(new Uint8Array(bytes));
  });
  await expect(prepareInputs(project.dir, 'prepared')).rejects.toThrow(
    /Nothing in the app uses: b/u,
  );
  expect(existsSync(path.join(project.dir, 'prepared'))).toBe(false);
});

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

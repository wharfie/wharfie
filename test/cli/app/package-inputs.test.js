/* eslint-env jest */

import { jest } from '@jest/globals';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { compileApplicationRevision } from '../../../src/cli/app/compile-application-revision.js';
import { loadApp } from '../../../src/cli/app/load-app.js';
import { prepareInputs } from '../../../src/cli/app/package-inputs/prepare.js';
import {
  createProject,
  digest,
  publishPackages,
  SENTINEL,
} from '../../helpers/package-inputs-project.js';

const repo = fileURLToPath(new URL('../../..', import.meta.url));
jest.setTimeout(60_000);

/** @type {import('../../helpers/package-inputs-project.js').Project} */
let project;

beforeEach(() => {
  project = createProject();
  project.save();
});

afterEach(() => {
  jest.restoreAllMocks();
  project.remove();
});

/** @param {string} [out] */
const prepare = (out) => prepareInputs(project.dir, out);

/**
 * Call the staged CLI in a separate Node process, as an installed app would.
 * @param {string} argument
 */
function runStaged(argument) {
  const module = pathToFileURL(path.join(project.dir, 'prepared/cli.cjs')).href;
  return execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `(await import(${JSON.stringify(module)})).main(['node', 'app', ${JSON.stringify(argument)}])`,
    ],
    { cwd: project.root, encoding: 'utf8' },
  );
}

/** @param {string[]} args */
function cli(...args) {
  return spawnSync(
    process.execPath,
    [path.join(repo, 'bin/wharfie'), 'app', 'prepare-inputs', ...args],
    {
      cwd: project.dir,
      encoding: 'utf8',
      timeout: 60_000,
      env: { HOME: project.root, PATH: process.env.PATH },
    },
  );
}

describe('prepared inputs', () => {
  test('stage an ordinary v4 app and a receipt of names and digests', async () => {
    const receipt = await prepare('prepared');
    expect(receipt).toEqual({
      schemaVersion: 1,
      kind: 'wharfie.package-inputs',
      appId: 'sample',
      builder: { version: expect.any(String) },
      embedded: {
        sources: [
          { name: 'src/cli.ts', sha256: digest(project.read('src/cli.ts')) },
        ],
        assets: [{ name: 'query', bytes: 10, sha256: digest('select 1;\n') }],
        packages: [],
      },
      install: [],
      revisionId: expect.stringMatching(/^wrv1_/u),
      host: [],
    });
    const stage = path.join(project.dir, 'prepared');
    const { manifest } = await loadApp({ dir: stage });
    expect(manifest.schemaVersion).toBe(4);
    const revision = await compileApplicationRevision({
      appDir: stage,
      manifest,
    });
    expect(revision.revisionId).toBe(receipt.revisionId);
    expect(revision.inputs.assets).toMatchObject([
      { name: 'wharfie-package-inputs-v1' },
    ]);
    expect(runStaged('Ada')).toBe('select 1; Ada\n');

    const staged = readdirSync(stage)
      .filter((file) => !file.startsWith('.'))
      .map((file) => project.read(`prepared/${file}`))
      .join('\n');
    for (const text of [staged, JSON.stringify(receipt)]) {
      expect(text).not.toContain(SENTINEL);
      expect(text).not.toContain(project.root);
      expect(text).not.toContain(os.homedir());
    }
    expect(JSON.stringify(receipt)).not.toContain('select 1');
    expect(existsSync(project.ran)).toBe(false);
  });

  test('refuses to seal a receipt from another preparation', async () => {
    await prepare('prepared');
    const file = 'prepared/package-inputs.receipt.json';
    const receipt = JSON.parse(project.read(file));
    chmodSync(path.join(project.dir, file), 0o600);
    project.write(file, JSON.stringify({ ...receipt, appId: 'other' }));
    const appDir = path.join(project.dir, 'prepared');
    const { manifest } = await loadApp({ dir: appDir });
    await expect(
      compileApplicationRevision({ appDir, manifest }),
    ).rejects.toThrow(/receipt mismatch/);
  });

  test('ignore undeclared files, and name a new revision for a declared change', async () => {
    const first = await prepare('prepared');
    symlinkSync(os.homedir(), path.join(project.dir, 'undeclared-link'));
    project.write('sql/private.sql', 'other');
    expect(await prepare()).toEqual(first);
    expect(readdirSync(project.dir)).not.toContain('stage');

    project.write('sql/query.sql', 'select 2;\n');
    expect((await prepare()).revisionId).not.toBe(first.revisionId);
    await expect(prepare('prepared')).rejects.toThrow(/never replaced/u);
    expect(runStaged('kept')).toBe('select 1; kept\n');
  });

  test('leave ordinary apps with their existing revision identity', async () => {
    const root = path.join(project.root, 'ordinary');
    /** @param {string} file @param {string} text */
    const write = (file, text) => {
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      writeFileSync(path.join(root, file), text);
    };
    write('runtime/package.json', '{}');
    write('runtime/src/index.js', 'export {};\n');
    write('app/package.json', '{"type":"module"}');
    write(
      'app/cli.js',
      'export function main() {}\nexport const work = (input, runtime) => runtime.helpers.run(input);\n',
    );
    write('app/query.sql', 'select 1;\n');
    write(
      'app/wharfie.app.js',
      "export default { schemaVersion: 4, app: { id: 'ordinary' }, cli: { entrypoint: { kind: 'node', path: './cli.js', export: 'main' } }, activities: { work: { entrypoint: { kind: 'node', path: './cli.js', export: 'work' } } } };\n",
    );
    const appDir = path.join(root, 'app');
    const { manifest } = await loadApp({ dir: appDir });
    // Computed by the release that preceded prepared inputs.
    expect(
      await compileApplicationRevision({
        appDir,
        manifest,
        runtimeRoot: path.join(root, 'runtime'),
      }),
    ).toHaveProperty(
      'revisionId',
      'wrv1_4ohY347gx8Ejdiv0mQ-SKjsOFgA8z7adylT9G04LcUA',
    );
  });
});

describe('builder requirements', () => {
  test.each([
    [{ features: ['future-format'] }, /lacks features .*: future-format/u],
    [{ version: '>=1000.0.0' }, /requires Wharfie >=1000\.0\.0/u],
    [{ node: '<1' }, /requires Node <1/u],
  ])('%j stop before any project file is opened', async (requires, message) => {
    Object.assign(project.declaration, {
      requires,
      sources: ['missing.ts'],
      dependencies: ['missing'],
      'field-from-a-newer-builder': true,
    });
    project.save();
    const fetch = jest.spyOn(globalThis, 'fetch');
    await expect(prepare('prepared')).rejects.toThrow(message);
    expect(fetch).not.toHaveBeenCalled();
    expect(existsSync(path.join(project.dir, 'prepared'))).toBe(false);
  });

  test('a manifest error stops before a download', async () => {
    project.declaration.app.durable = 'missing';
    project.declaration.dependencies = ['missing'];
    project.save();
    const fetch = jest.spyOn(globalThis, 'fetch');
    await expect(prepare()).rejects.toThrow(
      /durable\.workflow must reference/u,
    );
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('declared files', () => {
  test.each([
    '../outside.sql',
    '/etc/hosts',
    './sql/query.sql',
    'sql/../sql/query.sql',
    'sql//query.sql',
    'sql\\query.sql',
    '.env',
    'sql/*.sql',
    'sql/caf\u00e9.sql',
    'Node_Modules/x.sql',
    '',
  ])('refuse the path %j', async (file) => {
    project.declaration.assets.query = file;
    project.save();
    await expect(prepare('prepared')).rejects.toThrow(/one relative file/u);
    expect(existsSync(path.join(project.dir, 'prepared'))).toBe(false);
  });

  test.each([
    ['sql/query.sql', 'sql/QUERY.sql', /differ only by case/u],
    ['sql/query.sql', 'SQL/other.sql', /SQL and sql differ only by case/u],
    ['sql/query.sql', 'sql/query.sql', /declared more than once/u],
  ])('refuse %s with %s', async (query, other, message) => {
    project.declaration.assets = { query, other };
    project.save();
    await expect(prepare()).rejects.toThrow(message);
  });

  test('refuse links, special files, wrong case and excess size', async () => {
    const refused = async (/** @type {string} */ file) => {
      project.declaration.assets.query = file;
      project.save();
      const failure = await prepare('prepared').catch((error) => error);
      expect(failure.message).toMatch(/Cannot use .* regular file/u);
      expect(failure.message).not.toContain(project.root);
      expect(existsSync(path.join(project.dir, 'prepared'))).toBe(false);
    };
    symlinkSync('query.sql', path.join(project.dir, 'sql/link.sql'));
    await refused('sql/link.sql');
    symlinkSync('sql', path.join(project.dir, 'linked'));
    await refused('linked/query.sql');
    execFileSync('mkfifo', [path.join(project.dir, 'sql/pipe.sql')]);
    await refused('sql/pipe.sql');
    await refused('sql');
    await refused('SQL/query.sql');
    project.write('sql/large.sql', Buffer.alloc(4 * 1024 * 1024 + 1));
    await refused('sql/large.sql');
  });

  test('refuse more than 16 MiB combined', async () => {
    project.declaration.assets = {};
    for (const name of ['a', 'b', 'c', 'd', 'e']) {
      project.write(`sql/${name}.bin`, Buffer.alloc(4 * 1024 * 1024));
      project.declaration.assets[name] = `sql/${name}.bin`;
    }
    project.save();
    await expect(prepare()).rejects.toThrow(/exceed 16 MiB/u);
  });

  test('refuse a file that changes while a dependency downloads', async () => {
    const download = await publishPackages(project, {
      greet: { files: { 'index.js': 'module.exports = "hi";' } },
    });
    project.write(
      'src/cli.ts',
      `import greet from 'greet'; import { readFileSync } from 'fs';
       export const main = () => console.log(greet, readFileSync(new URL('../sql/query.sql', import.meta.url)));`,
    );
    project.declaration.dependencies = ['greet'];
    project.save();
    jest.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      project.write('sql/query.sql', 'select 9;\n');
      return await download(url);
    });
    await expect(prepare('prepared')).rejects.toThrow(
      /sql\/query\.sql changed during preparation/u,
    );
    expect(existsSync(path.join(project.dir, 'prepared'))).toBe(false);
  });

  test.each(['../prepared', '.hidden', 'a/b', 'node_modules', 'dist', ''])(
    'refuse the output name %j',
    async (out) => {
      await expect(prepare(out)).rejects.toThrow(/simple new directory name/u);
    },
  );
});

describe('application modules', () => {
  test('does not pass the generated asset reference to an application binding', async () => {
    project.write(
      'src/cli.ts',
      `
      import { readFileSync as read } from 'node:fs';
      export function main(require) {
        return read(new URL('../sql/query.sql', import.meta.url));
      }
    `,
    );
    await expect(prepare()).rejects.toThrow(/shadows a built-in/u);
  });

  test.each([
    `function readFileSync(url) { return JSON.parse(String(url)); } export function main() { return readFileSync(ASSET); }`,
    `import { readFileSync } from 'node:fs'; export function main(readFileSync) { return readFileSync(ASSET); }`,
    `import fs from 'node:fs'; export function main(fs) { return fs.readFileSync(ASSET); }`,
    `import { readFile } from 'node:fs'; export function main() { return readFile(ASSET); }`,
    `import { readFileSync } from 'node:fs'; export function main(URL) { return readFileSync(ASSET); }`,
  ])('never replaces ambiguous reads: %s', async (source) => {
    project.write(
      'src/cli.ts',
      source.replace('ASSET', "new URL('../sql/query.sql', import.meta.url)"),
    );
    await expect(prepare('prepared')).rejects.toThrow(
      /src\/cli\.ts:1 .*import\.meta\.url/u,
    );
    expect(existsSync(path.join(project.dir, 'prepared'))).toBe(false);
  });

  test('resolves a module directory computed directly from its URL', async () => {
    project.write(
      'src/cli.ts',
      `
      import { readFileSync } from 'node:fs';
      import { dirname, join } from 'node:path';
      import { fileURLToPath } from 'node:url';
      const __dirname = dirname(fileURLToPath(import.meta.url));
      export function main() {
        console.log(readFileSync(join(__dirname, '../sql/query.sql'), 'utf8').trim());
      }
    `,
    );
    await prepare('prepared');
    expect(runStaged('')).toBe('select 1;\n');
  });

  test('read assets in the forms that also work without packaging', async () => {
    const binary = Buffer.from([0, 255, 128, 10]);
    project.write('sql/raw.bin', binary);
    project.write(
      'src/cli.ts',
      `import * as fs from 'node:fs';
       import { readFile } from 'node:fs/promises';
       import path, { dirname, join } from 'node:path';
       import { fileURLToPath, pathToFileURL } from 'node:url';
       import settings from './settings.json' with { type: 'json' };
       import { legacy } from './legacy.cjs';
       const __filename = fileURLToPath(import.meta.url);
       const __dirname = dirname(__filename);
       export async function main(argv: string[]): Promise<void> {
         const values = [
           fs.readFileSync(path.join(__dirname, '..', 'sql', 'query.sql'), { encoding: 'utf8' }),
           await readFile(join(import.meta.dirname, '../sql/query.sql'), 'utf-8'),
           fs.readFileSync(fileURLToPath(new URL('../sql/raw.bin', import.meta.url))).toString('hex'),
           legacy(), settings.title, argv[2],
         ];
         console.log(JSON.stringify(values));
       }
       if (import.meta.main) await main(process.argv);
       if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main(process.argv);`,
    );
    project.write(
      'src/legacy.cjs',
      `const { readFileSync } = require('fs');
       exports.legacy = () => readFileSync(require('path').join(__dirname, '../sql/query.sql'), 'utf8').length;`,
    );
    project.write('src/settings.json', '{"title":"Report"}');
    project.declaration.assets.raw = 'sql/raw.bin';
    project.declaration.sources.push('src/legacy.cjs', 'src/settings.json');
    project.save();
    const expected = `${JSON.stringify(['select 1;\n', 'select 1;\n', '00ff800a', 10, 'Report', 'Ada'])}\n`;
    // The same source runs from the project with plain Node.
    expect(
      execFileSync(process.execPath, ['src/cli.ts', 'Ada'], {
        cwd: project.dir,
        encoding: 'utf8',
      }).split('\n')[0],
    ).toBe(expected.trim());
    await prepare('prepared');
    expect(runStaged('Ada')).toBe(expected);
  });

  test.each([
    [
      `readFileSync(new URL('../sql/private.sql', import.meta.url), 'utf8')`,
      /src\/cli\.ts:2 reads sql\/private\.sql\. Add that file to assets/u,
    ],
    [
      `readFileSync(new URL('../sql/query.sql', import.meta.url), 'latin1')`,
      /unsupported options/u,
    ],
    [
      `readFileSync(new URL(process.argv[2], import.meta.url))`,
      /src\/cli\.ts:2 uses import\.meta\.url/u,
    ],
    [
      `process.argv[1] === fileURLToPath(import.meta.url)`,
      /src\/cli\.ts:2 uses import\.meta\.url.* use if \(import\.meta\.main\) main\(\);$/u,
    ],
    [`import.meta.dirname + '/x'`, /uses import\.meta\.dirname.*'utf8'\)\.$/u],
    [`__dirname`, /uses __dirname/u],
    [`({})[__dirname]`, /uses __dirname/u],
    [`Object.keys({ [__dirname]: 1 })[0]`, /uses __dirname/u],
    [`Object.keys({ [__filename]: 1 })[0]`, /uses __filename/u],
    [
      `await 1`,
      /src\/cli\.ts:2 Top-level await .* Move that await into a function\.$/u,
    ],
    [`import(process.argv[2])`, /runtime-computed import/u],
    [`import('./other.js')`, /src\/cli\.ts:2 .*List that module in sources/u],
    [`import('left-pad')`, /List that npm package in dependencies/u],
    [`import('../sql/private.sql')`, /Could not resolve/u],
  ])('refuse %s', async (expression, message) => {
    project.write(
      'src/cli.ts',
      `import { readFileSync } from 'node:fs';\nexport const value = ${expression};\nexport const main = () => readFileSync(new URL('../sql/query.sql', import.meta.url)) && value;`,
    );
    await expect(prepare('prepared')).rejects.toThrow(message);
    expect(existsSync(path.join(project.dir, 'prepared'))).toBe(false);
  });

  test('keep an explicit v4 manifest whose CLI export is a command object', async () => {
    project.write(
      'src/cli.ts',
      `import { readFileSync } from 'node:fs';
       export default {
         prefix: readFileSync(new URL('../sql/query.sql', import.meta.url), 'utf8').trim(),
         async parseAsync(argv: string[]) { console.log(this.prefix, argv[2]); },
       };`,
    );
    project.declaration.app = {
      schemaVersion: 4,
      app: { id: 'explicit' },
      cli: {
        entrypoint: { kind: 'node', path: './src/cli.ts', export: 'default' },
      },
    };
    project.save();
    expect((await prepare('prepared')).appId).toBe('explicit');
    expect(runStaged('Ada')).toBe('select 1; Ada\n');
  });

  test('import compiled CommonJS as Node does in a type: module project', async () => {
    project.write(
      'src/legacy.cjs',
      `exports.__esModule = true; exports.default = 'inner';`,
    );
    project.write(
      'src/relay.js',
      `import legacy from './legacy.cjs'; export const relayed = legacy;`,
    );
    project.write(
      'src/cli.ts',
      `import legacy from './legacy.cjs';
       import { relayed } from './relay.js';
       export const main = () =>
         console.log(typeof legacy, legacy.default, relayed === legacy);
       if (import.meta.main) main();`,
    );
    project.declaration.assets = {};
    project.declaration.sources.push('src/legacy.cjs', 'src/relay.js');
    project.save();
    const expected = 'object inner true\n';
    expect(
      execFileSync(process.execPath, ['src/cli.ts'], {
        cwd: project.dir,
        encoding: 'utf8',
      }),
    ).toBe(expected);
    await prepare('prepared');
    expect(runStaged('')).toBe(expected);
  });

  test('inventory the declared file behind a suffixed import', async () => {
    project.write('src/helper.js', 'export const value = "declared";');
    project.write(
      'src/cli.ts',
      `import { value } from './helper.js#one';
       export const main = () => console.log(value);`,
    );
    project.declaration.assets = {};
    project.declaration.sources.push('src/helper.js');
    project.save();
    const receipt = await prepare('prepared');
    expect(receipt.embedded.sources).toContainEqual({
      name: 'src/helper.js',
      sha256: digest(project.read('src/helper.js')),
    });
    expect(runStaged('')).toBe('declared\n');
  });

  test('bundle suffixed imports with relative query values', async () => {
    project.write('src/leaf.js', 'export const leaf = "declared";');
    project.write(
      'src/helper.js',
      `import { leaf } from './leaf.js';
       export const value = leaf;`,
    );
    project.write(
      'src/cli.ts',
      `import { value } from './helper.js?ref=../../x';
       export const main = () => console.log(value);`,
    );
    project.declaration.assets = {};
    project.declaration.sources.push('src/helper.js', 'src/leaf.js');
    project.save();
    const receipt = await prepare('prepared');
    expect(receipt.embedded.sources).toContainEqual({
      name: 'src/helper.js',
      sha256: digest(project.read('src/helper.js')),
    });
    expect(receipt.embedded.sources).toContainEqual({
      name: 'src/leaf.js',
      sha256: digest(project.read('src/leaf.js')),
    });
    expect(runStaged('')).toBe('declared\n');
  });

  test('select default exports of compiled CommonJS entrypoints as app package does', async () => {
    // A package type above the private build directory must not matter.
    const parent = path.join(project.root, 'module-parent');
    mkdirSync(parent);
    writeFileSync(path.join(parent, 'package.json'), '{"type":"module"}');
    jest.spyOn(os, 'tmpdir').mockReturnValue(parent);
    project.write(
      'src/cli.cjs',
      `exports.__esModule = true;
       exports.prefix = 'Hello';
       exports.then = () => { throw new Error('then called'); };
       exports.default = function (argv) {
         if (this !== module.exports) throw new Error('wrong receiver');
         console.log(this.prefix, argv[2]);
       };`,
    );
    project.write(
      'src/work.cjs',
      `exports.__esModule = true;
       exports.default = (input) => 'Work: ' + input.name;`,
    );
    project.declaration.app = {
      schemaVersion: 4,
      app: { id: 'compiled' },
      cli: {
        entrypoint: { kind: 'node', path: './src/cli.cjs', export: 'default' },
      },
      activities: {
        work: {
          entrypoint: {
            kind: 'node',
            path: './src/work.cjs',
            export: 'default',
          },
        },
      },
    };
    project.declaration.sources = ['src/cli.cjs', 'src/work.cjs'];
    project.declaration.assets = {};
    project.save();
    await prepare('prepared');
    expect(runStaged('Ada')).toBe('Hello Ada\n');
    const activity = pathToFileURL(
      path.join(project.dir, 'prepared/activity-work.cjs'),
    ).href;
    expect(
      execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `const { run } = await import(${JSON.stringify(activity)});
           console.log(await run({ name: 'Ada' }, {}));`,
        ],
        { cwd: project.root, encoding: 'utf8' },
      ),
    ).toBe('Work: Ada\n');
  });

  test('keep the original CommonJS instance as the CLI receiver', async () => {
    project.write(
      'src/cli.cjs',
      `class Command {
         #prefix = 'Hello';
         get prefix() { return this.#prefix; }
         get then() { throw new Error('then read'); }
         main(argv) { console.log(this.prefix, this.label, argv[2]); }
       }
       module.exports = new Command();
       Object.defineProperty(module.exports, 'label', { value: 'from' });`,
    );
    project.declaration.app.main = './src/cli.cjs';
    project.declaration.sources = ['src/cli.cjs'];
    project.declaration.assets = {};
    project.save();
    await prepare('prepared');
    expect(runStaged('Ada')).toBe('Hello from Ada\n');
  });

  test('call a CLI function as a method of its module', async () => {
    project.write(
      'src/cli.ts',
      `import * as self from './cli.ts';
       export const prefix = 'Hello';
       export function then() { throw new Error('then called'); }
       export function main(this: any, argv: string[]) {
         if (this !== self) throw new Error('wrong receiver');
         console.log(this.prefix, argv[2]);
       }`,
    );
    project.declaration.assets = {};
    project.save();
    await prepare('prepared');
    expect(runStaged('Ada')).toBe('Hello Ada\n');
  });

  test.each([
    [
      'export const __dirname = dirname(fileURLToPath(import.meta.url));',
      /src\/paths\.ts:3 exports __dirname/u,
    ],
    [
      'export const __dirname = import.meta.dirname;',
      /src\/paths\.ts:3 exports __dirname/u,
    ],
    [
      'export const __filename = fileURLToPath(import.meta.url);',
      /src\/paths\.ts:3 exports __filename/u,
    ],
    [
      'const __filename = import.meta.filename;\nexport const __dirname = dirname(__filename);',
      /src\/paths\.ts:4 exports __dirname/u,
    ],
    [
      'const __dirname = import.meta.dirname;\nexport { __dirname };',
      /src\/paths\.ts:4 uses __dirname/u,
    ],
    [
      'const __dirname = import.meta.dirname;\nexport { __dirname as root };',
      /src\/paths\.ts:4 uses __dirname/u,
    ],
    [
      'const __dirname = import.meta.dirname;\nexport default __dirname;',
      /src\/paths\.ts:4 uses __dirname/u,
    ],
  ])(
    'refuse a module that shares its own location: %s',
    async (text, message) => {
      project.write(
        'src/paths.ts',
        `import { dirname } from 'node:path';\nimport { fileURLToPath } from 'node:url';\n${text}\n`,
      );
      project.write(
        'src/cli.ts',
        `import { readFileSync } from 'node:fs';
         import { join } from 'node:path';
         import * as paths from './paths.ts';
         export const main = () => readFileSync(join(paths.__dirname, '../sql/query.sql'), 'utf8');`,
      );
      project.declaration.sources.push('src/paths.ts');
      project.save();
      await expect(prepare('prepared')).rejects.toThrow(message);
      expect(existsSync(path.join(project.dir, 'prepared'))).toBe(false);
    },
  );

  test('refuse a missing export, an unused asset and an unlisted entrypoint', async () => {
    project.write('src/cli.ts', 'export function main() {}');
    await expect(prepare()).rejects.toThrow(/Nothing in the app uses: query/u);
    project.write('src/cli.ts', 'export function start() {}');
    await expect(prepare()).rejects.toThrow(/No matching export .*"main"/u);
    project.declaration.app.main = './src/other.ts';
    project.save();
    await expect(prepare()).rejects.toThrow(/must name a listed source/u);
  });

  test('never opens undeclared host files or staging internals via bundler resolution', async () => {
    const outsideSecret = path.join(project.root, 'outside-secret.json');
    const secretToken = 'SECRET_OUTSIDE_TOKEN_98765';
    writeFileSync(outsideSecret, secretToken);
    project.declaration.assets = {};
    for (const specifier of [
      outsideSecret,
      path.join(project.dir, '.env'),
      '../package.json',
      '../package.json?v=1',
      '../Package.json',
      '../PACKAGE.JSON',
      '../..?v=1',
      '../../entry/runtime.mjs',
      '../../lock.json',
      '../../../../../../etc/hosts',
      'node:../../../etc/hosts',
    ]) {
      project.write(
        'src/cli.ts',
        `import leaked from ${JSON.stringify(specifier)};\nexport const main = () => console.log(leaked);`,
      );
      project.save();
      const failure = await prepare('prepared').catch((error) => error);
      expect(failure.message).toMatch(
        /Cannot resolve outside declared inputs/u,
      );
      expect(failure.message).not.toContain(secretToken);
      expect(failure.message).not.toContain(SENTINEL);
      expect(failure.message).not.toContain('outside-secret.json');
      expect(failure.message).not.toContain('.env');
      expect(failure.message).not.toContain(project.root);
      expect(existsSync(path.join(project.dir, 'prepared'))).toBe(false);
    }
  });

  test('refuses package.json at any depth in sources', async () => {
    project.declaration.assets = {};
    for (const file of ['package.json', 'src/package.json']) {
      project.write(file, JSON.stringify({ imports: { '#alt': './cli.ts' } }));
      project.declaration.sources = ['src/cli.ts', file];
      project.save();
      await expect(prepare('prepared')).rejects.toThrow(
        /sources cannot include .*package\.json/u,
      );
      expect(existsSync(path.join(project.dir, 'prepared'))).toBe(false);
    }
  });

  test('strips sourceMappingURL directives even when marked as legal comments', async () => {
    project.declaration.assets = {};
    project.write(
      'src/cli.ts',
      `export const main = () => console.log('ok');\n//# sourceMappingURL=../../outside.map @license\n`,
    );
    project.save();
    await prepare('prepared');
    const staged = readFileSync(
      path.join(project.dir, 'prepared/cli.cjs'),
      'utf8',
    );
    expect(staged).not.toContain('sourceMappingURL');
    expect(staged).not.toContain('outside.map');
  });

  test('refuses case-mismatched source imports that would omit bundled files from the receipt', async () => {
    project.declaration.assets = {};
    project.write('src/helper.ts', 'export const value = 1;\n');
    project.write(
      'src/cli.ts',
      `import { value } from './HELPER.ts';\nexport const main = () => value;\n`,
    );
    project.declaration.sources = ['src/cli.ts', 'src/helper.ts'];
    project.save();
    await expect(prepare('prepared')).rejects.toThrow(
      'Cannot bundle src/cli.ts:1 Module path case must match',
    );
    expect(existsSync(path.join(project.dir, 'prepared'))).toBe(false);
  });
});

describe('app prepare-inputs', () => {
  test('prints capabilities anywhere, and a receipt or one failure', () => {
    const empty = mkdtempSync(path.join(project.root, 'empty-'));
    const capabilities = cli('--capabilities', empty);
    expect(JSON.parse(capabilities.stdout).features).toEqual(
      expect.arrayContaining(['supervised-helpers', 'mcp']),
    );
    project.declaration.requires = { features: ['mcp'] };
    project.save();
    const staged = cli('--out', 'prepared');
    expect(staged.stderr).toBe('');
    expect(staged.status).toBe(0);
    expect(JSON.parse(staged.stdout).appId).toBe('sample');
    expect(statSync(path.join(project.dir, 'prepared')).mode & 0o777).toBe(
      0o700,
    );
    rmSync(path.join(project.dir, 'sql/query.sql'));
    const failed = cli('--out', 'other');
    expect(failed.status).toBe(1);
    expect(failed.stdout).toBe('');
    expect(failed.stderr).toMatch(/Cannot use sql\/query\.sql/u);
    expect(failed.stderr).not.toContain(project.root);
    expect(existsSync(project.ran)).toBe(false);
    // Preparation needs no Wharfie data or configuration directory.
    expect(readdirSync(project.root).sort()).toEqual(
      [path.basename(empty), 'project'].sort(),
    );
  });
});

/* eslint-env jest */

import { spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { compileApplicationRevision } from '../../src/packaging/revision/compile-application-revision.js';
import { initApp } from '../../src/packaging/application/init-app.js';
import { loadApp } from '../../src/packaging/revision/load-app.js';

const repo = fileURLToPath(new URL('../..', import.meta.url));
/** @type {string} */
let root;
/** @type {string} */
let cwd;
const metadata = {
  type: 'module',
  name: 'label-maker',
  bin: { label: 'cli.js' },
};
const source = `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
writeFileSync('ran-cli', 'unexpected');
export function main(argv = process.argv) { console.log(argv.slice(2)); }
`;

/** @param {string} name @param {string} text */
function write(name, text) {
  writeFileSync(path.join(cwd, name), text);
}

/** @param {...string} args */
function app(...args) {
  return spawnSync(
    process.execPath,
    [path.join(repo, 'bin/wharfie'), 'app', ...args],
    {
      cwd,
      encoding: 'utf8',
      timeout: 60_000,
      env: {
        HOME: root,
        CONFIG_DIR: path.join(root, 'config'),
        WHARFIE_DATA_ROOT: path.join(root, 'data'),
        PATH: process.env.PATH,
      },
    },
  );
}

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'wharfie-init-'));
  cwd = path.join(root, 'app');
  mkdirSync(path.join(cwd, 'node_modules/@wharfie'), { recursive: true });
  symlinkSync(repo, path.join(cwd, 'node_modules/@wharfie/wharfie'), 'dir');
  write('package.json', JSON.stringify(metadata));
  write('cli.js', source);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

test('infers one bin without executing project code and compiles a minimal manifest', () => {
  const result = app('init');
  expect(result.status).toBe(0);
  expect(result.stderr).toBe('');
  expect(result.stdout).toContain('wharfie app package .');
  expect(result.stdout).toContain('--durable work --print');
  expect(result.stdout).not.toContain('service install');
  expect(readdirSync(root)).toEqual(['app']);
  expect(readdirSync(cwd).sort()).toEqual([
    'cli.js',
    'node_modules',
    'package.json',
    'wharfie.app.js',
  ]);
  expect(readFileSync(path.join(cwd, 'cli.js'), 'utf8')).toBe(source);
  expect(readFileSync(path.join(cwd, 'package.json'), 'utf8')).toBe(
    JSON.stringify(metadata),
  );
  const compiled = app('manifest', '.');
  expect(compiled.status).toBe(0);
  expect(JSON.parse(compiled.stdout)).toEqual({
    schemaVersion: 4,
    app: { id: 'label-maker' },
    cli: { entrypoint: { kind: 'node', path: 'cli.js', export: 'main' } },
  });
}, 60_000);

test('selects a TypeScript source and explicit ID instead of guessing, with opt-in durable wiring', async () => {
  write(
    'package.json',
    JSON.stringify({
      ...metadata,
      name: '@scope/label',
      bin: { label: 'cli.js', other: 'other.js' },
    }),
  );
  write(
    'label.ts',
    `
    export const main = async (argv: string[]) => argv.slice(2);
    export function toDurableInput(args: readonly string[]) { return { name: args[0] }; }
    export function makeLabel(input: {name: string}) { return 'Label: ' + input.name; }
  `,
  );
  await expect(initApp({}, cwd)).rejects.toThrow(/--id/);
  await expect(initApp({ id: 'label' }, cwd)).rejects.toThrow(/--entry/);
  const args = [
    'init',
    '--id',
    'label',
    '--entry',
    './label.ts',
    '--durable',
    'makeLabel',
  ];
  const preview = app(...args, '--print');
  expect(preview.status).toBe(0);
  const result = app(...args);
  expect(result.status).toBe(0);
  expect(result.stdout).toContain('wharfie run --name first-run --');
  expect(result.stdout).toContain('wharfie service install');
  expect(readFileSync(path.join(cwd, 'wharfie.app.js'), 'utf8')).toBe(
    preview.stdout,
  );
  const manifest = JSON.parse(app('manifest', '.').stdout);
  expect(manifest.app.id).toBe('label');
  expect(manifest.cli.durable).toEqual({
    workflow: 'task',
    export: 'toDurableInput',
  });
  expect(manifest.activities.task.entrypoint).toEqual({
    kind: 'node',
    path: 'label.ts',
    export: 'makeLabel',
  });
  expect(manifest.workflows.task.steps).toEqual([
    {
      id: 'task',
      kind: 'activity',
      activity: 'task',
      input: { kind: 'workflow-input' },
    },
  ]);
}, 60_000);

test('never imports or replaces an existing manifest, including during preview', () => {
  write('wharfie.app.js', source);
  const refused = app('init');
  expect(refused.status).toBe(1);
  expect(refused.stdout).toBe('');
  expect(refused.stderr).toMatch(/already exists.*--print/);
  const preview = app('init', '--print');
  expect(preview.status).toBe(0);
  expect(preview.stdout).toContain("main: './cli.js'");
  expect(readFileSync(path.join(cwd, 'wharfie.app.js'), 'utf8')).toBe(source);
  expect(existsSync(path.join(cwd, 'ran-cli'))).toBe(false);
}, 60_000);

test('exclusive creation refuses a dangling output symlink', async () => {
  const target = path.join(root, 'outside');
  const manifest = path.join(cwd, 'wharfie.app.js');
  symlinkSync(target, manifest);
  await expect(initApp({}, cwd)).rejects.toThrow(/already exists/);
  expect(lstatSync(manifest).isSymbolicLink()).toBe(true);
  expect(existsSync(target)).toBe(false);
});

test('refuses symlinks at both the entry and its parent', async () => {
  symlinkSync('cli.js', path.join(cwd, 'link.js'));
  symlinkSync(cwd, path.join(cwd, 'link'), 'dir');
  for (const entry of ['link.js', 'link/cli.js']) {
    await expect(initApp({ entry }, cwd)).rejects.toThrow(/symlinks/);
  }
  expect(existsSync(path.join(cwd, 'wharfie.app.js'))).toBe(false);
});

test('allows a symlinked project root while rejecting case-mismatched and case-variant excluded paths', async () => {
  const linkedRoot = path.join(root, 'linked-app');
  symlinkSync(cwd, linkedRoot, 'dir');
  const preview = await initApp({ print: true }, linkedRoot);
  expect(preview.main).toBe('./cli.js');

  mkdirSync(path.join(cwd, 'dist'), { recursive: true });
  mkdirSync(path.join(cwd, 'src'), { recursive: true });
  write('dist/cli.js', 'export function main() {}\n');
  write('node_modules/pkg.js', 'export function main() {}\n');
  write('src/cli.ts', 'export function main() {}\n');
  write('wharfie.app.js', 'export function main() {}\n');

  const caseInsensitive = existsSync(path.join(cwd, 'CLI.JS'));
  const excludedPattern = caseInsensitive
    ? /excluded from packaged revisions/
    : /--entry/;
  for (const entry of ['Dist/cli.js', 'Node_Modules/pkg.js']) {
    await expect(initApp({ entry, print: true }, cwd)).rejects.toThrow(
      excludedPattern,
    );
  }
  await expect(
    initApp({ entry: 'Wharfie.app.js', print: true }, cwd),
  ).rejects.toThrow(excludedPattern);
  await expect(
    initApp({ entry: 'src/CLI.ts', print: true }, cwd),
  ).rejects.toThrow(/exact on-disk path/);
});

test('refuses inputs larger than 1 MiB', async () => {
  write('big.js', `export function main() {}\n//${'a'.repeat(1024 * 1024)}\n`);
  await expect(initApp({ entry: 'big.js' }, cwd)).rejects.toThrow(/1 MiB/);
  write(
    'package.json',
    JSON.stringify({ ...metadata, pad: 'a'.repeat(1024 * 1024) }),
  );
  await expect(initApp({}, cwd)).rejects.toThrow(/1 MiB/);
  expect(existsSync(path.join(cwd, 'wharfie.app.js'))).toBe(false);
});

test.each([
  '../cli.js',
  '/cli.js',
  'src/../cli.js',
  'dist/cli.js',
  'node_modules/cli.js',
  "PRIVATE';bad.js",
  'missing.ts',
])('refuses unsafe, excluded or missing source %s', async (file) => {
  write('package.json', JSON.stringify({ ...metadata, bin: file }));
  await expect(initApp({}, cwd)).rejects.toThrow(/--entry/);
  expect(existsSync(path.join(cwd, 'wharfie.app.js'))).toBe(false);
});

test.each([
  `// export function main() {}\nthrow new Error('PRIVATE');`,
  'export default function main() {}',
  'export declare function main(): void;',
  'export const main = 42;',
  'export const main = 42 as unknown as () => void;',
  'export const main = (function* () {}) as unknown as () => void;',
  'const run = () => {}; export const main = run satisfies () => void;',
  'export function* main() {}',
  'export function PRIVATE(',
])('requires a real direct function export: %s', async (text) => {
  write('fake.ts', text);
  await expect(initApp({ entry: 'fake.ts' }, cwd)).rejects.toThrow(
    /export function main|Cannot parse/,
  );
  expect(existsSync(path.join(cwd, 'wharfie.app.js'))).toBe(false);
});

const importUrl = "import { pathToFileURL } from 'node:url';";
const entryUrl = 'pathToFileURL(process.argv[1]).href';
const compareUrl = `import.meta.url === ${entryUrl}`;
const guardedUrl = `process.argv[1] && ${compareUrl}`;

test.each([
  ['main();', /extra time/],
  ['main().catch(console.error);', /extra time/],
  ['process.exitCode = main();', /extra time/],
  ['(async () => { await main(); })();', /extra time/],
  ["if (process.env.NODE_ENV !== 'test') main();", /extra time/],
  ['if (import.meta.url.endsWith(process.argv[1])) main();', /extra time/],
  ['if (import.meta.url) main?.();', /extra time/],
  ['if (!import.meta.main) main();', /extra time/],
  ['if (import.meta.main) {} else main();', /extra time/],
  ['import.meta.main ? null : main();', /extra time/],
  ['import.meta.main || main();', /extra time/],
  ['if (import.meta.main || process.argv[1]) main();', /extra time/],
  ['if (main() && import.meta.main) {}', /extra time/],
  [
    'const flag = import.meta.main, other = true; if (other) main();',
    /extra time/,
  ],
  [
    'const flag = import.meta.url.endsWith(process.argv[1]); if (flag) main();',
    /extra time/,
  ],
  [
    'const flag = import.meta.main; { const flag = true; if (flag) main(); }',
    /extra time/,
  ],
  [
    'function check() { return !import.meta.main; } if (check()) main();',
    /extra time/,
  ],
  [
    'async function check() { return import.meta.main; } if (check()) main();',
    /extra time/,
  ],
  [
    'function check() { return import.meta.main; } check = () => true; if (check()) main();',
    /extra time/,
  ],
  [`${importUrl} if (${compareUrl}) main();`, /process\.argv\[1\]/],
  [
    `${importUrl} if (${compareUrl} && process.argv[1]) main();`,
    /process\.argv\[1\]/,
  ],
  [
    `${importUrl} if (${compareUrl} && import.meta.main) main();`,
    /process\.argv\[1\]/,
  ],
  [
    `${importUrl} const flag = ${compareUrl}; if (flag) main();`,
    /process\.argv\[1\]/,
  ],
  [
    `${importUrl} function check() { return ${compareUrl}; } if (check()) main();`,
    /extra time/,
  ],
  [
    `${importUrl} const __filename = ${entryUrl}; if (${compareUrl}) main();`,
    /process\.argv\[1\]/,
  ],
  [
    `${importUrl} const __filename = process.argv[1] && ${entryUrl}; if (${guardedUrl}) main();`,
    /extra time/,
  ],
  [
    `${importUrl} { const { href: __filename } = pathToFileURL('cli.js'); if (${guardedUrl}) main(); }`,
    /extra time/,
  ],
  [
    `${importUrl} export function other() { return __filename; } { const __filename = process.argv[1] && ${entryUrl}; if (${guardedUrl}) main(); }`,
    /extra time/,
  ],
  [
    `${importUrl} const __file\\u006eame = process.argv[1] && ${entryUrl}; if (${guardedUrl}) main();`,
    /extra time/,
  ],
  [
    `${importUrl} ((__filename) => { if (${guardedUrl}) main(); })(process.argv[1] && ${entryUrl});`,
    /extra time/,
  ],
  [
    `${importUrl} const process = {argv:[null, {}]}; if (${guardedUrl}) main();`,
    /extra time/,
  ],
  [
    `const pathToFileURL = href => ({href}); if (${guardedUrl}) main();`,
    /extra time/,
  ],
  [
    `${importUrl} if (process.argv[1] && import.meta.url === pathToFileURL('./cli.js').href) main();`,
    /extra time/,
  ],
  ['await main();', /top-level await/],
  ['if (import.meta.main) await main();', /top-level await/],
  ['const config = await Promise.resolve({});', /top-level await/],
  [
    "import { fileURLToPath } from 'node:url';\nif (process.argv[1] === fileURLToPath(import.meta.url)) main();",
    /fails in a packaged executable/,
  ],
  [
    "import { fileURLToPath } from 'node:url'; const url = 'url'; fileURLToPath(import.meta[url]);",
    /fails in a packaged executable/,
  ],
  [
    "import * as url from 'node:url';\nif (process.argv[1] && url.fileURLToPath(import.meta.url) === process.argv[1]) main();",
    /fails in a packaged executable/,
  ],
  [
    "const metadata = new URL('./package.json', import.meta.url);",
    /fails in a packaged executable/,
  ],
  [
    "if (new URL('.', import.meta.url) && import.meta.main) main();",
    /fails in a packaged executable/,
  ],
  [
    "if (import.meta.main) main(); else new URL('.', import.meta.url);",
    /fails in a packaged executable/,
  ],
])(
  'refuses startup code that packaging would repeat or break: %s',
  async (startup, message) => {
    write('cli.js', `export async function main() {}\n${startup}\n`);
    for (const print of [false, true]) {
      await expect(initApp({ print }, cwd)).rejects.toThrow(message);
    }
    expect(existsSync(path.join(cwd, 'wharfie.app.js'))).toBe(false);
  },
);

test.each([
  'if (import.meta.main) main();',
  "import { fileURLToPath } from 'node:url';\nif (import.meta.main) { process.chdir(fileURLToPath(new URL('.', import.meta.url))); main(); }",
  'import.meta.main && main().catch(console.error);',
  'if (!import.meta.main) {} else main();',
  'import.meta.main ? main() : null;',
  'if (process.argv[1] && import.meta.main) main();',
  'const isMain = import.meta.main;\nif (isMain) main();',
  'function isMain() { return import.meta.main; }\nif (isMain()) main();',
  'function isMain() { return import.meta.main; } const obj = {isMain: true}; if (obj.isMain && isMain()) main();',
  'const isMain = () => import.meta.main; if (isMain()) main();',
  `${importUrl} if (${guardedUrl}) main();`,
  `${importUrl} function other(__filename) { return __filename; } if (${guardedUrl}) main();`,
  `${importUrl} function other(__filename) { return import.meta.main; } if (${guardedUrl}) main();`,
  `${importUrl} const flag = ${guardedUrl}; if (flag) main();`,
  `${importUrl} function check() { return ${guardedUrl}; } if (check()) main();`,
  "import { pathToFileURL as toURL } from 'node:url';\nif (process.argv[1] && toURL(process.argv[1]).href === import.meta.url) main();",
  'export async function later() { await main(); }',
])('accepts an npm bin with a safe startup guard: %s', async (startup) => {
  write('cli.js', `export async function main() {}\n${startup}\n`);
  await expect(initApp({ print: true }, cwd)).resolves.toMatchObject({
    main: './cli.js',
  });
});

test.each([
  "import { href as __filename } from './entry-url.js';",
  `namespace Paths { export const url = process.argv[1] && ${entryUrl}; }
import __filename = Paths.url;`,
  `namespace __filename { export const url = process.argv[1] && ${entryUrl}; }`,
  "enum __filename { value = 'url' }",
])(
  'rejects a TypeScript value binding that can capture the URL guard: %s',
  async (declaration) => {
    write(
      'cli.ts',
      `${importUrl}
${declaration}
export function main() { console.log('ran'); }
if (${guardedUrl}) main();`,
    );
    for (const print of [false, true]) {
      await expect(initApp({ entry: 'cli.ts', print }, cwd)).rejects.toThrow(
        /extra time/,
      );
    }
    expect(existsSync(path.join(cwd, 'wharfie.app.js'))).toBe(false);
  },
);

test('allows a URL guard when __filename only names a TypeScript type', async () => {
  write(
    'cli.ts',
    `${importUrl}
type __filename = string;
export function main() {}
if (${guardedUrl}) main();`,
  );
  await expect(
    initApp({ entry: 'cli.ts', print: true }, cwd),
  ).resolves.toMatchObject({ main: './cli.ts' });
});

test('distinguishes Node built-ins from declared npm packages with the same prefix', async () => {
  write(
    'package.json',
    JSON.stringify({
      ...metadata,
      devDependencies: { node: '24.13.1', fs: '0.0.1' },
    }),
  );
  write(
    'cli.js',
    `import { readFile } from 'node:fs/promises';
export { stat } from 'fs/promises';
export function main() { return readFile; }`,
  );
  await expect(initApp({ print: true }, cwd)).resolves.toMatchObject({
    main: './cli.js',
  });

  write('cli.js', "import 'node';\nexport function main() {}");
  await expect(initApp({ print: true }, cwd)).rejects.toThrow(
    /npm package node,.*prepare-inputs/,
  );
});

test('refuses npm packages in the CLI module but accepts erased types and aliases', async () => {
  write(
    'package.json',
    JSON.stringify({
      ...metadata,
      bin: 'cli.ts',
      dependencies: { commander: '1.0.0', '@scope/tool': '1.0.0' },
      devDependencies: { '@wharfie/wharfie': '1.0.0' },
    }),
  );
  for (const statement of [
    "import { Command } from 'commander'; new Command();",
    "import 'commander/register';",
    "export * from '@scope/tool';",
  ]) {
    write('cli.ts', `${statement}\nexport function main() {}\n`);
    await expect(initApp({}, cwd)).rejects.toThrow(
      /npm package (commander|@scope\/tool)/,
    );
  }
  expect(existsSync(path.join(cwd, 'wharfie.app.js'))).toBe(false);
  write(
    'cli.ts',
    `import { Command } from 'commander';
import { readFile } from 'node:fs/promises';
import { defineApp } from '@wharfie/wharfie/app';
import { local } from './local.ts';
import { alias } from '@/alias';
export function main(command?: Command) { return [readFile, defineApp, local, alias, command]; }
`,
  );
  await expect(initApp({ print: true }, cwd)).resolves.toMatchObject({
    main: './cli.ts',
  });
});

test('accepts syntax that packaging lowers', async () => {
  write(
    'cli.ts',
    `function tag(value: any, context?: any) {}
@tag class Label {}
export const main = ((argv: string[]) => { new Label(); }) satisfies Function;
`,
  );
  await expect(
    initApp({ entry: 'cli.ts', print: true }, cwd),
  ).resolves.toMatchObject({ main: './cli.ts' });
});

test('removes a partial manifest so a failed write can be retried', () => {
  const failed = spawnSync(
    '/bin/sh',
    [
      '-c',
      'ulimit -f 0; exec "$@"',
      'sh',
      process.execPath,
      path.join(repo, 'bin/wharfie'),
      'app',
      'init',
    ],
    {
      cwd,
      encoding: 'utf8',
      timeout: 60_000,
      env: { HOME: root, PATH: process.env.PATH },
    },
  );
  expect(failed.status).toBe(1);
  expect(failed.stdout).toBe('');
  expect(failed.stderr).toMatch(/Could not create.*free space/);
  expect(existsSync(path.join(cwd, 'wharfie.app.js'))).toBe(false);
  expect(app('init').status).toBe(0);
}, 60_000);

test('accepts TypeScript satisfies/as function exports and compiler-supported decorator syntax', async () => {
  write(
    'typed.ts',
    `
    function dec<T>(target: T) { return target; }
    @dec
    class LabelFormat {
      accessor prefix = 'Label: ';
    }
    type CliFn = (argv?: string[]) => void;
    type Adapter = (args: readonly string[]) => { name: string };
    type Activity = (input: { name: string }) => string;
    export const toDurableInput = ((args: readonly string[]) => ({
      name: args.join(' '),
    })) satisfies Adapter;
    export const makeLabel = ((input: { name: string }) =>
      new LabelFormat().prefix + input.name) as Activity;
    export const main = ((argv = process.argv) => {
      process.stdout.write(makeLabel(toDurableInput(argv.slice(2))) + '\\n');
    }) satisfies CliFn;
  `,
  );
  const created = await initApp(
    { entry: './typed.ts', durable: 'makeLabel' },
    cwd,
  );
  expect(created.main).toBe('./typed.ts');
  const loaded = await loadApp({ dir: cwd });
  const revision = await compileApplicationRevision({
    appDir: loaded.appDir,
    manifest: loaded.manifest,
  });
  expect(revision.contract.cli.entrypoint.path).toBe('typed.ts');
  expect(revision.contract.activities.task.entrypoint.export).toBe('makeLabel');
}, 60_000);

test.each(['$work', 'étiquette'])(
  'wires a durable activity exported as %s',
  async (durable) => {
    write(
      'cli.js',
      `
    export function main(argv = process.argv) { console.log(argv.slice(2)); }
    export const toDurableInput = (args) => ({ name: args[0] });
    export async function ${durable}(input) { return input.name; }
  `,
    );
    await initApp({ durable }, cwd);
    const loaded = await loadApp({ dir: cwd });
    const revision = await compileApplicationRevision({
      appDir: loaded.appDir,
      manifest: loaded.manifest,
    });
    expect(revision.contract.activities.task.entrypoint.export).toBe(durable);
  },
  60_000,
);

test('refuses incomplete or ambiguous workflow handoffs', async () => {
  write('cli.js', `${source}\nexport function work() {}`);
  await expect(initApp({ durable: 'work' }, cwd)).rejects.toThrow(
    /toDurableInput/,
  );
  write('cli.js', `${source}\nexport function toDurableInput() {}`);
  for (const durable of ['work', 'main', 'toDurableInput']) {
    await expect(initApp({ durable }, cwd)).rejects.toThrow(
      /separate activity/,
    );
  }
  expect(existsSync(path.join(cwd, 'wharfie.app.js'))).toBe(false);
});

test('fails closed on malformed metadata, CommonJS and invalid IDs', async () => {
  await expect(initApp({ id: 'PRIVATE\n' }, cwd)).rejects.toThrow(/--id/);
  write('package.json', '{"PRIVATE"');
  const refused = app('init');
  expect(refused.status).toBe(1);
  expect(refused.stdout).toBe('');
  expect(refused.stderr).toMatch(/JSON syntax/);
  expect(refused.stderr).not.toContain('PRIVATE');
  write('package.json', JSON.stringify({ ...metadata, type: 'commonjs' }));
  await expect(initApp({}, cwd)).rejects.toThrow(/"type": "module"/);
  expect(existsSync(path.join(cwd, 'wharfie.app.js'))).toBe(false);
}, 60_000);

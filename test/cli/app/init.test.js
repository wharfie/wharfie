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

import { initApp } from '../../../src/cli/app/init-app.js';

const repo = fileURLToPath(new URL('../../..', import.meta.url));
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
  'export function* main() {}',
  'export function PRIVATE(',
])('requires a real direct function export: %s', async (text) => {
  write('fake.ts', text);
  await expect(initApp({ entry: 'fake.ts' }, cwd)).rejects.toThrow(
    /export function main|Cannot parse/,
  );
  expect(existsSync(path.join(cwd, 'wharfie.app.js'))).toBe(false);
});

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

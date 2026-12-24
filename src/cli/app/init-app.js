import { constants, promises as fs } from 'node:fs';
import path from 'node:path';

import { parse } from '@babel/parser';

import { assertLogicalId } from '../../core/runtime/logical-id.js';
import { isSourcePathExcluded } from './compile-application-revision.js';

/**
 * Read only regular local inputs. Never load a manifest, follow a project
 * symlink, run a package script or resolve imports to discover exports.
 * @param {string} dir - Project root.
 * @param {string} file - Validated project-relative path.
 * @param {string} hint - Recovery instruction, without untrusted file contents.
 * @returns {Promise<string>} - Source text.
 */
async function readInput(dir, file, hint) {
  try {
    const parts = file.split('/');
    for (let i = 1; i < parts.length; i++) {
      if (
        !(await fs.lstat(path.join(dir, ...parts.slice(0, i)))).isDirectory()
      ) {
        throw new Error();
      }
    }
    const absolutePath = path.join(dir, file);
    if (!(await fs.lstat(absolutePath)).isFile()) throw new Error();
    const handle = await fs.open(
      absolutePath,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error();
      return await handle.readFile('utf8');
    } finally {
      await handle.close();
    }
  } catch {
    throw new Error(`${hint} Use a regular file up to 1 MiB without symlinks.`);
  }
}

/**
 * @param {unknown} bin - npm bin declaration.
 * @returns {string} - One unambiguous program, never a library main or script.
 */
function selectBin(bin) {
  if (typeof bin === 'string') return bin;
  if (bin && typeof bin === 'object' && !Array.isArray(bin)) {
    const entries = Object.values(bin);
    if (entries.length === 1 && typeof entries[0] === 'string')
      return entries[0];
  }
  throw new Error(
    'Expected one package.json bin. Select your CLI explicitly with --entry ./src/cli.ts.',
  );
}

/**
 * @param {string} entry - Candidate from --entry or package.json.
 * @returns {string} - Source path safe in both a JS literal and shell examples.
 */
function sourcePath(entry) {
  const file = entry.replace(/^\.\//u, '');
  if (
    !file
      .split('/')
      .every((part) => /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/u.test(part)) ||
    !/\.m?[jt]s$/u.test(file) ||
    /\.d\.m?ts$/u.test(file)
  ) {
    throw new Error(
      'Use --entry with a project-relative .js, .mjs, .ts or .mts source file, e.g. ./src/cli.ts (simple names, no traversal).',
    );
  }
  if (isSourcePathExcluded(file)) {
    throw new Error(
      'This path is excluded from packaged revisions. Point --entry at source outside dist, tmp, coverage and dependency directories.',
    );
  }
  return file;
}

/**
 * Recognize direct function definitions only. A string, type declaration or
 * re-export cannot establish that the entrypoint is callable.
 * @param {string} dir - Project root.
 * @param {string} file - Entry module.
 * @returns {Promise<Set<string>>} - Direct named function exports.
 */
async function functionExports(dir, file) {
  const text = await readInput(
    dir,
    file,
    'Check --entry and its parent directories.',
  );
  let ast;
  try {
    ast = parse(text, {
      sourceType: 'module',
      plugins: file.endsWith('ts') ? ['typescript'] : [],
    });
  } catch {
    throw new Error(
      'Cannot parse --entry. Check the JavaScript or TypeScript module syntax.',
    );
  }
  const names = new Set();
  for (const node of ast.program.body) {
    if (node.type !== 'ExportNamedDeclaration') continue;
    const declaration = node.declaration;
    if (
      declaration?.type === 'FunctionDeclaration' &&
      declaration.id &&
      !declaration.generator
    ) {
      names.add(declaration.id.name);
    }
    if (
      declaration?.type === 'VariableDeclaration' &&
      declaration.kind === 'const' &&
      !declaration.declare
    ) {
      for (const { id, init } of declaration.declarations) {
        if (
          id.type === 'Identifier' &&
          (init?.type === 'ArrowFunctionExpression' ||
            (init?.type === 'FunctionExpression' && !init.generator))
        ) {
          names.add(id.name);
        }
      }
    }
  }
  return names;
}

/**
 * @param {{entry?: string, id?: string, durable?: string, print?: boolean}} options - Explicit source choices.
 * @param {string} [dir] - Project root.
 * @returns {Promise<{id: string, main: string, source: string}>} - New or previewed manifest.
 */
export async function initApp(options, dir = process.cwd()) {
  const text = await readInput(
    dir,
    'package.json',
    'Run from an ESM npm project with a package.json.',
  );
  let metadata;
  try {
    metadata = JSON.parse(text);
  } catch {
    throw new Error(
      'Fix the JSON syntax in package.json before running app init.',
    );
  }
  if (metadata?.type !== 'module') {
    throw new Error(
      'Run app init in an ESM package with "type": "module" in package.json.',
    );
  }
  const id = options.id ?? metadata.name;
  assertLogicalId(id, 'Choose --id (or use package.json name); the app ID');
  const file = sourcePath(options.entry ?? selectBin(metadata.bin));
  const names = await functionExports(dir, file);
  if (!names.has('main')) {
    throw new Error(
      'Point --entry at an import-safe module with export function main(argv = process.argv) or a main arrow function exported as a const. Keep startup calls in a separate launcher.',
    );
  }

  const main = `./${file}`;
  const task = options.durable;
  if (
    task !== undefined &&
    (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(task) ||
      task === 'main' ||
      task === 'toDurableInput' ||
      !names.has(task) ||
      !names.has('toDurableInput'))
  ) {
    throw new Error(
      'For --durable, directly export toDurableInput(args) and a separate activity function from the CLI module, e.g. export function work(input) and --durable work. Otherwise omit --durable.',
    );
  }
  const workflow = task
    ? `  durable: 'task',
  activities: { task: { path: '${main}', export: '${task}' } },
  workflows: {
    task: {
      steps: [
        { id: 'task', kind: 'activity', activity: 'task', input: { kind: 'workflow-input' } },
      ],
    },
  },
`
    : '';
  const source = `import { defineApp } from '@wharfie/wharfie/app';

export default defineApp({
  id: '${id}',
  main: '${main}',
${workflow}});
`;
  if (!options.print) {
    try {
      await fs.writeFile(path.join(dir, 'wharfie.app.js'), source, {
        flag: 'wx',
      });
    } catch (error) {
      if (
        error &&
        typeof error === 'object' &&
        'code' in error &&
        error.code === 'EEXIST'
      ) {
        throw new Error(
          'wharfie.app.js already exists. Use --print to review a proposed manifest and merge changes by hand.',
        );
      }
      throw new Error(
        'Could not create wharfie.app.js. Check directory permissions and free space, or use --print.',
      );
    }
  }
  return { id, main, source };
}

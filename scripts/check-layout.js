import { execFileSync } from 'node:child_process';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkBreakpoints } from './layout/breakpoints.js';
import {
  checkDependencies,
  checkLaunchers,
  domain,
} from './layout/dependencies.js';
import { checkPaths, portableTree } from './layout/paths.js';

// ELF, thin/universal Mach-O (both byte orders), PE, wasm and ar archives.
const binaryHeader =
  /^(?:7f454c46|feedfac[ef]|c[ef]faedfe|cafebab[ef]|b[ef]bafeca|4d5a|0061736d|213c6172)/u;

/**
 * Use the index for membership and the working tree for contents. Neither
 * node_modules nor an untracked local file may satisfy a checkout reference.
 * @param {string} root - Checkout root.
 * @param {import('./layout/dependencies.js').Report} report - Failure sink.
 * @returns {Map<string,string>} Exact paths (binary assets need no text).
 */
function inventory(root, report) {
  /** @type {(...args:string[])=>string[]} */
  const ls = (...args) =>
    execFileSync('git', ['ls-files', '-z', ...args], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    })
      .split('\0')
      .filter(Boolean);
  const files = new Map();
  const names = new Map();
  /** @type {Map<string,Set<string>>} */
  const directories = new Map();
  for (const file of ls('--cached')) {
    const key = file.normalize('NFC').toLowerCase();
    if (names.has(key)) report(file, 1, 'path-collision', names.get(key));
    names.set(key, file);
    try {
      let dir = root;
      for (const segment of file.split('/')) {
        let entries = directories.get(dir);
        if (!entries) {
          if (!lstatSync(dir).isDirectory()) throw new Error('not a directory');
          entries = new Set(readdirSync(dir));
          directories.set(dir, entries);
        }
        if (!entries.has(segment)) throw new Error('missing or wrong case');
        dir = path.join(dir, segment);
      }
      const stat = lstatSync(dir);
      if (!stat.isFile()) throw new Error('not a regular file');
      if (/^conformance\/.*\.(?:raw|json)$/u.test(file) && stat.size > 65536)
        report(file, 1, 'fixture-size', 'generate large cases from recipes');
      const text =
        /\.(?:[cm][jt]s|[jt]sx?|md|json|ya?ml|py|sh|rs|toml|html|txt|ps1|bash|blood|go|mod|sum|c|h|cc|cpp|hpp|sql)$/iu.test(
          file,
        ) || file === 'bin/wharfie';
      const portable = portableTree.test(file);
      const bytes = text || portable ? readFileSync(dir) : undefined;
      if (portable && bytes && binaryHeader.test(bytes.toString('hex', 0, 4)))
        report(file, 1, 'portable-output', 'binary signature');
      files.set(file, text && bytes ? bytes.toString('utf8') : '');
    } catch (error) {
      report(file, 1, 'tracked-file', String(error));
    }
  }
  for (const file of ls(
    '--cached',
    '--ignored',
    '--exclude-per-directory=.gitignore',
    '--',
    'src',
    'test',
    'scripts',
    'quarantine',
    'packages',
    'sdk',
    'conformance',
    'engines',
    'experiments/blood-runtime',
  )) {
    report(file, 1, 'ignored-output', file);
  }
  return files;
}

/**
 * @param {string} [root] - Checkout to inspect.
 * @returns {{errors:string[], notes:string[]}} Diagnostics suitable for CI.
 */
export function checkLayout(root = process.cwd()) {
  /** @type {string[]} */
  const errors = [];
  /** @type {string[]} */
  const notes = [];
  /** @type {(out:string[]) => import('./layout/dependencies.js').Report} */
  const sink = (out) => (file, line, rule, target) => {
    const owner = /^(?:src|test)\//u.test(file)
      ? domain(file)
      : file.split('/')[0];
    out.push(`${file}:${line} [${owner}] ${rule}: ${target}`);
  };
  const report = sink(errors);
  const files = inventory(root, report);
  checkPaths(files, root, report);
  const edges = checkDependencies(files, report, sink(notes));
  checkLaunchers(edges, report);
  return { errors, notes };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  if (process.argv.length !== 2)
    throw new Error('Usage: node scripts/check-layout.js');
  const { errors, notes } = checkLayout();
  for (const {
    file,
    line,
    domain,
    rule,
    target,
    message,
  } of checkBreakpoints())
    errors.push(`${file}:${line} [${domain}] ${rule}: ${target}: ${message}`);
  for (const note of notes) console.log(`Known ${note}`);
  for (const error of errors) console.error(error);
  if (errors.length) process.exitCode = 1;
}

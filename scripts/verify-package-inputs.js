import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';

import JSZip from 'jszip';

import { REPO_ROOT, runCommand } from './package-verification.js';

// Prove one real executable: prepared from a project with private files,
// relocated, and run after that project is gone. It builds a single target,
// and downloads one small npm package closure named by this repository's lock.
const PRIVATE = 'PRIVATE-UNDECLARED-7c1f0e94';
const DECLARED = 'DECLARED-QUERY-MARKER';
const RENDERER = `#!/bin/sh\nprintf 'rendered:%s' "$1"\n`;
const PREVIEW = '#!/bin/sh\nexit 0\n';

const BASE64 = Uint8Array.from({ length: 256 }, (_, byte) =>
  Number(/[A-Za-z0-9+/]/u.test(String.fromCharCode(byte))),
);

/**
 * @param {string | Buffer} bytes - Exact contents.
 * @returns {string} - Hex digest.
 */
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

/**
 * Visit bytes and everything packaging encodes inside them: base64 source
 * maps, Brotli activity bundles and gzip dependency archives.
 * @param {Buffer} bytes - Executable or decoded contents.
 * @param {(view: Buffer, encoding: string) => void} visit - Content check.
 * @param {string} [encoding] - Encodings removed so far.
 */
function visitDecoded(bytes, visit, encoding = 'raw') {
  visit(bytes, encoding);
  if (encoding.split('>').length > 5) return;
  for (const [name, decode] of /** @type {const} */ ([
    ['brotli', brotliDecompressSync],
    ['gzip', gunzipSync],
  ])) {
    if (encoding === 'raw') break;
    let decoded;
    try {
      decoded = decode(bytes);
    } catch {
      continue;
    }
    visitDecoded(decoded, visit, `${encoding}>${name}`);
  }
  // Encoded runs span megabytes, which a regular expression cannot match.
  for (let start = 0, end = 0; end <= bytes.length; end += 1) {
    if (end < bytes.length && BASE64[bytes[end]]) continue;
    if (end - start >= 256) {
      const encoded = bytes.toString('latin1', start, end);
      visitDecoded(Buffer.from(encoded, 'base64'), visit, `${encoding}>base64`);
    }
    start = end + 1;
  }
}

/**
 * @param {string} name - Package in this repository's lock.
 * @returns {Record<string, any>} - Lock entries for its complete closure.
 */
function lockedClosure(name) {
  const { packages } = JSON.parse(
    readFileSync(path.join(REPO_ROOT, 'package-lock.json'), 'utf8'),
  );
  /** @type {Record<string, any>} */
  const closure = {};
  const queue = [`node_modules/${name}`];
  for (const location of queue) {
    if (closure[location]) continue;
    closure[location] = packages[location];
    for (const child of Object.keys(packages[location].dependencies ?? {})) {
      let parent = location;
      while (parent && !packages[`${parent}/node_modules/${child}`]) {
        parent = parent.slice(
          0,
          Math.max(0, parent.lastIndexOf('/node_modules/')),
        );
      }
      queue.push(`${parent ? `${parent}/` : ''}node_modules/${child}`);
    }
  }
  return closure;
}

const root = realpathSync(
  mkdtempSync(path.join(os.tmpdir(), 'package-inputs-proof-')),
);
try {
  const project = path.join(root, 'private-project-name');
  const home = path.join(root, 'home');
  const renderer = path.join(root, 'private-renderer-name');
  mkdirSync(home);
  /**
   * @param {string} file - Project-relative path.
   * @param {string} contents - Exact text.
   */
  const write = (file, contents) => {
    mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
    writeFileSync(path.join(project, file), contents);
  };
  writeFileSync(renderer, RENDERER, { mode: 0o700 });

  const closure = lockedClosure('jszip');
  const dependencies = { jszip: `^${closure['node_modules/jszip'].version}` };
  write(
    'package.json',
    JSON.stringify({ type: 'module', dependencies, description: PRIVATE }),
  );
  write(
    'package-lock.json',
    JSON.stringify({
      lockfileVersion: 3,
      packages: { '': { dependencies }, ...closure },
    }),
  );
  write('sql/query.sql', `select '${DECLARED}';\n`);
  write('sql/private.sql', PRIVATE);
  write('.env', `TOKEN=${PRIVATE}\n`);
  write('node_modules/jszip/index.js', `module.exports = '${PRIVATE}';`);
  // An undeclared compiler setting must not redirect a bundled import.
  write(
    'private.ts',
    `export const main = '${PRIVATE}', run = main, invokeActivity = main;`,
  );
  write(
    'tsconfig.json',
    '{"compilerOptions":{"paths":{"*":["./private.ts"]}}}',
  );
  write('wharfie.app.js', `throw new Error('${PRIVATE}');`);
  write(
    'src/cli.ts',
    `import { readFileSync } from 'node:fs';
import { invokeActivity } from '@wharfie/wharfie/app';
import JSZip from 'jszip';
export async function main(argv: string[]) {
  const zip = await JSZip.loadAsync(readFileSync(argv[2]));
  console.log(typeof invokeActivity, await zip.file('label.txt')!.async('string'));
}
export const toDurableInput = (args: readonly string[]) => ({ label: args[0] });
`,
  );
  write(
    'src/report.ts',
    `import { readFileSync } from 'node:fs';
const query = readFileSync(new URL('../sql/query.sql', import.meta.url), 'utf8');
export async function report(input: { label: string }, runtime: any) {
  const run = (executable: string, args: string[]) =>
    runtime.helpers.run({ executable, args, env: {}, timeoutMs: 60_000 });
  return {
    query: query.trim(),
    rendered: await run('renderer', [input.label]),
    computed: (await run('interpreter', ['-p', '6 * 7'])).trim(),
    preview: runtime.helpers.available('preview'),
  };
}
`,
  );
  write(
    'wharfie.inputs.json',
    JSON.stringify({
      schemaVersion: 1,
      requires: {
        features: [
          'embedded-assets',
          'locked-dependencies',
          'supervised-helpers',
        ],
      },
      app: {
        id: 'label-report',
        main: './src/cli.ts',
        durable: 'report',
        activities: { report: { path: './src/report.ts' } },
        workflows: {
          report: {
            steps: [
              {
                id: 'report',
                kind: 'activity',
                activity: 'report',
                input: { kind: 'workflow-input' },
              },
            ],
          },
        },
      },
      sources: ['src/cli.ts', 'src/report.ts'],
      assets: { query: 'sql/query.sql' },
      dependencies: ['jszip'],
      helpers: {
        renderer: { required: true, sha256: digest(RENDERER) },
        // Interpreters find their libraries beside themselves.
        interpreter: {
          required: true,
          run: 'in-place',
          sha256: digest(readFileSync(process.execPath)),
        },
        preview: { required: false, sha256: digest(PREVIEW) },
      },
    }),
  );

  const build = {
    cwd: project,
    env: { HOME: home, TMPDIR: root, PATH: process.env.PATH },
    capture: true,
    timeoutMs: 600_000,
    killSignal: /** @type {const} */ ('SIGKILL'),
  };
  /**
   * @param {...string} args - Source app command.
   * @returns {{stdout: string, stderr: string}} - Captured output.
   */
  const wharfie = (...args) =>
    runCommand(
      process.execPath,
      [path.join(REPO_ROOT, 'bin/wharfie'), 'app', ...args],
      build,
    );
  const receipt = JSON.parse(
    wharfie('prepare-inputs', '--out', 'prepared').stdout,
  );
  const packaged = JSON.parse(wharfie('package', 'prepared', '--json').stdout);
  assert.equal(packaged.revisionId, receipt.revisionId);
  assert.equal(packaged.artifactCount, 1);
  const binary = path.join(root, 'relocated');
  renameSync(packaged.artifacts[0].path, binary);
  rmSync(project, { recursive: true });

  // Wharfie's own source map entries name its install directory, here this
  // checkout, so the builder's home is checked only in inspection output.
  const forbidden = [
    PRIVATE,
    RENDERER,
    'private-project-name',
    'private-renderer-name',
    root,
  ];
  /** @type {Set<string>} */
  const declaredIn = new Set();
  visitDecoded(readFileSync(binary), (view, encoding) => {
    for (const value of forbidden) {
      assert.ok(
        !view.includes(value),
        `Private input ${forbidden.indexOf(value)} found in ${encoding} bytes.`,
      );
    }
    if (view.includes(DECLARED)) declaredIn.add(encoding);
  });
  // The declared marker proves that the search reads compressed bundles.
  assert.ok(
    [...declaredIn].some((encoding) => encoding.endsWith('base64>brotli')),
    `Declared asset was only found in: ${[...declaredIn].join(', ') || 'nothing'}.`,
  );

  const environment = {
    HOME: home,
    TMPDIR: root,
    WHARFIE_DATA_ROOT: path.join(root, 'data'),
    PATH: '',
    WHARFIE_HELPER_INTERPRETER: realpathSync(process.execPath),
  };
  /**
   * @param {string[]} args - Arguments after the relocated executable.
   * @param {Record<string, string>} [helpers] - Helper bindings.
   * @returns {{ok: boolean, output: string}} - Exit success and output.
   */
  const app = (args, helpers = { WHARFIE_HELPER_RENDERER: renderer }) => {
    const options = {
      ...build,
      cwd: home,
      env: { ...environment, ...helpers },
      timeoutMs: 120_000,
    };
    try {
      return { ok: true, output: runCommand(binary, args, options).stdout };
    } catch (error) {
      return { ok: false, output: String(error) };
    }
  };

  const inspected = app(['wharfie', 'inputs']);
  assert.ok(inspected.ok, inspected.output);
  const { embedded, install, host } = JSON.parse(inspected.output);
  assert.deepEqual(
    { embedded, install },
    { embedded: receipt.embedded, install: receipt.install },
  );
  assert.deepEqual(
    host.map((/** @type {any} */ { name, status }) => [name, status]),
    [
      ['interpreter', 'verified'],
      ['preview', 'unbound'],
      ['renderer', 'verified'],
    ],
  );
  for (const value of [...forbidden, os.homedir()]) {
    assert.ok(!inspected.output.includes(value));
    assert.ok(!JSON.stringify(receipt).includes(value));
  }

  const archive = path.join(home, 'labels.zip');
  writeFileSync(
    archive,
    await new JSZip()
      .file('label.txt', 'from-zip')
      .generateAsync({ type: 'nodebuffer' }),
  );
  assert.equal(app([archive]).output, 'function from-zip\n');
  const report = app(['wharfie', 'run', '--name', 'first', '--', 'Ada']);
  if (!report.ok) {
    // This store is deleted below, so report what the run retained.
    const run = /wfr_[\w-]{43}/u.exec(report.output)?.[0] ?? '';
    const retained = ['output', '--run-id', run, '--confirm-sensitive-output'];
    assert.fail(
      `${report.output}\n${app(['wharfie', ...retained, '--json']).output}`,
    );
  }
  assert.match(report.output, /rendered:Ada/u);
  assert.match(report.output, new RegExp(DECLARED, 'u'));
  assert.match(report.output, /"computed":\s*"42"/u);
  assert.match(report.output, /"preview":\s*false/u);

  // A missing or replaced required helper stops work without running it.
  assert.ok(!app(['wharfie', 'inputs'], {}).ok);
  assert.ok(!app(['wharfie', 'run', '--name', 'missing', '--', 'Ada'], {}).ok);
  writeFileSync(renderer, `#!/bin/sh\n: > '${root}/unverified-ran'\n`);
  assert.ok(!app(['wharfie', 'inputs']).ok);
  assert.ok(!app(['wharfie', 'run', '--name', 'replaced', '--', 'Ada']).ok);
  assert.ok(!existsSync(path.join(root, 'unverified-ran')));
  assert.equal(app([archive]).output, 'function from-zip\n');
  process.stdout.write(
    'Verified a relocated app with embedded inputs, an npm package and checked helpers.\n',
  );
} finally {
  rmSync(root, { recursive: true, force: true });
}

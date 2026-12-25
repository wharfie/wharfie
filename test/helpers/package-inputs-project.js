import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { create as createTar } from 'tar';

/** Appears only in files that no declaration names. */
export const SENTINEL = 'PRIVATE-UNLISTED-5eb4b2a8c1';

/** @param {string | Buffer} bytes */
export const digest = (bytes) =>
  createHash('sha256').update(bytes).digest('hex');

/**
 * A disposable project whose undeclared files carry a sentinel, and whose
 * code records any execution during preparation.
 */
export function createProject() {
  const root = realpathSync(
    mkdtempSync(path.join(os.tmpdir(), 'package-inputs-test-')),
  );
  const dir = path.join(root, 'project');
  const ran = path.join(root, 'ran');
  const probe = `require('node:fs').writeFileSync(${JSON.stringify(ran)}, '');`;

  /** @param {string} file @param {string | Buffer} contents */
  function write(file, contents) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), contents);
  }

  /** @type {Record<string, any>} */
  const declaration = {
    schemaVersion: 1,
    app: { id: 'sample', main: './src/cli.ts' },
    sources: ['src/cli.ts'],
    assets: { query: 'sql/query.sql' },
  };
  write(
    'src/cli.ts',
    `import { readFileSync } from 'node:fs';
     const query = readFileSync(new URL('../sql/query.sql', import.meta.url), 'utf8');
     export function main(argv: string[]) { console.log(query.trim(), argv[2]); }`,
  );
  write('sql/query.sql', 'select 1;\n');
  write('package.json', JSON.stringify({ type: 'module' }));
  write('.env', SENTINEL);
  write('sql/private.sql', SENTINEL);
  write('wharfie.app.js', `${probe} throw new Error('${SENTINEL}');`);
  write('esbuild.config.js', probe);
  // An undeclared compiler setting that redirects imports to private code.
  write(
    'hijack.ts',
    `${probe} export const run = '${SENTINEL}', main = run, invokeActivity = run;`,
  );
  write(
    'tsconfig.json',
    JSON.stringify({ compilerOptions: { paths: { '*': ['./hijack.ts'] } } }),
  );

  return {
    root,
    dir,
    ran,
    probe,
    declaration,
    write,
    read: (/** @type {string} */ file) =>
      readFileSync(path.join(dir, file), 'utf8'),
    save: () => write('wharfie.inputs.json', JSON.stringify(declaration)),
    remove: () => rmSync(root, { recursive: true, force: true }),
  };
}

/** @typedef {ReturnType<typeof createProject>} Project */
/** @typedef {{files: Record<string, string>, manifest?: Record<string, any>, lock?: Record<string, any>, tamper?: boolean, rename?: Record<string, string>}} Package */

/**
 * Publish synthetic packages at locked URLs. Only npm's own archive layout
 * and lock format are used, so the production download path stays intact.
 * @param {Project} project - Project that receives package.json and its lock.
 * @param {Record<string, Package>} packages - Packages by name.
 * @param {string[]} [roots] - Direct dependencies.
 * @returns {Promise<(url: any) => Promise<Response>>} - Registry fetch.
 */
export async function publishPackages(project, packages, roots) {
  /** @type {Map<string, Buffer>} */
  const archives = new Map();
  /** @type {Record<string, any>} */
  const locked = {};
  for (const [name, item] of Object.entries(packages)) {
    const parent = path.join(project.root, 'registry', name);
    /** @type {Record<string, any>} */
    const manifest = { name, version: '1.2.3', ...item.manifest };
    const files = {
      'package.json': JSON.stringify(manifest),
      ...item.files,
    };
    for (const [file, contents] of Object.entries(files)) {
      const target = path.join(parent, 'package', file);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, contents);
    }
    const archive = path.join(parent, 'package.tgz');
    await createTar(
      {
        cwd: parent,
        file: archive,
        gzip: true,
        portable: true,
        // Some file systems cannot hold the colliding names under test.
        onWriteEntry(entry) {
          entry.path = item.rename?.[entry.path] ?? entry.path;
        },
      },
      Object.keys(files).map((file) => `package/${file}`),
    );
    const bytes = readFileSync(archive);
    const url = `https://registry.example/${name}/-/${name}-1.2.3.tgz`;
    archives.set(url, item.tamper ? Buffer.concat([bytes, bytes]) : bytes);
    const { dependencies, optionalDependencies, os: platforms } = manifest;
    locked[`node_modules/${name}`] = {
      version: '1.2.3',
      resolved: url,
      integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
      ...(dependencies ? { dependencies } : {}),
      ...(optionalDependencies ? { optionalDependencies } : {}),
      ...(platforms ? { os: platforms } : {}),
      ...item.lock,
    };
  }
  const dependencies = Object.fromEntries(
    (roots ?? Object.keys(packages)).map((name) => [name, '^1.0.0']),
  );
  project.write(
    'package.json',
    JSON.stringify({ type: 'module', dependencies, private: SENTINEL }),
  );
  project.write(
    'package-lock.json',
    JSON.stringify({
      lockfileVersion: 3,
      packages: { '': { dependencies }, ...locked },
    }),
  );
  return async (url) => {
    const bytes = archives.get(String(url));
    if (!bytes) throw new Error(`Unexpected download: ${url}`);
    return new Response(new Uint8Array(bytes));
  };
}

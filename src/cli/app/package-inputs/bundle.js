import { promises as fs } from 'node:fs';
import { isUtf8 } from 'node:buffer';
import { isBuiltin } from 'node:module';
import path from 'node:path';

import { build } from '../../../core/lib/esbuild.js';
import { portableSource } from './source-files.js';

/** @typedef {{file: string, lines: string[], app: {file: string, exports: string[]}}} Wrapper */

const MAX_BUNDLE_BYTES = 32 * 1024 * 1024;
const APP_SPECIFIER = '@wharfie/wharfie/app';
const isScript = (/** @type {string} */ file) => /\.[cm]?[jt]sx?$/u.test(file);

/**
 * Materialize only declared bytes. The bundler resolves modules here, never
 * in the project, so nothing undeclared can be found.
 * @param {string} work - Private directory.
 * @param {{type: string, sources: Map<string, Buffer>, assets: Map<string, {file: string, bytes: Buffer}>}} inputs - Stable declared bytes.
 */
async function writeInputs(work, { type, sources, assets }) {
  const write = async (
    /** @type {string} */ file,
    /** @type {string | Buffer} */ contents,
  ) => {
    const destination = path.join(work, file);
    await fs.mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
    await fs.writeFile(destination, contents, { flag: 'wx', mode: 0o600 });
  };
  const names = new Map([...assets].map(([name, { file }]) => [file, name]));
  // Only the module type affects how a source is read. Everything else in
  // package.json, and any tsconfig.json, stays out of the build.
  await write('app/package.json', JSON.stringify({ type }));
  for (const [file, bytes] of sources) {
    const directory = path.posix.dirname(`app/${file}`);
    await write(
      `app/${file}`,
      isScript(file)
        ? portableSource(bytes.toString('utf8'), file, (asset) => {
            const name = names.get(asset);
            return name && path.posix.relative(directory, `assets/${name}.cjs`);
          })
        : bytes,
    );
  }
  for (const [name, { bytes }] of assets) {
    const value = isUtf8(bytes)
      ? JSON.stringify(bytes.toString('utf8'))
      : `${JSON.stringify(bytes.toString('base64'))}, "base64"`;
    await write(
      `assets/${name}.cjs`,
      `module.exports = Buffer.from(${value});\n`,
    );
  }
}

/**
 * @param {unknown} error - Bundler failure.
 * @returns {Error} - First problem with its project-relative location.
 */
function describeFailure(error) {
  const [problem] =
    /** @type {{errors?: import('esbuild').Message[]}} */ (error).errors ?? [];
  if (!problem) return error instanceof Error ? error : new Error('Failed.');
  const { text, location } = problem;
  const missing = /^Could not resolve "([^"]+)"/u.exec(text)?.[1];
  const hint = !missing
    ? /^Top-level await/u.test(text)
      ? ' Move that await into a function.'
      : ''
    : missing.startsWith('.')
      ? ' List that module in sources.'
      : ' List that npm package in dependencies.';
  const place = location
    ? `${location.file.replace(/^app\//u, '')}:${location.line} `
    : '';
  return new Error(
    `Cannot bundle ${place}${text}${/[.!?]$/u.test(text) ? '' : '.'}${hint}`,
  );
}

/**
 * Reject dependency code that expects its installed directory, and modules
 * that remain outside the bundle.
 * @param {string} work - Private directory.
 * @param {import('esbuild').Metafile} metafile - Complete module graph.
 * @returns {Promise<Set<string>>} - Inputs with bytes in at least one output.
 */
async function auditGraph(work, metafile) {
  const used = new Set();
  for (const output of Object.values(metafile.outputs)) {
    for (const [file, { bytesInOutput }] of Object.entries(output.inputs)) {
      if (bytesInOutput > 0) used.add(file);
    }
  }
  for (const [file, { imports }] of Object.entries(metafile.inputs)) {
    if (!/^(?:app|assets|entry|node_modules)\//u.test(file)) {
      throw new Error('A bundled module resolved outside the declared inputs.');
    }
    const label = file.replace(/^app\//u, '');
    const outside = imports.find(
      (item) =>
        item.external &&
        !isBuiltin(item.path) &&
        item.path !== APP_SPECIFIER &&
        !file.startsWith('entry/'),
    );
    if (outside) {
      throw new Error(
        `Cannot bundle ${label}: it can load ${outside.path}, which package-lock.json does not provide.`,
      );
    }
    if (file.startsWith('node_modules/') && used.has(file) && isScript(file)) {
      try {
        portableSource(await fs.readFile(path.join(work, file), 'utf8'), file);
      } catch (error) {
        throw new Error(
          `Cannot bundle an npm dependency. ${error instanceof Error ? error.message : ''}`,
        );
      }
    }
  }
  return used;
}

/**
 * Bundle each wrapper with the application module it calls. CommonJS output
 * keeps literal require calls for built-ins, which the ordinary revision
 * audit accepts, and matches the format of packaged executables.
 * @param {string} work - Private directory that may contain node_modules.
 * @param {Parameters<typeof writeInputs>[1]} inputs - Stable declared bytes.
 * @param {Wrapper[]} wrappers - Generated entry modules.
 * @returns {Promise<{modules: Map<string, string>, used: Set<string>}>} - Self-contained modules and contributing inputs.
 */
export async function bundleInputs(work, inputs, wrappers) {
  await writeInputs(work, inputs);
  await fs.mkdir(path.join(work, 'entry'), { mode: 0o700 });
  await fs.copyFile(
    new URL('./runtime.js', import.meta.url),
    path.join(work, 'entry/runtime.mjs'),
  );
  for (const { file, lines, app } of wrappers) {
    // A static re-export makes a missing export a build error. The wrapper
    // still imports this module lazily, after it has checked helpers.
    await fs.writeFile(
      path.join(work, `entry/${file}.app.mjs`),
      `export { ${app.exports.join(', ')} } from ${JSON.stringify(`../app/${app.file}`)};\n`,
    );
    await fs.writeFile(
      path.join(work, `entry/${file}.mjs`),
      `import inputs from './package-inputs.receipt.json';\n${lines.join('\n')}\n`,
    );
  }

  let result;
  try {
    result = await build({
      absWorkingDir: work,
      entryPoints: Object.fromEntries(
        wrappers.map(({ file }) => [file, `entry/${file}.mjs`]),
      ),
      outdir: 'out',
      outExtension: { '.js': '.cjs' },
      write: false,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node24',
      tsconfigRaw: '{}',
      nodePaths: [],
      external: ['./package-inputs.receipt.json', APP_SPECIFIER],
      define: { 'import.meta.main': 'false' },
      legalComments: 'inline',
      metafile: true,
      logLevel: 'silent',
    });
  } catch (error) {
    throw describeFailure(error);
  }
  const { metafile, outputFiles = [] } = result;
  if (!metafile) throw new Error('The bundler returned no module graph.');
  const used = await auditGraph(work, metafile);
  const modules = new Map(
    outputFiles.map(({ path: file, text }) => [path.basename(file), text]),
  );
  if (
    outputFiles.reduce((total, { contents }) => total + contents.length, 0) >
    MAX_BUNDLE_BYTES
  ) {
    throw new Error('Bundled modules exceed 32 MiB combined.');
  }
  return { modules, used };
}

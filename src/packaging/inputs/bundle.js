import { promises as fs, realpathSync } from 'node:fs';
import { isUtf8 } from 'node:buffer';
import { isBuiltin } from 'node:module';
import path from 'node:path';

import { parse as parseJavaScript } from '@babel/parser';

import { build } from '../../../core/lib/esbuild.js';
import { portableSource } from './source-files.js';

/** @typedef {{file: string, lines: string[], app: {file: string, exports: Record<string, string>, receiver?: string}}} Wrapper */
/** @typedef {{files: Map<string, string>, edges: Set<string>}} Resolutions */

const MAX_BUNDLE_BYTES = 32 * 1024 * 1024;
const APP_SPECIFIER = '@wharfie/wharfie/app';
const isScript = (/** @type {string} */ file) => /\.[cm]?[jt]sx?$/iu.test(file);
const isDependencyScript = (/** @type {string} */ file) => {
  const ext = path.posix.extname(file);
  return ext === '' || isScript(file);
};

/**
 * @param {string} root - Allowed directory root.
 * @param {string} target - Candidate absolute path.
 * @returns {boolean} - Whether target stays strictly beneath root.
 */
function isWithin(root, target) {
  const relative = path.relative(root, target);
  return (
    relative !== '' &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

/**
 * Keep every esbuild resolution and file read inside the staged inputs before
 * any undeclared host file can be opened, parsed, or named in an error.
 * @param {string} work - Canonical private staging root.
 * @param {Resolutions} checked - Approved graph paths and importer-specific edges.
 * @returns {import('esbuild').Plugin} - Confinement plugin.
 */
function createConfinementPlugin(work, checked) {
  const workRoot = realpathSync.native(work);
  const entryDir = path.join(workRoot, 'entry');
  const appDir = path.join(workRoot, 'app');
  const appPackageJson = path.join(appDir, 'package.json');
  const assetsDir = path.join(workRoot, 'assets');
  const nodeModulesDir = path.join(workRoot, 'node_modules');
  const allAllowed = [entryDir, appDir, assetsDir, nodeModulesDir];
  const logical = (/** @type {string} */ file) =>
    path.relative(workRoot, file).split(path.sep).join('/');

  /**
   * @param {string} target - Candidate path from esbuild.
   * @param {string[]} roots - Allowed canonical roots.
   * @param {string} outsideMessage - Rejection text for out-of-tree targets.
   * @returns {{ errors: [{ text: string }] } | null} - Error if outside or case-mismatched.
   */
  function checkPath(target, roots, outsideMessage) {
    const wrongCase = 'Module path case must match the declared file on disk.';
    let canonical;
    try {
      canonical = realpathSync.native(target);
    } catch {
      // esbuild ignores case when it looks for a module. A case-sensitive
      // filesystem then has no file by the name that was imported.
      const inside = roots.some((root) => isWithin(root, target));
      return { errors: [{ text: inside ? wrongCase : outsideMessage }] };
    }
    if (
      canonical === appPackageJson ||
      !roots.some((root) => isWithin(root, canonical))
    ) {
      return { errors: [{ text: outsideMessage }] };
    }
    if (canonical !== target) {
      return { errors: [{ text: wrongCase }] };
    }
    return null;
  }

  /**
   * @param {string} importer - Absolute importer path.
   * @param {boolean} allowPackages - Whether bare package resolution is allowed.
   * @returns {string[]} - Roots this importer may reach.
   */
  function allowedRoots(importer, allowPackages) {
    if (isWithin(entryDir, importer)) return [entryDir, appDir];
    if (isWithin(appDir, importer)) {
      return allowPackages
        ? [appDir, assetsDir, nodeModulesDir]
        : [appDir, assetsDir];
    }
    if (isWithin(nodeModulesDir, importer)) return [nodeModulesDir];
    return [];
  }

  /** @type {import('esbuild').Plugin} */
  return {
    name: 'wharfie-package-inputs-confinement',
    setup(buildContext) {
      buildContext.onResolve({ filter: /.*/u }, async (args) => {
        if (args.pluginData?.confined) return null;
        if (args.kind === 'entry-point') {
          const directory = args.resolveDir || workRoot;
          const candidate = path.resolve(directory, args.path);
          const pathError = checkPath(
            candidate,
            [entryDir],
            'Cannot resolve outside declared inputs.',
          );
          if (pathError) return pathError;
          const entry = logical(candidate);
          checked.files.set(entry, entry);
          return null;
        }
        const inEntry = isWithin(entryDir, args.importer);
        if (
          args.path === APP_SPECIFIER ||
          (inEntry && args.path === './package-inputs.receipt.json')
        ) {
          return { path: args.path, external: true };
        }
        if (args.path.startsWith('node:')) {
          return isBuiltin(args.path)
            ? { path: args.path, external: true }
            : { errors: [{ text: 'Cannot resolve outside declared inputs.' }] };
        }
        if (
          path.isAbsolute(args.path) ||
          args.path.includes('\\') ||
          /^[A-Za-z][A-Za-z0-9+.-]*:/u.test(args.path)
        ) {
          return {
            errors: [{ text: 'Cannot resolve outside declared inputs.' }],
          };
        }
        const specifierPath = args.path.split(/[?#]/u, 1)[0];
        const isRelative =
          specifierPath === '.' ||
          specifierPath === '..' ||
          specifierPath.startsWith('./') ||
          specifierPath.startsWith('../');
        if (isRelative) {
          const candidate = path.resolve(args.resolveDir, specifierPath);
          const roots = allowedRoots(args.importer, false);
          if (
            path.relative(appDir, candidate).toLowerCase() === 'package.json' ||
            !roots.some(
              (root) => candidate === root || isWithin(root, candidate),
            )
          ) {
            return {
              errors: [{ text: 'Cannot resolve outside declared inputs.' }],
            };
          }
        } else if (specifierPath.split('/').includes('..')) {
          return {
            errors: [{ text: 'Cannot resolve outside declared inputs.' }],
          };
        }

        const resolved = await buildContext.resolve(args.path, {
          kind: args.kind,
          importer: args.importer,
          resolveDir: args.resolveDir,
          with: args.with,
          pluginData: { confined: true },
        });
        if (resolved.errors.length > 0) {
          const escaped = resolved.errors.some(
            ({ location }) =>
              location && !/^(?:app|entry|node_modules)\//u.test(location.file),
          );
          return escaped
            ? { errors: [{ text: 'Cannot resolve outside declared inputs.' }] }
            : null;
        }
        if (resolved.external) return resolved;
        if (
          (resolved.namespace && resolved.namespace !== 'file') ||
          !resolved.path
        ) {
          return {
            errors: [{ text: 'Cannot resolve outside declared inputs.' }],
          };
        }
        const roots = allowedRoots(args.importer, !isRelative);
        const pathError = checkPath(
          resolved.path,
          roots,
          'Cannot resolve outside declared inputs.',
        );
        if (pathError) return pathError;
        // Returning the path loses the package type. Let esbuild resolve it
        // natively, but require the exact checked edge in the final graph.
        const file = logical(resolved.path);
        const importer = logical(args.importer);
        const target = file + (resolved.suffix ?? '');
        checked.files.set(target, file);
        const edge = [importer, args.kind, args.path, target];
        checked.edges.add(JSON.stringify(edge));
        return null;
      });

      buildContext.onLoad({ filter: /.*/u }, (args) => {
        const file = logical(args.path);
        if (
          (args.namespace && args.namespace !== 'file') ||
          checked.files.get(file + (args.suffix ?? '')) !== file
        ) {
          return {
            errors: [{ text: 'Cannot read outside declared inputs.' }],
          };
        }
        return checkPath(
          args.path,
          allAllowed,
          'Cannot read outside declared inputs.',
        );
      });
    },
  };
}

/**
 * Strip sourceMappingURL comments that survived legalComments so downstream
 * SEA bundling never reads external .map files referenced by sources or deps.
 * @param {string} code - Bundled JavaScript module text.
 * @returns {string} - Module text without sourceMappingURL directives.
 */
function stripSourceMapComments(code) {
  if (!code.includes('sourceMappingURL')) return code;
  const ast = parseJavaScript(code, {
    allowReturnOutsideFunction: true,
    sourceType: 'unambiguous',
  });
  const comments = (ast.comments ?? []).flatMap((comment) =>
    typeof comment.start === 'number' &&
    typeof comment.end === 'number' &&
    /^[@#]\s*sourceMappingURL=/u.test(comment.value)
      ? [{ start: comment.start, end: comment.end }]
      : [],
  );
  if (!comments.length) return code;
  let output = code;
  for (const comment of comments.sort(
    (left, right) => right.start - left.start,
  )) {
    output =
      output.slice(0, comment.start) +
      output.slice(comment.start, comment.end).replace(/[^\r\n]/gu, ' ') +
      output.slice(comment.end);
  }
  return output;
}

/**
 * Materialize only declared bytes. The bundler resolves modules here, never
 * in the project, so nothing undeclared can be found.
 * @param {string} work - Private directory.
 * @param {{type: string, sources: Map<string, Buffer>, assets: Map<string, {file: string, bytes: Buffer}>}} inputs - Stable declared bytes.
 * @returns {Promise<Set<string>>} - Sources with ES module exports.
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
  /** @type {Set<string>} */
  const esm = new Set();
  for (const [file, bytes] of sources) {
    if (!isScript(file)) {
      await write(`app/${file}`, bytes);
      continue;
    }
    const directory = path.posix.dirname(`app/${file}`);
    const embed = (/** @type {string} */ asset) => {
      const name = names.get(asset);
      return name && path.posix.relative(directory, `assets/${name}.cjs`);
    };
    const text = portableSource(bytes.toString('utf8'), file, embed, esm);
    await write(`app/${file}`, text);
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
  return esm;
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
  if (location && !/^(?:app|entry|node_modules)\//u.test(location.file)) {
    return new Error('Cannot bundle: Cannot resolve outside declared inputs.');
  }
  const missing = /^Could not resolve "([^"]+)"/u.exec(text)?.[1];
  const hint = !missing
    ? /^Top-level await/u.test(text)
      ? ' Move that await into a function.'
      : ''
    : missing.startsWith('.')
      ? ' List that module in sources.'
      : ' List that npm package in dependencies.';
  const place =
    location && /^(?:app|node_modules)\//u.test(location.file)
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
 * @param {Resolutions} checked - Paths approved by the confinement plugin.
 * @returns {Promise<Set<string>>} - Inputs with bytes in at least one output.
 */
async function auditGraph(work, metafile, checked) {
  // esbuild includes query strings and fragments in graph identities. Audit
  // and inventory the underlying file, including its actual script extension.
  const physical = (/** @type {string} */ id) => {
    const file = checked.files.get(id);
    if (!file || !/^(?:app|assets|entry|node_modules)\//u.test(file)) {
      throw new Error('Bundled module outside declared inputs.');
    }
    return file;
  };
  const used = new Set();
  for (const output of Object.values(metafile.outputs)) {
    for (const [file, { bytesInOutput }] of Object.entries(output.inputs)) {
      if (bytesInOutput > 0) used.add(physical(file));
    }
  }
  for (const [id, { imports }] of Object.entries(metafile.inputs)) {
    const file = physical(id);
    for (const item of imports) {
      if (item.external) continue;
      const original = item.original ?? item.path;
      const edge = [file, item.kind, original, item.path];
      if (!checked.edges.has(JSON.stringify(edge))) {
        throw new Error('Import differs from its audited resolution.');
      }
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
    if (
      file.startsWith('node_modules/') &&
      used.has(file) &&
      isDependencyScript(file)
    ) {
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
  const esm = await writeInputs(work, inputs);
  await fs.mkdir(path.join(work, 'entry'), { mode: 0o700 });
  await fs.copyFile(
    new URL('../../../core/runtime/package-input-helpers.js', import.meta.url),
    path.join(work, 'entry/runtime.mjs'),
  );
  // `app package` selects exports from a module with no declared type, so
  // `default` from compiled CommonJS is `exports.default`. An .mjs file or a
  // "type" inherited from a directory above would select `module.exports`.
  await fs.writeFile(path.join(work, 'entry/package.json'), '{}\n');
  for (const { file, lines, app } of wrappers) {
    // Keep missing exports a build error. Use fixed aliases so the lazy
    // import's promise never calls an application export named `then`.
    const source = JSON.stringify(`../app/${app.file}`);
    const specifiers = Object.entries(app.exports)
      .map(([alias, authored]) => `${authored} as ${alias}`)
      .join(', ');
    let bridge = `export { ${specifiers} } from ${source};\n`;
    if (app.receiver) {
      // Namespace imports wrap CommonJS exports. A literal require inside
      // this lazy bridge keeps the original object (including private state).
      if (esm.has(app.file)) {
        bridge += `export * as ${app.receiver} from ${source};\n`;
      } else {
        bridge += `export const ${app.receiver} = require(${source});\n`;
      }
    }
    await fs.writeFile(path.join(work, `entry/${file}.app.js`), bridge);
    await fs.writeFile(
      path.join(work, `entry/${file}.mjs`),
      `import inputs from './package-inputs.receipt.json';\n${lines.join('\n')}\n`,
    );
  }

  const workRoot = realpathSync.native(work);
  /** @type {Resolutions} */
  const checked = { files: new Map(), edges: new Set() };
  let result;
  try {
    result = await build({
      absWorkingDir: workRoot,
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
      plugins: [createConfinementPlugin(workRoot, checked)],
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
  const used = await auditGraph(workRoot, metafile, checked);
  const modules = new Map(
    outputFiles.map(({ path: file, text }) => [
      path.basename(file),
      stripSourceMapComments(text),
    ]),
  );
  if (
    outputFiles.reduce((total, { contents }) => total + contents.length, 0) >
    MAX_BUNDLE_BYTES
  ) {
    throw new Error('Bundled modules exceed 32 MiB combined.');
  }
  return { modules, used };
}

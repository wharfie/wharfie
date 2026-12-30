import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { defineApp } from '../../../app.js';
import { isSea } from '../../../core/lib/node-sea.js';
import { WHARFIE_VERSION } from '../../../core/lib/version.js';
import { validateAppManifest } from '../../../core/runtime/app-manifest.js';
import { sha256Base64Url } from '../../../core/runtime/content-id.js';
import { inspectHelpers } from '../../../core/runtime/package-input-helpers.js';
import {
  PACKAGE_INPUT_FILE,
  PACKAGE_INPUT_HEADER,
} from '../../../core/runtime/package-input-receipt.js';
import { compileApplicationRevision } from '../compile-application-revision.js';
import { compileAppManifest } from '../load-app.js';
import { bundleInputs } from './bundle.js';
import { DECLARATION_FILE, parseDeclaration } from './declaration.js';
import { materializeDependencies } from './dependencies.js';
import { ProjectFiles, sha256 } from './files.js';

/**
 * Point an ordinary v4 manifest at generated wrappers.
 * @param {import('./declaration.js').PackageInputs} inputs - Parsed declaration.
 * @returns {{manifest: Record<string, any>, wrappers: import('./bundle.js').Wrapper[]}} - Validated source manifest and wrapper modules.
 */
function lowerApp(inputs) {
  // Authored JSON is unknown here. validateAppManifest checks it below.
  const manifest = /** @type {(app: any) => Record<string, any>} */ (defineApp)(
    inputs.app,
  );
  /** @type {import('./bundle.js').Wrapper[]} */
  const wrappers = [];

  /**
   * @param {any} entrypoint - Authored Node entrypoint, replaced in place.
   * @param {string} label - Public manifest field.
   * @param {string} file - Wrapper name.
   * @param {string} name - Generated export.
   * @returns {import('./bundle.js').Wrapper['app']} - Selected application module and authored export for each role.
   */
  function select(entrypoint, label, file, name) {
    const source = String(entrypoint?.path).replace(/^\.\//u, '');
    if (!inputs.sources.includes(source) || source === entrypoint.path) {
      throw new Error(
        `${label} must name a listed source with a leading ./, for example ./${inputs.sources[0]}.`,
      );
    }
    const authored = entrypoint.export;
    if (typeof authored !== 'string' || !/^[A-Za-z_$][\w$]*$/u.test(authored)) {
      throw new Error(`${label} must select a named or default export.`);
    }
    entrypoint.path = `./${file}.cjs`;
    entrypoint.export = name;
    return { file: source, exports: { [name]: authored } };
  }

  const cli = select(manifest.cli?.entrypoint, 'app main', 'cli', 'main');
  // `app package` calls a CLI function as a method of its module. Reading the
  // namespace from `app` avoids resolving a promise with an exported `then`.
  cli.receiver = 'receiver';
  const lines = [
    'export async function main(argv) {',
    "  const app = await import('./cli.app.js');",
    '  const command = app.main;',
    "  return typeof command?.parseAsync === 'function'",
    '    ? command.parseAsync(argv)',
    '    : Reflect.apply(command, app.receiver, [argv]);',
    '}',
  ];
  const { durable } = manifest.cli;
  if (durable) {
    const mapper = durable.export;
    if (typeof mapper !== 'string' || !/^[A-Za-z_$][\w$]*$/u.test(mapper)) {
      throw new Error('app durable must select a named export.');
    }
    cli.exports.toDurableInput = mapper;
    lines.push(
      'export async function toDurableInput(args) {',
      "  const app = await import('./cli.app.js');",
      '  return app.toDurableInput(args);',
      '}',
    );
    durable.export = 'toDurableInput';
  }
  wrappers.push({ file: 'cli', lines, app: cli });

  for (const [id, activity] of Object.entries(manifest.activities ?? {})) {
    if (activity && Object.hasOwn(activity, 'externalPackages')) {
      throw new Error(
        `Activity ${id} uses externalPackages, which prepared inputs do not support. List pure JavaScript packages in dependencies instead.`,
      );
    }
    const file = `activity-${id}`;
    const app = select(activity?.entrypoint, `Activity ${id}`, file, 'run');
    wrappers.push({
      file,
      app,
      lines: [
        "import { withHelpers } from './runtime.mjs';",
        'export async function run(input, runtime) {',
        '  const attempt = withHelpers(runtime, inputs.install);',
        `  const app = await import('./${file}.app.js');`,
        '  return app.run(input, attempt);',
        '}',
      ],
    });
  }

  // Validate everything that needs no files before any download or bundling.
  const canonical = structuredClone(manifest);
  for (const { entrypoint } of [
    canonical.cli,
    ...Object.values(canonical.activities ?? {}),
  ]) {
    entrypoint.path = entrypoint.path.slice(2);
  }
  validateAppManifest(canonical, 'app');
  return { manifest, wrappers };
}

/**
 * Describe only what reached the bundles, by logical name and digest.
 * @param {Set<string>} used - Contributing inputs.
 * @param {Map<string, Buffer>} sources - Declared modules.
 * @param {Map<string, {file: string, bytes: Buffer}>} assets - Declared assets.
 * @param {import('./dependencies.js').LockedPackage[]} packages - Locked closure.
 * @param {string[]} dependencies - Declared root packages.
 * @returns {Record<string, any>} - Path-free embedded inventory.
 */
function describeEmbedded(used, sources, assets, packages, dependencies) {
  const embeddedPackages = packages.filter(({ location }) =>
    [...used].some(
      (file) =>
        file.startsWith(`${location}/`) &&
        !file.slice(location.length + 1).startsWith('node_modules/'),
    ),
  );
  const unused = [
    ...[...assets.keys()].filter((name) => !used.has(`assets/${name}.cjs`)),
    ...dependencies.filter(
      (name) =>
        !embeddedPackages.some(
          (item) => item.location === `node_modules/${name}`,
        ),
    ),
  ];
  if (unused.length) {
    throw new Error(
      `Nothing in the app uses: ${unused.join(', ')}. Remove each unused declaration, or read assets with readFileSync(new URL('./name', import.meta.url), 'utf8').`,
    );
  }
  return {
    sources: [...sources]
      .filter(([file]) => used.has(`app/${file}`))
      .map(([name, bytes]) => ({ name, sha256: sha256(bytes) })),
    assets: [...assets].map(([name, { bytes }]) => ({
      name,
      bytes: bytes.length,
      sha256: sha256(bytes),
    })),
    packages: embeddedPackages.map(({ name, version, integrity }) => ({
      name,
      version,
      integrity,
    })),
  };
}

/**
 * @param {string} root - Canonical project root.
 * @param {string} work - Private build directory.
 * @param {string | undefined} out - New project child, or a disposable check.
 * @returns {Promise<Record<string, any>>} - Package-input receipt.
 */
async function prepare(root, work, out) {
  const files = new ProjectFiles(root);
  const inputs = parseDeclaration(files.json(DECLARATION_FILE));
  const { manifest, wrappers } = lowerApp(inputs);
  const sources = new Map(
    inputs.sources.map((file) => [file, files.input(file)]),
  );
  const assets = new Map(
    [...inputs.assets].map(([name, file]) => [
      name,
      { file, bytes: files.input(file) },
    ]),
  );
  const { type } = files.json('package.json');
  const packages = await materializeDependencies(
    files,
    inputs.dependencies,
    work,
  );
  const { modules, used } = await bundleInputs(
    work,
    { type: type === 'module' ? 'module' : 'commonjs', sources, assets },
    wrappers,
  );
  const inventory = {
    schemaVersion: 1,
    kind: 'wharfie.package-inputs',
    appId: manifest.app.id,
    builder: { version: WHARFIE_VERSION },
    embedded: describeEmbedded(
      used,
      sources,
      assets,
      packages,
      inputs.dependencies,
    ),
    install: inputs.helpers,
  };
  const receipt = `${JSON.stringify(inventory, null, 2)}\n`;
  modules.set(PACKAGE_INPUT_FILE, receipt);
  modules.set(
    'cli.cjs',
    `${PACKAGE_INPUT_HEADER}${sha256Base64Url(receipt)}\n${modules.get('cli.cjs')}`,
  );
  modules.set('package.json', '{"type":"module"}\n');
  // Packaging bundles this directory again and would otherwise apply the
  // project's undeclared tsconfig.json, which can redirect imports.
  modules.set('tsconfig.json', '{}\n');

  const stage = path.join(out ? root : work, out ?? 'stage');
  try {
    await fs.mkdir(stage, { mode: 0o700 });
  } catch {
    throw new Error(
      `Cannot create ${out}. Choose a new name or remove that directory: an existing one is never replaced.`,
    );
  }
  try {
    const write = (
      /** @type {string} */ file,
      /** @type {string} */ contents,
    ) =>
      fs.writeFile(path.join(stage, file), contents, {
        flag: 'wx',
        mode: 0o400,
      });
    for (const [file, contents] of modules) await write(file, contents);
    // The ordinary compiler audits the generated modules and names the same
    // revision that `app package` will build.
    const { revisionId } = await compileApplicationRevision({
      appDir: stage,
      manifest: await compileAppManifest(manifest, { appDir: stage }),
    });
    files.recheck();
    // An interrupted preparation has no manifest, so it cannot be packaged.
    await write(
      'wharfie.app.js',
      `export default ${JSON.stringify(manifest, null, 2)};\n`,
    );
    return {
      ...inventory,
      revisionId,
      host: inspectHelpers(inputs.helpers),
    };
  } catch (error) {
    await fs.rm(stage, { recursive: true, force: true });
    throw error;
  }
}

/**
 * Check a project's declared inputs and optionally stage them as an ordinary
 * v4 app. No application code, dependency code, install script or helper
 * runs, and undeclared files are never opened.
 * @param {string} dir - Project containing wharfie.inputs.json.
 * @param {string} [out] - Name of a new directory in the project.
 * @returns {Promise<Record<string, any>>} - Receipt without paths or contents.
 */
export async function prepareInputs(dir, out) {
  if (isSea()) {
    throw new Error('Use the Node-hosted Wharfie builder to prepare inputs.');
  }
  if (
    out !== undefined &&
    (!/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/u.test(out) ||
      ['node_modules', 'dist', 'coverage', 'tmp'].includes(out.toLowerCase()))
  ) {
    throw new Error(
      '--out must be a simple new directory name in the project, for example prepared.',
    );
  }
  let root;
  try {
    root = await fs.realpath(dir);
  } catch {
    throw new Error('The project directory does not exist.');
  }
  const work = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'wharfie-inputs-')),
  );
  try {
    return await prepare(root, work, out);
  } catch (error) {
    // Shared packaging errors can name private build or project directories.
    let message = error instanceof Error ? error.message : 'Unknown failure.';
    for (const prefix of [work, root]) {
      message = message.replaceAll(`${prefix}${path.sep}`, '');
      message = message.replaceAll(prefix, '.');
    }
    throw new Error(message);
  } finally {
    await fs.rm(work, { recursive: true, force: true });
  }
}

import { constants as fsConstants, promises as fsp } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parse as parseJavaScript } from '@babel/parser';

import {
  createApplicationRevision,
  DEPENDENCY_LOCK_INPUT_FORMAT,
  RUNTIME_INPUT_FORMAT,
  SOURCE_TREE_INPUT_FORMAT,
} from '../../core/runtime/application-revision.js';
import { validateAppManifest } from '../../core/runtime/app-manifest.js';
import {
  compareCanonicalStrings,
  sortCanonicalJsonValue,
} from '../../core/runtime/canonical-order.js';
import { sha256Base64Url } from '../../core/runtime/content-id.js';
import { cloneJsonObject } from '../../core/runtime/json-value.js';
import { assertLogicalId } from '../../core/runtime/logical-id.js';
import {
  PACKAGE_INPUT_ASSET,
  PACKAGE_INPUT_FILE,
  PACKAGE_INPUT_HEADER,
} from '../../core/runtime/package-input-receipt.js';
import { build as esbuild } from '../../core/lib/esbuild.js';
import { writeNativeSources } from './native-adapters.js';

const compileApplicationRevisionMetaUrl =
  typeof import.meta.url === 'string' ? import.meta.url : '';
const compileApplicationRevisionFilePath =
  compileApplicationRevisionMetaUrl.startsWith('file:')
    ? fileURLToPath(compileApplicationRevisionMetaUrl)
    : compileApplicationRevisionMetaUrl;
const moduleDir =
  typeof import.meta.dirname === 'string'
    ? import.meta.dirname
    : path.dirname(compileApplicationRevisionFilePath);
const DEFAULT_WHARFIE_RUNTIME_ROOT = path.resolve(moduleDir, '../../..');
const SOURCE_ALWAYS_EXCLUDED_PATHS = new Set([
  '.wharfie',
  'coverage',
  'dist',
  'package-lock.json',
  'tmp',
  'wharfie.app.js',
]);
const ALWAYS_EXCLUDED_DIRECTORY_NAMES = new Set(['.git', 'node_modules']);
const PACKAGE_DEPENDENCY_KEYS = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
];
const SNAPSHOT_STATE_DIRECTORY = '.wharfie';
const SNAPSHOT_PARENT_DIRECTORY = 'revision-snapshots';
const SNAPSHOT_ALLOCATION_ATTEMPTS = 6;
const WHARFIE_PACKAGE_NAME = '@wharfie/wharfie';
const JAVASCRIPT_SOURCE_EXTENSIONS = new Set([
  '.cjs',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.mts',
  '.ts',
  '.tsx',
]);
const NODE_MODULE_SPECIFIERS = new Set(['module', 'node:module']);
const NODE_PROCESS_SPECIFIERS = new Set(['process', 'node:process']);
const MODULE_RECEIVER_PROPERTIES = new Set([
  'Module',
  'constructor',
  'default',
  'parent',
  'prototype',
]);
const RUNTIME_DOCUMENTATION_PATHS = new Set([
  'src/README.md',
  'src/cli/README.md',
  'src/core/README.md',
]);

/**
 * @typedef Sha256Digest
 * @property {'sha256'} algorithm - Digest algorithm.
 * @property {string} value - Unpadded base64url SHA-256 value.
 */

/**
 * @typedef TreeEntry
 * @property {string} path - Canonical root-relative POSIX path.
 * @property {number} size - Exact byte length.
 * @property {Sha256Digest} digest - Exact file-byte digest.
 */

/**
 * @param {unknown} value - JSON value.
 * @returns {string} - Canonical compact JSON.
 */
function stringifyCanonicalJson(value) {
  return JSON.stringify(sortCanonicalJsonValue(value));
}

/**
 * @param {unknown} value - Value to digest.
 * @returns {Sha256Digest} - Named digest.
 */
function digestBytes(value) {
  return {
    algorithm: 'sha256',
    value: sha256Base64Url(
      /** @type {string | Buffer | Uint8Array | ArrayBuffer} */ (value),
    ),
  };
}

/**
 * @param {string} parentPath - Candidate parent.
 * @param {string} candidatePath - Candidate descendant.
 * @returns {boolean} - Whether candidate is contained by parent.
 */
function isWithin(parentPath, candidatePath) {
  const relativePath = path.relative(parentPath, candidatePath);
  return (
    relativePath === '' ||
    (!relativePath.startsWith(`..${path.sep}`) &&
      relativePath !== '..' &&
      !path.isAbsolute(relativePath))
  );
}

/**
 * @param {string} value - Platform-native relative path.
 * @returns {string} - Canonical POSIX path.
 */
function toLogicalPath(value) {
  return value.split(path.sep).join('/');
}

/**
 * @param {import('node:fs').BigIntStats} left - First file snapshot.
 * @param {import('node:fs').BigIntStats} right - Second file snapshot.
 * @returns {boolean} - Whether both snapshots describe unchanged bytes.
 */
function hasStableFileIdentity(left, right) {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs
  );
}

/**
 * Read an exact byte count twice through one already opened descriptor.
 * @param {import('node:fs/promises').FileHandle} handle - Open file.
 * @param {number} size - Exact safe byte length.
 * @returns {Promise<Buffer>} - Stable bytes.
 */
async function readStableHandleBytes(handle, size) {
  /** @returns {Promise<Buffer>} One exact read pass. */
  async function readPass() {
    const bytes = Buffer.allocUnsafe(size);
    let offset = 0;
    while (offset < size) {
      const result = await handle.read(bytes, offset, size - offset, offset);
      if (result.bytesRead === 0) {
        throw new Error('File changed while its revision snapshot was read.');
      }
      offset += result.bytesRead;
    }
    return bytes;
  }

  const first = await readPass();
  const second = await readPass();
  if (!first.equals(second)) {
    throw new Error('File changed while its revision snapshot was read.');
  }
  return first;
}

/**
 * Open without following a final symlink, read through one descriptor twice,
 * and reject metadata changes around the read. The returned bytes are safe to
 * copy into an immutable application snapshot.
 * @param {string} filePath - Source file path.
 * @param {string} valuePath - Human-readable path label.
 * @returns {Promise<Buffer>} - Stable exact bytes.
 */
export async function readStableRegularFile(filePath, valuePath) {
  const noFollow =
    typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
  let handle;
  try {
    handle = await fsp.open(filePath, fsConstants.O_RDONLY | noFollow);
  } catch (error) {
    const message = error instanceof Error ? ` ${error.message}` : '';
    throw new TypeError(
      `${valuePath} must be a readable non-symbolic file.${message}`,
      { cause: error },
    );
  }

  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile()) {
      throw new TypeError(`${valuePath} must be a regular file.`);
    }
    if (before.size > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new TypeError(`${valuePath} is too large to snapshot safely.`);
    }
    const bytes = await readStableHandleBytes(handle, Number(before.size));
    const after = await handle.stat({ bigint: true });
    if (!hasStableFileIdentity(before, after)) {
      throw new Error(`${valuePath} changed while it was being snapshotted.`);
    }
    return bytes;
  } finally {
    await handle.close();
  }
}

/**
 * Walk one behavior tree without following symbolic links. Known dependency
 * stores are excluded because their exact resolution is represented by the
 * dependency lock instead of mutable installed bytes.
 * @param {string} rootPath - Tree root.
 * @param {{ excludedPaths?: Set<string>, includePath?: (logicalPath: string, kind: 'file'|'directory') => boolean }} [options] - Walk controls.
 * @returns {Promise<TreeEntry[]>} - Sorted immutable file descriptions.
 */
async function describeFileTree(rootPath, options = {}) {
  const root = path.resolve(rootPath);
  const rootStat = await fsp.lstat(root);
  if (!rootStat.isDirectory()) {
    throw new TypeError(`Behavior tree root '${root}' must be a directory.`);
  }
  const realRoot = await fsp.realpath(root);
  const excludedPaths = options.excludedPaths || new Set();
  /** @type {TreeEntry[]} */
  const files = [];

  /**
   * @param {string} directoryPath - Absolute directory.
   * @param {string} relativeDirectory - Native relative directory.
   * @returns {Promise<void>}
   */
  async function walk(directoryPath, relativeDirectory) {
    const entries = await fsp.readdir(directoryPath, { withFileTypes: true });
    entries.sort((left, right) =>
      compareCanonicalStrings(left.name, right.name),
    );

    for (const entry of entries) {
      const relativePath = relativeDirectory
        ? path.join(relativeDirectory, entry.name)
        : entry.name;
      const logicalPath = toLogicalPath(relativePath);
      if (excludedPaths.has(logicalPath)) continue;

      const absolutePath = path.join(directoryPath, entry.name);
      const stats = await fsp.lstat(absolutePath);
      if (stats.isSymbolicLink()) {
        throw new TypeError(
          `Behavior tree path '${logicalPath}' must not be a symbolic link.`,
        );
      }

      if (stats.isDirectory()) {
        if (ALWAYS_EXCLUDED_DIRECTORY_NAMES.has(entry.name)) continue;
        if (options.includePath?.(logicalPath, 'directory') === false) {
          continue;
        }
        const realDirectory = await fsp.realpath(absolutePath);
        if (!isWithin(realRoot, realDirectory)) {
          throw new TypeError(
            `Behavior tree directory '${logicalPath}' escapes its root.`,
          );
        }
        await walk(absolutePath, relativePath);
        continue;
      }

      if (!stats.isFile()) {
        throw new TypeError(
          `Behavior tree path '${logicalPath}' must be a regular file or directory.`,
        );
      }
      if (options.includePath?.(logicalPath, 'file') === false) continue;

      const bytes = await readStableRegularFile(
        absolutePath,
        `Behavior tree path '${logicalPath}'`,
      );
      files.push({
        path: logicalPath,
        size: bytes.byteLength,
        digest: digestBytes(bytes),
      });
    }
  }

  await walk(root, '');
  files.sort((left, right) => compareCanonicalStrings(left.path, right.path));
  return files;
}

/**
 * Recognize the first spelling of the app root on the selected path. Below
 * it, even an ignored link such as dist -> src must not redirect an exclusion.
 * @param {string} realRoot - Physical application root.
 * @param {string} parent - Absolute, unresolved parent of an output link.
 * @returns {Promise<boolean>} - Whether only real directories follow the root.
 */
async function hasDirectOutputParent(realRoot, parent) {
  const base = path.parse(parent).root;
  let directory = base;
  let inApp = directory === realRoot;
  for (const part of path.relative(base, parent).split(path.sep)) {
    directory = path.join(directory, part);
    if (!inApp) {
      inApp = (await fsp.realpath(directory)) === realRoot;
    } else if (!(await fsp.lstat(directory)).isDirectory()) {
      return false;
    }
  }
  return inApp;
}

/**
 * Build the exact top-level and caller-specific source exclusions shared by
 * source hashing and immutable snapshot creation.
 * @param {string} appDir - Application root.
 * @param {{ outputDir?: string, operatorOutputDir?: string, assetPaths?: string[] }} [options] - Exclusion inputs.
 * @returns {Promise<Set<string>>} - Canonical app-relative paths.
 */
async function createSourceExcludedPaths(appDir, options = {}) {
  const root = path.resolve(appDir);
  const excludedPaths = new Set(SOURCE_ALWAYS_EXCLUDED_PATHS);
  const candidates = Array.isArray(options.assetPaths)
    ? [...options.assetPaths]
    : [];
  const realRoot = await fsp.realpath(root);
  for (const output of [options.outputDir, options.operatorOutputDir]) {
    if (!output) continue;
    // The walker sees names as stored on disk. Resolve both roots so case
    // variants and aliases such as /var and /private/var name the same tree.
    const destination = path.resolve(output);
    let realOutput;
    try {
      realOutput = await fsp.realpath(destination);
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') {
        throw error;
      }
      // The operator directory may not exist yet in the deployment pass.
      candidates.push(destination);
      continue;
    }
    if (!isWithin(realRoot, realOutput)) {
      // An explicitly selected in-app link to an external output directory
      // is generated state. Skip just that name, never traverse the link.
      // Resolve only its parent, so an alias of the app still names the link.
      const parent = path.dirname(destination);
      const realParent = await fsp.realpath(parent);
      const link = path.join(realParent, path.basename(destination));
      if (
        isWithin(realRoot, link) &&
        (await fsp.lstat(link)).isSymbolicLink() &&
        (await fsp.lstat(realOutput)).isDirectory() &&
        (await hasDirectOutputParent(realRoot, parent))
      ) {
        excludedPaths.add(toLogicalPath(path.relative(realRoot, link)));
      }
      continue;
    }
    const relative = path.relative(realRoot, realOutput);
    // An alias above the app root is harmless. A link below it could turn
    // a source directory into an exclusion, even under an ignored parent.
    let directory = destination;
    for (let depth = relative.split(path.sep).length; depth > 0; depth--) {
      if (!(await fsp.lstat(directory)).isDirectory()) {
        throw new TypeError(
          'Package output inside the app must be a distinct, non-symbolic directory.',
        );
      }
      directory = path.dirname(directory);
    }
    if (!relative || (await fsp.realpath(directory)) !== realRoot) {
      throw new TypeError(
        'Package output inside the app must be a distinct, non-symbolic directory.',
      );
    }
    excludedPaths.add(toLogicalPath(relative));
  }

  for (const candidate of candidates) {
    const absolutePath = path.resolve(candidate);
    if (!isWithin(root, absolutePath)) continue;
    const relativePath = toLogicalPath(path.relative(root, absolutePath));
    if (relativePath) excludedPaths.add(relativePath);
  }
  return excludedPaths;
}

/**
 * @param {string} logicalPath - Canonical app-relative path.
 * @param {Set<string>} [excludedPaths] - Exact excluded files/directories.
 * @returns {boolean} - Whether the path is excluded by itself or an ancestor.
 */
export function isSourcePathExcluded(
  logicalPath,
  excludedPaths = SOURCE_ALWAYS_EXCLUDED_PATHS,
) {
  for (const excludedPath of excludedPaths) {
    if (
      logicalPath === excludedPath ||
      logicalPath.startsWith(`${excludedPath}/`)
    ) {
      return true;
    }
  }
  return logicalPath
    .split('/')
    .some((segment) => ALWAYS_EXCLUDED_DIRECTORY_NAMES.has(segment));
}

/**
 * @param {Record<string, any>} manifest - Canonical app manifest.
 * @returns {{ valuePath: string, logicalPath: string, external: string[] }[]} - Entrypoints to audit.
 */
function getBehaviorEntrypoints(manifest) {
  const entries = [
    {
      valuePath: 'app.cli.entrypoint',
      logicalPath: String(manifest.cli.entrypoint.path),
      external: [],
    },
  ];
  for (const [activityName, activity] of Object.entries(
    manifest.activities || {},
  ).sort(([left], [right]) => compareCanonicalStrings(left, right))) {
    entries.push({
      valuePath: `app.activities.${activityName}.entrypoint`,
      logicalPath: String(activity.entrypoint.path),
      external: Array.isArray(activity.externalPackages)
        ? activity.externalPackages.flatMap(
            (/** @type {{name: string}} */ externalPackage) => [
              externalPackage.name,
              `${externalPackage.name}/*`,
            ],
          )
        : [],
    });
  }
  return entries;
}

/**
 * Reject contracts whose declared behavior starts in a mutable/generated path
 * that the revision source lock intentionally omits.
 * @param {Record<string, any>} manifest - Canonical app manifest.
 * @param {Set<string>} excludedPaths - Snapshot exclusions.
 */
function assertEntrypointsIncluded(manifest, excludedPaths) {
  for (const entrypoint of getBehaviorEntrypoints(manifest)) {
    if (isSourcePathExcluded(entrypoint.logicalPath, excludedPaths)) {
      throw new TypeError(
        `${entrypoint.valuePath}.path '${entrypoint.logicalPath}' is excluded from immutable application revisions. Move behavior source out of generated/state directories and named build assets.`,
      );
    }
  }
}

/**
 * Copy one behavior tree into a private snapshot from stable opened files.
 * Symlinks and special files fail closed.
 * @param {string} sourceRoot - Authored app root.
 * @param {string} destinationRoot - Empty snapshot app root.
 * @param {Set<string>} excludedPaths - Canonical exclusions.
 * @returns {Promise<void>}
 */
async function copyBehaviorTree(sourceRoot, destinationRoot, excludedPaths) {
  const realSourceRoot = await fsp.realpath(sourceRoot);
  await fsp.mkdir(destinationRoot, { mode: 0o700 });

  /**
   * @param {string} sourceDirectory - Current source directory.
   * @param {string} destinationDirectory - Current destination directory.
   * @param {string} relativeDirectory - Native relative directory.
   * @returns {Promise<void>}
   */
  async function copyDirectory(
    sourceDirectory,
    destinationDirectory,
    relativeDirectory,
  ) {
    const entries = await fsp.readdir(sourceDirectory, {
      withFileTypes: true,
    });
    entries.sort((left, right) =>
      compareCanonicalStrings(left.name, right.name),
    );

    for (const entry of entries) {
      const relativePath = relativeDirectory
        ? path.join(relativeDirectory, entry.name)
        : entry.name;
      const logicalPath = toLogicalPath(relativePath);
      if (isSourcePathExcluded(logicalPath, excludedPaths)) continue;

      const sourcePath = path.join(sourceDirectory, entry.name);
      const destinationPath = path.join(destinationDirectory, entry.name);
      const stats = await fsp.lstat(sourcePath);
      if (stats.isSymbolicLink()) {
        throw new TypeError(
          `Behavior tree path '${logicalPath}' must not be a symbolic link.`,
        );
      }
      if (stats.isDirectory()) {
        const realDirectory = await fsp.realpath(sourcePath);
        if (!isWithin(realSourceRoot, realDirectory)) {
          throw new TypeError(
            `Behavior tree directory '${logicalPath}' escapes its root.`,
          );
        }
        await fsp.mkdir(destinationPath, { mode: 0o700 });
        await copyDirectory(sourcePath, destinationPath, relativePath);
        continue;
      }
      if (!stats.isFile()) {
        throw new TypeError(
          `Behavior tree path '${logicalPath}' must be a regular file or directory.`,
        );
      }
      const bytes = await readStableRegularFile(
        sourcePath,
        `Behavior tree path '${logicalPath}'`,
      );
      await fsp.writeFile(destinationPath, bytes, {
        flag: 'wx',
        mode: 0o600,
      });
    }
  }

  await copyDirectory(path.resolve(sourceRoot), destinationRoot, '');
}

/**
 * @typedef {'local'|'node-module-namespace'|'node-create-require'|'native-loader'|'node-process-namespace'|'node-get-builtin-module'} NativeBindingKind
 * @typedef {{kind: NativeBindingKind, requireHost?: boolean, processHost?: boolean}} JavaScriptBinding
 */

/**
 * @typedef JavaScriptScope
 * @property {JavaScriptScope | null} parent - Enclosing lexical scope.
 * @property {'program'|'function'|'block'} kind - Scope kind.
 * @property {Map<string, JavaScriptBinding>} bindings - Declared bindings.
 * @property {boolean} [builtinLoaders] - On the program scope, whether process.getBuiltinModule is audited.
 */

/**
 * @param {JavaScriptScope} scope - Any scope of one module.
 * @returns {boolean} - Whether this module's audit covers process.getBuiltinModule.
 */
function auditsBuiltinLoaders(scope) {
  let program = scope;
  while (program.parent) program = program.parent;
  return program.builtinLoaders === true;
}

/**
 * @param {unknown} value - Candidate AST value.
 * @returns {value is Record<string, any>} - Whether value is an AST node.
 */
function isJavaScriptAstNode(value) {
  return Boolean(
    value &&
    typeof value === 'object' &&
    typeof (/** @type {Record<string, any>} */ (value).type) === 'string',
  );
}

/**
 * @param {Record<string, any>} node - AST node.
 * @param {(child: Record<string, any>) => void} visit - Child visitor.
 */
export function forEachJavaScriptAstChild(node, visit) {
  for (const [key, value] of Object.entries(node)) {
    if (['comments', 'errors', 'loc', 'tokens'].includes(key)) continue;
    if (isJavaScriptAstNode(value)) {
      visit(value);
      continue;
    }
    if (!Array.isArray(value)) continue;
    for (const child of value) {
      if (isJavaScriptAstNode(child)) visit(child);
    }
  }
}

/**
 * @param {Record<string, any>} node - AST root.
 * @param {(node: Record<string, any>, parent: Record<string, any> | null) => void} visit - Node visitor.
 * @param {Record<string, any> | null} [parent] - Parent AST node.
 */
export function walkJavaScriptAst(node, visit, parent = null) {
  visit(node, parent);
  forEachJavaScriptAstChild(node, (child) =>
    walkJavaScriptAst(child, visit, node),
  );
}

/**
 * @param {JavaScriptScope | null} parent - Parent scope.
 * @param {'program'|'function'|'block'} kind - Scope kind.
 * @returns {JavaScriptScope} - Empty scope.
 */
function createJavaScriptScope(parent, kind) {
  return { parent, kind, bindings: new Map() };
}

/**
 * @param {JavaScriptScope} scope - Owning scope.
 * @param {string} name - Binding name.
 * @param {NativeBindingKind} [kind] - Binding classification.
 * @returns {JavaScriptBinding} - Binding record.
 */
function addJavaScriptBinding(scope, name, kind = 'local') {
  const current = scope.bindings.get(name);
  if (current) {
    if (current.kind === 'local' && kind !== 'local') current.kind = kind;
    return current;
  }
  const binding = { kind };
  scope.bindings.set(name, binding);
  return binding;
}

/**
 * @param {JavaScriptScope} scope - Starting scope.
 * @param {string} name - Binding name.
 * @returns {JavaScriptBinding | undefined} - Nearest binding.
 */
export function resolveJavaScriptBinding(scope, name) {
  /** @type {JavaScriptScope | null} */
  let current = scope;
  for (; current; current = current.parent) {
    const binding = current.bindings.get(name);
    if (binding) return binding;
  }
  return undefined;
}

/**
 * @param {JavaScriptScope} scope - Starting scope.
 * @returns {JavaScriptScope} - Nearest function or program scope.
 */
function getJavaScriptVarScope(scope) {
  let current = scope;
  while (current.parent && current.kind === 'block') current = current.parent;
  return current;
}

/**
 * @param {Record<string, any> | null | undefined} pattern - Binding pattern.
 * @param {JavaScriptScope} scope - Owning scope.
 * @param {NativeBindingKind} [kind] - Binding classification.
 */
function addJavaScriptPatternBindings(pattern, scope, kind = 'local') {
  if (!pattern) return;
  if (pattern.type === 'Identifier') {
    addJavaScriptBinding(scope, pattern.name, kind);
    return;
  }
  if (pattern.type === 'AssignmentPattern') {
    addJavaScriptPatternBindings(pattern.left, scope, kind);
    return;
  }
  if (pattern.type === 'RestElement') {
    addJavaScriptPatternBindings(pattern.argument, scope, kind);
    return;
  }
  if (pattern.type === 'ArrayPattern') {
    for (const element of pattern.elements || []) {
      addJavaScriptPatternBindings(element, scope, kind);
    }
    return;
  }
  if (pattern.type === 'ObjectPattern') {
    for (const property of pattern.properties || []) {
      if (property.type === 'RestElement') {
        addJavaScriptPatternBindings(property.argument, scope, kind);
      } else {
        addJavaScriptPatternBindings(property.value, scope, kind);
      }
    }
  }
}

const JAVASCRIPT_FUNCTION_NODE_TYPES = new Set([
  'ArrowFunctionExpression',
  'ClassMethod',
  'ClassPrivateMethod',
  'FunctionDeclaration',
  'FunctionExpression',
  'ObjectMethod',
]);
const JAVASCRIPT_BLOCK_SCOPE_NODE_TYPES = new Set([
  'BlockStatement',
  'CatchClause',
  'ForInStatement',
  'ForOfStatement',
  'ForStatement',
  'StaticBlock',
  'SwitchStatement',
]);

// List only syntax known to disappear, so the audit still reads anything new.
const ERASED_TYPE_NODE_TYPES = new Set([
  'TSDeclareFunction',
  'TSDeclareMethod',
  'TSExpressionWithTypeArguments',
  'TSIndexSignature',
  'TSInterfaceDeclaration',
  'TSTypeAliasDeclaration',
  'TSTypeAnnotation',
  'TSTypeParameterDeclaration',
  'TSTypeParameterInstantiation',
]);

/**
 * Build enough lexical scope information to distinguish Node's unbound
 * `require` and `module` bindings from application-defined functions with the
 * same names. This is deliberately not a hostile-code sandbox; it identifies
 * the native loading forms that the portable graph contract supports.
 * @param {Record<string, any>} ast - Babel file AST.
 * @param {boolean} [builtinLoaders] - Whether to audit process.getBuiltinModule too.
 * @returns {{ scopeByNode: WeakMap<Record<string, any>, JavaScriptScope>, rootScope: JavaScriptScope }} - Scope index.
 */
export function indexJavaScriptScopes(ast, builtinLoaders = false) {
  const rootScope = createJavaScriptScope(null, 'program');
  rootScope.builtinLoaders = builtinLoaders;
  const scopeByNode = new WeakMap();

  /**
   * @param {Record<string, any>} node - Current AST node.
   * @param {JavaScriptScope} incomingScope - Enclosing scope.
   * @param {Record<string, any> | null} parent - Enclosing syntax.
   */
  function visit(node, incomingScope, parent) {
    // Erased declarations can't shadow a runtime loader. Leave their entire
    // subtree out of both binding classification and the reference audit.
    if (isErasedType(node, parent)) return;
    let scope = incomingScope;
    if (node.type === 'Program') {
      scope = rootScope;
    } else if (JAVASCRIPT_FUNCTION_NODE_TYPES.has(node.type)) {
      if (node.type === 'FunctionDeclaration' && node.id?.name) {
        addJavaScriptBinding(incomingScope, node.id.name);
      }
      scope = createJavaScriptScope(incomingScope, 'function');
      if (node.type === 'FunctionExpression' && node.id?.name) {
        addJavaScriptBinding(scope, node.id.name);
      }
      for (const parameter of node.params || []) {
        addJavaScriptPatternBindings(parameter, scope);
      }
    } else if (JAVASCRIPT_BLOCK_SCOPE_NODE_TYPES.has(node.type)) {
      scope = createJavaScriptScope(incomingScope, 'block');
      if (node.type === 'CatchClause') {
        addJavaScriptPatternBindings(node.param, scope);
      }
    } else if (
      ['ClassDeclaration', 'TSEnumDeclaration'].includes(node.type) &&
      node.id?.name
    ) {
      addJavaScriptBinding(scope, node.id.name);
    }
    scopeByNode.set(node, scope);

    if (node.type === 'ImportDeclaration') {
      const isNodeModule =
        node.source?.type === 'StringLiteral' &&
        NODE_MODULE_SPECIFIERS.has(node.source.value);
      const isNodeProcess =
        node.source?.type === 'StringLiteral' &&
        NODE_PROCESS_SPECIFIERS.has(node.source.value);
      for (const specifier of node.specifiers || []) {
        if (specifier.importKind === 'type') continue;
        let kind = /** @type {NativeBindingKind} */ ('local');
        if (
          isNodeModule &&
          ['ImportDefaultSpecifier', 'ImportNamespaceSpecifier'].includes(
            specifier.type,
          )
        ) {
          kind = 'node-module-namespace';
        } else if (
          isNodeModule &&
          specifier.type === 'ImportSpecifier' &&
          (specifier.imported?.name === 'createRequire' ||
            specifier.imported?.value === 'createRequire')
        ) {
          kind = 'node-create-require';
        } else if (
          isNodeProcess &&
          ['ImportDefaultSpecifier', 'ImportNamespaceSpecifier'].includes(
            specifier.type,
          )
        ) {
          kind = 'node-process-namespace';
        } else if (
          isNodeProcess &&
          specifier.type === 'ImportSpecifier' &&
          auditsBuiltinLoaders(scope) &&
          (specifier.imported?.name === 'getBuiltinModule' ||
            specifier.imported?.value === 'getBuiltinModule')
        ) {
          kind = 'node-get-builtin-module';
        }
        const binding = addJavaScriptBinding(scope, specifier.local.name, kind);
        const imported = specifier.imported?.name ?? specifier.imported?.value;
        if (
          (isNodeModule && ['Module', 'default'].includes(imported)) ||
          (isNodeProcess && imported === 'mainModule')
        ) {
          binding.requireHost = true;
        }
      }
    } else if (node.type === 'VariableDeclaration') {
      const bindingScope =
        node.kind === 'var' ? getJavaScriptVarScope(scope) : scope;
      for (const declaration of node.declarations || []) {
        addJavaScriptPatternBindings(declaration.id, bindingScope);
      }
    } else if (node.type === 'ClassDeclaration' && node.id?.name) {
      addJavaScriptBinding(scope, node.id.name);
    }

    forEachJavaScriptAstChild(node, (child) => visit(child, scope, node));
  }

  visit(ast, rootScope, null);
  return { rootScope, scopeByNode };
}

/**
 * @param {Record<string, any> | null | undefined} node - Expression.
 * @returns {Record<string, any> | null | undefined} - Expression without transparent wrappers.
 */
function unwrapJavaScriptExpression(node) {
  let current = node;
  while (
    current &&
    [
      'ParenthesizedExpression',
      'TSAsExpression',
      'TSInstantiationExpression',
      'TSNonNullExpression',
      'TSSatisfiesExpression',
      'TSTypeAssertion',
      'TypeCastExpression',
    ].includes(current.type)
  ) {
    current = current.expression;
  }
  return current;
}

/**
 * @param {Record<string, any> | null | undefined} node - Member expression.
 * @returns {string | undefined} - Statically named property.
 */
function getStaticMemberPropertyName(node) {
  if (
    !node ||
    !['MemberExpression', 'OptionalMemberExpression'].includes(node.type)
  ) {
    return undefined;
  }
  if (!node.computed && node.property?.type === 'Identifier') {
    return node.property.name;
  }
  if (node.computed && node.property?.type === 'StringLiteral') {
    return node.property.value;
  }
  return undefined;
}

/**
 * @param {Record<string, any> | null | undefined} node - Expression.
 * @returns {boolean} - Whether expression is `import.meta`.
 */
function isImportMetaExpression(node) {
  const value = unwrapJavaScriptExpression(node);
  return Boolean(
    value?.type === 'MetaProperty' &&
    value.meta?.name === 'import' &&
    value.property?.name === 'meta',
  );
}

/**
 * @param {Record<string, any> | null | undefined} node - Call expression.
 * @returns {Record<string, any> | undefined} - Dynamic import specifier.
 */
function getDynamicImportSpecifier(node) {
  const value = unwrapJavaScriptExpression(node);
  if (!value) return undefined;
  if (value?.type === 'ImportExpression') return value.source;
  if (
    ['CallExpression', 'OptionalCallExpression'].includes(value?.type) &&
    value.callee?.type === 'Import'
  ) {
    return value.arguments?.[0];
  }
  return undefined;
}

/**
 * @param {Record<string, any> | undefined} node - Module specifier.
 * @returns {node is Record<string, any>} - Whether it is a quoted string literal.
 */
function isLiteralModuleSpecifier(node) {
  return node?.type === 'StringLiteral';
}

/**
 * @param {Record<string, any> | null | undefined} node - Candidate identifier.
 * @param {JavaScriptScope} scope - Current scope.
 * @returns {boolean} - Whether expression is Node's native require function.
 */
function isNativeRequireIdentifier(node, scope) {
  const value = unwrapJavaScriptExpression(node);
  if (value?.type !== 'Identifier' || value.name !== 'require') return false;
  const binding = resolveJavaScriptBinding(scope, value.name);
  return !binding || binding.kind === 'native-loader';
}

/**
 * @param {Record<string, any> | null | undefined} node - Candidate expression.
 * @param {JavaScriptScope} scope - Current scope.
 * @returns {NativeBindingKind | undefined} - Native binding kind.
 */
function getNativeModuleExpressionKind(node, scope) {
  const value = unwrapJavaScriptExpression(node);
  if (!value) return undefined;
  if (value.type === 'AwaitExpression') {
    return getNativeModuleExpressionKind(value.argument, scope);
  }
  if (value.type === 'Identifier') {
    const binding = resolveJavaScriptBinding(scope, value.name);
    // process.mainModule can provide require in either audit. Only prepared
    // inputs opt into the separate getBuiltinModule checks below.
    if (
      (!binding && value.name === 'process') ||
      (binding?.kind === 'local' && binding.processHost)
    ) {
      return 'node-process-namespace';
    }
    return binding?.kind;
  }

  const importSpecifier = getDynamicImportSpecifier(value);
  if (isLiteralModuleSpecifier(importSpecifier)) {
    if (NODE_MODULE_SPECIFIERS.has(importSpecifier.value)) {
      return 'node-module-namespace';
    }
    if (NODE_PROCESS_SPECIFIERS.has(importSpecifier.value)) {
      return 'node-process-namespace';
    }
  }

  if (['CallExpression', 'OptionalCallExpression'].includes(value.type)) {
    if (
      isNativeRequireIdentifier(value.callee, scope) &&
      isLiteralModuleSpecifier(value.arguments?.[0])
    ) {
      if (NODE_MODULE_SPECIFIERS.has(value.arguments[0].value)) {
        return 'node-module-namespace';
      }
      if (NODE_PROCESS_SPECIFIERS.has(value.arguments[0].value)) {
        return 'node-process-namespace';
      }
    }
    if (
      getNativeModuleExpressionKind(value.callee, scope) ===
        'node-get-builtin-module' &&
      isLiteralModuleSpecifier(value.arguments?.[0])
    ) {
      if (NODE_MODULE_SPECIFIERS.has(value.arguments[0].value)) {
        return 'node-module-namespace';
      }
      if (NODE_PROCESS_SPECIFIERS.has(value.arguments[0].value)) {
        return 'node-process-namespace';
      }
    }
    if (
      getNativeModuleExpressionKind(value.callee, scope) ===
      'node-create-require'
    ) {
      return 'native-loader';
    }
  }

  if (['MemberExpression', 'OptionalMemberExpression'].includes(value.type)) {
    const propertyName = getStaticMemberPropertyName(value);
    if (
      propertyName === 'createRequire' &&
      isCreateRequireHost(value.object, scope)
    ) {
      return 'node-create-require';
    }
    if (
      propertyName === 'getBuiltinModule' &&
      auditsBuiltinLoaders(scope) &&
      getNativeModuleExpressionKind(value.object, scope) ===
        'node-process-namespace'
    ) {
      return 'node-get-builtin-module';
    }
    if (propertyName === 'process') {
      const object = unwrapJavaScriptExpression(value.object);
      if (
        object?.type === 'Identifier' &&
        (object.name === 'globalThis' || object.name === 'global') &&
        !resolveJavaScriptBinding(scope, object.name)
      ) {
        return 'node-process-namespace';
      }
    }
  }
  return undefined;
}

/**
 * Recognize a native loader by its receiver, not the spelling of a property.
 * @param {Record<string, any> | null | undefined} node - Possible receiver.
 * @param {JavaScriptScope} scope - Current scope.
 * @returns {boolean} - Whether a static `require` property can be Node's loader.
 */
function isNativeRequireHost(node, scope) {
  const value = unwrapJavaScriptExpression(node);
  if (!value) return false;
  if (getNativeModuleExpressionKind(value, scope) === 'node-module-namespace') {
    return true;
  }
  switch (value.type) {
    case 'Identifier': {
      const binding = resolveJavaScriptBinding(scope, value.name);
      return binding
        ? binding.requireHost === true
        : ['module', 'global', 'globalThis'].includes(value.name);
    }
    case 'NewExpression':
      return isNativeRequireHost(value.callee, scope);
    case 'AssignmentExpression':
      return isNativeRequireHost(value.right, scope);
    case 'SequenceExpression':
      return isNativeRequireHost(value.expressions.at(-1), scope);
    case 'ConditionalExpression':
      return (
        isNativeRequireHost(value.consequent, scope) ||
        isNativeRequireHost(value.alternate, scope)
      );
    case 'LogicalExpression':
      return (
        isNativeRequireHost(value.right, scope) ||
        (value.operator !== '&&' && isNativeRequireHost(value.left, scope))
      );
  }
  const property = getStaticMemberPropertyName(value);
  if (property === 'mainModule') {
    return (
      getNativeModuleExpressionKind(value.object, scope) ===
      'node-process-namespace'
    );
  }
  return (
    property !== undefined &&
    MODULE_RECEIVER_PROPERTIES.has(property) &&
    isNativeRequireHost(value.object, scope)
  );
}

/**
 * The Module class has createRequire however it was reached: a namespace, a
 * named or default export, or a later assignment. The unbound `module` and
 * global objects have a native require, but no createRequire.
 * @param {Record<string, any> | null | undefined} node - Possible receiver.
 * @param {JavaScriptScope} scope - Current scope.
 * @returns {boolean} - Whether a static `createRequire` property can be Node's.
 */
function isCreateRequireHost(node, scope) {
  const value = unwrapJavaScriptExpression(node);
  if (
    value?.type === 'Identifier' &&
    !resolveJavaScriptBinding(scope, value.name)
  ) {
    return false;
  }
  return isNativeRequireHost(value, scope);
}

/**
 * @param {Record<string, any>} pattern - Object pattern.
 * @param {string} name - Property name.
 * @returns {Record<string, any> | undefined} - Property that statically extracts it.
 */
function findExtractedProperty(pattern, name) {
  // Keep the existing conservative check for {[createRequire]: make}.
  return pattern.properties.find(
    (/** @type {Record<string, any>} */ property) =>
      ((!property.computed || name === 'createRequire') &&
        property.key?.name === name) ||
      property.key?.value === name,
  );
}

/**
 * @param {Record<string, any>} node - Current node.
 * @param {Record<string, any> | null} parent - Its parent.
 * @returns {boolean} - Whether TypeScript erases this node and its children.
 */
function isErasedType(node, parent) {
  return (
    ERASED_TYPE_NODE_TYPES.has(node.type) ||
    parent?.typeAnnotation === node ||
    (node.declare === true && node.type.endsWith('Declaration')) ||
    node.importKind === 'type' ||
    node.exportKind === 'type'
  );
}

/**
 * @param {Record<string, any>} node - Identifier.
 * @param {Record<string, any> | null} parent - Its parent.
 * @returns {boolean} - Whether it only names an import or export of a module.
 */
function isModuleExportName(node, parent) {
  if (!parent || parent.local === node) return false;
  return (
    (parent.type === 'ImportSpecifier' && parent.imported === node) ||
    (['ExportSpecifier', 'ExportNamespaceSpecifier'].includes(parent.type) &&
      parent.exported === node)
  );
}

/**
 * Refine local binding records for common `node:module` namespace aliases and
 * createRequire-derived loaders. Repeating reaches aliases declared before
 * their source binding without requiring execution-order assumptions.
 * @param {Record<string, any>} ast - Babel file AST.
 * @param {WeakMap<Record<string, any>, JavaScriptScope>} scopeByNode - Scope index.
 */
function classifyNativeModuleBindings(ast, scopeByNode) {
  let changed = true;
  // A var can have more than one initializer. Only refine a local once;
  // a later local alias must not erase a known loader or restart the scan.
  /**
   * @param {JavaScriptScope} scope - Scope containing the declaration.
   * @param {string} name - Declared name.
   * @param {NativeBindingKind} kind - Classification of one initializer.
   */
  function refine(scope, name, kind) {
    const binding = resolveJavaScriptBinding(scope, name);
    if (!binding || kind === 'local' || binding.kind === kind) return;
    if (binding.kind !== 'local') {
      throw new Error(
        'Conflicting Node module aliases. Use a separate binding for each loader.',
      );
    }
    binding.kind = kind;
    changed = true;
  }
  /**
   * Track receivers separately so repeated var initializers cannot erase or
   * conflict with a loader classification just for naming a global.
   * @param {JavaScriptScope} scope - Owning scope.
   * @param {Record<string, any>} target - Receiver binding.
   * @param {'requireHost'|'processHost'} receiver - Possible receiver type.
   */
  function markReceiver(scope, target, receiver) {
    const binding = resolveJavaScriptBinding(scope, target.name);
    if (!binding || binding[receiver]) return;
    binding[receiver] = true;
    changed = true;
  }
  while (changed) {
    changed = false;
    walkJavaScriptAst(ast, (node) => {
      const declaration = node.type === 'VariableDeclarator';
      if (
        !declaration &&
        node.type !== 'AssignmentExpression' &&
        node.type !== 'AssignmentPattern'
      ) {
        return;
      }
      const target = declaration ? node.id : node.left;
      const source = declaration ? node.init : node.right;
      if (!source) return;
      const scope = scopeByNode.get(node);
      if (!scope) return;
      const initializerKind = getNativeModuleExpressionKind(source, scope);
      const requireHost = isNativeRequireHost(source, scope);
      if (target.type === 'Identifier') {
        if (requireHost) markReceiver(scope, target, 'requireHost');
        if (
          initializerKind === 'node-process-namespace' &&
          (!declaration || !auditsBuiltinLoaders(scope))
        ) {
          markReceiver(scope, target, 'processHost');
        } else if (declaration && initializerKind) {
          refine(scope, target.name, initializerKind);
        }
        return;
      }
      if (target.type !== 'ObjectPattern') return;
      for (const property of target.properties) {
        if (property.type !== 'ObjectProperty') continue;
        const key = property.key.name ?? property.key.value;
        const local = property.value.left ?? property.value;
        if (local.type !== 'Identifier') continue;
        if (
          (!property.computed || property.key.type === 'StringLiteral') &&
          ((requireHost && MODULE_RECEIVER_PROPERTIES.has(key)) ||
            (initializerKind === 'node-process-namespace' &&
              key === 'mainModule'))
        ) {
          markReceiver(scope, local, 'requireHost');
        }
        if (!declaration) continue;
        if (
          initializerKind === 'node-module-namespace' &&
          key === 'createRequire'
        ) {
          refine(scope, local.name, 'node-create-require');
        }
        if (
          initializerKind === 'node-process-namespace' &&
          auditsBuiltinLoaders(scope) &&
          key === 'getBuiltinModule'
        ) {
          refine(scope, local.name, 'node-get-builtin-module');
        }
      }
    });
  }
}

/**
 * @typedef NativeModuleViolation
 * @property {Record<string, any>} node - Offending AST node.
 * @property {string} message - Actionable explanation.
 */

/**
 * @param {Record<string, any>} ast - Babel file AST.
 * @param {boolean} builtinLoaders - Whether to audit process.getBuiltinModule too.
 * @returns {NativeModuleViolation | undefined} - First unsupported loader use.
 */
function findNativeModuleViolation(ast, builtinLoaders) {
  const { scopeByNode } = indexJavaScriptScopes(ast, builtinLoaders);
  classifyNativeModuleBindings(ast, scopeByNode);
  /** @type {NativeModuleViolation[]} */
  const violations = [];
  /** @type {WeakSet<Record<string, any>>} */
  const reexports = new WeakSet();

  walkJavaScriptAst(ast, (node, parent) => {
    const scope = scopeByNode.get(node);
    if (!scope) return;

    if (parent && reexports.has(parent)) return;

    // A static property name isn't a binding reference. Its enclosing member
    // or pattern still needs auditing, as do computed keys and shorthand values.
    if (
      node.type === 'Identifier' &&
      parent &&
      !parent.computed &&
      (parent.property === node ||
        (parent.key === node && !parent.shorthand) ||
        parent.type === 'PrivateName')
    ) {
      return;
    }
    // Nor is the external name of an import or export. The local name in
    // `export { require }` is a separate node, which still needs auditing.
    if (isModuleExportName(node, parent)) return;

    if (node.type === 'ObjectPattern') {
      const source =
        parent?.type === 'VariableDeclarator' ? parent.init : parent?.right;
      const createRequireProperty =
        isCreateRequireHost(source, scope) &&
        findExtractedProperty(node, 'createRequire');
      if (createRequireProperty) {
        violations.push({
          node: createRequireProperty,
          message:
            "extracts createRequire from 'node:module', which creates a loader outside Wharfie's statically audited module graph. Use direct import('literal') or require('literal') calls instead.",
        });
      }
      if (
        isNativeRequireHost(source, scope) &&
        findExtractedProperty(node, 'require')
      ) {
        violations.push({
          node,
          message:
            "extracts module.require or a global require, which is outside Wharfie's statically audited module graph. Call require('literal') directly instead.",
        });
      }
    }

    const reexport = node.type === 'ExportNamedDeclaration' && node.source;
    if (node.type === 'ImportDeclaration' || reexport) {
      // Both names in `export { a as b } from` are external, but the
      // declaration itself can still expose Node's loader.
      if (reexport) {
        for (const specifier of node.specifiers) reexports.add(specifier);
      }
      const isNodeModule =
        node.source?.type === 'StringLiteral' &&
        NODE_MODULE_SPECIFIERS.has(node.source.value);
      if (!isNodeModule) return;
      const createRequireSpecifier = (node.specifiers || []).find(
        (/** @type {Record<string, any>} */ specifier) => {
          if (!scopeByNode.has(specifier)) return false;
          const name =
            specifier.type === 'ExportSpecifier'
              ? specifier.local
              : specifier.imported;
          return (name?.name ?? name?.value) === 'createRequire';
        },
      );
      if (createRequireSpecifier) {
        violations.push({
          node: createRequireSpecifier,
          message: `${reexport ? 're-exports' : 'imports'} createRequire from 'node:module', which creates a loader outside Wharfie's statically audited module graph. Use direct import('literal') or require('literal') calls instead.`,
        });
      }
      return;
    }

    const dynamicImportSpecifier = getDynamicImportSpecifier(node);
    if (
      dynamicImportSpecifier &&
      !isLiteralModuleSpecifier(dynamicImportSpecifier)
    ) {
      violations.push({
        node,
        message:
          'uses a runtime-computed import() module specifier. Use a quoted string literal so Wharfie can include the edge in the immutable module graph.',
      });
      return;
    }

    if (
      ['MemberExpression', 'OptionalMemberExpression', 'Identifier'].includes(
        node.type,
      ) &&
      !(parent?.type === 'VariableDeclarator' && parent.id === node) &&
      !(
        parent?.type === 'ImportSpecifier' &&
        (parent.local === node || parent.imported === node)
      ) &&
      getNativeModuleExpressionKind(node, scope) === 'node-get-builtin-module'
    ) {
      const isDirectCall =
        ['CallExpression', 'OptionalCallExpression'].includes(parent?.type) &&
        unwrapJavaScriptExpression(parent?.callee) === node;
      const isFeatureCheck =
        (parent?.type === 'UnaryExpression' &&
          (parent.operator === 'typeof' || parent.operator === '!')) ||
        ((parent?.type === 'IfStatement' ||
          parent?.type === 'ConditionalExpression') &&
          parent.test === node);
      if (!isDirectCall && !isFeatureCheck) {
        violations.push({
          node,
          message:
            "references process.getBuiltinModule as a value, which could create a loader outside Wharfie's statically audited module graph. Call process.getBuiltinModule('literal') directly instead.",
        });
        return;
      }
    }

    if (isNativeRequireIdentifier(node, scope)) {
      const isDirectCall =
        ['CallExpression', 'OptionalCallExpression'].includes(parent?.type) &&
        unwrapJavaScriptExpression(parent?.callee) === node;
      const isResolveObject =
        ['MemberExpression', 'OptionalMemberExpression'].includes(
          parent?.type,
        ) &&
        unwrapJavaScriptExpression(parent?.object) === node &&
        getStaticMemberPropertyName(parent) === 'resolve';
      if (!isDirectCall && !isResolveObject) {
        violations.push({
          node,
          message:
            "references Node's native require as a value, which could create a loader outside Wharfie's statically audited module graph. Call require('literal') directly instead.",
        });
        return;
      }
    }

    if (!['CallExpression', 'OptionalCallExpression'].includes(node.type)) {
      if (
        !['MemberExpression', 'OptionalMemberExpression'].includes(node.type)
      ) {
        return;
      }
      const propertyName = getStaticMemberPropertyName(node);
      const object = unwrapJavaScriptExpression(node.object);
      if (
        getNativeModuleExpressionKind(node, scope) === 'node-create-require'
      ) {
        violations.push({
          node,
          message:
            "accesses createRequire from 'node:module', which creates a loader outside Wharfie's statically audited module graph. Use direct import('literal') or require('literal') calls instead.",
        });
        return;
      }
      if (
        propertyName === 'resolve' &&
        (isNativeRequireIdentifier(object, scope) ||
          getNativeModuleExpressionKind(object, scope) === 'native-loader')
      ) {
        violations.push({
          node,
          message:
            "accesses require.resolve, which is outside Wharfie's statically audited module graph. Import the module directly with import('literal') or require('literal').",
        });
        return;
      }
      if (propertyName === 'require' && isNativeRequireHost(object, scope)) {
        violations.push({
          node,
          message:
            "accesses module.require or a global require, which is outside Wharfie's statically audited module graph. Import the module directly with import('literal') or require('literal').",
        });
        return;
      }
      if (propertyName === 'resolve' && isImportMetaExpression(object)) {
        violations.push({
          node,
          message:
            "accesses import.meta.resolve, which is outside Wharfie's statically audited module graph. Import the module directly with import('literal') or require('literal').",
        });
      }
      return;
    }

    const callee = unwrapJavaScriptExpression(node.callee);
    if (isNativeRequireIdentifier(callee, scope)) {
      if (!isLiteralModuleSpecifier(node.arguments?.[0])) {
        violations.push({
          node,
          message:
            'uses a runtime-computed require() module specifier. Use a quoted string literal so Wharfie can include the edge in the immutable module graph.',
        });
      }
      return;
    }

    if (
      getNativeModuleExpressionKind(callee, scope) === 'node-get-builtin-module'
    ) {
      if (!isLiteralModuleSpecifier(node.arguments?.[0])) {
        violations.push({
          node,
          message:
            'uses a runtime-computed process.getBuiltinModule() module specifier. Use a quoted string literal so Wharfie can verify it does not create a native module loader.',
        });
      }
      return;
    }

    if (
      getNativeModuleExpressionKind(callee, scope) === 'node-create-require'
    ) {
      violations.push({
        node,
        message:
          "calls createRequire from 'node:module', which creates a loader outside Wharfie's statically audited module graph. Use direct import('literal') or require('literal') calls instead.",
      });
      return;
    }
    if (getNativeModuleExpressionKind(callee, scope) === 'native-loader') {
      violations.push({
        node,
        message:
          "calls a createRequire loader outside Wharfie's statically audited module graph. Use direct import('literal') or require('literal') calls instead.",
      });
      return;
    }

    if (
      !callee ||
      !['MemberExpression', 'OptionalMemberExpression'].includes(callee.type)
    ) {
      return;
    }
    const propertyName = getStaticMemberPropertyName(callee);
    const object = unwrapJavaScriptExpression(callee.object);
    if (
      propertyName === 'resolve' &&
      (isNativeRequireIdentifier(object, scope) ||
        getNativeModuleExpressionKind(object, scope) === 'native-loader')
    ) {
      violations.push({
        node,
        message:
          "uses require.resolve(), which is outside Wharfie's statically audited module graph. Import the module directly with import('literal') or require('literal').",
      });
      return;
    }
    if (propertyName === 'require' && isNativeRequireHost(object, scope)) {
      violations.push({
        node,
        message:
          "uses module.require() or a global require, which is outside Wharfie's statically audited module graph. Import the module directly with import('literal') or require('literal').",
      });
      return;
    }
    if (propertyName === 'resolve' && isImportMetaExpression(object)) {
      violations.push({
        node,
        message:
          "uses import.meta.resolve(), which is outside Wharfie's statically audited module graph. Import the module directly with import('literal') or require('literal').",
      });
    }
  });

  violations.sort(
    (left, right) =>
      Number(left.node.start || 0) - Number(right.node.start || 0),
  );
  return violations[0];
}

/**
 * @param {string} logicalPath - Snapshot-relative source path.
 * @returns {boolean} - Whether esbuild treats the input as JS/TS source.
 */
function isJavaScriptSourcePath(logicalPath) {
  const extension = path.posix.extname(logicalPath).toLowerCase();
  return extension === '' || JAVASCRIPT_SOURCE_EXTENSIONS.has(extension);
}

/**
 * Reject native module loading forms that esbuild cannot represent in the
 * immutable input graph.
 * @param {string} absolutePath - Snapshotted source file.
 * @param {string} logicalPath - Snapshot-relative source path.
 * @returns {Promise<void>}
 */
async function auditPortableJavaScriptSource(absolutePath, logicalPath) {
  if (!isJavaScriptSourcePath(logicalPath)) return;
  const source = (
    await readStableRegularFile(
      absolutePath,
      `Behavior source '${logicalPath}'`,
    )
  ).toString('utf8');
  auditPortableJavaScriptText(source, logicalPath);
}

/**
 * Audit module text that is not yet part of a snapshot, before bundling can
 * rewrite the loader syntax its author wrote.
 * @param {string} source - Exact module text.
 * @param {string} logicalPath - Logical path, including its extension.
 * @param {boolean} [builtinLoaders] - Also refuse a loader reached through process.getBuiltinModule. Existing applications were never checked for it, so only prepared inputs ask for this.
 * @returns {Record<string, any>} - Parsed Babel file.
 */
export function auditPortableJavaScriptText(
  source,
  logicalPath,
  builtinLoaders = false,
) {
  const extension = path.posix.extname(logicalPath).toLowerCase();
  /** @type {import('@babel/parser').ParserPlugin[]} */
  const plugins = [
    'decoratorAutoAccessors',
    'decorators',
    'explicitResourceManagement',
    'importAttributes',
  ];
  if (extension === '.jsx' || extension === '.tsx') plugins.push('jsx');
  if (['.cts', '.mts', '.ts', '.tsx'].includes(extension)) {
    plugins.push('typescript');
  }
  let ast;
  try {
    ast = parseJavaScript(source, {
      allowAwaitOutsideFunction: true,
      allowReturnOutsideFunction: true,
      plugins,
      sourceFilename: logicalPath,
      sourceType: 'unambiguous',
    });
  } catch (error) {
    const line = Number(
      error && typeof error === 'object' && 'loc' in error
        ? /** @type {{loc?: {line?: number}}} */ (error).loc?.line || 1
        : 1,
    );
    const column =
      Number(
        error && typeof error === 'object' && 'loc' in error
          ? /** @type {{loc?: {column?: number}}} */ (error).loc?.column || 0
          : 0,
      ) + 1;
    const message = error instanceof Error ? error.message : String(error);
    throw new TypeError(
      `Behavior source '${logicalPath}:${line}:${column}' could not be parsed for portable module auditing: ${message}`,
    );
  }

  const violation = findNativeModuleViolation(ast, builtinLoaders);
  if (!violation) return ast;
  const line = Number(violation.node.loc?.start?.line || 1);
  const column = Number(violation.node.loc?.start?.column || 0) + 1;
  throw new TypeError(
    `Behavior source '${logicalPath}:${line}:${column}' ${violation.message}`,
  );
}

/**
 * Audit the complete statically bundled module graph. Every bundled input must
 * come from the immutable app snapshot; Wharfie and declared target externals
 * remain external to this graph and are locked by other revision inputs.
 * @param {string} snapshotAppDir - Immutable app snapshot root.
 * @param {Record<string, any>} manifest - Canonical app manifest.
 * @returns {Promise<void>}
 */
async function auditBehaviorModuleGraph(snapshotAppDir, manifest) {
  const auditedSourcePaths = new Set();
  for (const entrypoint of getBehaviorEntrypoints(manifest)) {
    let result;
    try {
      result = await esbuild({
        absWorkingDir: snapshotAppDir,
        entryPoints: [path.join(snapshotAppDir, entrypoint.logicalPath)],
        write: false,
        bundle: true,
        metafile: true,
        platform: 'node',
        format: 'esm',
        logLevel: 'silent',
        external: [`${WHARFIE_PACKAGE_NAME}/app`, ...entrypoint.external],
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new TypeError(
        `${entrypoint.valuePath} does not form a closed portable module graph: ${message}`,
      );
    }

    if (!result.metafile) {
      throw new Error(
        `${entrypoint.valuePath} module graph did not produce esbuild metadata.`,
      );
    }
    const inputPaths = Object.keys(result.metafile.inputs).sort((left, right) =>
      compareCanonicalStrings(left, right),
    );
    for (const inputPath of inputPaths) {
      if (inputPath.startsWith('<')) continue;
      const absoluteInputPath = path.resolve(snapshotAppDir, inputPath);
      if (!isWithin(snapshotAppDir, absoluteInputPath)) {
        throw new TypeError(
          `${entrypoint.valuePath} bundles '${inputPath}' from outside the immutable app snapshot. Keep local modules inside the app, declare activity packages in externalPackages, and import Wharfie through '${WHARFIE_PACKAGE_NAME}/app'.`,
        );
      }
      const logicalPath = toLogicalPath(
        path.relative(snapshotAppDir, absoluteInputPath),
      );
      if (auditedSourcePaths.has(logicalPath)) continue;
      auditedSourcePaths.add(logicalPath);
      await auditPortableJavaScriptSource(absoluteInputPath, logicalPath);
    }
  }
}

/**
 * Copy named behavior assets into the same private snapshot transaction.
 * @param {Record<string, string>} assets - Authored asset paths.
 * @param {string} snapshotRoot - Snapshot transaction root.
 * @returns {Promise<Record<string, string>>} - Snapshot asset paths.
 */
async function snapshotBehaviorAssets(assets, snapshotRoot) {
  const entries = Object.entries(assets || {}).sort(([left], [right]) =>
    compareCanonicalStrings(left, right),
  );
  if (entries.length === 0) return {};

  const assetsDir = path.join(snapshotRoot, 'assets');
  await fsp.mkdir(assetsDir, { mode: 0o700 });
  const snapshotted = /** @type {Record<string, string>} */ ({});
  for (const [name, assetPath] of entries) {
    assertLogicalId(name, `build.assets.${name}`);
    const bytes = await readStableRegularFile(
      assetPath,
      `Behavior asset '${name}'`,
    );
    const snapshotPath = path.join(assetsDir, name);
    await fsp.writeFile(snapshotPath, bytes, { flag: 'wx', mode: 0o600 });
    snapshotted[name] = snapshotPath;
  }
  return snapshotted;
}

/**
 * Seal regular files and directories against accidental mutation while a
 * package or durable source run consumes them.
 * @param {string} rootPath - Snapshot root.
 * @param {boolean} writable - Whether to make the tree removable again.
 * @returns {Promise<void>}
 */
async function setSnapshotTreeWritable(rootPath, writable) {
  const entries = await fsp.readdir(rootPath, { withFileTypes: true });
  for (const entry of entries) {
    const entryPath = path.join(rootPath, entry.name);
    if (entry.isDirectory()) {
      if (writable) await fsp.chmod(entryPath, 0o700);
      await setSnapshotTreeWritable(entryPath, writable);
      if (!writable) await fsp.chmod(entryPath, 0o500);
    } else {
      await fsp.chmod(entryPath, writable ? 0o600 : 0o400);
    }
  }
  await fsp.chmod(rootPath, writable ? 0o700 : 0o500);
}

/**
 * Another process can prune either empty parent until mkdtemp creates our
 * private child. Retry only that window, never a partially populated snapshot.
 * @param {string} stateDirectory - App-local Wharfie state directory.
 * @param {string} snapshotParent - Wharfie snapshot parent.
 * @returns {Promise<string>} - Private snapshot transaction root.
 */
async function createApplicationSnapshotRoot(stateDirectory, snapshotParent) {
  const created = new Set();
  for (let attempt = 1; ; attempt += 1) {
    try {
      // Recursive mkdir can report ENOTDIR if an existing parent disappears
      // during its internal stat. Check each component without following links.
      for (const directory of [stateDirectory, snapshotParent]) {
        try {
          await fsp.mkdir(directory, { mode: 0o700 });
          created.add(directory);
        } catch (error) {
          if (
            /** @type {NodeJS.ErrnoException} */ (error)?.code !== 'EEXIST' ||
            !(await fsp.lstat(directory)).isDirectory()
          ) {
            throw error;
          }
        }
        await fsp.chmod(directory, 0o700);
      }
      return await fsp.mkdtemp(path.join(snapshotParent, 'revision-'));
    } catch (error) {
      // On macOS a concurrent rmdir can also make mkdtemp report EINVAL.
      const code = /** @type {NodeJS.ErrnoException} */ (error)?.code;
      if (
        attempt < SNAPSHOT_ALLOCATION_ATTEMPTS &&
        (code === 'ENOENT' ||
          (process.platform === 'darwin' && code === 'EINVAL'))
      ) {
        continue;
      }
      // Prune only empty directories we created, preserving the original error.
      for (const directory of [snapshotParent, stateDirectory]) {
        if (created.has(directory)) await fsp.rmdir(directory).catch(() => {});
      }
      throw error;
    }
  }
}

/**
 * Remove a snapshot and opportunistically remove only empty Wharfie-owned
 * parent directories.
 * @param {string} snapshotRoot - Snapshot transaction root.
 * @param {string} snapshotParent - Wharfie snapshot parent.
 * @param {string} stateDirectory - App-local Wharfie state directory.
 * @returns {Promise<void>}
 */
async function cleanupApplicationSnapshot(
  snapshotRoot,
  snapshotParent,
  stateDirectory,
) {
  try {
    await setSnapshotTreeWritable(snapshotRoot, true);
  } catch (error) {
    if (
      !error ||
      typeof error !== 'object' ||
      !('code' in error) ||
      error.code !== 'ENOENT'
    ) {
      throw error;
    }
  }
  await fsp.rm(snapshotRoot, { force: true, recursive: true });
  for (const directory of [snapshotParent, stateDirectory]) {
    try {
      await fsp.rmdir(directory);
    } catch (error) {
      if (
        !error ||
        typeof error !== 'object' ||
        !('code' in error) ||
        !['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(String(error.code))
      ) {
        throw error;
      }
    }
  }
}

/**
 * @param {unknown} manifest - Canonical application manifest.
 * @returns {Record<string, any>} - Strict target-independent contract.
 */
export function getTargetIndependentAppContract(manifest) {
  const validated = validateAppManifest(manifest);
  const contract = { ...validated };
  delete contract.targets;
  return contract;
}

/**
 * @param {string} appDir - Application root.
 * @param {{ outputDir?: string, operatorOutputDir?: string, assetPaths?: string[] }} [options] - Exclusions represented by other revision inputs.
 * @returns {Promise<{ format: string, digest: Sha256Digest }>} - Source lock descriptor.
 */
export async function createSourceTreeInput(appDir, options = {}) {
  const root = path.resolve(appDir);
  const excludedPaths = await createSourceExcludedPaths(root, options);

  const files = await describeFileTree(root, { excludedPaths });
  return {
    format: SOURCE_TREE_INPUT_FORMAT,
    digest: digestBytes(
      stringifyCanonicalJson({ format: SOURCE_TREE_INPUT_FORMAT, files }),
    ),
  };
}

/**
 * Find the app-local npm lock governing an app. Closure v1 interprets
 * `packages[""]` as the application root, so accepting an enclosing workspace
 * lock without also naming its workspace package would bind the wrong graph.
 * Workspace lock selection requires a future explicit contract.
 * @param {string} appDir - Application root.
 * @returns {Promise<string | undefined>} - App-local package-lock path.
 */
async function findDependencyLockPath(appDir) {
  const candidate = path.join(path.resolve(appDir), 'package-lock.json');
  try {
    const stats = await fsp.stat(candidate);
    return stats.isFile() ? candidate : undefined;
  } catch (error) {
    if (
      !error ||
      typeof error !== 'object' ||
      !('code' in error) ||
      error.code !== 'ENOENT'
    ) {
      throw error;
    }
    return undefined;
  }
}

/**
 * @param {string} packagePath - Application package.json, if present.
 * @returns {Promise<boolean>} - Whether package metadata declares dependencies.
 */
async function appPackageDeclaresDependencies(packagePath) {
  let raw;
  try {
    raw = (
      await readStableRegularFile(packagePath, 'Application package.json')
    ).toString('utf8');
  } catch (error) {
    if (
      error instanceof Error &&
      /** @type {NodeJS.ErrnoException} */ (error.cause)?.code === 'ENOENT'
    ) {
      return false;
    }
    throw error;
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new TypeError(`Application package.json is not valid JSON.`);
  }
  const packageValue = cloneJsonObject(parsed, 'application package.json');
  return PACKAGE_DEPENDENCY_KEYS.some((key) => {
    const value = packageValue[key];
    return (
      value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      Object.keys(value).length > 0
    );
  });
}

/**
 * Only a dependency-free app may substitute an empty lock. Check the same
 * package metadata and activity declarations for direct and snapshot reads.
 * @param {string} packagePath - Application package.json, if present.
 * @param {{ name: string, version: string }[]} requests - External requests.
 * @returns {Promise<string>} - Canonical JSON for the empty lock.
 */
async function createEmptyDependencyLock(packagePath, requests) {
  if (requests.length || (await appPackageDeclaresDependencies(packagePath))) {
    throw new TypeError(
      'Application dependencies require a package-lock.json with lockfileVersion 3.',
    );
  }
  return stringifyCanonicalJson({ lockfileVersion: 3, packages: {} });
}

/**
 * @param {Record<string, any>} contract - Target-free application contract.
 * @returns {{ name: string, version: string }[]} - Exact external requests.
 */
function getExternalPackageRequests(contract) {
  const requests = new Map();
  for (const activity of Object.values(contract.activities || {})) {
    for (const externalPackage of activity.externalPackages || []) {
      const previous = requests.get(externalPackage.name);
      if (previous && previous !== externalPackage.version) {
        throw new TypeError(
          `External package '${externalPackage.name}' is requested at conflicting versions.`,
        );
      }
      requests.set(externalPackage.name, externalPackage.version);
    }
  }
  return Array.from(requests, ([name, version]) => ({ name, version })).sort(
    (left, right) => compareCanonicalStrings(left.name, right.name),
  );
}

/**
 * @param {Record<string, any>} lock - Parsed npm lock.
 * @param {{ name: string, version: string }[]} requests - External requests.
 * @param {string} valuePath - Lock label.
 * @returns {void}
 */
function assertExternalPackagesLocked(lock, requests, valuePath) {
  const packages = lock.packages;
  if (!packages || typeof packages !== 'object' || Array.isArray(packages)) {
    throw new TypeError(`${valuePath}.packages must be an object.`);
  }
  if (requests.length === 0) return;
  const root = packages[''];
  if (!root || typeof root !== 'object' || Array.isArray(root)) {
    throw new TypeError(`${valuePath}.packages[""] must be an object.`);
  }
  const productionDependencies =
    root.dependencies &&
    typeof root.dependencies === 'object' &&
    !Array.isArray(root.dependencies)
      ? root.dependencies
      : {};
  const optionalDependencies =
    root.optionalDependencies &&
    typeof root.optionalDependencies === 'object' &&
    !Array.isArray(root.optionalDependencies)
      ? root.optionalDependencies
      : {};
  for (const request of requests) {
    if (
      !Object.prototype.hasOwnProperty.call(
        productionDependencies,
        request.name,
      ) &&
      !Object.prototype.hasOwnProperty.call(optionalDependencies, request.name)
    ) {
      throw new TypeError(
        `${valuePath}.packages[""] must declare external '${request.name}' as a production or optional dependency.`,
      );
    }
    const packagePath = `node_modules/${request.name}`;
    const locked = packages[packagePath];
    if (
      !locked ||
      typeof locked !== 'object' ||
      Array.isArray(locked) ||
      locked.version !== request.version
    ) {
      throw new TypeError(
        `${valuePath}.packages[${JSON.stringify(packagePath)}] must lock exact external version '${request.version}'.`,
      );
    }
  }
}

/**
 * @param {string} appDir - Application root.
 * @param {Record<string, any>} contract - Target-free application contract.
 * @param {{ dependencyLockPath?: string | null }} [options] - Explicit lock override; null asserts no lock.
 * @returns {Promise<{ format: string, digest: Sha256Digest }>} - Dependency lock descriptor.
 */
export async function createDependencyLockInput(
  appDir,
  contract,
  options = {},
) {
  const externalRequests = getExternalPackageRequests(contract);
  const hasLockOverride = Object.prototype.hasOwnProperty.call(
    options,
    'dependencyLockPath',
  );
  const lockPath = hasLockOverride
    ? typeof options.dependencyLockPath === 'string'
      ? path.resolve(options.dependencyLockPath)
      : undefined
    : await findDependencyLockPath(appDir);

  if (!lockPath) {
    const emptyLock = await createEmptyDependencyLock(
      path.resolve(appDir, 'package.json'),
      externalRequests,
    );
    return {
      format: DEPENDENCY_LOCK_INPUT_FORMAT,
      digest: digestBytes(emptyLock),
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(
      (
        await readStableRegularFile(lockPath, `Dependency lock '${lockPath}'`)
      ).toString('utf8'),
    );
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new TypeError(`Dependency lock '${lockPath}' is not valid JSON.`);
    }
    throw error;
  }
  const lock = cloneJsonObject(parsed, `dependency lock '${lockPath}'`);
  if (lock.lockfileVersion !== 3) {
    throw new TypeError(
      `Dependency lock '${lockPath}' must use lockfileVersion 3.`,
    );
  }
  assertExternalPackagesLocked(
    lock,
    externalRequests,
    `dependency lock '${lockPath}'`,
  );
  return {
    format: DEPENDENCY_LOCK_INPUT_FORMAT,
    digest: digestBytes(stringifyCanonicalJson(lock)),
  };
}

/**
 * Lock the installed Wharfie interpreter and loader source. The file set is
 * explicit so repository-only docs/tests do not change application identity,
 * while an npm-packed installation and its source checkout hash alike.
 * @param {string} [runtimeRoot] - Wharfie package root.
 * @returns {Promise<{ format: string, digest: Sha256Digest }>} - Runtime lock descriptor.
 */
export async function createRuntimeInput(
  runtimeRoot = DEFAULT_WHARFIE_RUNTIME_ROOT,
) {
  const root = path.resolve(runtimeRoot);
  const files = await describeFileTree(root, {
    includePath: (logicalPath, kind) => {
      if (logicalPath === 'package.json' && kind === 'file') return true;
      if (kind === 'file' && RUNTIME_DOCUMENTATION_PATHS.has(logicalPath)) {
        return false;
      }
      if (logicalPath === 'src' || logicalPath.startsWith('src/')) return true;
      if (logicalPath === 'bin' && kind === 'directory') return true;
      if (logicalPath === 'bin/wharfie' && kind === 'file') return true;
      return false;
    },
  });
  if (files.length === 0) {
    throw new TypeError(
      `Wharfie runtime root '${root}' does not contain package runtime files.`,
    );
  }
  return {
    format: RUNTIME_INPUT_FORMAT,
    digest: digestBytes(
      stringifyCanonicalJson({ format: RUNTIME_INPUT_FORMAT, files }),
    ),
  };
}

/**
 * @param {Record<string, string>} assets - Logical asset name to absolute file path.
 * @returns {Promise<{ name: string, digest: Sha256Digest }[] | undefined>} - Canonical asset inputs.
 */
export async function createBehaviorAssetInputs(assets) {
  const entries = Object.entries(assets || {}).sort(([left], [right]) =>
    compareCanonicalStrings(left, right),
  );
  if (entries.length === 0) return undefined;

  return await Promise.all(
    entries.map(async ([name, assetPath]) => {
      assertLogicalId(name, `build.assets.${name}`);
      return {
        name,
        digest: digestBytes(
          await readStableRegularFile(assetPath, `Behavior asset '${name}'`),
        ),
      };
    }),
  );
}

/**
 * @typedef PreparedApplicationRevision
 * @property {import('../../core/runtime/application-revision.js').ApplicationRevision} revision - Immutable logical revision.
 * @property {string} appDir - Sealed source snapshot root consumed by execution/build.
 * @property {Record<string, any>} manifest - Canonical app manifest for the snapshot.
 * @property {Record<string, string>} assets - Sealed named behavior assets.
 * @property {{ path: string, input: import('../../core/runtime/application-revision.js').LockedInputDescriptor }} dependencyLock - Sealed dependency lock consumed by target packaging.
 * @property {() => Promise<void>} verifyRuntime - Recheck the live Wharfie runtime lock after consumption.
 * @property {() => Promise<void>} cleanup - Idempotently remove the snapshot.
 */

/**
 * Compare two named digest values.
 * @param {{ algorithm: string, value: string }} left - First digest.
 * @param {{ algorithm: string, value: string }} right - Second digest.
 * @returns {boolean} - Whether both digest identities match.
 */
function hasSameDigest(left, right) {
  return left.algorithm === right.algorithm && left.value === right.value;
}

/**
 * Prepare one immutable source/asset snapshot and derive its logical revision.
 * Both packaging and durable source execution must consume the returned paths,
 * never the mutable authored tree used to create them.
 * @param {{ appDir: string, manifest: unknown, native?: import('./native-inputs.js').NativeInputs, outputDir?: string, operatorOutputDir?: string, assets?: Record<string, string>, dependencyLockPath?: string, runtimeRoot?: string, trustInstalledRuntimeGraph?: boolean }} options - Revision preparation inputs. The trusted graph escape is reserved for Wharfie's installed-package self-host build.
 * @returns {Promise<PreparedApplicationRevision>} - Sealed snapshot handle.
 */
export async function prepareApplicationRevision(options) {
  const authoredAppDir = path.resolve(options.appDir);
  const manifest = validateAppManifest(options.manifest);
  const contract = getTargetIndependentAppContract(manifest);
  const authoredAssets = options.assets || {};
  const excludedPaths = await createSourceExcludedPaths(authoredAppDir, {
    outputDir: options.outputDir,
    operatorOutputDir: options.operatorOutputDir,
    assetPaths: Object.values(authoredAssets),
  });
  assertEntrypointsIncluded(manifest, excludedPaths);

  const runtimeRoot = path.resolve(
    options.runtimeRoot || DEFAULT_WHARFIE_RUNTIME_ROOT,
  );
  const trustInstalledRuntimeGraph =
    options.trustInstalledRuntimeGraph === true;
  if (
    trustInstalledRuntimeGraph &&
    (runtimeRoot !== authoredAppDir ||
      typeof options.dependencyLockPath !== 'string')
  ) {
    throw new TypeError(
      'Trusted installed runtime packaging requires the application and runtime roots to match and an explicit dependency lock.',
    );
  }

  const stateDirectory = path.join(authoredAppDir, SNAPSHOT_STATE_DIRECTORY);
  const snapshotParent = path.join(stateDirectory, SNAPSHOT_PARENT_DIRECTORY);
  const snapshotRoot = await createApplicationSnapshotRoot(
    stateDirectory,
    snapshotParent,
  );
  const snapshotAppDir = path.join(snapshotRoot, 'app');

  try {
    await fsp.chmod(snapshotRoot, 0o700);
    if (options.native) {
      await writeNativeSources(snapshotAppDir, options.native);
    } else {
      await copyBehaviorTree(authoredAppDir, snapshotAppDir, excludedPaths);
    }
    const snapshotAssets = await snapshotBehaviorAssets(
      authoredAssets,
      snapshotRoot,
    );
    // Only generated wrappers opt in. Never pick up a similarly named file
    // from an ordinary project or consult the live project after snapshotting.
    if (manifest.cli.entrypoint.path === 'cli.cjs') {
      const cli = await readStableRegularFile(
        path.join(snapshotAppDir, 'cli.cjs'),
        'CLI wrapper',
      );
      if (
        cli.subarray(0, PACKAGE_INPUT_HEADER.length).toString() ===
        PACKAGE_INPUT_HEADER
      ) {
        const receipt = path.join(snapshotAppDir, PACKAGE_INPUT_FILE);
        const hash = sha256Base64Url(
          await readStableRegularFile(receipt, 'Package input receipt'),
        );
        const header = `${PACKAGE_INPUT_HEADER}${hash}\n`;
        if (
          cli.subarray(0, header.length).toString() !== header ||
          Object.hasOwn(snapshotAssets, PACKAGE_INPUT_ASSET)
        ) {
          throw new Error(
            'Package input receipt mismatch or asset collision. Run prepare-inputs again.',
          );
        }
        snapshotAssets[PACKAGE_INPUT_ASSET] = receipt;
      }
    }

    const authoredLockPath =
      typeof options.dependencyLockPath === 'string'
        ? path.resolve(options.dependencyLockPath)
        : options.native
          ? undefined
          : await findDependencyLockPath(authoredAppDir);
    const snapshotLockPath = path.join(snapshotRoot, 'package-lock.json');
    if (authoredLockPath) {
      await fsp.writeFile(
        snapshotLockPath,
        await readStableRegularFile(
          authoredLockPath,
          `Dependency lock '${authoredLockPath}'`,
        ),
        { flag: 'wx', mode: 0o600 },
      );
    } else {
      // A named build asset is omitted from the source tree. Use its sealed
      // bytes if the app also packages its own metadata as an asset.
      const metadataAsset = options.native
        ? undefined
        : Object.keys(authoredAssets).find(
            (name) =>
              path.resolve(authoredAssets[name]) ===
              path.join(authoredAppDir, 'package.json'),
          );
      const emptyLock = await createEmptyDependencyLock(
        metadataAsset
          ? snapshotAssets[metadataAsset]
          : path.join(snapshotAppDir, 'package.json'),
        getExternalPackageRequests(contract),
      );
      await fsp.writeFile(snapshotLockPath, `${emptyLock}\n`, {
        flag: 'wx',
        mode: 0o600,
      });
    }

    if (!trustInstalledRuntimeGraph) {
      await auditBehaviorModuleGraph(snapshotAppDir, manifest);
    }
    const [source, dependencies, runtime, assetInputs] = await Promise.all([
      createSourceTreeInput(snapshotAppDir),
      createDependencyLockInput(snapshotAppDir, contract, {
        dependencyLockPath: snapshotLockPath,
      }),
      createRuntimeInput(runtimeRoot),
      createBehaviorAssetInputs(snapshotAssets),
    ]);
    const revision = createApplicationRevision({
      contract,
      inputs: {
        source,
        dependencies,
        runtime,
        ...(assetInputs ? { assets: assetInputs } : {}),
      },
    });

    await setSnapshotTreeWritable(snapshotRoot, false);
    let cleaned = false;
    return {
      revision,
      appDir: snapshotAppDir,
      manifest,
      assets: Object.freeze({ ...snapshotAssets }),
      dependencyLock: Object.freeze({
        path: snapshotLockPath,
        input: revision.inputs.dependencies,
      }),
      verifyRuntime: async () => {
        const currentRuntime = await createRuntimeInput(runtimeRoot);
        if (
          currentRuntime.format !== revision.inputs.runtime.format ||
          !hasSameDigest(currentRuntime.digest, revision.inputs.runtime.digest)
        ) {
          throw new Error(
            'Wharfie runtime files changed while the application revision was being consumed.',
          );
        }
      },
      cleanup: async () => {
        if (cleaned) return;
        cleaned = true;
        await cleanupApplicationSnapshot(
          snapshotRoot,
          snapshotParent,
          stateDirectory,
        );
      },
    };
  } catch (error) {
    try {
      await cleanupApplicationSnapshot(
        snapshotRoot,
        snapshotParent,
        stateDirectory,
      );
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        'Application revision preparation failed and its private snapshot could not be removed.',
      );
    }
    throw error;
  }
}

/**
 * Compile a revision for inspection without leaking its temporary source
 * snapshot. Callers that execute or package behavior must use
 * prepareApplicationRevision instead.
 * @param {{ appDir: string, manifest: unknown, native?: import('./native-inputs.js').NativeInputs, outputDir?: string, operatorOutputDir?: string, assets?: Record<string, string>, dependencyLockPath?: string, runtimeRoot?: string }} options - Revision compilation inputs.
 * @returns {Promise<import('../../core/runtime/application-revision.js').ApplicationRevision>} - Immutable logical revision.
 */
export async function compileApplicationRevision(options) {
  const prepared = await prepareApplicationRevision(options);
  try {
    return prepared.revision;
  } finally {
    await prepared.cleanup();
  }
}

export default compileApplicationRevision;

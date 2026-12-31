import { constants, promises as fs } from 'node:fs';
import { isBuiltin } from 'node:module';
import path from 'node:path';

import { parse } from '@babel/parser';

import { transform } from '../bundle/esbuild.js';
import { assertLogicalId } from '../../contracts/logical-id.js';
import {
  forEachJavaScriptAstChild,
  indexJavaScriptScopes,
  isSourcePathExcluded,
  resolveJavaScriptBinding,
  walkJavaScriptAst,
} from '../revision/compile-application-revision.js';

const FUNCTION_NODE_TYPES = new Set([
  'ArrowFunctionExpression',
  'ClassMethod',
  'ClassPrivateMethod',
  'FunctionDeclaration',
  'FunctionExpression',
  'ObjectMethod',
]);

/** @typedef {Record<string, any>} AstNode */

const MAX_INPUT_BYTES = 1024 * 1024;
const INPUT_READ_CHUNK_BYTES = 64 * 1024;

/**
 * Read at most MAX_INPUT_BYTES UTF-8 bytes from an open file descriptor so
 * files that grow after stat or report zero size cannot exceed the input cap.
 * @param {import('node:fs/promises').FileHandle} handle - Open regular file.
 * @returns {Promise<string>} - Bounded UTF-8 source text.
 */
async function readBoundedUtf8(handle) {
  /** @type {Buffer[]} */
  const chunks = [];
  let total = 0;
  while (total <= MAX_INPUT_BYTES) {
    const remaining = MAX_INPUT_BYTES - total + 1;
    const chunk = Buffer.allocUnsafe(
      Math.min(INPUT_READ_CHUNK_BYTES, remaining),
    );
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, total);
    if (bytesRead === 0) break;
    total += bytesRead;
    if (total > MAX_INPUT_BYTES) throw new Error();
    chunks.push(chunk.subarray(0, bytesRead));
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

/**
 * Read only regular local inputs. Never load a manifest, follow a project
 * symlink, run a package script or resolve imports to discover exports.
 * @param {string} dir - Project root.
 * @param {string} file - Validated project-relative path.
 * @param {string} hint - Recovery instruction, without untrusted file contents.
 * @param {boolean} [rejectExcluded] - Reject canonical on-disk paths excluded from packaged revisions.
 * @returns {Promise<string>} - Source text.
 */
async function readInput(dir, file, hint, rejectExcluded = false) {
  let excluded = false;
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
    const fileStat = await fs.lstat(absolutePath, { bigint: true });
    if (!fileStat.isFile()) throw new Error();
    const noFollow =
      typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0;
    const nonBlock =
      typeof constants.O_NONBLOCK === 'number' ? constants.O_NONBLOCK : 0;
    const handle = await fs.open(
      absolutePath,
      constants.O_RDONLY | noFollow | nonBlock,
    );
    try {
      const stat = await handle.stat({ bigint: true });
      if (
        !stat.isFile() ||
        stat.dev !== fileStat.dev ||
        stat.ino !== fileStat.ino ||
        stat.size > BigInt(MAX_INPUT_BYTES)
      ) {
        throw new Error();
      }
      const [realDir, realFile] = await Promise.all([
        fs.realpath(dir),
        fs.realpath(absolutePath),
      ]);
      const realStat = await fs.lstat(realFile, { bigint: true });
      if (realStat.dev !== stat.dev || realStat.ino !== stat.ino) {
        throw new Error();
      }
      const realRelative = path
        .relative(realDir, realFile)
        .split(path.sep)
        .join('/');
      if (rejectExcluded && isSourcePathExcluded(realRelative)) {
        excluded = true;
        throw new Error();
      }
      if (realRelative !== file) throw new Error();
      return await readBoundedUtf8(handle);
    } finally {
      await handle.close();
    }
  } catch {
    if (excluded) {
      throw new Error(
        'This path is excluded from packaged revisions. Point --entry at source outside dist, tmp, coverage and dependency directories.',
      );
    }
    throw new Error(
      `${hint} Use the exact on-disk path to a regular file up to 1 MiB without symlinks.`,
    );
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
 * Check the original scopes: a transform without the bundle's import.meta.url
 * define can rename a nested __filename or erase an apparently unused TS
 * import that the real build captures. Escaped identifiers count too.
 * @param {string} text - Authored source.
 * @param {boolean} typescript - Whether to parse TypeScript.
 * @returns {boolean} - Whether the URL guard can rely on a native filename.
 */
function hasNativeFilename(text, typescript) {
  if (!text.includes('__filename') && !text.includes('\\u')) return true;
  try {
    /** @type {import('@babel/parser').ParserPlugin[]} */
    const plugins = [
      'decorators',
      'decoratorAutoAccessors',
      'importAttributes',
    ];
    if (typescript) plugins.push('typescript');
    const { program } = parse(text, { sourceType: 'module', plugins });
    const { scopeByNode, rootScope } = indexJavaScriptScopes(program);
    let captured = false;
    walkJavaScriptAst(program, (node, parent) => {
      // The JS scope index doesn't model all TS value bindings. In particular,
      // `import __filename = Paths.url` may disappear until the bundle's
      // define references it. Don't rely on a URL guard in such a module.
      if (
        node.type.startsWith('TS') &&
        node.id?.name === '__filename' &&
        node.type !== 'TSTypeAliasDeclaration' &&
        node.type !== 'TSInterfaceDeclaration'
      ) {
        captured = true;
      }
      if (node.type !== 'MetaProperty' || node.meta.name !== 'import') return;
      // import.meta.main is replaced with false, independent of __filename.
      if (parent && isMetaProperty(parent, 'main')) return;
      const scope = scopeByNode.get(node) ?? rootScope;
      if (resolveJavaScriptBinding(scope, '__filename')) captured = true;
    });
    return !captured;
  } catch {
    // Unsupported source syntax cannot establish that a URL guard is safe.
    return false;
  }
}

/**
 * Parse the JavaScript that packaging would keep. The transform sees only this
 * text and drops TypeScript imports that are used solely as types.
 * @param {string} dir - Project root.
 * @param {string} file - Entry module.
 * @returns {Promise<{program: import('@babel/types').Program, nativeFilename: boolean}>} - Parsed module and filename assumption.
 */
async function parseEntry(dir, file) {
  const text = await readInput(
    dir,
    file,
    'Check --entry and its parent directories.',
    true,
  );
  try {
    const { code } = await transform(text, {
      loader: file.endsWith('ts') ? 'ts' : 'js',
      target: 'node24',
    });
    return {
      program: parse(code, { sourceType: 'module' }).program,
      nativeFilename: hasNativeFilename(text, file.endsWith('ts')),
    };
  } catch {
    throw new Error(
      'Cannot parse --entry. Check the JavaScript or TypeScript module syntax.',
    );
  }
}

/**
 * Recognize direct function definitions only. A string, type declaration or
 * re-export cannot establish that the entrypoint is callable.
 * @param {import('@babel/types').Program} program - Parsed entry module.
 * @returns {Set<string>} - Direct named function exports.
 */
function functionExports(program) {
  const names = new Set();
  for (const node of program.body) {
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
 * @param {AstNode} node - Candidate member access.
 * @returns {boolean} - Whether this reads a property of import.meta.
 */
function isMetaAccess(node) {
  return (
    node.type === 'MemberExpression' &&
    node.object.type === 'MetaProperty' &&
    node.object.meta.name === 'import'
  );
}

/**
 * @param {AstNode} node - Candidate member access.
 * @param {string} name - Literal property name.
 * @returns {boolean} - Whether this reads import.meta.name directly.
 */
function isMetaProperty(node, name) {
  return isMetaAccess(node) && !node.computed && node.property.name === name;
}

/**
 * The SEA and activity bundles define import.meta.main as false and replace
 * import.meta.url with __filename. Activity workers may have no argv[1].
 * @param {import('@babel/types').Program} program - Parsed entry module.
 * @param {boolean} nativeFilename - Whether __filename is unshadowed.
 * @returns {{truthiness: (test: AstNode) => boolean | undefined, isEntryPath: (node: AstNode) => boolean, isEntryUrlCall: (node: AstNode) => boolean}} - Static checks for startup and URL conversion.
 */
function startupConditions(program, nativeFilename) {
  const { scopeByNode, rootScope } = indexJavaScriptScopes(program);
  const urlFunctions = new Set();
  const flags = new Set();
  const helpers = new Set();

  /**
   * @param {AstNode} node - Possible reference to a module binding.
   * @returns {string | undefined} - Module name, excluding shadowed references.
   */
  function moduleName(node) {
    if (node.type !== 'Identifier') return;
    const scope = scopeByNode.get(node) ?? rootScope;
    const binding = resolveJavaScriptBinding(scope, node.name);
    if (binding && binding === rootScope.bindings.get(node.name)) {
      return node.name;
    }
  }

  for (const node of program.body) {
    if (
      node.type !== 'ImportDeclaration' ||
      !['node:url', 'url'].includes(node.source.value)
    ) {
      continue;
    }
    for (const specifier of node.specifiers) {
      if (
        specifier.type === 'ImportSpecifier' &&
        specifier.imported.type === 'Identifier' &&
        specifier.imported.name === 'pathToFileURL'
      ) {
        urlFunctions.add(specifier.local.name);
      }
    }
  }

  /**
   * @param {AstNode} arg - Possible script argument.
   * @returns {boolean} - Whether this reads the global process.argv[1].
   */
  function isEntryPath(arg) {
    return (
      arg.type === 'MemberExpression' &&
      arg.computed &&
      arg.property.type === 'NumericLiteral' &&
      arg.property.value === 1 &&
      arg.object.type === 'MemberExpression' &&
      !arg.object.computed &&
      arg.object.property.name === 'argv' &&
      arg.object.object.type === 'Identifier' &&
      arg.object.object.name === 'process' &&
      !resolveJavaScriptBinding(scopeByNode.get(arg) ?? rootScope, 'process')
    );
  }

  /**
   * @param {AstNode} node - Possible URL conversion.
   * @returns {boolean} - Whether this calls Node's pathToFileURL on argv[1].
   */
  function isEntryUrlCall(node) {
    return (
      node.type === 'CallExpression' &&
      urlFunctions.has(moduleName(node.callee)) &&
      node.arguments.length === 1 &&
      isEntryPath(node.arguments[0])
    );
  }

  /**
   * @param {AstNode} node - Possible pathToFileURL(process.argv[1]).href.
   * @returns {boolean} - Whether this is the entry's file URL.
   */
  function isFileUrl(node) {
    return (
      node.type === 'MemberExpression' &&
      !node.computed &&
      node.property.name === 'href' &&
      isEntryUrlCall(node.object)
    );
  }

  /**
   * @param {AstNode} node - Possible direct guard.
   * @returns {boolean} - Whether the bundled result is falsy.
   */
  function isGuard(node) {
    if (isMetaProperty(node, 'main')) return true;
    // Require the short circuit inside the guard itself, including in const
    // initializers and helper bodies. A caller's later check can be too late.
    if (
      node.type !== 'LogicalExpression' ||
      node.operator !== '&&' ||
      !isEntryPath(node.left)
    ) {
      return false;
    }
    const test = node.right;
    // A local __filename captures esbuild's replacement. It can be a URL.
    return (
      test.type === 'BinaryExpression' &&
      test.operator === '===' &&
      nativeFilename &&
      ((isMetaProperty(test.left, 'url') && isFileUrl(test.right)) ||
        (isMetaProperty(test.right, 'url') && isFileUrl(test.left)))
    );
  }

  /**
   * @param {AstNode} node - Function candidate.
   * @returns {boolean} - Whether a call simply returns a known guard.
   */
  function isHelper(node) {
    if (
      !FUNCTION_NODE_TYPES.has(node.type) ||
      node.async ||
      node.generator ||
      node.params.length
    ) {
      return false;
    }
    if (node.body.type !== 'BlockStatement') return isGuard(node.body);
    const [statement] = node.body.body;
    return (
      node.body.body.length === 1 &&
      statement.type === 'ReturnStatement' &&
      statement.argument != null &&
      isGuard(statement.argument)
    );
  }

  for (const node of program.body) {
    if (node.type === 'VariableDeclaration' && node.kind === 'const') {
      for (const { id, init } of node.declarations) {
        if (id.type !== 'Identifier' || !init) continue;
        if (isGuard(init)) flags.add(id.name);
        if (isHelper(init)) helpers.add(id.name);
      }
    }
    if (node.type === 'FunctionDeclaration' && node.id && isHelper(node)) {
      helpers.add(node.id.name);
    }
  }
  // Unlike const flags, function declarations can be reassigned. Trust
  // simple helpers only when all references are direct calls.
  if (helpers.size) {
    walkJavaScriptAst(program, (node, parent) => {
      if (
        node.type !== 'Identifier' ||
        parent?.id === node ||
        parent?.callee === node ||
        (!parent?.computed &&
          (parent?.property === node ||
            (parent?.key === node && !parent.shorthand)))
      ) {
        return;
      }
      helpers.delete(moduleName(node));
    });
  }

  /**
   * @param {AstNode} test - Branch condition.
   * @returns {boolean | undefined} - Known truthiness, without evaluating app code.
   */
  function truthiness(test) {
    if (isGuard(test) || flags.has(moduleName(test))) return false;
    if (
      test.type === 'CallExpression' &&
      helpers.has(moduleName(test.callee))
    ) {
      return false;
    }
    if (test.type === 'UnaryExpression' && test.operator === '!') {
      const value = truthiness(test.argument);
      return value === undefined ? undefined : !value;
    }
    if (test.type === 'LogicalExpression' && test.operator !== '??') {
      const shortCircuit = test.operator === '||';
      if (
        truthiness(test.left) === shortCircuit ||
        truthiness(test.right) === shortCircuit
      ) {
        return shortCircuit;
      }
    }
  }
  return { truthiness, isEntryPath, isEntryUrlCall };
}

/**
 * Wharfie imports this module to call main and again to run its activities.
 * Refuse startup code that could repeat the CLI or break the package.
 * This does not prove that the module or its imports have no side effects.
 * @param {import('@babel/types').Program} program - Parsed entry module.
 * @param {boolean} nativeFilename - Whether __filename is unshadowed.
 */
function assertStartup(program, nativeFilename) {
  const { truthiness, isEntryPath, isEntryUrlCall } = startupConditions(
    program,
    nativeFilename,
  );

  /**
   * @param {AstNode} node - Code evaluated during import.
   * @param {boolean} guarded - Whether a module identity check controls it.
   * @param {boolean} topLevel - Whether await would suspend the module.
   * @param {boolean} [hasEntryPath] - Whether argv[1] was checked first.
   */
  function visit(node, guarded, topLevel, hasEntryPath = false) {
    if (FUNCTION_NODE_TYPES.has(node.type)) return;
    if (
      topLevel &&
      (node.type === 'AwaitExpression' ||
        (node.type === 'ForOfStatement' && node.await))
    ) {
      throw new Error(
        'app package cannot bundle the top-level await in --entry. Move it into main or a separate launcher. A guarded startup call does not need await: if (import.meta.main) main();',
      );
    }
    if (
      node.type === 'CallExpression' ||
      node.type === 'OptionalCallExpression' ||
      node.type === 'NewExpression'
    ) {
      const { callee } = node;
      const name = callee.name ?? callee.property?.name;
      if (callee.type === 'Identifier' && name === 'main' && !guarded) {
        throw new Error(
          'Importing --entry could call main, so a packaged app or worker could run the CLI an extra time. Move the call to a separate launcher or guard it: if (import.meta.main) main();',
        );
      }
      if (!guarded && !hasEntryPath && isEntryUrlCall(node)) {
        throw new Error(
          'A packaged worker can have no process.argv[1]. Check it before calling pathToFileURL or use if (import.meta.main) main();',
        );
      }
      if (
        !guarded &&
        (name === 'fileURLToPath' || name === 'URL') &&
        node.arguments.some(
          (/** @type {AstNode} */ argument) =>
            isMetaAccess(argument) &&
            (argument.computed || argument.property.name === 'url'),
        )
      ) {
        throw new Error(
          'Importing --entry converts import.meta.url to a file location, which fails in a packaged executable. For a startup guard use if (import.meta.main) main(); and load JSON with a static import.',
        );
      }
      // An immediately invoked function also runs during import.
      if (FUNCTION_NODE_TYPES.has(callee.type)) {
        visit(callee.body, guarded, false, hasEntryPath);
      }
    }

    /** @type {AstNode | undefined} */
    let skipped;
    /** @type {AstNode | undefined} */
    let withEntryPath;
    if (node.type === 'LogicalExpression' && node.operator !== '??') {
      if (node.operator === '&&' && isEntryPath(node.left)) {
        withEntryPath = node.right;
      }
      if (truthiness(node.left) === (node.operator === '||')) {
        skipped = node.right;
      }
    }
    if (node.type === 'IfStatement' || node.type === 'ConditionalExpression') {
      if (isEntryPath(node.test)) withEntryPath = node.consequent;
      const value = truthiness(node.test);
      if (value !== undefined) {
        skipped = value ? node.alternate : node.consequent;
      }
    }
    forEachJavaScriptAstChild(node, (child) =>
      visit(
        child,
        guarded || child === skipped,
        topLevel,
        hasEntryPath || child === withEntryPath,
      ),
    );
  }

  visit(program, false, true);
}

/**
 * Without prepared inputs, packaging can lock npm packages for activities but
 * not for the CLI module.
 * Match declared dependencies so an import alias is never mistaken for one.
 * @param {import('@babel/types').Program} program - Parsed entry module.
 * @param {Record<string, any>} metadata - Parsed package.json.
 */
function assertNoPackageImports(program, metadata) {
  for (const node of program.body) {
    if (
      node.type !== 'ImportDeclaration' &&
      node.type !== 'ExportNamedDeclaration' &&
      node.type !== 'ExportAllDeclaration'
    ) {
      continue;
    }
    const specifier = node.source?.value;
    if (
      !specifier ||
      isBuiltin(specifier) ||
      specifier === '@wharfie/wharfie/app'
    ) {
      continue;
    }
    const name = /^(?:@[\w.-]+\/)?[\w.-]+/u.exec(specifier)?.[0];
    if (
      name &&
      [
        'dependencies',
        'devDependencies',
        'optionalDependencies',
        'peerDependencies',
      ].some((key) => Object.hasOwn(metadata[key] ?? {}, name))
    ) {
      throw new Error(
        `--entry imports the npm package ${name}, which app package cannot include by itself. Declare it in wharfie.inputs.json and run app prepare-inputs, or use an --entry that needs only local files and Node built-ins.`,
      );
    }
  }
}

/**
 * Create the manifest exclusively. A failed write must not leave a partial
 * file that the next attempt would refuse to replace.
 * @param {string} file - Manifest path.
 * @param {string} source - Complete manifest source.
 */
async function createManifest(file, source) {
  let handle;
  try {
    handle = await fs.open(file, 'wx');
    await handle.writeFile(source);
    await handle.close();
  } catch (error) {
    if (
      !handle &&
      error &&
      typeof error === 'object' &&
      'code' in error &&
      error.code === 'EEXIST'
    ) {
      throw new Error(
        'wharfie.app.js already exists. Use --print to review a proposed manifest and merge changes by hand.',
      );
    }
    let remaining = '';
    if (handle) {
      await handle.close().catch(() => {});
      await fs.rm(file, { force: true }).catch(() => {
        remaining = ' Delete the incomplete wharfie.app.js before retrying.';
      });
    }
    throw new Error(
      `Could not create wharfie.app.js. Check directory permissions and free space, or use --print.${remaining}`,
    );
  }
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
  const { program, nativeFilename } = await parseEntry(dir, file);
  const names = functionExports(program);
  if (!names.has('main')) {
    throw new Error(
      'Point --entry at an import-safe module with export function main(argv = process.argv) or a main arrow function exported as a const. Keep startup calls in a separate launcher.',
    );
  }
  assertStartup(program, nativeFilename);
  assertNoPackageImports(program, metadata);

  const main = `./${file}`;
  const task = options.durable;
  // A parsed function name is already a safe JavaScript identifier.
  if (
    task !== undefined &&
    (task === 'main' ||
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
    await createManifest(path.join(dir, 'wharfie.app.js'), source);
  }
  return { id, main, source };
}

import path from 'node:path';

import {
  auditPortableJavaScriptText,
  forEachJavaScriptAstChild,
  indexJavaScriptScopes,
  resolveJavaScriptBinding,
  walkJavaScriptAst,
} from '../revision/compile-application-revision.js';

/** @typedef {Record<string, any>} AstNode */

/**
 * @param {AstNode | undefined} node - Candidate expression.
 * @returns {string | undefined} - Statically known text.
 */
function literal(node) {
  if (node?.type === 'StringLiteral') return node.value;
  if (node?.type === 'TemplateLiteral' && !node.expressions.length) {
    return node.quasis[0].value.cooked;
  }
  return undefined;
}

/**
 * @param {AstNode | undefined} node - Candidate member of import.meta.
 * @returns {string | undefined} - Property name.
 */
function metaProperty(node) {
  return node?.type === 'MemberExpression' &&
    !node.computed &&
    node.object.type === 'MetaProperty' &&
    node.object.meta.name === 'import'
    ? node.property.name
    : undefined;
}

/**
 * Recognize Node built-ins by lexical binding, not the spelling at the
 * call site. Only immutable imports and const require bindings qualify.
 * @param {AstNode} ast - Parsed application module.
 * @returns {{resolve: (node?: AstNode) => string | undefined, shadows: (node: AstNode, name: string) => boolean}} - Canonical built-ins and local bindings.
 */
function indexAssetBindings(ast) {
  const { scopeByNode } = indexJavaScriptScopes(ast);
  /** @type {WeakMap<object, string>} */
  const known = new WeakMap();
  /**
   * @param {AstNode} node - Reference site.
   * @param {string} [name] - Name to resolve at that site.
   * @returns {object | undefined} - Its binding.
   */
  function binding(node, name = node.name) {
    const scope = scopeByNode.get(node);
    return scope && resolveJavaScriptBinding(scope, name);
  }
  /**
   * @param {AstNode} node - Local name.
   * @param {string} name - Its built-in.
   */
  function mark(node, name) {
    const local = binding(node);
    if (local) known.set(local, name);
  }
  /**
   * @param {AstNode} source - Module specifier.
   * @returns {string | undefined} - Supported built-in.
   */
  function builtin(source) {
    const name = literal(source)?.replace(/^node:/u, '');
    if (name === 'fs/promises') return 'fs.promises';
    if (name && ['fs', 'path', 'url'].includes(name)) return name;
  }
  /**
   * @param {AstNode} [node] - Candidate reference.
   * @returns {string | undefined} - Proven origin.
   */
  function resolve(node) {
    if (node?.type === 'Identifier') {
      const local = binding(node);
      if (local) return known.get(local);
      if (node.name === 'URL') return 'url.URL';
      if (['__dirname', '__filename'].includes(node.name)) return node.name;
    }
    if (node?.type === 'MemberExpression' && !node.computed) {
      const base = resolve(node.object);
      if (base) return `${base}.${node.property.name}`;
    }
    if (
      node?.type === 'CallExpression' &&
      node.callee.name === 'require' &&
      !binding(node.callee) &&
      node.arguments.length === 1
    ) {
      return builtin(node.arguments[0]);
    }
  }
  walkJavaScriptAst(ast, (node) => {
    if (node.type === 'ImportDeclaration' && node.importKind !== 'type') {
      const source = builtin(node.source);
      if (!source) return;
      for (const item of node.specifiers) {
        if (item.importKind === 'type') continue;
        const key = item.imported?.name ?? item.imported?.value;
        mark(
          item.local,
          !key || key === 'default' ? source : `${source}.${key}`,
        );
      }
    }
    if (node.type !== 'VariableDeclaration' || node.kind !== 'const') return;
    for (const { id, init } of node.declarations) {
      if (init?.type !== 'CallExpression' || init.callee.name !== 'require')
        continue;
      const source = resolve(init);
      if (!source) continue;
      if (id.type === 'Identifier') mark(id, source);
      if (id.type === 'ObjectPattern') {
        for (const item of id.properties) {
          if (
            !item.computed &&
            item.key?.name &&
            item.value?.type === 'Identifier'
          )
            mark(item.value, `${source}.${item.key.name}`);
        }
      }
    }
  });
  /**
   * @param {AstNode} node - Initializer or dirname argument.
   * @returns {boolean} - Whether it denotes this module's filename.
   */
  function isModuleFile(node) {
    return (
      resolve(node) === '__filename' ||
      metaProperty(node) === 'filename' ||
      (node.type === 'CallExpression' &&
        node.arguments.length === 1 &&
        resolve(node.callee) === 'url.fileURLToPath' &&
        metaProperty(node.arguments[0]) === 'url')
    );
  }
  walkJavaScriptAst(ast, (node) => {
    if (node.type !== 'VariableDeclaration' || node.kind !== 'const') return;
    for (const { id, init } of node.declarations) {
      if (!init || !['__filename', '__dirname'].includes(id.name)) continue;
      if (
        id.name === '__filename'
          ? isModuleFile(init)
          : metaProperty(init) === 'dirname' ||
            (init.type === 'CallExpression' &&
              init.arguments.length === 1 &&
              resolve(init.callee) === 'path.dirname' &&
              isModuleFile(init.arguments[0]))
      ) {
        mark(id, id.name);
      }
    }
  });
  return { resolve, shadows: (node, name) => Boolean(binding(node, name)) };
}

/**
 * Resolve only the usual ways to name a file beside its own module.
 * @param {AstNode | undefined} node - Path argument.
 * @param {string} directory - Project-relative directory of the module.
 * @param {ReturnType<typeof indexAssetBindings>['resolve']} resolve - Lexical origins.
 * @returns {string | undefined} - Project-relative path, or undefined.
 */
function besideModule(node, directory, resolve) {
  /** @type {(string | undefined)[]} */
  let parts = [];
  if (
    node?.type === 'NewExpression' &&
    resolve(node.callee) === 'url.URL' &&
    node.arguments.length === 2 &&
    metaProperty(node.arguments[1]) === 'url'
  ) {
    parts = [literal(node.arguments[0])];
  } else if (
    node?.type === 'CallExpression' &&
    resolve(node.callee) === 'url.fileURLToPath' &&
    node.arguments.length === 1
  ) {
    const [url] = node.arguments;
    return url?.type === 'NewExpression'
      ? besideModule(url, directory, resolve)
      : undefined;
  } else if (
    node?.type === 'CallExpression' &&
    ['path.join', 'path.resolve'].includes(resolve(node.callee) ?? '')
  ) {
    const [base, ...names] = node.arguments;
    if (resolve(base) === '__dirname' || metaProperty(base) === 'dirname') {
      parts = names.map(literal);
    }
  }
  return parts.length &&
    parts.every((part) => part !== undefined && !/^\/|[:%?#\\]/u.test(part))
    ? path.posix.join(directory, .../** @type {string[]} */ (parts))
    : undefined;
}

/**
 * @param {AstNode[]} args - Read arguments after the path.
 * @returns {'utf8' | 'buffer' | undefined} - Supported result type.
 */
function resultType(args) {
  if (args.length === 0) return 'buffer';
  if (args.length > 1) return undefined;
  const [options] = args;
  const encoding =
    options.type === 'ObjectExpression' &&
    options.properties.length === 1 &&
    !options.properties[0].computed &&
    options.properties[0].key?.name === 'encoding'
      ? options.properties[0].value
      : options;
  return ['utf8', 'utf-8'].includes(literal(encoding) ?? '')
    ? 'utf8'
    : undefined;
}

/**
 * Audit one module and replace reads of declared assets with bundled bytes.
 * A packaged module has no source directory, so any other use of its own
 * location would fail, or read an unrelated file, only after installation.
 * @param {string} text - Exact module text.
 * @param {string} file - Logical path reported in errors.
 * @param {(asset: string) => string | undefined} [embed] - Module specifier for a project-relative asset. Omitted for dependencies.
 * @param {Set<string>} [esmFiles] - Collect modules with ES value exports for CLI receiver selection.
 * @returns {string} - Text to bundle.
 */
export function portableSource(text, file, embed, esmFiles) {
  const ast = auditPortableJavaScriptText(text, file, true);
  const bindings = embed ? indexAssetBindings(ast) : undefined;
  const resolve = bindings?.resolve;
  const directory = path.posix.dirname(file);
  /** @type {{start: number, end: number, text: string}[]} */
  const edits = [];

  /**
   * @param {AstNode} node - Offending expression.
   * @param {string} problem - Public explanation.
   * @returns {never} - Always throws.
   */
  function refuse(node, problem) {
    throw new Error(`${file}:${node.loc?.start.line ?? 1} ${problem}`);
  }

  /**
   * @param {AstNode} node - Current node.
   * @param {AstNode[]} ancestors - Enclosing nodes, nearest first.
   */
  function visit(node, ancestors) {
    const [parent, grandparent] = ancestors;
    if (
      esmFiles &&
      parent?.type === 'Program' &&
      node.type.startsWith('Export') &&
      node.exportKind !== 'type' &&
      (node.type !== 'ExportNamedDeclaration' ||
        (node.declaration &&
          !node.declaration.declare &&
          node.declaration.type !== 'TSDeclareFunction') ||
        node.specifiers.some(
          (/** @type {AstNode} */ item) => item.exportKind !== 'type',
        ))
    ) {
      esmFiles.add(file);
    }
    if (
      resolve &&
      node.type === 'VariableDeclarator' &&
      node.init &&
      ['__dirname', '__filename'].includes(node.id.name) &&
      resolve(node.id) === node.id.name
    ) {
      // Uses in this module are checked below. Another module could read an
      // exported binding through a namespace, where the use has no such check.
      if (grandparent?.type === 'ExportNamedDeclaration') {
        refuse(
          node,
          `exports ${node.id.name}, but a packaged app has no source directory. Keep it private to this module, and export a function that reads the declared asset instead.`,
        );
      }
      edits.push({ start: node.init.start, end: node.init.end, text: '""' });
      return;
    }
    const reader = node.type === 'CallExpression' && resolve?.(node.callee);
    if (
      embed &&
      resolve &&
      (reader === 'fs.readFileSync' || reader === 'fs.promises.readFile')
    ) {
      const asset = besideModule(node.arguments[0], directory, resolve);
      if (asset !== undefined) {
        const specifier = embed(asset);
        if (!specifier) {
          refuse(node, `reads ${asset}. Add that file to assets.`);
        }
        const type = resultType(node.arguments.slice(1));
        if (!type) {
          refuse(
            node,
            `reads ${asset} with unsupported options. Use 'utf8' or no encoding.`,
          );
        }
        if (
          bindings?.shadows(node, 'require') ||
          (type === 'buffer' && bindings?.shadows(node, 'Buffer')) ||
          (reader === 'fs.promises.readFile' &&
            bindings?.shadows(node, 'Promise'))
        ) {
          refuse(
            node,
            'shadows a built-in needed to read an embedded asset. Rename the local binding.',
          );
        }
        const bytes = `require(${JSON.stringify(specifier)})`;
        const value =
          type === 'utf8'
            ? `${bytes}.toString("utf8")`
            : `Buffer.from(${bytes})`;
        edits.push({
          start: node.start,
          end: node.end,
          text:
            reader === 'fs.promises.readFile'
              ? `Promise.resolve(${value})`
              : value,
        });
        return;
      }
    }

    let location;
    if (node.type === 'MetaProperty' && node.meta.name === 'import') {
      const property = metaProperty(parent);
      const comparesUrl =
        property === 'url' &&
        grandparent?.type === 'BinaryExpression' &&
        /^[!=]==?$/u.test(grandparent.operator);
      // Both guards against starting a CLI on import stay false when bundled.
      if (property !== 'main' && !comparesUrl) {
        location = `import.meta${property ? `.${property}` : ''}`;
      }
    } else if (
      node.type === 'Identifier' &&
      ['__dirname', '__filename'].includes(node.name) &&
      !(parent?.type === 'VariableDeclarator' && parent.id === node) &&
      !(
        ['MemberExpression', 'OptionalMemberExpression'].includes(
          parent?.type,
        ) &&
        !parent.computed &&
        parent.property === node
      ) &&
      !(
        parent?.type === 'ObjectProperty' &&
        !parent.computed &&
        parent.key === node &&
        parent.value !== node
      )
    ) {
      location = node.name;
    }
    if (location) {
      // Comparing this module's path with argv is a common way to start a CLI.
      const guard = /^import\.meta\.(?:url|filename)$/u.test(location)
        ? ' To start a CLI only when it runs directly, use if (import.meta.main) main();'
        : '';
      refuse(
        node,
        embed
          ? `uses ${location}, but a packaged app has no source directory. To read a declared asset, use readFileSync(new URL('./name', import.meta.url), 'utf8').${guard}`
          : `uses ${location} to find its own files, which bundling cannot keep.`,
      );
    }
    forEachJavaScriptAstChild(node, (child) =>
      visit(child, [node, ...ancestors.slice(0, 1)]),
    );
  }

  visit(ast, []);
  let output = text;
  for (const edit of edits.sort((left, right) => right.start - left.start)) {
    output = output.slice(0, edit.start) + edit.text + output.slice(edit.end);
  }
  return output;
}

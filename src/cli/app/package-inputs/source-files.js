import path from 'node:path';

import {
  auditPortableJavaScriptText,
  forEachJavaScriptAstChild,
} from '../compile-application-revision.js';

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
    node.object.type === 'MetaProperty'
    ? node.property.name
    : undefined;
}

/**
 * @param {AstNode | undefined} node - Candidate call.
 * @returns {string | undefined} - Last name of the called function, so both
 *   readFileSync(...) and fs.readFileSync(...) match.
 */
function calledName(node) {
  if (node?.type !== 'CallExpression') return undefined;
  const { callee } = node;
  if (callee.type === 'Identifier') return callee.name;
  return callee.type === 'MemberExpression' && !callee.computed
    ? callee.property.name
    : undefined;
}

/**
 * Resolve only the usual ways to name a file beside its own module.
 * @param {AstNode | undefined} node - Path argument.
 * @param {string} directory - Project-relative directory of the module.
 * @returns {string | undefined} - Project-relative path, or undefined.
 */
function besideModule(node, directory) {
  /** @type {(string | undefined)[]} */
  let parts = [];
  if (
    node?.type === 'NewExpression' &&
    node.callee.name === 'URL' &&
    node.arguments.length === 2 &&
    metaProperty(node.arguments[1]) === 'url'
  ) {
    parts = [literal(node.arguments[0])];
  } else if (calledName(node) === 'fileURLToPath') {
    const [url] = node?.arguments ?? [];
    return url?.type === 'NewExpression'
      ? besideModule(url, directory)
      : undefined;
  } else if (['join', 'resolve'].includes(calledName(node) ?? '')) {
    const [base, ...names] = node?.arguments ?? [];
    if (base?.name === '__dirname' || metaProperty(base) === 'dirname') {
      parts = names.map(literal);
    }
  }
  return parts.length &&
    parts.every((part) => part !== undefined && !/^\/|[:%?#\\]/u.test(part))
    ? path.posix.join(directory, .../** @type {string[]} */ (parts))
    : undefined;
}

/**
 * Recognize how ES modules recreate the CommonJS path variables. Uses of the
 * variables are checked like the originals.
 * @param {AstNode} node - Candidate declaration.
 * @returns {boolean} - Whether its initializer only locates this module.
 */
function recreatesModulePath(node) {
  if (node.type !== 'VariableDeclarator') return false;
  /**
   * @param {AstNode | undefined} value - Candidate expression.
   * @returns {boolean} - Whether it is this module's file path.
   */
  const isFile = (value) =>
    value?.name === '__filename' ||
    metaProperty(value) === 'filename' ||
    (calledName(value) === 'fileURLToPath' &&
      metaProperty(value?.arguments[0]) === 'url');
  return (
    (node.id.name === '__filename' && isFile(node.init)) ||
    (node.id.name === '__dirname' &&
      (metaProperty(node.init) === 'dirname' ||
        (calledName(node.init) === 'dirname' &&
          isFile(node.init.arguments[0]))))
  );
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
 * @returns {string} - Text to bundle.
 */
export function portableSource(text, file, embed) {
  const ast = auditPortableJavaScriptText(text, file, true);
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
    if (embed && recreatesModulePath(node)) {
      edits.push({ start: node.init.start, end: node.init.end, text: '""' });
      return;
    }
    const reader = calledName(node);
    if (embed && (reader === 'readFileSync' || reader === 'readFile')) {
      const asset = besideModule(node.arguments[0], directory);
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
        const bytes = `require(${JSON.stringify(specifier)})`;
        const value =
          type === 'utf8'
            ? `${bytes}.toString("utf8")`
            : `Buffer.from(${bytes})`;
        edits.push({
          start: node.start,
          end: node.end,
          text: reader === 'readFile' ? `Promise.resolve(${value})` : value,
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

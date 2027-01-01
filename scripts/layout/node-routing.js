import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

// Paths require an explanation; they cannot prove what the patch does.
const frozen =
  /^src\/(?:ledger|application-state|storage|service|execution|operator\/operations)\//u;
// Developer argv/stdio and pre-admission mapping, not attempt settlement.
const transport = 'src/execution/activities/native-cli.js';
const shared = /^(?:src\/|bin\/|packages\/|package(?:-lock)?\.json$)/u;
const nodeSource =
  /^(?!(?:test|scripts|docs|conformance)\/).+\.(?:[cm][jt]s|[jt]sx?)$/u;
const controls = new Set([
  'scripts/layout/node-routing.js',
  'test/scripts/node-routing.test.js',
  'docs/agents/node-review.md',
  '.github/workflows/portable-contract.yml',
]);
const placeholder = /^(?:(?:none|n\/a|tbd|todo|fixme)\b|-+$|<.*>$)/iu;

/**
 * Require plain, flush-left declarations. Fail on ambiguous examples rather
 * than accepting a template hidden in a comment or a Markdown code block.
 * @param {string} body - Untrusted PR text.
 * @returns {Map<string,string>} Visible fields.
 */
function declarations(body) {
  const fields = new Map();
  let fence = '';
  let hidden = '';
  for (const line of body.split(/\r\n?|\n/u)) {
    const field = /^Node-([\w-]+):[ \t]*(.*)$/iu.exec(line.trim());
    if (field) {
      if (
        fence ||
        hidden ||
        /^\s|<!--|<[/!]?[a-z]/iu.test(line) ||
        /\bNode-[\w-]+:/iu.test(field[2])
      )
        throw new Error('Use visible Node fields outside comments and code.');
      const key = field[1].toLowerCase();
      if (fields.has(key)) throw new Error('Duplicate Node routing field.');
      fields.set(key, field[2].trim());
      continue;
    }
    const marker = /^ {0,3}(`{3,}|~{3,})/u.exec(line)?.[1];
    if (fence) {
      if (marker?.startsWith(fence) && line.trim() === marker) fence = '';
    } else if (marker && !hidden) fence = marker;
    else {
      for (const [tag, open] of line
        .toLowerCase()
        .matchAll(/<!--|-->|<(pre|code|details)\b[^>]*>|<\/\w+>/gu)) {
        if (hidden === tag) hidden = '';
        else if (!hidden && tag === '<!--') hidden = '-->';
        else if (!hidden && open) hidden = `</${open}>`;
      }
    }
  }
  return fields;
}

const registration = /^(?:test|it|describe)$/u;
const focused = /^(?:fit|fdescribe)$/u;

/**
 * @param {ts.PropertyAccessExpression | ts.ElementAccessExpression} node - Member access.
 * @returns {string} Literal member name, if known.
 */
function member(node) {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  const key = node.argumentExpression;
  return ts.isStringLiteralLike(key) ? key.text : '';
}

/**
 * @param {string} base - Resolved Jest name or namespace.
 * @param {string} key - Literal property accessed or destructured.
 * @returns {string} Origin of the selected member.
 */
function selection(base, key) {
  if (base === '*') return key;
  if (focused.test(base)) return base;
  if (!registration.test(base)) return '';
  return key === 'only' ? 'fit' : base;
}

/**
 * Resolve lexical shadowing using only this blob. No project files, ambient
 * declarations or dependencies participate in checking a PR's evidence.
 * @param {ts.SourceFile} source - Candidate suite.
 * @returns {(name:ts.Identifier) => boolean} Global or direct Jest import.
 */
function jestRegistration(source) {
  const options = { allowJs: true, noLib: true, noResolve: true, types: [] };
  const program = ts.createProgram([source.fileName], options, {
    ...ts.createCompilerHost(options),
    getSourceFile: (file) => (file === source.fileName ? source : undefined),
    fileExists: (file) => file === source.fileName,
    readFile: () => undefined,
    directoryExists: () => false,
  });
  const checker = program.getTypeChecker();

  /**
   * In JS the checker can synthesize a declaration from the assignment
   * itself. Only a real lexical binding makes a write local.
   * @param {ts.Identifier} name - Reference to check.
   * @returns {boolean} Bound independently of the assignment.
   */
  function local(name) {
    const declarations = checker.getSymbolAtLocation(name)?.declarations;
    return !!declarations?.some(
      (d) =>
        ts.isParameter(d) ||
        ts.isVariableDeclaration(d) ||
        ts.isBindingElement(d) ||
        ts.isFunctionDeclaration(d) ||
        ts.isClassDeclaration(d) ||
        ts.isImportSpecifier(d) ||
        ts.isNamespaceImport(d) ||
        ts.isImportClause(d),
    );
  }

  /**
   * Follow simple aliases for focus detection only. A local alias still
   * cannot be cited as a direct Jest registration.
   * @param {ts.Node} node - Callee or reference.
   * @param {Set<ts.Node>} [seen] - Break cycles between local aliases.
   * @returns {string} Jest name, namespace, or empty for unrelated bindings.
   */
  function origin(node, seen = new Set()) {
    if (seen.has(node)) return '';
    seen.add(node);
    if (ts.isParenthesizedExpression(node))
      return origin(node.expression, seen);
    if (
      ts.isPropertyAccessExpression(node) ||
      ts.isElementAccessExpression(node)
    )
      return selection(origin(node.expression, seen), member(node));
    if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
      const declaration = node.parent.parent;
      const from = ts.isBindingElement(declaration)
        ? declaration
        : ts.isVariableDeclaration(declaration) && declaration.initializer;
      if (!from || node.dotDotDotToken) return '';
      const key = node.propertyName ?? node.name;
      if (
        ts.isComputedPropertyName(key) &&
        ts.isStringLiteralLike(key.expression)
      )
        return selection(origin(from, seen), key.expression.text);
      if (ts.isIdentifier(key) || ts.isStringLiteralLike(key))
        return selection(origin(from, seen), key.text);
      return '';
    }
    if (!ts.isIdentifier(node)) return '';
    const binding = checker.getSymbolAtLocation(node)?.declarations?.[0];
    if (!binding || !local(node))
      return /^(?:global|globalThis)$/u.test(node.text) ? '*' : node.text;
    if (ts.isVariableDeclaration(binding) && binding.initializer)
      return origin(binding.initializer, seen);
    if (ts.isBindingElement(binding)) return origin(binding, seen);
    if (ts.isImportSpecifier(binding) || ts.isNamespaceImport(binding)) {
      const clause = ts.isImportSpecifier(binding)
        ? binding.parent.parent
        : binding.parent;
      const from = clause.parent.moduleSpecifier;
      if (ts.isStringLiteral(from) && from.text === '@jest/globals')
        return ts.isImportSpecifier(binding)
          ? (binding.propertyName ?? binding.name).text
          : '*';
    }
    return '';
  }

  /**
   * Walk write targets, never the keys or default values in a pattern.
   * @param {ts.Node} node - Left-hand side.
   * @returns {boolean} Writes a global Jest registration.
   */
  function writes(node) {
    if (ts.isIdentifier(node))
      return registration.test(node.text) && !local(node);
    if (
      ts.isPropertyAccessExpression(node) ||
      ts.isElementAccessExpression(node)
    )
      return origin(node.expression) === '*' && registration.test(member(node));
    if (ts.isArrayLiteralExpression(node)) return node.elements.some(writes);
    if (ts.isObjectLiteralExpression(node)) return node.properties.some(writes);
    if (ts.isPropertyAssignment(node)) return writes(node.initializer);
    if (ts.isShorthandPropertyAssignment(node))
      return (
        registration.test(node.name.text) &&
        !checker.getShorthandAssignmentValueSymbol(node)
      );
    if (ts.isBinaryExpression(node)) return writes(node.left);
    if (
      ts.isParenthesizedExpression(node) ||
      ts.isSpreadElement(node) ||
      ts.isSpreadAssignment(node)
    )
      return writes(node.expression);
    return false;
  }

  // A focused registration anywhere, including describe.each suites, can
  // suppress an otherwise valid case. Check the whole candidate file.
  /** @param {ts.Node} node - Candidate suite syntax. */
  function check(node) {
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      node.operatorToken.kind <= ts.SyntaxKind.LastAssignment &&
      writes(node.left)
    )
      throw new Error('Do not reassign Jest registrations in a regression.');
    const target = ts.isTaggedTemplateExpression(node)
      ? node.tag
      : ts.isCallExpression(node)
        ? node.expression
        : node;
    if (
      (target !== node ||
        ts.isPropertyAccessExpression(node) ||
        ts.isElementAccessExpression(node) ||
        ts.isBindingElement(node)) &&
      focused.test(origin(target))
    )
      throw new Error('Remove focused tests before citing a regression.');
    ts.forEachChild(node, check);
  }
  check(source);
  return (name) => {
    const declarations = checker.getSymbolAtLocation(name)?.declarations;
    if (!declarations) return true;
    const [binding] = declarations;
    if (
      declarations.length !== 1 ||
      !ts.isImportSpecifier(binding) ||
      binding.propertyName
    )
      return false;
    const from = binding.parent.parent.parent.moduleSpecifier;
    return ts.isStringLiteral(from) && from.text === '@jest/globals';
  };
}

/**
 * Ignore comments and formatting, not spaces in strings, templates or regexes.
 * @param {ts.Node} body - Test body.
 * @param {ts.SourceFile} source - Containing file.
 * @returns {string} Unambiguous token sequence.
 */
function bodyKey(body, source) {
  /** @type {string[]} */
  const tokens = [];
  /** @param {ts.Node} node - Syntax subtree. */
  function collect(node) {
    if (ts.isJSDoc(node)) return;
    if (ts.isToken(node)) {
      tokens.push(node.getText(source));
      return;
    }
    const children = node.getChildren(source);
    // Reflow can add a final list comma. Preserve elisions like [item,,].
    const last = children.length - 1;
    if (
      node.kind === ts.SyntaxKind.SyntaxList &&
      last > 0 &&
      children[last].kind === ts.SyntaxKind.CommaToken &&
      !ts.isOmittedExpression(children[last - 1])
    )
      children.slice(0, last).forEach(collect);
    else children.forEach(collect);
  }
  collect(body);
  return JSON.stringify(tokens);
}

/**
 * At the merge base, look for moved callbacks even inside parameterized,
 * conditional or skipped suites. Only plain registrations count at the head.
 * @param {string} text - Committed Jest source.
 * @param {boolean} [candidate] - Check focus in the new suite.
 * @returns {{title:string, body:string}[]} Literal cases with executable calls.
 */
function cases(text, candidate = false) {
  const source = ts.createSourceFile(
    '/test.js',
    text,
    ts.ScriptTarget.Latest,
    true,
  );
  const registered = candidate ? jestRegistration(source) : undefined;
  /** @type {{title:string, body:string}[]} */
  const found = [];
  /**
   * @param {ts.Node} node - Callback syntax.
   * @returns {boolean} Contains a call outside nested declarations.
   */
  function calls(node) {
    return (
      ts.isCallExpression(node) ||
      (!ts.isFunctionLike(node) && !!ts.forEachChild(node, calls))
    );
  }
  /** @param {ts.Node} node - Suite syntax. */
  function visit(node) {
    if (!candidate) {
      ts.forEachChild(node, visit);
      if (!ts.isCallExpression(node)) return;
      // Suites also register cases through aliases and conditional callees
      // such as (isRoot ? test.skip : test). Changing how an existing
      // callback is registered is not new evidence. Compare its body even
      // when we cannot resolve the callee statically.
      let fn = node.arguments[1];
      while (fn && ts.isParenthesizedExpression(fn)) fn = fn.expression;
      if (!fn || !(ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)))
        return;
      found.push({ title: '', body: bodyKey(fn.body, source) });
      return;
    }
    if (
      ts.isSourceFile(node) ||
      ts.isBlock(node) ||
      ts.isExpressionStatement(node)
    ) {
      ts.forEachChild(node, visit);
      return;
    }
    if (!ts.isCallExpression(node) || node.questionDotToken) return;
    if (!ts.isIdentifier(node.expression) || !registered?.(node.expression))
      return;
    const name = node.expression.text;
    const [title, fn] = node.arguments;
    if (!fn || !(ts.isArrowFunction(fn) || ts.isFunctionExpression(fn))) return;
    if (name === 'describe') visit(fn.body);
    else if (
      (name === 'test' || name === 'it') &&
      ts.isStringLiteralLike(title) &&
      calls(fn.body)
    ) {
      found.push({ title: title.text, body: bodyKey(fn.body, source) });
    }
  }
  visit(source);
  return found;
}

/**
 * Enforce the PR evidence contract, leaving semantic verification to review.
 * @param {string[]} paths - Both sides of renames, relative to the repo.
 * @param {string} body - Untrusted PR text (never executed or logged).
 * @param {(path:string)=>string|undefined} before - Merge-base blobs.
 * @param {(path:string)=>string|undefined} after - Head blobs.
 * @returns {string} Review route, or throw for missing or conflicting evidence.
 */
export function nodeRoute(paths, body, before, after) {
  const fields = declarations(body);
  const guard = paths.some((file) => controls.has(file));
  const product = paths.some((p) => shared.test(p) || nodeSource.test(p));
  if (!fields.size && !product && !guard) return 'outside Node review paths';

  /**
   * @param {string} key - PR field suffix.
   * @returns {string} Required value.
   */
  function requireField(key) {
    const name = key.toLowerCase();
    const value = fields.get(name);
    if (!value || placeholder.test(value))
      throw new Error(`Missing Node-${key}; see docs/agents/node-review.md.`);
    fields.delete(name);
    return value;
  }

  const route = requireField('Behavior');
  if (guard !== (route === 'guardrails') || (guard && product))
    throw new Error('Split routing edits; use Node-Behavior: guardrails.');
  if (!['maintenance', 'adapter-only', 'guardrails'].includes(route))
    throw new Error(
      'Route new orchestration to the contract and both engines.',
    );
  if (
    route === 'adapter-only' &&
    paths.some((file) => frozen.test(file) && file !== transport)
  )
    throw new Error('Frozen Node paths require maintenance evidence.');

  requireField('Reason');
  if (route !== 'maintenance') {
    requireField('Evidence');
  } else {
    requireField('Owner');
    requireField('Release');
    const guarantee = /^(PROJECT\.md|docs\/[\w./-]+\.md) :: (.+)$/u.exec(
      requireField('Guarantee'),
    );
    const quote = guarantee?.[2].trim().replace(/\s+/gu, ' ') ?? '';
    if (
      !guarantee ||
      placeholder.test(quote) ||
      quote.length < 20 ||
      (quote.match(/[\p{L}\p{N}]+/gu) ?? []).length < 4 ||
      !before(guarantee[1])?.replace(/\s+/gu, ' ').includes(quote)
    )
      throw new Error('Quote the pre-existing guarantee at the merge base.');
    const regression = /^(test\/[\w./-]+\.test\.js) :: (.+)$/u.exec(
      requireField('Regression'),
    );
    if (!regression || !paths.includes(regression[1]))
      throw new Error('Cite a changed regression test.');
    const [, file, title] = regression;
    const matches = cases(after(file) ?? '', true).filter(
      (entry) => entry.title === title,
    );
    const cited = matches[0]?.body;
    // --no-renames includes both the old and new suites, even for a split.
    if (
      matches.length !== 1 ||
      placeholder.test(title) ||
      paths.some(
        (path) =>
          /^test\/.+\.test\.js$/u.test(path) &&
          cases(before(path) ?? '').some((old) => old.body === cited),
      )
    )
      throw new Error('Name one changed, active literal Jest regression case.');
  }
  if (fields.size) throw new Error('Unexpected Node routing field.');
  return route;
}

/**
 * Read the actual PR range. No API pagination, path filters or rename hiding.
 * @param {string} eventPath - Runner-provided event file.
 * @returns {string} Route for the checked-out head.
 */
function review(eventPath) {
  const pr = JSON.parse(readFileSync(eventPath, 'utf8')).pull_request;
  /**
   * @param {...string} args - Fixed Git argv.
   * @returns {string} Git output.
   */
  const git = (...args) =>
    execFileSync('git', args, { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  const head = git('rev-parse', 'HEAD').trim();
  if (pr.head.sha !== head || !/^[a-f0-9]{40}$/u.test(pr.base.sha))
    throw new Error('Missing or stale PR range.');
  const base = git('merge-base', pr.base.sha, head).trim();
  const paths = git('diff', '--no-renames', '--name-only', '-z', base, head)
    .split('\0')
    .filter(Boolean);
  /**
   * @param {string} rev - Exact tree to consult, including deleted files.
   * @returns {(file:string)=>string|undefined} Blob reader.
   */
  function contents(rev) {
    const names = git('ls-tree', '-rz', '--name-only', rev);
    const files = new Set(names.split('\0'));
    return (p) => (files.has(p) ? git('show', `${rev}:${p}`) : undefined);
  }
  return nodeRoute(paths, pr.body ?? '', contents(base), contents(head));
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  if (!process.env.GITHUB_EVENT_PATH) throw new Error('PR event required.');
  console.log(`Node review: ${review(process.env.GITHUB_EVENT_PATH)}`);
}

import { isBuiltin } from 'node:module';
import path from 'node:path/posix';
import ts from 'typescript';

/** @typedef {(file: string, line: number, rule: string, target: string) => void} Report */
/** @typedef {{from: string, to: string, kind: string, line: number}} Edge */

const lmdbAdapter = 'src/storage/adapters/lmdb.js';

// Direct permissions, not a search through the transitive closure. In
// particular, neither of the two nested domains inherits from its parent.
const permissions = new Map([
  ['contracts', []],
  ['host', ['contracts']],
  ['storage', ['contracts', 'host']],
  ['packaging/bundle', ['contracts', 'host', 'storage']],
  ['ledger', ['contracts', 'host', 'storage']],
  ['application-state', ['contracts', 'host', 'storage', 'ledger']],
  ['execution', ['contracts', 'host', 'storage', 'ledger']],
  [
    'service',
    [
      'contracts',
      'host',
      'storage',
      'ledger',
      'application-state',
      'execution',
    ],
  ],
  ['deployment', ['contracts', 'host', 'ledger', 'service']],
  [
    'operator',
    [
      'contracts',
      'host',
      'storage',
      'ledger',
      'application-state',
      'execution',
      'service',
      'deployment',
    ],
  ],
  [
    'cli/packaged',
    [
      'contracts',
      'host',
      'application-state',
      'service',
      'deployment',
      'operator',
    ],
  ],
  [
    'packaging',
    [
      'contracts',
      'host',
      'storage',
      'packaging/bundle',
      'execution',
      'service',
      'deployment',
      'operator',
    ],
  ],
  ['cli', ['contracts', 'host', 'storage', 'operator', 'packaging']],
  ['public', ['contracts', 'host', 'execution', 'deployment']],
]);
export const roots = [...permissions.keys()].filter(
  (key) => key !== 'public' && !key.includes('/'),
);

const actor = 'src/packaging/builds/actor-system.js';
const functionBuilder = 'src/packaging/bundle/function-resource.js';
const seaBuilder = 'src/packaging/builds/sea-build.js';
const sourceLoaders = [
  'src/packaging/revision/load-app.js',
  'src/packaging/revision/compile-application-revision.js',
];

/**
 * @param {string} file - Git path.
 * @returns {string} Owner, including the two lower tiers.
 */
export function domain(file) {
  if (/^src\/(?:app|single-node-deployment)\.(?:js|d\.ts)$/u.test(file))
    return 'public';
  const [, root, child] = file.split('/');
  const nested = `${root}/${child}`;
  return permissions.has(nested) ? nested : root;
}

/**
 * @param {Edge} edge - A resolved local edge.
 * @returns {boolean} Whether this exact edge is allowed.
 */
function permitted({ from, to, kind }) {
  if (to === 'package.json') return true;
  if (!to.startsWith('src/')) return false;
  if (from === 'src/execution/app-runs.js' && to === functionBuilder)
    return true;
  if (from === actor && to === 'src/cli/packaged/index.js' && kind === 'import')
    return true;
  if (
    from === 'src/app.js' &&
    sourceLoaders.includes(to) &&
    kind === 'lazy-import'
  )
    return true;
  const owner = domain(from);
  return owner === domain(to) || !!permissions.get(owner)?.includes(domain(to));
}

// Existing type feedback, by edge (not whole files or components). None
// grants permission to add a runtime cycle or even another type back-edge.
const revision = 'src/packaging/revision/';
const resources = 'src/packaging/bundle/resources/';
const knownFeedback = [
  [resources, 'reconcilable', 'type', 'reconcilable'],
  [resources, 'typedefs', 'type', 'typedefs'],
  [resources, 'resource-scope', 'type', 'runtime-config'],
  [resources, 'runtime-config', 'type', 'resource-scope'],
  [revision, 'compile-application-revision', 'import', 'native-adapters'],
  [revision, 'compile-application-revision', 'type', 'native-inputs'],
  [revision, 'native-adapters', 'type', 'native-inputs'],
  [revision, 'native-inputs', 'import', 'compile-application-revision'],
  [
    'src/service/',
    'execution-ledger-store',
    'lazy-import',
    'local-resident-supervision',
  ],
  [
    'src/service/',
    'local-resident-supervision',
    'type',
    'execution-ledger-store',
  ],
].map(([dir, from, kind, to]) => `${dir}${from}.js ${kind} ${dir}${to}.js`);

/**
 * Find strongly connected components separately for eager, all loaded,
 * and all edges. A lazy or type edge must never mask an eager subcycle.
 * @param {Edge[]} edges - Product edges.
 * @param {Report} report - Failure sink.
 * @param {Report} note - Existing type feedback.
 */
function cycles(edges, report, note) {
  const reported = new Set();
  for (const tier of ['eager', 'lazy', 'type']) {
    /** @type {Map<string, Edge[]>} */
    const graph = new Map();
    for (const edge of edges) {
      if (tier !== 'type' && edge.kind === 'type') continue;
      if (tier === 'eager' && edge.kind.startsWith('lazy')) continue;
      const out = graph.get(edge.from) ?? [];
      out.push(edge);
      graph.set(edge.from, out);
    }
    /** @type {Map<string, number>} */
    const index = new Map();
    const active = new Set();
    /** @type {string[]} */
    const stack = [];
    /**
     * @param {string} file - Node to visit.
     * @returns {number} Low link.
     */
    function visit(file) {
      const id = index.size;
      index.set(file, id);
      active.add(file);
      stack.push(file);
      let low = id;
      for (const { to } of graph.get(file) ?? []) {
        const seen = index.get(to);
        if (seen === undefined) low = Math.min(low, visit(to));
        else if (active.has(to)) low = Math.min(low, seen);
      }
      if (low === id) {
        const component = new Set(stack.splice(stack.lastIndexOf(file)));
        for (const member of component) {
          active.delete(member);
          for (const edge of graph.get(member) ?? []) {
            const key = `${member} ${edge.kind} ${edge.to}`;
            if (!component.has(edge.to) || reported.has(key)) continue;
            reported.add(key);
            const sink =
              tier === 'type' && knownFeedback.includes(key) ? note : report;
            sink(
              member,
              edge.line,
              `${tier}-cycle`,
              `${edge.kind} → ${edge.to}`,
            );
          }
        }
      }
      return low;
    }
    for (const file of graph.keys()) if (!index.has(file)) visit(file);
  }
}

/**
 * Resolve types only against the case-sensitive Git inventory. In particular
 * TypeScript can resolve ./types.js to types.d.ts, but Node must not.
 * @param {Map<string,string>} files - Tracked paths and contents.
 * @returns {(file:string, name:string) => string | undefined} Local resolver.
 */
function typeResolver(files) {
  const options = {
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    allowJs: true,
    resolveJsonModule: true,
  };
  const cache = ts.createModuleResolutionCache('/', (key) => key, options);
  return (file, name) =>
    ts
      .resolveModuleName(
        name,
        `/${file}`,
        options,
        {
          fileExists: (key) => files.has(key.slice(1)),
          readFile: (key) => files.get(key.slice(1)),
          useCaseSensitiveFileNames: true,
        },
        cache,
        undefined,
        ts.ModuleKind.ESNext,
      )
      .resolvedModule?.resolvedFileName.slice(1);
}

const self = new Map([
  ['@wharfie/wharfie', 'src/cli/entry.js'],
  ['@wharfie/wharfie/app', 'src/app.js'],
  ['@wharfie/wharfie/single-node-deployment', 'src/single-node-deployment.js'],
  ['@wharfie/wharfie/package.json', 'package.json'],
]);

/**
 * @param {string} file - Tracked path.
 * @returns {boolean} Independent oracle.
 */
function oracle(file) {
  return (
    file.startsWith('conformance/') ||
    file === 'test/scripts/portable-contract.test.js'
  );
}

const oracleTools = new Set(['ajv', 'ajv/dist/2020.js', '@jest/globals']);

// Direct source dependencies, not mentions of a protocol or engine in data.
// Do not run an interpreter, compiler or package resolver on the checkout.
const privateModule =
  /^(?:src|sdk|engines?|scripts|packages|tests?|bin|experiments|quarantine|examples|wharfie(?:[-_][\w-]+)?)(?:[.:/]|$)/iu;

/**
 * Keep literal offsets but hide their contents and nested comments. A doc
 * string can contain brackets, quotes or even an entire example attribute.
 * @param {string} text - Rust source.
 * @returns {{code:string, strings:Map<number,string>}} Masked source and paths.
 */
function rustSyntax(text) {
  const strings = new Map();
  const tokens =
    /\/\/[^\n]*|\/\*|r(#{0,255})"([\s\S]*?)"\1|"((?:\\[\s\S]|[^"\\])*)"|'(?:\\(?:x[\da-fA-F]{2}|u\{[\da-fA-F_]+\}|.)|[^'\\\n])'/gu;
  const blocks = /\/\*|\*\//gu;
  const parts = [];
  let end = 0;
  for (let m; (m = tokens.exec(text)); ) {
    parts.push(text.slice(end, m.index));
    if (m[0] === '/*') {
      blocks.lastIndex = tokens.lastIndex;
      let depth = 1;
      while (depth) {
        const marker = blocks.exec(text);
        if (!marker) break;
        depth += marker[0] === '/*' ? 1 : -1;
      }
      tokens.lastIndex = depth ? text.length : blocks.lastIndex;
    }
    end = tokens.lastIndex;
    const value = m[2] ?? m[3];
    if (value !== undefined) {
      strings.set(m.index, value);
      parts.push('"');
    }
    parts.push(' '.repeat(end - m.index - Number(value !== undefined)));
  }
  parts.push(text.slice(end));
  return { code: parts.join(''), strings };
}

/**
 * Check conventional literal imports and native source inclusions. Standard
 * libraries and independent case modules need no production checkout.
 * @param {string} file - Oracle path.
 * @param {string} text - Tracked contents.
 * @param {Map<string,string>} files - Git inventory.
 * @param {Report} report - Failure sink.
 */
function checkPortableImports(file, text, files, report) {
  const dir = path.dirname(file);
  /**
   * @param {string} name - Literal module name or path.
   * @param {number} at - Source offset.
   * @param {boolean} [include] - Quoted local source inclusion.
   * @param {string[]} [members] - Possible Python namespace submodules.
   */
  function check(name, at, include = false, members = []) {
    if (name.startsWith('.') || include) {
      const local = path.join(dir, name);
      if (
        !path.isAbsolute(name) &&
        local.startsWith('conformance/') &&
        (!include || files.has(local) || file.endsWith('.toml'))
      )
        return;
    } else {
      const module = name.replaceAll('.', '/');
      const externalHelper =
        file.endsWith('.py') &&
        !module.startsWith('conformance/') &&
        [module, ...members.map((part) => `${module}/${part}`)].some(
          (p) => files.has(`${p}.py`) || files.has(`${p}/__init__.py`),
        );
      if (
        !path.isAbsolute(name) &&
        !privateModule.test(name) &&
        !/^github\.com\/wharfie\/(?!wharfie\/conformance\/)/iu.test(name) &&
        !externalHelper
      )
        return;
    }
    report(file, text.slice(0, at).split('\n').length, 'dependency', name);
  }
  if (file.endsWith('.py')) {
    // Keep offsets into the original source. A comment can contain ')' in
    // a parenthesized import, and a backslash can join two physical lines.
    const code = text.replace(
      /("""|'''|"|')(?:\\[\s\S]|(?!\1)[^\\])*\1|#[^\r\n]*|\\\r?\n/gu,
      (s) =>
        s.startsWith('\\') ? ' '.repeat(s.length) : s.replace(/[^\r\n]/g, ' '),
    );
    for (const m of code.matchAll(/\b(?:__import__|import_module)\s*\(/gu)) {
      const arg = text.slice(m.index + m[0].length);
      const name = /^\s*['"]([\w.]+)['"]/u.exec(arg)?.[1];
      if (name) check(name, m.index);
    }
    for (const m of code.matchAll(
      /(?:^|[;:])[ \t\f]*(?:from\b[ \t\f]*([\w. \t\f]+?)[ \t\f]+import\b[ \t\f]*(\([^)]*\)|[^;\n]+)|import[ \t\f]+([^;\n]+))/gmu,
    )) {
      const members = (m[2] ?? '')
        .replace(/[()]/gu, '')
        .split(',')
        .map((part) => part.trim().split(/\s/u)[0])
        .filter(Boolean);
      for (const part of (m[1] ?? m[3]).split(',')) {
        const name = part
          .trim()
          .replace(/\s*\.\s*/gu, '.')
          .split(/\s/u)[0];
        const dots = /^\.+/u.exec(name)?.[0].length ?? 0;
        const base = dots ? '../'.repeat(dots - 1) + './' : '';
        check(base + name.slice(dots), m.index, false, members);
      }
    }
  } else if (file.endsWith('.go') || file.endsWith('/go.mod')) {
    // A comment can contain a closing parenthesis or a quoted module name.
    // Mask it without moving diagnostics or changing literal strings.
    const code = text.replace(
      /"(?:\\.|[^"\\\n])*"|`[^`]*`|\/\/[^\n]*|\/\*[\s\S]*?\*\//gu,
      (s) => (s.startsWith('/') ? s.replace(/[^\n]/g, ' ') : s),
    );
    if (file.endsWith('.go')) {
      for (const m of code.matchAll(/\bimport\b\s*(\([^)]*\)|[^\n]+)/gu)) {
        for (const spec of m[0].matchAll(/["`]([^"`]+)["`]/gu))
          check(spec[1], m.index + spec.index);
      }
    } else {
      for (const m of code.matchAll(/\brequire\s+(\([^)]*\)|[^\n]+)/gu)) {
        for (const spec of m[1].matchAll(/^[ \t(]*["`]?([^\s()"`]+)/gmu))
          check(spec[1], m.index + m[0].indexOf(m[1]) + spec.index);
      }
      for (const m of code.matchAll(/=>\s+["`]?([^\s"`]+)/gu))
        check(m[1], m.index);
    }
  } else if (/\.(?:c|h|cc|cpp|hpp)$/u.test(file)) {
    for (const m of text.matchAll(/^\s*#\s*include\s*([<"])([^>"]+)/gmu))
      check(m[2], m.index, m[1] === '"');
  } else if (/\.(?:rs|blood)$/u.test(file)) {
    const rust = file.endsWith('.rs') ? rustSyntax(text) : undefined;
    const code = rust?.code ?? text;
    for (const m of code.matchAll(
      /\b(?:use|import|extern\s+crate)\s+(?:::)?["']?([\w./-]+)|\b(wharfie(?:[_-][\w-]+)?|engines|sdk)\s*::/gu,
    ))
      check(m[1] ?? m[2], m.index);
    if (rust) {
      // Inspect all cfg_attr alternatives, including nested token trees.
      let brackets = 0;
      for (const m of code.matchAll(
        /#\s*!?\s*\[|[[\]]|\bpath\s*=\s*"|\binclude(?:_str|_bytes)?\s*!\s*[({[]\s*"/gu,
      )) {
        const token = m[0];
        if (token.startsWith('#') || (brackets && token === '[')) brackets++;
        else if (brackets && token === ']') brackets--;
        else if (brackets || token.startsWith('include')) {
          // include_str!["..."] consumes its opener but not its closer.
          if (brackets && token.includes('[')) brackets++;
          const name = rust.strings.get(m.index + token.length - 1);
          if (name !== undefined) check(name, m.index, true);
        }
      }
    } else {
      for (const m of text.matchAll(
        /\binclude(?:_str|_bytes)?\s*!\s*[({[]\s*(?:r(#{0,255})"([^"]+)"\1|["']([^"']+)["'])/gu,
      ))
        check(m[2] ?? m[3], m.index, true);
      for (const attr of text.matchAll(/#\s*!?\s*\[[^\]]*\]/gu)) {
        for (const m of attr[0].matchAll(
          /\bpath\s*=\s*(?:r(#{0,255})"([^"]+)"\1|"([^"]+)")/gu,
        ))
          check(m[2] ?? m[3], attr.index + m.index, true);
      }
    }
  }
  if (file.endsWith('/Cargo.toml') || file.endsWith('/package.blood')) {
    for (const m of text.matchAll(/\bpath\s*[:=]\s*["']([^"']+)["']/gu))
      check(m[1], m.index, true);
    for (const m of text.matchAll(
      /(?:^\s*|\bpackage\s*=\s*["'])(wharfie[-_][\w-]+)/gmu,
    ))
      check(m[1], m.index);
    for (const m of text.matchAll(/\bc_sources\s*:\s*\[[^\]]*\]/gu)) {
      for (const spec of m[0].matchAll(/"([^"]+)"/gu))
        check(spec[1], m.index + spec.index, true);
    }
  }
}

/**
 * @param {Map<string,string>} files - Tracked files.
 * @param {Report} report - Failure sink.
 * @param {Report} [note] - Known cycle sink.
 * @returns {Edge[]} Resolved edges for the launcher checks.
 */
export function checkDependencies(files, report, note = () => {}) {
  const resolveType = typeResolver(files);
  /** @type {Edge[]} */
  const edges = [];
  for (const [from, text] of files) {
    if (!/\.(?:[cm][jt]s|[jt]sx?)$/u.test(from) && from !== 'bin/wharfie') {
      if (oracle(from)) checkPortableImports(from, text, files, report);
      continue;
    }
    const product = from.startsWith('src/');
    const storageClient = product || from.startsWith('quarantine/');
    const owner = domain(from);
    const source = ts.createSourceFile(
      from,
      text,
      {
        languageVersion: ts.ScriptTarget.Latest,
        jsDocParsingMode: ts.JSDocParsingMode.ParseNone,
      },
      true,
    );
    /** @type {(name:string, kind:string, line:number) => void} */
    const resolve = (name, kind, line) => {
      // Only the source loader and the verified SEA closure load native LMDB.
      // Ordinary storage clients must go through the resident-aware DB factory.
      if (
        storageClient &&
        kind !== 'type' &&
        /^lmdb(?:\/|$)/u.test(name) &&
        !(
          name === 'lmdb' &&
          [
            'src/host/lmdb-module.js',
            'src/host/core-runtime-dependencies.js',
          ].includes(from) &&
          (kind === 'lazy-require' || kind === 'lazy-resolve')
        )
      )
        report(from, line, 'lmdb-boundary', name);
      if (
        from === 'src/storage/lmdb-holder-lock.js' &&
        !['node:crypto', 'node:fs', 'node:path', 'node:url'].includes(name) &&
        !(name === 'node:sqlite' && kind === 'lazy-builtin')
      ) {
        report(from, line, 'holder-lock-import', name);
      }
      if (
        product &&
        name === '@wharfie/aws' &&
        kind !== 'type' &&
        (from !== 'src/host/aws-provider-module.js' || kind !== 'lazy-import')
      ) {
        report(from, line, 'provider-boundary', name);
      }
      if (
        product &&
        /^commander(?:\/|$)/u.test(name) &&
        !['operator', 'cli', 'cli/packaged'].includes(owner)
      ) {
        report(from, line, 'commander', name);
      }
      if (
        product &&
        owner === 'contracts' &&
        kind !== 'type' &&
        /^(?:node:)?(?:fs|sqlite|net|tls|http2?|https|dgram|child_process|worker_threads)(?:\/|$)/u.test(
          name,
        )
      ) {
        report(from, line, 'contract-io', name);
      }
      const entry = self.get(name);
      if (!entry && !/^(?:[./#]|file:)/u.test(name)) {
        if (oracle(from) && !isBuiltin(name) && !oracleTools.has(name))
          report(from, line, 'dependency', `${kind} → ${name}`);
        if (
          product &&
          /^(?:@wharfie\/wharfie\/|[a-z]+:|(?:src|test|quarantine|experiments|engines|conformance)\/)/iu.test(
            name,
          ) &&
          !name.startsWith('node:')
        ) {
          report(from, line, 'unclassified-module', name);
        }
        return;
      }
      let specifier = name;
      try {
        if (name.startsWith('file:')) specifier = new URL(name).pathname;
        specifier = decodeURIComponent(specifier.split(/[?#]/u)[0]);
      } catch {
        return report(from, line, 'invalid-path', name);
      }
      if (from === 'scripts/soak-controller/gate.mjs')
        specifier = specifier.replace(/^\/opt\/wharfie-soak\/harness\//u, '/');
      let to =
        entry ??
        path.normalize(
          path.isAbsolute(specifier)
            ? specifier.slice(1)
            : path.join(path.dirname(from), specifier),
        );
      if (kind === 'type') {
        const relative = path.relative(path.dirname(from), to);
        to = resolveType(from, `./${relative}`) ?? to;
      } else if (kind.endsWith('require') || kind.endsWith('resolve')) {
        to =
          ['', '.js', '.json', '/index.js']
            .map((ext) => to + ext)
            .find((file) => files.has(file)) ?? to;
      }
      if (oracle(from) && !to.startsWith('conformance/'))
        return report(from, line, 'dependency', `${kind} → ${to}`);
      if (
        !product &&
        kind.endsWith('url') &&
        !files.has(to) &&
        [...files.keys()].some((key) => key.startsWith(`${to}/`))
      )
        return;
      if (!files.has(to) || (kind !== 'type' && /\.d\.[cm]?ts$/u.test(to))) {
        return report(from, line, 'untracked-or-wrong-case', `${name} → ${to}`);
      }
      if (
        storageClient &&
        kind !== 'type' &&
        ((to === 'src/host/lmdb-module.js' && from !== lmdbAdapter) ||
          (to === 'src/host/core-runtime-dependencies.js' &&
            from !== 'src/host/lmdb-module.js') ||
          (to === lmdbAdapter &&
            (from !== 'src/storage/db.js' || kind !== 'lazy-import')))
      )
        report(from, line, 'lmdb-boundary', `${kind} → ${to}`);
      if (!product) {
        if (
          /^(?:bin\/|packages\/aws\/|wharfie\.app\.js$)/u.test(from) &&
          /^(?:test|quarantine|experiments|engines|conformance)\//u.test(to)
        )
          report(from, line, 'dependency', `${kind} → ${to}`);
        return;
      }
      const edge = { from, to, kind, line };
      if (!permitted(edge)) report(from, line, 'dependency', `${kind} → ${to}`);
      edges.push(edge);
    };
    inspect(source, files, resolve, report);
  }
  cycles(edges, report, note);
  return edges;
}

/**
 * Presence matters here: an accidentally removed lazy fallback or an alias
 * pointed at a different, otherwise legal dependency would pass direction alone.
 * @param {Edge[]} edges - Loaded modules and source-relative inputs.
 * @param {Report} report - Failure sink.
 */
export function checkLaunchers(edges, report) {
  const worker = 'src/execution/activities/worker.js';
  const runner = 'src/execution/activities/runner.worker.js';
  /** @type {[string,string,string,number?][]} */
  const expected = [
    [actor, 'import', 'src/cli/packaged/index.js'],
    [functionBuilder, 'lazy-url', 'src/contracts/activity-attempt.js'],
    [
      'src/packaging/builds/core-runtime-dependencies.js',
      'lazy-url',
      'src/packaging/builds/assets/core-lmdb.package-lock.json',
    ],
    [
      'src/packaging/inputs/bundle.js',
      'lazy-url',
      'src/host/package-input-helpers.js',
    ],
    // Original and reconstructed provider options each install a resolver.
    [
      'src/packaging/bundle/esbuild.js',
      'lazy-resolve',
      'src/host/aws-provider-module.js',
      2,
    ],
    [worker, 'import', runner],
    [worker, 'lazy-resolve', runner],
  ];
  for (const target of sourceLoaders)
    expected.push(['src/app.js', 'lazy-import', target]);
  for (const [file, kind, target, count = 1] of expected) {
    const actual = edges.filter(
      (edge) => edge.from === file && edge.kind === kind && edge.to === target,
    );
    if (actual.length !== count)
      report(
        file,
        actual[0]?.line ?? 1,
        'launcher',
        `${kind} → ${target} (expected ${count}, found ${actual.length})`,
      );
  }
}

/**
 * Index lexical bindings before looking at uses. An unknown binding (including
 * a parameter) shadows any outer constant. Never execute a module to resolve it.
 * @param {ts.SourceFile} source - Parsed module.
 * @returns {(node:ts.Identifier) => ts.Expression | undefined} Constant lookup.
 */
function constants(source) {
  /** @type {Map<ts.Node,Map<string,ts.Expression | undefined>>} */
  const scopes = new Map();
  /** @param {ts.Node} node - Syntax node. */
  function collect(node) {
    if (
      (ts.isVariableDeclaration(node) ||
        ts.isParameter(node) ||
        ts.isBindingElement(node)) &&
      ts.isIdentifier(node.name)
    ) {
      /** @type {ts.Node} */
      let scope = node.parent;
      while (
        !ts.isBlock(scope) &&
        !ts.isSourceFile(scope) &&
        !ts.isFunctionLike(scope) &&
        !ts.isCatchClause(scope)
      )
        scope = scope.parent;
      const bindings = scopes.get(scope) ?? new Map();
      const fixed =
        ts.isVariableDeclaration(node) &&
        node.parent.flags & ts.NodeFlags.Const;
      bindings.set(node.name.text, fixed ? node.initializer : undefined);
      scopes.set(scope, bindings);
    }
    ts.forEachChild(node, collect);
  }
  collect(source);
  return (node) => {
    for (let scope = node.parent; scope; scope = scope.parent) {
      const bindings = scopes.get(scope);
      if (bindings?.has(node.text)) return bindings.get(node.text);
    }
  };
}

/**
 * A small string evaluator for module paths. Unknown alternatives make the
 * entire expression unknown. Bound expansion of nested conditional joins.
 * @param {ts.SourceFile} source - Parsed file.
 * @param {ReturnType<typeof constants>} lookup - Lexical lookup.
 * @returns {(node?:ts.Expression,depth?:number) => string[]} All possible names.
 */
function paths(source, lookup) {
  const file = `/${source.fileName}`;
  const dir = path.dirname(file);
  /**
   * @param {string[]} left - Prefixes.
   * @param {string[]} right - Suffixes.
   * @param {(a:string,b:string)=>string} [join] - Combining operation.
   * @returns {string[]} Possible results.
   */
  function combine(left, right, join = (a, b) => a + b) {
    if (left.length * right.length > 32) return [];
    return left.flatMap((a) => right.map((b) => join(a, b)));
  }
  /**
   * @param {ts.Expression} [node] - Expression to resolve.
   * @param {number} [depth] - Expansion depth.
   * @returns {string[]} Finite results, or empty for unknown.
   */
  function values(node, depth = 0) {
    if (!node || depth > 24) return [];
    /** @type {(child?:ts.Expression)=>string[]} */
    const read = (child) => values(child, depth + 1);
    if (ts.isStringLiteralLike(node)) return [node.text];
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node))
      return read(node.expression);
    if (ts.isIdentifier(node)) {
      if (node.text === '__dirname') return [dir];
      if (node.text === '__filename') return [file];
      return read(lookup(node));
    }
    if (ts.isConditionalExpression(node)) {
      if (
        /^typeof import\.meta\.(?:dirname|url) === ['"]string['"]$/u.test(
          node.condition.getText(),
        )
      )
        return read(node.whenTrue);
      const left = read(node.whenTrue);
      const right = read(node.whenFalse);
      return left.length && right.length && left.length + right.length <= 32
        ? [...left, ...right]
        : [];
    }
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.PlusToken
    )
      return combine(read(node.left), read(node.right));
    if (ts.isTemplateExpression(node)) {
      return node.templateSpans.reduce(
        (names, span) =>
          combine(
            names,
            read(span.expression),
            (a, b) => a + b + span.literal.text,
          ),
        [node.head.text],
      );
    }
    if (ts.isPropertyAccessExpression(node)) {
      if (node.getText() === 'import.meta.url') return [`file://${file}`];
      if (node.getText() === 'import.meta.dirname') return [dir];
      if (node.name.text === 'href') return read(node.expression);
    }
    if (ts.isNewExpression(node) && node.expression.getText() === 'URL') {
      const [name, base] = node.arguments ?? [];
      try {
        return combine(
          read(name),
          base ? read(base) : [''],
          (a, b) => new URL(a, b || undefined).href,
        );
      } catch {
        return [];
      }
    }
    if (ts.isCallExpression(node)) {
      const call = node.expression.getText();
      const first = node.arguments[0];
      if (call === 'fileURLToPath')
        return read(first).map((name) => name.replace(/^file:\/\//u, ''));
      if (call === 'pathToFileURL')
        return read(first).map((name) => `file://${path.resolve('/', name)}`);
      if (/^(?:path\.)?dirname$/u.test(call))
        return read(first).map((name) => path.dirname(name));
      if (/^(?:path\.)?(join|resolve)$/u.test(call)) {
        const join = call.endsWith('resolve');
        return node.arguments.reduce(
          (parts, arg) =>
            combine(parts, read(arg), (a, b) =>
              join ? path.resolve(a, b) : path.join(a, b),
            ),
          [join ? '/' : ''],
        );
      }
      if (
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === 'join' &&
        ts.isArrayLiteralExpression(node.expression.expression)
      ) {
        const [separator] = read(first);
        if (separator !== undefined)
          return node.expression.expression.elements.reduce(
            (parts, arg, i) =>
              combine(parts, read(arg), (a, b) => (i ? a + separator + b : b)),
            [''],
          );
      }
    }
    return [];
  }
  return values;
}

// Runtime inputs that do not name a checkout module. Match individual calls,
// not all computed loads in a privileged file. Each needs a local proof.
const boundaries = new Map([
  [
    'src/host/module-namespace.js',
    {
      calls: ['importModuleNamespace:import(moduleNamespaceUrl(url.href))'],
      suite: 'packaging/then-export-loading',
      exercise: 'importModuleNamespace(',
    },
  ],
  [
    'src/packaging/revision/load-app.js',
    {
      calls: ['loadApp:importModuleNamespace(createFreshImportUrl(appPath))'],
      suite: 'packaging/then-export-loading',
      exercise: 'loadPreparedDurableExecution(',
    },
  ],
  [
    'src/packaging/revision/load-durable-execution.js',
    {
      calls: [
        'loadPreparedDurableCliModule:importModuleNamespace(pathToFileURL(entrypointPath))',
      ],
      suite: 'packaging/then-export-loading',
      exercise: 'loadPreparedDurableCliModule(',
    },
  ],
  [
    'src/execution/activities/function.js',
    {
      calls: [
        '_loadEntrypoint:require(entryPath)',
        '_loadEntrypoint:importModuleNamespace(pathToFileURL(entryPath))',
      ],
      suite: 'execution/function-activity-attempt',
      exercise: 'activity.runActivityAttempt(',
    },
  ],
  [
    'src/execution/activities/runner.worker.js',
    {
      calls: ['runBundleOnce:createRequire(pkgFile)'],
      suite: 'execution/worker-sandbox-cache-security',
      exercise: 'runActivityAttemptInSandbox(',
    },
  ],
  [
    'src/packaging/bundle/esbuild.js',
    {
      calls: [
        'withEmbeddedAwsProvider:import(pathToFileURL(entrypoint).href)',
        'resolveAwsProviderEmbedding:requireRef.resolve(AWS_PROVIDER_PACKAGE_NAME)',
        'resolveAwsProviderEmbedding:requireRef.resolve(`${AWS_PROVIDER_PACKAGE_NAME}/package.json`)',
      ],
      suite: 'packaging/bundle/aws-provider-embedding',
      exercise: 'resolveAwsProviderEmbedding(',
    },
  ],
  [
    'src/host/core-runtime-dependencies.js',
    {
      calls: [
        'assertResolvedClosurePackage:packageRequire.resolve(packageName)',
        'preflightCoreRuntimeDependencyClosure:packageRequire.resolve(edge.name)',
        'loadVerifiedLmdb:dependencyRequire(resolverPath)',
        'loadVerifiedLmdb:dependencyRequire(loaderPath)',
        'loadVerifiedLmdb:dependencyRequire(addonPath)',
      ],
      suite: 'host/core-runtime-dependencies',
      exercise: 'requirePackagedCoreRuntimeDependency(',
    },
  ],
]);

/**
 * @param {ts.Node} node - Load site.
 * @returns {ts.Node | undefined} Deferred function, excluding direct IIFEs.
 */
function deferred(node) {
  for (let scope = node.parent; scope; scope = scope.parent) {
    if (!ts.isFunctionLike(scope)) continue;
    /** @type {ts.Node} */
    let expression = scope;
    while (ts.isParenthesizedExpression(expression.parent))
      expression = expression.parent;
    if (
      !ts.isCallExpression(expression.parent) ||
      expression.parent.expression !== expression
    )
      return scope;
  }
}

/**
 * Follow local calls from module initialization. A named wrapper is no more
 * deferred than an IIFE when the module itself invokes it.
 * @param {ts.SourceFile} source - Parsed module.
 * @returns {Set<ts.Node>} Functions reached during initialization.
 */
function immediateFunctions(source) {
  /** @type {Map<string,ts.Node>} */
  const functions = new Map();
  /** @type {Map<ts.Node,string[]>} */
  const calls = new Map();
  /** @param {ts.Node} node - Syntax node. */
  function collect(node) {
    if (ts.isFunctionDeclaration(node) && node.name)
      functions.set(node.name.text, node);
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      ts.isFunctionLike(node.initializer)
    )
      functions.set(node.name.text, node.initializer);
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const owner = deferred(node) ?? source;
      const names = calls.get(owner) ?? [];
      names.push(node.expression.text);
      calls.set(owner, names);
    }
    ts.forEachChild(node, collect);
  }
  collect(source);
  /** @type {Set<ts.Node>} */
  const immediate = new Set([source]);
  for (const owner of immediate) {
    for (const name of calls.get(owner) ?? []) {
      const target = functions.get(name);
      if (target) immediate.add(target);
    }
  }
  return immediate;
}

/**
 * A marker in a comment, string, skipped suite or unrelated helper does not
 * exercise a dynamic loader.
 * @param {string} code - Test source.
 * @param {string} exercise - Expected call suffix.
 * @returns {boolean} Call in an enabled test body.
 */
function exercises(code, exercise) {
  const suite = ts.createSourceFile(
    'test.js',
    code,
    ts.ScriptTarget.Latest,
    true,
  );
  /**
   * @param {ts.Node} node - Test syntax.
   * @returns {boolean} Whether this subtree exercises the boundary.
   */
  function visit(node) {
    if (ts.isCallExpression(node)) {
      const name = node.expression.getText();
      if (/^(?:describe|it|test)\.skip\b/u.test(name)) return false;
      if (`${name}(` === exercise || `${name}(`.endsWith(`.${exercise}`)) {
        return !!ts.findAncestor(
          node,
          (parent) =>
            ts.isCallExpression(parent) &&
            /^(?:test|it)(?:\.each\([\s\S]*\))?$/u.test(
              parent.expression.getText(),
            ),
        );
      }
    }
    return !!ts.forEachChild(node, visit);
  }
  return visit(suite);
}

/**
 * @param {ts.SourceFile} source - Parsed syntax tree.
 * @param {Map<string,string>} files - Tracked files.
 * @param {(name:string,kind:string,line:number)=>void} resolve - Edge sink.
 * @param {Report} report - Failure sink.
 */
function inspect(source, files, resolve, report) {
  const file = source.fileName;
  const product = file.startsWith('src/');
  /** @type {ReturnType<typeof constants> | undefined} */
  let bindings;
  /** @type {ReturnType<typeof constants>} */
  const lookup = (identifier) => (bindings ??= constants(source))(identifier);
  const values = paths(source, lookup);
  /** @type {Set<ts.Node> | undefined} */
  let immediate;
  const seen = new Set();
  const inputs = new Set([
    'src/cli/packaged/packaged-app-entry.js',
    'src/cli/packaged/index.js',
    'src/cli/packaged/with-mcp.js',
    'src/cli/packaged/ledger-service-command.js',
    'src/host/packaged-app-storage.js',
    'src/host/local-app-storage-context.js',
    'src/host/core-runtime-dependencies.js',
  ]);
  const boundary = boundaries.get(file);
  const remaining = new Set(boundary?.calls);
  const providerBuilder = file === 'src/packaging/bundle/esbuild.js';
  const nativeBuilder = file === 'src/packaging/revision/native-adapters.js';
  const commentStart = /\s*\/[/*]/uy;
  const loaderFactories = new Set(['createRequire']);
  const namespaces = new Set(['importModuleNamespace']);
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement)) continue;
    const bindings = statement.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    for (const specifier of bindings.elements) {
      if (specifier.propertyName?.text === 'createRequire')
        loaderFactories.add(specifier.name.text);
      if (specifier.propertyName?.text === 'importModuleNamespace')
        namespaces.add(specifier.name.text);
    }
  }
  const hasLoader =
    /\b(?:createRequire|importModuleNamespace)\b|=\s*require\b/u.test(
      source.text,
    );
  const aliasBuilder = file === functionBuilder || file === seaBuilder;
  /** @type {(pos:number)=>number} */
  const line = (pos) => source.getLineAndCharacterOfPosition(pos).line + 1;
  // Expand executable substitutions as code, not as empty strings. JSON
  // interpolation is data; retain its source so we can resolve module paths.
  /** @param {ts.TemplateExpression} template - Generated stdin. */
  function generated(template) {
    /** @type {Map<string,ts.Expression>} */
    const slots = new Map();
    /**
     * @param {ts.Expression} node - Code fragment.
     * @param {number} [depth] - Alias bound.
     * @returns {string[]} Finite alternatives.
     */
    function render(node, depth = 0) {
      if (depth > 8) return [];
      /**
       * @param {ts.Expression} part - Nested substitution.
       * @returns {string[]} Rendered alternatives.
       */
      const expand = (part) => render(part, depth + 1);
      if (ts.isStringLiteralLike(node)) return [node.text];
      if (ts.isIdentifier(node)) {
        const init = lookup(node);
        if (init) return expand(init);
      }
      if (ts.isConditionalExpression(node))
        return [...expand(node.whenTrue), ...expand(node.whenFalse)];
      if (
        ts.isCallExpression(node) &&
        node.expression.getText() === 'JSON.stringify'
      ) {
        const slot = `slot:${slots.size}`;
        slots.set(slot, node.arguments[0]);
        return [JSON.stringify(slot)];
      }
      if (ts.isTemplateExpression(node)) {
        let variants = [node.head.text];
        for (const span of node.templateSpans) {
          const parts = expand(span.expression);
          if (!parts.length || variants.length * parts.length > 16) return [];
          variants = variants.flatMap((prefix) =>
            parts.map((part) => prefix + part + span.literal.text),
          );
        }
        return variants;
      }
      report(file, line(node.getStart()), 'program-input', node.getText());
      return [];
    }
    const programs = render(template);
    const invalid = new Set();
    for (const program of programs) {
      const stdin = ts.createSourceFile(
        'stdin.js',
        program,
        ts.ScriptTarget.Latest,
        true,
      );
      const missing = new Set(inputs);
      const immediate = immediateFunctions(stdin);
      /** @param {ts.Node} node - Generated syntax. */
      function inspectInput(node) {
        if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
          const spec = node.moduleSpecifier;
          if (!spec) return;
          const expression =
            ts.isStringLiteralLike(spec) && slots.get(spec.text);
          const names = expression ? values(expression) : [];
          if (!names.length) invalid.add(spec.getText());
          for (const name of names) {
            const target = name.replace(/^\//u, '');
            if (!missing.delete(target) || !files.has(target))
              invalid.add(target);
          }
        }
        if (ts.isCallExpression(node)) {
          const callee = node.expression;
          if (callee.kind === ts.SyntaxKind.ImportKeyword) {
            const arg = node.arguments[0];
            const init =
              arg && ts.isStringLiteralLike(arg) && slots.get(arg.text);
            const scope = deferred(node);
            if (
              init &&
              init.getText() === 'moduleNamespaceUrl(PACKAGED_CLI_SPECIFIER)' &&
              scope &&
              ts.isArrowFunction(scope) &&
              !immediate.has(scope) &&
              ts.isVariableDeclaration(scope.parent) &&
              scope.parent.name.getText() === 'loadDeveloperCliModule'
            )
              seen.add('developer-loader');
            else invalid.add(node.getText());
          } else if (loader(callee)) invalid.add(node.getText());
        }
        ts.forEachChild(node, inspectInput);
      }
      inspectInput(stdin);
      for (const name of missing) invalid.add(name);
    }
    if (programs.length) inputs.clear();
    for (const name of invalid)
      report(file, line(template.getStart()), 'program-input', name);
  }
  /** @type {(suite:string,exercise:string,at:number)=>void} */
  const proof = (suite, exercise, at) => {
    const test = `test/${suite}.test.js`;
    const code = files.get(test) ?? '';
    if (!exercises(code, exercise)) report(file, at, 'boundary-test', test);
  };
  /**
   * @param {ts.Expression} node - Candidate loader or a local alias.
   * @param {number} [depth] - Bound alias chains.
   * @returns {{kind:string, bases?:string[]} | undefined} Operation and createRequire origins.
   */
  function loader(node, depth = 0) {
    if (depth > 16) return;
    if (ts.isParenthesizedExpression(node))
      return loader(node.expression, depth + 1);
    if (ts.isCallExpression(node)) {
      const factory = node.expression;
      if (
        (ts.isIdentifier(factory) && loaderFactories.has(factory.text)) ||
        (ts.isPropertyAccessExpression(factory) &&
          factory.name.text === 'createRequire')
      )
        return { kind: 'require', bases: values(node.arguments[0]) };
      return;
    }
    if (ts.isIdentifier(node)) {
      if (loaderFactories.has(node.text)) return;
      if (namespaces.has(node.text)) return { kind: 'namespace' };
      const init = hasLoader && lookup(node);
      if (init) {
        const alias = loader(init, depth + 1);
        if (alias) return alias;
      }
      if (/^(?:require|requireRef|[\w$]*Require)$/u.test(node.text))
        return { kind: 'require' };
      return;
    }
    if (
      ts.isPropertyAccessExpression(node) ||
      ts.isElementAccessExpression(node)
    ) {
      const key = ts.isPropertyAccessExpression(node)
        ? node.name.text
        : ts.isStringLiteralLike(node.argumentExpression)
          ? node.argumentExpression.text
          : undefined;
      if (key === 'require') return { kind: 'require' };
      if (key === 'getBuiltinModule') return { kind: 'builtin' };
      if (key === 'resolve') {
        if (ts.isMetaProperty(node.expression)) return { kind: 'resolve' };
        const receiver = loader(node.expression, depth + 1);
        if (receiver?.kind === 'require')
          return { ...receiver, kind: 'resolve' };
      }
    }
  }
  /** @param {ts.CallExpression} node - Possible module loader. */
  function call(node) {
    const callee = node.expression;
    const arg = node.arguments[0];
    let kind;
    let bases;
    if (callee.kind === ts.SyntaxKind.ImportKeyword) kind = 'import';
    else if (
      file === 'src/execution/activities/runner.worker.js' &&
      ts.isIdentifier(callee) &&
      callee.text === 'createRequire'
    )
      kind = 'sandbox';
    else if (
      ts.isPropertyAccessExpression(callee) &&
      /^(?:unstable_(?:un)?mockModule|mock|doMock|requireActual)$/u.test(
        callee.name.text,
      ) &&
      callee.expression.getText() === 'jest'
    )
      kind = 'mock';
    else {
      const operation = loader(callee);
      kind = operation?.kind;
      bases = operation?.bases;
    }
    if (!kind) return;
    const at = line(node.getStart());
    const names = values(arg);
    if (!names.length) {
      if (!product && !oracle(file)) return;
      const expression = node
        .getText()
        .replace(/\s+/gu, '')
        .replace(/,\)/gu, ')');
      const scope = ts.findAncestor(
        node,
        (parent) =>
          ts.isFunctionDeclaration(parent) || ts.isMethodDeclaration(parent),
      );
      const owner =
        scope &&
        (ts.isFunctionDeclaration(scope) || ts.isMethodDeclaration(scope))
          ? scope.name?.getText()
          : '';
      if (boundary && remaining.delete(`${owner}:${expression}`))
        proof(boundary.suite, boundary.exercise, at);
      else report(file, at, 'unclassified-load', expression);
      return;
    }
    const scope = deferred(node);
    const edge =
      scope && !(immediate ??= immediateFunctions(source)).has(scope)
        ? `lazy-${kind}`
        : kind === 'import'
          ? 'eager-import'
          : kind;
    for (const target of names) {
      if (product && target === '@wharfie/aws') {
        if (
          ts.isStringLiteralLike(arg) &&
          file === 'src/host/aws-provider-module.js'
        )
          report(file, at, 'provider-boundary', target);
        else if (file === 'src/host/aws-provider-module.js')
          proof('host/aws-provider-seal', 'loadAwsProviderBindings(', at);
      }
      if (bases && /^\.\.?\//u.test(target)) {
        if (!bases.length && (product || oracle(file)))
          report(file, at, 'unclassified-base', callee.getText());
        for (const base of bases) {
          if (!/^(?:file:)?\//u.test(base))
            report(file, at, 'unclassified-base', base);
          else
            resolve(
              new URL(target, base.startsWith('/') ? `file://${base}` : base)
                .href,
              edge,
              at,
            );
        }
        continue;
      }
      resolve(target, edge, at);
    }
  }
  /** @param {ts.Node} node - Syntax node. */
  function visit(node) {
    commentStart.lastIndex = node.pos;
    if (node.pos !== node.parent?.pos && commentStart.test(source.text)) {
      ts.forEachLeadingCommentRange(source.text, node.pos, doc);
      ts.forEachTrailingCommentRange(source.text, node.pos, doc);
    }
    if (
      file === actor &&
      ts.isTemplateExpression(node) &&
      ts.isReturnStatement(node.parent)
    ) {
      const factory = deferred(node);
      if (
        factory &&
        ((ts.isFunctionDeclaration(factory) &&
          factory.name?.text === 'entryCode') ||
          (ts.isPropertyAssignment(factory.parent) &&
            factory.parent.name.getText() === 'entryCode'))
      )
        generated(node);
    }
    if (
      providerBuilder &&
      ts.isVariableDeclaration(node) &&
      node.name.getText() === 'AWS_PROVIDER_RUNTIME_MODULE_PATH' &&
      values(node.initializer).join() === 'src/host/aws-provider-module.js'
    )
      seen.add('provider-suffix');
    if (
      nativeBuilder &&
      ts.isVariableDeclaration(node) &&
      node.name.getText() === 'directory' &&
      values(node.initializer).join() === '/src/execution/activities'
    )
      seen.add('native-directory');
    if (nativeBuilder && ts.isStringLiteralLike(node)) {
      const spec = /^export\s+.+\s+from\s+['"]\.\/([^'"]+)['"]/u.exec(
        node.text,
      );
      if (spec && files.has(`src/execution/activities/${spec[1]}`))
        seen.add(spec[1]);
    }
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const spec = node.moduleSpecifier;
      if (spec && ts.isStringLiteralLike(spec)) {
        const type =
          source.isDeclarationFile ||
          (ts.isImportDeclaration(node)
            ? node.importClause?.isTypeOnly
            : node.isTypeOnly);
        resolve(
          spec.text,
          type ? 'type' : ts.isImportDeclaration(node) ? 'import' : 'export',
          line(spec.getStart()),
        );
      }
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteralLike(node.argument.literal)
    ) {
      resolve(node.argument.literal.text, 'type', line(node.getStart()));
    } else if (
      ts.isExternalModuleReference(node) &&
      ts.isStringLiteralLike(node.expression)
    ) {
      resolve(
        node.expression.text,
        source.isDeclarationFile ? 'type' : 'require',
        line(node.getStart()),
      );
    } else if (ts.isCallExpression(node)) call(node);
    else if (
      ts.isNewExpression(node) &&
      node.expression.getText() === 'URL' &&
      node.arguments?.[1]
    ) {
      const at = line(node.getStart());
      const targets = values(node);
      if (
        !targets.length &&
        product &&
        values(node.arguments[1]).some((base) => base.startsWith('file:'))
      )
        report(file, at, 'unclassified-url', node.getText());
      for (const url of targets) {
        if (!url.startsWith('file:')) continue;
        if (
          url.endsWith('/') &&
          (!oracle(file) || url.startsWith('file:///conformance/'))
        )
          continue;
        const scope = deferred(node);
        if (
          aliasBuilder &&
          url === 'file:///src/app.js' &&
          scope &&
          ts.isFunctionDeclaration(scope) &&
          scope.name?.text === 'getWharfiePublicAppEntrypoint'
        ) {
          seen.add('app-url');
          if (!files.has('src/app.js'))
            report(file, at, 'program-input', 'src/app.js');
        } else resolve(url, scope ? 'lazy-url' : 'url', at);
      }
    } else if (
      aliasBuilder &&
      ts.isPropertyAssignment(node) &&
      ts.isPropertyAssignment(node.parent.parent) &&
      node.parent.parent.name.getText() === 'alias' &&
      ts.isComputedPropertyName(node.name) &&
      values(node.name.expression).includes('@wharfie/wharfie/app') &&
      node.initializer.getText() === 'getWharfiePublicAppEntrypoint()'
    ) {
      seen.add('app-alias');
    } else if (
      file === seaBuilder &&
      ts.isPropertyAssignment(node) &&
      ts.isComputedPropertyName(node.name) &&
      values(node.name.expression).join() === 'wharfie:developer-cli' &&
      node.initializer.getText() === 'developerCliEntrypoint' &&
      ts.findAncestor(
        node,
        (parent) =>
          ts.isPropertyAssignment(parent) && parent.name.getText() === 'alias',
      )
    ) {
      seen.add('developer-alias');
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  if (file === actor)
    for (const target of inputs) report(file, 1, 'program-input', target);
  for (const ref of source.referencedFiles)
    resolve(`./${ref.fileName}`, 'type', line(ref.pos));
  // Walk actual comment trivia, not fixture strings containing JavaScript.
  // Include free-standing JSDoc even when TS cannot attach it to a declaration.
  /** @type {(pos:number,end:number)=>void} */
  function doc(pos, end) {
    if (!source.text.startsWith('/**', pos) || seen.has(pos)) return;
    seen.add(pos);
    for (const match of source.text
      .slice(pos, end)
      .matchAll(
        /(?:\bimport\s*\(\s*|@import\s+[^;]*?\bfrom\s*)['"]([^'"]+)['"]/gu,
      )) {
      resolve(match[1], 'type', line(pos + match.index));
    }
  }
  const required = [];
  if (file === actor) required.push('developer-loader');
  if (file === seaBuilder) required.push('developer-alias');
  if (aliasBuilder) required.push('app-url', 'app-alias');
  if (nativeBuilder)
    required.push(
      'native-directory',
      'native-cli.js',
      'native-embedded-activity.js',
    );
  if (providerBuilder) required.push('provider-suffix');
  for (const input of required)
    if (!seen.has(input)) report(file, 1, 'program-input', input);
}

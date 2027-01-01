import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parse } from '@babel/parser';

import * as reviewedBreakpoints from '../packaging/sea/breakpoints.js';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const TABLE_PATH = 'scripts/packaging/sea/breakpoints.js';
/** Checked-in trees whose files can enter a packaged source map. */
const BUNDLED_ROOTS = ['src', 'packages'];

/** @typedef {import('../packaging/sea/breakpoints.js').SourceBreakpoint} SourceBreakpoint */
/** @typedef {import('../packaging/sea/breakpoints.js').BreakpointPhase} BreakpointPhase */
/** @typedef {import('../packaging/sea/breakpoints.js').BreakpointRecord} BreakpointRecord */
/** @typedef {import('../packaging/sea/breakpoints.js').HarnessBreakpointRecord} HarnessBreakpointRecord */
/** @typedef {{file: string, line: number, target: string, rule: string, domain: string, message: string}} LayoutFailure */
/** @typedef {{line: number, column: number, offset: number}} AnchorLocation */
/** @typedef {Record<string, any>} AstNode */
/** @typedef {{start: number, end: number, name: string | null}} FunctionRange */
/** @typedef {{content: string, functions: FunctionRange[], codeStarts: number[]}} SourceIndex */
/** @typedef {Record<string, unknown> & {SEA_BREAKPOINT_INVENTORY: Readonly<BreakpointRecord[]>, HARNESS_BREAKPOINT_INVENTORY: Readonly<HarnessBreakpointRecord[]>}} BreakpointTable */

/**
 * Find an anchor exactly as scripts/sea-inspector.js does: within one line,
 * left to right, without overlaps, and without skipping comments.
 * @param {string} content - Original source.
 * @param {string} anchor - Anchor text.
 * @returns {AnchorLocation[]} - Zero-based locations in ordinal order.
 */
export function locateAnchor(content, anchor) {
  /** @type {AnchorLocation[]} */
  const locations = [];
  let lineStart = 0;
  for (const [line, text] of content.split('\n').entries()) {
    for (
      let column = text.indexOf(anchor);
      column >= 0;
      column = text.indexOf(anchor, column + Math.max(1, anchor.length))
    ) {
      locations.push({ line, column, offset: lineStart + column });
    }
    lineStart += text.length + 1;
  }
  return locations;
}

/**
 * @param {string} content - JavaScript module source.
 * @returns {AstNode} - Program node.
 */
function parseModule(content) {
  return parse(content, {
    sourceType: 'module',
    allowReturnOutsideFunction: true,
    plugins: ['importAttributes'],
  }).program;
}

/**
 * @param {AstNode} node - AST node.
 * @param {(node: AstNode, parents: Readonly<AstNode[]>) => void} visit - Visitor.
 * @param {AstNode[]} [parents] - Ancestors, outermost first.
 */
function walk(node, visit, parents = []) {
  visit(node, parents);
  parents.push(node);
  for (const [key, value] of Object.entries(node)) {
    if (key === 'loc' || key.endsWith('Comments')) continue;
    for (const child of Array.isArray(value) ? value : [value]) {
      if (typeof child?.type === 'string') walk(child, visit, parents);
    }
  }
  parents.pop();
}

/**
 * @param {AstNode | undefined} key - Property or binding key.
 * @returns {string | null} - Its static name.
 */
function staticName(key) {
  if (key?.type === 'Identifier') return key.name;
  if (key?.type === 'PrivateName') return `#${key.id.name}`;
  return key?.type === 'StringLiteral' ? key.value : null;
}

/**
 * @param {AstNode} node - Function node.
 * @param {AstNode | undefined} parent - Its parent.
 * @returns {string | null} - Declared, bound or property name.
 */
function functionName(node, parent) {
  if (node.id) return node.id.name;
  if (/Method$/.test(node.type)) return staticName(node.key);
  if (parent?.type === 'VariableDeclarator') return staticName(parent.id);
  if (/Property$/.test(parent?.type ?? '')) return staticName(parent?.key);
  return null;
}

/**
 * Index one source in a single walk, so its size is paid for only once.
 * @param {string} content - Original source.
 * @returns {SourceIndex} - Functions, outermost first, and code positions.
 */
function indexSource(content) {
  /** @type {SourceIndex} */
  const index = { content, functions: [], codeStarts: [] };
  walk(parseModule(content), (node, parents) => {
    index.codeStarts.push(node.start);
    if (/^(?:Arrow)?Function|Method$/.test(node.type)) {
      const { start, end } = node;
      const name = functionName(node, parents.at(-1));
      index.functions.push({ start, end, name });
    }
  });
  return index;
}

/**
 * @param {string} content - Original source.
 * @param {string} text - Text to find.
 * @param {number} start - First offset.
 * @param {number} end - Exclusive last offset.
 * @returns {number[]} - Offsets of each occurrence in the range.
 */
function offsetsWithin(content, text, start, end) {
  return locateAnchor(content, text)
    .map((location) => location.offset)
    .filter((offset) => offset >= start && offset + text.length <= end);
}

/**
 * @param {string} content - Original source.
 * @param {FunctionRange} scope - Innermost enclosing function.
 * @param {SourceBreakpoint} breakpoint - Reviewed stop.
 * @param {AnchorLocation} location - Selected occurrence.
 * @param {BreakpointPhase} phase - Reviewed phase.
 * @returns {string | null} - Reason the phase no longer holds.
 */
function explainPhase(content, scope, breakpoint, location, phase) {
  let { start, end } = scope;
  for (const text of [phase.from, phase.until]) {
    if (text === undefined) continue;
    const found = offsetsWithin(content, text, scope.start, scope.end);
    if (found.length !== 1) {
      return `landmark ${JSON.stringify(text)} occurs ${found.length} times in its function, expected 1`;
    }
    if (text === phase.from) start = found[0] + text.length;
    else end = found[0];
  }
  const stops = offsetsWithin(content, breakpoint.anchor, start, end);
  if (stops.length !== 1 || stops[0] !== location.offset) {
    return `the selected occurrence is not the only one between its landmarks (${stops.length} found)`;
  }
  const operations = offsetsWithin(content, phase.operation, start, end);
  if (operations.length !== 1) {
    return `operation ${JSON.stringify(phase.operation)} occurs ${operations.length} times between its landmarks, expected 1`;
  }
  const side = location.offset < operations[0] ? 'before' : 'after';
  return side === phase.side
    ? null
    : `the stop is ${side} ${JSON.stringify(phase.operation)}, expected ${phase.side}`;
}

/**
 * @param {string} root - Repository root.
 * @param {string} directory - Repository-relative directory.
 * @returns {string[]} - Repository-relative JavaScript paths.
 */
function listJavaScript(root, directory) {
  const absolute = path.join(root, directory);
  if (!existsSync(absolute)) return [];
  return readdirSync(absolute, { withFileTypes: true })
    .filter((entry) => entry.name !== 'node_modules')
    .flatMap((entry) => {
      const relative = `${directory}/${entry.name}`;
      if (entry.isDirectory()) return listJavaScript(root, relative);
      return /\.[cm]?js$/.test(entry.name) ? [relative] : [];
    });
}

/**
 * Read the breakpoint literals and table imports of one harness. Values that
 * name a module constant are resolved; other expressions are left alone.
 * @param {string} file - Repository-relative harness path.
 * @param {string} content - Harness source.
 * @returns {{literals: Array<{property: string, value: string, line: number, suffix?: string, occurrence: number}>, patterns: Array<{value: RegExp, line: number}>, imports: string[]}} - Static uses.
 */
function readHarness(file, content) {
  const program = parseModule(content);
  /** @type {Map<string, string>} */
  const constants = new Map();
  for (const statement of program.body) {
    if (statement.type !== 'VariableDeclaration') continue;
    for (const { id, init } of statement.declarations) {
      if (id.type === 'Identifier' && init?.type === 'StringLiteral') {
        constants.set(id.name, init.value);
      }
    }
  }
  /** @type {ReturnType<typeof readHarness>} */
  const found = { literals: [], patterns: [], imports: [] };
  walk(program, (node, parents) => {
    if (
      node.type === 'ImportDeclaration' &&
      path.posix.join(path.posix.dirname(file), node.source.value) ===
        TABLE_PATH
    ) {
      for (const specifier of node.specifiers) {
        if (specifier.type === 'ImportSpecifier') {
          found.imports.push(String(staticName(specifier.imported)));
        }
      }
    }
    if (node.type !== 'ObjectProperty') return;
    const property = staticName(node.key);
    const line = node.loc.start.line;
    if (property === 'anchor' || property === 'sourceSuffix') {
      const value =
        node.value.type === 'StringLiteral'
          ? node.value.value
          : constants.get(node.value.name);
      if (value !== undefined) {
        /**
         * @param {string} key - Sibling field in this target.
         * @returns {AstNode | undefined} Value from the same descriptor.
         */
        const field = (key) =>
          parents
            .at(-1)
            ?.properties.find(
              (/** @type {AstNode} */ item) => staticName(item.key) === key,
            )?.value;
        const ordinal = field('occurrence');
        const suffix = field('sourceSuffix');
        found.literals.push({
          property,
          value,
          line,
          occurrence: ordinal ? ordinal.value : 1,
          suffix: suffix?.value ?? constants.get(suffix?.name),
        });
      }
    }
    const pattern = node.value.arguments?.[0];
    if (property === 'source' && pattern?.type === 'RegExpLiteral') {
      found.patterns.push({
        value: new RegExp(pattern.pattern, pattern.flags),
        line,
      });
    }
  });
  return found;
}

/**
 * Check every reviewed stop against the source it names, and every harness
 * against the reviewed stops. Reported lines are for navigation only: moving
 * code without changing a stop's function, ordinal or phase still passes.
 * @param {{root?: string, table?: BreakpointTable}} [options] - Checkout and reviewed table.
 * @returns {LayoutFailure[]} - Failures in table order; empty when valid.
 */
export function checkBreakpoints(options = {}) {
  const root = options.root ?? REPO_ROOT;
  /** @type {BreakpointTable} */
  const table = options.table ?? reviewedBreakpoints;
  const seaRecords = table.SEA_BREAKPOINT_INVENTORY;
  const harnessRecords = table.HARNESS_BREAKPOINT_INVENTORY;
  /** @type {LayoutFailure[]} */
  const failures = [];
  /**
   * @param {string} rule - Rule suffix.
   * @param {string} target - Stop or literal.
   * @param {string} file - Repository-relative file.
   * @param {number} line - One-based line.
   * @param {string} message - Explanation.
   */
  const fail = (rule, target, file, line, message) => {
    const [top, second] = file.split('/');
    failures.push({
      file,
      line,
      target,
      rule: `breakpoint-${rule}`,
      domain: top === 'src' ? second : top,
      message,
    });
  };

  /** @type {Map<unknown, string>} */
  const unreviewed = new Map();
  /** @type {Map<string, Readonly<any[]>>} */
  const caseTables = new Map();
  /** @type {Set<string>} */
  const stopNames = new Set();
  for (const [name, value] of Object.entries(table)) {
    if (/_INVENTORY$/.test(name)) continue;
    if (Array.isArray(value)) {
      caseTables.set(name, value);
      for (const item of value) {
        if (item.breakpoint) {
          unreviewed.set(item.breakpoint, `${name}: ${item.label}`);
        }
      }
    } else if (value && typeof value === 'object' && 'sourceSuffix' in value) {
      stopNames.add(name);
      unreviewed.set(value, name);
    }
  }
  const ids = new Set();
  for (const record of seaRecords) {
    if (!unreviewed.delete(record.breakpoint)) {
      fail(
        'table',
        record.id,
        TABLE_PATH,
        1,
        'reviews no exported stop, or one already reviewed',
      );
    }
  }
  for (const target of unreviewed.values()) {
    fail('table', target, TABLE_PATH, 1, 'has no reviewed inventory record');
  }

  const bundled = BUNDLED_ROOTS.flatMap((directory) =>
    listJavaScript(root, directory),
  );
  /** @type {Map<string, SourceIndex>} */
  const sources = new Map();
  for (const record of [...seaRecords, ...harnessRecords]) {
    const { id, breakpoint, phase, total } = record;
    if (ids.has(id)) fail('table', id, TABLE_PATH, 1, 'repeats an id');
    ids.add(id);
    const matches = bundled.filter((file) =>
      file.endsWith(breakpoint.sourceSuffix),
    );
    if (matches.length !== 1) {
      fail(
        'source',
        id,
        matches[0] ?? breakpoint.sourceSuffix,
        1,
        `suffix ${breakpoint.sourceSuffix} matches ${matches.length} sources, expected 1`,
      );
      continue;
    }
    const [file] = matches;
    let source = sources.get(file);
    if (!source) {
      source = indexSource(readFileSync(path.join(root, file), 'utf8'));
      sources.set(file, source);
    }
    const locations = locateAnchor(source.content, breakpoint.anchor);
    if ('injected' in record) {
      if (locations.length > 0) {
        fail(
          'anchor',
          id,
          file,
          locations[0].line + 1,
          'injected text is already checked in',
        );
      }
      continue;
    }
    const occurrence = breakpoint.occurrence ?? 1;
    const location = locations[occurrence - 1];
    if (!location || locations.length !== total) {
      fail(
        'anchor',
        id,
        file,
        (location ?? locations.at(-1) ?? { line: 0 }).line + 1,
        `anchor ${JSON.stringify(breakpoint.anchor)} occurs ${locations.length} times, expected occurrence ${occurrence} of ${total}`,
      );
      continue;
    }
    const start = location.offset;
    const end = start + breakpoint.anchor.length;
    const functions = source.functions.filter(
      (range) => range.start <= start && range.end >= end,
    );
    const line = location.line + 1;
    if (!source.codeStarts.some((offset) => offset >= start && offset < end)) {
      fail('anchor', id, file, line, 'the selected occurrence is not code');
      continue;
    }
    const enclosing = functions
      .flatMap(({ name }) => (name === null ? [] : [name]))
      .join(' > ');
    if (enclosing !== record.enclosingFunction) {
      fail(
        'function',
        id,
        file,
        line,
        `the stop is in ${enclosing || 'module scope'}, expected ${record.enclosingFunction}`,
      );
      continue;
    }
    const scope = functions.at(-1);
    const reason =
      phase && scope
        ? explainPhase(source.content, scope, breakpoint, location, phase)
        : 'has no reviewed phase';
    if (reason) fail('phase', id, file, line, reason);
  }

  /** @type {Set<string>} */
  const imported = new Set();
  const harnesses = new Set([
    ...listJavaScript(root, 'scripts'),
    ...harnessRecords.map((record) => record.harness),
  ]);
  harnesses.delete(TABLE_PATH);
  for (const harness of harnesses) {
    const expected = harnessRecords.filter(
      (record) => record.harness === harness,
    );
    if (!existsSync(path.join(root, harness))) {
      fail('harness', expected[0].id, harness, 1, 'the harness is missing');
      continue;
    }
    const content = readFileSync(path.join(root, harness), 'utf8');
    if (
      !expected.length &&
      !/breakpoints\.js|sourceSuffix|anchor/.test(content)
    )
      continue;
    const { literals, patterns, imports } = readHarness(harness, content);
    for (const name of imports) imported.add(name);
    /** @type {Array<{property: string, value: string}>} */
    const reviewed = expected.flatMap(({ breakpoint }) => [
      { property: 'anchor', value: breakpoint.anchor },
      { property: 'sourceSuffix', value: breakpoint.sourceSuffix },
    ]);
    for (const { property, value, line } of literals) {
      if (
        !reviewed.some(
          (item) => item.property === property && item.value === value,
        )
      ) {
        fail(
          'harness',
          value,
          harness,
          line,
          `${property} literal is not in ${TABLE_PATH}`,
        );
      }
    }
    for (const { id, breakpoint } of expected) {
      if (
        !literals.some(
          (item) =>
            item.property === 'anchor' &&
            item.value === breakpoint.anchor &&
            item.occurrence === (breakpoint.occurrence ?? 1) &&
            item.suffix === breakpoint.sourceSuffix,
        )
      ) {
        fail('harness', id, harness, 1, 'the harness no longer uses this stop');
      }
    }
    for (const { value, line } of patterns) {
      if (
        !expected.some(({ breakpoint }) => value.test(breakpoint.sourceSuffix))
      ) {
        fail(
          'harness',
          String(value),
          harness,
          line,
          'the expected source pattern matches no reviewed stop',
        );
      }
    }
  }
  for (const [name, cases] of caseTables) {
    if (!imported.has(name)) {
      fail('harness', name, TABLE_PATH, 1, 'no harness runs these cases');
      continue;
    }
    for (const { breakpoint } of cases) {
      for (const stop of stopNames) {
        if (table[stop] === breakpoint) imported.add(stop);
      }
    }
  }
  for (const name of stopNames) {
    if (!imported.has(name)) {
      fail('harness', name, TABLE_PATH, 1, 'no harness uses this stop');
    }
  }
  return failures;
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const failures = checkBreakpoints();
  for (const { file, line, target, rule, domain, message } of failures) {
    process.stderr.write(
      `${file}:${line} [${rule}] ${target}: ${message} (owner: ${domain})\n`,
    );
  }
  if (failures.length > 0) {
    process.exitCode = 1;
  } else {
    process.stdout.write(
      `Verified ${reviewedBreakpoints.SEA_BREAKPOINT_INVENTORY.length} SEA and ${reviewedBreakpoints.HARNESS_BREAKPOINT_INVENTORY.length} other harness breakpoints.\n`,
    );
  }
}

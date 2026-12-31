/* eslint-env jest */
/* eslint-disable jsdoc/require-jsdoc */

import { afterEach, describe, expect, it } from '@jest/globals';
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { transform } from 'esbuild';

import {
  checkBreakpoints,
  locateAnchor,
} from '../../scripts/layout/breakpoints.js';
import * as reviewed from '../../scripts/packaging/sea/breakpoints.js';
import { resolveSourceMapAnchor } from '../../scripts/sea-inspector.js';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const CLI = 'scripts/layout/breakpoints.js';
const SUCCESSORS = 'scripts/packaging/sea/successors.js';
const RECORDS = [
  ...reviewed.SEA_BREAKPOINT_INVENTORY,
  ...reviewed.HARNESS_BREAKPOINT_INVENTORY,
];
/** @type {string[]} */
const roots = [];

afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

/** @param {string} id */
function record(id) {
  const found = RECORDS.find((item) => item.id === id);
  if (!found) throw new Error(`No reviewed breakpoint ${id}`);
  return found;
}

/** Copy only what the check reads, so each fault has its own checkout. */
function checkout() {
  const root = realpathSync(
    mkdtempSync(path.join(os.tmpdir(), 'wharfie-breakpoint-layout-')),
  );
  roots.push(root);
  const files = new Set([
    'scripts',
    ...reviewed.HARNESS_BREAKPOINT_INVENTORY.map((item) => item.harness),
    ...RECORDS.map((item) => item.breakpoint.sourceSuffix),
  ]);
  for (const file of files)
    cpSync(path.join(REPO_ROOT, file), path.join(root, file), {
      recursive: true,
    });
  return {
    root,
    /** @param {string} file @param {string} before @param {string} after */
    replace(file, before, after) {
      const target = path.join(root, file);
      const content = readFileSync(target, 'utf8');
      if (!content.includes(before)) throw new Error(`Missing ${before}`);
      writeFileSync(
        target,
        content.replace(before, () => after),
      );
    },
    /** @param {string} file @param {string} content */
    write(file, content) {
      const target = path.join(root, file);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, content);
    },
    check: () =>
      checkBreakpoints({ root }).map(({ rule, target }) => [rule, target]),
  };
}

describe('SEA breakpoint layout', () => {
  it('accepts every reviewed stop in this checkout', () => {
    expect(checkBreakpoints()).toEqual([]);
  }, 30_000);

  it('retains every crash case in order', () => {
    const { SEA_CRASH_CASES, SEA_MIXED_SETTLEMENT_CRASH_CASES } = reviewed;
    expect(SEA_CRASH_CASES.map((item) => item.boundary)).toEqual([
      'request-payload-published',
      'request-transaction-committed',
      'start-transaction-committed',
      'destination-transaction-committed',
      'outcome-payload-published',
      'outcome-ledger-committed',
      'host-effect-response-accepted',
      'user-continuation-fsynced',
    ]);
    // Only the authored continuation is observed by its marker file.
    expect(
      SEA_CRASH_CASES.flatMap((item) =>
        item.breakpoint === null ? [item.boundary] : [],
      ),
    ).toEqual(['user-continuation-fsynced']);
    expect(
      SEA_MIXED_SETTLEMENT_CRASH_CASES.map((item) => item.boundary),
    ).toEqual([
      'recovered-outcome-published',
      'compound-transaction-committed',
      'recovery-helper-returned',
    ]);
    expect(
      reviewed.SEA_EFFECT_RECONCILIATION_CRASH_CASES.map(
        (item) => item.effectId,
      ),
    ).toEqual([
      '02-resolution-before-ledger',
      '03-payload-before-ledger',
      '04-ledger-before-response',
    ]);
    expect(
      reviewed.SEA_SUCCESSOR_CRASH_CASES.map((item) => item.boundary),
    ).toEqual([
      'successor-target-request-published',
      'successor-authorization-committed',
      'successor-atomic-start-committed',
      'successor-destination-committed',
      'successor-terminal-payloads-published',
      'successor-atomic-terminal-committed',
    ]);
    expect(reviewed.SEA_BREAKPOINT_INVENTORY).toHaveLength(31);
  });

  it('selects the same mapped expression as the real inspector', async () => {
    /** @type {Map<string, {content: string, map: Record<string, any>}>} */
    const sources = new Map();
    for (const { breakpoint, total, ...item } of RECORDS) {
      if ('injected' in item) continue;
      const file = breakpoint.sourceSuffix;
      let source = sources.get(file);
      if (!source) {
        const content = readFileSync(path.join(REPO_ROOT, file), 'utf8');
        const built = await transform(content, {
          format: 'esm',
          sourcefile: file,
          sourcemap: 'external',
        });
        source = { content, map: JSON.parse(built.map) };
        sources.set(file, source);
      }
      const target = {
        ...breakpoint,
        expectedSourceContent: source.content,
      };
      const locations = locateAnchor(source.content, breakpoint.anchor);
      const { line, column } = locations[(breakpoint.occurrence ?? 1) - 1];
      expect({
        id: item.id,
        ...resolveSourceMapAnchor(source.map, target),
      }).toMatchObject({
        id: item.id,
        originalLine: line,
        originalAnchorColumn: column,
      });
      const { map } = source;
      expect(() =>
        resolveSourceMapAnchor(map, { ...target, occurrence: total + 1 }),
      ).toThrow(`has only ${total} occurrences`);
    }
  }, 30_000);

  it('rejects every other occurrence of a repeated anchor', () => {
    const repeated = reviewed.SEA_BREAKPOINT_INVENTORY.filter(
      (item) => item.total > 1,
    );
    expect(repeated).not.toEqual([]);
    const last = Math.max(...repeated.map((item) => item.total)) + 1;
    for (let occurrence = 1; occurrence <= last; occurrence += 1) {
      const failures = checkBreakpoints({
        table: {
          ...reviewed,
          SEA_BREAKPOINT_INVENTORY: repeated.map((item) => ({
            ...item,
            breakpoint: { ...item.breakpoint, occurrence },
          })),
        },
      });
      const rejected = new Set(
        failures.flatMap(({ rule, target }) =>
          /-(?:anchor|function|phase)$/.test(rule) ? [target] : [],
        ),
      );
      expect({ occurrence, rejected: [...rejected] }).toEqual({
        occurrence,
        rejected: repeated.flatMap((item) =>
          item.breakpoint.occurrence === occurrence ? [] : [item.id],
        ),
      });
    }
  }, 30_000);

  it('ignores line movement but not a new or commented anchor', () => {
    const { id, breakpoint } = record(
      'reconciliation/03-payload-before-ledger',
    );
    const file = breakpoint.sourceSuffix;
    const tree = checkout();
    const content = readFileSync(path.join(tree.root, file), 'utf8');
    tree.write(file, `${'// moved\n'.repeat(100)}${content}`);
    expect(tree.check()).toEqual([]);
    // The inspector counts comments. An extra match before the ordinary
    // reconciliation would displace its only executable anchor.
    tree.write(file, `// ${breakpoint.anchor}\n${content}`);
    expect(tree.check()).toEqual([['breakpoint-anchor', id]]);
  }, 30_000);

  it('rejects a stop whose function or side of the write changed', () => {
    const start = record('successor/successor-atomic-start-committed');
    const operation = String(start.phase?.operation);
    const until = String(start.phase?.until);
    const file = start.breakpoint.sourceSuffix;
    const moved = checkout();
    moved.replace(file, operation, 'started = await replay({');
    moved.replace(file, until, `${operation}});\n    ${until}`);
    expect(moved.check()).toEqual([['breakpoint-phase', start.id]]);

    const renamed = checkout();
    renamed.replace(
      file,
      `function ${start.enclosingFunction}(`,
      'function renamedSuccessorRun(',
    );
    expect(renamed.check()).toEqual([['breakpoint-function', start.id]]);
  }, 30_000);

  it('rejects ambiguous, missing and already-injected sources', () => {
    const activation = record('systemd/activation-write-committed');
    const injected = record('systemd/failing-resident-injection');
    const tree = checkout();
    const { sourceSuffix } = activation.breakpoint;
    cpSync(
      path.join(tree.root, sourceSuffix),
      path.join(tree.root, 'packages/copy', sourceSuffix),
    );
    const fault = injected.breakpoint.sourceSuffix;
    const pristine = readFileSync(path.join(tree.root, fault), 'utf8');
    tree.write(fault, `${pristine}\n${injected.breakpoint.anchor}\n`);
    expect(tree.check()).toEqual([
      ['breakpoint-source', activation.id],
      ['breakpoint-anchor', injected.id],
    ]);
    rmSync(path.join(tree.root, 'packages'), { recursive: true });
    rmSync(path.join(tree.root, fault));
    expect(tree.check()).toEqual([['breakpoint-source', injected.id]]);
  }, 30_000);

  it('binds the harness ordinal and source to the same anchor', () => {
    const activation = record('systemd/activation-write-committed');
    const injection = record('systemd/failing-resident-injection');
    if (!('harness' in activation)) throw new Error('Expected harness record');
    const tree = checkout();
    tree.replace(activation.harness, 'occurrence: 1,', 'occurrence: 2,');
    expect(tree.check()).toEqual([['breakpoint-harness', activation.id]]);
    tree.replace(activation.harness, 'occurrence: 2,', 'occurrence: 1,');
    tree.replace(
      activation.harness,
      `sourceSuffix: '${activation.breakpoint.sourceSuffix}'`,
      `sourceSuffix: '${injection.breakpoint.sourceSuffix}'`,
    );
    expect(tree.check()).toEqual([['breakpoint-harness', activation.id]]);
    tree.write(activation.harness, 'export {};');
    expect(tree.check()).toHaveLength(4);
  }, 30_000);

  it('rejects harness stops that bypass or drop the reviewed table', () => {
    const activation = record('systemd/activation-write-committed');
    const readiness = record(
      'systemd/retained-adopted-before-destination-advance',
    );
    const bundled = record('sea-build-test/developer-cli-dispatch');
    const tree = checkout();
    if (!('harness' in activation) || !('harness' in bundled))
      throw new Error('Expected harness records');
    tree.replace(
      activation.harness,
      readiness.breakpoint.anchor,
      'const changed = await table.adoptCoordinatorAuthority(',
    );
    const pattern = `${bundled.breakpoint.sourceSuffix.replace(/[/.]/g, '\\$&')}$`;
    tree.replace(bundled.harness, pattern, 'stale-entry\\.js$');
    tree.replace(SUCCESSORS, '  SEA_SUCCESSOR_CRASH_CASES,\n', '');
    // A split scenario may import the table by its sibling path.
    tree.write(
      'scripts/packaging/sea/scenario.js',
      "import { SEA_CRASH_CASES } from './breakpoints.js';\nexport default { cases: SEA_CRASH_CASES, sourceSuffix: 'src/unreviewed.js' };\n",
    );
    const failures = tree.check();
    expect(failures).toHaveLength(5);
    expect(failures).toEqual(
      expect.arrayContaining([
        [
          'breakpoint-harness',
          'const changed = await table.adoptCoordinatorAuthority(',
        ],
        ['breakpoint-harness', readiness.id],
        ['breakpoint-harness', '/stale-entry\\.js$/'],
        ['breakpoint-harness', 'src/unreviewed.js'],
        ['breakpoint-harness', 'SEA_SUCCESSOR_CRASH_CASES'],
      ]),
    );
  }, 30_000);

  it('rejects an exported stop without a reviewed record', () => {
    const [, ...rest] = reviewed.SEA_BREAKPOINT_INVENTORY;
    expect(
      checkBreakpoints({
        table: { ...reviewed, SEA_BREAKPOINT_INVENTORY: rest },
      }).map(({ rule, target }) => [rule, target]),
    ).toEqual([['breakpoint-table', 'SEA_CRASH_ADAPTER_BREAKPOINT']]);
  }, 30_000);

  it('reports the location, rule and owner from the command line', () => {
    const { id, breakpoint } = record(
      'mixed-settlement/recovery-helper-returned',
    );
    const tree = checkout();
    symlinkSync(
      path.join(REPO_ROOT, 'node_modules'),
      path.join(tree.root, 'node_modules'),
    );
    cpSync(
      path.join(REPO_ROOT, 'package.json'),
      path.join(tree.root, 'package.json'),
    );
    const linked = `${tree.root}-link`;
    roots.push(linked);
    symlinkSync(tree.root, linked);
    const run = () =>
      spawnSync(process.execPath, [path.join(linked, CLI)], {
        cwd: os.tmpdir(),
        encoding: 'utf8',
      });
    expect(run()).toMatchObject({
      status: 0,
      stderr: '',
      stdout: expect.stringMatching(/^Verified \d+ SEA and \d+ other harness/),
    });
    const { sourceSuffix, anchor } = breakpoint;
    const content = readFileSync(path.join(REPO_ROOT, sourceSuffix), 'utf8');
    const [{ line }] = locateAnchor(content, anchor);
    tree.replace(sourceSuffix, anchor, `${anchor} ${anchor}}`);
    const failed = run();
    expect(failed).toMatchObject({ status: 1, stdout: '' });
    expect(failed.stderr).toContain(
      `${sourceSuffix}:${line + 1} [breakpoint-anchor] ${id}: `,
    );
    expect(failed.stderr).toMatch(/occurs 2 times.*\(owner: \w+\)\n/);
  }, 30_000);
});

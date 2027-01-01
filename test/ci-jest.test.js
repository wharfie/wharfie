/* eslint-env jest */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { aggregate, record, thresholdFailures } from './ci-jest.js';

const run = { runId: '123', attempt: '2', sha: 'a'.repeat(40) };
const expected = {
  1: ['test/a.test.js', 'test/skip.test.js'],
  2: ['test/b.test.js'],
  full: ['test/b.test.js', 'test/skip.test.js', 'test/a.test.js'],
};
const sources = [
  'src/shared.js',
  'quarantine/unreferenced/src/untouched.js',
  'src/reexport.js',
];
const thresholds = { branches: 70, functions: 80, lines: 75, statements: 75 };
/** @type {string} */
let temp;

/** @param {string} shard */
function directory(shard) {
  return path.join(temp, 'shards', `wharfie-jest-123-2-${shard}`);
}

/** @param {number} line */
function loc(line) {
  return { start: { line, column: 0 }, end: { line, column: 10 } };
}

/** @param {'1'|'2'|'full'} shard */
function fixture(shard) {
  const root = `/runner/${shard}/checkout`;
  const shared = `${root}/src/shared.js`;
  const untouched = `${root}/quarantine/unreferenced/src/untouched.js`;
  const reexport = `${root}/src/reexport.js`;
  const left = Number(shard !== '2');
  const right = Number(shard !== '1');
  /** @type {Record<string, import('istanbul-lib-coverage').FileCoverageData>} */
  const coverageMap = {
    [shared]: {
      path: shared,
      statementMap: { 0: loc(1), 1: loc(2), 2: loc(3) },
      s: { 0: left, 1: right, 2: left + right },
      fnMap: { 0: { name: 'work', loc: loc(1), decl: loc(1), line: 1 } },
      f: { 0: left },
      branchMap: {
        0: { type: 'if', loc: loc(1), locations: [loc(1), loc(2)], line: 1 },
      },
      b: { 0: [left, right] },
    },
    [untouched]: {
      path: untouched,
      statementMap: { 0: loc(1) },
      s: { 0: 0 },
      fnMap: {},
      f: {},
      branchMap: {},
      b: {},
    },
    [reexport]: {
      path: reexport,
      statementMap: {},
      s: {},
      fnMap: {},
      f: {},
      branchMap: {},
      b: {},
    },
  };
  const testResults = expected[shard].map((file) => {
    const skipped = file === 'test/skip.test.js';
    return {
      name: `${root}/${file}`,
      status: skipped ? 'skipped' : 'passed',
      assertionResults: [
        { fullName: 'does work', status: skipped ? 'pending' : 'passed' },
      ],
    };
  });
  const result = {
    success: true,
    wasInterrupted: false,
    numFailedTests: 0,
    numFailedTestSuites: 0,
    numTotalTestSuites: testResults.length,
    numPendingTestSuites: left,
    numTotalTests: testResults.length,
    numPassedTests: left + right,
    numPendingTests: left,
    numTodoTests: 0,
    testResults,
    coverageMap,
  };
  return { root, shared, untouched, result };
}

/** @param {'1'|'2'|'full'} shard @param {ReturnType<typeof fixture>} [input] */
function save(
  shard,
  input = fixture(shard),
  identity = run,
  slot = String(shard),
) {
  const dir = directory(shard);
  mkdirSync(dir, { recursive: true });
  const file = path.join(temp, `${shard}.json`);
  writeFileSync(file, JSON.stringify(input.result));
  writeFileSync(
    path.join(dir, 'coverage-final.json'),
    JSON.stringify(input.result.coverageMap),
  );
  record(dir, identity, slot, input.root, file);
}

function merge(parity = false) {
  return aggregate(
    path.join(temp, 'shards'),
    run,
    expected,
    sources,
    thresholds,
    parity,
  );
}

describe('hosted Jest aggregate', () => {
  beforeEach(() => {
    temp = mkdtempSync(path.join(tmpdir(), 'ci-jest-'));
    save('1');
  });
  afterEach(() => rmSync(temp, { recursive: true, force: true }));

  it('unions complementary hits across runner paths and counts untouched code once', () => {
    save('2');
    const report = merge();
    expect(report.failures).toEqual([]);
    expect(report.merged.global.lines).toMatchObject({
      covered: 3,
      total: 4,
      pct: 75,
    });
    expect(report.merged.global.branches).toMatchObject({
      covered: 2,
      total: 2,
      pct: 100,
    });
    expect(
      report.merged.files['quarantine/unreferenced/src/untouched.js'].statements
        .covered,
    ).toBe(0);
    expect(report.merged.files['src/reexport.js'].lines.total).toBe(0);
    expect(report.tests['test/skip.test.js'].status).toBe('skipped');
  });

  it('requires exact same-SHA parity including skips and per-file totals', () => {
    save('2');
    expect(() => merge(true)).toThrow(/artifact set/);
    save('full');
    expect(merge(true).failures).toEqual([]);
    expect(() => merge()).toThrow(/artifact set/);
  });

  it('fails parity on swapped skips or hits even with identical global counts', () => {
    save('2');
    const input = fixture('full');
    const [passed, skipped] = input.result.testResults;
    [passed.name, skipped.name] = [skipped.name, passed.name];
    input.result.coverageMap[input.shared].s[0] = 0;
    input.result.coverageMap[input.untouched].s[0] = 1;
    save('full', input);
    expect(merge(true).failures.sort()).toEqual([
      'Coverage mismatch: quarantine/unreferenced/src/untouched.js',
      'Coverage mismatch: src/shared.js',
      'Test or skip mismatch: test/b.test.js',
      'Test or skip mismatch: test/skip.test.js',
    ]);
  });

  it('rejects below-threshold hits and unknown or empty metrics', () => {
    const input = fixture('2');
    input.result.coverageMap[input.shared].b[0][1] = 0;
    save('2', input);
    const report = merge();
    expect(report.failures).toEqual(['Global branches: 50% (required 70%)']);
    const totals = report.merged.global;
    totals.functions.total = 0;
    totals.lines.pct = NaN;
    totals.statements.pct = 74.99;
    expect(thresholdFailures(totals, thresholds)).toHaveLength(4);
  });

  it('rejects missing and extra artifacts', () => {
    expect(() => merge()).toThrow(/artifact set/);
    save('2');
    mkdirSync(directory('2-copy'));
    expect(() => merge()).toThrow(/artifact set/);
  });

  it.each([{ runId: '124' }, { attempt: '1' }, { sha: 'b'.repeat(40) }])(
    'rejects a mismatched identity %j',
    (changes) => {
      save('2', fixture('2'), { ...run, ...changes });
      expect(() => merge()).toThrow(/Wrong run/);
    },
  );

  it('rejects a relabelled artifact', () => {
    save('2', fixture('2'), run, '1');
    expect(() => merge()).toThrow(/Wrong shard/);
  });

  it('binds coverage bytes to the recorded manifest', () => {
    save('2');
    writeFileSync(path.join(directory('2'), 'coverage-final.json'), '{}');
    expect(() => merge()).toThrow(/Mismatched manifest/);
  });

  it('rejects duplicate suites in place of missing suites', () => {
    const input = fixture('2');
    input.result.testResults[0].name = `${input.root}/test/a.test.js`;
    save('2', input);
    expect(() => merge()).toThrow(/Wrong test inventory/);
  });

  it('rejects partial assertion results and failed runs', () => {
    const input = fixture('2');
    input.result.success = false;
    expect(() => save('2', input)).toThrow();
    input.result.success = true;
    input.result.numTotalTests++;
    save('2', input);
    expect(() => merge()).toThrow(/Incomplete test results/);
  });

  it.each([
    'missing',
    'unknown',
    'alias',
    'path',
    'counter',
    'location',
    'branch',
  ])('rejects %s coverage before merge', (kind) => {
    const { root, shared, untouched, result } = fixture('2');
    const map = result.coverageMap;
    if (kind === 'missing') delete map[untouched];
    if (kind === 'unknown') map[`${root}/src/unknown.js`] = map[shared];
    if (kind === 'alias') map[`${root}/src/../src/shared.js`] = map[shared];
    if (kind === 'path') map[shared].path = untouched;
    if (kind === 'counter') map[shared].s[0] = -1;
    if (kind === 'location') map[shared].statementMap[0] = loc(99);
    if (kind === 'branch') map[shared].b[0].pop();
    save('2', { root, shared, untouched, result });
    expect(() => merge()).toThrow(/coverage|path|statement|branch/i);
  });
});

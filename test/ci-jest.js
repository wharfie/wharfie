import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { globSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import istanbul from 'istanbul-lib-coverage';
import { runJest } from './run-jest.js';

/** @typedef {{runId: string, attempt: string, sha: string}} Run */
/** @typedef {{fullName: string, status: string}} Assertion */
/** @typedef {{name: string, status: string, assertionResults: Assertion[]}} Suite */
/** @typedef {import('istanbul-lib-coverage').FileCoverageData} FileCoverage */
/** @typedef {import('istanbul-lib-coverage').CoverageMap} CoverageMap */
/** @typedef {import('istanbul-lib-coverage').CoverageSummaryData} Totals */
/** @typedef {Record<keyof Totals, number>} Thresholds */
/** @typedef {{'1': string[], '2': string[], full: string[]}} Discovery */

/** @param {string} file */
function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

/** @param {string} directory @param {object} manifest */
function checksum(directory, manifest) {
  return createHash('sha256')
    .update(JSON.stringify(manifest))
    .update(readFileSync(path.join(directory, 'coverage-final.json')))
    .digest('hex');
}

/**
 * Only keep the test identities/outcomes, not output, open handles or timings.
 * Bind the separate Istanbul report to the exact successful Jest invocation.
 * @param {string} directory
 * @param {Run} run
 * @param {string} shard
 * @param {string} root
 * @param {string} resultsFile
 */
export function record(directory, run, shard, root, resultsFile) {
  const result = readJson(resultsFile);
  assert.equal(result.success, true);
  assert.equal(result.wasInterrupted, false);
  assert.equal(result.numFailedTests, 0);
  assert.equal(result.numFailedTestSuites, 0);
  assert(
    isDeepStrictEqual(
      result.coverageMap,
      readJson(path.join(directory, 'coverage-final.json')),
    ),
    'Coverage does not match the Jest result',
  );
  /** @type {Suite[]} */
  const suites = result.testResults;
  const manifest = {
    run,
    shard,
    root,
    totalSuites: result.numTotalTestSuites,
    skippedSuites: result.numPendingTestSuites,
    total: result.numTotalTests,
    passed: result.numPassedTests,
    pending: result.numPendingTests,
    todo: result.numTodoTests,
    suites: suites.map(({ name, status, assertionResults }) => ({
      name,
      status,
      assertionResults: assertionResults.map(({ fullName, status }) => ({
        fullName,
        status,
      })),
    })),
  };
  writeFileSync(
    path.join(directory, 'manifest.json'),
    JSON.stringify({ ...manifest, checksum: checksum(directory, manifest) }),
    { flag: 'wx' },
  );
}

/** @param {string} root @param {string} file */
function relative(root, file) {
  const name = path.relative(root, file);
  assert(
    path.isAbsolute(root) &&
      path.join(root, name) === file &&
      !name.startsWith('../'),
    `Invalid path: ${file}`,
  );
  return name;
}

/** @param {Suite[]} suites @param {string} root */
function inventory(suites, root) {
  let passed = 0;
  let pending = 0;
  let todo = 0;
  let skippedSuites = 0;
  const tests = suites.map(({ name, status, assertionResults }) => {
    const file = relative(root, name);
    assert(
      Array.isArray(assertionResults) && assertionResults.length > 0,
      `Empty suite: ${file}`,
    );
    const before = pending;
    const assertions = assertionResults.map(({ fullName, status }) => {
      assert(typeof fullName === 'string' && fullName.length > 0);
      if (status === 'passed') passed++;
      else if (status === 'pending') pending++;
      else if (status === 'todo') todo++;
      else throw new Error(`Unexpected test status in ${file}: ${status}`);
      return { fullName, status };
    });
    const skipped = pending - before;
    // Jest's JSON calls suites containing some pending tests "focused".
    assert.equal(
      status,
      skipped === assertions.length
        ? 'skipped'
        : skipped
          ? 'focused'
          : 'passed',
      file,
    );
    if (status === 'skipped') skippedSuites++;
    return { file, status, assertions };
  });
  assert(passed > 0, 'Shard ran no passing tests');
  const counts = {
    totalSuites: suites.length,
    skippedSuites,
    total: passed + pending + todo,
    passed,
    pending,
    todo,
  };
  return { tests, counts };
}

/** @param {number} value */
function validHit(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

/**
 * Istanbul accepts partial lookup tables and truthy non-numeric hits.
 * Check the actual counters, including each arm of each branch, before merge.
 * @param {FileCoverage} file
 */
function validateCounters(file) {
  const { s, f, b, statementMap, fnMap, branchMap } = file;
  assert(!('all' in file), `Unexpected placeholder: ${file.path}`);
  for (const [hits, locations] of [
    [s, statementMap],
    [f, fnMap],
    [b, branchMap],
  ]) {
    for (const table of [hits, locations]) {
      assert(
        table && typeof table === 'object' && !Array.isArray(table),
        file.path,
      );
    }
    assert.deepEqual(
      Object.keys(hits),
      Object.keys(locations),
      `Incomplete counters: ${file.path}`,
    );
  }
  for (const [key, hits] of Object.entries(s)) {
    const line = statementMap[key].start.line;
    assert(
      validHit(hits) && Number.isSafeInteger(line) && line > 0,
      `Invalid statement: ${file.path}`,
    );
  }
  assert(Object.values(f).every(validHit), `Invalid function: ${file.path}`);
  for (const [key, hits] of Object.entries(b)) {
    const { locations } = branchMap[key];
    assert(
      Array.isArray(hits) &&
        Array.isArray(locations) &&
        hits.length > 0 &&
        hits.length === locations.length &&
        hits.every(validHit),
      `Invalid branch: ${file.path}`,
    );
  }
}

/**
 * @param {string} directory
 * @param {Run} run
 * @param {string} shard
 * @param {string[]} expected
 * @param {string[]} sources
 */
function load(directory, run, shard, expected, sources) {
  assert.deepEqual([...readdirSync(directory)].sort(), [
    'coverage-final.json',
    'manifest.json',
  ]);
  const { checksum: digest, ...manifest } = readJson(
    path.join(directory, 'manifest.json'),
  );
  const { run: actual, shard: slot, root, suites, ...counts } = manifest;
  assert.deepEqual(actual, run, 'Wrong run, attempt or SHA');
  assert.equal(slot, shard, 'Wrong shard');
  assert.equal(
    digest,
    checksum(directory, manifest),
    'Mismatched manifest and coverage',
  );
  const report = inventory(suites, root);
  assert.deepEqual(report.counts, counts, `Incomplete test results: ${shard}`);
  assert.deepEqual(
    report.tests.map(({ file }) => file).sort(),
    [...expected].sort(),
    `Wrong test inventory: ${shard}`,
  );

  /** @type {Record<string, FileCoverage>} */
  const raw = readJson(path.join(directory, 'coverage-final.json'));
  const map = istanbul.createCoverageMap();
  assert.deepEqual(
    Object.keys(raw)
      .map((key) => relative(root, key))
      .sort(),
    [...sources].sort(),
    `Missing or unknown coverage files: ${shard}`,
  );
  for (const [key, file] of Object.entries(raw)) {
    assert.equal(file.path, key, 'Mismatched coverage path');
    validateCounters(file);
    map.addFileCoverage({ ...file, path: relative(root, key) });
  }
  return { ...report, map };
}

/** @param {CoverageMap} map */
function summary(map) {
  const files = Object.fromEntries(
    map
      .files()
      .sort()
      .map((name) => [name, map.fileCoverageFor(name).toSummary().toJSON()]),
  );
  return { files, global: map.getCoverageSummary().toJSON() };
}

/** @param {Totals} totals @param {Thresholds} thresholds */
export function thresholdFailures(totals, thresholds) {
  /** @type {(keyof Totals)[]} */
  const metrics = ['branches', 'functions', 'lines', 'statements'];
  assert.deepEqual(Object.keys(thresholds).sort(), metrics);
  return metrics.flatMap((key) => {
    const minimum = thresholds[key];
    const { total, pct } = totals[key];
    assert(Number.isFinite(minimum) && minimum >= 0 && minimum <= 100);
    return total > 0 && Number.isFinite(pct) && pct >= minimum
      ? []
      : [`Global ${key}: ${pct}% (required ${minimum}%)`];
  });
}

/**
 * @param {string} directory
 * @param {Run} run
 * @param {Discovery} expected
 * @param {string[]} sources
 * @param {Thresholds} thresholds
 * @param {boolean} parity
 */
export function aggregate(
  directory,
  run,
  expected,
  sources,
  thresholds,
  parity,
) {
  const prefix = `wharfie-jest-${run.runId}-${run.attempt}-`;
  const slots = parity ? ['1', '2', 'full'] : ['1', '2'];
  assert.deepEqual(
    [...readdirSync(directory)].sort(),
    slots.map((id) => prefix + id),
    'Wrong artifact set; re-run all jobs',
  );
  const all = [...new Set(expected.full)].sort();
  assert(all.length > 0 && sources.length > 0);
  assert.equal(
    all.length,
    expected.full.length,
    'Duplicate suite in discovery',
  );
  assert.deepEqual(
    [...expected['1'], ...expected['2']].sort(),
    all,
    'Incomplete or overlapping discovery',
  );
  /** @param {keyof Discovery} id */
  const read = (id) =>
    load(path.join(directory, prefix + id), run, id, expected[id], sources);
  const first = read('1');
  const second = read('2');
  for (const name of sources) {
    const left = first.map.fileCoverageFor(name);
    const right = second.map.fileCoverageFor(name);
    for (const key of /** @type {const} */ ([
      'statementMap',
      'fnMap',
      'branchMap',
    ])) {
      assert(
        isDeepStrictEqual(left[key], right[key]),
        `Mismatched ${key}: ${name}`,
      );
    }
  }
  first.map.merge(second.map);
  // Istanbul indexes counters by location when merging. Do not silently drop
  // a counter if distinct IDs collide on a location.
  for (const name of sources) {
    const merged = first.map.fileCoverageFor(name);
    const original = second.map.fileCoverageFor(name);
    for (const key of /** @type {const} */ (['s', 'f', 'b'])) {
      assert.equal(
        Object.keys(merged[key]).length,
        Object.keys(original[key]).length,
        `Dropped ${key} counters: ${name}`,
      );
    }
  }
  const merged = summary(first.map);
  const failures = thresholdFailures(merged.global, thresholds);
  const tests = Object.fromEntries(
    [...first.tests, ...second.tests].map((suite) => [suite.file, suite]),
  );
  const shards = [first.counts, second.counts];
  if (!parity) return { run, shards, tests, merged, failures };

  const full = read('full');
  const reference = summary(full.map);
  for (const suite of full.tests) {
    if (!isDeepStrictEqual(tests[suite.file], suite))
      failures.push(`Test or skip mismatch: ${suite.file}`);
  }
  for (const name of sources) {
    if (!isDeepStrictEqual(merged.files[name], reference.files[name]))
      failures.push(`Coverage mismatch: ${name}`);
  }
  return { run, shards, tests, merged, reference, failures };
}

/** @param {string} directory @param {string} [shard] */
function discover(directory, shard) {
  const output = path.join(directory, `discovery-${shard ?? 'full'}.json`);
  const status = runJest([
    '--listTests',
    '--json',
    `--outputFile=${output}`,
    ...(shard ? [`--shard=${shard}/2`] : []),
  ]);
  assert.equal(status, 0, 'Jest discovery failed');
  /** @type {string[]} */
  const files = readJson(output);
  return files.map((file) => relative(process.cwd(), file));
}

if (import.meta.main) {
  const {
    GITHUB_RUN_ID: runId,
    GITHUB_RUN_ATTEMPT: attempt,
    GITHUB_SHA: sha,
    RUNNER_TEMP: temp,
    JEST_PARITY: parity,
  } = process.env;
  assert(runId && attempt && sha && temp);
  assert.equal(
    execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    sha,
  );
  const run = { runId, attempt, sha };
  const [, , command, shard] = process.argv;
  if (command === 'record') {
    record(
      path.join(temp, 'jest'),
      run,
      shard,
      process.cwd(),
      path.join(temp, 'results.json'),
    );
  } else {
    assert.equal(command, 'merge');
    assert(parity === 'true' || parity === 'false');
    const { collectCoverageFrom, coverageThreshold } =
      readJson('package.json').jest;
    assert.deepEqual(collectCoverageFrom, [
      'src/**/*.js',
      'quarantine/**/*.js',
    ]);
    assert.deepEqual(Object.keys(coverageThreshold), ['global']);
    const expected = {
      1: discover(temp, '1'),
      2: discover(temp, '2'),
      full: discover(temp),
    };
    const report = aggregate(
      path.join(temp, 'shards'),
      run,
      expected,
      globSync(collectCoverageFrom),
      coverageThreshold.global,
      parity === 'true',
    );
    writeFileSync(path.join(temp, 'jest-summary.json'), JSON.stringify(report));
    console.log(run, report.shards, report.merged.global);
    if (report.failures.length) throw new Error(report.failures.join('\n'));
    if (parity === 'true')
      console.log(
        `Same-SHA parity: ${expected.full.length} suites and ${Object.keys(report.merged.files).length} source files matched.`,
      );
  }
}

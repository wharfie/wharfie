// Cutover evidence only. Install each checkout's locked dependencies first.
// node scripts/cutover/ledger.mjs <F> <H> [--map <file>]
// node scripts/cutover/ledger.mjs . .    # pre-move control
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { map: { type: 'string' } },
});
assert.equal(
  positionals.length,
  2,
  'Usage: node scripts/cutover/ledger.mjs <F> <H> [--map <file>]',
);
const [F, H] = positionals.map((path) => realpathSync(path));
const historical = join(H, 'docs/plans/agent-reorg-map.json');
const map = values.map ?? (existsSync(historical) ? historical : undefined);
const files =
  map === undefined ? [] : JSON.parse(readFileSync(map, 'utf8')).files;
assert.ok(Array.isArray(files), `${map}: expected a files array`);

const inside = (root, path) => {
  const name = relative(root, path);
  return !isAbsolute(name) && name !== '..' && !name.startsWith(`..${sep}`);
};

/**
 * Resolve entries before reversing roles. Only H uses the move map.
 * @param {string} root - Physical checkout root.
 * @param {{old: string, destinations: string[]}[]} moves - Historical file records.
 * @returns {Record<string, string>} Absolute module URLs for one child.
 */
function modules(root, moves) {
  const entry = (old) => {
    const matches = moves.filter((file) => file.old === old);
    assert.ok(matches.length <= 1, `Duplicate mapping: ${old}`);
    const paths = matches.length ? matches[0].destinations : [old];
    assert.ok(
      Array.isArray(paths) && paths.length === 1,
      `Expected one destination: ${old}`,
    );
    const path = realpathSync(resolve(root, paths[0]));
    assert.ok(inside(root, path), `Module outside checkout: ${path}`);
    return pathToFileURL(path).href;
  };
  return {
    db: entry('src/core/lib/config/db.js'),
    payload: entry('src/core/lib/payload-store/local.js'),
    ledger: entry('src/core/lib/db/tables/execution-ledger.js'),
    workflow: entry('src/core/lib/ledger/workflow-execution-contract.js'),
    manual: entry('src/core/runtime/manual-ledger-run.js'),
    protocol: entry('src/core/runtime/activity-protocol.js'),
    effect: entry('src/core/runtime/effects/application-state.js'),
  };
}

const checkouts = { F: modules(F, []), H: modules(H, files) };
const worker = fileURLToPath(new URL('./ledger-worker.mjs', import.meta.url));
const temp = realpathSync(tmpdir());
assert.ok(
  !inside(F, temp) && !inside(H, temp),
  'Use a TMPDIR outside the checkouts',
);

const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

/**
 * Only inspect closed stores. The LMDB reader table in lock.mdb is volatile;
 * include its presence, but compare durable data and payload bytes instead.
 * @param {string} root - Disposable data directory.
 * @returns {unknown[][]} Entry metadata and durable content hashes.
 */
function snapshot(root) {
  const names = readdirSync(root, { recursive: true }).sort();
  const data = join('control', 'lmdb', 'data.mdb');
  assert.ok(lstatSync(join(root, data)).size > 0);
  assert.ok(names.some((name) => name.startsWith(`payloads${sep}`)));
  return names.map((name) => {
    const path = join(root, name);
    const stat = lstatSync(path, { bigint: true });
    assert.ok(stat.isDirectory() || stat.isFile(), `Unexpected entry: ${name}`);
    if (name === join('control', 'lmdb', 'lock.mdb')) return [name];
    const bytes =
      name === data || (stat.isFile() && name.startsWith(`payloads${sep}`));
    return [
      name,
      stat.ino,
      stat.mode,
      stat.size,
      stat.mtimeNs,
      bytes && digest(readFileSync(path)),
    ];
  });
}

/**
 * @param {string} checkout - F or H.
 * @param {string} root - Private root shared by one pair only.
 * @param {object[]} [requests] - Omit for the writer.
 * @returns {object} Evidence emitted after closing the owner.
 */
function child(checkout, root, requests) {
  const cwd = join(root, requests ? 'reader' : 'writer');
  mkdirSync(cwd);
  const stdout = execFileSync(process.execPath, [worker], {
    cwd,
    env: { HOME: cwd, TMPDIR: cwd, TZ: 'UTC', PATH: process.env.PATH },
    input: JSON.stringify({
      modules: checkouts[checkout],
      store: join(root, 'store'),
      requests,
    }),
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'inherit'],
    maxBuffer: 8 * 1024 * 1024,
    timeout: 60_000,
    killSignal: 'SIGKILL',
  });
  return JSON.parse(stdout);
}

/**
 * @param {string} writer - Checkout creating fresh fixtures.
 * @param {string} reader - Checkout reopening them after writer exit.
 * @returns {object} Logical evidence, independent of physical LMDB layout.
 */
function probe(writer, reader) {
  const root = mkdtempSync(join(temp, 'wharfie-ledger-'));
  const store = join(root, 'store');
  try {
    mkdirSync(store);
    const written = child(writer, root);
    const before = snapshot(store);
    const read = child(reader, root, written.requests);
    assert.deepEqual(
      snapshot(store),
      before,
      'Reader changed the retained store',
    );
    assert.deepEqual(read.state, written.state);
    assert.deepEqual(read.completed, written.completed);
    assert.equal(read.replays.length, written.results.length);
    for (const [index, winner] of written.results.entries()) {
      const retry = read.replays[index];
      assert.deepEqual(retry.receipt, winner.receipt);
      // Earlier manual receipts return the current projections, not the old ones.
      if (
        winner.run.version === read.state.runs[winner.run.runId].run.version
      ) {
        assert.deepEqual(retry, { ...winner, applied: false });
      }
    }
    return { written, read };
  } catch (cause) {
    throw new Error(`Ledger compatibility failed: ${writer} -> ${reader}`, {
      cause,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const baseline = probe('F', 'F');
const passed = ['F -> F'];
for (const [writer, reader] of [
  ['F', 'H'],
  ['H', 'H'],
  ['H', 'F'],
]) {
  const result = probe(writer, reader);
  const pair = `${writer} -> ${reader}`;
  for (const phase of ['written', 'read']) {
    for (const key of Object.keys(baseline[phase])) {
      assert.deepEqual(
        result[phase][key],
        baseline[phase][key],
        `${pair}: ${phase}.${key} differs from F -> F`,
      );
    }
  }
  passed.push(pair);
}
console.log(
  JSON.stringify({
    F,
    H,
    map: map ?? null,
    node: process.version,
    passed,
    fixtures: Object.keys(baseline.written.state.ids),
    replaysPerReader: baseline.read.replays.length,
    errors: Object.fromEntries(
      Object.entries(baseline.read.errors).map(([key, error]) => [
        key,
        error.name,
      ]),
    ),
    readerWrites: baseline.read.writes,
    readerDispatches: baseline.read.dispatches,
    evidenceSha256: digest(JSON.stringify(baseline)),
  }),
);

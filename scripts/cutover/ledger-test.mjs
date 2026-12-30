// Run from F with: node --test scripts/cutover/ledger-test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const probe = fileURLToPath(new URL('./ledger.mjs', import.meta.url));
const F = process.cwd();

test('uses moved checkout modules and detects incompatible readers and writers', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ledger-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const H = join(root, 'moved checkout');
  const temp = join(root, 'temp');
  mkdirSync(temp);
  mkdirSync(join(H, 'docs/plans'), { recursive: true });
  cpSync(join(F, 'src'), join(H, 'src'), { recursive: true });
  cpSync(join(F, 'package.json'), join(H, 'package.json'));
  symlinkSync(join(F, 'node_modules'), join(H, 'node_modules'), 'dir');
  const old = 'src/core/runtime/manual-ledger-run.js';
  const moved = 'src/core/runtime/moved-manual.js';
  renameSync(join(H, old), join(H, moved));
  const historical = join(H, 'docs/plans/agent-reorg-map.json');
  const mapping = (destination) => ({ old, destinations: [destination] });
  writeFileSync(historical, JSON.stringify({ files: [mapping(moved)] }));

  const invoke = (...args) => {
    const child = spawnSync(process.execPath, [probe, F, H, ...args], {
      cwd: root,
      env: { PATH: process.env.PATH, HOME: root, TMPDIR: temp },
      encoding: 'utf8',
    });
    if (child.error) throw child.error;
    assert.deepEqual(readdirSync(temp), []);
    return child;
  };
  const control = invoke();
  assert.equal(control.status, 0, control.stderr);
  const report = JSON.parse(control.stdout);
  assert.deepEqual(report.passed, ['F -> F', 'F -> H', 'H -> H', 'H -> F']);
  assert.equal(report.replaysPerReader, 18);
  assert.equal(
    report.errors.differentRevision,
    'ExecutionLedgerRunConflictError',
  );

  // Override the valid historical map. Returning a normal result without
  // dispatching is still not the required different-revision refusal.
  const override = join(root, 'map.json');
  writeFileSync(
    override,
    JSON.stringify({ files: [mapping('permissive.js')] }),
  );
  writeFileSync(
    join(H, 'permissive.js'),
    `
    export * from './${moved}';
    import { runManualLedgerActivity as run } from './${moved}';
    export async function runManualLedgerActivity(options) {
      try { return await run(options); }
      catch (error) {
        if (error.name === 'ExecutionLedgerRunConflictError') return { reused: true };
        throw error;
      }
    }
  `,
  );
  const permissive = invoke('--map', override);
  assert.equal(permissive.status, 1);
  assert.match(permissive.stderr, /Expected ExecutionLedgerRunConflictError/);

  // Self-consistent H records are insufficient. A change only visible when
  // H dispatches fresh work must fail the comparison with the F control.
  writeFileSync(override, JSON.stringify({ files: [mapping('different.js')] }));
  writeFileSync(
    join(H, 'different.js'),
    `
    export * from './${moved}';
    import { runManualLedgerActivity as run } from './${moved}';
    export function runManualLedgerActivity(options) {
      return run({ ...options, createFencingToken: () => 'different-fence' });
    }
  `,
  );
  const different = invoke('--map', override);
  assert.equal(different.status, 1);
  assert.match(
    different.stderr,
    /H -> H: written.requests differs from F -> F/,
  );

  // A write outside the ledger facade must also be visible after close.
  const db = 'src/core/lib/config/db.js';
  writeFileSync(
    override,
    JSON.stringify({
      files: [mapping(moved), { old: db, destinations: ['writing.js'] }],
    }),
  );
  writeFileSync(
    join(H, 'writing.js'),
    `
    export * from './${db}';
    import { createControlDBClient as open } from './${db}';
    import { writeFileSync } from 'node:fs';
    export async function createControlDBClient(adapter, options) {
      if (options.readOnly) writeFileSync(options.path + '/unexpected', 'write');
      return open(adapter, options);
    }
  `,
  );
  const writing = invoke('--map', override);
  assert.equal(writing.status, 1);
  assert.match(writing.stderr, /Reader changed the retained store/);
});

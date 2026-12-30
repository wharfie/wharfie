/* eslint-env jest */

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@jest/globals';

import { attachSeaInspector } from '../../scripts/sea-inspector.js';
import { openInstalledStore } from '../../scripts/installed-store-open.js';
import { withSystemdProofControl } from '../../scripts/service/systemd-proof-store.js';
import * as dbConfig from '../../src/core/lib/config/db.js';
import * as adapter from '../../src/core/lib/db/adapters/lmdb.js';
import * as host from '../../src/core/runtime/local-store-host.js';

const modules = { adapter, dbConfig, host };
const key = { tableName: 'records', keyName: 'pk', keyValue: 'boundary' };
const testOnUnix = process.platform === 'win32' ? test.skip : test;

/** @param {string} path @param {{child: {pid?: number}, getExit: () => unknown}} command */
async function observeLiveResident(path, command) {
  const resident = spawn(process.execPath, [
    fileURLToPath(
      new URL('../fixtures/local-store-host-child.js', import.meta.url),
    ),
    path,
    '0',
  ]);
  const exited = once(resident, 'exit');
  try {
    const lines = createInterface({ input: resident.stdout })[
      Symbol.asyncIterator
    ]();
    const ready = await lines.next();
    if (ready.done) throw new Error('Resident exited before serving reads');
    expect(JSON.parse(ready.value)).toMatchObject({ ready: true });
    await withSystemdProofControl(
      modules,
      path,
      command,
      async (db, isPausedHere) => {
        expect(host.isLocalStoreHostClient(db)).toBe(true);
        await expect(
          openInstalledStore(adapter, path, true, { isPausedHere, waitMs: 0 }),
        ).rejects.toMatchObject({
          code: 'local-store-busy',
          holder: { pid: resident.pid },
        });
      },
    );
  } finally {
    resident.stdin.end('stop\n');
    await exited;
  }
}

testOnUnix(
  'resolves a live resident, a paused host and a paused direct writer independently',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'wharfie-systemd-observer-'));
    const path = join(root, 'control');
    // At the bootstrap stop another process hosts the store. Then this
    // child holds it first with a read host and finally without one.
    const bundle = join(root, 'esbundle.js');
    const map = Buffer.from(
      JSON.stringify({
        version: 3,
        sources: ['proof.js'],
        names: [],
        mappings: 'AAAA',
      }),
    ).toString('base64');
    writeFileSync(
      bundle,
      `setInterval(() => {}, 1000);\n//# sourceMappingURL=data:application/json;base64,${map}\n`,
    );
    const main = join(root, 'main.cjs');
    writeFileSync(
      main,
      `setImmediate(async () => {
      const { createControlDBClient } = await import(process.argv[3]);
      const { acquireLocalStoreHost } = await import(process.argv[4]);
      const path = process.argv[2];
      require('./esbundle.js');
      const host = await acquireLocalStoreHost({ storePath: path });
      const db = await createControlDBClient('lmdb', { path });
      const put = (db, version) => db.put({
        tableName: 'records', keyName: 'pk', record: { pk: 'boundary', version },
      });
      await put(db, 1);
      host.serve(() => createControlDBClient('lmdb', { path, readOnly: true }));
      debugger;
      await host.stopServing();
      await db.close();
      await host.release();
      const writer = await createControlDBClient('lmdb', { path });
      await put(writer, 2);
      debugger;
    });`,
    );
    const child = spawn(
      process.execPath,
      [
        '--inspect-brk=127.0.0.1:0',
        main,
        path,
        new URL('../../src/core/lib/config/db.js', import.meta.url).href,
        new URL('../../src/core/runtime/local-store-host.js', import.meta.url)
          .href,
      ],
      { cwd: fileURLToPath(new URL('../..', import.meta.url)) },
    );
    const exited = once(child, 'exit');
    const command = {
      child,
      getExit: () => child.exitCode ?? child.signalCode,
    };
    let inspector;
    try {
      const inspectorUrl = new Promise((resolve, reject) => {
        let stderr = '';
        child.stderr.on('data', (chunk) => {
          stderr += String(chunk);
          const match = /Debugger listening on (ws:\/\/\S+)/.exec(stderr);
          if (match) resolve(match[1]);
        });
        child.once('exit', () => reject(new Error(stderr)));
      });
      inspector = await attachSeaInspector(
        { child, inspectorUrl },
        { timeoutMs: 10_000 },
      );
      await observeLiveResident(path, command);
      const observe = () =>
        withSystemdProofControl(
          modules,
          path,
          command,
          async (db, isPausedHere) => {
            expect(isPausedHere(process.pid)).toBe(false);
            await expect(db.put({})).rejects.toThrow(/read-only/);
            return await db.get(key);
          },
        );
      const hosted = inspector.waitForPause();
      await inspector.resume();
      await hosted;
      expect(await observe()).toEqual({ pk: 'boundary', version: 1 });
      expect(adapter.hasOpenLmdbEnvironment(path)).toBe(false);
      const paused = inspector.waitForPause();
      await inspector.resume();
      await paused;
      await expect(
        withSystemdProofControl(modules, path, command, async () => {
          throw new Error('failed observation');
        }),
      ).rejects.toThrow('failed observation');
      expect(adapter.hasOpenLmdbEnvironment(path)).toBe(false);
      const frozen = await observe();
      expect(frozen).toEqual({ pk: 'boundary', version: 2 });
      expect(adapter.hasOpenLmdbEnvironment(path)).toBe(false);
      expect(child.kill('SIGKILL')).toBe(true);
      expect(await exited).toEqual([null, 'SIGKILL']);
      await expect(observe()).rejects.toThrow(/inspector-paused/);
      expect(
        await withSystemdProofControl(modules, path, undefined, async (db) =>
          db.get(key),
        ),
      ).toEqual(frozen);
    } finally {
      child.kill('SIGKILL');
      inspector?.close();
      await exited;
      rmSync(root, { recursive: true, force: true });
    }
  },
  30_000,
);

const verifier = readFileSync(
  new URL(
    '../../scripts/verify-systemd-user-service-linux.js',
    import.meta.url,
  ),
  'utf8',
);

test('public readiness receipts follow confirmed SIGKILL and precede any restart', () => {
  const start = verifier.indexOf('async function proveReadinessCrashHandoffs(');
  const paused = verifier.indexOf('assertActivationBreakpointPause(', start);
  const confirmed = verifier.indexOf(
    "assert.deepEqual(exit, { code: null, signal: 'SIGKILL' });",
    paused,
  );
  const restart = verifier.indexOf('const refused = run(', confirmed);
  expect(start).toBeGreaterThan(0);
  expect(paused).toBeGreaterThan(start);
  expect(confirmed).toBeGreaterThan(paused);
  expect(restart).toBeGreaterThan(confirmed);
  const frozen = verifier.slice(paused, confirmed);
  expect(frozen).toContain('pausedCommand: command');
  expect(frozen).not.toMatch(
    /coordinatorHandoff\.|assertHistoryUnchanged\(|runArtifact|inspectRun\(|listRuns\(|readRunOutput\(/,
  );
  const reopened = verifier.slice(confirmed, restart);
  expect(reopened).toContain(
    'assert.deepEqual(await readApplicationStateHandoff(), frozen)',
  );
  expect(reopened).toContain('coordinatorHandoff.inspect(');
  expect(reopened).toContain(
    'assert.deepEqual(inspection.observedAuthority, frozen.authority)',
  );
  expect(reopened).toContain('assertHistoryUnchanged()');
});

/* eslint-env jest */

import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, test } from '@jest/globals';

import { resolveExecutionPayloadStoreId } from '../../../src/core/lib/config/db.js';
import { createCoordinatorAuthority } from '../../../src/core/lib/db/tables/coordinator-authority.js';
import {
  createLedgerServiceId,
  createLedgerServiceLifecycle,
} from '../../../src/core/lib/db/tables/ledger-service-lifecycle.js';
import { withExecutionLedger } from '../../../src/core/runtime/operator/execution-ledger-store.js';
import { waitForHostedState } from '../../helpers/hosted-control-store.js';
import {
  cleanupIsolatedAuthoredAppFixtures,
  createIsolatedAuthoredAppFixture,
} from '../../helpers/isolated-authored-app.js';
import { startCli } from '../../helpers/source-cli.js';

const APP_ID = 'run-now-source';
const AUTHORED_APP = fileURLToPath(
  new URL('../../fixtures/apps/run-now/', import.meta.url),
);
const RECORDER = fileURLToPath(
  new URL('../../fixtures/lmdb-open-recorder.cjs', import.meta.url),
);
const testOnUnix = process.platform === 'win32' ? test.skip : test;
/** @type {ReturnType<typeof createIsolatedAuthoredAppFixture>[]} */
const authoredApps = [];
/** @type {string[]} */
const roots = [];
/** @type {ReturnType<typeof startCli>[]} */
const workers = [];

afterEach(async () => {
  for (const { child, exited } of workers.splice(0)) {
    if (child.exitCode === null && child.signalCode === null)
      child.kill('SIGKILL');
    await exited;
  }
  cleanupIsolatedAuthoredAppFixtures(authoredApps);
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function createFixture() {
  const authored = createIsolatedAuthoredAppFixture(AUTHORED_APP, {
    prefix: 'wharfie-run-now-app-',
  });
  authoredApps.push(authored);
  const root = mkdtempSync(path.join(os.tmpdir(), 'wharfie-run-now-cli-'));
  roots.push(root);
  const controlPath = path.join(root, 'control');
  const payloadPath = path.join(root, 'payloads');
  const sessionPath = path.join(root, 'sessions');
  const tableName = 'run-now-cli';
  const openLog = path.join(root, 'opens.jsonl');
  const env = {
    ...process.env,
    NODE_ENV: 'development',
    NO_COLOR: '1',
    WHARFIE_ARTIFACT_BUCKET: 'run-now-bucket',
    WHARFIE_DB_ADAPTER: 'lmdb',
    WHARFIE_DB_PATH: path.join(root, 'general'),
    WHARFIE_CONTROL_ADAPTER: 'lmdb',
    WHARFIE_CONTROL_PATH: controlPath,
    WHARFIE_EXECUTION_LEDGER_TABLE: tableName,
    WHARFIE_EXECUTION_PAYLOAD_PATH: payloadPath,
    WHARFIE_LEDGER_SERVICE_SESSION_PATH: sessionPath,
    WHARFIE_APPLICATION_STATE_ADAPTER: 'lmdb',
    WHARFIE_APPLICATION_STATE_PATH: path.join(root, 'application-state'),
  };
  const configuration = {
    adapterName: /** @type {const} */ ('lmdb'),
    controlPath,
    tableName,
    payloadPath,
    payloadStoreId: resolveExecutionPayloadStoreId(payloadPath),
    sessionPath,
  };

  /** @param {string[]} args */
  async function cli(args) {
    return await startCli(
      ['ops', ...args],
      {
        ...env,
        NODE_OPTIONS: `--require=${RECORDER}`,
        WHARFIE_TEST_LMDB_OPEN_LOG: openLog,
      },
      undefined,
      90_000,
    ).exited;
  }

  return {
    configuration,
    cli,
    /** Change the sealed input, which makes another application revision. */
    editInput() {
      const manifest = path.join(authored.appDir, 'wharfie.app.js');
      const source = readFileSync(manifest, 'utf8');
      const edited = source.replace("label: 'scheduled'", "label: 'edited'");
      if (edited === source) throw new Error('Missing fixture input.');
      writeFileSync(manifest, edited);
    },
    nativeOpens: () =>
      existsSync(openLog)
        ? readFileSync(openLog, 'utf8').split('\n').filter(Boolean).length
        : 0,
    /**
     * @param {string} schedule
     * @param {string} key
     * @param {number} [expected]
     */
    async runNow(schedule, key, expected = 0) {
      const exit = await cli([
        'run-now',
        '--schedule',
        schedule,
        '--idempotency-key',
        key,
        '--dir',
        authored.appDir,
        '--json',
      ]);
      if (exit.code !== expected) throw new Error(JSON.stringify(exit));
      const report = JSON.parse(exit.stdout);
      expect(Object.keys(report)).toEqual([
        'schemaVersion',
        'kind',
        'appId',
        'revisionId',
        'scheduleId',
        'workflowId',
        'requestId',
        'outcome',
        'reason',
        'runId',
        'status',
        'origin',
        'scheduledAt',
      ]);
      // Neither the raw key nor the sealed input belongs in a report.
      expect(exit.stdout).not.toContain(key);
      expect(exit.stdout).not.toContain('scheduled"}');
      return report;
    },
    /** @param {string} schedule @param {string} key */
    async describe(schedule, key) {
      return await cli([
        'run-now',
        '--schedule',
        schedule,
        '--idempotency-key',
        key,
        '--dir',
        authored.appDir,
      ]);
    },
    async startWorker() {
      const worker = startCli(['ops', 'worker', '--dir', authored.appDir], env);
      workers.push(worker);
      await waitForHostedState({
        storePath: controlPath,
        worker,
        timeoutMs: 90_000,
        label: 'a READY worker',
        read: async (db) =>
          await createLedgerServiceLifecycle({ db, tableName })
            .get({ serviceId: createLedgerServiceId({ appId: APP_ID }) })
            .catch(() => null),
        ready: (lifecycle) => lifecycle?.status === 'READY',
      });
      return worker;
    },
  };
}

describe('wharfie ops run-now', () => {
  testOnUnix(
    'a broken control path is not an absent worker or a definitive refusal',
    async () => {
      const fixture = createFixture();
      const { controlPath } = fixture.configuration;
      symlinkSync(`${controlPath}-missing`, controlPath);
      const result = await fixture.describe('waiting', 'probe-key');
      expect(result).toMatchObject({ code: 1, stdout: '' });
      expect(result.stderr).toContain('LMDB data root');
      expect(result.stderr).not.toContain(controlPath);
      expect(result.stderr).not.toContain('probe-key');
      expect(fixture.nativeOpens()).toBe(0);
    },
    90_000,
  );

  testOnUnix(
    'requests from separate processes share one durable run across a crash',
    async () => {
      const fixture = createFixture();
      expect(await fixture.runNow('waiting', 'before-start', 2)).toMatchObject({
        kind: 'wharfie.run-now',
        outcome: 'unavailable',
        reason: 'no-worker',
        runId: null,
        status: null,
      });
      const stopped = await fixture.describe('waiting', 'before-start');
      expect(stopped).toMatchObject({ code: 2, stdout: '' });
      expect(stopped.stderr).toMatch(/^Not started: No application worker/);
      expect(existsSync(fixture.configuration.controlPath)).toBe(false);

      const first = await fixture.startWorker();
      const keys = ['click-1', 'click-1', 'click-2', 'click-3'];
      const reports = await Promise.all(
        keys.map((key) => fixture.runNow('waiting', key)),
      );
      expect(new Set(reports.map((report) => report.runId)).size).toBe(1);
      expect(
        reports.filter((report) => report.outcome === 'created'),
      ).toHaveLength(1);
      const { runId } = reports[0];
      expect(reports[0]).toMatchObject({
        appId: APP_ID,
        scheduleId: 'waiting',
        workflowId: 'waiting',
        status: 'RUNNING',
        origin: 'manual',
        scheduledAt: null,
      });

      expect(await fixture.runNow('quick', 'click-1', 2)).toMatchObject({
        outcome: 'refused',
        reason: 'key-conflict',
        runId,
      });
      expect(await fixture.runNow('missing', 'click-9', 2)).toMatchObject({
        outcome: 'refused',
        reason: 'unknown-schedule',
        workflowId: null,
      });
      expect(await fixture.runNow('independent', 'click-9', 2)).toMatchObject({
        outcome: 'refused',
        reason: 'requires-coalesce',
      });
      const human = await fixture.describe('waiting', 'click-1');
      expect(human).toMatchObject({ code: 0, stderr: '' });
      expect(human.stdout).toBe(
        `This key already names ${runId} (RUNNING) for schedule waiting.\n`,
      );

      // An unreadable decision is not proof that the request was refused.
      first.child.kill('SIGSTOP');
      try {
        const held = await fixture.describe('waiting', 'click-1');
        expect(held).toMatchObject({ code: 1, stdout: '' });
        expect(held.stderr).toMatch(/holds the local control store.*same key/);
        expect(held.stderr).not.toContain(fixture.configuration.controlPath);
        expect(held.stderr).not.toContain('click-1');
      } finally {
        first.child.kill('SIGCONT');
      }
      expect(await fixture.runNow('waiting', 'click-1')).toMatchObject({
        outcome: 'replayed',
        runId,
      });

      // An unrelated schedule completes while that one is still waiting.
      const quick = await fixture.runNow('quick', 'quick-1');
      expect(quick).toMatchObject({ outcome: 'created' });
      const deadline = Date.now() + 60_000;
      let replay = await fixture.runNow('quick', 'quick-1');
      while (replay.status !== 'COMPLETED' && Date.now() < deadline)
        replay = await fixture.runNow('quick', 'quick-1');
      expect(replay).toMatchObject({
        outcome: 'replayed',
        status: 'COMPLETED',
        runId: quick.runId,
      });
      expect((await fixture.runNow('quick', 'quick-2')).runId).not.toBe(
        quick.runId,
      );
      // The worker owns the store. No request opened it natively.
      expect(fixture.nativeOpens()).toBe(0);

      first.child.kill('SIGKILL');
      await first.exited;
      // A retained decision needs no worker. A new one must not guess.
      expect(await fixture.runNow('waiting', 'click-2')).toMatchObject({
        outcome: 'replayed',
        runId,
      });
      // With no host left the same read is native, so the recorder works.
      expect(fixture.nativeOpens()).toBeGreaterThan(0);
      expect(await fixture.runNow('waiting', 'click-4', 2)).toMatchObject({
        outcome: 'unavailable',
        reason: 'worker-unreachable',
      });
      await withExecutionLedger(
        async (_ledger, context) => {
          const authorities = createCoordinatorAuthority(context);
          const observed = await authorities.get({ appId: APP_ID });
          const { authority } = await authorities.takeover({
            appId: APP_ID,
            coordinatorId: 'verified-stopped-worker',
            requestId: 'take-over-killed-worker',
            observedAuthority: observed,
            confirmAuthorityReplacement: true,
          });
          await authorities.release({
            authority,
            requestId: 'release-killed-worker',
          });
        },
        { configuration: fixture.configuration },
      );

      await fixture.startWorker();
      expect(await fixture.runNow('waiting', 'click-3')).toMatchObject({
        outcome: 'replayed',
        runId,
      });
      expect(await fixture.runNow('waiting', 'click-4')).toMatchObject({
        outcome: 'joined',
        status: 'RUNNING',
        runId,
      });

      // Edited work is another revision. It neither reuses a key nor reaches
      // the worker that still serves the original.
      fixture.editInput();
      expect(await fixture.runNow('waiting', 'click-1', 2)).toMatchObject({
        outcome: 'refused',
        reason: 'key-conflict',
        runId,
      });
      expect(await fixture.runNow('waiting', 'click-5', 2)).toMatchObject({
        outcome: 'unavailable',
        reason: 'worker-revision-mismatch',
      });
    },
    600_000,
  );

  testOnUnix(
    'usage errors neither load a worker nor print a report',
    async () => {
      const fixture = createFixture();
      const missing = await fixture.cli(['run-now', '--schedule', 'waiting']);
      expect(missing.code).toBe(1);
      expect(missing.stderr).toMatch(/--idempotency-key/);
      expect(missing.stdout).toBe('');
      const empty = await fixture.describe('waiting', '');
      expect(empty).toMatchObject({ code: 1, stdout: '' });
      expect(empty.stderr).toMatch(/run-now key must be a nonempty string/);
      const invalid = await fixture.describe('Not valid', 'click');
      expect(invalid).toMatchObject({ code: 1, stdout: '' });
      expect(invalid.stderr).toMatch(/--schedule/);
    },
    120_000,
  );
});

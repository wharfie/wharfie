import { expect, test } from '@jest/globals';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { loadApp } from '../../../src/packaging/revision/load-app.js';
import { findLocalStoreHost } from '../../../src/storage/local-store-host.js';
import { createIsolatedAuthoredAppFixture } from '../../helpers/isolated-authored-app.js';
import { runCliAsync, startCli } from '../../helpers/source-cli.js';

const testOnUnix = process.platform === 'win32' ? test.skip : test;

testOnUnix(
  'source status reads progress from an app with MCP tools through the live worker without running or judging the app',
  async () => {
    const { root, appDir, cleanup } = createIsolatedAuthoredAppFixture(
      fileURLToPath(
        new URL('../../fixtures/apps/authored-hello-world', import.meta.url),
      ),
    );
    const controlPath = join(root, 'control');
    const env = {
      ...process.env,
      NODE_ENV: 'development',
      NO_COLOR: '1',
      WHARFIE_DB_ADAPTER: 'lmdb',
      WHARFIE_DB_PATH: join(root, 'general'),
      WHARFIE_CONTROL_ADAPTER: 'lmdb',
      WHARFIE_CONTROL_PATH: controlPath,
      WHARFIE_EXECUTION_LEDGER_TABLE: 'test-workload-health',
      WHARFIE_EXECUTION_PAYLOAD_PATH: join(root, 'payloads'),
      WHARFIE_LEDGER_SERVICE_SESSION_PATH: join(root, 'sessions'),
      WHARFIE_APPLICATION_STATE_ADAPTER: 'lmdb',
      WHARFIE_APPLICATION_STATE_PATH: join(root, 'application-state'),
    };
    /** @type {ReturnType<typeof startCli> | undefined} */
    let worker;
    try {
      writeFileSync(
        join(appDir, 'wharfie.app.js'),
        `import { defineApp } from '@wharfie/wharfie/app';
        export default defineApp({
          id: 'catalog',
          main: './cli.js',
          activityModule: './activities.js',
          activities: { refresh: {}, reindex: {} },
          mcp: {
            tools: {
              update: {
                description: 'Refresh the private catalog.',
                inputSchema: { type: 'object' },
                activity: 'refresh',
              },
            },
          },
          workloads: {
            catalog: { activity: 'refresh', maxAgeMs: 600000 },
            index: { activity: 'reindex', maxAgeMs: 600000 },
          },
        });`,
      );
      writeFileSync(
        join(appDir, 'activities.js'),
        `import { workloadProgress } from '@wharfie/wharfie/app';
        if (process.env.FORBID_APP_CODE) throw new Error('private-import');
        export function refresh(input, runtime) {
          runtime.logger.info('private-log', input);
          return {
            privateResult: '/private/path',
            ...workloadProgress({
              checkedThrough: Date.now(),
              counts: { completed: 7, failed: 1, deferred: 2, remaining: 30 },
              reasonCodes: ['rate-limited'],
            }),
          };
        }
        export function reindex() {
          throw new Error('private-failure https://private.invalid');
        }`,
      );
      const { manifest } = await loadApp({ dir: appDir });
      expect(manifest.mcp.tools.update.activity).toBe('refresh');
      expect(manifest.workloads.catalog.activity).toBe('refresh');
      /** @param {string} activity */
      const submit = async (activity) => {
        const result = await runCliAsync(
          [
            'ops',
            'submit',
            '--dir',
            appDir,
            '--activity',
            activity,
            '--idempotency-key',
            `private-${activity}`,
            '--input',
            '{"url":"https://private.invalid"}',
            '--json',
          ],
          env,
        );
        expect(result).toMatchObject({ code: 0, stderr: '' });
        return JSON.parse(result.stdout);
      };
      const { revisionId } = await submit('refresh');
      const failed = await submit('reindex');
      worker = startCli(
        ['ops', 'worker', '--dir', appDir],
        env,
        undefined,
        90_000,
      );
      /** @param {string} mode @param {string[]} [extra] */
      const read = async (mode, extra = ['--json']) => {
        const result = await runCliAsync(
          ['ops', mode, '--dir', appDir, ...extra],
          { ...env, FORBID_APP_CODE: '1' },
        );
        expect(result).toMatchObject({ code: 0, stderr: '' });
        expect(result.stdout).not.toMatch(
          /private(?!ly)|https:|wharfieWorkloadProgress/,
        );
        return result.stdout;
      };
      const deadline = Date.now() + 45_000;
      let report;
      while (Date.now() < deadline) {
        if (worker.child.exitCode !== null || worker.child.signalCode)
          throw new Error(JSON.stringify(worker.output()));
        if (await findLocalStoreHost({ storePath: controlPath })) {
          report = JSON.parse(await read('status'));
          if (report.readiness === 'READY' && !report.work.nonterminal) break;
        }
        await delay(50);
      }
      expect(report).toMatchObject({
        readiness: 'READY',
        ownerProbe: 'responding',
        revisionId,
        workloads: [
          {
            workloadId: 'catalog',
            activityId: 'refresh',
            state: 'partial',
            reasonCodes: ['rate-limited'],
            counts: { completed: 7, failed: 1, deferred: 2, remaining: 30 },
            checkedThrough: expect.any(Number),
            lastFullSuccessAt: null,
          },
          {
            workloadId: 'index',
            state: 'failed',
            reasonCodes: ['run-failed'],
            lastRunId: failed.runId,
          },
        ],
      });
      // The process is healthy even though its work isn't.
      expect(JSON.parse(await read('doctor'))).toMatchObject({
        healthy: true,
        issues: [],
        workloads: report.workloads,
      });
      const human = await read('status', []);
      expect(human).toMatch(
        /catalog \(activity refresh\): partial · rate-limited\n.*7 completed, 1 failed, 2 deferred, 30 remaining\n/,
      );
      expect(human).toContain('index (activity reindex): failed · run-failed');
      worker.child.kill('SIGTERM');
      expect(await worker.exited).toMatchObject({ code: 0, signal: null });
    } finally {
      if (worker?.child.exitCode === null) worker.child.kill('SIGKILL');
      await worker?.exited.catch(() => undefined);
      cleanup();
    }
  },
  120_000,
);

import { expect, test } from '@jest/globals';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createControlDBClient } from '../../../src/core/lib/config/db.js';
import { createIsolatedAuthoredAppFixture } from '../../helpers/isolated-authored-app.js';

const repo = fileURLToPath(new URL('../../..', import.meta.url));
const unixTest = process.platform === 'win32' ? test.skip : test;

unixTest.each(['SIGCONT', 'SIGKILL'])(
  'concurrent first ops start waits for initialization and survives %s before table creation',
  async (signal) => {
    const fixture = createIsolatedAuthoredAppFixture(
      join(repo, 'test/fixtures/apps/authored-hello-world'),
    );
    const { root, appDir } = fixture;
    const control = join(root, 'control');
    /** @param {string} name - Isolated child directory. */
    const directory = (name) => {
      const path = join(root, name);
      mkdirSync(path, { mode: 0o700 });
      return path;
    };
    const env = {
      PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
      HOME: directory('home'),
      TMPDIR: directory('tmp'),
      XDG_DATA_HOME: directory('data'),
      XDG_CACHE_HOME: directory('cache'),
      XDG_CONFIG_HOME: directory('config'),
      XDG_RUNTIME_DIR: directory('runtime'),
      XDG_STATE_HOME: directory('state'),
      WHARFIE_DATA_ROOT: directory('wharfie'),
      WHARFIE_CONTROL_PATH: control,
      WHARFIE_CONTROL_ADAPTER: 'lmdb',
      WHARFIE_DB_PATH: control,
      WHARFIE_EXECUTION_LEDGER_TABLE: 'first-start',
      WHARFIE_EXECUTION_PAYLOAD_PATH: join(control, 'execution-payloads'),
      WHARFIE_APPLICATION_STATE_PATH: join(root, 'application-state'),
      WHARFIE_LEDGER_SERVICE_SESSION_PATH: join(control, 'sessions'),
      WHARFIE_ARTIFACT_BUCKET: 'first-start-test',
      AWS_EC2_METADATA_DISABLED: 'true',
      NODE_ENV: 'development',
    };
    /** @type {Array<() => Promise<void>>} */
    const cleanups = [];
    const start = (pause = false) => {
      const child = spawn(
        process.execPath,
        [
          ...(pause
            ? [
                '--require',
                join(repo, 'test/fixtures/pause-control-store-open.cjs'),
              ]
            : []),
          join(repo, 'bin/wharfie'),
          'ops',
          'start',
          '--dir',
          appDir,
          '--workflow',
          'echo-twice',
          '--input',
          '{"message":"first"}',
          '--idempotency-key',
          'first',
          '--json',
        ],
        {
          cwd: appDir,
          env,
          stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
          timeout: 30_000,
          killSignal: 'SIGKILL',
        },
      );
      let out = '';
      let err = '';
      child.stdout?.on('data', (chunk) => {
        out += chunk;
      });
      child.stderr?.on('data', (chunk) => {
        err += chunk;
      });
      const exit = once(child, 'close');
      cleanups.push(async () => {
        if (child.exitCode === null && child.signalCode === null)
          child.kill('SIGKILL');
        await exit;
      });
      return {
        child,
        exit,
        result: async () => {
          const [code] = await exit;
          if (code !== 0)
            throw new Error(`ops start exited ${code}: ${err || out}`);
          return JSON.parse(out);
        },
      };
    };
    try {
      const first = start(true);
      await Promise.race([
        once(
          /** @type {import('node:stream').Readable} */ (first.child.stdio[3]),
          'data',
        ),
        first.result().then(() => {
          throw new Error('Missing first-open pause.');
        }),
      ]);
      const second = start();
      await expect(
        createControlDBClient('lmdb', {
          path: control,
          readOnly: true,
          lockWaitMs: 100,
        }),
      ).rejects.toMatchObject({
        code: 'local-store-busy',
        holder: { pid: first.child.pid },
      });
      expect(existsSync(join(control, 'lmdb'))).toBe(false);
      first.child.kill(/** @type {NodeJS.Signals} */ (signal));
      if (signal === 'SIGKILL')
        await expect(first.exit).resolves.toEqual([null, signal]);
      const accepted = await second.result();
      const other = await (signal === 'SIGKILL' ? start() : first).result();
      expect(accepted.runId).toEqual(expect.any(String));
      expect(other.runId).toBe(accepted.runId);
      expect([accepted.reused, other.reused].sort()).toEqual([false, true]);
    } finally {
      await Promise.all(cleanups.map((cleanup) => cleanup()));
      fixture.cleanup();
    }
  },
  60_000,
);

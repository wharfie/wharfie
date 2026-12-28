import { expect, jest, test } from '@jest/globals';
import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createSourceOpsCommand } from '../../../src/cli/cmds/ops.js';
import { createManualLedgerRunId } from '../../../src/core/runtime/manual-ledger-run.js';
import { createIsolatedAuthoredAppFixture } from '../../helpers/isolated-authored-app.js';
import { runCliAsync } from '../../helpers/source-cli.js';

const helloWorld = fileURLToPath(
  new URL('../../fixtures/apps/authored-hello-world', import.meta.url),
);
const activity = ['--activity', 'echo-event', '--idempotency-key', 'noisy'];

test.each([
  ['run', 'COMPLETED'],
  ['submit', 'RUNNING'],
])(
  'ops %s, replay and list each emit one JSON value despite application diagnostics',
  async (command, status) => {
    const fixture = createIsolatedAuthoredAppFixture(helloWorld);
    const { appDir, root } = fixture;
    const env = {
      PATH: process.env.PATH,
      HOME: root,
      TMPDIR: root,
      NODE_ENV: 'development',
      WHARFIE_CONTROL_PATH: join(root, 'control'),
      WHARFIE_APPLICATION_STATE_PATH: join(root, 'application-state'),
    };
    /** @param {string[]} args */
    const json = async (args) => {
      const result = await runCliAsync(['ops', ...args, '--json'], env, appDir);
      expect(result.code).toBe(0);
      const receipt = JSON.parse(result.stdout);
      expect(result.stderr).toContain('import noise');
      expect(result.stderr).toContain('manifest noise');
      if (args[0] === 'run' && !receipt.reused) {
        expect(result.stderr).toContain('activity module noise');
        expect(result.stderr).toContain('handler noise');
      } else {
        expect(result.stderr).not.toContain('handler noise');
      }
      return receipt;
    };

    try {
      writeFileSync(
        join(appDir, 'diagnostic.js'),
        "process.stdout.write('import noise\\n');\n",
      );
      appendFileSync(
        join(appDir, 'wharfie.app.js'),
        "import './diagnostic.js';\nconsole.log('manifest noise');\n",
      );
      writeFileSync(
        join(appDir, 'activities.js'),
        `console.log('activity module noise');
         export async function echoEvent() {
           await new Promise((resolve) => setImmediate(resolve));
           process.stdout.write('handler noise\\n');
           return { ok: true };
         }\n`,
      );
      const args = [command, ...activity];
      const runId = createManualLedgerRunId({
        appId: 'hello-world-demo',
        idempotencyKey: 'noisy',
      });
      const receipt = await json(args);
      expect(receipt).toMatchObject({
        kind: `wharfie.execution-ledger.activity-${command}`,
        runId,
        runStatus: status,
        reused: false,
      });
      expect(await json(args)).toEqual({ ...receipt, reused: true });
      expect(await json(['list'])).toMatchObject({
        kind: 'wharfie.execution-ledger.run-page',
        items: [{ runId, status }],
      });

      for (const humanArgs of [args, ['list']]) {
        const human = await runCliAsync(['ops', ...humanArgs], env, appDir);
        expect(human.code).toBe(0);
        expect(human.stderr).toBe('');
        expect(human.stdout).toContain('import noise');
        expect(human.stdout).toContain('manifest noise');
        expect(human.stdout).toContain(runId);
      }
    } finally {
      fixture.cleanup();
    }
  },
  30_000,
);

test.each(['run', 'submit', 'list'])(
  'ops %s --json restores stdout when the manifest fails to load',
  async (command) => {
    const fixture = createIsolatedAuthoredAppFixture(helloWorld);
    const exitCode = process.exitCode;
    const stdout = jest.spyOn(process.stdout, 'write').mockReturnValue(true);
    const stderr = jest.spyOn(process.stderr, 'write').mockReturnValue(true);
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      writeFileSync(
        join(fixture.appDir, 'wharfie.app.js'),
        "process.stdout.write('before rejection\\n');\nthrow new Error('loader failed');\n",
      );
      const args = command === 'list' ? [] : activity;
      await createSourceOpsCommand().parseAsync(
        [command, ...args, '--dir', fixture.appDir, '--json'],
        { from: 'user' },
      );
      expect(process.exitCode).toBe(1);
      expect(error).toHaveBeenCalledTimes(1);
      expect(log).not.toHaveBeenCalled();
      expect(stdout).not.toHaveBeenCalled();
      expect(stderr.mock.calls[0][0]).toBe('before rejection\n');
      expect(process.stdout.write).toBe(stdout);
    } finally {
      jest.restoreAllMocks();
      process.exitCode = exitCode;
      fixture.cleanup();
    }
  },
);

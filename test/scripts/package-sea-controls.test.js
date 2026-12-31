import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  cpSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  SEA_CRASH_CASES,
  SEA_MIXED_SETTLEMENT_CRASH_CASES,
  SEA_SUCCESSOR_CRASH_CASES,
} from '../../scripts/packaging/sea/breakpoints.js';
import {
  spawnResidentService,
  stopResidentServiceForCleanup,
  waitForPausedStdoutByte,
  waitForResidentLifecycle,
} from '../../scripts/packaging/sea/children.js';
import {
  assertCompletedCases,
  cleanupWorkflowPause,
  resumeToSeaCrashBoundary,
  resumeToSeaSuccessorCrashBoundary,
} from '../../scripts/packaging/sea/inspector.js';
import { readPayloadStorageSnapshotForRuns } from '../../scripts/packaging/sea/payloads.js';

const service = {
  getExit: () => null,
  getOutput: () => ({ stdout: '', stderr: '' }),
};
const adapter = { name: 'adapter', breakpointId: 'a' };
const write = { name: 'write', breakpointId: 'w' };
const target = {
  name: 'commit',
  breakpointId: 't',
  breakpointIds: ['t', 'mapped'],
};
const forbidden = { name: 'activity', breakpointId: 'x' };

/** @param {string[][]} hits - Ordered protocol pauses. */
function inspector(...hits) {
  return {
    resume: jest.fn(async () => {}),
    waitForPause: async () => {
      const hitBreakpoints = hits.shift();
      if (!hitBreakpoints) throw new Error('Unexpected extra resume');
      return { hitBreakpoints };
    },
  };
}

/** @type {string[]} */
const roots = [];

/** @returns {string} - Isolated evidence directory. */
function workspace() {
  const directory = mkdtempSync(join(tmpdir(), 'wharfie-sea-controls-'));
  roots.push(directory);
  return directory;
}

afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

describe('relocated SEA evidence and process controls', () => {
  it('rejects missing or reordered completions with an intact case table', () => {
    const cases = SEA_MIXED_SETTLEMENT_CRASH_CASES;
    const labels = cases.map(({ label }) => label);
    assertCompletedCases(cases, labels);
    expect(() => assertCompletedCases(cases, labels.slice(0, -1))).toThrow();
    expect(() => assertCompletedCases(cases, labels.reverse())).toThrow();
  });

  it('requires a durable continuation marker after the single adapter hit', async () => {
    const marker = join(workspace(), 'continuation.json');
    const session = inspector(['a']);
    session.resume.mockImplementation(async () => {
      if (session.resume.mock.calls.length === 2)
        writeFileSync(marker, '{"nonce":"delivered"}');
    });
    let checks = 0;
    await expect(
      resumeToSeaCrashBoundary(
        session,
        {
          ...service,
          getExit() {
            // The marker is visible before the sync acknowledgement.
            if (++checks === 3) writeFileSync(`${marker}.synced`, '');
            return null;
          },
        },
        SEA_CRASH_CASES[7],
        adapter,
        null,
        marker,
      ),
    ).resolves.toEqual({ adapterEntries: 1, marker: { nonce: 'delivered' } });
    expect(session.resume).toHaveBeenCalledTimes(2);
    expect(checks).toBeGreaterThanOrEqual(3);
  });

  it('counts adapter and transaction separately and stops on the mapped target', async () => {
    const session = inspector(['a'], ['w'], ['mapped']);
    await expect(
      resumeToSeaSuccessorCrashBoundary(
        session,
        service,
        SEA_SUCCESSOR_CRASH_CASES[3],
        adapter,
        write,
        target,
        [forbidden],
      ),
    ).resolves.toEqual({ adapterEntries: 1, applicationStateWrites: 1 });
    expect(session.resume).toHaveBeenCalledTimes(3);
  });

  it.each([
    {
      reason: 'forbidden dispatch',
      hits: [['x']],
      message: 'forbidden execution path activity',
    },
    {
      reason: 'duplicate adapter entry',
      hits: [['a'], ['a']],
      message: 'successor adapter too often',
    },
    {
      reason: 'duplicate application-state write',
      hits: [['a'], ['w'], ['w']],
      message: 'application-state too often',
    },
    {
      reason: 'unrelated breakpoint at the target',
      hits: [['a'], ['w'], ['t', 'other']],
      message: 'outside breakpoint commit',
    },
    {
      reason: 'missing application-state write',
      hits: [['a'], ['t']],
      message: null,
    },
  ])('rejects a successor trace with $reason', async ({ hits, message }) => {
    await expect(
      resumeToSeaSuccessorCrashBoundary(
        inspector(...hits),
        service,
        SEA_SUCCESSOR_CRASH_CASES[3],
        adapter,
        write,
        target,
        [forbidden],
      ),
    ).rejects.toMatchObject(
      message
        ? { message: expect.stringContaining(message) }
        : { code: 'ERR_ASSERTION', actual: 0, expected: 1 },
    );
  });

  it('accounts for both aggregates and rejects a missing referenced payload', () => {
    const root = workspace();
    const storage = { kind: 'wharfie.local-content-addressed.v1' };
    const runs = ['source', 'target'].map((key) => ({
      events: [{ storage: { ...storage, key } }],
    }));
    for (const key of ['source', 'target', 'orphan'])
      writeFileSync(join(root, key), key);
    const before = readPayloadStorageSnapshotForRuns(root, runs);
    expect(before.reachable).toEqual(['source', 'target']);
    expect(before.orphans).toEqual(['orphan']);
    writeFileSync(join(root, 'target'), 'edited');
    expect(readPayloadStorageSnapshotForRuns(root, runs).files).not.toEqual(
      before.files,
    );
    rmSync(join(root, 'target'));
    expect(() => readPayloadStorageSnapshotForRuns(root, runs)).toThrow(
      'missing payload file: target',
    );
  });

  it('propagates a failed READY proof without retrying admission', async () => {
    const read = jest.fn(async () => ({ status: 'READY' }));
    await expect(
      waitForResidentLifecycle(
        {
          read,
          assertReady: async () => {
            throw new Error('wrong adopted pin');
          },
        },
        (snapshot) => snapshot?.status === 'READY',
        service,
        'READY',
      ),
    ).rejects.toThrow('wrong adopted pin');
    expect(read).toHaveBeenCalledTimes(1);
  });

  const itOnUnix = process.platform === 'win32' ? it.skip : it;
  itOnUnix(
    'seeds and reopens both revisions through the installed module graph',
    () => {
      const root = workspace();
      const repo = fileURLToPath(new URL('../../', import.meta.url));
      cpSync(join(repo, 'src'), join(root, 'src'), { recursive: true });
      copyFileSync(join(repo, 'package.json'), join(root, 'package.json'));
      symlinkSync(join(repo, 'node_modules'), join(root, 'node_modules'));
      // Import installed modules in Node's own loader, not the Jest VM. Keep
      // the two writers sequential and reopen through the other reader.
      const result = spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '--eval',
          `
        import assert from 'node:assert/strict';
        import { createResidentFixture } from ${JSON.stringify(
          new URL('../../scripts/packaging/sea/resident.js', import.meta.url)
            .href,
        )};
        import { observerControlReads } from ${JSON.stringify(
          new URL(
            '../../scripts/packaging/sea/installed-store.js',
            import.meta.url,
          ).href,
        )};
        const appId = 'portable-app';
        const packagedRevisionId = 'wrv1_' + Buffer.alloc(32, 1).toString('base64url');
        const resident = await createResidentFixture({
          cleanRunDirectory: process.cwd(), installedPackageRoot: process.cwd(),
          cleanEnvironment: {}, appId, packagedRevisionId,
        });
        const {ledgerFixture: current, operatorLedgerFixture: prior} = resident;
        assert.notEqual(resident.historicalOperatorRevisionId, packagedRevisionId);
        const first = await current.createClaimedRun(appId, 'first');
        const second = await prior.createClaimedRun(appId, 'second');
        assert.equal((await prior.readRun(first)).run.revisionId, packagedRevisionId);
        assert.equal((await current.readRun(second)).run.revisionId, resident.historicalOperatorRevisionId);
        assert.equal(await resident.lifecycleObserver.read(), null);
        assert.ok(observerControlReads.directWithoutHost > 0);
        assert.equal(observerControlReads.hosted, 0);
        assert.equal(observerControlReads.directWhilePaused, 0);
        console.log('reopened');
        `,
        ],
        { cwd: root, encoding: 'utf8', timeout: 30000 },
      );
      expect(result.error).toBeUndefined();
      if (result.status !== 0) throw new Error(result.stderr);
      expect(result.stdout.trim()).toBe('reopened');
    },
    45000,
  );

  itOnUnix(
    'reaps a paused child before detaching when the boundary assertion fails',
    async () => {
      const child = spawnResidentService(process.execPath, {
        cwd: workspace(),
        env: {},
        args: ['-e', "process.stdout.write('x'); setInterval(() => {}, 1000)"],
        consumeStdout: false,
      });
      const close = jest.fn(() =>
        expect(child.getExit()?.signal).toBe('SIGKILL'),
      );
      async function verify() {
        try {
          await waitForPausedStdoutByte(child);
          throw new Error('wrong workflow version');
        } finally {
          await cleanupWorkflowPause({ service: child, inspector: { close } });
        }
      }
      await expect(verify()).rejects.toThrow('wrong workflow version');
      expect(close).toHaveBeenCalledTimes(1);
    },
  );

  itOnUnix(
    'pauses a real child after one response byte and reaps it during cleanup',
    async () => {
      const child = spawnResidentService(process.execPath, {
        cwd: workspace(),
        env: {},
        args: ['-e', "process.stdout.write('{' + 'x'.repeat(4 * 1024 * 1024))"],
        consumeStdout: false,
      });
      try {
        expect(await waitForPausedStdoutByte(child)).toEqual(Buffer.from('{'));
        expect(child.child.stdout?.isPaused()).toBe(true);
        expect(child.getExit()).toBeNull();
      } finally {
        await stopResidentServiceForCleanup(child);
      }
      expect(child.getExit()).toEqual({ code: null, signal: 'SIGKILL' });
      expect(child.child.stdout?.destroyed).toBe(true);
      expect(child.child.stderr?.destroyed).toBe(true);
    },
  );
});

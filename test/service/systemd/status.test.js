import { describe, expect, it } from '@jest/globals';
import { promises as fsp } from 'node:fs';

import { inspectArtifactBytes } from '../../../src/host/packaged-artifact.js';
import { REVISION_ID, APP_ID, createHarness } from './manager-fixture.js';

describe('systemd user service manager', () => {
  it('serializes status without materializing absent service state', async () => {
    const harness = await createHarness();
    const desired = await inspectArtifactBytes(harness.artifactPath);
    harness.calls.length = 0;

    const status = await harness.operator.status();
    expect(status).toMatchObject({
      schemaVersion: 3,
      health: 'absent',
      installation: { state: 'absent' },
      activation: null,
      desiredConvergence: {
        schemaVersion: 1,
        kind: 'wharfie.service.desired-convergence',
        appId: APP_ID,
        unit: harness.layout.unitName,
        desired: {
          artifactId: desired.artifactId,
          revisionId: REVISION_ID,
        },
        disposition: 'authorized',
        basis: 'physical-absence',
      },
    });
    expect(Object.keys(status.desiredConvergence).sort()).toEqual(
      [
        'appId',
        'basis',
        'desired',
        'disposition',
        'kind',
        'schemaVersion',
        'unit',
      ].sort(),
    );
    expect(
      harness.calls.filter(
        (/** @type {{command: string, args: string[]}} */ call) =>
          call.command === 'systemctl' &&
          ['daemon-reload', 'enable', 'start', 'stop'].includes(call.args[1]),
      ),
    ).toEqual([]);
    expect(harness.acquireOperationLock).toHaveBeenCalledTimes(1);
    expect(harness.acquireOperationLock).toHaveBeenCalledWith({
      serviceRoot: harness.layout.serviceRoot,
      uid: 1000,
    });
    expect(harness.releaseOperationLock).toHaveBeenCalledTimes(1);
    await expect(fsp.stat(harness.layout.serviceRoot)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(fsp.stat(harness.layout.controlPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it.each(['current', 'previous'])(
    'degrades status when the installed %s release disagrees with ACTIVE state',
    async (mismatchedField) => {
      const harness = await createHarness();
      const source = await inspectArtifactBytes(harness.artifactPath);
      await harness.operator.install();
      await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
      const target = await inspectArtifactBytes(harness.artifactPath);
      await harness.operator.update();
      const installation = JSON.parse(
        await fsp.readFile(harness.layout.installationPath, 'utf8'),
      );
      if (mismatchedField === 'current') {
        [installation.current, installation.previous] = [
          installation.previous,
          installation.current,
        ];
      } else {
        installation.previous = null;
      }
      await fsp.writeFile(
        harness.layout.installationPath,
        `${JSON.stringify(installation, null, 2)}\n`,
      );

      const status = await harness.operator.status();
      expect(status).toMatchObject({
        health: 'degraded',
        integrity: { status: 'invalid' },
        activation: {
          phase: 'ACTIVE',
          action: null,
          selected: {
            artifactId: target.artifactId,
            revisionId: REVISION_ID,
          },
          rollback: {
            artifactId: source.artifactId,
            revisionId: REVISION_ID,
          },
        },
      });
    },
  );

  it('reports QUIESCING as degraded and refuses a concurrent manual stop', async () => {
    let interruptQuiescence = false;
    const harness = await createHarness({
      listRuns: async () => {
        if (interruptQuiescence) {
          throw new Error('quiescence observation interrupted');
        }
        return { items: [] };
      },
    });
    await harness.operator.install();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    interruptQuiescence = true;

    await expect(harness.operator.update()).rejects.toMatchObject({
      code: 'systemd-user-service-activation-recovery-required',
    });
    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'degraded',
      integrity: { status: 'verified' },
      activation: { phase: 'QUIESCING', action: 'update' },
      desiredConvergence: {
        disposition: 'authorized',
        basis: 'durable-change',
      },
    });
    harness.calls.length = 0;
    await expect(harness.operator.stop()).rejects.toMatchObject({
      code: 'systemd-user-service-activation-recovery-required',
      remediation: 'Run service recover before retrying activation.',
    });
    expect(harness.state.active).toBe(true);
    expect(harness.calls).not.toEqual(
      expect.arrayContaining([
        {
          command: 'systemctl',
          args: ['--user', 'stop', harness.layout.unitName],
        },
      ]),
    );
    interruptQuiescence = false;
    await expect(harness.operator.recover()).resolves.toMatchObject({
      outcome: 'target-active',
    });
  });

  it('classifies a systemd-active process with stale durable ownership as degraded', async () => {
    const harness = await createHarness();
    await harness.operator.install();
    harness.state.runtimeMode = 'stale-session';

    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'degraded',
      systemd: { activeState: 'active' },
      runtime: { status: 'READY', session: 'absent' },
    });
  });

  it.each(['null', 'stopped'])(
    'does not authorize a live MainPID with %s runtime ownership',
    async (runtimeMode) => {
      const harness = await createHarness();
      await harness.operator.install();
      harness.state.runtimeMode = runtimeMode;

      await expect(harness.operator.status()).resolves.toMatchObject({
        systemd: { activeState: 'active', mainPid: 4321 },
        desiredConvergence: {
          disposition: 'conflict',
          basis: null,
        },
      });
    },
  );

  it('requires the durable resident to run the exact installed artifact', async () => {
    const harness = await createHarness();
    const installed = await harness.operator.install();
    harness.state.runtimeMode = 'wrong-artifact';

    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'degraded',
      installation: { activeArtifactId: installed.activeArtifactId },
      runtime: {
        status: 'READY',
        revisionId: REVISION_ID,
        session: 'active',
      },
    });
    const status = await harness.operator.status();
    expect(status.runtime.artifactId).not.toBe(installed.activeArtifactId);
  });

  it('rejects a live rollback release even though activation retains its authority', async () => {
    const harness = await createHarness();
    const source = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.install();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    const target = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.update();
    harness.state.runtimeArtifactId = source.artifactId;

    await expect(harness.operator.status()).resolves.toMatchObject({
      activation: {
        selected: { artifactId: target.artifactId },
        rollback: { artifactId: source.artifactId },
      },
      runtime: {
        artifactId: source.artifactId,
        session: 'active',
        processId: 4321,
      },
      desiredConvergence: {
        disposition: 'conflict',
        basis: null,
      },
    });
  });

  it('requires the live durable resident to be systemd MainPID', async () => {
    const harness = await createHarness();
    await harness.operator.install();
    harness.state.runtimeMode = 'wrong-process';

    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'degraded',
      systemd: { activeState: 'active', mainPid: 4321 },
      runtime: { status: 'READY', session: 'active', processId: 9876 },
      desiredConvergence: {
        disposition: 'conflict',
        basis: null,
      },
    });
  });

  it('reports unknown desired convergence when the manager cannot be observed', async () => {
    const harness = await createHarness();
    await harness.operator.install();
    harness.state.failUnitShow = true;

    await expect(harness.operator.status()).resolves.toMatchObject({
      systemd: { loadState: 'unavailable' },
      desiredConvergence: {
        disposition: 'unknown',
        basis: null,
      },
    });
  });

  it('degrades a live service that is no longer boot-enabled', async () => {
    const harness = await createHarness();
    await harness.operator.install();
    harness.state.enabled = false;

    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'degraded',
      persistence: {
        linger: true,
        unitEnabled: false,
        bootEnabled: false,
      },
    });

    harness.state.enabled = true;
    harness.state.linger = false;
    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'degraded',
      persistence: {
        linger: false,
        unitEnabled: true,
        bootEnabled: false,
      },
    });
  });

  it('reports supervisor failure before a stale durable STARTING state', async () => {
    const harness = await createHarness();
    await harness.operator.install();
    harness.state.systemdMode = 'failed';
    harness.state.runtimeMode = 'starting';

    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'failed',
      systemd: { activeState: 'failed', result: 'failed' },
      runtime: { status: 'STARTING' },
    });
  });

  it('reports missing uninstall receipt state as corruption while activation remains ACTIVE', async () => {
    const harness = await createHarness();
    await harness.operator.install();
    await harness.operator.uninstall();
    await fsp.unlink(harness.layout.installationPath);

    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'degraded',
      integrity: { status: 'invalid' },
      installation: { state: 'absent' },
      wiring: { state: 'absent' },
      activation: { phase: 'ACTIVE' },
    });
  });
});

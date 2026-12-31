import { describe, expect, it, jest } from '@jest/globals';
import { promises as fsp } from 'node:fs';
import path from 'node:path';

import { inspectArtifactBytes } from '../../../src/host/packaged-artifact.js';
import { createSystemdUserServiceUnit } from '../../../src/service/systemd/systemd-user-service.js';
import {
  REVISION_ID,
  APP_ID,
  createHarness,
  eraseActivationRecord,
} from './manager-fixture.js';

describe('systemd user service manager', () => {
  it('prunes only verified releases outside selected and rollback authority', async () => {
    const harness = await createHarness();
    const source = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.install();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    const rollback = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.update();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v3');
    const selected = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.update();
    harness.calls.length = 0;
    harness.acquireOperationLock.mockClear();
    harness.releaseOperationLock.mockClear();

    await expect(harness.operator.prune()).resolves.toEqual({
      schemaVersion: 1,
      kind: 'wharfie.service.release-prune',
      action: 'prune',
      requestStatus: 'fulfilled',
      appId: APP_ID,
      outcome: 'pruned',
      installationState: 'installed',
      selected: {
        artifactId: selected.artifactId,
        revisionId: REVISION_ID,
      },
      rollback: {
        artifactId: rollback.artifactId,
        revisionId: REVISION_ID,
      },
      scannedReleaseCount: 3,
      retainedReleaseCount: 2,
      remainingReleaseCount: 2,
      removed: [
        {
          artifactId: source.artifactId,
          revisionId: REVISION_ID,
          artifactBytes: Buffer.byteLength('packaged-artifact-v1'),
        },
      ],
      removedCount: 1,
      removedArtifactBytes: Buffer.byteLength('packaged-artifact-v1'),
      resumedPruneCount: 0,
      recoveredStagingCount: 0,
    });
    await expect(
      fsp.stat(path.join(harness.layout.releasesRoot, source.artifactId)),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(
      fsp.readFile(
        path.join(harness.layout.releasesRoot, rollback.artifactId, 'app'),
        'utf8',
      ),
    ).resolves.toBe('packaged-artifact-v2');
    await expect(
      fsp.readFile(
        path.join(harness.layout.releasesRoot, selected.artifactId, 'app'),
        'utf8',
      ),
    ).resolves.toBe('packaged-artifact-v3');
    expect(harness.acquireOperationLock).toHaveBeenCalledTimes(1);
    expect(harness.releaseOperationLock).toHaveBeenCalledTimes(1);
    expect(
      harness.calls.filter(
        (/** @type {{command: string, args: string[]}} */ call) =>
          call.command === 'systemctl' && !['show'].includes(call.args[1]),
      ),
    ).toEqual([]);

    await expect(harness.operator.rollback()).resolves.toMatchObject({
      activeArtifactId: rollback.artifactId,
      rollbackArtifactId: selected.artifactId,
    });
  });

  it('makes release pruning idempotent after the protected pair remains', async () => {
    const harness = await createHarness();
    await harness.operator.install();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    await harness.operator.update();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v3');
    await harness.operator.update();
    await harness.operator.prune();

    await expect(harness.operator.prune()).resolves.toMatchObject({
      kind: 'wharfie.service.release-prune',
      outcome: 'nothing-to-prune',
      scannedReleaseCount: 2,
      retainedReleaseCount: 2,
      remainingReleaseCount: 2,
      removed: [],
      removedCount: 0,
      removedArtifactBytes: 0,
      resumedPruneCount: 0,
      recoveredStagingCount: 0,
    });
  });

  it('refuses prune from a rollback SEA before touching an old candidate', async () => {
    const harness = await createHarness();
    const source = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.install();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    await harness.operator.update();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v3');
    await harness.operator.update();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');

    await expect(harness.operator.prune()).rejects.toMatchObject({
      code: 'systemd-user-service-prune-state-conflict',
    });
    await expect(
      fsp.readFile(
        path.join(harness.layout.releasesRoot, source.artifactId, 'app'),
        'utf8',
      ),
    ).resolves.toBe('packaged-artifact-v1');
  });

  it('prunes an inert uninstalled projection without recreating service wiring', async () => {
    const harness = await createHarness();
    const source = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.install();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    await harness.operator.update();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v3');
    await harness.operator.update();
    await harness.operator.uninstall();
    harness.state.runtimeMode = 'null';
    harness.calls.length = 0;

    await expect(harness.operator.prune()).resolves.toMatchObject({
      outcome: 'pruned',
      installationState: 'uninstalled',
      scannedReleaseCount: 3,
      retainedReleaseCount: 2,
      remainingReleaseCount: 2,
      removed: [{ artifactId: source.artifactId }],
    });
    await expect(fsp.stat(harness.layout.currentLink)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(fsp.stat(harness.layout.unitPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(
      harness.calls.filter(
        (/** @type {{command: string, args: string[]}} */ call) =>
          call.command === 'systemctl' && !['show'].includes(call.args[1]),
      ),
    ).toEqual([]);
  });

  it('refuses in-flight activation and unknown release entries before deletion', async () => {
    const interrupted = await createHarness();
    await interrupted.operator.install();
    await fsp.writeFile(interrupted.artifactPath, 'packaged-artifact-v2');
    interrupted.state.failDaemonReloadOnce = true;
    await expect(interrupted.operator.update()).rejects.toBeDefined();

    await expect(interrupted.operator.prune()).rejects.toMatchObject({
      code: 'systemd-user-service-prune-recovery-required',
    });

    const corrupt = await createHarness();
    const source = await inspectArtifactBytes(corrupt.artifactPath);
    await corrupt.operator.install();
    await fsp.writeFile(corrupt.artifactPath, 'packaged-artifact-v2');
    await corrupt.operator.update();
    await fsp.writeFile(corrupt.artifactPath, 'packaged-artifact-v3');
    await corrupt.operator.update();
    await fsp.mkdir(path.join(corrupt.layout.releasesRoot, 'unknown-entry'));

    await expect(corrupt.operator.prune()).rejects.toMatchObject({
      code: 'systemd-user-service-prune-release-invalid',
    });
    await expect(
      fsp.readFile(
        path.join(corrupt.layout.releasesRoot, source.artifactId, 'app'),
        'utf8',
      ),
    ).resolves.toBe('packaged-artifact-v1');
  });

  it('resumes an authenticated rename-first prune tombstone after interruption', async () => {
    let interruptTombstoneRemoval = false;
    const fsOps = /** @type {typeof fsp} */ (
      Object.assign(Object.create(fsp), {
        async unlink(/** @type {import('node:fs').PathLike} */ filePath) {
          if (
            interruptTombstoneRemoval &&
            String(filePath).includes('.wharfie-release-prune-v1.') &&
            path.basename(String(filePath)) === 'app'
          ) {
            interruptTombstoneRemoval = false;
            throw new Error('injected prune interruption');
          }
          return await fsp.unlink(filePath);
        },
      })
    );
    const harness = await createHarness({ fsOps });
    const source = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.install();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    await harness.operator.update();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v3');
    await harness.operator.update();
    interruptTombstoneRemoval = true;

    await expect(harness.operator.prune()).rejects.toMatchObject({
      code: 'systemd-user-service-prune-incomplete',
      remediation: 'Retry service prune from the exact selected SEA.',
    });
    const interruptedNames = await fsp.readdir(harness.layout.releasesRoot);
    expect(
      interruptedNames.some((name) =>
        name.startsWith('.wharfie-release-prune-v1.'),
      ),
    ).toBe(true);
    expect(interruptedNames).not.toContain(source.artifactId);

    await expect(harness.operator.prune()).resolves.toMatchObject({
      outcome: 'pruned',
      scannedReleaseCount: 2,
      retainedReleaseCount: 2,
      remainingReleaseCount: 2,
      removed: [],
      removedCount: 0,
      removedArtifactBytes: 0,
      resumedPruneCount: 1,
      recoveredStagingCount: 0,
    });
    expect(await fsp.readdir(harness.layout.releasesRoot)).toHaveLength(2);
  });

  it('classifies missing activation without futile transition-recovery guidance', async () => {
    const harness = await createHarness();
    await harness.operator.install();
    await eraseActivationRecord(harness);

    await expect(harness.operator.prune()).rejects.toMatchObject({
      code: 'systemd-user-service-prune-state-conflict',
      message: expect.stringMatching(/service install or service converge/u),
      remediation:
        'Run service install or service converge from the exact selected SEA before retrying service prune.',
    });
    try {
      await harness.operator.prune();
      throw new Error('expected prune to reject');
    } catch (error) {
      expect(/** @type {any} */ (error).remediation).not.toContain(
        'service recover',
      );
    }
  });

  it('wraps native prune failures without exposing their paths', async () => {
    let failInspection = false;
    const secretPath = '/private/secret-release/app';
    const injectedInspector = async (/** @type {string} */ artifactPath) => {
      if (failInspection) {
        throw Object.assign(new Error(`failed to inspect ${secretPath}`), {
          name: 'SystemdUserServiceReleasePruneError',
          code: 'systemd-user-service-prune-incomplete',
        });
      }
      return await inspectArtifactBytes(artifactPath);
    };
    const harness = await createHarness({
      inspectArtifactBytes: injectedInspector,
    });
    await harness.operator.install();
    failInspection = true;

    try {
      await harness.operator.prune();
      throw new Error('expected prune to reject');
    } catch (error) {
      expect(error).toMatchObject({
        code: 'systemd-user-service-prune-operation-failed',
        message:
          'Systemd user-service release pruning failed before a safe result was available.',
      });
      expect(/** @type {Error} */ (error).message).not.toContain(secretPath);
      expect(
        /** @type {Error & {cause?: Error}} */ (error).cause?.message,
      ).toContain(secretPath);
    }
  });

  it('refuses uninstall while durable activation convergence is in flight', async () => {
    const harness = await createHarness();
    await harness.operator.install();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    harness.state.failDaemonReloadOnce = true;
    await expect(harness.operator.update()).rejects.toThrow(
      /daemon reload interrupted/,
    );

    await expect(harness.operator.uninstall()).rejects.toThrow(
      /activation is in flight.*recover/,
    );
    await expect(fsp.stat(harness.layout.unitPath)).resolves.toBeDefined();
    await expect(harness.operator.recover()).resolves.toMatchObject({
      outcome: 'target-active',
    });
  });

  it('reports and removes active managed wiring orphaned by a missing receipt', async () => {
    const harness = await createHarness();
    const installed = await harness.operator.install();
    const retainedRelease = path.join(
      harness.layout.releasesRoot,
      installed.activeArtifactId,
      'app',
    );
    const retainedState = path.join(harness.layout.stateRoot, 'orphan-marker');
    await fsp.writeFile(retainedState, 'durable');
    await fsp.unlink(harness.layout.installationPath);

    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'degraded',
      installation: { state: 'absent' },
      systemd: { activeState: 'active', fragmentPath: harness.layout.unitPath },
      runtime: {
        status: 'READY',
        artifactId: installed.activeArtifactId,
        session: 'active',
        processId: 4321,
      },
      wiring: {
        state: 'orphaned',
        unitFile: 'managed',
        effectiveUnit: 'managed',
        cleanupPending: false,
      },
    });

    await expect(harness.operator.uninstall()).resolves.toMatchObject({
      action: 'uninstall',
      outcome: 'orphan-reconciled',
      health: 'absent',
    });
    await expect(fsp.readFile(retainedRelease, 'utf8')).resolves.toBe(
      'packaged-artifact-v1',
    );
    await expect(fsp.readFile(retainedState, 'utf8')).resolves.toBe('durable');
    await expect(fsp.stat(harness.layout.unitPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(fsp.lstat(harness.layout.currentLink)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'absent',
      installation: {
        state: 'uninstalled',
        lastArtifactId: installed.activeArtifactId,
      },
      systemd: { loadState: 'not-found' },
      wiring: {
        state: 'absent',
        unitFile: 'absent',
        effectiveUnit: 'absent',
        cleanupPending: false,
      },
    });
  });

  it('reports and removes a verified selector left without unit wiring or a receipt', async () => {
    const harness = await createHarness();
    const installed = await harness.operator.install();
    await fsp.unlink(harness.layout.installationPath);
    await fsp.unlink(harness.layout.unitPath);
    await harness.execute('systemctl', ['--user', 'daemon-reload']);

    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'degraded',
      installation: { state: 'absent' },
      systemd: { loadState: 'not-found' },
      wiring: {
        state: 'orphaned',
        unitFile: 'absent',
        selection: 'managed',
        effectiveUnit: 'absent',
        cleanupPending: false,
      },
    });
    await expect(harness.operator.uninstall()).resolves.toMatchObject({
      outcome: 'orphan-reconciled',
      health: 'absent',
    });
    await expect(fsp.lstat(harness.layout.currentLink)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(
      fsp.readFile(harness.layout.installationPath, 'utf8'),
    ).resolves.toContain(installed.activeArtifactId);
  });

  it('refuses identity-less orphan cleanup when durable app state remains', async () => {
    const harness = await createHarness();
    await harness.operator.install();
    const retainedState = path.join(
      harness.layout.stateRoot,
      'identity-required',
    );
    await fsp.writeFile(retainedState, 'durable');
    await fsp.unlink(harness.layout.installationPath);
    await fsp.unlink(harness.layout.currentLink);
    harness.calls.length = 0;

    await expect(harness.operator.uninstall()).rejects.toThrow(
      /durable application state exists without a verified release identity/i,
    );
    await expect(fsp.readFile(retainedState, 'utf8')).resolves.toBe('durable');
    await expect(fsp.stat(harness.layout.unitPath)).resolves.toBeDefined();
    expect(harness.calls).not.toEqual(
      expect.arrayContaining([
        {
          command: 'systemctl',
          args: ['--user', 'disable', '--now', harness.layout.unitName],
        },
      ]),
    );
  });

  it('removes identity-less exact unit wiring when no managed state exists', async () => {
    const harness = await createHarness();
    const staleMarkerTemp = path.join(
      harness.layout.serviceRoot,
      '..uninstalling.json.00000000-0000-4000-8000-000000000000.tmp',
    );
    await fsp.mkdir(harness.layout.serviceRoot, {
      recursive: true,
      mode: 0o700,
    });
    await fsp.writeFile(staleMarkerTemp, '{', { mode: 0o600 });
    await fsp.mkdir(path.dirname(harness.layout.unitPath), {
      recursive: true,
      mode: 0o700,
    });
    await fsp.writeFile(
      harness.layout.unitPath,
      createSystemdUserServiceUnit({ layout: harness.layout }),
      { mode: 0o600 },
    );
    await harness.execute('systemctl', ['--user', 'daemon-reload']);
    harness.state.active = true;
    harness.state.enabled = true;

    await expect(harness.operator.uninstall()).resolves.toMatchObject({
      outcome: 'orphan-reconciled',
      health: 'absent',
    });
    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'absent',
      installation: { state: 'absent' },
      wiring: {
        state: 'absent',
        unitFile: 'absent',
        selection: 'absent',
        effectiveUnit: 'absent',
      },
    });
    await expect(fsp.stat(staleMarkerTemp)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('never stops or uninstalls a foreign effective unit with the same name', async () => {
    const harness = await createHarness();
    await harness.operator.install();
    harness.state.fragmentPath =
      '/etc/systemd/user/wharfie-service-demo.service';

    await expect(harness.operator.stop()).rejects.toThrow(
      /different unit or additional drop-ins/,
    );
    await expect(harness.operator.uninstall()).rejects.toThrow(
      /unit name is already claimed/,
    );
    expect(harness.state.active).toBe(true);
    await expect(fsp.stat(harness.layout.unitPath)).resolves.toMatchObject({
      mode: expect.any(Number),
    });
    await expect(fsp.stat(harness.layout.uninstallPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('refuses stop but reloads stale manager state before uninstall', async () => {
    const harness = await createHarness();
    await harness.operator.install();
    harness.state.needDaemonReload = true;

    await expect(harness.operator.stop()).rejects.toThrow(
      /unit cache is stale/,
    );
    await expect(harness.operator.uninstall()).resolves.toMatchObject({
      outcome: 'uninstalled',
      health: 'absent',
    });
    expect(harness.state.active).toBe(false);
    expect(harness.calls).toEqual(
      expect.arrayContaining([
        { command: 'systemctl', args: ['--user', 'daemon-reload'] },
      ]),
    );
  });

  it('uninstalls manager wiring while preserving immutable releases and durable state', async () => {
    const harness = await createHarness();
    const installed = await harness.operator.install();
    const retainedRelease = path.join(
      harness.layout.releasesRoot,
      installed.activeArtifactId,
      'app',
    );
    await fsp.writeFile(
      path.join(harness.layout.stateRoot, 'retained-marker'),
      'durable',
    );

    await expect(harness.operator.uninstall()).resolves.toMatchObject({
      action: 'uninstall',
      outcome: 'uninstalled',
      health: 'absent',
      preserved: {
        releases: harness.layout.releasesRoot,
        state: harness.layout.stateRoot,
      },
    });
    await expect(fsp.readFile(retainedRelease, 'utf8')).resolves.toBe(
      'packaged-artifact-v1',
    );
    await expect(
      fsp.readFile(
        path.join(harness.layout.stateRoot, 'retained-marker'),
        'utf8',
      ),
    ).resolves.toBe('durable');
    await expect(fsp.stat(harness.layout.unitPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    const retainedInstallation = JSON.parse(
      await fsp.readFile(harness.layout.installationPath, 'utf8'),
    );
    expect(retainedInstallation).toMatchObject({
      state: 'uninstalled',
      current: {
        artifactId: installed.activeArtifactId,
        revisionId: REVISION_ID,
      },
    });
    await expect(harness.operator.status()).resolves.toMatchObject({
      installation: {
        state: 'uninstalled',
        lastArtifactId: installed.activeArtifactId,
        lastRevisionId: REVISION_ID,
      },
      wiring: {
        state: 'absent',
        unitFile: 'absent',
        effectiveUnit: 'absent',
        cleanupPending: false,
      },
      health: 'absent',
    });
    await expect(harness.operator.uninstall()).resolves.toMatchObject({
      outcome: 'already-uninstalled',
      health: 'absent',
    });
    await expect(harness.operator.start()).rejects.toThrow(/not installed/);
  });

  it('reconverges a tombstone after exact managed unit wiring is resurrected', async () => {
    const harness = await createHarness();
    const installed = await harness.operator.install();
    const retainedRelease = path.join(
      harness.layout.releasesRoot,
      installed.activeArtifactId,
      'app',
    );
    const retainedState = path.join(
      harness.layout.stateRoot,
      'resurrection-marker',
    );
    await fsp.writeFile(retainedState, 'durable');
    await harness.operator.uninstall();
    await fsp.writeFile(
      harness.layout.unitPath,
      createSystemdUserServiceUnit({ layout: harness.layout }),
      { mode: 0o600 },
    );
    harness.state.needDaemonReload = true;
    await harness.execute('systemctl', ['--user', 'daemon-reload']);
    harness.state.active = true;
    harness.state.enabled = true;
    harness.calls.length = 0;

    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'degraded',
      installation: { state: 'uninstalled' },
      wiring: {
        state: 'orphaned',
        unitFile: 'managed',
        effectiveUnit: 'managed',
        cleanupPending: false,
      },
    });
    await expect(harness.operator.uninstall()).resolves.toMatchObject({
      outcome: 'orphan-reconciled',
      health: 'absent',
    });
    await expect(fsp.readFile(retainedRelease, 'utf8')).resolves.toBe(
      'packaged-artifact-v1',
    );
    await expect(fsp.readFile(retainedState, 'utf8')).resolves.toBe('durable');
    await expect(fsp.stat(harness.layout.unitPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'absent',
      installation: { state: 'uninstalled' },
      systemd: { loadState: 'not-found' },
      wiring: { state: 'absent' },
    });
  });

  it('refuses cached managed wiring when both local unit bytes and receipt are missing', async () => {
    const harness = await createHarness();
    const installed = await harness.operator.install();
    const retainedRelease = path.join(
      harness.layout.releasesRoot,
      installed.activeArtifactId,
      'app',
    );
    await fsp.unlink(harness.layout.unitPath);
    await fsp.unlink(harness.layout.installationPath);
    harness.state.needDaemonReload = true;
    harness.state.retainActiveWhenUnitMissingOnReload = true;
    harness.calls.length = 0;

    await expect(harness.operator.uninstall()).rejects.toThrow(
      /cached a unit whose local bytes cannot be verified/,
    );
    expect(harness.calls).not.toEqual(
      expect.arrayContaining([
        { command: 'systemctl', args: ['--user', 'daemon-reload'] },
        {
          command: 'systemctl',
          args: ['--user', 'disable', '--now', harness.layout.unitName],
        },
      ]),
    );
    await expect(fsp.readFile(retainedRelease, 'utf8')).resolves.toBe(
      'packaged-artifact-v1',
    );
    await expect(fsp.readlink(harness.layout.currentLink)).resolves.toBe(
      path.join('releases', installed.activeArtifactId),
    );
    await expect(fsp.stat(harness.layout.uninstallPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('restores authorized missing unit bytes before reloading an active service', async () => {
    const harness = await createHarness({
      retainActiveWhenUnitMissingOnReload: true,
    });
    await harness.operator.install();
    await fsp.unlink(harness.layout.unitPath);
    harness.state.needDaemonReload = true;
    harness.calls.length = 0;

    await expect(harness.operator.uninstall()).resolves.toMatchObject({
      outcome: 'uninstalled',
      health: 'absent',
    });
    expect(harness.calls).toEqual(
      expect.arrayContaining([
        { command: 'systemctl', args: ['--user', 'daemon-reload'] },
        {
          command: 'systemctl',
          args: ['--user', 'disable', '--now', harness.layout.unitName],
        },
      ]),
    );
    expect(harness.state.active).toBe(false);
  });

  it('serializes clean absent uninstall and establishes disk and manager absence', async () => {
    const harness = await createHarness();

    await expect(harness.operator.uninstall()).resolves.toMatchObject({
      outcome: 'already-uninstalled',
    });
    expect(harness.acquireOperationLock).toHaveBeenCalledTimes(1);
    await expect(fsp.stat(harness.layout.unitPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(fsp.lstat(harness.layout.currentLink)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(
      fsp.stat(harness.layout.installationPath),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'absent',
      installation: { state: 'absent' },
      systemd: { loadState: 'not-found' },
      wiring: {
        state: 'absent',
        unitFile: 'absent',
        effectiveUnit: 'absent',
        cleanupPending: false,
      },
    });
  });

  it('retains its cleanup marker when removing the fixed unit reveals a lower-priority foreign unit', async () => {
    const harness = await createHarness();
    const installed = await harness.operator.install();
    const lowerPriorityDirectory = path.join(
      harness.root,
      'lower-priority-systemd-user',
    );
    const foreignPath = path.join(
      lowerPriorityDirectory,
      harness.layout.unitName,
    );
    harness.state.unitPaths.push(lowerPriorityDirectory);
    harness.state.revealForeignUnitPathAfterRemoval = foreignPath;

    await expect(harness.operator.uninstall()).rejects.toThrow(
      /exposed another or stale unit/,
    );
    await expect(fsp.stat(harness.layout.unitPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(fsp.readFile(foreignPath, 'utf8')).resolves.toContain(
      'Description=foreign',
    );
    await expect(fsp.stat(harness.layout.uninstallPath)).resolves.toBeDefined();
    await expect(fsp.readlink(harness.layout.currentLink)).resolves.toBe(
      path.join('releases', installed.activeArtifactId),
    );
    const installation = JSON.parse(
      await fsp.readFile(harness.layout.installationPath, 'utf8'),
    );
    expect(installation.state).toBe('installed');
    expect(harness.state.active).toBe(false);

    harness.state.persistentForeignFragmentPath = null;
    harness.state.revealForeignUnitPathAfterRemoval = null;
    await fsp.unlink(foreignPath);
    await harness.execute('systemctl', ['--user', 'daemon-reload']);
    await expect(harness.operator.uninstall()).resolves.toMatchObject({
      outcome: 'uninstalled',
      health: 'absent',
    });
    await expect(fsp.stat(harness.layout.uninstallPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('reconverges a resumed uninstall if the worker was restarted', async () => {
    const harness = await createHarness();
    await harness.operator.install();
    harness.state.failDaemonReloadOnce = true;

    await expect(harness.operator.uninstall()).rejects.toThrow(
      /daemon reload interrupted/,
    );
    await expect(fsp.stat(harness.layout.unitPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(fsp.stat(harness.layout.uninstallPath)).resolves.toBeDefined();
    harness.state.active = true;
    harness.state.enabled = true;

    await expect(harness.operator.uninstall()).resolves.toMatchObject({
      outcome: 'uninstalled',
      health: 'absent',
    });
    expect(
      harness.calls.filter(
        (/** @type {{command: string, args: string[]}} */ call) =>
          call.command === 'systemctl' && call.args[1] === 'disable',
      ),
    ).toHaveLength(2);
    expect(harness.state.active).toBe(false);
    expect(harness.state.enabled).toBe(false);
    await expect(fsp.stat(harness.layout.uninstallPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('requires exact typed confirmation before purging any app data', async () => {
    const harness = await createHarness();
    await harness.operator.install();
    await harness.operator.uninstall();
    const installationBefore = await fsp.readFile(
      harness.layout.installationPath,
      'utf8',
    );

    await expect(harness.operator.purge()).rejects.toMatchObject({
      code: 'systemd-user-service-purge-confirmation-required',
      remediation:
        'Repeat the embedded application ID with --confirm-data-loss.',
    });
    await expect(
      harness.operator.purge({ confirmation: 'other-app' }),
    ).rejects.toMatchObject({
      code: 'systemd-user-service-purge-confirmation-required',
    });
    await expect(
      fsp.readFile(harness.layout.installationPath, 'utf8'),
    ).resolves.toBe(installationBefore);
    await expect(fsp.stat(harness.layout.stateRoot)).resolves.toBeDefined();
    await expect(fsp.stat(harness.layout.releasesRoot)).resolves.toBeDefined();
  });

  it('refuses purge until the service is coherently uninstalled', async () => {
    const harness = await createHarness();
    await harness.operator.install();

    await expect(
      harness.operator.purge({ confirmation: APP_ID }),
    ).rejects.toMatchObject({
      code: 'systemd-user-service-purge-uninstall-required',
      remediation: 'Run service uninstall before retrying service purge.',
    });
    expect(harness.state.active).toBe(true);
    await expect(fsp.stat(harness.layout.unitPath)).resolves.toBeDefined();
    await expect(fsp.stat(harness.layout.serviceRoot)).resolves.toBeDefined();
  });

  it('refuses purge while durable work remains nonterminal', async () => {
    let blocked = false;
    const harness = await createHarness({
      listRuns: async () => ({
        items: blocked
          ? [
              {
                runId: 'running-work',
                appId: APP_ID,
                revisionId: REVISION_ID,
                kind: 'workflow',
                status: 'RUNNING',
                version: 1,
                lastSequence: 1,
                createdAt: 1,
                updatedAt: 1,
              },
            ]
          : [],
      }),
    });
    await harness.operator.install();
    await harness.operator.uninstall();
    blocked = true;

    await expect(
      harness.operator.purge({ confirmation: APP_ID }),
    ).rejects.toMatchObject({
      code: 'systemd-user-service-purge-not-quiescent',
      remediation:
        'Finish or cancel nonterminal durable work before retrying service purge.',
    });
    await expect(fsp.stat(harness.layout.serviceRoot)).resolves.toBeDefined();
    blocked = false;
    await expect(
      harness.operator.purge({ confirmation: APP_ID }),
    ).resolves.toMatchObject({
      action: 'purge',
      outcome: 'purged',
    });
  });

  it('purges one uninstalled app while preserving its SEA, siblings, and symlink targets', async () => {
    const harness = await createHarness();
    await harness.operator.install();
    await harness.operator.uninstall();
    const siblingRoot = path.join(
      path.dirname(harness.layout.serviceRoot),
      'sibling-app',
    );
    const siblingState = path.join(siblingRoot, 'state.txt');
    const externalTarget = path.join(harness.root, 'external-target.txt');
    await fsp.mkdir(siblingRoot, { mode: 0o700 });
    await fsp.writeFile(siblingState, 'sibling', { mode: 0o600 });
    await fsp.writeFile(externalTarget, 'external', { mode: 0o600 });
    await fsp.symlink(
      externalTarget,
      path.join(harness.layout.stateRoot, 'external-link'),
    );

    await expect(
      harness.operator.purge({ confirmation: APP_ID }),
    ).resolves.toEqual({
      schemaVersion: 1,
      kind: 'wharfie.service.result',
      action: 'purge',
      requestStatus: 'fulfilled',
      appId: APP_ID,
      outcome: 'purged',
      unit: harness.layout.unitName,
      health: 'absent',
      activeArtifactId: null,
      activeRevisionId: null,
      rollbackArtifactId: null,
      rollbackRevisionId: null,
    });
    await expect(fsp.stat(harness.layout.serviceRoot)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(fsp.readFile(harness.artifactPath, 'utf8')).resolves.toBe(
      'packaged-artifact-v1',
    );
    await expect(fsp.readFile(siblingState, 'utf8')).resolves.toBe('sibling');
    await expect(fsp.readFile(externalTarget, 'utf8')).resolves.toBe(
      'external',
    );
    await expect(
      harness.operator.purge({ confirmation: APP_ID }),
    ).resolves.toMatchObject({
      outcome: 'already-purged',
    });
  });

  it('preserves installed-uninstall identity after crashing past tombstone publication', async () => {
    const harness = await createHarness();
    await harness.operator.install();
    harness.state.now = 200;
    const originalUnlink = fsp.unlink.bind(fsp);
    let failCurrentUnlink = true;
    const unlink = jest
      .spyOn(fsp, 'unlink')
      .mockImplementation(async (value) => {
        if (String(value) === harness.layout.currentLink && failCurrentUnlink) {
          failCurrentUnlink = false;
          throw new Error('current unlink interrupted');
        }
        await originalUnlink(value);
      });

    await expect(harness.operator.uninstall()).rejects.toThrow(
      /current unlink interrupted/,
    );
    unlink.mockRestore();
    const interrupted = JSON.parse(
      await fsp.readFile(harness.layout.installationPath, 'utf8'),
    );
    expect(interrupted).toMatchObject({ state: 'uninstalled', updatedAt: 200 });
    await expect(fsp.stat(harness.layout.uninstallPath)).resolves.toBeDefined();
    await expect(fsp.lstat(harness.layout.currentLink)).resolves.toBeDefined();

    harness.state.now = 300;
    await expect(harness.operator.uninstall()).resolves.toMatchObject({
      outcome: 'uninstalled',
      health: 'absent',
    });
    const converged = JSON.parse(
      await fsp.readFile(harness.layout.installationPath, 'utf8'),
    );
    expect(converged).toMatchObject({ state: 'uninstalled', updatedAt: 200 });
  });
});

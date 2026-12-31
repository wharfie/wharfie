import { describe, expect, it, jest } from '@jest/globals';
import { promises as fsp } from 'node:fs';
import path from 'node:path';

import createVanillaDB from '../../../src/storage/adapters/vanilla.js';
import {
  createLedgerServiceId,
  createLedgerServiceLifecycle,
  createLedgerServiceOwnership,
  createLedgerServiceSessionId,
} from '../../../src/ledger/ledger-service-lifecycle.js';
import { inspectArtifactBytes } from '../../../src/host/packaged-artifact.js';
import { readSystemdUserServiceRuntimeState } from '../../../src/service/systemd/systemd-user-service-manager.js';
import {
  REVISION_ID,
  APP_ID,
  TARGET,
  createHarness,
} from './manager-fixture.js';

describe('systemd user service manager', () => {
  it('joins durable lifecycle ownership with the live session process', async () => {
    const harness = await createHarness();
    const artifact = await inspectArtifactBytes(harness.artifactPath);
    await fsp.mkdir(harness.layout.controlPath, { recursive: true });
    const db = createVanillaDB({ path: harness.layout.controlPath });
    const serviceId = createLedgerServiceId({ appId: APP_ID });
    const sessionId = createLedgerServiceSessionId();
    const ownership = createLedgerServiceOwnership({
      db,
      tableName: harness.layout.executionLedgerTable,
    });
    const lifecycle = createLedgerServiceLifecycle({
      db,
      tableName: harness.layout.executionLedgerTable,
    });
    await ownership.claimOwnership({
      serviceId,
      appId: APP_ID,
      scopeId: 'test-session-root',
      principalId: 'test-principal',
      sessionId,
      ownerKind: 'resident',
      expected: null,
      claimedAt: 100,
    });
    const started = await lifecycle.start({
      serviceId,
      appId: APP_ID,
      artifactId: artifact.artifactId,
      revisionId: REVISION_ID,
      sessionId,
      observedAt: 100,
    });
    await lifecycle.markReady({
      serviceId,
      sessionId,
      generation: started.lifecycle.generation,
      observedAt: 101,
    });
    const probeSession = jest.fn(
      async (
        /** @type {{serviceId: string, sessionId: string, sessionRoot?: string}} */
        options,
      ) => ({
        serviceId: options.serviceId,
        sessionId: options.sessionId,
        sessionRoot: options.sessionRoot || harness.layout.sessionPath,
        endpoint: 'test-session-endpoint',
        status: /** @type {'active'} */ ('active'),
        processId: 4321,
      }),
    );

    await expect(
      readSystemdUserServiceRuntimeState({
        layout: harness.layout,
        appId: APP_ID,
        fsOps: fsp,
        createDB: async () => db,
        probeSession,
      }),
    ).resolves.toMatchObject({
      status: 'READY',
      artifactId: artifact.artifactId,
      revisionId: REVISION_ID,
      ownerKind: 'resident',
      session: 'active',
      processId: 4321,
      currentOwner: true,
    });
    expect(probeSession).toHaveBeenCalledWith({
      serviceId,
      sessionId,
      sessionRoot: harness.layout.sessionPath,
    });
  });

  describe('after an interrupted first startup', () => {
    /**
     * @param {string[]} leftovers - Directories left inside the control root.
     * @returns {Promise<Record<string, any>>} - Harness with real readers.
     */
    async function interruptedStartup(leftovers) {
      const harness = await createHarness({ useProductionControlDB: true });
      const { controlPath, serviceRoot, stateRoot } = harness.layout;
      for (const directory of [
        harness.dataRoot,
        path.dirname(serviceRoot),
        serviceRoot,
        stateRoot,
        controlPath,
        ...leftovers.map((name) => path.join(controlPath, name)),
      ]) {
        await fsp.mkdir(directory, { recursive: true, mode: 0o700 });
        await fsp.chmod(directory, 0o700);
      }
      harness.observer = harness.createOperatorForTarget(TARGET, {
        readRuntimeState: readSystemdUserServiceRuntimeState,
      });
      return harness;
    }

    (process.platform === 'win32' ? it.skip : it).each([
      ['an empty control directory', []],
      ['only the initialization gate', ['.lmdb-init']],
      ['an unpublished volume', ['.lmdb-init', '.lmdb-init/new-lost']],
    ])('reports %s as absence, then installs', async (_, leftovers) => {
      const harness = await interruptedStartup(leftovers);
      const volume = path.join(harness.layout.controlPath, 'lmdb');

      await expect(harness.observer.status()).resolves.toMatchObject({
        health: 'absent',
        installation: { state: 'absent' },
        activation: null,
        runtime: null,
        desiredConvergence: {
          disposition: 'authorized',
          basis: 'physical-absence',
        },
      });
      await expect(fsp.stat(volume)).rejects.toMatchObject({ code: 'ENOENT' });

      await expect(harness.operator.install()).resolves.toMatchObject({
        action: 'install',
        outcome: 'target-active',
        health: 'healthy',
      });
      await expect(
        fsp.stat(path.join(volume, 'data.mdb')),
      ).resolves.toBeDefined();
    });

    it.each(['missing data', 'empty data', 'broken link'])(
      'still refuses a control volume with %s',
      async (damage) => {
        const harness = await interruptedStartup([]);
        const { layout } = harness;
        const volume = path.join(layout.controlPath, 'lmdb');
        if (damage === 'broken link') {
          await fsp.symlink(path.join(harness.root, 'gone'), volume, 'dir');
        } else {
          await fsp.mkdir(volume, { mode: 0o700 });
          if (damage === 'empty data')
            await fsp.writeFile(path.join(volume, 'data.mdb'), '');
        }

        await expect(harness.observer.status()).rejects.toThrow(
          /^LMDB read-only local volume/,
        );
        await expect(
          readSystemdUserServiceRuntimeState({ layout, appId: APP_ID }),
        ).rejects.toThrow(/^LMDB read-only local volume/);
      },
    );

    it('does not take another failure or a rollback boundary for absence', async () => {
      const harness = await interruptedStartup([]);
      const { layout } = harness;
      const failure = Object.assign(new Error('store host lost'), {
        code: 'local-store-host-read',
      });
      const createDB = async () => {
        throw failure;
      };
      const observer = harness.createOperatorForTarget(TARGET, {
        createControlDBClient: createDB,
      });
      await expect(observer.status()).rejects.toBe(failure);
      await expect(
        readSystemdUserServiceRuntimeState({ layout, appId: APP_ID, createDB }),
      ).rejects.toBe(failure);

      await expect(
        readSystemdUserServiceRuntimeState({ layout, appId: APP_ID }),
      ).resolves.toBeNull();
      await expect(
        readSystemdUserServiceRuntimeState({
          layout,
          appId: APP_ID,
          rollbackBoundary: true,
        }),
      ).rejects.toMatchObject({
        code: 'WHARFIE_READ_ONLY_STORE_NOT_FOUND',
        volumeAbsent: true,
      });
    });
  });

  it('does not hide a later symlinked state root behind an absent control root', async () => {
    const harness = await createHarness();
    for (const directory of [
      harness.dataRoot,
      path.dirname(harness.layout.serviceRoot),
      harness.layout.serviceRoot,
      harness.layout.stateRoot,
    ]) {
      await fsp.mkdir(directory, { recursive: true, mode: 0o700 });
      await fsp.chmod(directory, 0o700);
    }
    const redirect = path.join(harness.root, 'foreign-application-state');
    await fsp.mkdir(redirect, { mode: 0o700 });
    await fsp.symlink(redirect, harness.layout.applicationStatePath, 'dir');

    await expect(fsp.stat(harness.layout.controlPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(harness.operator.status()).resolves.toMatchObject({
      installation: { state: 'absent' },
      desiredConvergence: {
        disposition: 'conflict',
        basis: null,
      },
    });
  });

  it('retains a later transient state-root observation over an absent control root', async () => {
    const transientFsOps = new Proxy(fsp, {
      get(target, property, receiver) {
        if (property !== 'lstat') {
          return Reflect.get(target, property, receiver);
        }
        return async (/** @type {string} */ targetPath) => {
          if (path.basename(String(targetPath)) === 'application-state') {
            const error = new Error(
              'application-state observation interrupted',
            );
            Object.assign(error, { code: 'EAGAIN' });
            throw error;
          }
          return await target.lstat(targetPath);
        };
      },
    });
    const harness = await createHarness({ fsOps: transientFsOps });
    for (const directory of [
      harness.dataRoot,
      path.dirname(harness.layout.serviceRoot),
      harness.layout.serviceRoot,
      harness.layout.stateRoot,
    ]) {
      await fsp.mkdir(directory, { recursive: true, mode: 0o700 });
      await fsp.chmod(directory, 0o700);
    }

    await expect(fsp.stat(harness.layout.controlPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(harness.operator.status()).resolves.toMatchObject({
      installation: { state: 'absent' },
      desiredConvergence: {
        disposition: 'unknown',
        basis: null,
      },
    });
  });
});

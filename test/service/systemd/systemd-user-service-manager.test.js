import { describe, expect, it } from '@jest/globals';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

import { hasOpenLmdbEnvironment } from '../../../src/storage/adapters/lmdb.js';
import { createControlDBClient } from '../../../src/storage/db.js';
import { inspectArtifactBytes } from '../../../src/host/packaged-artifact.js';
import { acquireSystemdUserServiceOperationLock } from '../../../src/service/systemd/systemd-user-service-manager.js';
import {
  APP_ID,
  SERVICE_TEST_TMPDIR,
  roots,
  createHarness,
  readActivationRecord,
} from './manager-fixture.js';

const itOnLinux = process.platform === 'linux' ? it : it.skip;

describe('systemd user service manager', () => {
  itOnLinux(
    'uses a crash-releasing kernel lock rather than a stale PID file',
    async () => {
      const options = {
        serviceRoot: `/tmp/wharfie-service-lock-${process.pid}`,
        uid: process.getuid?.() ?? 1000,
      };
      const release = await acquireSystemdUserServiceOperationLock(options);
      try {
        await expect(
          acquireSystemdUserServiceOperationLock(options),
        ).rejects.toThrow(/operation is already active/);
      } finally {
        await release();
      }
      const releaseAfterCrashEquivalent =
        await acquireSystemdUserServiceOperationLock(options);
      await releaseAfterCrashEquivalent();
    },
  );

  it.each(['empty data', 'missing ledger table'])(
    'refuses service activation without initializing an existing control volume with %s',
    async (damage) => {
      const harness = await createHarness({ useProductionControlDB: true });
      const { controlPath } = harness.layout;
      const volume = path.join(controlPath, 'lmdb');
      const data = path.join(volume, 'data.mdb');
      if (damage === 'empty data') {
        await fsp.mkdir(volume, { recursive: true, mode: 0o700 });
        await fsp.writeFile(data, '', { mode: 0o600 });
      } else {
        const db = await createControlDBClient('lmdb', { path: controlPath });
        try {
          await db.put({
            tableName: 'other',
            keyName: 'id',
            record: { id: 'retained' },
          });
        } finally {
          await db.close();
        }
      }
      const before = await fsp.readFile(data);
      await expect(harness.operator.converge()).rejects.toMatchObject({
        code: 'WHARFIE_READ_ONLY_STORE_NOT_FOUND',
        volumeAbsent: false,
      });
      expect(await fsp.readFile(data)).toEqual(before);
      expect(harness.state.active).toBe(false);
      if (damage === 'empty data')
        expect(await fsp.readdir(volume)).toEqual(['data.mdb']);
    },
  );

  (process.platform === 'linux' ? it : it.skip)(
    'persists desired-target convergence through the production LMDB manager path',
    async () => {
      const harness = await createHarness({ useProductionControlDB: true });
      await harness.operator.converge();
      await expect(
        fsp.stat(path.join(harness.layout.controlPath, 'lmdb', 'data.mdb')),
      ).resolves.toBeDefined();
      await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
      const target = await inspectArtifactBytes(harness.artifactPath);

      await expect(harness.operator.converge()).resolves.toMatchObject({
        action: 'converge',
        requestStatus: 'fulfilled',
        outcome: 'target-active',
        activeArtifactId: target.artifactId,
      });
      await expect(harness.operator.status()).resolves.toMatchObject({
        health: 'healthy',
        activation: {
          phase: 'ACTIVE',
          selected: { artifactId: target.artifactId },
        },
      });
    },
  );

  (process.platform === 'win32' ? it.skip : it)(
    'never holds the control store across a resident stop or start, and writes through a live resident',
    async () => {
      // Each systemctl start runs a real process that holds the control store
      // for its life, as the resident does; stop ends it. A store that the
      // activation still held at start would leave that process waiting for
      // the holder lock.
      const harness = await createHarness({ useProductionControlDB: true });
      const holderScript = fileURLToPath(
        new URL('../../fixtures/local-store-host-child.js', import.meta.url),
      );
      const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));
      /** @type {{child: import('node:child_process').ChildProcess, next: () => Promise<Record<string, any>>, exited: Promise<unknown>} | undefined} */
      let holder;
      /** @type {Array<{operation: string, activationHeldStore: boolean, holder?: Record<string, any>}>} */
      const transitions = [];
      const startHolder = async () => {
        const child = spawn(
          process.execPath,
          [holderScript, harness.layout.controlPath, '0'],
          { cwd: repoRoot, stdio: ['pipe', 'pipe', 'inherit'] },
        );
        const exited = once(child, 'exit');
        const lines = createInterface({
          input: /** @type {import('node:stream').Readable} */ (child.stdout),
        })[Symbol.asyncIterator]();
        const next = async () => {
          const line = await lines.next();
          if (line.done) throw new Error('The holder exited without output.');
          return JSON.parse(line.value);
        };
        holder = { child, next, exited };
        return await next();
      };
      const stopHolder = async () => {
        const current = holder;
        holder = undefined;
        if (!current) return;
        current.child.stdin?.end('stop\n');
        // Bounded: a holder that does not stop is killed, never awaited.
        const killer = setTimeout(() => current.child.kill('SIGKILL'), 10_000);
        try {
          await current.exited;
        } finally {
          clearTimeout(killer);
        }
      };
      const base = /** @type {any} */ (harness.execute).getMockImplementation();
      harness.execute.mockImplementation(
        async (/** @type {string} */ command, /** @type {string[]} */ args) => {
          const operation = command === 'systemctl' ? args[1] : undefined;
          if (operation === 'start' || operation === 'stop') {
            const activationHeldStore = hasOpenLmdbEnvironment(
              harness.layout.controlPath,
            );
            if (operation === 'stop') await stopHolder();
            const started =
              operation === 'start' && !holder
                ? await startHolder()
                : undefined;
            transitions.push({
              operation,
              activationHeldStore,
              ...(started ? { holder: started } : {}),
            });
          }
          return await base(command, args);
        },
      );
      try {
        await harness.operator.converge();
        await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
        const target = await inspectArtifactBytes(harness.artifactPath);
        await expect(harness.operator.converge()).resolves.toMatchObject({
          action: 'converge',
          requestStatus: 'fulfilled',
          outcome: 'target-active',
          activeArtifactId: target.artifactId,
        });
        // The update's final transition was written while the new holder
        // ran, so it went through that holder; it is durable in its store.
        await expect(readActivationRecord(harness)).resolves.toMatchObject({
          phase: 'ACTIVE',
          selected: { artifactId: target.artifactId },
        });
        expect(transitions.map((transition) => transition.operation)).toEqual([
          'start',
          'stop',
          'start',
        ]);
        for (const transition of transitions) {
          expect(transition.activationHeldStore).toBe(false);
          if (transition.operation === 'start') {
            expect(transition.holder).toMatchObject({ ready: true });
          }
        }
        expect(hasOpenLmdbEnvironment(harness.layout.controlPath)).toBe(false);
      } finally {
        await stopHolder();
      }
    },
    60_000,
  );

  it('refuses service management outside packaged app storage context', async () => {
    const harness = await createHarness({ packagedStorage: false });

    await expect(harness.operator.install()).rejects.toThrow(
      /requires packaged app storage context/,
    );
    expect(harness.calls).toEqual([]);
  });

  it('refuses an explicit path that would split foreground and resident ledgers', async () => {
    const harness = await createHarness({
      environment: { WHARFIE_CONTROL_PATH: '/tmp/redirected-control' },
    });

    await expect(harness.operator.install()).rejects.toThrow(
      /Legacy Wharfie storage overrides.*WHARFIE_CONTROL_PATH/,
    );
    expect(harness.calls).toEqual([]);
  });

  it('keeps the complete service lifecycle under a custom packaged data root', async () => {
    const customParent = await fsp.mkdtemp(
      path.join(SERVICE_TEST_TMPDIR, 'wharfie-custom-packaged-root-'),
    );
    roots.push(customParent);
    const customDataRoot = path.join(customParent, 'durable');
    const harness = await createHarness({
      packagedDataRoot: customDataRoot,
      environment: { WHARFIE_DATA_ROOT: customDataRoot },
    });

    expect(harness.layout.dataRoot).toBe(customDataRoot);
    for (const storagePath of [
      harness.layout.serviceRoot,
      harness.layout.stateRoot,
      harness.layout.controlPath,
      harness.layout.payloadPath,
      harness.layout.applicationStatePath,
      harness.layout.sessionPath,
      harness.layout.releasesRoot,
      harness.layout.installationPath,
    ]) {
      expect(storagePath.startsWith(`${customDataRoot}${path.sep}`)).toBe(true);
    }

    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'absent',
    });
    await expect(harness.operator.install()).resolves.toMatchObject({
      health: 'healthy',
    });
    await expect(harness.operator.converge()).resolves.toMatchObject({
      health: 'healthy',
    });
    await expect(harness.operator.restart()).resolves.toMatchObject({
      health: 'healthy',
    });
    await expect(
      fsp.readFile(harness.layout.unitPath, 'utf8'),
    ).resolves.toContain(`Environment="WHARFIE_DATA_ROOT=${customDataRoot}"`);

    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    await expect(harness.operator.update()).resolves.toMatchObject({
      health: 'healthy',
    });
    await expect(harness.operator.prune()).resolves.toMatchObject({
      outcome: 'nothing-to-prune',
    });
    await expect(harness.operator.rollback()).resolves.toMatchObject({
      health: 'healthy',
    });
    await expect(harness.operator.recover()).resolves.toMatchObject({
      health: 'healthy',
    });

    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v1');
    await expect(harness.operator.uninstall()).resolves.toMatchObject({
      health: 'absent',
    });
    // Await directly so failures retain their underlying filesystem cause.
    const purged = await harness.operator.purge({ confirmation: APP_ID });
    expect(purged).toMatchObject({
      outcome: 'purged',
    });
    await expect(fsp.stat(harness.layout.serviceRoot)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('accepts an explicit service data root only when it agrees with packaged storage', async () => {
    const agreeing = await createHarness({ useExplicitDataRoot: true });
    await expect(agreeing.operator.status()).resolves.toMatchObject({
      health: 'absent',
    });

    const conflictParent = await fsp.mkdtemp(
      path.join(SERVICE_TEST_TMPDIR, 'wharfie-conflicting-packaged-root-'),
    );
    roots.push(conflictParent);
    const conflictingDataRoot = path.join(conflictParent, 'must-not-exist');
    const conflicting = await createHarness({
      operatorDataRoot: conflictingDataRoot,
    });
    await expect(conflicting.operator.install()).rejects.toThrow(
      /Explicit systemd user-service dataRoot disagrees with active packaged storage authority/,
    );
    expect(conflicting.calls).toEqual([]);
    await expect(
      fsp.stat(conflicting.layout.serviceRoot),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fsp.stat(conflictingDataRoot)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('rejects invocation-specific XDG config and accepts the fixed account root', async () => {
    const harness = await createHarness({
      deriveConfigRoot: true,
      environment: { XDG_CONFIG_HOME: '/tmp/invocation-specific-config' },
    });

    await expect(harness.operator.install()).rejects.toMatchObject({
      code: 'systemd-user-service-unstable-config-root',
    });
    expect(harness.calls).toEqual([]);

    const fixed = await createHarness({
      deriveConfigRoot: true,
      useDefaultXdgConfigHome: true,
    });
    await expect(fixed.operator.install()).resolves.toMatchObject({
      action: 'install',
      health: 'healthy',
    });
    expect(fixed.layout.configRoot).toBe(
      path.join(fixed.root, 'account-home', '.config'),
    );
  });

  it('anchors packaged durable state to the account instead of ambient XDG data', async () => {
    const harness = await createHarness({
      deriveDataRoot: true,
      environment: { XDG_DATA_HOME: '/tmp/invocation-specific-data' },
    });

    await expect(harness.operator.install()).resolves.toMatchObject({
      action: 'install',
      health: 'healthy',
    });
    expect(harness.layout.dataRoot).toBe(
      path.join(
        harness.root,
        'account-home',
        '.local',
        'share',
        'wharfie-nodejs',
      ),
    );
  });

  it('refuses non-Linux service management before reading embedded state', async () => {
    const harness = await createHarness({ platform: 'darwin' });

    await expect(harness.operator.status()).rejects.toThrow(
      /supported only on Linux/,
    );
    expect(harness.execute).not.toHaveBeenCalled();
  });

  it('refuses a boot-persistent authored service under uid 0', async () => {
    const harness = await createHarness({ uid: 0 });

    await expect(harness.operator.install()).rejects.toThrow(
      /non-root real\/effective local user ID/,
    );
    expect(harness.execute).not.toHaveBeenCalled();
  });
});

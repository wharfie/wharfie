import { describe, expect, it } from '@jest/globals';
import { promises as fsp } from 'node:fs';
import path from 'node:path';

import { APP_ID, createHarness } from './manager-fixture.js';

describe('systemd user service manager', () => {
  it('refuses a cross-device purge entry while retaining its contents and retry marker', async () => {
    let crossDevicePath = '';
    const fsOps = /** @type {typeof fsp} */ (
      Object.assign(Object.create(fsp), {
        async lstat(/** @type {import('node:fs').PathLike} */ entryPath) {
          const stats = await fsp.lstat(entryPath);
          if (String(entryPath) === crossDevicePath) stats.dev += 1;
          return stats;
        },
      })
    );
    const harness = await createHarness({ fsOps });
    await harness.operator.install();
    await harness.operator.uninstall();
    const installationBefore = await fsp.readFile(
      harness.layout.installationPath,
      'utf8',
    );
    const tombstonePath = path.join(
      path.dirname(harness.layout.serviceRoot),
      `.wharfie-service-purge-v1.${APP_ID}`,
    );
    crossDevicePath = path.join(tombstonePath, 'installation.json');

    await expect(
      harness.operator.purge({ confirmation: APP_ID }),
    ).rejects.toMatchObject({
      code: 'systemd-user-service-purge-incomplete',
      cause: {
        message: 'Systemd user-service purge refuses a cross-filesystem entry.',
      },
    });
    await expect(fsp.readFile(crossDevicePath, 'utf8')).resolves.toBe(
      installationBefore,
    );
    await expect(fsp.readdir(tombstonePath)).resolves.toEqual(
      expect.arrayContaining([
        '.purging.json',
        'installation.json',
        'releases',
        'state',
      ]),
    );
    await expect(
      fsp.readFile(path.join(tombstonePath, '.purging.json'), 'utf8'),
    ).resolves.toContain('wharfie.systemd-user-service.purge-marker');
  });

  it('closes each directory enumeration before deleting its selected purge batch', async () => {
    const enumeratedDirectories = new Set();
    const assertNoOpenEnumeration = (
      /** @type {import('node:fs').PathLike} */ targetPath,
    ) => {
      const target = String(targetPath);
      if (
        [...enumeratedDirectories].some(
          (directory) =>
            target === directory ||
            target.startsWith(`${directory}${path.sep}`),
        )
      ) {
        throw new Error('mutation attempted under an open directory cursor');
      }
    };
    const fsOps = /** @type {typeof fsp} */ (
      Object.assign(Object.create(fsp), {
        async opendir(/** @type {import('node:fs').PathLike} */ directoryPath) {
          const directory = String(directoryPath);
          const opened = await fsp.opendir(directoryPath);
          enumeratedDirectories.add(directory);
          return {
            async read() {
              const entry = await opened.read();
              if (entry === null) enumeratedDirectories.delete(directory);
              return entry;
            },
            async close() {
              try {
                await opened.close();
              } finally {
                enumeratedDirectories.delete(directory);
              }
            },
          };
        },
        async unlink(/** @type {import('node:fs').PathLike} */ filePath) {
          assertNoOpenEnumeration(filePath);
          await fsp.unlink(filePath);
        },
        async rmdir(/** @type {import('node:fs').PathLike} */ directoryPath) {
          assertNoOpenEnumeration(directoryPath);
          await fsp.rmdir(directoryPath);
        },
      })
    );
    const harness = await createHarness({ fsOps });
    await harness.operator.install();
    await harness.operator.uninstall();
    const nested = path.join(harness.layout.stateRoot, 'nested');
    await fsp.mkdir(nested, { mode: 0o700 });
    await Promise.all(
      Array.from({ length: 65 }, (_, index) =>
        fsp.writeFile(path.join(nested, `entry-${index}`), 'payload', {
          mode: 0o600,
        }),
      ),
    );

    await expect(
      harness.operator.purge({ confirmation: APP_ID }),
    ).resolves.toMatchObject({
      action: 'purge',
      outcome: 'purged',
    });
    expect(enumeratedDirectories).toEqual(new Set());
  });

  it('refuses a symlinked app-owned state anchor without touching its target', async () => {
    const harness = await createHarness();
    await harness.operator.install();
    await harness.operator.uninstall();
    const externalState = path.join(harness.root, 'external-state');
    await fsp.mkdir(externalState, { mode: 0o700 });
    await fsp.writeFile(path.join(externalState, 'keep.txt'), 'keep', {
      mode: 0o600,
    });
    await fsp.rm(harness.layout.stateRoot, { recursive: true });
    await fsp.symlink(externalState, harness.layout.stateRoot, 'dir');

    await expect(
      harness.operator.purge({ confirmation: APP_ID }),
    ).rejects.toMatchObject({
      code: 'systemd-user-service-purge-state-conflict',
    });
    await expect(
      fsp.readFile(path.join(externalState, 'keep.txt'), 'utf8'),
    ).resolves.toBe('keep');
    expect((await fsp.lstat(harness.layout.stateRoot)).isSymbolicLink()).toBe(
      true,
    );
  });

  it('resumes an authenticated rename-first purge after interruption', async () => {
    let interruptRemoval = true;
    const fsOps = /** @type {typeof fsp} */ (
      Object.assign(Object.create(fsp), {
        async unlink(/** @type {import('node:fs').PathLike} */ filePath) {
          const candidate = String(filePath);
          if (
            interruptRemoval &&
            candidate.includes('.wharfie-service-purge-v1.') &&
            path.basename(candidate) !== '.purging.json'
          ) {
            interruptRemoval = false;
            throw new Error('injected app purge interruption');
          }
          return await fsp.unlink(filePath);
        },
      })
    );
    const harness = await createHarness({ fsOps });
    await harness.operator.install();
    await harness.operator.uninstall();

    await expect(
      harness.operator.purge({ confirmation: APP_ID }),
    ).rejects.toMatchObject({
      code: 'systemd-user-service-purge-incomplete',
      remediation:
        'Retry service purge with the same --confirm-data-loss application ID.',
    });
    const tombstonePath = path.join(
      path.dirname(harness.layout.serviceRoot),
      `.wharfie-service-purge-v1.${APP_ID}`,
    );
    await expect(fsp.stat(harness.layout.serviceRoot)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(
      fsp.readFile(path.join(tombstonePath, '.purging.json'), 'utf8'),
    ).resolves.toContain('wharfie.systemd-user-service.purge-marker');

    await expect(
      harness.operator.purge({ confirmation: APP_ID }),
    ).resolves.toMatchObject({
      outcome: 'purged',
    });
    await expect(fsp.stat(tombstonePath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });
});

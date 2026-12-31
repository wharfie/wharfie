import { describe, expect, jest, test } from '@jest/globals';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createControlDBClient } from '../../../src/core/lib/config/db.js';
import { withLocalAppStorageLayout } from '../../../src/core/lib/config/local-app-storage-context.js';
import { getLmdbModule } from '../../../src/core/lib/lmdb-module.js';
import { createLocalAppStorageLayout } from '../../../src/core/runtime/local-app-storage.js';
import { inspectCoordinatorAuthority } from '../../../src/core/runtime/operator/coordinator-authority-command.js';
import { readExecutionLedgerActivityLogPage } from '../../../src/core/runtime/operator/execution-ledger-activity-log-command.js';
import { listExecutionLedgerRuns } from '../../../src/core/runtime/operator/execution-ledger-history-command.js';
import { inspectExecutionLedgerRun } from '../../../src/core/runtime/operator/execution-ledger-operator.js';
import { readExecutionLedgerRunOutput } from '../../../src/core/runtime/operator/execution-ledger-run-output-command.js';
import { resolveExecutionLedgerStoreConfiguration } from '../../../src/core/runtime/operator/execution-ledger-store.js';
import { routeLocalResidentMutation } from '../../../src/core/runtime/services/resident-activity-worker.js';

const appId = 'missing-store';
const runId = 'run-one';
const readers = [
  () => listExecutionLedgerRuns({ appId, limit: 1 }),
  () => inspectCoordinatorAuthority({ appId }),
  () => inspectExecutionLedgerRun({ runId }),
  () => readExecutionLedgerRunOutput({ appId, runId }),
  () =>
    readExecutionLedgerActivityLogPage({
      appId,
      runId,
      attemptId: 'one',
      limit: 1,
    }),
];

describe('operator control-store absence', () => {
  test('a missing volume gives empty results without creating the store', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'wharfie-absent-'));
    try {
      const layout = createLocalAppStorageLayout({ dataRoot, appId });
      await withLocalAppStorageLayout(layout, async () => {
        await expect(
          Promise.all(readers.map((read) => read())),
        ).resolves.toEqual([
          { items: [] },
          expect.objectContaining({ observedAuthority: null }),
          null,
          null,
          null,
        ]);
      });
      expect(existsSync(layout.appRoot)).toBe(false);
    } finally {
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });

  test.each([true, false])(
    'a volume appearing during first open is never replaced and readback cannot mask a direct failure (open fails: %s)',
    async (failOpen) => {
      const dataRoot = mkdtempSync(join(tmpdir(), 'wharfie-first-open-'));
      const layout = createLocalAppStorageLayout({ dataRoot, appId });
      const volume = join(layout.controlPath, 'lmdb');
      const directError = new Error('Direct native open failed.');
      const mutateDirect = jest.fn(async () => ({ applied: true }));
      const lmdb = /** @type {{open: (options: any) => any}} */ (
        getLmdbModule()
      );
      const open = lmdb.open;
      const native = jest
        .spyOn(lmdb, 'open')
        .mockImplementationOnce((options) => {
          // After the initial absent ownership read, before publication. An
          // empty destination is particularly dangerous: rename can replace it.
          mkdirSync(volume, { recursive: true });
          if (failOpen) throw directError;
          return open.call(lmdb, options);
        });
      try {
        const request = routeLocalResidentMutation({
          appId,
          requestId: 'submit',
          command: 'submit',
          request: {},
          configuration: withLocalAppStorageLayout(
            layout,
            resolveExecutionLedgerStoreConfiguration,
          ),
          mutateDirect,
          failureMessage: 'Submit failed.',
        });
        if (failOpen) await expect(request).rejects.toBe(directError);
        else
          await expect(request).rejects.toMatchObject({
            code: 'WHARFIE_READ_ONLY_STORE_NOT_FOUND',
            volumeAbsent: false,
          });
        expect(native).toHaveBeenCalledTimes(1);
        expect(mutateDirect).not.toHaveBeenCalled();
        expect(readdirSync(volume)).toEqual([]);
      } finally {
        native.mockRestore();
        rmSync(dataRoot, { recursive: true, force: true });
      }
    },
  );

  test.each([
    'empty data',
    'missing data',
    'missing table',
    'broken link',
    'broken ancestor',
    ...(process.platform !== 'win32' && process.getuid?.() !== 0
      ? ['inaccessible directory']
      : []),
  ])(
    'refuses %s for every reader and before a direct mutation',
    async (damage) => {
      const dataRoot = mkdtempSync(join(tmpdir(), 'wharfie-damaged-'));
      const layout = createLocalAppStorageLayout({ dataRoot, appId });
      try {
        // Exercise already-resolved routes even if a fresh payload identity
        // lookup would now fail before the reader reaches LMDB.
        const configuration = withLocalAppStorageLayout(
          layout,
          resolveExecutionLedgerStoreConfiguration,
        );
        const volume = join(layout.controlPath, 'lmdb');
        if (damage === 'broken link' || damage === 'broken ancestor') {
          const ancestor = damage === 'broken ancestor';
          mkdirSync(ancestor ? layout.appRoot : layout.stateRoot, {
            recursive: true,
          });
          symlinkSync(
            join(dataRoot, 'missing-target'),
            ancestor ? layout.stateRoot : layout.controlPath,
            'dir',
          );
        } else if (damage === 'missing table') {
          const db = await createControlDBClient('lmdb', {
            path: layout.controlPath,
          });
          await db.close();
        } else {
          mkdirSync(volume, { recursive: true });
          if (damage === 'empty data')
            writeFileSync(join(volume, 'data.mdb'), '');
          if (damage === 'inaccessible directory')
            chmodSync(layout.controlPath, 0);
        }
        await withLocalAppStorageLayout(layout, async () => {
          // Permissions can fail during configuration or the native open.
          const refusal = {
            code:
              damage === 'inaccessible directory'
                ? expect.stringMatching(
                    /^(EACCES|WHARFIE_READ_ONLY_STORE_NOT_FOUND)$/,
                  )
                : 'WHARFIE_READ_ONLY_STORE_NOT_FOUND',
          };
          for (const read of readers) {
            await expect(read()).rejects.toMatchObject(refusal);
          }
          await expect(
            inspectCoordinatorAuthority({ appId, configuration }),
          ).rejects.toMatchObject(refusal);
          await expect(
            inspectExecutionLedgerRun({ runId, configuration }),
          ).rejects.toMatchObject(refusal);
          const mutateDirect = jest.fn(async () => ({ applied: true }));
          await expect(
            routeLocalResidentMutation({
              appId,
              requestId: 'submit',
              command: 'submit',
              request: {},
              configuration,
              mutateDirect,
              failureMessage: 'Submit failed.',
            }),
          ).rejects.toMatchObject(refusal);
          expect(mutateDirect).not.toHaveBeenCalled();
        });
      } finally {
        if (damage === 'inaccessible directory')
          chmodSync(layout.controlPath, 0o700);
        rmSync(dataRoot, { recursive: true, force: true });
      }
    },
  );
});

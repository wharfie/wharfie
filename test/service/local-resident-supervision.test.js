/* eslint-env jest */
/* eslint-disable jsdoc/require-jsdoc */

import { expect, it, jest } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import net, { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { withLocalAppStorageLayout } from '../../../src/core/lib/config/local-app-storage-context.js';
import { readLocalStoreVolume } from '../../../src/core/lib/db/lmdb-volume.js';
import { createCoordinatorAuthority } from '../../../src/core/lib/db/tables/coordinator-authority.js';
import { createLedgerServiceOwnership } from '../../../src/core/lib/db/tables/ledger-service-lifecycle.js';
import { validateArtifactRuntime } from '../../../src/core/resources/builds/lib/revision-runtime-assets.js';
import { localActivityWorkerGuard } from '../../../src/core/runtime/activity-worker-guard.js';
import { createApplicationRevision } from '../../../src/core/runtime/application-revision.js';
import { prepareApplicationStateReadiness } from '../../../src/core/runtime/application-state-readiness.js';
import {
  openApplicationStateDB,
  resolveApplicationStateStoreConfiguration,
} from '../../../src/core/runtime/application-state-store.js';
import { createLocalAppStorageLayout } from '../../../src/core/runtime/local-app-storage.js';
import {
  acquireLocalServiceSession,
  getLocalServiceSessionOwnerCommandEndpoint,
  localSessionEndpointsAbsent,
} from '../../../src/core/runtime/local-service-session.js';
import {
  resolveExecutionLedgerStoreConfiguration,
  withExecutionLedger,
  withExecutionLedgerCoordinatorAuthority,
} from '../../../src/core/runtime/operator/execution-ledger-store.js';
import { acquireLocalLedgerServiceSession } from '../../../src/core/runtime/services/ledger-service.js';
import { runLocalResidentActivityService } from '../../../src/core/runtime/services/resident-activity-worker.js';
import {
  consumeSupervisedPredecessor,
  openLocalResidentSupervision,
  stoppedSupervisedOwner,
} from '../../../src/core/runtime/services/local-resident-supervision.js';
import { createRevision, TARGET } from '../../helpers/macos-upgrade.js';

const scope = { machine: 'machine', boot: 'boot', parent: 'supervisor' };
const prior = { ...scope, pid: 1234, group: 5678 };

it.each([
  { ...scope, boot: 'next-boot' },
  { ...scope, machine: 'different-host-or-pid-namespace' },
  { ...scope, parent: 'restarted-parent' },
])('never probes stale process IDs after a scope change: %o', (current) => {
  const probe = jest.fn(() => true);
  expect(stoppedSupervisedOwner(prior, current, probe)).toBe(false);
  expect(probe).not.toHaveBeenCalled();
});

it('requires positive absence of both process and group in one boot', () => {
  for (const live of [prior.pid, -prior.group]) {
    expect(stoppedSupervisedOwner(prior, scope, (id) => id !== live)).toBe(
      false,
    );
  }
  for (const group of [undefined, 0, 1, -2, 2 ** 32, '5678']) {
    expect(stoppedSupervisedOwner({ ...prior, group }, scope, () => true)).toBe(
      false,
    );
  }
  expect(stoppedSupervisedOwner(prior, scope, () => true)).toBe(true);
  expect(
    stoppedSupervisedOwner({ ...prior, group: null }, scope, () => true),
  ).toBe(true);
});

it('never grants automatic takeover from a caller-supplied snapshot', () => {
  const snapshot = /** @type {any} */ ({ ...prior, status: 'ACTIVE' });
  expect(() => consumeSupervisedPredecessor(snapshot, {})).toThrow(
    /proof is unavailable/,
  );
});

it('enrolls only the two reviewed native stores, including after the launcher has exited', async () => {
  const appId = 'upgrade-test';
  const fixture = createRevision({ appId });
  const { schedules: _schedules, ...idle } = fixture.contract;
  const revision = createApplicationRevision({
    contract: idle,
    inputs: fixture.inputs,
  });
  const { revisionId, contract } = revision;
  const manifest = { ...contract, targets: [TARGET] };
  const execution = {
    kind: /** @type {const} */ ('embedded'),
    manifest,
    embeddedRevision: {
      revision,
      runtime: validateArtifactRuntime({
        schemaVersion: 1,
        kind: 'artifactRuntime',
        appId,
        revisionId,
        target: TARGET,
      }),
    },
  };
  const root = mkdtempSync(join(tmpdir(), 'upgrade-'));
  const layout = createLocalAppStorageLayout({ dataRoot: root, appId });
  try {
    await withLocalAppStorageLayout(layout, async () => {
      const configuration = resolveExecutionLedgerStoreConfiguration();
      const destination = resolveApplicationStateStoreConfiguration();
      const start = async (/** @type {string} */ file, operand = file) => {
        const controller = new AbortController();
        const worker = runLocalResidentActivityService(
          {
            execution,
            signal: controller.signal,
            supervision: { file: operand, enroll: true },
          },
          {},
        );
        try {
          await Promise.race([
            worker,
            (async () => {
              for (let i = 0; i < 200 && !controller.signal.aborted; i++) {
                if (existsSync(file)) return;
                await delay(20);
              }
              throw new Error('No private enrollment.');
            })(),
          ]);
        } finally {
          controller.abort();
          await worker;
        }
        return JSON.parse(readFileSync(file, 'utf8')).record;
      };
      // First use creates both volumes. Subsequent launches have to retain
      // those very objects, even if replacements contain identical bytes.
      const initial = await start(join(root, 'initial'));
      const { stores, volume } = readLocalStoreVolume(layout);
      expect(volume).toBe(initial.volume);
      const file = join(root, 'candidate');
      const operand = `volume:${volume}:${file}`;
      const open = (value = operand, enroll = true) =>
        openLocalResidentSupervision({
          identity: { appId, revisionId, manifest },
          configuration,
          destination,
          request: { file: value, enroll },
        });
      await expect(open(`volume::${file}`)).rejects.toThrow(/proof/);
      for (const { data, lock } of stores) {
        for (const [path] of [data, lock]) {
          const supervisor = await open();
          const { review } = supervisor;
          if (!review) throw new Error('Missing volume review.');
          renameSync(path, `${path}.old`);
          try {
            copyFileSync(`${path}.old`, path);
            // Swap after shell check, before worker startup.
            await expect(open()).rejects.toThrow(/volume proof/);
            // Swap after supervisor preflight, before native acquisition.
            await expect(
              review.run(() =>
                withExecutionLedger((_ledger, context) =>
                  supervisor.inspect(context),
                ),
              ),
            ).rejects.toThrow(/volume proof/);
            expect(existsSync(file)).toBe(false);
          } finally {
            renameSync(`${path}.old`, path);
          }
        }
      }
      // An unreviewed facade cannot be passed off as an inspected native open.
      const bypassed = await open();
      await expect(
        withExecutionLedger((_ledger, context) => bypassed.inspect(context)),
      ).rejects.toThrow(/control proof/);
      // The application volume is opened later for adoption. Swap its data
      // after control inspection, while the native application handle is held.
      const supervisor = await open();
      if (!supervisor.review) throw new Error('Missing volume review.');
      await supervisor.review.run(() =>
        withExecutionLedger(async (_ledger, context) => {
          await supervisor.inspect(context);
          const application = await openApplicationStateDB({
            configuration: destination,
          });
          const [path] = stores[1].data;
          renameSync(path, `${path}.old`);
          try {
            copyFileSync(`${path}.old`, path);
            await expect(
              application.db.get({
                tableName: destination.tableName,
                keyName: 'id',
                keyValue: 'probe',
              }),
            ).rejects.toThrow(/volume proof/);
          } finally {
            renameSync(`${path}.old`, path);
            await application.close();
          }
          // Restoring the reviewed path cannot manufacture the missing check.
          expect(() => supervisor.review?.verify()).toThrow(
            /application proof/,
          );
        }),
      );
      expect(existsSync(file)).toBe(false);
      expect(await start(file, operand)).toMatchObject({ volume });
      await expect(open()).rejects.toThrow(/proof/);
      await expect(open(file, false)).rejects.toThrow(/proof/);
      await expect(open(operand, false)).resolves.toHaveProperty('review');
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);

it('vetoes replacement if either exact endpoint is still listening', async () => {
  const identity = {
    serviceId: 'supervised-test',
    sessionId: randomUUID(),
    sessionRoot: join(tmpdir(), randomUUID()),
  };
  const session = await acquireLocalServiceSession(identity);
  try {
    await expect(localSessionEndpointsAbsent(identity)).resolves.toBe(false);
  } finally {
    await session.release();
  }
  const command = createServer((socket) => socket.end());
  command.listen(getLocalServiceSessionOwnerCommandEndpoint(identity));
  await once(command, 'listening');
  try {
    await expect(localSessionEndpointsAbsent(identity)).resolves.toBe(false);
  } finally {
    const closed = once(command, 'close');
    command.close();
    await closed;
  }
  await expect(localSessionEndpointsAbsent(identity)).resolves.toBe(true);
  const probe = jest
    .spyOn(net, 'createConnection')
    .mockImplementationOnce(() => {
      throw Object.assign(new Error('unavailable'), { code: 'EACCES' });
    });
  try {
    await expect(localSessionEndpointsAbsent(identity)).resolves.toBe(false);
  } finally {
    probe.mockRestore();
  }
  const pending = new net.Socket();
  const stalled = jest
    .spyOn(net, 'createConnection')
    .mockReturnValueOnce(pending);
  try {
    await expect(localSessionEndpointsAbsent(identity)).resolves.toBe(false);
    expect(pending.destroyed).toBe(true);
  } finally {
    stalled.mockRestore();
    pending.destroy();
  }
});

it('binds clean restarts and one-shot takeover to the last witness and physical stores', async () => {
  const root = mkdtempSync(join(tmpdir(), 'supervised-'));
  const appId = 'supervised-test';
  const file = join(root, 'profile');
  const identity = {
    appId,
    revisionId: `wrv1_${'A'.repeat(43)}`,
    manifest: { activities: { audit: { uncertainty: 'read-only' } } },
  };
  const layout = createLocalAppStorageLayout({ dataRoot: root, appId });
  // Only simulate the previous host disappearing. The endpoints, control
  // authority, adoption records, destination and on-disk profile are real.
  const kill = process.kill;
  const groupProbes = /** @type {string[]} */ ([]);
  const probe = jest
    .spyOn(process, 'kill')
    .mockImplementation((pid, signal) => {
      if (pid === -0x7fffffff && signal === 0 && groupProbes.length) {
        const state = groupProbes.shift();
        if (state === 'alive') return true;
        throw Object.assign(new Error('reaping'), { code: state });
      }
      if ((pid === process.pid || pid === -0x7fffffff) && signal === 0) {
        throw Object.assign(new Error('gone'), { code: 'ESRCH' });
      }
      return kill(pid, signal);
    });
  const parentPid = process.ppid;
  const adopted = parentPid + 1;
  // Node reads this live. Jest copies it, so restore a getter to control it.
  const ppid = Object.getOwnPropertyDescriptor(process, 'ppid') ?? {};
  const parent = jest.fn(() => parentPid);
  Object.defineProperty(process, 'ppid', { configurable: true, get: parent });
  try {
    await withLocalAppStorageLayout(layout, async () => {
      const configuration = resolveExecutionLedgerStoreConfiguration();
      const destination = resolveApplicationStateStoreConfiguration();
      const open = (enroll = false) =>
        openLocalResidentSupervision({
          identity,
          configuration,
          destination,
          request: { file, enroll },
        });
      const enrollment = await open(true);
      // This parent exits just after its identity was checked. Never bind to
      // the process that adopted this worker instead.
      parent.mockReturnValue(adopted);
      parent.mockReturnValueOnce(parentPid).mockReturnValueOnce(parentPid);
      const orphaned = await open(true);
      parent.mockReturnValue(parentPid);
      await withExecutionLedger(async (ledger, context) => {
        const authorities = createCoordinatorAuthority(context);
        const ownership = createLedgerServiceOwnership(context);
        const acquireOwner = () =>
          acquireLocalLedgerServiceSession({
            appId,
            ownership,
            sessionRoot: context.sessionPath,
            ownerKind: 'resident',
          });
        const first = await acquireOwner();
        let initial = '';
        try {
          await enrollment.inspect(context);
          await orphaned.inspect(context);
          await withExecutionLedgerCoordinatorAuthority({
            appId,
            coordinatorId: first.sessionId,
            context,
            ledger,
            async handler(bound, authority) {
              const readiness = await prepareApplicationStateReadiness({
                appId,
                ledger: bound,
                controlContext: context,
                configuration: destination,
              });
              const guard = localActivityWorkerGuard.getStore();
              parent.mockReturnValue(adopted);
              await expect(
                orphaned.arm(authority, readiness, first.ownership),
              ).rejects.toThrow(/proof/);
              expect(existsSync(file)).toBe(false);
              expect(guard?.supervisorAttached).toBeUndefined();
              parent.mockReturnValue(parentPid);
              await enrollment.arm(authority, readiness, first.ownership);
              initial = readFileSync(file, 'utf8');
              const { record } = JSON.parse(initial);
              // The exact profile: the parent appears only as a digest.
              const hash = expect.stringMatching(/^[a-f0-9]{64}$/);
              expect(record).toEqual({
                version: 1,
                scope: hash,
                machine: hash,
                boot: hash,
                parent: hash,
                volume: hash,
                ownerId: hash,
                readinessId: readiness.record_digest,
                pid: process.pid,
                group: null,
                authority: expect.objectContaining({ status: 'ACTIVE' }),
              });
              expect(guard?.supervisorAttached?.()).toBe(true);
              parent.mockReturnValue(adopted);
              expect(guard?.supervisorAttached?.()).toBe(false);
              parent.mockReturnValue(parentPid);
              const pin = guard?.beforeHelperStart;
              if (!pin) throw new Error('Missing helper launch barrier.');
              await pin(0x7fffffff);
            },
          });
        } finally {
          await first.release();
        }
        const last = readFileSync(file, 'utf8');
        expect(last).not.toBe(initial);
        writeFileSync(file, initial);
        await expect((await open()).inspect(context)).rejects.toThrow(/proof/);
        writeFileSync(file, last);
        const data = join(layout.applicationStatePath, 'lmdb', 'data.mdb');
        renameSync(data, `${data}.saved`);
        try {
          copyFileSync(`${data}.saved`, data);
          await expect(open()).rejects.toThrow(/proof/);
        } finally {
          renameSync(`${data}.saved`, data);
        }
        const clean = await open();
        await expect(clean.inspect(context)).resolves.toBeUndefined();
        const second = await acquireOwner();
        try {
          const { authority } = await authorities.acquire({
            appId,
            coordinatorId: second.sessionId,
            requestId: 'second-acquire',
          });
          const readiness = await prepareApplicationStateReadiness({
            appId,
            ledger: ledger.bindCoordinatorAuthority(authority),
            controlContext: context,
            configuration: destination,
          });
          await expect((await open()).inspect(context)).rejects.toThrow(
            /proof/,
          );
          await localActivityWorkerGuard.run(
            new AbortController(),
            async () => {
              await clean.arm(authority, readiness, second.ownership);
              const pin =
                localActivityWorkerGuard.getStore()?.beforeHelperStart;
              if (!pin) throw new Error('Missing helper launch barrier.');
              await pin(0x7fffffff);
            },
          );
          await expect((await open()).inspect(context)).rejects.toThrow(
            /proof/,
          );
          await second.commandSession.release();
          // The replacement can arrive between lease EOF and the host OS
          // reaping the last helper descendant. Only ESRCH proves exit.
          groupProbes.push('alive', 'EPERM', 'ESRCH');
          const observed = await (await open()).inspect(context);
          expect(groupProbes).toEqual([]);
          if (!observed) throw new Error('Expected an ACTIVE predecessor.');
          expect(() =>
            consumeSupervisedPredecessor(observed, { ...context }),
          ).toThrow(/proof/);
          expect(consumeSupervisedPredecessor(observed, context)).toBe(
            observed,
          );
          expect(() => consumeSupervisedPredecessor(observed, context)).toThrow(
            /proof/,
          );
        } finally {
          await second.release();
        }
        // A later claim can reuse the same session ID after release. Even
        // with both sockets down and the old authority intact, it is not
        // the owner that published this profile.
        const { serviceId, scopeId, principalId, sessionId, claimedAt } =
          second.ownership;
        const claim = { serviceId, scopeId, principalId, sessionId };
        const reused = await ownership.claimOwnership({
          ...claim,
          appId,
          ownerKind: 'resident',
          expected: null,
          claimedAt: claimedAt + 1,
        });
        try {
          await expect((await open()).inspect(context)).rejects.toThrow(
            /proof/,
          );
        } finally {
          await ownership.releaseOwnership({
            ...claim,
            generation: reused.ownership.generation,
          });
        }
      });
    });
  } finally {
    Object.defineProperty(process, 'ppid', ppid);
    probe.mockRestore();
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);

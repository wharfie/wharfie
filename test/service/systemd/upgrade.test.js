import { describe, expect, it, jest } from '@jest/globals';
import { promises as fsp } from 'node:fs';
import path from 'node:path';

import { hasOpenLmdbEnvironment } from '../../../src/storage/adapters/lmdb.js';
import createVanillaDB from '../../../src/storage/adapters/vanilla.js';
import {
  createCoordinatorAuthority,
  createCoordinatorAuthorityToken,
} from '../../../src/ledger/coordinator-authority.js';
import { createLocalApplicationActivation } from '../../../src/ledger/local-application-activation.js';
import { inspectArtifactBytes } from '../../../src/host/packaged-artifact.js';
import {
  validateSingleNodeRemoteServiceIdentity,
  validateSingleNodeRemoteServiceStatus,
} from '../../../src/deployment/single-node-remote-activation.js';
import { readSystemdUserServiceReleaseByReference } from '../../../src/service/systemd/systemd-user-service-manager.js';
import {
  REVISION_ID,
  APP_ID,
  TARGET,
  createHarness,
  eraseActivationRecord,
  readActivationRecord,
  systemdMutations,
} from './manager-fixture.js';

/** @param {Record<string, any>} harness - Harness. @returns {Promise<void>} - Moves an exact ACTIVATING target into source restoration. */
async function beginActivationSourceRestore(harness) {
  const db = await harness.controlDBClient('lmdb', {
    path: harness.layout.controlPath,
  });
  try {
    const activation = createLocalApplicationActivation({
      db,
      tableName: harness.layout.executionLedgerTable,
    });
    const current = await activation.get({ appId: APP_ID });
    await activation.beginSourceRestore({
      appId: APP_ID,
      transitionId: current.transition.transitionId,
    });
  } finally {
    await db.close?.();
  }
}

describe('systemd user service manager', () => {
  it('excludes a competing update through the confirmed takeover CAS and release', async () => {
    const harness = await createHarness();
    await harness.operator.install();
    await harness.operator.stop();
    const { controlPath, executionLedgerTable: tableName } = harness.layout;
    const seed = createVanillaDB({ path: controlPath });
    const { authority: observedAuthority } = await createCoordinatorAuthority({
      db: seed,
      tableName,
    }).acquire({
      appId: APP_ID,
      coordinatorId: 'old-owner',
      requestId: 'original-acquisition',
    });
    await seed.close();
    const before = await readActivationRecord(harness);
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    harness.calls.length = 0;

    /** @type {string[]} */
    const trace = [];
    let held = false;
    const acquireOperationLock = async () => {
      if (held) {
        trace.push('busy');
        throw new Error('service lock busy');
      }
      held = true;
      trace.push('lock');
      return async () => {
        held = false;
        trace.push('unlock');
      };
    };
    const reader = harness.createOperatorForTarget(TARGET, {
      acquireOperationLock,
    });
    const openForUpdate = jest.fn(harness.controlDBClient);
    const writer = harness.createOperatorForTarget(TARGET, {
      acquireOperationLock,
      createActivationControlDBClient: openForUpdate,
    });
    await reader.withLockedStatus(
      { retainedTransition: true },
      async (/** @type {Record<string, any>} */ status) => {
        expect(status.activation.selected).toEqual(before?.selected);
        const db = createVanillaDB({ path: controlPath });
        const store = createCoordinatorAuthority({ db, tableName });
        const write = db.transactionWrite;
        jest
          .spyOn(db, 'transactionWrite')
          .mockImplementationOnce(async (input) => {
            trace.push('takeover');
            await expect(writer.update()).rejects.toThrow('service lock busy');
            return await write(input);
          });
        try {
          const successor = await store.takeover({
            appId: APP_ID,
            coordinatorId: 'replacement',
            requestId: 'replace-owner',
            observedAuthority,
            confirmAuthorityReplacement: true,
          });
          const released = await store.release({
            authority: createCoordinatorAuthorityToken(successor.authority),
            requestId: 'release-replacement',
          });
          expect(released.applied).toBe(true);
          trace.push('release');
          return released;
        } finally {
          await db.close();
          trace.push('close');
        }
      },
    );
    expect(trace).toEqual([
      'lock',
      'takeover',
      'busy',
      'release',
      'close',
      'unlock',
    ]);
    expect(openForUpdate).not.toHaveBeenCalled();
    expect(systemdMutations(harness.calls)).toEqual([]);
    expect(await readActivationRecord(harness)).toEqual(before);
    await harness.operator.start();
    await expect(writer.update()).resolves.toMatchObject({
      requestStatus: 'fulfilled',
      outcome: 'target-active',
    });
  }, 30_000);

  it('installs exact bytes, enables the fixed unit, and reports durable health', async () => {
    const harness = await createHarness();
    const source = await inspectArtifactBytes(harness.artifactPath);

    await expect(harness.operator.install()).resolves.toMatchObject({
      schemaVersion: 1,
      kind: 'wharfie.service.result',
      action: 'install',
      appId: APP_ID,
      outcome: 'target-active',
      health: 'healthy',
      activeArtifactId: source.artifactId,
      activeRevisionId: REVISION_ID,
    });

    const installedArtifact = path.join(
      harness.layout.releasesRoot,
      source.artifactId,
      'app',
    );
    await expect(fsp.readFile(installedArtifact)).resolves.toEqual(
      Buffer.from('packaged-artifact-v1'),
    );
    await expect(fsp.readlink(harness.layout.currentLink)).resolves.toBe(
      path.join('releases', source.artifactId),
    );
    await expect(
      fsp.readFile(harness.layout.unitPath, 'utf8'),
    ).resolves.toContain(
      'Environment="WHARFIE_RUNTIME_COMMAND=ledger-service"',
    );
    const installation = JSON.parse(
      await fsp.readFile(harness.layout.installationPath, 'utf8'),
    );
    expect(installation).toMatchObject({
      state: 'installed',
      appId: APP_ID,
      principal: { uid: 1000, linger: true },
      current: { artifactId: source.artifactId, revisionId: REVISION_ID },
    });
    await expect(
      readSystemdUserServiceReleaseByReference({
        layout: harness.layout,
        uid: process.getuid?.() ?? 1000,
        target: TARGET,
        reference: {
          artifactId: source.artifactId,
          revisionId: REVISION_ID,
        },
      }),
    ).resolves.toMatchObject({
      appId: APP_ID,
      artifactId: source.artifactId,
      revisionId: REVISION_ID,
      artifactPath: installedArtifact,
    });
    await expect(
      readSystemdUserServiceReleaseByReference({
        layout: harness.layout,
        uid: process.getuid?.() ?? 1000,
        target: TARGET,
        reference: {
          artifactId: source.artifactId,
          revisionId: `wrv1_${Buffer.alloc(32, 9).toString('base64url')}`,
        },
      }),
    ).rejects.toThrow(/immutable release disagrees with its reference/);
    expect(harness.calls).toEqual(
      expect.arrayContaining([
        {
          command: 'systemctl',
          args: [
            '--user',
            'show',
            '--property=UnitPath',
            '--value',
            '--no-pager',
          ],
        },
        {
          command: 'systemctl',
          args: ['--user', 'daemon-reload'],
        },
        {
          command: 'systemctl',
          args: ['--user', 'enable', 'wharfie-service-demo.service'],
        },
      ]),
    );

    await expect(harness.operator.status()).resolves.toMatchObject({
      schemaVersion: 3,
      kind: 'wharfie.service.status',
      health: 'healthy',
      systemd: { activeState: 'active', unitFileState: 'enabled' },
      wiring: {
        state: 'managed',
        unitFile: 'managed',
        effectiveUnit: 'managed',
        cleanupPending: false,
      },
      runtime: {
        status: 'READY',
        revisionId: REVISION_ID,
        session: 'active',
      },
      desiredConvergence: {
        desired: {
          artifactId: source.artifactId,
          revisionId: REVISION_ID,
        },
        disposition: 'authorized',
        basis: 'durable-active',
      },
    });
  });

  it('converges an absent service without requiring an install/update guess', async () => {
    const harness = await createHarness();
    const target = await inspectArtifactBytes(harness.artifactPath);

    await expect(harness.operator.converge()).resolves.toMatchObject({
      schemaVersion: 1,
      kind: 'wharfie.service.result',
      action: 'converge',
      requestStatus: 'fulfilled',
      outcome: 'target-active',
      health: 'healthy',
      activeArtifactId: target.artifactId,
      activeRevisionId: REVISION_ID,
    });
    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'healthy',
      activation: {
        phase: 'ACTIVE',
        selected: {
          artifactId: target.artifactId,
          revisionId: REVISION_ID,
        },
      },
    });
  });

  it('converges an already healthy exact target without changing its activation generation', async () => {
    const harness = await createHarness();
    await harness.operator.converge();
    const activationBefore = await readActivationRecord(harness);
    harness.calls.length = 0;

    await expect(harness.operator.converge()).resolves.toMatchObject({
      action: 'converge',
      requestStatus: 'fulfilled',
      outcome: 'target-active',
      health: 'healthy',
    });
    await expect(readActivationRecord(harness)).resolves.toEqual(
      activationBefore,
    );
    expect(systemdMutations(harness.calls)).toEqual([]);
  });

  it('lets systemd finish a pending automatic restart without holding the control store or bouncing the successor', async () => {
    const inspect = jest.fn(inspectArtifactBytes);
    const harness = await createHarness({
      useProductionControlDB: true,
      inspectArtifactBytes: inspect,
    });
    await harness.operator.converge();
    const before = await readActivationRecord(harness);
    harness.calls.length = 0;
    harness.state.restartPending = true;
    harness.state.runtimeMode = 'stale-session';
    const read = harness.readRuntimeState.getMockImplementation();
    /** @type {boolean[]} */
    const storeHeld = [];
    inspect.mockImplementation(async (file) => {
      storeHeld.push(hasOpenLmdbEnvironment(harness.layout.controlPath));
      return await inspectArtifactBytes(file);
    });
    harness.readRuntimeState.mockImplementation(async () => {
      storeHeld.push(hasOpenLmdbEnvironment(harness.layout.controlPath));
      const state = await read();
      if (harness.state.restartPending) {
        // The restart timer expires just after the first observation of
        // activating/auto-restart with the killed resident's stale READY.
        harness.state.restartPending = false;
        harness.state.runtimeMode = 'matching';
      }
      return state;
    });

    await expect(harness.operator.converge()).resolves.toMatchObject({
      requestStatus: 'fulfilled',
      outcome: 'target-active',
      health: 'healthy',
    });
    expect(storeHeld).toContain(false);
    expect(storeHeld).not.toContain(true);
    expect(systemdMutations(harness.calls)).toEqual([]);
    await expect(readActivationRecord(harness)).resolves.toEqual(before);
  });

  it('repairs an automatic restart that goes inactive with the killed resident’s stale READY', async () => {
    const harness = await createHarness();
    await harness.operator.converge();
    harness.calls.length = 0;
    harness.state.restartPending = true;
    harness.state.runtimeMode = 'stale-session';
    harness.state.repairRuntimeOnStartOnce = true;
    const read = harness.readRuntimeState.getMockImplementation();
    harness.readRuntimeState.mockImplementationOnce(async () => {
      harness.state.restartPending = false;
      harness.state.active = false;
      return await read();
    });

    await expect(harness.operator.converge()).resolves.toMatchObject({
      requestStatus: 'fulfilled',
      health: 'healthy',
      outcome: 'target-active',
    });
    const actions = systemdMutations(harness.calls).map(({ args }) => args[1]);
    expect(
      actions.filter((action) =>
        ['stop', 'reset-failed', 'start'].includes(action),
      ),
    ).toEqual(['start']);
  });

  it('does not claim recovery or restart a resident stuck in STARTING', async () => {
    const harness = await createHarness();
    await harness.operator.converge();
    harness.calls.length = 0;
    harness.state.runtimeMode = 'starting';

    // With no elapsed time the attempt cap alone must end the poll. There
    // are three observations, with a wait between them but none after the last.
    const wait = jest.fn(async () => undefined);
    const operator = harness.createOperatorForTarget(TARGET, {
      monotonicNow: () => 0,
      startTimeoutMs: 2,
      pollIntervalMs: 1,
      wait,
    });
    await expect(operator.converge()).rejects.toMatchObject({
      code: 'systemd-user-service-health-timeout',
      expected: 'healthy-or-failed',
      status: { health: 'starting' },
    });
    expect(wait.mock.calls).toEqual([[1], [1]]);
    expect(systemdMutations(harness.calls)).toEqual([]);
  });

  it('keeps the STARTING observation without sleeping when its final probe consumes the activation budget', async () => {
    const h = await createHarness();
    await h.operator.converge();
    h.calls.length = 0;
    h.state.runtimeMode = 'starting';
    const execute = h.execute.getMockImplementation();
    const wait = jest.fn(async () => undefined);
    let clock = 0;
    const operator = h.createOperatorForTarget(TARGET, {
      monotonicNow: () => clock,
      startTimeoutMs: 10,
      wait,
      execute: async (
        /** @type {string} */ command,
        /** @type {string[]} */ args,
        /** @type {{timeoutMs: number} | undefined} */ limit,
      ) => {
        const result = await execute(command, args);
        // Linger is the last part of a complete observation. Only the bounded
        // activation poll should consume time, not its unbounded preflight.
        if (command === 'loginctl' && limit) clock += limit.timeoutMs;
        return result;
      },
    });
    await expect(operator.converge()).rejects.toMatchObject({
      code: 'systemd-user-service-health-timeout',
      expected: 'healthy-or-failed',
      status: { health: 'starting', persistence: { linger: true } },
    });
    expect(clock).toBe(10);
    expect(wait).not.toHaveBeenCalled();
    expect(systemdMutations(h.calls)).toEqual([]);
  });

  it.each(['automatic restart', 'stop'])(
    'repairs the selected release when the resident fails during %s',
    async (phase) => {
      const harness = await createHarness();
      await harness.operator.converge();
      harness.calls.length = 0;
      if (phase === 'automatic restart') {
        harness.state.restartPending = true;
        harness.readRuntimeState.mockImplementationOnce(async () => {
          harness.state.restartPending = false;
          harness.state.systemdMode = 'failed';
          return null;
        });
      } else {
        harness.state.runtimeMode = 'wrong-process';
        harness.state.repairRuntimeOnStartOnce = true;
        harness.state.exitFailedOnStopOnce = true;
      }

      await expect(harness.operator.converge()).resolves.toMatchObject({
        health: 'healthy',
        outcome: 'target-active',
      });
      const actions = systemdMutations(harness.calls).map(
        ({ args }) => args[1],
      );
      expect(
        actions.filter((action) =>
          ['stop', 'reset-failed', 'start'].includes(action),
        ),
      ).toEqual(['stop', 'reset-failed', 'start']);
    },
  );

  it('refuses to reset a different unit that appeared during stop', async () => {
    const harness = await createHarness();
    await harness.operator.converge();
    harness.calls.length = 0;
    harness.state.systemdMode = 'failed';
    const execute = harness.execute.getMockImplementation();
    harness.execute.mockImplementation(
      async (/** @type {string} */ command, /** @type {string[]} */ args) => {
        const result = await execute(command, args);
        if (command === 'systemctl' && args[1] === 'stop') {
          harness.state.fragmentPath = '/etc/systemd/user/foreign.service';
        }
        return result;
      },
    );

    await expect(harness.operator.converge()).rejects.toThrow(
      /cannot reset failure on different unit wiring/,
    );
    expect(systemdMutations(harness.calls).map(({ args }) => args[1])).toEqual([
      'stop',
    ]);
  });

  it('clears systemd failure state and restarts an exact desired target', async () => {
    const harness = await createHarness();
    await harness.operator.converge();
    const activationBefore = await readActivationRecord(harness);
    harness.state.systemdMode = 'failed';
    harness.calls.length = 0;

    await expect(harness.operator.converge()).resolves.toMatchObject({
      action: 'converge',
      requestStatus: 'fulfilled',
      outcome: 'target-active',
      health: 'healthy',
    });
    await expect(readActivationRecord(harness)).resolves.toEqual(
      activationBefore,
    );
    expect(harness.calls).toEqual(
      expect.arrayContaining([
        {
          command: 'systemctl',
          args: ['--user', 'stop', 'wharfie-service-demo.service'],
        },
        {
          command: 'systemctl',
          args: ['--user', 'reset-failed', 'wharfie-service-demo.service'],
        },
        {
          command: 'systemctl',
          args: ['--user', 'start', 'wharfie-service-demo.service'],
        },
      ]),
    );
  });

  it('restarts an exact desired target whose live runtime proof is degraded', async () => {
    const harness = await createHarness();
    await harness.operator.converge();
    const activationBefore = await readActivationRecord(harness);
    harness.state.runtimeMode = 'wrong-process';
    harness.state.repairRuntimeOnStartOnce = true;
    harness.calls.length = 0;

    await expect(harness.operator.converge()).resolves.toMatchObject({
      action: 'converge',
      requestStatus: 'fulfilled',
      outcome: 'target-active',
      health: 'healthy',
    });
    await expect(readActivationRecord(harness)).resolves.toEqual(
      activationBefore,
    );
    expect(harness.calls).toEqual(
      expect.arrayContaining([
        {
          command: 'systemctl',
          args: ['--user', 'stop', 'wharfie-service-demo.service'],
        },
        {
          command: 'systemctl',
          args: ['--user', 'start', 'wharfie-service-demo.service'],
        },
      ]),
    );
  });

  it('replaces a permanently failed first-install target with a different desired artifact', async () => {
    const harness = await createHarness();
    const failing = await inspectArtifactBytes(harness.artifactPath);
    harness.state.failedArtifactId = failing.artifactId;

    await expect(harness.operator.converge()).resolves.toMatchObject({
      action: 'converge',
      requestStatus: 'pending',
      outcome: 'in-flight',
      activeArtifactId: null,
    });

    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    const desired = await inspectArtifactBytes(harness.artifactPath);

    await expect(harness.operator.converge()).resolves.toMatchObject({
      action: 'converge',
      requestStatus: 'fulfilled',
      outcome: 'target-active',
      health: 'healthy',
      activeArtifactId: desired.artifactId,
      rollbackArtifactId: null,
    });
  });

  it('converges a new invoking artifact through the ordinary update path', async () => {
    const harness = await createHarness();
    const source = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.converge();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    const target = await inspectArtifactBytes(harness.artifactPath);

    await expect(harness.operator.converge()).resolves.toMatchObject({
      action: 'converge',
      requestStatus: 'fulfilled',
      outcome: 'target-active',
      health: 'healthy',
      activeArtifactId: target.artifactId,
      rollbackArtifactId: source.artifactId,
    });
  });

  it('checks both retained releases under the activation lock and resumes only their exact change', async () => {
    const harness = await createHarness();
    const a = await harness.operator.converge();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    const b = await harness.operator.converge();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v1');
    const inspect = () => harness.operator.status({ retainedTransition: true });
    const before = await inspect();
    const { retainedTransition } = before;
    const target = {
      intent: { appId: APP_ID },
      artifact: { artifactId: a.activeArtifactId, revisionId: REVISION_ID },
    };
    const source = {
      intent: { appId: APP_ID },
      artifact: { artifactId: b.activeArtifactId, revisionId: REVISION_ID },
    };
    expect(
      validateSingleNodeRemoteServiceIdentity(before, source, target),
    ).toMatchObject({ activeArtifactId: b.activeArtifactId });
    const guard = { retainedTransition: retainedTransition.next };
    harness.calls.length = 0;
    await expect(
      harness.operator.converge({
        retainedTransition: retainedTransition.last,
      }),
    ).rejects.toThrow(/retained release pair/);
    expect(systemdMutations(harness.calls)).toEqual([]);
    harness.state.failStartResponseOnce = true;
    await expect(harness.operator.converge(guard)).rejects.toMatchObject({
      code: 'systemd-user-service-activation-recovery-required',
    });
    await expect(inspect()).resolves.toMatchObject({
      retainedTransition: { pending: retainedTransition.next },
      desiredConvergence: {
        disposition: 'authorized',
        basis: 'durable-change',
      },
      activation: {
        action: 'update',
        rollback: { artifactId: a.activeArtifactId },
      },
    });
    await expect(harness.operator.converge(guard)).resolves.toMatchObject({
      activeArtifactId: a.activeArtifactId,
      rollbackArtifactId: b.activeArtifactId,
      health: 'healthy',
    });
    harness.calls.length = 0;
    const after = await inspect();
    expect(after).toMatchObject({
      retainedTransition: { last: retainedTransition.next },
    });
    expect(validateSingleNodeRemoteServiceStatus(after, target)).toMatchObject({
      health: 'healthy',
    });
    await expect(harness.operator.converge(guard)).resolves.toMatchObject({
      activeArtifactId: a.activeArtifactId,
    });
    expect(systemdMutations(harness.calls)).toEqual([]);
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    await harness.operator.converge();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v1');
    await expect(harness.operator.converge(guard)).rejects.toThrow(
      /retained release pair/,
    );
  }, 30_000);

  it('does not start a second change when recovery of the retained transition finds durable work', async () => {
    let mode = 'clear';
    const harness = await createHarness({
      listRuns: async () => {
        if (mode === 'interrupt') throw new Error('quiescence interrupted');
        return {
          items:
            mode === 'clear'
              ? []
              : [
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
                ],
        };
      },
    });
    const a = await harness.operator.converge();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    const b = await harness.operator.converge();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v1');
    const inspect = () => harness.operator.status({ retainedTransition: true });
    const guard = {
      retainedTransition: (await inspect()).retainedTransition.next,
    };
    mode = 'interrupt';
    await expect(harness.operator.converge(guard)).rejects.toMatchObject({
      code: 'systemd-user-service-activation-recovery-required',
    });
    mode = 'blocked';
    await expect(harness.operator.converge(guard)).resolves.toMatchObject({
      requestStatus: 'refused',
      outcome: 'source-retained',
      health: 'healthy',
      activeArtifactId: b.activeArtifactId,
      rollbackArtifactId: a.activeArtifactId,
    });
    await expect(inspect()).resolves.toMatchObject({
      retainedTransition: { last: guard.retainedTransition, pending: null },
      activation: { lastOutcome: 'source-retained' },
    });
    mode = 'clear';
    await expect(harness.operator.converge(guard)).rejects.toThrow(
      /retained release pair/,
    );
  }, 30_000);

  it('repairs the selected release through its latest transition after a refused update', async () => {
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
    const inspect = () => harness.operator.status({ retainedTransition: true });
    const a = await harness.operator.converge();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    await harness.operator.converge();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v1');
    const rollback = (await inspect()).retainedTransition.next;
    await harness.operator.converge({ retainedTransition: rollback });
    blocked = true;
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v3');
    await expect(harness.operator.converge()).resolves.toMatchObject({
      outcome: 'source-retained',
    });
    const { last } = (await inspect()).retainedTransition;
    expect(last).not.toBe(rollback);

    harness.state.systemdMode = 'failed';
    await expect(
      harness.operator.converge({ retainedTransition: last }),
    ).rejects.toThrow(/retained release pair/);
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v1');
    await expect(
      harness.operator.converge({ retainedTransition: rollback }),
    ).rejects.toThrow(/retained release pair/);
    await expect(
      harness.operator.converge({ retainedTransition: last }),
    ).resolves.toMatchObject({
      requestStatus: 'fulfilled',
      activeArtifactId: a.activeArtifactId,
      health: 'healthy',
    });
    await expect(inspect()).resolves.toMatchObject({
      retainedTransition: { last },
    });
  }, 30_000);

  it.each(['release.json', 'app'])(
    'refuses a corrupt installed rollback %s without stopping the source',
    async (file) => {
      const harness = await createHarness();
      const a = await harness.operator.converge();
      await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
      await harness.operator.converge();
      await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v1');
      const { retainedTransition } = await harness.operator.status({
        retainedTransition: true,
      });
      const retained = path.join(
        harness.layout.releasesRoot,
        a.activeArtifactId,
        file,
      );
      await fsp.chmod(retained, 0o700);
      await fsp.writeFile(retained, 'corrupt');
      harness.calls.length = 0;
      await expect(harness.operator.status()).resolves.toMatchObject({
        desiredConvergence: { disposition: 'conflict' },
      });
      await expect(
        harness.operator.converge({
          retainedTransition: retainedTransition.next,
        }),
      ).rejects.toThrow();
      expect(systemdMutations(harness.calls)).toEqual([]);
    },
  );

  it('repairs a crashed or disabled already-selected rollback target under its exact transition guard', async () => {
    const harness = await createHarness();
    const a = await harness.operator.converge();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    const b = await harness.operator.converge();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v1');
    const inspect = () => harness.operator.status({ retainedTransition: true });
    const guard = {
      retainedTransition: (await inspect()).retainedTransition.next,
    };
    await expect(harness.operator.converge(guard)).resolves.toMatchObject({
      activeArtifactId: a.activeArtifactId,
      rollbackArtifactId: b.activeArtifactId,
      health: 'healthy',
    });

    const read = harness.readRuntimeState.getMockImplementation();
    harness.state.systemdMode = 'failed';
    harness.state.repairRuntimeOnStartOnce = true;
    harness.readRuntimeState.mockImplementationOnce(async () => ({
      status: 'READY',
      artifactId: a.activeArtifactId,
      revisionId: REVISION_ID,
      generation: 2,
      ownerKind: 'resident',
      ownerGeneration: 2,
      session: 'absent',
      currentOwner: true,
    }));
    await expect(inspect()).resolves.toMatchObject({
      health: 'failed',
      desiredConvergence: { disposition: 'conflict', basis: null },
      retainedTransition: { last: guard.retainedTransition },
    });
    harness.readRuntimeState.mockImplementation(read);
    await expect(harness.operator.converge(guard)).resolves.toMatchObject({
      activeArtifactId: a.activeArtifactId,
      rollbackArtifactId: b.activeArtifactId,
      health: 'healthy',
    });

    harness.state.enabled = false;
    await expect(harness.operator.converge(guard)).resolves.toMatchObject({
      activeArtifactId: a.activeArtifactId,
      rollbackArtifactId: b.activeArtifactId,
      health: 'healthy',
    });

    const retainedSource = path.join(
      harness.layout.releasesRoot,
      b.activeArtifactId,
      'app',
    );
    await fsp.chmod(retainedSource, 0o700);
    await fsp.writeFile(retainedSource, 'corrupt');
    harness.calls.length = 0;
    await expect(harness.operator.converge(guard)).rejects.toThrow();
    expect(systemdMutations(harness.calls)).toEqual([]);
  }, 30_000);

  it('repairs a failed authorized source before converging a new target', async () => {
    const harness = await createHarness();
    const source = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.converge();
    harness.state.systemdMode = 'failed';
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    const target = await inspectArtifactBytes(harness.artifactPath);
    harness.calls.length = 0;

    await expect(harness.operator.converge()).resolves.toMatchObject({
      action: 'converge',
      requestStatus: 'fulfilled',
      outcome: 'target-active',
      health: 'healthy',
      activeArtifactId: target.artifactId,
      rollbackArtifactId: source.artifactId,
    });
    expect(harness.calls).toEqual(
      expect.arrayContaining([
        {
          command: 'systemctl',
          args: ['--user', 'reset-failed', 'wharfie-service-demo.service'],
        },
      ]),
    );
  });

  it('recovers an ambiguous convergence before retrying its exact target', async () => {
    const harness = await createHarness();
    await harness.operator.converge();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    const target = await inspectArtifactBytes(harness.artifactPath);
    harness.state.failStartResponseOnce = true;

    await expect(harness.operator.converge()).rejects.toMatchObject({
      code: 'systemd-user-service-activation-recovery-required',
      remediation: 'Retry service converge from this exact desired SEA.',
    });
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
  });

  it('recovers an ambiguous prior target before converging a newer target', async () => {
    const harness = await createHarness();
    await harness.operator.converge();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    const intermediate = await inspectArtifactBytes(harness.artifactPath);
    harness.state.failStartResponseOnce = true;
    await expect(harness.operator.converge()).rejects.toMatchObject({
      code: 'systemd-user-service-activation-recovery-required',
      remediation: 'Retry service converge from this exact desired SEA.',
    });

    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v3');
    const desired = await inspectArtifactBytes(harness.artifactPath);

    await expect(harness.operator.status()).resolves.toMatchObject({
      activation: { phase: 'ACTIVATING', action: 'update' },
      desiredConvergence: {
        desired: {
          artifactId: desired.artifactId,
          revisionId: REVISION_ID,
        },
        disposition: 'unknown',
        basis: null,
      },
    });
    await expect(harness.operator.converge()).resolves.toMatchObject({
      action: 'converge',
      requestStatus: 'fulfilled',
      outcome: 'target-active',
      health: 'healthy',
      activeArtifactId: desired.artifactId,
      rollbackArtifactId: intermediate.artifactId,
    });
    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'healthy',
      activation: {
        phase: 'ACTIVE',
        selected: { artifactId: desired.artifactId },
        rollback: { artifactId: intermediate.artifactId },
      },
    });
  });

  it('returns an unfinished recovered install instead of beginning another transition', async () => {
    let blocked = true;
    const harness = await createHarness({
      listRuns: async () => ({
        items: blocked
          ? [
              {
                runId: 'foreign-running-work',
                appId: APP_ID,
                revisionId: `wrv1_${Buffer.alloc(32, 8).toString('base64url')}`,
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

    await expect(harness.operator.install()).resolves.toMatchObject({
      requestStatus: 'pending',
      outcome: 'in-flight',
    });
    await expect(harness.operator.converge()).resolves.toMatchObject({
      action: 'converge',
      requestStatus: 'pending',
      outcome: 'in-flight',
      activeArtifactId: null,
    });
    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'degraded',
      activation: { phase: 'QUIESCING', action: 'install' },
      desiredConvergence: {
        disposition: 'authorized',
        basis: 'durable-install',
      },
    });
    blocked = false;
  });

  it('preserves a refused source when desired-target convergence is blocked by durable work', async () => {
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
    const source = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.converge();
    blocked = true;
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');

    await expect(harness.operator.converge()).resolves.toMatchObject({
      action: 'converge',
      requestStatus: 'refused',
      outcome: 'source-retained',
      health: 'healthy',
      activeArtifactId: source.artifactId,
      reason: 'durable-work',
      blockingWork: {
        blockerCount: 1,
        blockers: [{ runId: 'running-work', status: 'RUNNING' }],
      },
    });
  });

  it('reports a restored source when desired-target convergence fails definitively', async () => {
    const harness = await createHarness();
    const source = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.converge();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    const target = await inspectArtifactBytes(harness.artifactPath);
    harness.state.failedArtifactId = target.artifactId;

    await expect(harness.operator.converge()).resolves.toMatchObject({
      action: 'converge',
      requestStatus: 'failed',
      outcome: 'source-restored',
      health: 'healthy',
      activeArtifactId: source.artifactId,
    });
    await expect(fsp.readlink(harness.layout.currentLink)).resolves.toBe(
      path.join('releases', source.artifactId),
    );
  });

  it('updates to the exact invoking artifact and retains one rollback release', async () => {
    const harness = await createHarness();
    const source = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.install();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    const target = await inspectArtifactBytes(harness.artifactPath);

    await expect(harness.operator.update()).resolves.toMatchObject({
      action: 'update',
      requestStatus: 'fulfilled',
      outcome: 'target-active',
      health: 'healthy',
      activeArtifactId: target.artifactId,
      activeRevisionId: REVISION_ID,
      rollbackArtifactId: source.artifactId,
      rollbackRevisionId: REVISION_ID,
    });
    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'healthy',
      installation: {
        activeArtifactId: target.artifactId,
        previousArtifactId: source.artifactId,
      },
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
  });

  it('rolls back through the durable activation projection', async () => {
    const harness = await createHarness();
    const source = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.install();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    const target = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.update();

    await expect(harness.operator.rollback()).resolves.toMatchObject({
      action: 'rollback',
      requestStatus: 'fulfilled',
      outcome: 'target-active',
      health: 'healthy',
      activeArtifactId: source.artifactId,
      rollbackArtifactId: target.artifactId,
    });
  });

  it('refuses rollback from the retained candidate instead of reporting a false success', async () => {
    const harness = await createHarness();
    const source = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.install();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    const target = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.update();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v1');

    await expect(harness.operator.rollback()).rejects.toThrow(
      /exact currently selected release/,
    );
    await expect(fsp.readlink(harness.layout.currentLink)).resolves.toBe(
      path.join('releases', target.artifactId),
    );
    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'healthy',
      activation: {
        selected: { artifactId: target.artifactId },
        rollback: { artifactId: source.artifactId },
      },
    });
  });

  it('requires recover rather than toggling after an ambiguous completed rollback', async () => {
    const harness = await createHarness();
    const source = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.install();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    const invokingSource = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.update();
    await harness.operator.rollback();
    const selectionAfterRollback = await fsp.readlink(
      harness.layout.currentLink,
    );

    await expect(harness.operator.rollback()).rejects.toThrow(
      /use service recover after an ambiguous rollback response/,
    );
    await expect(harness.operator.recover()).resolves.toMatchObject({
      action: 'recover',
      requestStatus: 'fulfilled',
      outcome: 'target-active',
      activeArtifactId: source.artifactId,
      rollbackArtifactId: invokingSource.artifactId,
    });
    await expect(fsp.readlink(harness.layout.currentLink)).resolves.toBe(
      selectionAfterRollback,
    );
  });

  it('refuses to resolve an in-flight rollback through desired-target convergence', async () => {
    const harness = await createHarness();
    const source = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.install();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    await harness.operator.update();
    harness.state.failStartResponseOnce = true;

    await expect(harness.operator.rollback()).rejects.toMatchObject({
      code: 'systemd-user-service-activation-recovery-required',
    });
    harness.calls.length = 0;

    await expect(harness.operator.converge()).rejects.toMatchObject({
      code: 'systemd-user-service-converge-rollback-recovery-required',
      remediation:
        'Run service recover before retrying desired-target convergence.',
    });
    expect(
      harness.calls.filter(
        (/** @type {{command: string, args: string[]}} */ call) =>
          call.command === 'systemctl' &&
          ['stop', 'daemon-reload', 'enable', 'start'].includes(call.args[1]),
      ),
    ).toEqual([]);
    await expect(harness.operator.status()).resolves.toMatchObject({
      activation: { phase: 'ACTIVATING', action: 'rollback' },
      desiredConvergence: {
        disposition: 'conflict',
        basis: null,
      },
    });
    await expect(harness.operator.recover()).resolves.toMatchObject({
      action: 'recover',
      requestStatus: 'fulfilled',
      activeArtifactId: source.artifactId,
    });
  });

  it('refuses an update while durable source work remains nonterminal', async () => {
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
    const source = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.install();
    blocked = true;
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');

    await expect(harness.operator.update()).resolves.toMatchObject({
      action: 'update',
      requestStatus: 'refused',
      outcome: 'source-retained',
      health: 'healthy',
      activeArtifactId: source.artifactId,
      reason: 'durable-work',
      blockingWork: {
        blockerCount: 1,
        blockers: [{ runId: 'running-work', status: 'RUNNING' }],
      },
    });
  });

  it('restores the exact source after a definitive target service failure', async () => {
    const harness = await createHarness();
    const source = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.install();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    const target = await inspectArtifactBytes(harness.artifactPath);
    harness.state.failedArtifactId = target.artifactId;

    await expect(harness.operator.update()).resolves.toMatchObject({
      action: 'update',
      requestStatus: 'failed',
      outcome: 'source-restored',
      health: 'healthy',
      activeArtifactId: source.artifactId,
      activeRevisionId: REVISION_ID,
    });
    await expect(fsp.readlink(harness.layout.currentLink)).resolves.toBe(
      path.join('releases', source.artifactId),
    );
  });

  it('restores the source when the target exits cleanly instead of remaining ACTIVATING', async () => {
    const harness = await createHarness();
    const source = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.install();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    const target = await inspectArtifactBytes(harness.artifactPath);
    harness.state.cleanExitArtifactId = target.artifactId;

    await expect(harness.operator.update()).resolves.toMatchObject({
      action: 'update',
      requestStatus: 'failed',
      outcome: 'source-restored',
      health: 'healthy',
      activeArtifactId: source.artifactId,
    });
    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'healthy',
      activation: {
        phase: 'ACTIVE',
        selected: { artifactId: source.artifactId },
      },
    });
  });

  it('marks a lost start response as recovery-required and recovers without a new update', async () => {
    const harness = await createHarness();
    await harness.operator.install();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    const target = await inspectArtifactBytes(harness.artifactPath);
    harness.state.failStartResponseOnce = true;

    await expect(harness.operator.update()).rejects.toMatchObject({
      code: 'systemd-user-service-activation-recovery-required',
      remediation: 'Run service recover before retrying activation.',
    });
    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'degraded',
      activation: { phase: 'ACTIVATING', action: 'update' },
      desiredConvergence: {
        desired: {
          artifactId: target.artifactId,
          revisionId: REVISION_ID,
        },
        disposition: 'authorized',
        basis: 'durable-change',
      },
    });
    await expect(harness.operator.recover()).resolves.toMatchObject({
      action: 'recover',
      requestStatus: 'fulfilled',
      activeArtifactId: target.artifactId,
    });
  });

  it('authorizes exact-target convergence through durable source restoration', async () => {
    const harness = await createHarness();
    const source = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.install();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    const target = await inspectArtifactBytes(harness.artifactPath);
    harness.state.failStartResponseOnce = true;
    await expect(harness.operator.update()).rejects.toMatchObject({
      code: 'systemd-user-service-activation-recovery-required',
    });
    await beginActivationSourceRestore(harness);

    await expect(harness.operator.status()).resolves.toMatchObject({
      activation: {
        phase: 'QUIESCING',
        action: 'update',
        desired: {
          artifactId: source.artifactId,
          revisionId: REVISION_ID,
        },
        selected: {
          artifactId: target.artifactId,
          revisionId: REVISION_ID,
        },
      },
      desiredConvergence: {
        desired: {
          artifactId: target.artifactId,
          revisionId: REVISION_ID,
        },
        disposition: 'authorized',
        basis: 'durable-change',
      },
    });
    await expect(harness.operator.converge()).resolves.toMatchObject({
      action: 'converge',
      requestStatus: 'fulfilled',
      outcome: 'target-active',
      activeArtifactId: target.artifactId,
      rollbackArtifactId: source.artifactId,
    });
  });

  it('rejects a foreign uninstalled tombstone during source restoration', async () => {
    const harness = await createHarness();
    await harness.operator.install();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    harness.state.failStartResponseOnce = true;
    await expect(harness.operator.update()).rejects.toMatchObject({
      code: 'systemd-user-service-activation-recovery-required',
    });
    await beginActivationSourceRestore(harness);
    const tombstone = JSON.parse(
      await fsp.readFile(harness.layout.installationPath, 'utf8'),
    );
    tombstone.state = 'uninstalled';
    tombstone.current.revisionId = `wrv1_${Buffer.alloc(32, 6).toString('base64url')}`;
    await fsp.writeFile(
      harness.layout.installationPath,
      `${JSON.stringify(tombstone, null, 2)}\n`,
    );

    await expect(harness.operator.status()).resolves.toMatchObject({
      activation: {
        phase: 'QUIESCING',
        action: 'update',
      },
      desiredConvergence: {
        disposition: 'conflict',
        basis: null,
      },
    });
  });

  it('recovers a selector/receipt crash boundary under the durable phase', async () => {
    const harness = await createHarness();
    await harness.operator.install();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    const target = await inspectArtifactBytes(harness.artifactPath);
    harness.state.failDaemonReloadOnce = true;

    await expect(harness.operator.update()).rejects.toThrow(
      /daemon reload interrupted/,
    );
    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'degraded',
      activation: {
        phase: 'QUIESCENT',
        action: 'update',
      },
      desiredConvergence: {
        desired: {
          artifactId: target.artifactId,
          revisionId: REVISION_ID,
        },
        disposition: 'authorized',
        basis: 'durable-change',
      },
    });
    await expect(harness.operator.recover()).resolves.toMatchObject({
      action: 'recover',
      requestStatus: 'fulfilled',
      outcome: 'target-active',
      health: 'healthy',
      activeArtifactId: target.artifactId,
    });
  });

  it('resumes the same update after selector rename but before installation receipt publication', async () => {
    const harness = await createHarness();
    await harness.operator.install();
    const { layout, artifactPath } = harness;
    const source = await readActivationRecord(harness);
    const oldReceipt = await fsp.readFile(layout.installationPath);
    await fsp.writeFile(artifactPath, 'packaged-artifact-v2');
    const { artifactId } = await inspectArtifactBytes(artifactPath);
    const target = { artifactId, revisionId: REVISION_ID };
    /** @type {string[]} */
    const trace = [];
    const interrupted = harness.createOperatorForTarget(TARGET, {
      acquireOperationLock: async () => {
        trace.push('lock');
        return async () => {
          trace.push('unlock');
        };
      },
      createActivationControlDBClient: async (
        /** @type {string} */ adapter,
        /** @type {{path:string, ledgerTable:string, routeWrites:boolean}} */ options,
      ) => {
        expect(options).toEqual({
          path: layout.controlPath,
          ledgerTable: layout.executionLedgerTable,
          routeWrites: true,
        });
        const db = await harness.controlDBClient(adapter, options);
        trace.push('open');
        const close = db.close;
        db.close = async () => {
          await close();
          trace.push('close');
        };
        return db;
      },
      execute: async (
        /** @type {string} */ command,
        /** @type {string[]} */ args,
      ) => {
        if (command === 'systemctl' && args[1] !== 'show') trace.push(args[1]);
        return await harness.execute(command, args);
      },
      fsOps: {
        ...fsp,
        async rename(/** @type {string} */ from, /** @type {string} */ to) {
          if (to === layout.installationPath) {
            trace.push('receipt failed');
            throw new Error('interrupted before receipt rename');
          }
          await fsp.rename(from, to);
          if (to === layout.currentLink) trace.push('selected');
        },
      },
    });
    await expect(interrupted.update()).rejects.toMatchObject({
      code: 'systemd-user-service-activation-recovery-required',
      cause: expect.objectContaining({
        message: 'interrupted before receipt rename',
      }),
    });
    expect(trace).toEqual([
      'lock',
      'open',
      'close',
      'stop',
      'open',
      'selected',
      'receipt failed',
      'close',
      'unlock',
    ]);
    expect(await fsp.readlink(layout.currentLink)).toBe(
      path.join('releases', artifactId),
    );
    expect(await fsp.readFile(layout.installationPath)).toEqual(oldReceipt);
    const pending = await readActivationRecord(harness);
    expect(pending).toMatchObject({
      phase: 'QUIESCENT',
      selected: source?.selected,
      selectionGeneration: source?.selectionGeneration,
      transition: { action: 'update', source: source?.selected, target },
    });

    harness.calls.length = 0;
    const restarted = harness.createOperatorForTarget(TARGET);
    await expect(restarted.update()).resolves.toMatchObject({
      requestStatus: 'fulfilled',
      activeArtifactId: artifactId,
      rollbackArtifactId: source?.selected.artifactId,
    });
    const settled = await readActivationRecord(harness);
    expect(settled).toMatchObject({
      phase: 'ACTIVE',
      selected: target,
      rollbackCandidate: source?.selected,
      selectionGeneration: pending?.selectionGeneration + 1,
      lastTransition: { transitionId: pending?.transition.transitionId },
    });
    expect(systemdMutations(harness.calls).map(({ args }) => args[1])).toEqual([
      'daemon-reload',
      'enable',
      'start',
    ]);
    harness.calls.length = 0;
    await expect(
      harness.createOperatorForTarget(TARGET).update(),
    ).resolves.toMatchObject({
      requestStatus: 'fulfilled',
      activeArtifactId: artifactId,
    });
    expect(await readActivationRecord(harness)).toEqual(settled);
    expect(systemdMutations(harness.calls)).toEqual([]);
  }, 30_000);

  it('rejects a foreign uninstalled tombstone during durable update', async () => {
    const harness = await createHarness();
    await harness.operator.install();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    harness.state.failDaemonReloadOnce = true;
    await expect(harness.operator.update()).rejects.toThrow(
      /daemon reload interrupted/,
    );
    const tombstone = JSON.parse(
      await fsp.readFile(harness.layout.installationPath, 'utf8'),
    );
    tombstone.state = 'uninstalled';
    tombstone.current.revisionId = `wrv1_${Buffer.alloc(32, 7).toString('base64url')}`;
    await fsp.writeFile(
      harness.layout.installationPath,
      `${JSON.stringify(tombstone, null, 2)}\n`,
    );

    await expect(harness.operator.status()).resolves.toMatchObject({
      activation: {
        phase: 'QUIESCENT',
        action: 'update',
      },
      desiredConvergence: {
        disposition: 'conflict',
        basis: null,
      },
    });
  });

  it('verifies authorized uninstalled tombstone metadata during durable update', async () => {
    const harness = await createHarness();
    await harness.operator.install();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    harness.state.failDaemonReloadOnce = true;
    await expect(harness.operator.update()).rejects.toThrow(
      /daemon reload interrupted/,
    );
    const tombstone = JSON.parse(
      await fsp.readFile(harness.layout.installationPath, 'utf8'),
    );
    tombstone.state = 'uninstalled';
    tombstone.current.size += 1;
    await fsp.writeFile(
      harness.layout.installationPath,
      `${JSON.stringify(tombstone, null, 2)}\n`,
    );

    await expect(harness.operator.status()).resolves.toMatchObject({
      activation: {
        phase: 'QUIESCENT',
        action: 'update',
      },
      desiredConvergence: {
        disposition: 'conflict',
        basis: null,
      },
    });
  });

  it('fails closed when old physical wiring has no activation record', async () => {
    const harness = await createHarness();
    await harness.operator.install();
    await eraseActivationRecord(harness);

    await expect(harness.operator.status()).resolves.toMatchObject({
      activation: null,
      integrity: { status: 'invalid' },
      health: 'degraded',
      wiring: { state: 'managed' },
      desiredConvergence: {
        disposition: 'conflict',
        basis: null,
      },
    });
    await expect(harness.operator.install()).rejects.toThrow(
      /activation is missing while an installation receipt exists/,
    );
    await expect(harness.operator.start()).rejects.toThrow(
      /not backed by the exact required durable activation state/,
    );
  });

  it('is idempotent for the same verified release', async () => {
    const harness = await createHarness();
    await harness.operator.install();

    await expect(harness.operator.install()).resolves.toMatchObject({
      outcome: 'target-active',
      health: 'healthy',
    });
  });

  it('proves the exact durable current and rollback pair on fast reinstall', async () => {
    const harness = await createHarness();
    const source = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.install();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    const target = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.update();
    const activationBefore = await readActivationRecord(harness);
    const receiptBefore = await fsp.readFile(
      harness.layout.installationPath,
      'utf8',
    );
    harness.calls.length = 0;

    await expect(harness.operator.install()).resolves.toMatchObject({
      outcome: 'target-active',
      health: 'healthy',
      activeArtifactId: target.artifactId,
      rollbackArtifactId: source.artifactId,
    });
    await expect(readActivationRecord(harness)).resolves.toEqual(
      activationBefore,
    );
    await expect(
      fsp.readFile(harness.layout.installationPath, 'utf8'),
    ).resolves.toBe(receiptBefore);
    expect(
      harness.calls.filter(
        (/** @type {{command: string, args: string[]}} */ call) =>
          call.command === 'systemctl' &&
          ['stop', 'daemon-reload', 'enable', 'start'].includes(call.args[1]),
      ),
    ).toEqual([]);
  });

  it('rejects a mismatched previous receipt before stopping fast reinstall', async () => {
    const harness = await createHarness();
    await harness.operator.install();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    await harness.operator.update();
    const installation = JSON.parse(
      await fsp.readFile(harness.layout.installationPath, 'utf8'),
    );
    installation.previous = null;
    await fsp.writeFile(
      harness.layout.installationPath,
      `${JSON.stringify(installation, null, 2)}\n`,
    );
    harness.calls.length = 0;

    await expect(harness.operator.install()).rejects.toThrow(
      /receipt is outside durable activation repair authority/,
    );
    expect(harness.state.active).toBe(true);
    expect(harness.calls).not.toEqual(
      expect.arrayContaining([
        {
          command: 'systemctl',
          args: ['--user', 'stop', harness.layout.unitName],
        },
      ]),
    );
  });

  it('does not stop a healthy service before rejecting an unauthorized receipt', async () => {
    const harness = await createHarness();
    await harness.operator.install();
    await fsp.writeFile(harness.layout.installationPath, '{invalid-json');
    harness.calls.length = 0;

    await expect(harness.operator.install()).rejects.toThrow();
    expect(harness.state.active).toBe(true);
    expect(harness.calls).not.toEqual(
      expect.arrayContaining([
        {
          command: 'systemctl',
          args: ['--user', 'stop', harness.layout.unitName],
        },
      ]),
    );
  });

  it('reconciles a published release that predates its interrupted installation receipt', async () => {
    const harness = await createHarness();
    await harness.operator.install();
    harness.state.active = false;
    harness.state.enabled = false;
    harness.state.now = 200;
    await fsp.unlink(harness.layout.installationPath);

    await expect(harness.operator.install()).resolves.toMatchObject({
      outcome: 'target-active',
      health: 'healthy',
    });
    const installation = JSON.parse(
      await fsp.readFile(harness.layout.installationPath, 'utf8'),
    );
    expect(installation).toMatchObject({
      installedAt: 100,
      updatedAt: 200,
      current: { installedAt: 100 },
    });
  });

  it('repairs exact stale cached wiring for an ACTIVE selection', async () => {
    const harness = await createHarness({
      retainActiveWhenUnitMissingOnReload: true,
    });
    await harness.operator.install();
    await fsp.unlink(harness.layout.installationPath);
    await fsp.unlink(harness.layout.unitPath);
    harness.state.needDaemonReload = true;
    harness.calls.length = 0;

    await expect(harness.operator.status()).resolves.toMatchObject({
      systemd: { needDaemonReload: true },
      desiredConvergence: {
        disposition: 'authorized',
        basis: 'durable-active',
      },
    });
    expect(
      harness.calls.filter(
        (/** @type {{command: string, args: string[]}} */ call) =>
          call.command === 'systemctl' &&
          ['daemon-reload', 'enable', 'start', 'stop'].includes(call.args[1]),
      ),
    ).toEqual([]);
    harness.calls.length = 0;

    await expect(harness.operator.converge()).resolves.toMatchObject({
      outcome: 'target-active',
      health: 'healthy',
    });
    expect(harness.calls).toEqual(
      expect.arrayContaining([
        { command: 'systemctl', args: ['--user', 'daemon-reload'] },
      ]),
    );
    expect(harness.state.active).toBe(true);
  });

  it('requires the selected SEA to repair an unexpectedly missing ACTIVE receipt before update', async () => {
    const harness = await createHarness();
    const source = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.install();
    await harness.operator.uninstall();
    await fsp.unlink(harness.layout.installationPath);
    const activationBefore = await readActivationRecord(harness);
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    const target = await inspectArtifactBytes(harness.artifactPath);
    harness.calls.length = 0;

    await expect(harness.operator.update()).rejects.toThrow(
      /lacks its exact installed source projection.*exact selected SEA.*service install before service update/,
    );
    await expect(readActivationRecord(harness)).resolves.toEqual(
      activationBefore,
    );
    expect(harness.state.active).toBe(false);
    await expect(fsp.lstat(harness.layout.currentLink)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(
      fsp.stat(path.join(harness.layout.releasesRoot, target.artifactId)),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    expect(
      harness.calls.filter(
        (/** @type {{command: string, args: string[]}} */ call) =>
          call.command === 'systemctl' &&
          ['stop', 'daemon-reload', 'enable', 'start'].includes(call.args[1]),
      ),
    ).toEqual([]);
    await expect(harness.operator.install()).rejects.toThrow(
      /exact selected SEA.*service install before service update/,
    );

    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v1');
    await expect(harness.operator.install()).resolves.toMatchObject({
      activeArtifactId: source.artifactId,
      health: 'healthy',
    });
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    await expect(harness.operator.update()).resolves.toMatchObject({
      action: 'update',
      requestStatus: 'fulfilled',
      outcome: 'target-active',
      health: 'healthy',
      activeArtifactId: target.artifactId,
      rollbackArtifactId: source.artifactId,
    });
  });

  /** @param {Record<string, any>} harness - Keep only what a cold checkpoint carries. @returns {Promise<void>} */
  async function restoreToFreshHost(harness) {
    await harness.operator.stop();
    for (const name of await fsp.readdir(harness.layout.serviceRoot)) {
      if (name !== 'state') {
        await fsp.rm(path.join(harness.layout.serviceRoot, name), {
          recursive: true,
        });
      }
    }
    await fsp.rm(harness.layout.unitPath);
    Object.assign(harness.state, {
      active: false,
      enabled: false,
      loadState: 'not-found',
      fragmentPath: '',
    });
    harness.calls.length = 0;
  }

  it.each(['install', 'converge'])(
    'recreates a restored ACTIVE service from the exact selected SEA with %s',
    async (action) => {
      const harness = await createHarness();
      const source = await inspectArtifactBytes(harness.artifactPath);
      await harness.operator.install();
      const activation = await readActivationRecord(harness);
      await restoreToFreshHost(harness);

      await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
      await expect(harness.operator.install()).rejects.toThrow(
        /exact selected SEA/,
      );
      await expect(
        fsp.lstat(harness.layout.releasesRoot),
      ).rejects.toMatchObject({ code: 'ENOENT' });

      await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v1');
      await expect(harness.operator[action]()).resolves.toMatchObject({
        outcome: 'target-active',
        health: 'healthy',
        activeArtifactId: source.artifactId,
      });
      await expect(readActivationRecord(harness)).resolves.toEqual(activation);
    },
  );

  it.each([true, false])(
    'requires both retained SEAs after a restore with a rollback candidate (selected first: %s)',
    async (selectedFirst) => {
      const harness = await createHarness();
      const previous = await inspectArtifactBytes(harness.artifactPath);
      await harness.operator.install();
      await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
      const selected = await inspectArtifactBytes(harness.artifactPath);
      await harness.operator.update();
      const activation = await readActivationRecord(harness);
      await restoreToFreshHost(harness);

      if (selectedFirst) {
        await expect(harness.operator.install()).rejects.toThrow(
          new RegExp(`rollback release ${previous.artifactId} is absent`),
        );
      }
      await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v1');
      await expect(harness.operator.install()).rejects.toThrow(
        /Staged the retained rollback release; no service was started/,
      );
      expect(harness.state.active).toBe(false);
      await expect(
        fsp.lstat(harness.layout.installationPath),
      ).rejects.toMatchObject({ code: 'ENOENT' });

      await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
      await expect(harness.operator.install()).resolves.toMatchObject({
        health: 'healthy',
        activeArtifactId: selected.artifactId,
        rollbackArtifactId: previous.artifactId,
      });
      await expect(readActivationRecord(harness)).resolves.toEqual(activation);
      await expect(harness.operator.rollback()).resolves.toMatchObject({
        health: 'healthy',
        activeArtifactId: previous.artifactId,
      });
    },
    // Six real, fsynced service operations can exceed Jest's 5s.
    30_000,
  );

  it('does not restage a missing release behind a retained installation receipt', async () => {
    const harness = await createHarness();
    const source = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.install();
    await harness.operator.stop();
    const release = path.join(harness.layout.releasesRoot, source.artifactId);
    await fsp.rm(release, { recursive: true, force: true });

    await expect(harness.operator.install()).rejects.toThrow();
    await expect(fsp.lstat(release)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(harness.state.active).toBe(false);
  });

  it.each(['open', 'paused', 'reload', 'before-start', 'lost-start'])(
    'stages the rollback peer and recovers cold installation without moving the admission pin (%s)',
    async (fault) => {
      const paused = fault !== 'open';
      const { createCoordinatorAuthority } =
        await import('../../../src/ledger/coordinator-authority.js');
      const { createCoordinatorQuiescenceBarrier } =
        await import('../../../src/ledger/coordinator-quiescence-barrier.js');
      const { admissionRequestId } =
        await import('../../../src/ledger/records/local-admission.js');
      const harness = await createHarness();
      const revisionId = `wrv1_${Buffer.alloc(32, 7).toString('base64url')}`;
      const selected = harness.createOperatorForTarget(TARGET, {
        readEmbeddedRevisionRuntimePair: async () => ({
          revision: { revisionId },
          runtime: { appId: APP_ID, revisionId, target: TARGET },
        }),
      });
      await harness.operator.install();
      await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
      await selected.update();
      await restoreToFreshHost(harness);
      const activation = await readActivationRecord(harness);
      const db = await harness.controlDBClient('lmdb', {
        path: harness.layout.controlPath,
      });
      const control = { db, tableName: harness.layout.executionLedgerTable };
      const store = createCoordinatorAuthority(control);
      // Seed the completed handoff for this fixture with no schedules.
      const transition = (/** @type {string} */ requestId) =>
        createCoordinatorQuiescenceBarrier({
          ...control,
          localAdmission: { requestId, putRequests: [], conditionChecks: [] },
        });
      const { authority } = await store.acquire({
        appId: APP_ID,
        coordinatorId: 'source',
        requestId: 'acquire',
      });
      const pause = `local-admission:pause:${paused ? revisionId : REVISION_ID}:0:waw1_${Buffer.alloc(32).toString('base64url')}`;
      const closed = await transition(pause).close({
        authority,
        requestId: pause,
        predecessor: null,
      });
      const requestId = admissionRequestId({
        action: 'handoff',
        appId: APP_ID,
        revisionId,
        fromRevisionId: REVISION_ID,
        resetSchedules: [],
        expectedVersion: closed.barrier.version,
      });
      const expected = paused
        ? closed
        : await transition(requestId).reopen({
            authority,
            requestId,
            predecessor: closed.barrier,
          });
      await store.release({ authority, requestId: 'release' });
      await db.close();

      await fsp.writeFile(harness.artifactPath, 'unrelated-artifact');
      await expect(harness.operator.install()).rejects.toThrow();
      await expect(
        fsp.lstat(harness.layout.releasesRoot),
      ).rejects.toMatchObject({
        code: 'ENOENT',
      });
      await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v1');
      await expect(harness.operator.install()).rejects.toThrow(
        /Staged the retained rollback release; no service was started/,
      );
      expect(harness.state.active).toBe(false);
      await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
      if (paused && fault !== 'paused') {
        harness.state.failDaemonReloadOnce = fault === 'reload';
        harness.state.failStartBeforeEffectOnce = fault === 'before-start';
        harness.state.failStartResponseOnce = fault === 'lost-start';
        await expect(selected.install()).rejects.toMatchObject({
          remediation:
            'Run service install again from the exact selected SEA to resume repair.',
        });
        await expect(selected.converge()).rejects.toThrow(
          /independent admission pause/i,
        );
        await fsp.writeFile(harness.artifactPath, 'unrelated-artifact');
        await expect(selected.install()).rejects.toThrow(
          /independent admission pause/i,
        );
        await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
        harness.calls.length = 0;
      }
      await expect(selected.install()).resolves.toMatchObject({
        health: 'healthy',
        activeRevisionId: revisionId,
        rollbackRevisionId: REVISION_ID,
      });
      if (fault === 'lost-start') {
        expect(
          harness.calls.some((/** @type {{args:string[]}} */ { args }) =>
            ['stop', 'start'].includes(args[1]),
          ),
        ).toBe(false);
      }
      if (paused)
        await expect(selected.install()).rejects.toThrow(
          /independent admission pause/i,
        );
      await expect(readActivationRecord(harness)).resolves.toEqual(activation);
      const restored = await harness.controlDBClient('lmdb', {
        path: harness.layout.controlPath,
        readOnly: true,
      });
      try {
        await expect(
          createCoordinatorQuiescenceBarrier({ ...control, db: restored }).get({
            appId: APP_ID,
          }),
        ).resolves.toEqual(expected.barrier);
      } finally {
        await restored.close();
      }
    },
    30_000,
  );

  it('converges a new desired SEA through an authorized missing ACTIVE source projection', async () => {
    const harness = await createHarness();
    const source = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.install();
    await harness.operator.uninstall();
    await fsp.unlink(harness.layout.installationPath);
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    const target = await inspectArtifactBytes(harness.artifactPath);
    harness.calls.length = 0;

    await expect(harness.operator.status()).resolves.toMatchObject({
      installation: { state: 'absent' },
      activation: {
        phase: 'ACTIVE',
        selected: {
          artifactId: source.artifactId,
          revisionId: REVISION_ID,
        },
      },
      desiredConvergence: {
        desired: {
          artifactId: target.artifactId,
          revisionId: REVISION_ID,
        },
        disposition: 'authorized',
        basis: 'durable-active',
      },
    });
    expect(
      harness.calls.filter(
        (/** @type {{command: string, args: string[]}} */ call) =>
          call.command === 'systemctl' &&
          ['daemon-reload', 'enable', 'start', 'stop'].includes(call.args[1]),
      ),
    ).toEqual([]);

    await expect(harness.operator.converge()).resolves.toMatchObject({
      action: 'converge',
      requestStatus: 'fulfilled',
      outcome: 'target-active',
      health: 'healthy',
      activeArtifactId: target.artifactId,
      rollbackArtifactId: source.artifactId,
    });
  });

  it('reprojects the retained source before an update after uninstall', async () => {
    const harness = await createHarness();
    const source = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.install();
    await harness.operator.uninstall();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    const target = await inspectArtifactBytes(harness.artifactPath);

    await expect(harness.operator.update()).resolves.toMatchObject({
      action: 'update',
      requestStatus: 'fulfilled',
      outcome: 'target-active',
      health: 'healthy',
      activeArtifactId: target.artifactId,
      rollbackArtifactId: source.artifactId,
    });
  });

  it('treats install from a new release over an uninstall tombstone as update', async () => {
    const harness = await createHarness();
    const source = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.install();
    await harness.operator.uninstall();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    const target = await inspectArtifactBytes(harness.artifactPath);

    await expect(harness.operator.install()).resolves.toMatchObject({
      action: 'install',
      requestStatus: 'fulfilled',
      outcome: 'target-active',
      health: 'healthy',
      activeArtifactId: target.artifactId,
      rollbackArtifactId: source.artifactId,
    });
  });

  it('replays interrupted ACTIVE repair with service install from the selected SEA', async () => {
    const harness = await createHarness();
    const source = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.install();
    await harness.operator.uninstall();
    const activationBefore = await readActivationRecord(harness);
    harness.state.failDaemonReloadOnce = true;

    await expect(harness.operator.install()).rejects.toMatchObject({
      code: 'systemd-user-service-active-reinstall-recovery-required',
      remediation:
        'Run service install again from the exact selected SEA to resume repair.',
    });
    await expect(readActivationRecord(harness)).resolves.toEqual(
      activationBefore,
    );

    await expect(harness.operator.install()).resolves.toMatchObject({
      outcome: 'target-active',
      health: 'healthy',
      activeArtifactId: source.artifactId,
    });
    await expect(readActivationRecord(harness)).resolves.toEqual(
      activationBefore,
    );
  });

  it('retries interrupted source reprojection through the same desired-target convergence command', async () => {
    const harness = await createHarness();
    const source = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.converge();
    await harness.operator.uninstall();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    const target = await inspectArtifactBytes(harness.artifactPath);
    harness.state.failDaemonReloadOnce = true;

    await expect(harness.operator.converge()).rejects.toMatchObject({
      code: 'systemd-user-service-active-reinstall-recovery-required',
      remediation: 'Retry service converge from this exact desired SEA.',
    });
    await expect(harness.operator.converge()).resolves.toMatchObject({
      action: 'converge',
      requestStatus: 'fulfilled',
      outcome: 'target-active',
      health: 'healthy',
      activeArtifactId: target.artifactId,
      rollbackArtifactId: source.artifactId,
    });
  });

  it('restarts a receipt-backed source whose repair start failed before taking effect', async () => {
    const harness = await createHarness();
    const source = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.converge();
    await harness.operator.uninstall();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    const target = await inspectArtifactBytes(harness.artifactPath);
    harness.state.failStartBeforeEffectOnce = true;

    await expect(harness.operator.converge()).rejects.toMatchObject({
      code: 'systemd-user-service-active-reinstall-recovery-required',
      remediation: 'Retry service converge from this exact desired SEA.',
    });
    expect(harness.state.active).toBe(false);

    await expect(harness.operator.converge()).resolves.toMatchObject({
      action: 'converge',
      requestStatus: 'fulfilled',
      outcome: 'target-active',
      health: 'healthy',
      activeArtifactId: target.artifactId,
      rollbackArtifactId: source.artifactId,
    });
  });

  it('installs over an activation-less uninstalled tombstone', async () => {
    const harness = await createHarness();
    const source = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.install();
    await eraseActivationRecord(harness);
    await harness.operator.uninstall();
    const replacementTarget = Object.freeze({
      ...TARGET,
      architecture: 'arm64',
    });
    const replacementOperator =
      harness.createOperatorForTarget(replacementTarget);
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    const target = await inspectArtifactBytes(harness.artifactPath);

    await expect(replacementOperator.install()).resolves.toMatchObject({
      action: 'install',
      requestStatus: 'fulfilled',
      outcome: 'target-active',
      health: 'healthy',
      activeArtifactId: target.artifactId,
      rollbackArtifactId: null,
    });
    const installation = JSON.parse(
      await fsp.readFile(harness.layout.installationPath, 'utf8'),
    );
    expect(installation.current.target).toEqual(replacementTarget);
    await expect(replacementOperator.prune()).resolves.toMatchObject({
      outcome: 'pruned',
      selected: {
        artifactId: target.artifactId,
        revisionId: REVISION_ID,
      },
      rollback: null,
      removed: [
        {
          artifactId: source.artifactId,
          revisionId: REVISION_ID,
        },
      ],
    });
  });

  it('reinstalls the same release across wall-clock rollback', async () => {
    const harness = await createHarness();
    await harness.operator.install();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    const target = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.update();
    const beforeUninstall = await readActivationRecord(harness);
    harness.state.now = 200;
    await harness.operator.uninstall();
    const afterUninstall = await readActivationRecord(harness);
    expect(afterUninstall).toMatchObject({
      recordVersion: beforeUninstall?.recordVersion,
      selectionGeneration: beforeUninstall?.selectionGeneration,
      selected: beforeUninstall?.selected,
      rollbackCandidate: beforeUninstall?.rollbackCandidate,
    });
    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'absent',
      installation: { state: 'uninstalled' },
      activation: {
        phase: 'ACTIVE',
        selected: { artifactId: target.artifactId },
        rollback: { artifactId: expect.any(String) },
      },
    });
    harness.state.now = 50;

    await expect(harness.operator.install()).resolves.toMatchObject({
      outcome: 'target-active',
      health: 'healthy',
    });
    const afterReinstall = await readActivationRecord(harness);
    expect(afterReinstall).toMatchObject({
      recordVersion: beforeUninstall?.recordVersion,
      selectionGeneration: beforeUninstall?.selectionGeneration,
      selected: beforeUninstall?.selected,
      rollbackCandidate: beforeUninstall?.rollbackCandidate,
    });
    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'healthy',
      installation: { state: 'installed' },
      activation: { phase: 'ACTIVE' },
    });
    const installation = JSON.parse(
      await fsp.readFile(harness.layout.installationPath, 'utf8'),
    );
    expect(installation.updatedAt).toBe(200);
  });
});

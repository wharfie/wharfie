import { describe, expect, it, jest } from '@jest/globals';
import { createHash } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import net from 'node:net';

import {
  activationEvidence,
  createProcessOutcome,
  createSingleNodeStatusActiveJournal,
  createSingleNodeStatusAuthorityFixture,
  createSingleNodeStatusUpdateTarget,
} from '../../deployment/fixtures/single-node-status-fixture.js';
import { createExecutionLedger } from '../../../src/ledger/execution-ledger.js';
import {
  createLedgerServiceId,
  createLedgerServiceLifecycle,
  createLedgerServiceOwnership,
  createLedgerServiceSessionId,
} from '../../../src/ledger/ledger-service-lifecycle.js';
import { createLocalApplicationActivation } from '../../../src/ledger/local-application-activation.js';
import {
  CoordinatorAuthorityStatus,
  createCoordinatorAuthority,
  createCoordinatorAuthorityToken,
} from '../../../src/ledger/coordinator-authority.js';
import { admissionRequestId } from '../../../src/ledger/records/local-admission.js';
import { createLocalExecutionPayloadStore } from '../../../src/storage/payloads/local.js';
import {
  DEPENDENCY_LOCK_INPUT_FORMAT,
  RUNTIME_INPUT_FORMAT,
  SOURCE_TREE_INPUT_FORMAT,
  createApplicationRevision,
} from '../../../src/contracts/application-revision.js';
import { inspectArtifactBytes } from '../../../src/host/packaged-artifact.js';
import {
  getLocalServiceSessionEndpoint,
  getLocalServiceSessionOwnerCommandEndpoint,
  getLocalServiceSessionPrincipalId,
  getLocalServiceSessionScopeId,
} from '../../../src/storage/local-service-session.js';
import {
  createCoordinatorAuthorityCommand,
  createCoordinatorAuthorityInspectionDocument,
  inspectCoordinatorAuthority,
  takeoverCoordinatorAuthority,
} from '../../../src/operator/coordinator-authority-command.js';
import { changeLocalAdmission } from '../../../src/service/local-admission.js';
import {
  absentManualOwner,
  identifyDrain,
} from '../../../src/service/systemd/systemd-drain-fence.js';
import { SINGLE_NODE_BOOTSTRAP_IDENTITY_PATH } from '../../../src/deployment/single-node-cloud-init.js';
import { validateSingleNodeDeploymentJournalSuccessor } from '../../../src/deployment/single-node-deployment-journal.js';
import { createSingleNodeDeploymentUpdateCoordinator } from '../../../src/deployment/single-node-deployment-update.js';
import {
  isSingleNodeRemoteResidentStopped,
  validateSingleNodeRemoteDrainSource,
  validateSingleNodeRemoteServiceIdentity,
  validateSingleNodeRemoteServiceStatus,
} from '../../../src/deployment/single-node-remote-activation.js';
import { createSingleNodeRemoteExecutor } from '../../../src/deployment/single-node-remote-exec.js';
import { readSystemdUserServiceRuntimeState } from '../../../src/service/systemd/systemd-user-service-manager.js';
import {
  APP_ID,
  TARGET,
  createHarness,
  readActivationRecord,
  systemdMutations,
} from './manager-fixture.js';

// Model the resident RPC with real admission, owner and activation transactions
// in the same persisted control store used by the locked systemd driver.
async function drainedPair() {
  const a = await createSingleNodeStatusAuthorityFixture({ appId: APP_ID });
  const b = createSingleNodeStatusUpdateTarget(a, 'b');
  const harness = await createHarness({
    artifactBytes: Buffer.from('status Linux SEA payload'),
  });
  const faults = { beforeOpen: false, afterPause: false };
  const pair = (/** @type {typeof a.revision} */ revision) => ({
    revision,
    runtime: {
      schemaVersion: 1,
      kind: 'artifactRuntime',
      appId: APP_ID,
      revisionId: revision.revisionId,
      target: TARGET,
    },
  });
  /** @type {typeof import('../../../src/operator/local-admission-command.js').sendResidentAdmissionChange} */
  const send = async (control, _session, request, artifactId) => {
    if (faults.beforeOpen && request.action !== 'pause')
      throw new Error('before reopen');
    const selected = artifactId === a.artifactRecord.artifactId ? a : b;
    expect(artifactId).toBe(selected.artifactRecord.artifactId);
    const ownership = createLedgerServiceOwnership(control);
    const sessionId = createLedgerServiceSessionId();
    const identity = {
      serviceId: createLedgerServiceId({ appId: APP_ID }),
      scopeId: 'test',
      principalId: 'local',
      sessionId,
    };
    const { ownership: owner } = await ownership.claimOwnership({
      ...identity,
      appId: APP_ID,
      ownerKind: 'resident',
      expected: null,
      claimedAt: 10,
    });
    try {
      const authority = createCoordinatorAuthority(control);
      const acquisition = {
        appId: APP_ID,
        coordinatorId: sessionId,
        requestId: `acquire:${sessionId}`,
      };
      const acquired = await authority.acquire(acquisition);
      const ledger = createExecutionLedger({
        ...control,
        payloadStore: createLocalExecutionPayloadStore({
          path: harness.layout.payloadPath,
          storeId: 'test-drain',
        }),
      });
      const result = await changeLocalAdmission({
        ledger: ledger.bindCoordinatorAuthority(acquired.authority),
        ownership: owner,
        execution: /** @type {any} */ ({
          kind: 'embedded',
          manifest: selected.revision.contract,
          embeddedRevision: pair(selected.revision),
        }),
        artifactId,
        controlContext: control,
        request,
        requestId: admissionRequestId(request),
        now: () => harness.state.now,
      });
      await authority.release({
        authority: acquired.authority,
        requestId: `release:${sessionId}`,
      });
      if (faults.afterPause && request.action === 'pause')
        throw new Error('after pause');
      return result;
    } finally {
      await ownership.releaseOwnership({
        ...identity,
        generation: owner.generation,
      });
    }
  };
  const operator = (/** @type {typeof a.revision} */ revision) =>
    harness.createOperatorForTarget(TARGET, {
      readEmbeddedRevisionRuntimePair: async () => pair(revision),
      sendResidentAdmissionChange: send,
    });
  const first = await operator(a.revision).converge();
  await fsp.writeFile(harness.artifactPath, 'updated Linux SEA payload b');
  const second = await operator(b.revision).update({
    drain: true,
    fromArtifactId: first.activeArtifactId,
  });
  expect(second).toMatchObject({
    requestStatus: 'fulfilled',
    activeArtifactId: b.artifactRecord.artifactId,
    rollbackArtifactId: a.artifactRecord.artifactId,
    admission: { state: 'OPEN' },
  });
  await fsp.writeFile(harness.artifactPath, 'status Linux SEA payload');
  const retained = () => operator(a.revision);
  const inspect = () => retained().status({ retainedTransition: true });
  const status = await inspect();
  expect(status.admission).toMatchObject({
    state: 'OPEN',
    revisionId: b.revision.revisionId,
  });
  const guard = { retainedTransition: status.retainedTransition.next };
  const manualPause = async () => {
    const db = await harness.controlDBClient('lmdb', {
      path: harness.layout.controlPath,
    });
    try {
      await send(
        { db, tableName: harness.layout.executionLedgerTable },
        harness.layout.sessionPath,
        {
          action: 'pause',
          appId: APP_ID,
          revisionId: b.revision.revisionId,
          expectedVersion: status.admission.version,
        },
        second.activeArtifactId,
      );
    } finally {
      await db.close();
    }
  };
  return { harness, a, b, faults, guard, retained, inspect, manualPause };
}

describe('systemd user service manager', () => {
  it.each([false, true])(
    'finishes only the guarded B → A handoff after ACTIVE before reopening (restored: %s)',
    async (failed) => {
      const { harness, a, b, faults, guard, retained, inspect } =
        await drainedPair();
      await expect(retained().converge()).rejects.toThrow(/pinned/);
      if (failed) harness.state.failedArtifactId = a.artifactRecord.artifactId;
      faults.afterPause = true;
      await expect(retained().converge(guard)).rejects.toThrow(/paused/);
      const pending = await inspect();
      expect(pending).toMatchObject({
        health: 'degraded',
        desiredConvergence: { disposition: 'conflict', basis: null },
        activation: { phase: 'QUIESCING' },
        retainedTransition: { pending: guard.retainedTransition },
        admission: {
          state: 'CLOSED',
          drain: { transitionId: guard.retainedTransition },
        },
      });
      faults.afterPause = false;
      faults.beforeOpen = true;
      await expect(retained().converge(guard)).rejects.toThrow(/paused/);
      const selected = failed ? b : a;
      const peer = failed ? a : b;
      const closed = await inspect();
      expect(closed).toMatchObject({
        health: 'degraded',
        desiredConvergence: { disposition: 'conflict', basis: null },
        activation: {
          phase: 'ACTIVE',
          selected: { artifactId: selected.artifactRecord.artifactId },
        },
        retainedTransition: { last: guard.retainedTransition, pending: null },
        admission: { state: 'CLOSED', revisionId: b.revision.revisionId },
      });
      harness.calls.length = 0;
      faults.beforeOpen = false;
      await expect(
        retained().converge({
          retainedTransition: closed.retainedTransition.next,
        }),
      ).rejects.toThrow();
      expect((await inspect()).admission).toEqual(closed.admission);
      await expect(retained().converge(guard)).resolves.toMatchObject({
        action: 'converge',
        requestStatus: failed ? 'failed' : 'fulfilled',
        outcome: failed ? 'source-restored' : 'target-active',
        activeArtifactId: selected.artifactRecord.artifactId,
        rollbackArtifactId: peer.artifactRecord.artifactId,
        admission: { state: 'OPEN', revisionId: selected.revision.revisionId },
      });
      const opened = await inspect();
      expect(opened.admission.state).toBe('OPEN');
      expect(opened.health).toBe('healthy');
      if (failed)
        await expect(retained().converge(guard)).rejects.toThrow(
          /retained release pair/,
        );
      else
        await expect(retained().converge(guard)).resolves.toMatchObject({
          admission: opened.admission,
        });
      expect(systemdMutations(harness.calls)).toEqual([]);
    },
    30_000,
  );

  it('refuses a manual pause that races retained rollback preflight under the service lock', async () => {
    const { harness, guard, retained, inspect, manualPause } =
      await drainedPair();
    await manualPause();
    const paused = await inspect();
    expect(paused.admission).toMatchObject({ state: 'CLOSED', drain: null });
    harness.calls.length = 0;
    await expect(retained().converge(guard)).rejects.toThrow(/admission pause/);
    expect((await inspect()).admission).toEqual(paused.admission);
    expect(systemdMutations(harness.calls)).toEqual([]);
  }, 30_000);

  it('retires a guarded update without touching a later manual pause or authorizing takeover', async () => {
    const { harness, a, b, retained, inspect, manualPause } =
      await drainedPair();
    const before = await inspect();
    const guard = {
      source: before.activation.selected,
      target: before.activation.rollback,
      transitionId: before.retainedTransition.next,
      admissionVersion: before.admission.version,
    };
    await manualPause();
    const paused = await inspect();
    expect(identifyDrain(paused, guard)).toBe('superseded-unstarted');
    harness.calls.length = 0;
    const request = {
      drain: true,
      fromArtifactId: b.artifactRecord.artifactId,
      drainGuard: guard,
    };
    harness.state.runtimeMode = 'stale-session';
    await expect(retained().update(request)).rejects.toThrow(/health/);
    expect((await inspect()).drainGeneration.recordVersion).toBe(
      before.drainGeneration.recordVersion,
    );
    harness.state.runtimeMode = 'matching';
    await expect(retained().update(request)).resolves.toMatchObject({
      requestStatus: 'refused',
      reason: 'independent-pause',
      outcome: 'source-retained',
      health: 'healthy',
      activeArtifactId: b.artifactRecord.artifactId,
      drainTransitionId: guard.transitionId,
      admission: { state: 'CLOSED', version: paused.admission.version },
    });
    const after = await inspect();
    expect(identifyDrain(after, guard)).toBe('superseded');
    expect(after.admission).toEqual(paused.admission);
    expect(after).toMatchObject({
      health: 'degraded',
      drainGeneration: { residentHealth: 'healthy' },
      desiredConvergence: { disposition: 'conflict' },
    });
    expect(() =>
      validateSingleNodeRemoteDrainSource(after, b.desired, a.desired, guard),
    ).toThrow(/exact managed drain source/);
    expect(systemdMutations(harness.calls)).toEqual([]);
  }, 30_000);

  it('re-proves the exact already installed guest on a drain retry without bouncing it', async () => {
    const harness = await createHarness();
    const installed = await harness.operator.install();
    harness.calls.length = 0;
    await expect(
      harness.operator.update({
        drain: true,
        fromArtifactId: `waf1_${'A'.repeat(43)}`,
      }),
    ).resolves.toMatchObject({
      action: 'update',
      requestStatus: 'fulfilled',
      outcome: 'target-active',
      health: 'healthy',
      activeArtifactId: installed.activeArtifactId,
      admission: { state: 'OPEN', version: 0 },
    });
    expect(
      harness.calls.some((/** @type {{args:string[]}} */ call) =>
        ['start', 'stop', 'restart'].includes(call.args[1]),
      ),
    ).toBe(false);
  });

  it('returns a retained-source receipt when the installed release cannot drain', async () => {
    const harness = await createHarness({
      sendResidentAdmissionChange: async () => {
        throw Object.assign(new Error('unsupported'), {
          code: 'local-owner-command-rejected',
        });
      },
    });
    const source = await inspectArtifactBytes(harness.artifactPath);
    await harness.operator.install();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    const target = await inspectArtifactBytes(harness.artifactPath);

    await expect(
      harness.operator.update({
        drain: true,
        fromArtifactId: source.artifactId,
      }),
    ).resolves.toMatchObject({
      action: 'update',
      requestStatus: 'refused',
      outcome: 'source-retained',
      reason: 'source-rejected-drain',
      health: 'healthy',
      activeArtifactId: source.artifactId,
      admission: { state: 'OPEN', version: 0 },
    });
    // The refusal pins nothing, so the ordinary update remains available.
    await expect(harness.operator.update()).resolves.toMatchObject({
      requestStatus: 'fulfilled',
      activeArtifactId: target.artifactId,
    });
  });

  /** @param {string} label */
  function createDrainPair(label) {
    /** @param {string} value */
    const digest = (value) => ({
      algorithm: 'sha256',
      value: createHash('sha256').update(value).digest('base64url'),
    });
    const contract = {
      schemaVersion: 4,
      app: { id: APP_ID },
      cli: { entrypoint: { kind: 'node', path: 'cli.js', export: 'main' } },
    };
    const revision = createApplicationRevision({
      contract,
      inputs: {
        source: { format: SOURCE_TREE_INPUT_FORMAT, digest: digest(label) },
        runtime: { format: RUNTIME_INPUT_FORMAT, digest: digest('runtime') },
        dependencies: {
          format: DEPENDENCY_LOCK_INPUT_FORMAT,
          digest: digest('dependencies'),
        },
      },
    });
    return {
      revision,
      runtime: {
        schemaVersion: 1,
        kind: 'artifactRuntime',
        appId: APP_ID,
        revisionId: revision.revisionId,
        target: TARGET,
      },
    };
  }

  /**
   * @param {Awaited<ReturnType<typeof createHarness>>} harness
   * @param {Map<string, ReturnType<typeof createDrainPair>>} pairsByRevision
   * @param {{db: any, tableName: string}} control
   * @param {import('../../../src/ledger/records/local-admission.js').AdmissionChange} request
   * @param {string} artifactId
   */
  async function applyLocalAdmission(
    harness,
    pairsByRevision,
    control,
    request,
    artifactId,
  ) {
    const authorityStore = createCoordinatorAuthority(control);
    const ownershipStore = createLedgerServiceOwnership(control);
    const sessionId = createLedgerServiceSessionId();
    const priorOwner = await ownershipStore.getOwnership({
      serviceId: createLedgerServiceId({ appId: APP_ID }),
    });
    const owner = (
      await ownershipStore.claimOwnership({
        serviceId: createLedgerServiceId({ appId: APP_ID }),
        appId: APP_ID,
        scopeId: 'test',
        principalId: 'local',
        sessionId,
        ownerKind: 'resident',
        expected: priorOwner,
        claimedAt: harness.state.now,
      })
    ).ownership;
    const acquired = await authorityStore.acquire({
      appId: APP_ID,
      coordinatorId: sessionId,
      requestId: `acquire:${sessionId}`,
    });
    const ledger = createExecutionLedger({
      ...control,
      payloadStore: createLocalExecutionPayloadStore({
        path: harness.layout.payloadPath,
        storeId: 'service-demo',
      }),
    }).bindCoordinatorAuthority(acquired.authority);
    const pair = pairsByRevision.get(request.revisionId);
    if (!pair) throw new Error(`Missing test pair for ${request.revisionId}`);
    const result = await changeLocalAdmission({
      ledger,
      controlContext: control,
      execution: {
        kind: 'embedded',
        manifest: pair.revision.contract,
        embeddedRevision:
          /** @type {import('../../../src/host/embedded/revision-runtime-assets.js').EmbeddedRevisionRuntimePair} */ (
            /** @type {unknown} */ (pair)
          ),
      },
      artifactId,
      ownership: owner,
      request,
      requestId: admissionRequestId(request),
      now: () => harness.state.now,
    });
    await authorityStore.release({
      authority: acquired.authority,
      requestId: `release:${sessionId}`,
    });
    return result;
  }

  it('degrades status, blocks lifecycle mutations, and preserves diagnostics while a service drain remains half closed', async () => {
    const pairA = createDrainPair('drain-a');
    const pairB = createDrainPair('drain-b');
    const pairC = createDrainPair('drain-c');
    const pairsByRevision = new Map([
      [pairA.runtime.revisionId, pairA],
      [pairB.runtime.revisionId, pairB],
      [pairC.runtime.revisionId, pairC],
    ]);
    let currentPair = pairA;
    let failReopen = true;
    const harness = await createHarness({
      readEmbeddedRevisionRuntimePair: async () => currentPair,
      sendResidentAdmissionChange: async (
        control,
        _sessionRoot,
        request,
        artifactId,
      ) => {
        if (failReopen && request.action !== 'pause') {
          throw new Error('crash before reopen');
        }
        return await applyLocalAdmission(
          harness,
          pairsByRevision,
          control,
          request,
          artifactId,
        );
      },
    });
    const source = await harness.operator.install();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    const targetBytes = await inspectArtifactBytes(harness.artifactPath);
    currentPair = pairB;

    await expect(harness.operator.update({ drain: true })).rejects.toThrow(
      /crash before reopen.*Service admission remains paused/s,
    );
    await expect(readActivationRecord(harness)).resolves.toMatchObject({
      phase: 'ACTIVE',
      selected: {
        artifactId: targetBytes.artifactId,
        revisionId: pairB.runtime.revisionId,
      },
    });

    // ACTIVE alone is insufficient while the managed drain barrier is CLOSED.
    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'degraded',
      desiredConvergence: { disposition: 'conflict', basis: null },
    });
    await expect(harness.operator.uninstall()).rejects.toThrow(
      /service drain is pending/i,
    );
    await expect(harness.operator.prune()).rejects.toMatchObject({
      code: 'systemd-user-service-prune-recovery-required',
    });
    await expect(harness.operator.stop()).rejects.toThrow(
      /service drain is pending/i,
    );
    await expect(harness.operator.start()).rejects.toThrow(
      /service drain is pending/i,
    );
    await expect(harness.operator.restart()).rejects.toThrow(
      /service drain is pending/i,
    );
    await expect(harness.operator.converge()).rejects.toThrow(
      /service drain is pending/i,
    );
    await expect(harness.operator.update()).rejects.toThrow(
      /service drain is pending/i,
    );
    await expect(harness.operator.rollback()).rejects.toThrow(
      /service drain is pending/i,
    );

    // A wrong-release retry keeps its specific diagnostic and does not tell
    // the operator to recover the source after selection already changed.
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v3');
    currentPair = pairC;
    await expect(harness.operator.update({ drain: true })).rejects.toThrow(
      /^Retry the drain from the exact target or recover the exact source\. Service admission remains paused\. Inspect admission status and retry service update --drain or service recover from the exact target\.$/,
    );

    // Finishing recovery from B reopens admission and restores healthy status.
    failReopen = false;
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    currentPair = pairB;
    await expect(harness.operator.recover()).resolves.toMatchObject({
      action: 'recover',
      requestStatus: 'fulfilled',
      outcome: 'target-active',
      health: 'healthy',
      activeArtifactId: targetBytes.artifactId,
      activeRevisionId: pairB.runtime.revisionId,
      rollbackArtifactId: source.activeArtifactId,
      admission: { state: 'OPEN' },
    });
    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'healthy',
      desiredConvergence: {
        disposition: 'authorized',
        basis: 'durable-active',
      },
    });
  });

  it('reports the exact pending drain and the death of its source to a remote controller', async () => {
    const pairA = createDrainPair('killed-a');
    const pairB = createDrainPair('killed-b');
    const pairsByRevision = new Map([
      [pairA.runtime.revisionId, pairA],
      [pairB.runtime.revisionId, pairB],
    ]);
    let currentPair = pairA;
    const harness = await createHarness({
      readEmbeddedRevisionRuntimePair: async () => currentPair,
      sendResidentAdmissionChange: async (
        control,
        _sessionRoot,
        request,
        artifactId,
      ) =>
        await applyLocalAdmission(
          harness,
          pairsByRevision,
          control,
          request,
          artifactId,
        ),
      listRuns: async () => ({
        items: [
          {
            runId: 'unfinished-work',
            appId: APP_ID,
            revisionId: pairA.runtime.revisionId,
            kind: 'workflow',
            status: 'BLOCKED',
            version: 1,
            lastSequence: 1,
            createdAt: 1,
            updatedAt: 1,
          },
        ],
      }),
    });
    const installed = await harness.operator.converge();
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    const targetBytes = await inspectArtifactBytes(harness.artifactPath);
    currentPair = pairB;
    await expect(
      harness.operator.update({
        drain: true,
        fromArtifactId: installed.activeArtifactId,
      }),
    ).resolves.toMatchObject({
      requestStatus: 'pending',
      reason: 'drain-blocked',
      activeArtifactId: installed.activeArtifactId,
      admission: { state: 'CLOSED' },
    });
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v1');
    currentPair = pairA;
    const source = {
      intent: { appId: APP_ID },
      artifact: {
        artifactId: installed.activeArtifactId,
        revisionId: pairA.runtime.revisionId,
      },
    };
    const target = {
      intent: { appId: APP_ID },
      artifact: {
        artifactId: targetBytes.artifactId,
        revisionId: pairB.runtime.revisionId,
      },
    };
    const observe = async () =>
      JSON.parse(
        JSON.stringify(
          await harness.operator.status({ retainedTransition: true }),
        ),
      );
    const draining = await observe();
    expect(
      validateSingleNodeRemoteDrainSource(draining, source, target),
    ).toMatchObject({ activeArtifactId: installed.activeArtifactId });
    expect(isSingleNodeRemoteResidentStopped(draining)).toBe(false);
    expect(() =>
      validateSingleNodeRemoteServiceIdentity(draining, source),
    ).toThrow(/exact installed release authority/);

    harness.state.restartPending = true;
    harness.state.runtimeMode = 'stale-session';
    harness.calls.length = 0;
    const killed = await observe();
    expect(
      validateSingleNodeRemoteDrainSource(killed, source, target),
    ).toMatchObject({ activeArtifactId: installed.activeArtifactId });
    expect(isSingleNodeRemoteResidentStopped(killed)).toBe(true);
    expect(() =>
      validateSingleNodeRemoteDrainSource(killed, target, source),
    ).toThrow(/exact installed release authority/);
    expect(systemdMutations(harness.calls)).toEqual([]);

    // Once the drain is abandoned, no later crash can use this exception.
    harness.state.restartPending = false;
    harness.state.runtimeMode = 'matching';
    await expect(
      harness.operator.update({
        drain: true,
        fromArtifactId: targetBytes.artifactId,
      }),
    ).resolves.toMatchObject({
      requestStatus: 'fulfilled',
      activeArtifactId: installed.activeArtifactId,
      admission: { state: 'OPEN' },
    });
    const settled = await observe();
    expect(() =>
      validateSingleNodeRemoteDrainSource(settled, source, target),
    ).toThrow(/exact installed release authority/);
    expect(
      validateSingleNodeRemoteServiceStatus(settled, source),
    ).toMatchObject({ health: 'healthy' });
  });

  it.each(
    [
      'closed',
      'before-update',
      'before-pause',
      'retained-closed',
      'restoring-closed',
      'restored-closed',
      'reopened',
      'quiescent',
      'quiescent-manual',
      'quiescent-reused-id',
      'quiescent-mismatched-owner',
    ].flatMap((window) =>
      (window.startsWith('quiescent') ? ['update'] : ['restore', 'update']).map(
        (choice) => [window, choice],
      ),
    ),
  )(
    'recovers a killed pending-drain source (%s) through real service status fields and controller %s',
    async (window, choice) => {
      const a = await createSingleNodeStatusAuthorityFixture({ appId: APP_ID });
      const b = createSingleNodeStatusUpdateTarget(a, 'b');
      const pair = (/** @type {typeof a.revision} */ revision) => ({
        revision,
        runtime: {
          schemaVersion: 1,
          kind: 'artifactRuntime',
          appId: APP_ID,
          revisionId: revision.revisionId,
          target: TARGET,
        },
      });
      const pairA = pair(a.revision);
      const pairB = pair(b.revision);
      const bytesA = Buffer.from('status Linux SEA payload');
      const bytesB = Buffer.from('updated Linux SEA payload b');
      const pairsByRevision = new Map([
        [pairA.runtime.revisionId, pairA],
        [pairB.runtime.revisionId, pairB],
      ]);
      let currentPair = pairA;
      let blockedWork = true;
      const failedTarget =
        window === 'restoring-closed' || window === 'restored-closed';
      let interruptReopen =
        window === 'retained-closed' || window === 'restored-closed';
      let interruptRestoration = false;
      let residentAlive = false;
      /** @type {import('../../../src/ledger/coordinator-authority.js').CoordinatorAuthoritySnapshot | null} */
      let liveAuthority = null;
      /** @type {Readonly<Record<string, any>> | null} */
      let liveOwner = null;
      /** @type {Readonly<Record<string, any>> | null} */
      let liveLifecycle = null;
      const harness = await createHarness({
        artifactBytes: bytesA,
        readEmbeddedRevisionRuntimePair: async () => currentPair,
        listRuns: async () => ({
          items: blockedWork
            ? [
                {
                  runId: 'blocked-drain-work',
                  appId: APP_ID,
                  revisionId: a.revision.revisionId,
                  kind: 'workflow',
                  status: 'BLOCKED',
                  version: 1,
                  lastSequence: 1,
                  createdAt: 1,
                  updatedAt: 1,
                },
              ]
            : [],
        }),
        sendResidentAdmissionChange: async (
          control,
          _sessionRoot,
          request,
          artifactId,
        ) => {
          if (!liveAuthority || !liveOwner)
            throw new Error('resident is not running');
          if (interruptReopen && request.action === 'resume') {
            interruptReopen = false;
            throw new Error('interrupted before reopen');
          }
          const ledger = createExecutionLedger({
            ...control,
            payloadStore: createLocalExecutionPayloadStore({
              path: harness.layout.payloadPath,
              storeId: 'service-demo',
            }),
          }).bindCoordinatorAuthority(liveAuthority);
          const selectedPair = pairsByRevision.get(request.revisionId);
          if (!selectedPair) throw new Error('unexpected revision');
          return await changeLocalAdmission({
            ledger,
            controlContext: control,
            execution: {
              kind: 'embedded',
              manifest: selectedPair.revision.contract,
              embeddedRevision:
                /** @type {import('../../../src/host/embedded/revision-runtime-assets.js').EmbeddedRevisionRuntimePair} */ (
                  /** @type {unknown} */ (selectedPair)
                ),
            },
            artifactId,
            ownership: liveOwner,
            request,
            requestId: admissionRequestId(request),
            now: () => harness.state.now,
          });
        },
      });
      // Produce every runtime status field through the production reader against
      // real lifecycle and ownership records in the control store.
      harness.readRuntimeState.mockImplementation(
        async (
          /** @type {Parameters<typeof readSystemdUserServiceRuntimeState>[0]} */ readOptions,
        ) => {
          return await readSystemdUserServiceRuntimeState({
            ...readOptions,
            createDB: harness.controlDBClient,
            probeSession: async ({ serviceId, sessionId, sessionRoot }) => ({
              serviceId,
              sessionId,
              sessionRoot: sessionRoot ?? harness.layout.sessionPath,
              endpoint: 'mock-session-endpoint',
              status: residentAlive ? 'active' : 'absent',
              ...(residentAlive ? { processId: 4321 } : {}),
            }),
          });
        },
      );
      const authorityConfig = Object.freeze({
        adapterName: 'vanilla',
        controlPath: harness.layout.controlPath,
        tableName: harness.layout.executionLedgerTable,
        payloadPath: harness.layout.payloadPath,
        payloadStoreId: 'service-demo',
        sessionPath: harness.layout.sessionPath,
      });
      const scopeId = getLocalServiceSessionScopeId({
        sessionRoot: harness.layout.sessionPath,
      });
      const principalId = getLocalServiceSessionPrincipalId();
      /** @template T @param {(control: {db: any, tableName: string}) => Promise<T>} fn */
      const withControl = async (fn) => {
        const db = await harness.controlDBClient('lmdb', {
          path: harness.layout.controlPath,
        });
        try {
          return await fn({
            db,
            tableName: harness.layout.executionLedgerTable,
          });
        } finally {
          await db.close();
        }
      };
      const startResident = async () => {
        await withControl(async (control) => {
          const serviceId = createLedgerServiceId({ appId: APP_ID });
          const sessionId = createLedgerServiceSessionId();
          const ownership = createLedgerServiceOwnership(control);
          const lifecycle = createLedgerServiceLifecycle(control);
          const activation = await createLocalApplicationActivation(
            control,
          ).get({ appId: APP_ID });
          const selected = activation?.selected ?? {
            artifactId: a.artifactRecord.artifactId,
            revisionId: a.revision.revisionId,
          };
          const claimed = (
            await ownership.claimOwnership({
              serviceId,
              appId: APP_ID,
              scopeId,
              principalId,
              sessionId,
              ownerKind: 'resident',
              expected: await ownership.getOwnership({ serviceId }),
              claimedAt: harness.state.now,
            })
          ).ownership;
          const starting = (
            await lifecycle.start({
              serviceId,
              appId: APP_ID,
              revisionId: selected.revisionId,
              artifactId: selected.artifactId,
              sessionId,
              observedAt: harness.state.now,
            })
          ).lifecycle;
          try {
            liveAuthority = (
              await createCoordinatorAuthority(control).acquire({
                appId: APP_ID,
                coordinatorId: sessionId,
                requestId: `acquire:${sessionId}`,
              })
            ).authority;
            liveOwner = claimed;
            liveLifecycle = (
              await lifecycle.markReady({
                serviceId,
                sessionId,
                generation: starting.generation,
                observedAt: harness.state.now,
              })
            ).lifecycle;
            residentAlive = true;
          } catch (error) {
            await lifecycle.markStopping({
              serviceId,
              sessionId,
              generation: starting.generation,
              observedAt: harness.state.now,
            });
            await lifecycle.markStopped({
              serviceId,
              sessionId,
              generation: starting.generation,
              observedAt: harness.state.now,
            });
            await ownership.releaseOwnership({
              serviceId,
              scopeId: claimed.scopeId,
              principalId: claimed.principalId,
              sessionId: claimed.sessionId,
              generation: claimed.generation,
            });
            throw error;
          }
        });
        harness.state.restartPending = false;
      };
      const stopResidentGracefully = async () => {
        if (!liveAuthority || !liveOwner || !liveLifecycle) return;
        const authority = liveAuthority;
        const owner = liveOwner;
        const lifecycleRecord = liveLifecycle;
        liveAuthority = null;
        liveOwner = null;
        liveLifecycle = null;
        residentAlive = false;
        await withControl(async (control) => {
          const lifecycle = createLedgerServiceLifecycle(control);
          await lifecycle.markStopping({
            serviceId: lifecycleRecord.serviceId,
            sessionId: lifecycleRecord.sessionId,
            generation: lifecycleRecord.generation,
            observedAt: harness.state.now,
          });
          await createCoordinatorAuthority(control).release({
            authority: createCoordinatorAuthorityToken(authority),
            requestId: `release:${authority.coordinatorId}`,
          });
          await lifecycle.markStopped({
            serviceId: lifecycleRecord.serviceId,
            sessionId: lifecycleRecord.sessionId,
            generation: lifecycleRecord.generation,
            observedAt: harness.state.now,
          });
          await createLedgerServiceOwnership(control).releaseOwnership({
            serviceId: owner.serviceId,
            scopeId: owner.scopeId,
            principalId: owner.principalId,
            sessionId: owner.sessionId,
            generation: owner.generation,
          });
        });
      };
      const baseExecute = harness.execute.getMockImplementation();
      harness.execute.mockImplementation(
        async (/** @type {string} */ command, /** @type {string[]} */ args) => {
          const result = await baseExecute(command, args);
          if (command === 'systemctl' && args[1] === 'stop') {
            await stopResidentGracefully();
          } else if (
            command === 'systemctl' &&
            (args[1] === 'start' || args[1] === 'restart')
          ) {
            await startResident();
            if (
              interruptRestoration &&
              (await fsp.readlink(harness.layout.currentLink)).endsWith(
                a.artifactRecord.artifactId,
              )
            ) {
              interruptRestoration = false;
              throw new Error('interrupted after starting restored A');
            }
          }
          return result;
        },
      );

      // Install A, start the managed drain A -> B while work is BLOCKED.
      await harness.operator.converge();
      let predecessor = await withControl((control) =>
        createCoordinatorAuthority(control).get({ appId: APP_ID }),
      );
      expect(predecessor?.status).toBe(CoordinatorAuthorityStatus.ACTIVE);

      let journal = createSingleNodeStatusActiveJournal(a);
      const kill = () => {
        liveAuthority = null;
        liveOwner = null;
        liveLifecycle = null;
        residentAlive = false;
        harness.state.restartPending = true;
      };
      const dataRoot = '/private/real-service-fields-controller';
      let loseTakeoverReply = false;
      let raceLiveSource = false;
      const reusedId = window === 'quiescent-reused-id';
      let loseHost =
        window === 'retained-closed' ||
        window === 'quiescent-manual' ||
        reusedId;
      const takeover = jest.fn(
        async (
          /** @type {Parameters<typeof takeoverCoordinatorAuthority>[0]} */ input,
        ) => {
          if (loseHost) {
            loseHost = false;
            // The first transaction committed, but the temporary successor
            // has not released. The controller must not infer which leg won.
            await withControl(async (control) =>
              createCoordinatorAuthority(control).takeover({
                appId: APP_ID,
                coordinatorId: input.coordinatorId,
                requestId: input.requestId,
                observedAuthority: /** @type {Record<string, any>} */ (
                  input.inspection
                ).observedAuthority,
                confirmAuthorityReplacement: true,
              }),
            );
            throw new Error('The connection to the local store host failed.');
          }
          return await takeoverCoordinatorAuthority({
            ...input,
            configuration: authorityConfig,
          });
        },
      );
      const runRemoteArgv = jest.fn(
        async (/** @type {Record<string, any>} */ request) => {
          if (request.argv[0] === '/usr/bin/cat') {
            expect(request.argv).toEqual([
              '/usr/bin/cat',
              '--',
              SINGLE_NODE_BOOTSTRAP_IDENTITY_PATH,
            ]);
            return createProcessOutcome({
              stdout: JSON.stringify(a.bootstrapIdentity),
            });
          }
          if (request.argv[2] === 'service') {
            await fsp.writeFile(harness.artifactPath, bytesA);
            currentPair = pairA;
            const observed = await harness.operator.status({
              retainedTransition: request.argv.includes(
                '--retained-transition',
              ),
            });
            return createProcessOutcome({ stdout: JSON.stringify(observed) });
          }
          if (request.argv[3] === 'inspect') {
            const doc = await inspectCoordinatorAuthority({
              appId: APP_ID,
              configuration: authorityConfig,
            });
            return createProcessOutcome({ stdout: JSON.stringify(doc) });
          }
          // Deliver the actual SSH argv to the guest command. A systemd
          // restart may already have a PID but no ownership or session yet.
          if (raceLiveSource) {
            harness.state.active = true;
            harness.state.restartPending = false;
          }
          const json = jest.fn();
          let diagnostic = '';
          const processRef = { exitCode: undefined };
          await createCoordinatorAuthorityCommand({
            allowInspectionStdin: true,
            resolveIdentity: () => ({ appId: APP_ID }),
            withLockedStatus: harness.operator.withLockedStatus,
            readJsonObjectStdin: async () =>
              JSON.parse(request.stdin.toString('utf8')),
            inspectAuthority: async () =>
              await inspectCoordinatorAuthority({
                appId: APP_ID,
                configuration: authorityConfig,
              }),
            takeoverAuthority: takeover,
            output: {
              json,
              failure: (error) => {
                diagnostic = error.message;
              },
            },
            processRef,
          }).parseAsync(request.argv.slice(3), { from: 'user' });
          if (processRef.exitCode)
            return createProcessOutcome({
              exitCode: 1,
              stderr: diagnostic,
            });
          const receipt = json.mock.calls[0][0];
          if (loseTakeoverReply) {
            loseTakeoverReply = false;
            return {
              status: /** @type {const} */ ('ambiguous'),
              exitCode: null,
              signal: null,
              timedOut: true,
              stdout: Buffer.alloc(0),
              stderr: Buffer.alloc(0),
            };
          }
          return createProcessOutcome({ stdout: JSON.stringify(receipt) });
        },
      );
      const executor = createSingleNodeRemoteExecutor({
        readIdentity: async () => a.sshIdentity,
        readHostKey: async () => ({
          address: a.publicIpv4,
          algorithm: 'ssh-ed25519',
          fingerprint: a.hostKeyFingerprint,
        }),
        createTransport: () => ({ runRemoteArgv }),
      });

      let loseRestoreReply = window === 'reopened';
      let beforePause = window === 'before-pause';
      const updateCoordinator = createSingleNodeDeploymentUpdateCoordinator({
        acquireOperationLock: async () => async () => {},
        createJournalStore: () => ({
          read: async () => journal,
          commit: async (/** @type {{next: typeof journal}} */ change) => {
            journal = validateSingleNodeDeploymentJournalSuccessor(
              journal,
              change.next,
            );
            return journal;
          },
        }),
        readSshIdentity: async () => a.sshIdentity,
        prepareDrain: executor.prepareDrain,
        activate: async (/** @type {Record<string, any>} */ request) => {
          if (beforePause) {
            beforePause = false;
            kill();
          }
          const isTarget =
            request.desired.artifact.artifactId === b.artifactRecord.artifactId;
          await fsp.writeFile(harness.artifactPath, isTarget ? bytesB : bytesA);
          currentPair = isTarget ? pairB : pairA;
          const receipt = await harness.operator.update({
            drain: true,
            fromArtifactId: request.drainFromArtifactId,
            drainGuard: request.drainGuard,
          });
          if (receipt.requestStatus !== 'fulfilled') {
            throw new Error(
              `Remote ${receipt.reason ?? receipt.outcome}: ${receipt.blockingWork?.blockerCount ?? 0} nonterminal run(s)`,
            );
          }
          if (loseRestoreReply) {
            loseRestoreReply = false;
            throw new Error('lost restore reply');
          }
          const finalStatus = JSON.parse(
            JSON.stringify(
              await harness.operator.status({ retainedTransition: true }),
            ),
          );
          expect(receipt.drainTransitionId).toBe(
            request.drainGuard.transitionId,
          );
          expect(identifyDrain(finalStatus, request.drainGuard)).toBe(
            isTarget
              ? 'selected'
              : window.startsWith('before')
                ? 'retired'
                : 'reopened',
          );
          validateSingleNodeRemoteServiceStatus(finalStatus, request.desired);
          return activationEvidence(isTarget ? { ...a, ...b } : a);
        },
      });
      const artifactInput = (
        /** @type {typeof a | typeof b} */ release,
        /** @type {Buffer} */ bytes,
      ) => ({
        desired: release.desired,
        revision: release.revision,
        artifactRecord: release.artifactRecord,
        observation: {
          artifactId: release.artifactRecord.artifactId,
          byteDigest: release.artifactRecord.byteDigest,
          size: bytes.byteLength,
        },
        artifactPath: harness.artifactPath,
        dataRoot,
      });
      if (window === 'before-update') kill();
      const early = window.startsWith('before');
      await expect(
        updateCoordinator.update({ ...artifactInput(b, bytesB), drain: true }),
      ).rejects.toThrow(
        early ? /explicitly taken over|start|resident/ : /drain-blocked/,
      );
      const pending = journal;
      expect(pending.release.transition.drainFence.admissionVersion).toBe(0);
      if (window.startsWith('quiescent')) {
        // A previous binary could leave an acquired writer after the stop
        // barrier. A must remain physically selected until inspected recovery.
        blockedWork = false;
        await stopResidentGracefully();
        harness.state.active = false;
        const { transitionId } = pending.release.transition.drainFence;
        const serviceId = createLedgerServiceId({ appId: APP_ID });
        const manualId = createLedgerServiceSessionId();
        const manual = window !== 'quiescent';
        const identity = {
          serviceId,
          sessionId: manualId,
          sessionRoot: harness.layout.sessionPath,
        };
        const sessionEndpoint = getLocalServiceSessionEndpoint(identity);
        const commandEndpoint =
          getLocalServiceSessionOwnerCommandEndpoint(identity);
        // Model a killed writer's unlinked socket and stale socket inode.
        // Neither listener is real; a connect without a PID is still live.
        let fault = '';
        const connections = jest
          .spyOn(net, 'createConnection')
          .mockImplementation((endpoint) => {
            const socket = new net.Socket();
            if (fault === 'timeout') return socket;
            queueMicrotask(() => {
              if (
                (fault === 'session' && endpoint === sessionEndpoint) ||
                (fault === 'command' && endpoint === commandEndpoint)
              ) {
                socket.emit('connect');
                socket.emit('end');
              } else {
                socket.emit(
                  'error',
                  Object.assign(new Error('probe'), {
                    code:
                      fault === 'unknown'
                        ? 'EACCES'
                        : endpoint === sessionEndpoint
                          ? 'ENOENT'
                          : 'ECONNREFUSED',
                  }),
                );
              }
            });
            return socket;
          });
        const legacy = await withControl(async (control) => {
          // Claim just before the stop barrier. The old writer then acquired
          // authority without today's activation CAS and died holding both.
          if (manual)
            await createLedgerServiceOwnership(control).claimOwnership({
              serviceId,
              appId: APP_ID,
              scopeId,
              principalId,
              sessionId: manualId,
              ownerKind: 'manual',
              expected: null,
            });
          await createLocalApplicationActivation(control).markQuiescent({
            appId: APP_ID,
            transitionId,
          });
          return (
            await createCoordinatorAuthority(control).acquire({
              appId: APP_ID,
              coordinatorId:
                window === 'quiescent-manual' || reusedId
                  ? manualId
                  : 'legacy-dead-writer',
              requestId: 'legacy-after-quiescence',
            })
          ).authority;
        });
        const readOwner = async () =>
          await withControl((control) =>
            createLedgerServiceOwnership(control).getOwnership({ serviceId }),
          );
        const retainedOwner = await readOwner();
        if (manual) {
          expect(retainedOwner).toMatchObject({
            sessionId: manualId,
            ownerKind: 'manual',
          });
          for (const mismatch of [
            { scopeId: 'another-root' },
            { principalId: 'another-principal' },
          ])
            await expect(
              absentManualOwner(
                { ...retainedOwner, ...mismatch },
                identity.sessionRoot,
              ),
            ).resolves.toBeNull();
          expect(connections).not.toHaveBeenCalled();
        }
        await expect(
          updateCoordinator.recover(artifactInput(b, bytesB)),
        ).rejects.toThrow(/still holds coordinator authority/);
        expect(journal).toBe(pending);
        expect(
          await harness.operator.status({ retainedTransition: true }),
        ).toMatchObject({
          installation: { activeArtifactId: a.artifactRecord.artifactId },
          activation: {
            phase: 'QUIESCENT',
            selected: { artifactId: a.artifactRecord.artifactId },
          },
          admission: { state: 'CLOSED', drain: { transitionId } },
        });
        await expect(startResident()).rejects.toThrow(/writer acquisition/);
        if (manual) {
          for (fault of ['session', 'command', 'unknown', 'timeout']) {
            await expect(
              executor.inspectCoordinator({ journal, dataRoot }),
            ).rejects.toThrow(/running or starting/);
          }
          fault = '';
          expect(connections).toHaveBeenCalledWith(sessionEndpoint);
          expect(connections).toHaveBeenCalledWith(commandEndpoint);
        }
        const inspection = await executor.inspectCoordinator({
          journal,
          dataRoot,
        });
        expect(inspection.observedAuthority).toEqual(legacy);
        const request = {
          journal,
          dataRoot,
          inspection,
          coordinatorId: reusedId ? manualId : 'recover-stopped',
          requestId: 'recover-after-quiescence',
          confirmAuthorityReplacement: true,
        };
        if (manual) {
          // The controller and service-locked status both saw absence. A
          // listener found by the exclusive store check must still veto it.
          takeover.mockImplementationOnce(async (input) => {
            fault = 'command';
            return await takeoverCoordinatorAuthority({
              ...input,
              configuration: authorityConfig,
            });
          });
          await expect(executor.takeoverCoordinator(request)).rejects.toThrow(
            /exact inspected manual writer/,
          );
          fault = '';
          expect(await readOwner()).toEqual(retainedOwner);
          expect(
            await withControl((control) =>
              createCoordinatorAuthority(control).get({ appId: APP_ID }),
            ),
          ).toEqual(legacy);
          if (window === 'quiescent-mismatched-owner') {
            await expect(executor.takeoverCoordinator(request)).rejects.toThrow(
              /exact inspected manual writer/,
            );
            expect(
              await withControl((control) =>
                createCoordinatorAuthority(control).get({ appId: APP_ID }),
              ),
            ).toEqual(legacy);
            expect(journal).toBe(pending);
            return;
          }
          if (reusedId) {
            // New guests must reject this before any write. Then simulate a
            // previous binary committing that same-ID takeover and dying.
            takeover.mockImplementationOnce(
              async (input) =>
                await takeoverCoordinatorAuthority({
                  ...input,
                  configuration: authorityConfig,
                }),
            );
            await expect(executor.takeoverCoordinator(request)).rejects.toThrow(
              /fresh coordinator ID/,
            );
            expect(
              await executor.inspectCoordinator({ journal, dataRoot }),
            ).toEqual(inspection);
          }
          await expect(executor.takeoverCoordinator(request)).rejects.toThrow(
            /local store host failed/,
          );
          const temporary = await executor.inspectCoordinator({
            journal,
            dataRoot,
          });
          expect(temporary.observedAuthority).toMatchObject({
            status: 'ACTIVE',
            coordinatorId: request.coordinatorId,
            epoch: legacy.epoch + 1,
            acquisitionRequestId: request.requestId,
          });
          // The temporary coordinator is not the absent manual session.
          // Only the original request can finish its release.
          await expect(
            executor.takeoverCoordinator({
              ...request,
              inspection: temporary,
              coordinatorId: 'other',
              requestId: 'other',
            }),
          ).rejects.toThrow(/exact inspected manual writer/);
          expect(
            await executor.inspectCoordinator({ journal, dataRoot }),
          ).toEqual(temporary);
          expect(await readOwner()).toEqual(retainedOwner);
        }
        const receipt = await executor.takeoverCoordinator(request);
        expect(receipt.resultAuthority).toMatchObject({
          status: 'RELEASED',
          epoch: legacy.epoch + 1,
          acquisitionRequestId: request.requestId,
        });
        await expect(
          executor.takeoverCoordinator(request),
        ).resolves.toMatchObject({
          applied: false,
          resultAuthority: receipt.resultAuthority,
        });
        expect(await readOwner()).toEqual(retainedOwner);
        await expect(
          updateCoordinator.recover(artifactInput(b, bytesB)),
        ).resolves.toMatchObject({
          status: 'active',
          artifactId: b.artifactRecord.artifactId,
        });
        expect(journal.release.transition).toBeNull();
        expect(await readOwner()).toMatchObject({
          ownerKind: 'resident',
          generation: (retainedOwner?.generation ?? 0) + 1,
        });
        return;
      }
      if (window === 'reopened' || window === 'retained-closed') {
        await expect(
          updateCoordinator.recover(artifactInput(a, bytesA)),
        ).rejects.toThrow(
          window === 'reopened'
            ? /lost restore reply/
            : /interrupted before reopen/,
        );
        expect(journal).toBe(pending);
      }
      if (failedTarget) {
        // Force the real selection and rollback cycles, including fresh
        // lifecycle and coordinator records for B and the restored A.
        blockedWork = false;
        harness.state.failedArtifactId = b.artifactRecord.artifactId;
        interruptRestoration = window === 'restoring-closed';
        await expect(
          updateCoordinator.recover(artifactInput(b, bytesB)),
        ).rejects.toThrow(
          interruptRestoration
            ? /interrupted after starting restored A/
            : /interrupted before reopen/,
        );
        expect(journal).toBe(pending);
        const restored = await withControl((control) =>
          createCoordinatorAuthority(control).get({ appId: APP_ID }),
        );
        expect(restored?.status).toBe(CoordinatorAuthorityStatus.ACTIVE);
        expect(restored?.epoch).toBe((predecessor?.epoch ?? 0) + 2);
        predecessor = restored;
        harness.state.failedArtifactId = null;
        blockedWork = true;
      }
      const boundary = await harness.operator.status({
        retainedTransition: true,
      });
      expect(boundary.admission.state).toBe(
        window.endsWith('closed') ? 'CLOSED' : 'OPEN',
      );
      if (window === 'restoring-closed') {
        expect(boundary.activation).toMatchObject({
          phase: 'ACTIVATING',
          action: 'update',
          desired: { artifactId: a.artifactRecord.artifactId },
          selected: { artifactId: a.artifactRecord.artifactId },
        });
        expect(boundary.retainedTransition.pending).toBe(
          pending.release.transition.drainFence.transitionId,
        );
      }
      if (window === 'retained-closed' || window === 'restored-closed') {
        expect(boundary.activation).toMatchObject({
          phase: 'ACTIVE',
          lastOutcome: failedTarget ? 'source-restored' : 'source-retained',
        });
        expect(boundary.retainedTransition).toMatchObject({
          pending: null,
          last: pending.release.transition.drainFence.transitionId,
        });
      }
      if (early) expect(boundary.admission.version).toBe(0);
      if (window === 'reopened') {
        expect(boundary.admission.version).toBeGreaterThan(1);
        expect(boundary.drainGeneration.managedClose.transitionId).toBe(
          pending.release.transition.drainFence.transitionId,
        );
      }
      if (!early) {
        await expect(
          executor.inspectCoordinator({ journal, dataRoot }),
        ).rejects.toThrow(/running or starting/);
        await expect(
          executor.takeoverCoordinator({
            journal,
            dataRoot,
            inspection: createCoordinatorAuthorityInspectionDocument(
              APP_ID,
              predecessor,
            ),
            coordinatorId: 'live-eviction-attempt',
            requestId: 'live-eviction-attempt',
            confirmAuthorityReplacement: true,
          }),
        ).rejects.toThrow(/running or starting/);
        await expect(
          executor.execute({
            journal,
            dataRoot,
            argv: ['wharfie', 'status'],
          }),
        ).rejects.toThrow(/healthy active release/);

        // Simulate SIGKILL on A: authority, ownership and READY stay durable,
        // while the session socket disappears and systemd enters auto-restart.
        kill();
      }

      // An ambiguous real host observation (unknown manager UnitPath ->
      // desiredConvergence.disposition === 'unknown') must fail closed.
      harness.state.failUnitPath = true;
      await expect(
        executor.inspectCoordinator({ journal, dataRoot }),
      ).rejects.toThrow(/source of this pending drain/);
      harness.state.failUnitPath = false;

      // Immediately after SIGKILL (stale READY + resident ownership + absent
      // session), real status fields allow inspecting the exact predecessor.
      const inspection = await executor.inspectCoordinator({
        journal,
        dataRoot,
      });
      expect(inspection.observedAuthority).toEqual(predecessor);
      raceLiveSource = true;
      await expect(
        executor.takeoverCoordinator({
          journal,
          dataRoot,
          inspection,
          coordinatorId: 'race',
          requestId: 'race',
          confirmAuthorityReplacement: true,
        }),
      ).rejects.toThrow(/running or starting/);
      expect(takeover).not.toHaveBeenCalled();
      raceLiveSource = false;
      harness.state.restartPending = true;

      if (window !== 'closed' && choice === 'restore') {
        const status = await harness.operator.status({
          retainedTransition: true,
        });
        const guard = {
          ...pending.release.transition.drainFence,
          source: boundary.activation.selected,
          target: {
            artifactId: b.artifactRecord.artifactId,
            revisionId: b.revision.revisionId,
          },
        };
        for (const conflicting of [
          { drainGeneration: null },
          {
            drainGeneration: {
              ...status.drainGeneration,
              recordVersion: status.drainGeneration.recordVersion + 1,
            },
          },
          {
            drainGeneration: {
              ...status.drainGeneration,
              recordVersion: String(status.drainGeneration.recordVersion),
            },
          },
          {
            drainGeneration: {
              ...status.drainGeneration,
              selectionGeneration:
                status.drainGeneration.selectionGeneration + 1,
            },
          },
          {
            admission: {
              ...status.admission,
              version: status.admission.version + 2,
              revisionId: a.revision.revisionId,
            },
            drainGeneration: { ...status.drainGeneration, managedClose: null },
          },
          { admission: { ...status.admission, state: 'CLOSED', drain: null } },
          {
            retainedTransition: {
              ...status.retainedTransition,
              pending: status.retainedTransition.pending
                ? null
                : guard.transitionId,
            },
          },
          { activation: { ...status.activation, selected: guard.target } },
          { activation: { ...status.activation, desired: guard.target } },
          { activation: { ...status.activation, action: 'rollback' } },
          {
            runtime: { ...status.runtime, session: 'active', processId: 4321 },
            systemd: { ...status.systemd, mainPid: 4321 },
          },
          { systemd: { ...status.systemd, mainPid: 123 } },
          { runtime: { ...status.runtime, session: 'manual' } },
        ]) {
          expect(() =>
            validateSingleNodeRemoteDrainSource(
              { ...status, ...conflicting },
              a.desired,
              b.desired,
              guard,
            ),
          ).toThrow();
        }
        expect(() =>
          validateSingleNodeRemoteDrainSource(status, a.desired, b.desired),
        ).toThrow();
        expect(() =>
          validateSingleNodeRemoteDrainSource(status, a.desired, b.desired, {
            ...guard,
            admissionVersion: 1,
          }),
        ).toThrow();
        expect(
          await withControl((control) =>
            createCoordinatorAuthority(control).get({ appId: APP_ID }),
          ),
        ).toEqual(predecessor);
      }

      // Simulate a real failed systemd restart attempt: the new resident writes
      // STARTING, fails coordinator authority acquisition, marks STOPPED, and
      // releases ownership. Real status fields still allow inspection.
      await expect(startResident()).rejects.toThrow(/explicitly taken over/);
      await expect(
        executor.inspectCoordinator({ journal, dataRoot }),
      ).resolves.toEqual(inspection);

      // Lose the first takeover reply; systemd restarts A into a new epoch.
      const takeoverInput = {
        journal,
        dataRoot,
        inspection,
        coordinatorId: 'operator-recovery',
        requestId: 'operator-recovery-req',
        confirmAuthorityReplacement: true,
      };
      if (loseHost) {
        await expect(
          executor.takeoverCoordinator(takeoverInput),
        ).rejects.toThrow(
          /local store host failed.*Retain the inspection and request IDs/,
        );
        expect(takeover).toHaveBeenCalledTimes(1);
        expect(takeover.mock.calls[0][0].access).toBe('exclusive');
        expect(journal).toBe(pending);
        await expect(
          executor.inspectCoordinator({ journal, dataRoot }),
        ).resolves.toMatchObject({
          observedAuthority: {
            coordinatorId: takeoverInput.coordinatorId,
            status: 'ACTIVE',
            acquisitionRequestId: takeoverInput.requestId,
          },
        });
        // Losing the first leg does not authorize completing a write through
        // a restarting worker. Only a full replay may run with a live PID.
        raceLiveSource = true;
        await expect(
          executor.takeoverCoordinator(takeoverInput),
        ).rejects.toThrow(/read-only/);
        expect(takeover.mock.calls.at(-1)?.[0].access).toBe('replay');
        expect(
          (
            await withControl((control) =>
              createCoordinatorAuthority(control).get({ appId: APP_ID }),
            )
          )?.status,
        ).toBe('ACTIVE');
        raceLiveSource = false;
        harness.state.restartPending = true;
      }
      loseTakeoverReply = true;
      await expect(executor.takeoverCoordinator(takeoverInput)).rejects.toThrow(
        /retry the same inspection and request IDs/i,
      );
      const released = await withControl((control) =>
        createCoordinatorAuthority(control).get({ appId: APP_ID }),
      );
      expect(released?.status).toBe(CoordinatorAuthorityStatus.RELEASED);

      await startResident();
      const restarted = await withControl((control) =>
        createCoordinatorAuthority(control).get({ appId: APP_ID }),
      );
      expect(restarted?.epoch).toBe((predecessor?.epoch ?? 0) + 2);

      // Exact replay succeeds against real live status without fencing A's
      // restarted authority; fresh inspect/takeover refuse the live source.
      await expect(
        executor.takeoverCoordinator(takeoverInput),
      ).resolves.toMatchObject({
        applied: false,
        observedAuthority: predecessor,
        resultAuthority: released,
      });
      expect(takeover.mock.calls.at(-1)?.[0].access).toBe('replay');
      await expect(
        withControl((control) =>
          createCoordinatorAuthority(control).get({ appId: APP_ID }),
        ),
      ).resolves.toEqual(restarted);
      await expect(
        executor.inspectCoordinator({ journal, dataRoot }),
      ).rejects.toThrow(/running or starting/);

      // Controller recovery runs through the real service operator and settles
      // the journal using real service status verification.
      if (choice === 'restore') {
        await expect(
          updateCoordinator.recover(artifactInput(a, bytesA)),
        ).resolves.toMatchObject({
          status: 'active',
          artifactId: a.artifactRecord.artifactId,
        });
        expect(journal.release.transition).toBeNull();
        expect(journal.release.current.desired.artifact.artifactId).toBe(
          a.artifactRecord.artifactId,
        );
        await expect(
          harness.operator.status({ retainedTransition: true }),
        ).resolves.toMatchObject({
          health: 'healthy',
          admission: {
            state: 'OPEN',
            revisionId: early ? null : a.revision.revisionId,
          },
        });
        await fsp.writeFile(harness.artifactPath, bytesB);
        currentPair = pairB;
        await expect(
          harness.operator.update({
            drain: true,
            fromArtifactId: a.artifactRecord.artifactId,
            drainGuard: {
              ...pending.release.transition.drainFence,
              source: boundary.activation.selected,
              target: {
                artifactId: b.artifactRecord.artifactId,
                revisionId: b.revision.revisionId,
              },
            },
          }),
        ).rejects.toThrow(/stale/i);
        return;
      }

      // Blocked work still prevents B from switching until it settles.
      if (window === 'retained-closed' || failedTarget) {
        // First finish the interrupted source retention. Continuing from
        // B requires another explicit invocation and a newly journaled CAS.
        await expect(
          updateCoordinator.recover(artifactInput(b, bytesB)),
        ).rejects.toThrow(
          failedTarget ? /Remote source-restored/ : /Remote source-retained/,
        );
        expect(journal).toBe(pending);
        expect(
          (await harness.operator.status({ retainedTransition: true }))
            .admission.state,
        ).toBe('OPEN');
      }
      await expect(
        updateCoordinator.recover(artifactInput(b, bytesB)),
      ).rejects.toThrow(/drain-blocked/);
      expect(journal.release.transition?.drain).toBe(true);

      blockedWork = false;
      await expect(
        updateCoordinator.recover(artifactInput(b, bytesB)),
      ).resolves.toMatchObject({
        status: 'active',
        artifactId: b.artifactRecord.artifactId,
      });
      expect(journal.release.transition).toBeNull();
      expect(journal.release.current.desired.artifact.artifactId).toBe(
        b.artifactRecord.artifactId,
      );
      expect(journal.release.rollback.desired.artifact.artifactId).toBe(
        a.artifactRecord.artifactId,
      );
      await expect(
        harness.operator.status({ retainedTransition: true }),
      ).resolves.toMatchObject({
        health: 'healthy',
        admission: { state: 'OPEN', revisionId: b.revision.revisionId },
      });
    },
    30_000,
  );

  it('permits only the staged service update during a manual handoff and keeps admission closed', async () => {
    const pairA = createDrainPair('manual-a');
    const pairB = createDrainPair('manual-b');
    const pairsByRevision = new Map([
      [pairA.runtime.revisionId, pairA],
      [pairB.runtime.revisionId, pairB],
    ]);
    let currentPair = pairA;
    const harness = await createHarness({
      readEmbeddedRevisionRuntimePair: async () => currentPair,
    });
    const installed = await harness.operator.install();

    const db = await harness.controlDBClient('lmdb', {
      path: harness.layout.controlPath,
    });
    try {
      await applyLocalAdmission(
        harness,
        pairsByRevision,
        { db, tableName: harness.layout.executionLedgerTable },
        {
          action: 'pause',
          appId: APP_ID,
          revisionId: pairA.runtime.revisionId,
          expectedVersion: 0,
        },
        installed.activeArtifactId,
      );
    } finally {
      await db.close?.();
    }

    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'degraded',
      desiredConvergence: { disposition: 'conflict', basis: null },
    });
    harness.calls.length = 0;
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    currentPair = pairB;

    await expect(harness.operator.converge()).rejects.toThrow(
      /independent admission pause/i,
    );
    await expect(harness.operator.install()).rejects.toThrow(
      /independent admission pause/i,
    );
    await expect(harness.operator.update({ drain: true })).rejects.toThrow(
      /independent admission pause/i,
    );
    await expect(
      harness.operator.update({
        drain: true,
        fromArtifactId: installed.activeArtifactId,
      }),
    ).resolves.toMatchObject({
      requestStatus: 'refused',
      outcome: 'source-retained',
      reason: 'independent-pause',
      admission: { state: 'CLOSED', version: 1 },
      activeArtifactId: installed.activeArtifactId,
    });
    await expect(harness.operator.recover()).rejects.toThrow(
      /independent admission pause/i,
    );
    await expect(harness.operator.uninstall()).rejects.toThrow(
      /independent admission pause/i,
    );
    await expect(harness.operator.prune()).rejects.toMatchObject({
      code: 'systemd-user-service-prune-recovery-required',
    });
    expect(
      harness.calls.some((/** @type {{args:string[]}} */ call) =>
        ['stop', 'start', 'restart'].includes(call.args[1]),
      ),
    ).toBe(false);
    // Basic process lifecycle stays available under a manual pause so the
    // operator can still restart the paused resident and run admission resume.
    await expect(harness.operator.restart()).resolves.toMatchObject({
      outcome: 'restarted',
    });
    await expect(readActivationRecord(harness)).resolves.toMatchObject({
      phase: 'ACTIVE',
      selected: {
        artifactId: installed.activeArtifactId,
        revisionId: pairA.runtime.revisionId,
      },
    });
    await expect(harness.operator.update()).resolves.toMatchObject({
      requestStatus: 'fulfilled',
      activeRevisionId: pairB.runtime.revisionId,
    });
    await expect(harness.operator.status()).resolves.toMatchObject({
      health: 'degraded',
      desiredConvergence: { disposition: 'conflict' },
    });
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v3');
    currentPair = createDrainPair('manual-c');
    await expect(harness.operator.update()).rejects.toThrow(
      /independent admission pause/i,
    );
  });

  it('recovers a failed source with reset-failed and reprojects an uninstalled pinned source during service update --drain', async () => {
    const pairA = createDrainPair('recover-a');
    const pairB = createDrainPair('recover-b');
    const pairC = createDrainPair('recover-c');
    const pairsByRevision = new Map([
      [pairA.runtime.revisionId, pairA],
      [pairB.runtime.revisionId, pairB],
      [pairC.runtime.revisionId, pairC],
    ]);
    let currentPair = pairA;
    const harness = await createHarness({
      readEmbeddedRevisionRuntimePair: async () => currentPair,
      sendResidentAdmissionChange: async (
        control,
        _sessionRoot,
        request,
        artifactId,
      ) =>
        await applyLocalAdmission(
          harness,
          pairsByRevision,
          control,
          request,
          artifactId,
        ),
    });
    await harness.operator.install();
    harness.state.systemdMode = 'failed';
    harness.calls.length = 0;

    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
    const targetB = await inspectArtifactBytes(harness.artifactPath);
    currentPair = pairB;
    await expect(
      harness.operator.update({ drain: true }),
    ).resolves.toMatchObject({
      action: 'update',
      requestStatus: 'fulfilled',
      outcome: 'target-active',
      activeArtifactId: targetB.artifactId,
      activeRevisionId: pairB.runtime.revisionId,
      admission: { state: 'OPEN' },
    });
    expect(
      harness.calls.some(
        (/** @type {{args:string[]}} */ call) =>
          call.args[1] === 'reset-failed',
      ),
    ).toBe(true);

    // Uninstall the pinned service B, then drain directly from C.
    await expect(harness.operator.uninstall()).resolves.toMatchObject({
      outcome: 'uninstalled',
    });
    await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v3');
    const targetC = await inspectArtifactBytes(harness.artifactPath);
    currentPair = pairC;
    await expect(harness.operator.install()).rejects.toThrow(
      /Admission is pinned/,
    );
    await expect(
      harness.operator.update({ drain: true }),
    ).resolves.toMatchObject({
      action: 'update',
      requestStatus: 'fulfilled',
      outcome: 'target-active',
      activeArtifactId: targetC.artifactId,
      activeRevisionId: pairC.runtime.revisionId,
      rollbackArtifactId: targetB.artifactId,
      admission: { state: 'OPEN' },
    });
  });
});

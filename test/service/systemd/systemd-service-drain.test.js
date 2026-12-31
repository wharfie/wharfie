/* eslint-env jest */
/* eslint-disable jsdoc/require-jsdoc */
import { afterEach, expect, it, jest } from '@jest/globals';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import createVanillaDB from '../../../src/core/lib/db/adapters/vanilla.js';
import {
  createCoordinatorAuthority,
  createCoordinatorAuthorityToken,
} from '../../../src/core/lib/db/tables/coordinator-authority.js';
import { createCoordinatorQuiescenceBarrier } from '../../../src/core/lib/db/tables/coordinator-quiescence-barrier.js';
import { createExecutionLedger } from '../../../src/core/lib/db/tables/execution-ledger.js';
import {
  createLedgerServiceId,
  createLedgerServiceOwnership,
  createLedgerServiceSessionId,
} from '../../../src/core/lib/db/tables/ledger-service-lifecycle.js';
import { createLocalApplicationActivation } from '../../../src/core/lib/db/tables/local-application-activation.js';
import { nextDrainId } from '../../../src/core/runtime/services/systemd-drain-fence.js';
import {
  createScheduleControl,
  scheduleCursorFence,
} from '../../../src/core/lib/db/tables/schedule-control.js';
import {
  admissionRequestId,
  localPause,
  selectedLocalRevision,
} from '../../../src/core/lib/ledger/local-admission.js';
import { createWorkflowRunId } from '../../../src/core/lib/ledger/workflow-execution-contract.js';
import { createLocalExecutionPayloadStore } from '../../../src/core/lib/payload-store/local.js';
import {
  ACTIVITY_PROTOCOL_NAME,
  ACTIVITY_PROTOCOL_VERSION,
  ActivityProtocolTranscriptValidator,
} from '../../../src/core/runtime/activity-protocol.js';
import {
  createApplicationRevision,
  DEPENDENCY_LOCK_INPUT_FORMAT,
  RUNTIME_INPUT_FORMAT,
  SOURCE_TREE_INPUT_FORMAT,
} from '../../../src/core/runtime/application-revision.js';
import { createLocalWriterFence } from '../../../src/core/runtime/local-writer-fence.js';
import {
  withExecutionLedgerCoordinatorAuthority,
  withLocalLedgerServiceMutationOwnership,
} from '../../../src/core/runtime/operator/execution-ledger-store.js';
import {
  changeLocalAdmission,
  checkLocalWorkerSelection,
} from '../../../src/core/runtime/services/local-admission.js';
import { createLocalApplicationSystemdActivation } from '../../../src/core/runtime/services/local-application-systemd-activation.js';
import { createResidentScheduleObserver } from '../../../src/core/runtime/services/resident-schedule-observer.js';
import {
  ServiceDrainRefusedError,
  drainSystemdService,
} from '../../../src/core/runtime/services/systemd-service-drain.js';
import { deliverWorkflowLedgerSignal } from '../../../src/core/runtime/workflow-ledger-continuation.js';
import { runWorkflowLedgerActivity } from '../../../src/core/runtime/workflow-ledger-run.js';

// Allow for persisted ledger writes across several resident starts on CI.
// The actual drain deadline uses the injected clock below.
jest.setTimeout(30_000);
const appId = 'service-drain';
const minute = 60_000;
const schedule = { appId, scheduleId: 'tick' };
/** @type {Array<() => Promise<void>>} */
const cleanups = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

/** @param {string} label */
function digest(label) {
  return {
    algorithm: 'sha256',
    value: createHash('sha256').update(label).digest('base64url'),
  };
}

/** @param {string} label */
function packaged(label, cron = '* * * * *') {
  const contract = {
    schemaVersion: 4,
    app: { id: appId },
    cli: { entrypoint: { kind: 'node', path: 'cli.js', export: 'main' } },
    activities: {
      work: {
        entrypoint: { kind: 'node', path: 'work.js', export: 'run' },
        uncertainty: { writerGroup: 'output' },
      },
    },
    workflows: {
      job: {
        steps: [
          {
            id: 'work',
            kind: 'activity',
            activity: 'work',
            input: { kind: 'workflow-input' },
          },
        ],
      },
    },
    schedules: {
      tick: {
        workflow: 'job',
        cron,
        input: { private: 'not-in-receipt' },
        missed: 'latest',
        overlap: 'coalesce',
      },
    },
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
  const target = {
    nodeVersion: '24.13.1',
    platform: 'linux',
    architecture: 'x64',
    libc: 'glibc',
  };
  const pair =
    /** @type {import('../../../src/core/resources/builds/lib/revision-runtime-assets.js').EmbeddedRevisionRuntimePair} */ ({
      revision,
      runtime: {
        schemaVersion: 1,
        kind: 'artifactRuntime',
        appId,
        revisionId: revision.revisionId,
        target,
      },
    });
  const release = {
    artifactId: `waf1_${digest(label).value}`,
    revisionId: revision.revisionId,
  };
  return {
    pair,
    release,
    execution: {
      kind: /** @type {const} */ ('embedded'),
      manifest: contract,
      embeddedRevision: pair,
    },
  };
}

// Use real activation, authority, schedule and execution transactions. Only
// the physical systemd driver, time and session transport are in-process.
async function fixture(changed = false, initialTick = true) {
  const a = packaged('source');
  const b = packaged('target', changed ? '5 * * * *' : undefined);
  const root = mkdtempSync(join(tmpdir(), 'service-drain-'));
  const db = createVanillaDB({ path: join(root, 'db') });
  cleanups.push(async () => {
    await db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const control = { db, tableName: 'service-drain' };
  const activation = createLocalApplicationActivation(control);
  const barrier = createCoordinatorQuiescenceBarrier(control);
  const schedules = createScheduleControl(control);
  const ownershipStore = createLedgerServiceOwnership(control);
  const authority = createCoordinatorAuthority(control);
  const ledger = createExecutionLedger({
    ...control,
    payloadStore: createLocalExecutionPayloadStore({
      path: join(root, 'payload'),
      storeId: 'service-drain',
    }),
  });
  let clock = 0;
  /** @type {ReturnType<typeof ledger.bindCoordinatorAuthority>} */
  let writer;
  /** @type {import('../../../src/core/lib/db/tables/coordinator-authority.js').CoordinatorAuthoritySnapshot} */
  let held;
  /** @type {Readonly<Record<string, any>> | undefined} */
  let owner;
  /** @type {ReturnType<typeof createResidentScheduleObserver>} */
  let observer;
  let selected = a;
  /** @type {{failSource: boolean, failTarget: boolean, loseReply: string, replyCode?: string, refusePause: string, beforeOpen: boolean, startMs: number}} */
  const faults = {
    failSource: false,
    failTarget: false,
    loseReply: '',
    refusePause: '',
    beforeOpen: false,
    startMs: 0,
  };
  const reads = {
    listRuns: jest.fn(ledger.listRuns),
    getRun: jest.fn(ledger.getRun),
  };
  const releaseOwner = async () => {
    if (!owner) return;
    const { serviceId, scopeId, principalId, sessionId, generation } = owner;
    await ownershipStore.releaseOwnership({
      serviceId,
      scopeId,
      principalId,
      sessionId,
      generation,
    });
    owner = undefined;
  };
  const stopService = jest.fn(async () => {
    if (!owner) return;
    await authority.release({
      authority: createCoordinatorAuthorityToken(held),
      requestId: `release:${held.coordinatorId}`,
    });
    await releaseOwner();
  });
  const start = async () => {
    if (owner) throw new Error('overlapping writers');
    const { revisionId, artifactId } = selected.release;
    await checkLocalWorkerSelection(ledger, control, { appId, revisionId });
    const sessionId = createLedgerServiceSessionId();
    const serviceId = createLedgerServiceId({ appId });
    owner = (
      await ownershipStore.claimOwnership({
        serviceId,
        appId,
        scopeId: 'test',
        principalId: 'local',
        sessionId,
        ownerKind: 'resident',
        // A killed resident leaves its ownership record behind.
        expected: await ownershipStore.getOwnership({ serviceId }),
        claimedAt: 10,
      })
    ).ownership;
    // A resident never takes over an ACTIVE predecessor by itself.
    held = (
      await authority
        .acquire({
          appId,
          coordinatorId: sessionId,
          requestId: `acquire:${sessionId}`,
        })
        .catch(async (error) => {
          await releaseOwner();
          throw error;
        })
    ).authority;
    writer = ledger.bindCoordinatorAuthority(held);
    observer = createResidentScheduleObserver({
      ledger: writer,
      ownership: owner,
      controlContext: control,
      execution: selected.execution,
      artifactId,
    });
    await observer.observe({ observedAt: 2 * minute });
  };
  const driver = {
    stageRelease: async () => {},
    verifyRelease: async () => {},
    verifyAbsent: async () => {},
    stopService,
    proveServiceInactive: async () => expect(owner).toBeUndefined(),
    selectRelease: async (
      { current } = /** @type {Record<string, any>} */ ({}),
    ) => {
      selected = current.artifactId === b.release.artifactId ? b : a;
    },
    verifySelection: async (
      { current } = /** @type {Record<string, any>} */ ({}),
    ) => expect(selected.release).toEqual(current),
    activateRelease: async () => {
      clock += faults.startMs;
      if (selected === b ? faults.failTarget : faults.failSource)
        return { status: 'failed' };
      if (!owner) await start();
      return { status: 'healthy' };
    },
    verifyActiveRelease: async (
      { release } = /** @type {Record<string, any>} */ ({}),
    ) => {
      expect(owner).toBeDefined();
      expect(selected.release).toEqual(release);
    },
  };
  const coordinator = createLocalApplicationSystemdActivation({
    activation,
    ledger,
    ...driver,
    acquireOperationLock: async () => async () => {},
  });
  const tick = async (n = 3) =>
    await observer.observe({ observedAt: n * minute });
  await coordinator.install({ appId, target: a.release });
  if (initialTick) await tick(2);
  stopService.mockClear();
  /** @param {import('../../../src/core/lib/ledger/local-admission.js').AdmissionChange} request */
  async function change(request) {
    if (!owner) throw new Error('no resident');
    if (faults.beforeOpen && request.action !== 'pause')
      throw new Error('crash before reopen');
    if (faults.refusePause && request.action === 'pause')
      throw Object.assign(new Error('no admission change'), {
        code: faults.refusePause,
      });
    const receipt = await changeLocalAdmission({
      ledger: writer,
      ownership: owner,
      execution: selected.execution,
      artifactId: selected.release.artifactId,
      controlContext: control,
      now: () => 4 * minute + clock,
      request,
      requestId: admissionRequestId(request),
    });
    if (faults.loseReply === request.action)
      throw Object.assign(new Error('lost admission response'), {
        code: faults.replyCode,
      });
    return receipt;
  }
  /** @param {typeof b} [target] @param {boolean} [recover] @param {() => Promise<void>} [onWait] @param {string} [fromArtifactId] @param {import('../../../src/core/runtime/services/systemd-drain-fence.js').DrainGuard} [drainGuard] */
  const run = (
    target = b,
    recover = false,
    onWait = async () => {},
    fromArtifactId,
    drainGuard,
  ) =>
    drainSystemdService({
      runtime: {
        activation,
        ledger: reads,
        driver,
        coordinator,
        control,
        suspendControl: async () => {},
      },
      pair: target.pair,
      sessionRoot: root,
      target: target.release,
      recover,
      fromArtifactId,
      drainGuard,
      timeoutMs: 3,
      pollIntervalMs: 1,
      now: () => clock,
      wait: async (ms) => {
        clock += ms;
        await onWait();
      },
      send: async (_control, _session, request, artifactId) => {
        expect(artifactId).toBe(selected.release.artifactId);
        return await change(request);
      },
    });
  /** @param {string} key */
  const signalWait = async (key) =>
    await writer.createWorkflowRun({
      appId,
      revisionId: selected.release.revisionId,
      runId: createWorkflowRunId({ appId, idempotencyKey: key }),
      workflowId: 'approval',
      definition: { steps: [{ id: 'resume', kind: 'signal' }] },
      input: {},
      callerMetadata: {},
      transitionId: key,
      actor: { kind: 'operator', id: 'test' },
    });
  const activity = async (fail = false) => {
    const {
      items: [{ runId }],
    } = await ledger.listRuns({ appId });
    const ready = await writer.rebuildRun(runId);
    if (!ready?.workflowCursor) throw new Error('no cursor');
    const { continuationId, version, stepId, stepIndex, planId } =
      ready.workflowCursor;
    const { invocationId, generation, activityId } = ready.invocations[0];
    return await runWorkflowLedgerActivity({
      ledger: writer,
      appId,
      revisionId: a.release.revisionId,
      runId,
      workflowId: 'job',
      planId,
      invocationId,
      generation,
      activityId,
      cursor: { continuationId, version, stepId, stepIndex },
      async executeAttempt(start) {
        if (fail) throw new Error('unknown result');
        const transcript = new ActivityProtocolTranscriptValidator();
        const accepted = transcript.acceptHostFrame(start);
        const terminal = transcript.acceptComponentFrame({
          protocol: ACTIVITY_PROTOCOL_NAME,
          protocolVersion: ACTIVITY_PROTOCOL_VERSION,
          type: 'completed',
          attemptId: accepted.attemptId,
          sequence: 1,
          result: {},
        });
        return {
          status: terminal.type,
          start: accepted,
          terminal,
          frames: [accepted, terminal],
          transcript: transcript.snapshot(),
        };
      },
    });
  };
  return {
    db,
    context: {
      ...control,
      adapterName: /** @type {const} */ ('lmdb'),
      readOnly: false,
      controlPath: root,
      sessionPath: root,
    },
    selected: () => selected.release,
    a,
    b,
    run,
    change,
    signalWait,
    activity,
    tick,
    stopService,
    faults,
    advance: (/** @type {number} */ ms) => {
      clock += ms;
    },
    reads,
    ledger,
    coordinator,
    activation,
    barrier,
    schedules,
    authority,
    takeover: async (/** @type {typeof held | null} */ predecessor) => {
      const replacement = await authority.takeover({
        appId,
        coordinatorId: 'operator',
        requestId: 'operator-takeover',
        observedAuthority: predecessor,
        confirmAuthorityReplacement: true,
      });
      await authority.release({
        authority: createCoordinatorAuthorityToken(replacement.authority),
        requestId: 'operator-release',
      });
    },
    writer: () => writer,
    restart: async () => {
      await stopService();
      await start();
    },
    // SIGKILL: no authority or ownership release, and no graceful stop.
    kill: () => {
      owner = undefined;
    },
  };
}

it.each(['initial', 'retry', 'stop'])(
  'keeps the exact closed drain recoverable when A dies after its last work (%s)',
  async (window) => {
    const h = await fixture();
    const { run } = await h.signalWait('accepted');
    const predecessor = await h.authority.get({ appId });
    const finish = async () => {
      await deliverWorkflowLedgerSignal({
        ledger: h.writer(),
        appId,
        runId: run.runId,
        signalId: 'resume',
        deliveryId: 'yes',
        payload: {},
      });
      if (window === 'stop')
        h.stopService.mockImplementationOnce(async () => h.kill());
      else h.kill();
    };
    if (window !== 'initial') {
      await expect(h.run()).resolves.toMatchObject({ reason: 'drain-timeout' });
      await finish();
    }
    await expect(h.run(h.b, window !== 'initial', finish)).rejects.toThrow(
      /still holds coordinator authority/,
    );
    const activation = await h.activation.get({ appId });
    expect(activation).toMatchObject({
      phase: 'QUIESCING',
      selected: h.a.release,
      desired: h.b.release,
    });
    const barrier = await h.barrier.get({ appId });
    expect(localPause(barrier)?.drain?.transitionId).toBe(
      activation?.transition.transitionId,
    );
    await expect(h.run(h.b, true)).rejects.toThrow(
      /still holds coordinator authority/,
    );
    expect(await h.activation.get({ appId })).toEqual(activation);
    expect(await h.barrier.get({ appId })).toEqual(barrier);
    await h.takeover(predecessor);
    await expect(h.run(h.b, true)).resolves.toMatchObject({
      requestStatus: 'fulfilled',
      settledOutcome: 'target-active',
      activation: {
        selected: h.b.release,
        lastTransition: { transitionId: activation?.transition.transitionId },
      },
    });
  },
);

it('fences a new acquisition between the authority read and the quiescence transaction', async () => {
  const h = await fixture();
  const commit = h.db.transactionWrite.bind(h.db);
  let injected = false;
  jest.spyOn(h.db, 'transactionWrite').mockImplementation(async (request) => {
    if (
      !injected &&
      request.putRequests?.some((put) => put.record.phase === 'QUIESCENT')
    ) {
      injected = true;
      await h.authority.acquire({
        appId,
        coordinatorId: 'racing-owner',
        requestId: 'race-acquire',
      });
    }
    return await commit(request);
  });
  await expect(h.run()).rejects.toThrow(/concurrent activation/);
  expect(injected).toBe(true);
  const retained = await h.authority.get({ appId });
  expect(retained?.coordinatorId).toBe('racing-owner');
  expect(await h.activation.get({ appId })).toMatchObject({
    phase: 'QUIESCING',
    selected: h.a.release,
  });
  await h.takeover(retained);
  await expect(h.run(h.b, true)).resolves.toMatchObject({
    settledOutcome: 'target-active',
  });
});

it('closes manual ownership and coordinator admission across QUIESCENT and resumed selection', async () => {
  const h = await fixture();
  const commit = h.db.transactionWrite.bind(h.db);
  let interrupted = false;
  jest.spyOn(h.db, 'transactionWrite').mockImplementation(async (request) => {
    const result = await commit(request);
    if (
      !interrupted &&
      request.putRequests?.some((p) => p.record.phase === 'QUIESCENT')
    ) {
      interrupted = true;
      throw new Error('crash after QUIESCENT');
    }
    return result;
  });
  await expect(h.run()).rejects.toThrow(/crash after QUIESCENT/);
  const current = await h.activation.get({ appId });
  expect(current?.phase).toBe('QUIESCENT');
  const handler = jest.fn(async () => {});
  await expect(
    withLocalLedgerServiceMutationOwnership({
      appId,
      context: h.context,
      handler,
    }),
  ).rejects.toThrow(/writer acquisition/);
  await expect(
    withExecutionLedgerCoordinatorAuthority({
      appId,
      coordinatorId: 'delayed-manual',
      context: h.context,
      ledger: h.ledger,
      handler,
    }),
  ).rejects.toThrow(/writer acquisition/);
  expect(handler).not.toHaveBeenCalled();
  // Simulate a previously deployed owner that bypassed the new admission
  // checks and died with ACTIVE authority after committing QUIESCENT.
  const { authority } = await h.authority.acquire({
    appId,
    coordinatorId: 'legacy-writer',
    requestId: 'legacy-acquire',
  });
  await expect(h.run(h.b, true)).rejects.toThrow(
    /still holds coordinator authority/,
  );
  expect(h.selected()).toEqual(h.a.release);
  expect(await h.activation.get({ appId })).toEqual(current);
  expect(await h.authority.get({ appId })).toEqual(authority);
  await h.takeover(authority);
  await expect(h.run(h.b, true)).resolves.toMatchObject({
    settledOutcome: 'target-active',
  });
});

it('refuses both a delayed A resident and manual work while B is activating', async () => {
  const h = await fixture();
  const commit = h.db.transactionWrite.bind(h.db);
  const handler = jest.fn(async () => {});
  const acquire = {
    appId,
    coordinatorId: 'late',
    ledger: h.ledger,
    context: h.context,
    handler,
  };
  let checked = false;
  jest.spyOn(h.db, 'transactionWrite').mockImplementation(async (request) => {
    const result = await commit(request);
    if (request.putRequests?.some((p) => p.record.phase === 'ACTIVATING')) {
      checked = true;
      const before = await h.authority.get({ appId });
      await expect(
        withExecutionLedgerCoordinatorAuthority(acquire),
      ).rejects.toThrow(/writer acquisition/);
      await expect(
        withExecutionLedgerCoordinatorAuthority({
          ...acquire,
          residentRelease: h.a.release,
        }),
      ).rejects.toThrow(/service-start/);
      expect(await h.authority.get({ appId })).toEqual(before);
    }
    return result;
  });
  await expect(h.run()).resolves.toMatchObject({
    settledOutcome: 'target-active',
  });
  expect(checked).toBe(true);
  expect(handler).not.toHaveBeenCalled();
});

it('blocks a delayed local acquire at commit even if it started before the stop barrier', async () => {
  const h = await fixture();
  const commit = h.db.transactionWrite.bind(h.db);
  const handler = jest.fn(async () => {});
  let raced = false;
  jest.spyOn(h.db, 'transactionWrite').mockImplementation(async (request) => {
    if (
      !raced &&
      request.putRequests?.some((p) => p.record.phase === 'QUIESCENT')
    ) {
      raced = true;
      const before = await h.authority.get({ appId });
      jest
        .spyOn(h.db, 'transactionWrite')
        .mockImplementationOnce(async (pending) => {
          await commit(request);
          return await commit(pending);
        });
      await expect(
        withExecutionLedgerCoordinatorAuthority({
          appId,
          coordinatorId: 'delayed-manual',
          context: h.context,
          ledger: h.ledger,
          handler,
        }),
      ).rejects.toThrow(/predecessor race/);
      expect(await h.authority.get({ appId })).toEqual(before);
      throw new Error('interrupted at barrier');
    }
    return await commit(request);
  });
  await expect(h.run()).rejects.toThrow(/interrupted at barrier/);
  expect(handler).not.toHaveBeenCalled();
  expect(h.selected()).toEqual(h.a.release);
  await expect(h.run(h.b, true)).resolves.toMatchObject({
    settledOutcome: 'target-active',
  });
});

it('activates uninitialized schedule cursors on a first drain immediately after install, while keeping missing cursors fatal once pinned', async () => {
  const h = await fixture(false, false);
  expect(await h.schedules.getCursor(schedule)).toBeNull();
  const switched = await h.run();
  expect(switched).toMatchObject({
    requestStatus: 'fulfilled',
    activation: { selected: h.b.release, rollbackCandidate: h.a.release },
  });
  const cursor = await h.schedules.getCursor(schedule);
  expect(cursor).toMatchObject({
    revisionId: h.b.release.revisionId,
    horizon: 4 * minute,
  });
  await expect(h.tick(5)).resolves.toMatchObject({ admitted: 1 });
  // Once local admission has pinned a revision, a missing cursor must remain
  // fail-closed rather than silently recreated at the current minute.
  const latest = await h.schedules.getCursor(schedule);
  if (!latest) throw new Error('Expected pinned schedule cursor.');
  const fence = scheduleCursorFence(latest);
  await h.db.remove({
    tableName: 'service-drain',
    keyName: fence.keyName,
    keyValue: fence.keyValue,
    sortKeyName: fence.sortKeyName,
    sortKeyValue: fence.sortKeyValue,
  });
  expect(await h.schedules.getCursor(schedule)).toBeNull();
  await expect(h.run(h.a)).rejects.toThrow(/unverified schedule/);
  expect(await h.schedules.getCursor(schedule)).toBeNull();
});

it('finishes accepted work on A, holds the horizon across restart and admits the missed window once on B', async () => {
  const h = await fixture();
  await h.tick();
  const result = await h.run(h.b, false, async () => {
    expect(h.stopService).not.toHaveBeenCalled();
    await expect(h.signalWait('new')).rejects.toThrow(/closed/i);
    await expect(h.tick(4)).resolves.toMatchObject({
      admitted: 0,
      advanced: 0,
    });
    await h.restart();
    await expect(h.activity()).resolves.toMatchObject({
      run: { status: 'COMPLETED', revisionId: h.a.release.revisionId },
    });
  });
  expect(result).toMatchObject({
    requestStatus: 'fulfilled',
    activation: { selected: h.b.release, rollbackCandidate: h.a.release },
  });
  expect(await h.schedules.getCursor(schedule)).toMatchObject({
    revisionId: h.b.release.revisionId,
    horizon: 3 * minute,
  });
  await h.restart();
  expect(await h.tick(7)).toMatchObject({ admitted: 1 });
  expect(await h.tick(7)).toMatchObject({ admitted: 0 });
  expect((await h.ledger.listRuns({ appId })).items).toHaveLength(2);
});

it('follows the known blockers instead of rescanning all history on each poll', async () => {
  const h = await fixture();
  await h.signalWait('accepted');
  await expect(h.run()).resolves.toMatchObject({
    reason: 'drain-timeout',
    quiescence: { blockerCount: 1 },
  });
  // One scan finds the work and one supplies the exact report at the deadline.
  expect(h.reads.getRun).toHaveBeenCalledTimes(3);
  expect(h.reads.listRuns).toHaveBeenCalledTimes(2);
});

it.each(/** @type {const} */ (['listRuns', 'getRun']))(
  'keeps draining when the resident that serves %s goes away',
  async (read) => {
    const h = await fixture();
    await h.tick();
    h.reads[read].mockRejectedValueOnce(
      Object.assign(new Error('lost host'), { code: 'local-store-host-read' }),
    );
    let finished = false;
    await expect(
      h.run(h.b, false, async () => {
        if (finished) return;
        finished = true;
        await h.restart();
        if (read === 'listRuns') await h.activity();
      }),
    ).resolves.toMatchObject(
      read === 'listRuns'
        ? { requestStatus: 'fulfilled', settledOutcome: 'target-active' }
        : { requestStatus: 'pending', reason: 'drain-timeout' },
    );
  },
);

it('does not hide a read failure other than a lost resident', async () => {
  const h = await fixture();
  await h.signalWait('accepted');
  h.reads.getRun.mockRejectedValueOnce(new Error('invalid projection'));
  await expect(h.run()).rejects.toThrow(/invalid projection/);
  expect((await h.barrier.get({ appId }))?.state).toBe('CLOSED');
});

it('retains a signal wait behind the durable close and resumes after delivery', async () => {
  const h = await fixture();
  const wait = await h.signalWait('accepted');
  const pending = await h.run();
  expect(pending).toMatchObject({
    requestStatus: 'pending',
    reason: 'drain-timeout',
    quiescence: { blockerCount: 1 },
  });
  expect(h.stopService).not.toHaveBeenCalled();
  expect(await h.activation.get({ appId })).toMatchObject({
    phase: 'QUIESCING',
    selected: h.a.release,
  });
  await expect(h.signalWait('accepted')).resolves.toMatchObject({
    applied: false,
    run: { runId: wait.run.runId },
  });
  await expect(h.run(packaged('third'))).rejects.toThrow(/exact target/);
  await expect(h.run(h.a)).rejects.toThrow(/exact target/);
  await expect(
    h.change({
      action: 'resume',
      appId,
      revisionId: h.a.release.revisionId,
      expectedVersion: 1,
    }),
  ).rejects.toThrow(/managed update/);
  await deliverWorkflowLedgerSignal({
    ledger: h.writer(),
    appId,
    runId: wait.run.runId,
    signalId: 'resume',
    deliveryId: 'yes',
    payload: {},
  });
  await expect(h.run(h.b, true)).resolves.toMatchObject({
    settledOutcome: 'target-active',
  });
});

it('gives accepted work its whole wait when a retry has to start A slowly', async () => {
  const h = await fixture();
  await h.signalWait('accepted');
  await expect(h.run()).resolves.toMatchObject({ reason: 'drain-timeout' });
  // Starting a stopped A takes longer than the whole wait.
  await h.stopService();
  h.faults.startMs = 5;
  const onSlowStart = jest.fn(async () => {});
  await expect(h.run(h.b, false, onSlowStart)).resolves.toMatchObject({
    requestStatus: 'pending',
    reason: 'drain-timeout',
    quiescence: { blockerCount: 1 },
  });
  expect(onSlowStart).toHaveBeenCalledTimes(3);
  // A fast retry when A is already running still gets only its own wait.
  h.faults.startMs = 0;
  const onFastRetry = jest.fn(async () => {});
  await expect(h.run(h.b, false, onFastRetry)).resolves.toMatchObject({
    requestStatus: 'pending',
    reason: 'drain-timeout',
    quiescence: { blockerCount: 1 },
  });
  expect(onFastRetry).toHaveBeenCalledTimes(3);
});

it.each(/** @type {const} */ (['abandon', 'continue']))(
  'lets the operator %s a drain after an inspected takeover of its killed source, and not before',
  async (choice) => {
    const h = await fixture();
    const { run } = await h.signalWait('accepted');
    const drainFrom = (/** @type {typeof h.a} */ release) =>
      h.run(
        release,
        false,
        undefined,
        (release === h.a ? h.b : h.a).release.artifactId,
      );
    const signal = async (/** @type {ReturnType<typeof h.writer>} */ writer) =>
      await deliverWorkflowLedgerSignal({
        ledger: writer,
        appId,
        runId: run.runId,
        signalId: 'resume',
        deliveryId: 'yes',
        payload: {},
      });
    await expect(drainFrom(h.b)).resolves.toMatchObject({
      reason: 'drain-timeout',
    });
    const activation = await h.activation.get({ appId });
    const closed = await h.barrier.get({ appId });
    const cursor = await h.schedules.getCursor(schedule);
    if (!cursor) throw new Error('Missing source schedule');
    const killedWriter = h.writer();
    h.kill();

    // The timeout authorized nothing. Neither release can start A, and a
    // failed attempt leaves the drain and the dead authority as they were.
    const predecessor = await h.authority.get({ appId });
    for (const attempt of [
      () => drainFrom(h.a),
      () => h.run(h.a, true),
      () => drainFrom(h.b),
      () => h.run(h.b, true),
    ]) {
      await expect(attempt()).rejects.toThrow(/explicitly taken over/);
    }
    expect(await h.authority.get({ appId })).toEqual(predecessor);

    await h.takeover(predecessor);
    // Takeover replaces the dead writer only. The drain is still pending.
    expect(await h.activation.get({ appId })).toEqual(activation);
    expect(await h.barrier.get({ appId })).toEqual(closed);
    expect(await h.schedules.getCursor(schedule)).toEqual(cursor);
    await expect(signal(killedWriter)).rejects.toThrow();

    if (choice === 'abandon') {
      await expect(drainFrom(h.a)).resolves.toMatchObject({
        requestStatus: 'fulfilled',
        activation: {
          selected: h.a.release,
          lastTransition: { outcome: 'source-retained' },
        },
      });
      expect(selectedLocalRevision(await h.barrier.get({ appId }))).toBe(
        h.a.release.revisionId,
      );
      await expect(h.signalWait('after')).resolves.toMatchObject({
        applied: true,
      });
      await expect(signal(h.writer())).resolves.toMatchObject({
        run: { revisionId: h.a.release.revisionId, status: 'COMPLETED' },
      });
      expect(await h.schedules.getCursor(schedule)).toEqual(cursor);
    } else {
      await expect(drainFrom(h.b)).resolves.toMatchObject({
        requestStatus: 'pending',
        reason: 'drain-timeout',
        quiescence: { blockerCount: 1 },
      });
      expect(h.stopService).not.toHaveBeenCalled();
      await signal(h.writer());
      await expect(drainFrom(h.b)).resolves.toMatchObject({
        requestStatus: 'fulfilled',
        settledOutcome: 'target-active',
        activation: { selected: h.b.release, rollbackCandidate: h.a.release },
      });
      expect(await h.schedules.getCursor(schedule)).toMatchObject({
        revisionId: h.b.release.revisionId,
        horizon: cursor.horizon,
        activationBoundary: cursor.horizon,
        version: cursor.version + 1,
      });
    }
    expect((await h.ledger.getRun(run.runId))?.status).toBe('COMPLETED');
    expect(await h.tick(7)).toMatchObject({ admitted: 1 });
    await h.restart();
    expect(await h.tick(7)).toMatchObject({ admitted: 0 });
  },
);

it('restarts A even when the first scan uses the entire wait, without renewing the wait', async () => {
  const h = await fixture();
  await h.tick();
  await expect(h.run()).resolves.toMatchObject({ reason: 'drain-timeout' });
  await h.stopService();
  h.reads.listRuns.mockImplementationOnce(async (input) => {
    h.advance(3);
    return await h.ledger.listRuns(input);
  });
  const onWait = jest.fn(async () => {});
  await expect(h.run(h.b, true, onWait)).resolves.toMatchObject({
    requestStatus: 'pending',
    reason: 'drain-timeout',
  });
  expect(onWait).not.toHaveBeenCalled();
  await expect(h.tick(4)).resolves.toMatchObject({ admitted: 0 });
  await expect(h.activity()).resolves.toMatchObject({
    run: { status: 'COMPLETED', revisionId: h.a.release.revisionId },
  });
});

it('finishes a settled drain without starting a stopped A', async () => {
  const h = await fixture();
  const { run } = await h.signalWait('accepted');
  await expect(h.run()).resolves.toMatchObject({ reason: 'drain-timeout' });
  await deliverWorkflowLedgerSignal({
    ledger: h.writer(),
    appId,
    runId: run.runId,
    signalId: 'resume',
    deliveryId: 'yes',
    payload: {},
  });
  await h.stopService();
  h.faults.failSource = true;
  await expect(h.run()).resolves.toMatchObject({
    requestStatus: 'fulfilled',
    settledOutcome: 'target-active',
  });
});

it('reports a source that rejects managed drains without changing it', async () => {
  const h = await fixture();
  const before = await h.activation.get({ appId });
  h.faults.refusePause = 'local-owner-command-rejected';
  const refusal = await h.run().catch((/** @type {any} */ error) => error);
  expect(refusal).toBeInstanceOf(ServiceDrainRefusedError);
  expect(refusal).toMatchObject({
    reason: 'source-rejected-drain',
    activation: { phase: 'ACTIVE', selected: h.a.release },
  });
  expect(await h.activation.get({ appId })).toEqual(before);
  expect(await h.barrier.get({ appId })).toBeNull();
  expect(h.stopService).not.toHaveBeenCalled();
  await expect(h.signalWait('still-open')).resolves.toMatchObject({
    applied: true,
  });
});

it.each(['timeout', 'committed'])(
  'does not report a refusal for a %s pause reply',
  async (reply) => {
    const h = await fixture();
    if (reply === 'timeout') {
      h.faults.refusePause = 'local-owner-command-timeout';
    } else {
      h.faults.loseReply = 'pause';
      h.faults.replyCode = 'local-owner-command-rejected';
    }
    const failure = await h.run().catch((/** @type {any} */ error) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(ServiceDrainRefusedError);
  },
);

it.each(['retire-first', 'pause-first', 'manual-resume'])(
  'fences a delayed resident pause against explicit source recovery (%s)',
  async (window) => {
    const h = await fixture();
    const before = await h.activation.get({ appId });
    if (!before) throw new Error('missing active release');
    const source = h.a.release;
    const target = h.b.release;
    const transitionId = nextDrainId(appId, before, source, target);
    const guard = { source, target, transitionId, admissionVersion: 0 };
    const keep = () => h.run(h.a, false, undefined, target.artifactId, guard);
    const pause = () =>
      h.change({
        action: 'pause',
        appId,
        revisionId: source.revisionId,
        expectedVersion: 0,
        drain: { transitionId, target },
      });
    h.faults.refusePause = 'local-owner-command-timeout';
    await expect(
      h.run(h.b, false, undefined, source.artifactId, guard),
    ).rejects.toThrow();
    h.faults.refusePause = '';
    expect(await h.activation.get({ appId })).toEqual(before);
    if (window === 'retire-first') {
      await expect(keep()).resolves.toMatchObject({
        requestStatus: 'fulfilled',
      });
      await expect(pause()).rejects.toThrow();
      expect(await h.barrier.get({ appId })).toBeNull();
    } else {
      if (window === 'pause-first') {
        // Let the timed-out resident request win immediately before the
        // controller's retirement transaction, after its last read.
        const write = h.db.transactionWrite.bind(h.db);
        let raced = false;
        jest
          .spyOn(h.db, 'transactionWrite')
          .mockImplementation(async (request) => {
            if (
              !raced &&
              request.putRequests?.some(
                (p) => p.record.last_transition_id === transitionId,
              )
            ) {
              raced = true;
              await pause();
            }
            return await write(request);
          });
        await expect(keep()).rejects.toThrow(/concurrent activation/);
        expect(raced).toBe(true);
        expect((await h.barrier.get({ appId }))?.state).toBe('CLOSED');
      } else await pause();
      await expect(keep()).resolves.toMatchObject({
        requestStatus: 'fulfilled',
      });
    }
    const retained = await h.activation.get({ appId });
    expect(retained).toMatchObject({
      selected: source,
      lastTransition: { transitionId, outcome: 'source-retained' },
    });
    await expect(keep()).resolves.toMatchObject({ requestStatus: 'fulfilled' });
    if (window === 'manual-resume') {
      const manual = { appId, revisionId: source.revisionId };
      await h.change({ ...manual, action: 'pause', expectedVersion: 2 });
      await expect(keep()).rejects.toMatchObject({
        reason: 'independent-pause',
      });
      await h.change({ ...manual, action: 'resume', expectedVersion: 3 });
      await expect(keep()).resolves.toMatchObject({
        requestStatus: 'fulfilled',
      });
    }
    expect(await h.activation.get({ appId })).toEqual(retained);
    expect(h.stopService).not.toHaveBeenCalled();
  },
);

it.each(['preflight', 'reopened'])(
  'settles only healthy A after a manual pause or resume following %s',
  async (window) => {
    for (const resumed of [false, true]) {
      const h = await fixture();
      const source = h.a.release;
      const target = h.b.release;
      const initial = await h.activation.get({ appId });
      if (!initial) throw new Error('missing selection');
      const transitionId = nextDrainId(appId, initial, source, target);
      const guard = { source, target, transitionId, admissionVersion: 0 };
      const keep = () => h.run(h.a, false, undefined, target.artifactId, guard);
      const forward = () =>
        h.run(h.b, false, undefined, source.artifactId, guard);
      const manual = { appId, revisionId: source.revisionId };
      const delayed = () =>
        h.change({
          ...manual,
          action: 'pause',
          expectedVersion: 0,
          drain: { transitionId, target },
        });
      if (window === 'reopened') {
        await delayed();
        h.faults.loseReply = 'resume';
        await expect(keep()).rejects.toThrow(/lost admission/);
        h.faults.loseReply = '';
      }
      const version = window === 'preflight' ? 0 : 2;
      await h.change({ ...manual, action: 'pause', expectedVersion: version });
      if (resumed)
        await h.change({
          ...manual,
          action: 'resume',
          expectedVersion: version + 1,
        });
      const admission = await h.barrier.get({ appId });
      await expect(forward()).rejects.toMatchObject({
        reason: resumed ? 'admission-changed' : 'independent-pause',
        activation: {
          lastTransition: { transitionId, outcome: 'source-retained' },
        },
      });
      if (resumed)
        await expect(keep()).resolves.toMatchObject({
          requestStatus: 'fulfilled',
        });
      else
        await expect(keep()).rejects.toMatchObject({
          reason: 'independent-pause',
        });
      if (window === 'preflight') await expect(delayed()).rejects.toThrow();
      expect(await h.barrier.get({ appId })).toEqual(admission);
      expect(h.stopService).not.toHaveBeenCalled();
      expect(h.selected()).toEqual(source);
    }
  },
);

it('never claims an independent manual pause, even on a quiescent service', async () => {
  const h = await fixture();
  await h.change({
    action: 'pause',
    appId,
    revisionId: h.a.release.revisionId,
    expectedVersion: 0,
  });
  const before = await h.barrier.get({ appId });
  await expect(h.run()).rejects.toThrow(/independent admission pause/);
  await expect(h.run()).rejects.toMatchObject({ reason: 'independent-pause' });
  expect(await h.barrier.get({ appId })).toEqual(before);
  expect(h.stopService).not.toHaveBeenCalled();
});

it('pins the journal predecessor and lets only its exact pending peer abandon a guest drain', async () => {
  const h = await fixture();
  await h.signalWait('accepted');
  const third = packaged('third').release.artifactId;
  await expect(h.run(h.b, false, undefined, third)).rejects.toThrow(
    /committed release/,
  );
  expect(await h.barrier.get({ appId })).toBeNull();
  await expect(
    h.run(h.b, false, undefined, h.a.release.artifactId),
  ).resolves.toMatchObject({ reason: 'drain-timeout' });
  const stale = localPause(await h.barrier.get({ appId }))?.drain;
  if (!stale) throw new Error('Expected a closed managed generation.');
  await expect(h.run(h.a, false, undefined, third)).rejects.toThrow(
    /exact target/,
  );
  await expect(
    h.run(h.a, false, undefined, h.b.release.artifactId),
  ).resolves.toMatchObject({
    requestStatus: 'fulfilled',
    settledOutcome: 'target-active',
    activation: { selected: h.a.release },
  });
  expect(h.stopService).not.toHaveBeenCalled();
  const opened = await h.barrier.get({ appId });
  expect(selectedLocalRevision(opened)).toBe(h.a.release.revisionId);
  await expect(
    h.change({
      action: 'pause',
      appId,
      revisionId: h.a.release.revisionId,
      expectedVersion: opened?.version ?? 0,
      drain: stale,
    }),
  ).rejects.toThrow(/exact activation generation/);
  expect(await h.barrier.get({ appId })).toEqual(opened);
  expect(await h.activation.get({ appId })).toMatchObject({ phase: 'ACTIVE' });
});

it('retains the managed target through interrupted adoption and a second owner restart', async () => {
  const h = await fixture();
  const write = h.db.transactionWrite.bind(h.db);
  const interrupt = jest
    .spyOn(h.db, 'transactionWrite')
    .mockImplementation(async (params) => {
      if (
        params.putRequests?.some((put) => put.record.last_action === 'reopen')
      ) {
        throw new Error('interrupted after adoption');
      }
      return await write(params);
    });
  await expect(h.run()).rejects.toThrow();
  interrupt.mockRestore();
  expect(await h.barrier.get({ appId })).toMatchObject({
    state: 'CLOSED',
    lastAction: 'adopt',
  });
  await h.restart();
  await expect(h.run(h.a, true)).rejects.toThrow(/exact requested activation/);
  await expect(h.run(h.b, true)).resolves.toMatchObject({
    settledOutcome: 'target-active',
  });
  expect(selectedLocalRevision(await h.barrier.get({ appId }))).toBe(
    h.b.release.revisionId,
  );
});

it('keeps an uncertain writer fenced across takeover and source recovery', async () => {
  const h = await fixture();
  await h.tick();
  const { run } = await h.activity(true);
  const history = await h.ledger.getEvents(run.runId);
  await expect(h.run()).resolves.toMatchObject({
    reason: 'drain-blocked',
    quiescence: { blockers: [{ status: 'BLOCKED' }] },
  });
  h.kill();
  await h.takeover(await h.authority.get({ appId }));
  await expect(h.run(h.b, true)).resolves.toMatchObject({
    reason: 'drain-blocked',
    activation: { selected: h.a.release, phase: 'QUIESCING' },
  });
  expect(await h.barrier.get({ appId })).toMatchObject({ state: 'CLOSED' });
  await expect(h.run(h.a, true)).resolves.toMatchObject({
    settledOutcome: 'source-retained',
  });
  expect(selectedLocalRevision(await h.barrier.get({ appId }))).toBe(
    h.a.release.revisionId,
  );
  const fence = await createLocalWriterFence(h.writer(), {
    appId,
    revisionId: h.a.release.revisionId,
    manifest: h.a.execution.manifest,
  });
  expect(fence?.allows('work')).toBe(false);
  expect((await h.ledger.getRun(run.runId))?.status).toBe('BLOCKED');
  expect(await h.ledger.getEvents(run.runId)).toEqual(history);
  expect(h.stopService).not.toHaveBeenCalled();
});

it('refuses a changed calendar before stopping A or resetting progress', async () => {
  const h = await fixture(true);
  const before = await h.schedules.getCursor(schedule);
  await expect(h.run()).resolves.toMatchObject({
    requestStatus: 'refused',
    reason: 'schedule-reset-required',
  });
  expect(h.stopService).not.toHaveBeenCalled();
  expect(await h.schedules.getCursor(schedule)).toEqual(before);
  expect(await h.tick()).toMatchObject({ admitted: 1 });
});

it('repeats the calendar refusal when the first one stopped before reopening A', async () => {
  const h = await fixture(true);
  const before = await h.schedules.getCursor(schedule);
  h.faults.beforeOpen = true;
  await expect(h.run()).rejects.toThrow(/crash before reopen/);
  expect(await h.barrier.get({ appId })).toMatchObject({ state: 'CLOSED' });
  expect(await h.activation.get({ appId })).toMatchObject({
    phase: 'ACTIVE',
    selected: h.a.release,
  });
  h.faults.beforeOpen = false;
  await expect(h.run()).resolves.toMatchObject({
    requestStatus: 'refused',
    settledOutcome: 'source-retained',
    reason: 'schedule-reset-required',
  });
  expect(h.stopService).not.toHaveBeenCalled();
  expect(selectedLocalRevision(await h.barrier.get({ appId }))).toBe(
    h.a.release.revisionId,
  );
  expect(await h.schedules.getCursor(schedule)).toEqual(before);
  expect(await h.tick()).toMatchObject({ admitted: 1 });
});

it('does not invent a calendar refusal when an unchanged-schedule retention stopped before reopening A', async () => {
  const h = await fixture();
  await h.signalWait('accepted');
  await expect(h.run()).resolves.toMatchObject({ reason: 'drain-timeout' });
  h.faults.beforeOpen = true;
  await expect(h.run(h.a, true)).rejects.toThrow(/crash before reopen/);
  expect(await h.barrier.get({ appId })).toMatchObject({ state: 'CLOSED' });
  expect(await h.activation.get({ appId })).toMatchObject({
    phase: 'ACTIVE',
    selected: h.a.release,
    lastTransition: { outcome: 'source-retained' },
  });
  h.faults.beforeOpen = false;
  await expect(h.run()).resolves.toMatchObject({
    requestStatus: 'refused',
    settledOutcome: 'source-retained',
    reason: null,
  });
  expect(selectedLocalRevision(await h.barrier.get({ appId }))).toBe(
    h.a.release.revisionId,
  );
});

it('switches a changed calendar through an independent pause and an explicit reset', async () => {
  const h = await fixture(true);
  await h.change({
    action: 'pause',
    appId,
    revisionId: h.a.release.revisionId,
    expectedVersion: 0,
  });
  await expect(
    h.coordinator.update({ appId, target: h.b.release }),
  ).resolves.toMatchObject({ requestStatus: 'fulfilled' });
  expect((await h.barrier.get({ appId }))?.state).toBe('CLOSED');
  await h.change({
    action: 'handoff',
    appId,
    revisionId: h.b.release.revisionId,
    expectedVersion: 1,
    fromRevisionId: h.a.release.revisionId,
    resetSchedules: ['tick'],
  });
  expect(selectedLocalRevision(await h.barrier.get({ appId }))).toBe(
    h.b.release.revisionId,
  );
});

it.each(['pause', 'handoff'])(
  'replays a lost %s reply without another activation',
  async (action) => {
    const h = await fixture();
    h.faults.loseReply = action;
    await expect(h.run()).rejects.toThrow(/lost admission/);
    h.faults.loseReply = '';
    await expect(h.run()).resolves.toMatchObject({
      requestStatus: 'fulfilled',
      activation: { selectionGeneration: 2 },
    });
    const version = (await h.barrier.get({ appId }))?.version;
    await h.run();
    expect((await h.barrier.get({ appId }))?.version).toBe(version);
  },
);

it('preserves durable-work refusal reason and quiescence report if activation recovery retains the source', async () => {
  const h = await fixture();
  let calls = 0;
  const listRuns = h.ledger.listRuns.bind(h.ledger);
  const reportSpy = jest
    .spyOn(h.ledger, 'listRuns')
    .mockImplementation(async (input) => {
      calls += 1;
      if (calls === 1) return { items: [] };
      if (calls === 2) {
        return {
          items: [
            {
              runId: 'late-run',
              appId,
              revisionId: h.a.release.revisionId,
              kind: 'workflow',
              status: 'RUNNING',
              version: 1,
              lastSequence: 1,
              createdAt: 1,
              updatedAt: 1,
            },
          ],
        };
      }
      return await listRuns(input);
    });
  try {
    await expect(h.run()).resolves.toMatchObject({
      requestStatus: 'refused',
      settledOutcome: 'source-retained',
      reason: 'durable-work',
      quiescence: { blockerCount: 1, blockers: [{ runId: 'late-run' }] },
      activation: { selected: h.a.release },
    });
    expect(selectedLocalRevision(await h.barrier.get({ appId }))).toBe(
      h.a.release.revisionId,
    );
  } finally {
    reportSpy.mockRestore();
  }
});

it.each([false, true])(
  'reopens only the proven ACTIVE revision after interruption (failed target: %s)',
  async (failed) => {
    const h = await fixture();
    h.faults.failTarget = failed;
    h.faults.beforeOpen = true;
    const initial = await h.activation.get({ appId });
    if (!initial) throw new Error('missing active release');
    const source = h.a.release;
    const target = h.b.release;
    const guard = {
      source,
      target,
      transitionId: nextDrainId(appId, initial, source, target),
      admissionVersion: 0,
    };
    const forward = () =>
      h.run(h.b, false, undefined, source.artifactId, guard);
    await expect(forward()).rejects.toThrow(/crash before reopen/);
    expect((await h.barrier.get({ appId }))?.state).toBe('CLOSED');
    await expect(h.signalWait('too-early')).rejects.toThrow(/closed/i);
    await h.restart();
    h.faults.beforeOpen = false;
    await expect(forward()).resolves.toMatchObject({
      requestStatus: failed ? 'failed' : 'fulfilled',
      settledOutcome: failed ? 'source-restored' : 'target-active',
    });
    // The OPEN proof must survive lost settlement for both the ordinary
    // switch and its longer source-restoration transition.
    const settled = await h.activation.get({ appId });
    await expect(
      failed
        ? h.run(h.a, false, undefined, target.artifactId, guard)
        : forward(),
    ).resolves.toMatchObject({ requestStatus: 'fulfilled' });
    expect(await h.activation.get({ appId })).toEqual(settled);
    expect(selectedLocalRevision(await h.barrier.get({ appId }))).toBe(
      (failed ? h.a : h.b).release.revisionId,
    );
  },
);

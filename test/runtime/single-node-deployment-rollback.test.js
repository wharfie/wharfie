import { beforeAll, describe, expect, it, jest } from '@jest/globals';
import { createPackagedDeploymentCommand } from '../../src/core/resources/builds/actor-system-cli/control_cmds/deployment.js';
import { sha256Base64Url } from '../../src/core/runtime/content-id.js';
import {
  abandonSingleNodeDeploymentReleaseUpdate,
  advanceSingleNodeDeploymentJournal,
  prepareSingleNodeDeploymentReleaseRollback,
  prepareSingleNodeDeploymentReleaseUpdate,
  recordSingleNodeDeploymentActivation,
  settleSingleNodeDeploymentReleaseTransition,
  validateSingleNodeDeploymentJournalSuccessor,
} from '../../src/core/runtime/single-node-deployment-journal.js';
import { createSingleNodeRemoteExecutor } from '../../src/core/runtime/single-node-remote-exec.js';
import { SINGLE_NODE_RUNTIME_ACCOUNT } from '../../src/core/runtime/single-node-runtime-account.js';
import {
  activationEvidence,
  createHealthySingleNodeServiceStatus,
  createProcessOutcome,
  createSingleNodeStatusActiveJournal,
  createSingleNodeStatusAuthorityFixture,
  createSingleNodeStatusUpdateTarget,
} from './fixtures/single-node-status-fixture.js';

const requestId = `wlat_${sha256Base64Url('guest rollback')}`;
const unrelatedId = `wlat_${sha256Base64Url('different generation')}`;
const laterId = `wlat_${sha256Base64Url('later update')}`;
/** @typedef {Record<string, any>} Document */
/** @type {Awaited<ReturnType<typeof createSingleNodeStatusAuthorityFixture>>} */
let fixture;
/** @type {Document} */
let original;
/** @type {Document} */
let upgraded;

beforeAll(async () => {
  fixture = await createSingleNodeStatusAuthorityFixture();
  original = createSingleNodeStatusActiveJournal(fixture);
  const b = createSingleNodeStatusUpdateTarget(fixture, 'release-b');
  upgraded = settleSingleNodeDeploymentReleaseTransition(
    recordSingleNodeDeploymentActivation(
      prepareSingleNodeDeploymentReleaseUpdate(original, b.desired, true),
      activationEvidence({ ...fixture, ...b }),
    ),
  );
});

/**
 * A new packaged controller and SSH executor per command. Only the durable
 * journal and simulated guest survive a lost response.
 * @param {string} [fault]
 */
function setup(fault = '') {
  const state = {
    journal: upgraded,
    activeA: false,
    refused: false,
    paused: false,
    restored: false,
    fault,
    midChangeError: false,
    /** @type {null | {outcome: string, candidate?: Document, crashed?: boolean}} */
    later: null,
    commits: 0,
    mutations: 0,
  };
  const a = upgraded.release.rollback;
  const b = upgraded.release.current;
  const path = a.artifact.remotePath;
  const uid = SINGLE_NODE_RUNTIME_ACCOUNT.uid;
  const unlock = jest.fn(async () => undefined);
  const readIdentity = jest.fn(async () => ({
    ...fixture.sshIdentity,
    ...(state.fault === 'identity'
      ? { publicKeyFingerprint: fixture.hostKeyFingerprint }
      : {}),
  }));
  /** @param {Document} release */
  const ref = (release) => ({
    artifactId: release.artifact.artifactId,
    revisionId: release.desired.artifact.revisionId,
  });
  const admission = () => ({
    state: state.paused ? 'CLOSED' : 'OPEN',
    version: state.paused
      ? 4
      : state.activeA || state.refused || state.restored
        ? 6
        : 3,
    revisionId: ref(state.activeA && !state.paused ? a : b).revisionId,
    drain: state.paused ? { transitionId: requestId, target: ref(a) } : null,
  });
  const status = () => {
    const current = state.activeA ? a : b;
    const previous = state.activeA ? b : a;
    const value = /** @type {Document} */ (
      createHealthySingleNodeServiceStatus({
        ...fixture,
        desired: current.desired,
      })
    );
    value.activation.action = null;
    value.activation.rollback = ref(previous);
    value.installation.previousArtifactId = previous.artifact.artifactId;
    value.installation.previousRevisionId =
      previous.desired.artifact.revisionId;
    value.desiredConvergence.desired = ref(a);
    value.admission = admission();
    if (
      state.fault === 'manual' ||
      (state.activeA && state.fault === 'manual-after')
    )
      value.admission.state = 'CLOSED';
    if (state.fault === 'other-drain') {
      value.admission.state = 'CLOSED';
      value.admission.drain = { transitionId: unrelatedId, target: ref(a) };
    }
    if (state.fault === 'wrong-pin')
      value.admission.revisionId = ref(a).revisionId;
    if (state.fault === 'no-admission') delete value.admission;
    if (state.fault === 'lost-peer' && state.activeA)
      value.activation.rollback = null;
    if (state.fault === 'conflict' || state.fault === 'source-crashed') {
      value.desiredConvergence.disposition = 'conflict';
      value.desiredConvergence.basis = null;
    }
    if (['unstartable', 'source-crashed'].includes(state.fault))
      value.health = 'failed';
    if (state.fault === 'previous')
      value.installation.previousArtifactId = b.artifact.artifactId;
    if (state.fault === 'candidate') value.activation.rollback = ref(b);
    if (state.fault === 'owner') value.wiring.selection = 'conflicting';
    value.activation.lastOutcome = state.restored
      ? 'source-restored'
      : state.refused
        ? 'source-retained'
        : 'target-active';
    value.retainedTransition = {
      last:
        state.activeA || state.refused || state.restored
          ? requestId
          : unrelatedId,
      next:
        state.activeA ||
        state.refused ||
        state.restored ||
        state.fault === 'stale'
          ? unrelatedId
          : requestId,
      pending: null,
    };
    if (state.fault === 'legacy') delete value.retainedTransition;
    if (state.fault === 'foreign' && state.activeA)
      value.retainedTransition.last = unrelatedId;
    if (state.fault === 'mid-change' || state.fault === 'mid-change-stale') {
      value.activation.phase = 'QUIESCING';
      value.activation.action = 'update';
      value.activation.desired = ref(a);
      value.retainedTransition.pending = requestId;
      value.admission =
        state.fault === 'mid-change-stale'
          ? {
              ...admission(),
              revisionId: null,
            }
          : {
              ...admission(),
              state: 'CLOSED',
              drain: { transitionId: requestId, target: ref(a) },
            };
    }
    if (
      value.admission?.state === 'CLOSED' ||
      state.fault === 'mid-change-stale'
    ) {
      value.health = 'degraded';
      value.desiredConvergence.disposition = 'conflict';
      value.desiredConvergence.basis = null;
    }
    if (state.activeA && state.fault === 'unhealthy') value.health = 'degraded';
    if (state.activeA && state.fault.startsWith('disabled')) {
      value.health = 'degraded';
      value.systemd.unitFileState = 'disabled';
      value.persistence.unitEnabled = false;
      value.persistence.bootEnabled = state.fault === 'disabled-conflict';
    }
    if (state.later) {
      const { outcome, candidate, crashed } = state.later;
      value.activation.lastOutcome = outcome;
      value.retainedTransition.last = laterId;
      if (candidate) {
        value.activation.rollback = ref(candidate);
        value.installation.previousArtifactId = candidate.artifact.artifactId;
        value.installation.previousRevisionId =
          candidate.desired.artifact.revisionId;
      }
      if (crashed) {
        value.health = 'degraded';
        value.desiredConvergence.disposition = 'conflict';
        value.desiredConvergence.basis = null;
      }
    }
    if (state.activeA && state.fault === 'stopped') {
      value.health = 'stopped';
      value.systemd.activeState = 'inactive';
      value.systemd.subState = 'dead';
      value.runtime.status = 'STOPPED';
      value.runtime.session = 'absent';
      value.runtime.currentOwner = false;
    }
    if (state.fault === 'stale-session') {
      value.health = 'degraded';
      value.systemd.activeState = 'failed';
      value.systemd.result = 'failed';
      value.runtime.session = 'absent';
      value.runtime.currentOwner = true;
      value.desiredConvergence.disposition = 'conflict';
      value.desiredConvergence.basis = null;
    }
    return value;
  };
  const runRemoteArgv = jest.fn(async (/** @type {Document} */ request) => {
    const { argv } = request;
    const ok = (/** @type {string} */ stdout) =>
      createProcessOutcome({ stdout });
    if (argv[0] === '/usr/bin/cat') {
      return ok(
        JSON.stringify(
          state.fault === 'bootstrap' ? {} : fixture.bootstrapIdentity,
        ),
      );
    }
    if (argv[0] === '/usr/bin/realpath')
      return ok(`${state.fault === 'link' ? '/wrong' : path}\n`);
    if (argv[0] === '/usr/bin/find') {
      if (argv.includes('-mindepth')) {
        if (state.fault === 'missing') return ok('');
        return ok(
          [
            'app-sea',
            'f',
            a.artifact.size,
            '500',
            state.fault === 'uid' ? '0' : uid,
            '1',
            '',
          ].join('\0'),
        );
      }
      return ok(`d:700:${uid}`);
    }
    if (argv[0] === '/usr/bin/sha256sum') {
      const digest = Buffer.from(
        a.artifact.byteDigest.value,
        'base64url',
      ).toString('hex');
      return ok(`${state.fault === 'digest' ? 'corrupt' : digest}  ${path}\n`);
    }
    if (argv[0] === '/usr/bin/test') return ok('');
    if (argv[0] !== path) throw new Error('Unexpected executable');
    if (argv[3] === 'status') return ok(JSON.stringify(status()));
    if (state.later && argv[3] === 'converge') {
      expect(argv[5]).toBe(laterId);
      state.later.crashed = false;
      const previous = state.later.candidate || b;
      return ok(
        JSON.stringify({
          admission: admission(),
          schemaVersion: 1,
          kind: 'wharfie.service.result',
          action: 'converge',
          appId: fixture.desired.intent.appId,
          health: 'healthy',
          requestStatus: 'fulfilled',
          outcome: 'target-active',
          activeArtifactId: a.artifact.artifactId,
          activeRevisionId: a.desired.artifact.revisionId,
          rollbackArtifactId: previous.artifact.artifactId,
          rollbackRevisionId: previous.desired.artifact.revisionId,
        }),
      );
    }
    if (
      argv[3] !== 'converge' ||
      (state.journal.release.transition?.kind !== 'rollback' &&
        !state.journal.release.rollbackRequestId)
    ) {
      throw new Error('Mutation without rollback authority');
    }
    state.mutations++;
    expect(argv[5]).toBe(state.journal.release.rollbackRequestId);
    if (state.fault === 'transport') throw new Error('private SSH diagnostics');
    if (state.fault === 'unstartable' || state.midChangeError) {
      return createProcessOutcome({
        exitCode: 1,
        stdout: JSON.stringify({
          schemaVersion: 1,
          kind: 'wharfie.service.error',
          action: 'converge',
          code: 'systemd-user-service-active-reinstall-recovery-required',
          message: 'private guest diagnostics',
        }),
      });
    }
    state.paused =
      ['target-closed', 'restore-closed'].includes(state.fault) &&
      state.mutations === 1;
    state.refused = ['refused', 'lost-refusal'].includes(state.fault);
    state.restored = ['source-restored', 'restore-closed'].includes(
      state.fault,
    );
    state.activeA = !state.refused && !state.restored;
    if (
      [
        'mid-change',
        'mid-change-stale',
        'stopped',
        'stale-session',
        'disabled',
      ].includes(state.fault)
    )
      state.fault = '';
    if (state.fault.startsWith('lost'))
      return createProcessOutcome({
        exitCode: 255,
        stderr: 'private SSH diagnostics',
      });
    const current = state.activeA ? a : b;
    return createProcessOutcome({
      exitCode: state.activeA ? 0 : 1,
      stdout: JSON.stringify({
        schemaVersion: 1,
        kind: 'wharfie.service.result',
        action: 'converge',
        appId: fixture.desired.intent.appId,
        health: 'healthy',
        admission:
          state.fault === 'bad-receipt'
            ? undefined
            : {
                ...admission(),
                state: 'OPEN',
                drain: null,
                revisionId: ref(current).revisionId,
              },
        requestStatus: state.activeA
          ? 'fulfilled'
          : state.restored
            ? 'failed'
            : 'refused',
        outcome: state.activeA
          ? 'target-active'
          : state.restored
            ? 'source-restored'
            : 'source-retained',
        activeArtifactId: current.artifact.artifactId,
        activeRevisionId: current.desired.artifact.revisionId,
        rollbackArtifactId: (state.activeA ? b : a).artifact.artifactId,
        rollbackRevisionId: (state.activeA ? b : a).desired.artifact.revisionId,
      }),
    });
  });
  /** @param {string} operation */
  async function invoke(operation) {
    const output = { json: jest.fn(), failure: jest.fn() };
    const processRef = { exitCode: 0 };
    const executor = createSingleNodeRemoteExecutor({
      readIdentity,
      readHostKey: async () =>
        state.fault === 'pin'
          ? {
              ...upgraded.sshHost,
              fingerprint: fixture.sshIdentity.publicKeyFingerprint,
            }
          : upgraded.sshHost,
      createTransport: () => ({ runRemoteArgv }),
    });
    const command = createPackagedDeploymentCommand({
      readRevisionRuntimePair: jest.fn(
        async () =>
          /** @type {any} */ ({
            runtime: {
              appId:
                state.fault === 'app'
                  ? 'wrong-app'
                  : fixture.desired.intent.appId,
            },
            revision: { revisionId: b.desired.artifact.revisionId },
          }),
      ),
      readDeploymentPayload: async () => {
        throw new Error('must not open the controller payload');
      },
      acquireOperationLock: async () => {
        if (state.fault === 'race') state.journal = original;
        return unlock;
      },
      createJournalStore: () => ({
        read: () => JSON.parse(JSON.stringify(state.journal)),
        commit: (/** @type {Document} */ request) => {
          expect(request.expectedJournalId).toBe(state.journal.journalId);
          expect(request.expectedGeneration).toBe(state.journal.generation);
          state.journal = validateSingleNodeDeploymentJournalSuccessor(
            state.journal,
            request.next,
          );
          state.commits++;
          if (state.fault === `commit-${state.commits}`)
            throw new Error('lost commit response');
          return state.journal;
        },
      }),
      prepareRemoteRollback: executor.prepareRollback,
      processRef,
      output,
    });
    await command.parseAsync(
      [
        operation,
        '--deployment-instance',
        upgraded.deploymentInstanceId,
        '--data-root',
        '/private/controller',
        '--json',
      ],
      { from: 'user' },
    );
    return {
      exit: processRef.exitCode,
      receipt: output.json.mock.calls[0]?.[0],
      failure: output.failure.mock.calls[0]?.[0],
    };
  }
  return { state, invoke, unlock, readIdentity, runRemoteArgv, a, b };
}

describe('journal-backed deployment rollback', () => {
  it('uses only the verified retained wrapper, then replays without reversing', async () => {
    const { state, invoke, unlock, runRemoteArgv, a, b } = setup();
    const result = await invoke('rollback');
    expect(result).toMatchObject({
      exit: 0,
      receipt: {
        kind: 'wharfie.deployment.rollback',
        provider: 'hetzner',
        status: 'active',
        artifactId: a.artifact.artifactId,
        priorArtifactId: b.artifact.artifactId,
        requestId,
        replayed: false,
      },
    });
    expect(state.journal.release).toEqual({
      current: a,
      rollback: b,
      rollbackRequestId: requestId,
      transition: null,
    });
    expect(
      runRemoteArgv.mock.calls.map(([request]) => request.argv[0]),
    ).toEqual([
      '/usr/bin/cat',
      '/usr/bin/realpath',
      '/usr/bin/find',
      '/usr/bin/find',
      '/usr/bin/sha256sum',
      '/usr/bin/test',
      a.artifact.remotePath,
      a.artifact.remotePath,
      a.artifact.remotePath,
    ]);
    expect(runRemoteArgv.mock.calls.at(-2)?.[0].argv).toEqual([
      a.artifact.remotePath,
      'wharfie',
      'service',
      'converge',
      '--retained-transition',
      requestId,
      '--json',
    ]);
    const settled = state.journal;
    await expect(invoke('rollback')).resolves.toMatchObject({
      exit: 0,
      receipt: { .../** @type {Document} */ (result.receipt), replayed: true },
    });
    await expect(invoke('recover')).resolves.toMatchObject({
      exit: 0,
      receipt: { action: 'repair', requestId },
    });
    expect(state.journal).toBe(settled);
    expect(state.mutations).toBe(1);
    expect(unlock).toHaveBeenCalledTimes(3);
    const forward = prepareSingleNodeDeploymentReleaseUpdate(
      settled,
      b.desired,
    );
    const updated = settleSingleNodeDeploymentReleaseTransition(
      recordSingleNodeDeploymentActivation(forward, b.activation),
    );
    expect(
      prepareSingleNodeDeploymentReleaseRollback(updated, unrelatedId).release
        .rollbackRequestId,
    ).toBe(unrelatedId);
  });

  it.each([
    'commit-1',
    'transport',
    'lost',
    'unhealthy',
    'foreign',
    'manual-after',
    'bad-receipt',
    'lost-peer',
    'commit-2',
    'commit-3',
  ])(
    'recovers %s with a fresh controller and the same request',
    async (fault) => {
      const { state, invoke, a, b } = setup(fault);
      const failure = await invoke('rollback');
      expect(failure.exit).toBe(1);
      expect(failure.receipt).toBeUndefined();
      expect(String(failure.failure)).not.toContain('private SSH');
      expect(state.journal.release.rollbackRequestId).toBe(requestId);
      if (fault !== 'commit-3') {
        expect(state.journal.release.current).toEqual(b);
        expect(state.journal.release.transition.target.desired).toEqual(
          a.desired,
        );
        expect(() =>
          prepareSingleNodeDeploymentReleaseUpdate(state.journal, a.desired),
        ).toThrow(/rollback is pending/);
        await expect(invoke('rollback')).resolves.toMatchObject({ exit: 1 });
      }
      state.fault = '';
      await expect(invoke('recover')).resolves.toMatchObject({
        exit: 0,
        receipt: {
          action: fault === 'commit-3' ? 'repair' : 'rollback',
          requestId,
          artifactId: a.artifact.artifactId,
        },
      });
      expect(state.journal.release.current).toEqual(a);
      expect(state.journal.release.transition).toBeNull();
      expect(state.commits).toBe(3);
      expect(state.mutations).toBe(fault === 'transport' ? 2 : 1);
    },
  );

  it('resumes only the exact pending guest generation', async () => {
    const { state, invoke } = setup('stale');
    state.journal = prepareSingleNodeDeploymentReleaseRollback(
      upgraded,
      requestId,
    );
    await expect(invoke('recover')).resolves.toMatchObject({ exit: 1 });
    expect(state.mutations).toBe(0);
    state.fault = 'mid-change';
    await expect(invoke('recover')).resolves.toMatchObject({
      exit: 0,
      receipt: { requestId },
    });
    expect(state.mutations).toBe(1);
  });

  it.each(['target-closed', 'restore-closed'])(
    'does not settle %s until recovery proves the same handoff reopened',
    async (fault) => {
      const { state, invoke, a, b } = setup(fault);
      await expect(invoke('rollback')).resolves.toMatchObject({ exit: 1 });
      expect(state.paused).toBe(true);
      expect(state.journal.release).toMatchObject({
        current: b,
        rollback: a,
        transition: { kind: 'rollback', target: { activation: null } },
        rollbackRequestId: requestId,
      });
      state.fault = 'other-drain';
      await expect(invoke('recover')).resolves.toMatchObject({ exit: 1 });
      expect(state.mutations).toBe(1);
      state.fault = fault;
      const restored = fault === 'restore-closed';
      await expect(invoke('recover')).resolves.toMatchObject({
        exit: restored ? 1 : 0,
      });
      expect(state.paused).toBe(false);
      expect(state.mutations).toBe(2);
      expect(state.journal.release.transition).toBeNull();
      if (restored) {
        expect(state.journal.release).toEqual(upgraded.release);
      } else {
        expect(state.journal.release.current).toEqual(a);
        await expect(invoke('rollback')).resolves.toMatchObject({
          exit: 0,
          receipt: { requestId, replayed: true },
        });
        expect(state.mutations).toBe(2);
      }
    },
  );

  it.each([
    'identity',
    'pin',
    'bootstrap',
    'link',
    'uid',
    'missing',
    'digest',
    'conflict',
    'owner',
    'candidate',
    'previous',
    'legacy',
    'manual',
    'wrong-pin',
    'other-drain',
    'no-admission',
  ])('refuses %s before a journal write or service change', async (fault) => {
    const { invoke, state, unlock, runRemoteArgv } = setup(fault);
    await expect(invoke('rollback')).resolves.toMatchObject({
      exit: 1,
      receipt: undefined,
    });
    expect(state.commits).toBe(0);
    expect(state.mutations).toBe(0);
    expect(unlock).toHaveBeenCalledTimes(1);
    if (['link', 'uid', 'missing', 'digest'].includes(fault)) {
      expect(
        runRemoteArgv.mock.calls.some(([request]) =>
          request.argv.includes('service'),
        ),
      ).toBe(false);
    }
  });

  it.each(['pending', 'absent', 'destroying', 'app', 'race'])(
    'refuses %s before opening SSH',
    async (fault) => {
      const { state, invoke, readIdentity, a } = setup(fault);
      if (fault === 'pending')
        state.journal = prepareSingleNodeDeploymentReleaseUpdate(
          upgraded,
          a.desired,
        );
      if (fault === 'absent') state.journal = original;
      if (fault === 'destroying')
        state.journal = advanceSingleNodeDeploymentJournal(
          upgraded,
          'destroying',
        );
      await expect(invoke('rollback')).resolves.toMatchObject({ exit: 1 });
      expect(readIdentity).not.toHaveBeenCalled();
      expect(state.commits).toBe(0);
    },
  );

  it.each(['rollback', 'recover'])(
    'clears a request the guest rejected before starting it during %s',
    async (operation) => {
      const { state, invoke } = setup('unstartable');
      if (operation === 'recover')
        state.journal = prepareSingleNodeDeploymentReleaseRollback(
          upgraded,
          requestId,
        );
      const rejected = await invoke(operation);
      expect(rejected).toMatchObject({ exit: 1, receipt: undefined });
      expect(String(rejected.failure)).toMatch(/did not start/);
      expect(String(rejected.failure)).not.toContain('private guest');
      expect(state.mutations).toBe(1);
      // A pending request would refuse updates and coordinator recovery.
      expect(state.journal.release).toEqual(upgraded.release);
      state.fault = '';
      await expect(invoke('rollback')).resolves.toMatchObject({
        exit: 0,
        receipt: { requestId },
      });
    },
  );

  it('clears a pending request when its source crashed before the guest began', async () => {
    const { state, invoke } = setup('source-crashed');
    await expect(invoke('rollback')).resolves.toMatchObject({ exit: 1 });
    expect(state.commits).toBe(0);
    state.journal = prepareSingleNodeDeploymentReleaseRollback(
      upgraded,
      requestId,
    );
    await expect(invoke('recover')).resolves.toMatchObject({ exit: 1 });
    expect(state.journal.release).toEqual(upgraded.release);
    expect(state.mutations).toBe(0);
  });

  it.each(['refused', 'restored'])(
    'still recovers the rolled back release after a later update was %s',
    async (update) => {
      const { state, invoke, a, b } = setup();
      await invoke('rollback');
      const next = createSingleNodeStatusUpdateTarget(fixture, 'release-c');
      state.journal = abandonSingleNodeDeploymentReleaseUpdate(
        prepareSingleNodeDeploymentReleaseUpdate(state.journal, next.desired),
      );
      const settled = state.journal;
      // A restored update reached C on the guest before returning to A, so the
      // guest retains C while the journal still retains B.
      const candidate =
        update === 'restored'
          ? { desired: next.desired, artifact: next.desired.artifact }
          : undefined;
      state.later = {
        outcome: update === 'restored' ? 'target-active' : 'source-retained',
        candidate,
      };
      for (const crashed of [false, true]) {
        state.later.crashed = crashed;
        await expect(invoke('recover')).resolves.toMatchObject({
          exit: 0,
          receipt: {
            action: 'repair',
            requestId,
            artifactId: a.artifact.artifactId,
          },
        });
        expect(state.later.crashed).toBe(false);
      }
      expect(state.journal).toBe(settled);
      expect(state.journal.release.rollback).toEqual(b);
      state.activeA = false;
      await expect(invoke('recover')).resolves.toMatchObject({ exit: 1 });
    },
  );

  it('keeps a request pending when the guest failed after beginning it', async () => {
    const { state, invoke } = setup('mid-change');
    state.journal = prepareSingleNodeDeploymentReleaseRollback(
      upgraded,
      requestId,
    );
    state.midChangeError = true;
    await expect(invoke('recover')).resolves.toMatchObject({ exit: 1 });
    expect(state.journal.release.transition.kind).toBe('rollback');
    state.midChangeError = false;
    await expect(invoke('recover')).resolves.toMatchObject({
      exit: 0,
      receipt: { requestId },
    });
  });

  it.each(['refused', 'lost-refusal'])(
    'clears only a proven %s and leaves a usable rollback slot',
    async (fault) => {
      const { state, invoke } = setup(fault);
      await expect(invoke('rollback')).resolves.toMatchObject({ exit: 1 });
      if (fault === 'lost-refusal') {
        await expect(invoke('recover')).resolves.toMatchObject({ exit: 1 });
        expect(state.mutations).toBe(1);
      }
      expect(state.journal.release).toEqual(upgraded.release);
      state.fault = '';
      state.refused = false;
      await expect(invoke('rollback')).resolves.toMatchObject({ exit: 0 });
    },
  );

  it.each(['disabled-conflict', 'disabled-after'])(
    'refuses inconsistent or uncorrected disabled wiring (%s)',
    async (fault) => {
      const { state, invoke } = setup();
      await expect(invoke('rollback')).resolves.toMatchObject({ exit: 0 });
      const settled = state.journal;
      state.fault = fault;
      await expect(invoke('recover')).resolves.toMatchObject({ exit: 1 });
      expect(state.journal).toBe(settled);
      expect(state.mutations).toBe(fault === 'disabled-after' ? 2 : 1);
    },
  );

  it.each(['stale-session', 'stopped', 'disabled'])(
    'repairs an unhealthy settled rollback (%s) through recover while keeping rollback replay read-only',
    async (fault) => {
      const { state, invoke, a } = setup();
      await expect(invoke('rollback')).resolves.toMatchObject({ exit: 0 });
      const settled = state.journal;
      state.fault = fault;
      await expect(invoke('rollback')).resolves.toMatchObject({
        exit: 1,
        receipt: undefined,
      });
      expect(state.mutations).toBe(1);
      await expect(invoke('recover')).resolves.toMatchObject({
        exit: 0,
        receipt: {
          action: 'repair',
          requestId,
          artifactId: a.artifact.artifactId,
        },
      });
      expect(state.journal).toBe(settled);
      expect(state.mutations).toBe(2);
    },
  );

  it.each(['stale-session', 'mid-change-stale'])(
    'recovers a pending rollback after resident crash (%s)',
    async (fault) => {
      const { state, invoke, a } = setup(fault);
      state.journal = prepareSingleNodeDeploymentReleaseRollback(
        upgraded,
        requestId,
      );
      if (fault === 'stale-session') state.activeA = true;
      await expect(invoke('recover')).resolves.toMatchObject({
        exit: 0,
        receipt: {
          action: 'rollback',
          requestId,
          artifactId: a.artifact.artifactId,
        },
      });
      expect(state.journal.release.current).toEqual(a);
      expect(state.journal.release.transition).toBeNull();
      expect(state.mutations).toBe(1);
    },
  );

  it('clears a terminated pending rollback when source became unhealthy after refusal', async () => {
    const { state, invoke } = setup('stale-session');
    state.refused = true;
    state.journal = prepareSingleNodeDeploymentReleaseRollback(
      upgraded,
      requestId,
    );
    const result = await invoke('recover');
    expect(result.exit).toBe(1);
    expect(String(result.failure)).toMatch(/source is not healthy/);
    expect(state.journal.release).toEqual(upgraded.release);
    expect(state.mutations).toBe(0);
  });

  it('reports failed target activation distinctly when source is restored', async () => {
    const { state, invoke } = setup('source-restored');
    const result = await invoke('rollback');
    expect(result.exit).toBe(1);
    expect(String(result.failure)).toMatch(/failed activation.*restored/);
    expect(state.journal.release).toEqual(upgraded.release);
  });

  it('preserves the primary rollback failure when lock release also throws', async () => {
    const { invoke, unlock } = setup('transport');
    unlock.mockRejectedValueOnce(new Error('lock release failed'));
    const result = await invoke('rollback');
    expect(result.exit).toBe(1);
    expect(result.failure).toBeInstanceOf(AggregateError);
  });
});

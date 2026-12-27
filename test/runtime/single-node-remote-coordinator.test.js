import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  jest,
} from '@jest/globals';

import { createControlDBClient } from '../../src/core/lib/config/db.js';
import {
  CoordinatorAuthorityStatus,
  createCoordinatorAuthority,
  createCoordinatorAuthorityToken,
} from '../../src/core/lib/db/tables/coordinator-authority.js';
import { createLocalApplicationActivationTransitionId } from '../../src/core/lib/db/tables/local-application-activation.js';
import { sortCanonicalJsonValue } from '../../src/core/runtime/canonical-order.js';
import { SINGLE_NODE_BOOTSTRAP_IDENTITY_PATH } from '../../src/core/runtime/single-node-cloud-init.js';
import {
  getSingleNodeDeploymentCurrentRelease,
  prepareSingleNodeDeploymentReleaseUpdate,
  recordSingleNodeDeploymentActivation,
} from '../../src/core/runtime/single-node-deployment-journal.js';
import { createSingleNodeRemoteExecutor } from '../../src/core/runtime/single-node-remote-exec.js';
import {
  createCoordinatorAuthorityCommand,
  createCoordinatorAuthorityInspectionDocument,
  inspectCoordinatorAuthority,
  takeoverCoordinatorAuthority,
} from '../../src/core/runtime/operator/coordinator-authority-command.js';
import {
  activationEvidence,
  createHealthySingleNodeServiceStatus,
  createProcessOutcome,
  createSingleNodeStatusActiveJournal,
  createSingleNodeStatusActivatingJournal,
  createSingleNodeStatusAuthorityFixture,
  createSingleNodeStatusUpdateTarget,
} from './fixtures/single-node-status-fixture.js';

const DATA_ROOT = '/private/remote-coordinator-data';
const TABLE_NAME = 'execution-ledger';
const SUCCESSOR_ID = 'remote-operator-successor';
const REQUEST_ID = 'remote-operator-takeover';
// The replay case performs several real filesystem syncs across reopened stores.
jest.setTimeout(30_000);
/** @type {Buffer} */
let initialDatabase;
/** @type {import('../../src/core/lib/db/tables/coordinator-authority.js').CoordinatorAuthoritySnapshot} */
let initialAuthority;

beforeAll(async () => {
  const fixture = await createSingleNodeStatusAuthorityFixture();
  const root = mkdtempSync(path.join(os.tmpdir(), 'wharfie-coordinator-seed-'));
  const db = await createControlDBClient('vanilla', { path: root });
  try {
    initialAuthority = (
      await createCoordinatorAuthority({ db, tableName: TABLE_NAME }).acquire({
        appId: fixture.desired.intent.appId,
        coordinatorId: 'dead-resident',
        requestId: 'dead-resident-acquire',
        observedAt: 10,
      })
    ).authority;
    await db.close();
    initialDatabase = readFileSync(path.join(root, 'database.json'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/** @type {string[]} */
const roots = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

/** @template T @param {T} value @returns {T} */
function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

/**
 * Seed an abandoned ACTIVE predecessor in a real deterministic control store.
 * Only transport and host observations are doubled; takeover and replay use
 * the production authority protocol and persisted vanilla adapter.
 */
async function createHarness() {
  const fixture = await createSingleNodeStatusAuthorityFixture();
  const journal = createSingleNodeStatusActiveJournal(fixture);
  const current = getSingleNodeDeploymentCurrentRelease(journal);
  if (current === null) throw new Error('Missing current release fixture.');
  const appId = fixture.desired.intent.appId;
  const root = mkdtempSync(
    path.join(os.tmpdir(), 'wharfie-remote-coordinator-'),
  );
  roots.push(root);
  writeFileSync(path.join(root, 'database.json'), initialDatabase);
  const configuration = Object.freeze({
    adapterName: 'vanilla',
    controlPath: root,
    tableName: TABLE_NAME,
    payloadPath: path.join(root, 'payloads'),
    payloadStoreId: 'remote-coordinator-payloads',
    sessionPath: path.join(root, 'sessions'),
  });
  /**
   * @template T
   * @param {(store: ReturnType<typeof createCoordinatorAuthority>) => Promise<T>} operation
   * @returns {Promise<T>}
   */
  async function withStore(operation) {
    const db = await createControlDBClient('vanilla', { path: root });
    try {
      return await operation(
        createCoordinatorAuthority({ db, tableName: TABLE_NAME }),
      );
    } finally {
      await db.close();
    }
  }
  const predecessor = initialAuthority;
  const inspection = createCoordinatorAuthorityInspectionDocument(
    appId,
    predecessor,
  );
  const healthyStatus = createHealthySingleNodeServiceStatus(fixture);
  const state = {
    /** @type {Record<string, any>} */
    serviceStatus: createHealthySingleNodeServiceStatus(fixture, {
      health: 'failed',
      systemd: {
        ...healthyStatus.systemd,
        activeState: 'failed',
        subState: 'failed',
        result: 'failed',
      },
      runtime: {
        ...healthyStatus.runtime,
        status: 'STARTING',
        session: 'absent',
        currentOwner: false,
      },
    }),
    bootstrapIdentity: fixture.bootstrapIdentity,
    hostFingerprint: fixture.hostKeyFingerprint,
    loseTakeoverReply: false,
    managedDrain: false,
    /** @type {Record<string, any> | undefined} */
    lockedStatus: undefined,
    /** @type {Record<string, any> | undefined} */
    overrideCoordinatorResult: undefined,
    /** @type {import('../../src/core/runtime/bounded-process.js').BoundedProcessOutcome | undefined} */
    overrideCoordinatorOutcome: undefined,
  };
  const withLockedStatus = jest.fn(
    async (
      /** @type {{retainedTransition?: boolean}} */ request,
      /** @type {(status:Record<string,any>)=>Promise<Record<string,any>>} */ handler,
    ) => {
      expect(request.retainedTransition).toBe(true);
      return await handler(state.lockedStatus ?? state.serviceStatus);
    },
  );
  const takeover = jest.fn(
    async (
      /** @type {Parameters<typeof takeoverCoordinatorAuthority>[0]} */ input,
    ) => await takeoverCoordinatorAuthority({ ...input, configuration }),
  );
  const coordinatorCalls = jest.fn(
    async (/** @type {Record<string, any>} */ request) => {
      if (state.overrideCoordinatorOutcome)
        return state.overrideCoordinatorOutcome;
      let result;
      if (request.argv[3] === 'inspect') {
        expect(request.argv).toEqual([
          current.activation.artifact.remotePath,
          'wharfie',
          'coordinator',
          'inspect',
          '--json',
        ]);
        expect(request.stdin).toBeNull();
        result = await inspectCoordinatorAuthority({ appId, configuration });
      } else {
        expect(request.argv).toEqual([
          current.activation.artifact.remotePath,
          'wharfie',
          'coordinator',
          'takeover',
          '--inspection-stdin',
          '--coordinator-id',
          SUCCESSOR_ID,
          '--request-id',
          REQUEST_ID,
          '--confirm-authority-replacement',
          '--json',
          ...(state.managedDrain ? ['--drain-guard', expect.any(String)] : []),
        ]);
        expect(Buffer.isBuffer(request.stdin)).toBe(true);
        const transported = JSON.parse(request.stdin.toString('utf8'));
        expect(transported).toEqual(inspection);
        expect(request.stdin.toString('utf8').trim()).toBe(
          JSON.stringify(sortCanonicalJsonValue(inspection)),
        );
        const processRef = { exitCode: undefined };
        const json = jest.fn();
        let diagnostic = '';
        await createCoordinatorAuthorityCommand({
          allowInspectionStdin: true,
          resolveIdentity: () => ({ appId }),
          readJsonObjectStdin: async () => transported,
          withLockedStatus,
          inspectAuthority: async () =>
            await inspectCoordinatorAuthority({ appId, configuration }),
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
          return createProcessOutcome({ exitCode: 1, stderr: diagnostic });
        result = json.mock.calls[0][0];
        if (state.loseTakeoverReply) {
          state.loseTakeoverReply = false;
          return {
            status: /** @type {const} */ ('ambiguous'),
            exitCode: null,
            signal: null,
            timedOut: true,
            stdout: Buffer.alloc(0),
            stderr: Buffer.alloc(0),
          };
        }
      }
      return createProcessOutcome({
        stdout: JSON.stringify(state.overrideCoordinatorResult ?? result),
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
          stdout: JSON.stringify(state.bootstrapIdentity),
        });
      }
      if (request.argv[2] === 'service') {
        expect(request.argv).toEqual([
          current.activation.artifact.remotePath,
          'wharfie',
          'service',
          'status',
          ...(state.managedDrain ? ['--retained-transition'] : []),
          '--json',
        ]);
        return createProcessOutcome({
          stdout: JSON.stringify(state.serviceStatus),
        });
      }
      return coordinatorCalls(request);
    },
  );
  const readIdentity = jest.fn(
    /** @type {(input: unknown) => Promise<typeof fixture.sshIdentity>} */ (
      async () => fixture.sshIdentity
    ),
  );
  const readHostKey = jest.fn(async () => ({
    address: fixture.publicIpv4,
    algorithm: 'ssh-ed25519',
    fingerprint: state.hostFingerprint,
  }));
  const createTransport = jest.fn(
    /** @type {(input: unknown) => {runRemoteArgv: typeof runRemoteArgv}} */ (
      () => ({ runRemoteArgv })
    ),
  );
  const executor = createSingleNodeRemoteExecutor({
    readIdentity,
    readHostKey,
    createTransport,
  });
  const input = { journal, dataRoot: DATA_ROOT };
  const takeoverInput = {
    ...input,
    inspection,
    coordinatorId: SUCCESSOR_ID,
    requestId: REQUEST_ID,
    confirmAuthorityReplacement: true,
  };
  return {
    fixture,
    appId,
    journal,
    current,
    state,
    predecessor,
    inspection,
    healthyStatus,
    withStore,
    executor,
    input,
    takeoverInput,
    readIdentity,
    readHostKey,
    createTransport,
    runRemoteArgv,
    coordinatorCalls,
    withLockedStatus,
    takeover,
  };
}

/** @param {Readonly<Record<string, any>>} desired - Release authority. */
function reference({ artifact }) {
  return { artifactId: artifact.artifactId, revisionId: artifact.revisionId };
}

/** @param {Awaited<ReturnType<typeof createHarness>>} harness */
function takeoverDispatches(harness) {
  return harness.coordinatorCalls.mock.calls.filter(
    ([request]) => request.argv[3] === 'takeover',
  ).length;
}

/**
 * Leave A selected and QUIESCING with B pending, then kill A. The journal and
 * guest both name this one managed drain, and the predecessor stays ACTIVE.
 */
async function createKilledDrainHarness() {
  const harness = await createHarness();
  const source = harness.fixture.desired;
  const target = createSingleNodeStatusUpdateTarget(
    harness.fixture,
    'pending-drain',
  ).desired;
  const transitionId = createLocalApplicationActivationTransitionId({
    appId: harness.appId,
    action: 'update',
    source: reference(source),
    target: reference(target),
    sourceRecordVersion: 5,
    sourceSelectionGeneration: 1,
  });
  const journal = prepareSingleNodeDeploymentReleaseUpdate(
    harness.journal,
    target,
    true,
  );
  const drainingStatus = {
    ...harness.healthyStatus,
    // Service status is always degraded while admission is closed.
    health: 'degraded',
    systemd: { ...harness.healthyStatus.systemd, mainPid: 4321 },
    activation: {
      phase: 'QUIESCING',
      action: 'update',
      desired: reference(target),
      selected: reference(source),
      rollback: null,
      lastOutcome: 'target-active',
    },
    admission: {
      state: 'CLOSED',
      version: 1,
      revisionId: source.artifact.revisionId,
      drain: { transitionId, target: reference(target) },
    },
    retainedTransition: { next: null, pending: transitionId, last: null },
    drainGeneration: {
      recordVersion: 6,
      selectionGeneration: 1,
      managedClose: {
        transitionId,
        admissionVersion: 0,
        revisionId: source.artifact.revisionId,
        target: reference(target),
      },
    },
    desiredConvergence: {
      ...harness.healthyStatus.desiredConvergence,
      disposition: 'conflict',
      basis: null,
    },
  };
  const killedStatus = {
    ...drainingStatus,
    systemd: {
      ...drainingStatus.systemd,
      activeState: 'activating',
      subState: 'auto-restart',
      result: 'signal',
      mainPid: 0,
    },
    runtime: {
      ...drainingStatus.runtime,
      ownerKind: 'resident',
      session: 'absent',
    },
  };
  harness.state.managedDrain = true;
  harness.state.serviceStatus = killedStatus;
  return {
    ...harness,
    target,
    drainingStatus,
    killedStatus,
    input: { ...harness.input, journal },
    takeoverInput: { ...harness.takeoverInput, journal },
    readAuthority: () =>
      harness.withStore((store) => store.get({ appId: harness.appId })),
  };
}

describe('remote coordinator recovery from committed release authority', () => {
  it('inspects an abandoned coordinator despite failed service liveness, without changing authority', async () => {
    const harness = await createHarness();
    const result = await harness.executor.inspectCoordinator(harness.input);
    expect(result).toEqual(harness.inspection);
    expect(harness.runRemoteArgv).toHaveBeenCalledTimes(3);
    expect(harness.coordinatorCalls).toHaveBeenCalledTimes(1);
    expect(
      await harness.withStore((store) => store.get({ appId: harness.appId })),
    ).toEqual(harness.predecessor);
    expect(harness.readIdentity).toHaveBeenCalledWith({
      dataRoot: DATA_ROOT,
      deploymentInstanceId: harness.journal.deploymentInstanceId,
      incarnationId: harness.journal.incarnationId,
    });
    expect(harness.createTransport).toHaveBeenCalledWith({
      address: harness.fixture.publicIpv4,
      privateKeyPath: harness.fixture.sshIdentity.privateKeyPath,
      knownHostsPath: harness.fixture.sshIdentity.knownHostsPath,
    });
  });

  it('keeps ordinary application execution blocked by the same failed service', async () => {
    const harness = await createHarness();
    await expect(
      harness.executor.execute({
        ...harness.input,
        argv: ['run', 'business-work'],
      }),
    ).rejects.toThrow(/healthy active release/);
    expect(harness.runRemoteArgv).toHaveBeenCalledTimes(2);
    expect(harness.coordinatorCalls).not.toHaveBeenCalled();
  });

  it.each([
    { disposition: 'conflict', session: 'absent' },
    { disposition: 'unknown', session: 'unknown' },
  ])(
    'inspects and explicitly replaces retained crash authority with $disposition lifecycle convergence',
    async ({ disposition, session }) => {
      const harness = await createHarness();
      // A hard-killed resident retains matching lifecycle/ownership session
      // IDs until systemd restarts it. Its absent socket does not clear that
      // durable currentOwner flag, so service convergence is not authorized.
      harness.state.serviceStatus = createHealthySingleNodeServiceStatus(
        harness.fixture,
        {
          health: 'degraded',
          systemd: {
            ...harness.healthyStatus.systemd,
            activeState: 'activating',
            subState: 'auto-restart',
            result: 'signal',
            mainPid: 0,
          },
          runtime: {
            ...harness.healthyStatus.runtime,
            ownerKind: 'resident',
            currentOwner: true,
            session,
          },
          desiredConvergence: {
            ...harness.healthyStatus.desiredConvergence,
            disposition,
            basis: null,
          },
        },
      );

      await expect(
        harness.executor.inspectCoordinator(harness.input),
      ).resolves.toEqual(harness.inspection);
      expect(
        await harness.withStore((store) => store.get({ appId: harness.appId })),
      ).toEqual(harness.predecessor);
      await expect(
        harness.executor.execute({
          ...harness.input,
          argv: ['run', 'business-work'],
        }),
      ).rejects.toThrow(/healthy active release/);
      const receipt = await harness.executor.takeoverCoordinator(
        harness.takeoverInput,
      );
      expect(receipt).toMatchObject({
        applied: true,
        observedAuthority: harness.predecessor,
        resultAuthority: {
          epoch: harness.predecessor.epoch + 1,
          status: CoordinatorAuthorityStatus.RELEASED,
        },
      });
      expect(
        await harness.withStore((store) => store.get({ appId: harness.appId })),
      ).toEqual(receipt.resultAuthority);
      expect(harness.coordinatorCalls).toHaveBeenCalledTimes(2);
    },
  );

  it.each(['conflict', 'unknown'])(
    'keeps ordinary execution blocked by %s convergence despite otherwise healthy status',
    async (disposition) => {
      const harness = await createHarness();
      harness.state.serviceStatus = createHealthySingleNodeServiceStatus(
        harness.fixture,
        {
          desiredConvergence: {
            ...harness.healthyStatus.desiredConvergence,
            disposition,
            basis: null,
          },
        },
      );
      await expect(
        harness.executor.execute({
          ...harness.input,
          argv: ['run', 'business-work'],
        }),
      ).rejects.toThrow(/healthy active release/);
      expect(harness.coordinatorCalls).not.toHaveBeenCalled();
    },
  );

  it('fences and releases the exact predecessor, then replays a lost reply without replacing a healthy new resident', async () => {
    const harness = await createHarness();
    harness.state.loseTakeoverReply = true;
    await expect(
      harness.executor.takeoverCoordinator(harness.takeoverInput),
    ).rejects.toThrow(/retry the same inspection and request IDs/i);
    const released = await harness.withStore((store) =>
      store.get({ appId: harness.appId }),
    );
    expect(released).toMatchObject({
      coordinatorId: SUCCESSOR_ID,
      epoch: harness.predecessor.epoch + 1,
      status: CoordinatorAuthorityStatus.RELEASED,
    });
    const replay = await harness.executor.takeoverCoordinator(
      harness.takeoverInput,
    );
    expect(replay).toMatchObject({
      action: 'takeover-and-release',
      applied: false,
      observedAuthority: harness.predecessor,
      resultAuthority: released,
    });
    const fresh = await harness.withStore(
      async (store) =>
        (
          await store.acquire({
            appId: harness.appId,
            coordinatorId: 'healthy-new-resident',
            requestId: 'healthy-new-resident-acquire',
          })
        ).authority,
    );
    harness.state.serviceStatus = harness.healthyStatus;
    await expect(
      harness.executor.takeoverCoordinator(harness.takeoverInput),
    ).resolves.toEqual(replay);
    expect(
      await harness.withStore((store) => store.get({ appId: harness.appId })),
    ).toEqual(fresh);
    await expect(
      harness.withStore((store) =>
        store.heartbeat({
          authority: createCoordinatorAuthorityToken(harness.predecessor),
          requestId: 'dead-resident-heartbeat',
        }),
      ),
    ).rejects.toThrow();
    await expect(
      harness.withStore((store) =>
        store.release({
          authority: createCoordinatorAuthorityToken(harness.predecessor),
          requestId: 'dead-resident-release',
        }),
      ),
    ).rejects.toThrow();
    expect(harness.coordinatorCalls).toHaveBeenCalledTimes(3);
    expect(
      harness.runRemoteArgv.mock.calls.every(
        ([request]) =>
          request.argv[2] !== 'service' || request.argv[3] === 'status',
      ),
    ).toBe(true);
  });

  it('requires confirmation before reading SSH authority or contacting the guest', async () => {
    const harness = await createHarness();
    await expect(
      harness.executor.takeoverCoordinator({
        ...harness.takeoverInput,
        confirmAuthorityReplacement: false,
      }),
    ).rejects.toThrow(/confirm/i);
    expect(harness.readIdentity).not.toHaveBeenCalled();
    expect(harness.readHostKey).not.toHaveBeenCalled();
    expect(harness.createTransport).not.toHaveBeenCalled();
  });

  it('rejects a stale inspection at the real authority boundary without fencing its replacement', async () => {
    const harness = await createHarness();
    const replacement = await harness.withStore(
      async (store) =>
        (
          await store.takeover({
            appId: harness.appId,
            coordinatorId: 'other-operator',
            requestId: 'other-takeover',
            observedAuthority: harness.predecessor,
            confirmAuthorityReplacement: true,
          })
        ).authority,
    );
    await expect(
      harness.executor.takeoverCoordinator(harness.takeoverInput),
    ).rejects.toThrow();
    expect(harness.coordinatorCalls).toHaveBeenCalledTimes(1);
    expect(
      await harness.withStore((store) => store.get({ appId: harness.appId })),
    ).toEqual(replacement);
  });

  it.each(['activating', 'update'])(
    'rejects %s deployment authority before SSH even if current guest status looks healthy',
    async (state) => {
      const harness = await createHarness();
      const journal =
        state === 'activating'
          ? createSingleNodeStatusActivatingJournal(harness.fixture)
          : prepareSingleNodeDeploymentReleaseUpdate(
              harness.journal,
              createSingleNodeStatusUpdateTarget(
                harness.fixture,
                'pending-update',
              ).desired,
            );
      harness.state.serviceStatus = harness.healthyStatus;
      await expect(
        harness.executor.inspectCoordinator({ ...harness.input, journal }),
      ).rejects.toThrow();
      await expect(
        harness.executor.takeoverCoordinator({
          ...harness.takeoverInput,
          journal,
        }),
      ).rejects.toThrow();
      expect(harness.readIdentity).not.toHaveBeenCalled();
      expect(harness.createTransport).not.toHaveBeenCalled();
    },
  );

  it.each([
    'installation',
    'activation',
    'integrity',
    'convergence',
    'runtime',
    'wiring',
  ])(
    'rejects conflicting %s evidence even when failed liveness is eligible for recovery',
    async (field) => {
      const harness = await createHarness();
      const status = clone(harness.state.serviceStatus);
      const other = createSingleNodeStatusUpdateTarget(
        harness.fixture,
        'wrong-guest-release',
      ).desired.artifact;
      if (field === 'installation')
        status.installation.activeArtifactId = other.artifactId;
      if (field === 'activation')
        status.activation.selected.artifactId = other.artifactId;
      if (field === 'integrity') status.integrity.status = 'invalid';
      if (field === 'convergence')
        status.desiredConvergence.desired.artifactId = other.artifactId;
      if (field === 'runtime') status.runtime.artifactId = other.artifactId;
      if (field === 'wiring') status.wiring.effectiveUnit = 'conflicting';
      harness.state.serviceStatus = status;
      await expect(
        harness.executor.inspectCoordinator(harness.input),
      ).rejects.toThrow();
      await expect(
        harness.executor.takeoverCoordinator(harness.takeoverInput),
      ).rejects.toThrow();
      expect(harness.coordinatorCalls).not.toHaveBeenCalled();
    },
  );

  it.each(['bootstrap', 'host-key'])(
    'rejects changed %s before coordinator dispatch',
    async (field) => {
      const harness = await createHarness();
      if (field === 'bootstrap')
        harness.state.bootstrapIdentity = {
          ...harness.fixture.bootstrapIdentity,
          incarnationId: 'wrong-incarnation',
        };
      else
        harness.state.hostFingerprint = `SHA256:${Buffer.alloc(32, 99).toString('base64').replace(/=+$/u, '')}`;
      await expect(
        harness.executor.inspectCoordinator(harness.input),
      ).rejects.toThrow();
      expect(harness.coordinatorCalls).not.toHaveBeenCalled();
    },
  );

  it('rejects unknown request fields and foreign inspection scope before reading identity', async () => {
    const harness = await createHarness();
    await expect(
      harness.executor.inspectCoordinator({
        ...harness.input,
        executable: '/bin/sh',
      }),
    ).rejects.toThrow();
    await expect(
      harness.executor.takeoverCoordinator({
        ...harness.takeoverInput,
        provider: 'aws',
      }),
    ).rejects.toThrow();
    await expect(
      harness.executor.takeoverCoordinator({
        ...harness.takeoverInput,
        inspection: createCoordinatorAuthorityInspectionDocument(
          'foreign-app',
          null,
        ),
      }),
    ).rejects.toThrow();
    expect(harness.readIdentity).not.toHaveBeenCalled();
  });

  it('rejects foreign or malformed coordinator output instead of returning an unverified receipt', async () => {
    const harness = await createHarness();
    harness.state.overrideCoordinatorResult =
      createCoordinatorAuthorityInspectionDocument('foreign-app', null);
    await expect(
      harness.executor.inspectCoordinator(harness.input),
    ).rejects.toThrow();
    harness.state.overrideCoordinatorResult = { kind: 'unverified-takeover' };
    await expect(
      harness.executor.takeoverCoordinator(harness.takeoverInput),
    ).rejects.toThrow();
  });

  it('reports a definite exit with bounded terminal-safe stderr instead of presenting replay as its remedy', async () => {
    const harness = await createHarness();
    const stderr =
      'fatal remote refusal: \u001b[31m\u202erejected\n' +
      'x'.repeat(4096) +
      'OMITTED-STDERR-SUFFIX';
    harness.state.overrideCoordinatorOutcome = createProcessOutcome({
      exitCode: 23,
      stdout: JSON.stringify(harness.inspection),
      stderr,
    });
    const failure = await harness.executor
      .inspectCoordinator(harness.input)
      .catch((error) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure.message).toMatch(
      /exit(?:ed)?(?: with)?(?: status| code)? 23/i,
    );
    expect(failure.message).toContain('fatal remote refusal:');
    expect(failure.message).toContain('\\u001b');
    expect(failure.message).toContain('\\u202e');
    expect(failure.message).not.toMatch(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/u);
    expect(failure.message).not.toContain('OMITTED-STDERR-SUFFIX');
    expect(Buffer.byteLength(failure.message)).toBeLessThan(4608);
    expect(failure.message).not.toMatch(
      /retry the same inspection and request IDs/i,
    );
    expect(harness.coordinatorCalls).toHaveBeenCalledTimes(1);
  });
});

describe('remote coordinator recovery of a source killed during its managed drain', () => {
  it.each([
    { state: 'waiting to restart', systemd: {}, runtime: {} },
    {
      state: 'queued to restart',
      systemd: { subState: 'auto-restart-queued' },
      runtime: {},
    },
    {
      state: 'between failed restarts',
      systemd: { result: 'exit-code' },
      runtime: { status: 'STOPPED', ownerKind: undefined, currentOwner: false },
    },
    {
      state: 'left failed',
      systemd: { activeState: 'failed', subState: 'failed', result: 'signal' },
      runtime: {},
    },
    {
      state: 'left inactive',
      systemd: { activeState: 'inactive', subState: 'dead' },
      runtime: {},
    },
  ])(
    'inspects and replaces the exact predecessor of a source $state',
    async ({ systemd, runtime }) => {
      const harness = await createKilledDrainHarness();
      harness.state.serviceStatus = {
        ...harness.killedStatus,
        systemd: { ...harness.killedStatus.systemd, ...systemd },
        runtime: { ...harness.killedStatus.runtime, ...runtime },
      };
      await expect(
        harness.executor.inspectCoordinator(harness.input),
      ).resolves.toEqual(harness.inspection);
      expect(await harness.readAuthority()).toEqual(harness.predecessor);
      const receipt = await harness.executor.takeoverCoordinator(
        harness.takeoverInput,
      );
      expect(receipt).toMatchObject({
        applied: true,
        observedAuthority: harness.predecessor,
        resultAuthority: {
          epoch: harness.predecessor.epoch + 1,
          status: CoordinatorAuthorityStatus.RELEASED,
        },
      });
      expect(await harness.readAuthority()).toEqual(receipt.resultAuthority);
      expect(harness.coordinatorCalls).toHaveBeenCalledTimes(2);
      expect(harness.withLockedStatus).toHaveBeenCalledTimes(1);
      expect(harness.takeover.mock.calls[0][0].access).toBe('exclusive');
    },
  );

  it('keeps ordinary application execution blocked by the same pending drain', async () => {
    const harness = await createKilledDrainHarness();
    harness.state.managedDrain = false;
    await expect(
      harness.executor.execute({
        ...harness.input,
        argv: ['run', 'business-work'],
      }),
    ).rejects.toThrow(/healthy active release/);
    expect(harness.coordinatorCalls).not.toHaveBeenCalled();
  });

  it('replays a lost reply after the source restarts, and never replaces that new resident', async () => {
    const harness = await createKilledDrainHarness();
    harness.state.loseTakeoverReply = true;
    await expect(
      harness.executor.takeoverCoordinator(harness.takeoverInput),
    ).rejects.toThrow(/retry the same inspection and request IDs/i);
    const released = await harness.readAuthority();
    // systemd restarts A by itself once nothing holds coordinator authority.
    const fresh = await harness.withStore(
      async (store) =>
        (
          await store.acquire({
            appId: harness.appId,
            coordinatorId: 'restarted-source',
            requestId: 'restarted-source-acquire',
          })
        ).authority,
    );
    harness.state.serviceStatus = harness.drainingStatus;
    await expect(
      harness.executor.takeoverCoordinator(harness.takeoverInput),
    ).resolves.toMatchObject({
      applied: false,
      observedAuthority: harness.predecessor,
      resultAuthority: released,
    });
    expect(await harness.readAuthority()).toEqual(fresh);
    const dispatched = takeoverDispatches(harness);
    await expect(
      harness.executor.inspectCoordinator(harness.input),
    ).rejects.toThrow(/running or starting/);
    await expect(
      harness.executor.takeoverCoordinator({
        ...harness.takeoverInput,
        requestId: 'second-takeover',
        inspection: createCoordinatorAuthorityInspectionDocument(
          harness.appId,
          fresh,
        ),
      }),
    ).rejects.toThrow(/running or starting/);
    expect(takeoverDispatches(harness)).toBe(dispatched);
    expect(await harness.readAuthority()).toEqual(fresh);
  });

  it('requires a guard-capable source even when legacy status can identify the CLOSED drain', async () => {
    const h = await createKilledDrainHarness();
    delete h.state.serviceStatus.drainGeneration;
    await expect(h.executor.inspectCoordinator(h.input)).resolves.toEqual(
      h.inspection,
    );
    await expect(
      h.executor.takeoverCoordinator(h.takeoverInput),
    ).rejects.toThrow(/guard-capable/);
    expect(takeoverDispatches(h)).toBe(0);
    expect(await h.readAuthority()).toEqual(h.predecessor);
  });

  it('never retries without the guard when the installed parser rejects it', async () => {
    const h = await createKilledDrainHarness();
    h.state.overrideCoordinatorOutcome = createProcessOutcome({
      exitCode: 1,
      stderr: 'unknown option --drain-guard',
    });
    await expect(
      h.executor.takeoverCoordinator(h.takeoverInput),
    ).rejects.toThrow(/unknown option --drain-guard/);
    expect(takeoverDispatches(h)).toBe(1);
    expect(h.coordinatorCalls.mock.calls[0][0].argv.at(-2)).toBe(
      '--drain-guard',
    );
    expect(await h.readAuthority()).toEqual(h.predecessor);
  });

  it.each(['live-pid', 'adopted', 'quiescent', 'generation'])(
    'rechecks an unfenced CLOSED drain under the guest lock before takeover (%s)',
    async (fault) => {
      const h = await createKilledDrainHarness();
      const locked = clone(h.killedStatus);
      if (fault === 'live-pid') {
        Object.assign(locked.systemd, { subState: 'start', mainPid: 5432 });
      } else if (fault === 'adopted') {
        locked.admission.version++;
      } else if (fault === 'quiescent') {
        locked.activation.phase = 'QUIESCENT';
        locked.drainGeneration.recordVersion++;
      } else {
        locked.drainGeneration.selectionGeneration++;
      }
      h.state.lockedStatus = locked;
      await expect(
        h.executor.takeoverCoordinator(h.takeoverInput),
      ).rejects.toThrow(
        fault === 'live-pid'
          ? /running or starting/
          : /drain (changed|generation)/,
      );
      expect(h.withLockedStatus).toHaveBeenCalledTimes(1);
      expect(h.takeover).not.toHaveBeenCalled();
      expect(await h.readAuthority()).toEqual(h.predecessor);
    },
  );

  it('only completes a half-finished legacy takeover after a restart attempt has stopped', async () => {
    const harness = await createKilledDrainHarness();
    // Simulate a crash after store.takeover committed but before store.release.
    const temporary = await harness.withStore(
      async (store) =>
        (
          await store.takeover({
            appId: harness.appId,
            coordinatorId: SUCCESSOR_ID,
            requestId: REQUEST_ID,
            observedAuthority: harness.predecessor,
            confirmAuthorityReplacement: true,
          })
        ).authority,
    );
    expect(temporary.status).toBe(CoordinatorAuthorityStatus.ACTIVE);
    harness.state.lockedStatus = {
      ...harness.drainingStatus,
      systemd: {
        ...harness.drainingStatus.systemd,
        activeState: 'activating',
        subState: 'start',
        mainPid: 5432,
      },
      runtime: { ...harness.killedStatus.runtime, status: 'STARTING' },
    };
    await expect(
      harness.executor.takeoverCoordinator(harness.takeoverInput),
    ).rejects.toThrow(/read-only/);
    expect(harness.takeover.mock.calls[0][0].access).toBe('replay');
    expect(await harness.readAuthority()).toEqual(temporary);
    harness.state.serviceStatus = harness.state.lockedStatus;
    await expect(
      harness.executor.takeoverCoordinator(harness.takeoverInput),
    ).rejects.toThrow(/read-only/);
    expect(await harness.readAuthority()).toEqual(temporary);
    harness.state.lockedStatus = undefined;
    harness.state.serviceStatus = harness.killedStatus;
    const receipt = await harness.executor.takeoverCoordinator(
      harness.takeoverInput,
    );
    expect(harness.takeover.mock.calls.at(-1)?.[0].access).toBe('exclusive');
    expect(receipt).toMatchObject({
      applied: true,
      observedAuthority: harness.predecessor,
      takeoverAuthority: temporary,
      resultAuthority: {
        epoch: temporary.epoch,
        status: CoordinatorAuthorityStatus.RELEASED,
      },
    });
    expect(await harness.readAuthority()).toEqual(receipt.resultAuthority);
  });

  it.each(/** @type {const} */ (['equal', 'older']))(
    'refuses a live-source comparison whose reported authority has an %s epoch',
    async (relation) => {
      const harness = await createKilledDrainHarness();
      let predecessor = harness.predecessor;
      if (relation === 'older') {
        // Advance the real store to epoch 2 so an epoch-1 inspection is strictly older.
        predecessor = await harness.withStore(
          async (store) =>
            (
              await store.takeover({
                appId: harness.appId,
                coordinatorId: 'current-draining-source',
                requestId: 'current-draining-source-takeover',
                observedAuthority: harness.predecessor,
                confirmAuthorityReplacement: true,
              })
            ).authority,
        );
      }
      harness.state.serviceStatus = harness.drainingStatus;
      const altRoot = mkdtempSync(
        path.join(os.tmpdir(), `wharfie-coordinator-${relation}-epoch-`),
      );
      roots.push(altRoot);
      const altDb = await createControlDBClient('vanilla', { path: altRoot });
      let reported;
      try {
        reported = (
          await createCoordinatorAuthority({
            db: altDb,
            tableName: TABLE_NAME,
          }).acquire({
            appId: harness.appId,
            coordinatorId: 'reseeded-source',
            requestId: 'reseeded-source-acquire',
            observedAt: 10,
          })
        ).authority;
      } finally {
        await altDb.close();
      }
      if (relation === 'equal') expect(reported.epoch).toBe(predecessor.epoch);
      else expect(reported.epoch).toBeLessThan(predecessor.epoch);
      expect(reported.authorityId).not.toBe(predecessor.authorityId);
      harness.state.overrideCoordinatorOutcome = createProcessOutcome({
        stdout: JSON.stringify(
          createCoordinatorAuthorityInspectionDocument(harness.appId, reported),
        ),
      });
      await expect(
        harness.executor.takeoverCoordinator({
          ...harness.takeoverInput,
          inspection: createCoordinatorAuthorityInspectionDocument(
            harness.appId,
            predecessor,
          ),
        }),
      ).rejects.toThrow(/running or starting/);
      expect(takeoverDispatches(harness)).toBe(0);
      expect(await harness.readAuthority()).toEqual(predecessor);
    },
  );

  it.each([
    { state: 'running', systemd: { mainPid: 4321 }, runtime: {} },
    {
      state: 'starting',
      systemd: { mainPid: 4321 },
      runtime: { status: 'STARTING' },
    },
    {
      state: 'started without a session yet',
      systemd: { mainPid: 4321 },
      runtime: { session: 'absent' },
    },
    {
      state: 'still stopping',
      systemd: { activeState: 'deactivating', subState: 'stop-sigterm' },
      runtime: { session: 'absent' },
    },
    {
      state: 'answering without a systemd process',
      systemd: { activeState: 'inactive', subState: 'dead' },
      runtime: {},
    },
    {
      state: 'held by a manual writer',
      systemd: { activeState: 'inactive', subState: 'dead' },
      runtime: { ownerKind: 'manual', session: 'manual' },
    },
  ])(
    'does not inspect or replace the coordinator of a source that is $state',
    async ({ systemd, runtime }) => {
      const harness = await createKilledDrainHarness();
      harness.state.serviceStatus = {
        ...harness.drainingStatus,
        systemd: { ...harness.drainingStatus.systemd, mainPid: 0, ...systemd },
        runtime: { ...harness.drainingStatus.runtime, ...runtime },
      };
      await expect(
        harness.executor.inspectCoordinator(harness.input),
      ).rejects.toThrow(/running or starting/);
      expect(harness.coordinatorCalls).not.toHaveBeenCalled();
      await expect(
        harness.executor.takeoverCoordinator(harness.takeoverInput),
      ).rejects.toThrow(/running or starting/);
      expect(takeoverDispatches(harness)).toBe(0);
      expect(await harness.readAuthority()).toEqual(harness.predecessor);
    },
  );

  it('asks for an exact retry when the session probe is inconclusive', async () => {
    const harness = await createKilledDrainHarness();
    const status = clone(harness.killedStatus);
    status.runtime.session = 'unknown';
    status.desiredConvergence.disposition = 'unknown';
    harness.state.serviceStatus = status;
    await expect(
      harness.executor.inspectCoordinator(harness.input),
    ).rejects.toThrow(/retry the same command/);
    await expect(
      harness.executor.takeoverCoordinator(harness.takeoverInput),
    ).rejects.toThrow(/same inspection and IDs/);
    expect(harness.coordinatorCalls).not.toHaveBeenCalled();
    expect(await harness.readAuthority()).toEqual(harness.predecessor);
    harness.state.serviceStatus = harness.killedStatus;
    await expect(
      harness.executor.takeoverCoordinator(harness.takeoverInput),
    ).resolves.toMatchObject({ applied: true });
  });

  it('does not attempt takeover when it cannot compare a live source with the inspected predecessor', async () => {
    const harness = await createKilledDrainHarness();
    harness.state.serviceStatus = harness.drainingStatus;
    for (const outcome of [
      createProcessOutcome({ exitCode: 1, stderr: 'store unavailable' }),
      createProcessOutcome({ stdout: '{}' }),
    ]) {
      harness.state.overrideCoordinatorOutcome = outcome;
      await expect(
        harness.executor.takeoverCoordinator(harness.takeoverInput),
      ).rejects.toThrow(/not attempted/);
    }
    expect(takeoverDispatches(harness)).toBe(0);
    expect(await harness.readAuthority()).toEqual(harness.predecessor);
  });

  it.each(['killed', 'live'])(
    'rejects a stale inspection of a %s source without fencing the newer authority',
    async (source) => {
      const harness = await createKilledDrainHarness();
      const replacement = await harness.withStore(
        async (store) =>
          (
            await store.takeover({
              appId: harness.appId,
              coordinatorId: 'other-operator',
              requestId: 'other-takeover',
              observedAuthority: harness.predecessor,
              confirmAuthorityReplacement: true,
            })
          ).authority,
      );
      if (source === 'live')
        harness.state.serviceStatus = harness.drainingStatus;
      await expect(
        harness.executor.takeoverCoordinator(harness.takeoverInput),
      ).rejects.toThrow();
      expect(await harness.readAuthority()).toEqual(replacement);
    },
  );

  it.each(
    /** @type {Array<[string, (status: Record<string, any>, target: {artifactId: string, revisionId: string}, other: {artifactId: string, revisionId: string}) => void]>} */ ([
      [
        'open admission',
        (status) => {
          status.admission = { ...status.admission, state: 'OPEN' };
        },
      ],
      [
        'an independent pause',
        (status) => {
          status.admission.drain = null;
        },
      ],
      [
        'no admission evidence',
        (status) => {
          delete status.admission;
        },
      ],
      [
        'an impossible admission version',
        (status) => {
          status.admission.version = 0;
        },
      ],
      [
        'admission closed for another source',
        (status, _target, other) => {
          status.admission.revisionId = other.revisionId;
        },
      ],
      [
        'a drain to another artifact',
        (status, _target, other) => {
          status.admission.drain.target.artifactId = other.artifactId;
        },
      ],
      [
        'a drain to another revision',
        (status, _target, other) => {
          status.admission.drain.target.revisionId = other.revisionId;
        },
      ],
      [
        'a different pending transition',
        (status) => {
          status.retainedTransition.pending =
            createLocalApplicationActivationTransitionId({
              appId: status.appId,
              action: 'update',
              source: status.activation.selected,
              target: status.activation.desired,
              sourceRecordVersion: 9,
              sourceSelectionGeneration: 3,
            });
        },
      ],
      [
        'no pending transition',
        (status) => {
          status.retainedTransition.pending = null;
        },
      ],
      [
        'no transition evidence',
        (status) => {
          delete status.retainedTransition;
        },
      ],
      [
        'a malformed transition ID',
        (status) => {
          status.retainedTransition.pending = 'drain';
          status.admission.drain.transitionId = 'drain';
        },
      ],
      [
        'a source that already settled',
        (status) => {
          status.activation.phase = 'ACTIVE';
          status.activation.desired = status.activation.selected;
        },
      ],
      [
        'recorded quiescence',
        (status) => {
          status.activation.phase = 'QUIESCENT';
        },
      ],
      [
        'post-selection target state',
        (status, target) => {
          status.activation.phase = 'SELECTED';
          status.activation.selected = target;
        },
      ],
      [
        'post-selection activating state',
        (status, target) => {
          status.activation.phase = 'ACTIVATING';
          status.activation.selected = target;
        },
      ],
      [
        'source restoration quiescing',
        (status, target) => {
          const source = status.activation.selected;
          status.activation.selected = target;
          status.activation.desired = source;
        },
      ],
      [
        'contradictory healthy status during drain',
        (status) => {
          status.health = 'healthy';
        },
      ],
      [
        'runtime processId with an absent session',
        (status) => {
          status.runtime.session = 'absent';
          status.runtime.processId = 4321;
        },
      ],
      [
        'non-positive runtime processId on an active session',
        (status) => {
          status.runtime.session = 'active';
          status.runtime.processId = 0;
        },
      ],
      [
        'active systemd running state with no PID',
        (status) => {
          status.systemd.activeState = 'active';
          status.systemd.subState = 'running';
          status.systemd.mainPid = 0;
        },
      ],
      [
        'active systemd exited substate',
        (status) => {
          status.systemd.activeState = 'active';
          status.systemd.subState = 'exited';
          status.systemd.mainPid = 4321;
        },
      ],
      [
        'inactive systemd state with a live PID',
        (status) => {
          status.systemd.activeState = 'inactive';
          status.systemd.subState = 'dead';
          status.systemd.mainPid = 4321;
        },
      ],
      [
        'failed systemd state with a live PID',
        (status) => {
          status.systemd.activeState = 'failed';
          status.systemd.subState = 'failed';
          status.systemd.mainPid = 4321;
        },
      ],
      [
        'auto-restart systemd state with a live PID',
        (status) => {
          status.systemd.activeState = 'activating';
          status.systemd.subState = 'auto-restart';
          status.systemd.mainPid = 4321;
        },
      ],
      [
        'inactive systemd state with an ambiguous substate',
        (status) => {
          status.systemd.activeState = 'inactive';
          status.systemd.subState = 'unknown';
          status.systemd.mainPid = 0;
        },
      ],
      [
        'failed systemd state with an ambiguous substate',
        (status) => {
          status.systemd.activeState = 'failed';
          status.systemd.subState = 'stop-sigkill';
          status.systemd.mainPid = 0;
        },
      ],
      [
        'missing systemd mainPid evidence',
        (status) => {
          status.systemd.activeState = 'inactive';
          status.systemd.subState = 'dead';
          status.systemd.mainPid = undefined;
        },
      ],
      [
        'manual ownership with an absent session',
        (status) => {
          status.runtime.ownerKind = 'manual';
          status.runtime.session = 'absent';
        },
      ],
      [
        'manual session with resident ownership',
        (status) => {
          status.runtime.ownerKind = 'resident';
          status.runtime.session = 'manual';
        },
      ],
      [
        'unknown runtime lifecycle status',
        (status) => {
          status.runtime.status = 'UNKNOWN';
        },
      ],
      [
        'unavailable runtime lifecycle status',
        (status) => {
          status.runtime.status = 'UNAVAILABLE';
        },
      ],
      [
        'unknown convergence disposition',
        (status) => {
          status.desiredConvergence.disposition = 'unknown';
          status.desiredConvergence.basis = null;
        },
      ],
      [
        'a next transition while quiescing',
        (status) => {
          status.retainedTransition.next = status.retainedTransition.pending;
        },
      ],
      [
        'a transition already recorded as last',
        (status) => {
          status.retainedTransition.last = status.retainedTransition.pending;
        },
      ],
      [
        'a rollback transition',
        (status) => {
          status.activation.action = 'rollback';
        },
      ],
      [
        'a transition to another release',
        (status, _target, other) => {
          status.activation.desired = other;
        },
      ],
      [
        'the target already selected',
        (status, target) => {
          status.activation.selected = target;
        },
      ],
      [
        'the target already installed',
        (status, target) => {
          status.installation.activeArtifactId = target.artifactId;
          status.installation.activeRevisionId = target.revisionId;
        },
      ],
      [
        'the target as the crashed resident',
        (status, target) => {
          Object.assign(status.runtime, target);
        },
      ],
      [
        'an observation from another executable',
        (status, target) => {
          status.desiredConvergence.desired = target;
        },
      ],
      [
        'authorized convergence',
        (status) => {
          status.desiredConvergence.disposition = 'authorized';
          status.desiredConvergence.basis = 'durable-active';
        },
      ],
      [
        'unverified release bytes',
        (status) => {
          status.integrity = { status: 'invalid' };
        },
      ],
      [
        'another application',
        (status) => {
          status.appId = 'other-app';
        },
      ],
    ]),
  )(
    'refuses a killed source with %s before coordinator dispatch',
    async (_name, change) => {
      const harness = await createKilledDrainHarness();
      const status = clone(harness.killedStatus);
      change(
        status,
        reference(harness.target),
        reference(
          createSingleNodeStatusUpdateTarget(harness.fixture, 'another-release')
            .desired,
        ),
      );
      harness.state.serviceStatus = status;
      await expect(
        harness.executor.inspectCoordinator(harness.input),
      ).rejects.toThrow(/source of this pending drain/);
      await expect(
        harness.executor.takeoverCoordinator(harness.takeoverInput),
      ).rejects.toThrow(/source of this pending drain/);
      expect(harness.coordinatorCalls).not.toHaveBeenCalled();
      expect(await harness.readAuthority()).toEqual(harness.predecessor);
    },
  );

  it.each(
    /** @type {Array<[string, (status: Record<string, any>) => void]>} */ ([
      [
        'runtime processId with an absent session',
        (status) => {
          status.runtime.session = 'absent';
          status.runtime.processId = 4321;
        },
      ],
      [
        'active systemd running state with no PID',
        (status) => {
          status.systemd.activeState = 'active';
          status.systemd.subState = 'running';
          status.systemd.mainPid = 0;
        },
      ],
      [
        'impossible healthy QUIESCING status',
        (status) => {
          status.health = 'healthy';
        },
      ],
    ]),
  )(
    'refuses even a takeover replay when live status reports %s',
    async (_name, change) => {
      const harness = await createKilledDrainHarness();
      await harness.executor.takeoverCoordinator(harness.takeoverInput);
      const fresh = await harness.withStore(
        async (store) =>
          (
            await store.acquire({
              appId: harness.appId,
              coordinatorId: 'restarted-source',
              requestId: 'restarted-source-acquire',
            })
          ).authority,
      );
      harness.coordinatorCalls.mockClear();
      const status = clone(harness.drainingStatus);
      change(status);
      harness.state.serviceStatus = status;
      await expect(
        harness.executor.takeoverCoordinator(harness.takeoverInput),
      ).rejects.toThrow(/source of this pending drain/);
      expect(harness.coordinatorCalls).not.toHaveBeenCalled();
      expect(await harness.readAuthority()).toEqual(fresh);
    },
  );

  it('requires the guest drain to match the target in the journal', async () => {
    const harness = await createKilledDrainHarness();
    const journal = prepareSingleNodeDeploymentReleaseUpdate(
      harness.journal,
      createSingleNodeStatusUpdateTarget(harness.fixture, 'journal-target')
        .desired,
      true,
    );
    await expect(
      harness.executor.inspectCoordinator({ ...harness.input, journal }),
    ).rejects.toThrow(/source of this pending drain/);
    await expect(
      harness.executor.takeoverCoordinator({
        ...harness.takeoverInput,
        journal,
      }),
    ).rejects.toThrow(/source of this pending drain/);
    expect(harness.coordinatorCalls).not.toHaveBeenCalled();
  });

  it('does not let guest drain evidence stand in for a journal update without --drain', async () => {
    const harness = await createKilledDrainHarness();
    const journal = prepareSingleNodeDeploymentReleaseUpdate(
      harness.journal,
      harness.target,
    );
    await expect(
      harness.executor.inspectCoordinator({ ...harness.input, journal }),
    ).rejects.toThrow(/settled deployment release/);
    await expect(
      harness.executor.takeoverCoordinator({
        ...harness.takeoverInput,
        journal,
      }),
    ).rejects.toThrow(/settled deployment release/);
    expect(harness.readIdentity).not.toHaveBeenCalled();
  });

  it('refuses a pending drain journal whose target activation is already recorded before SSH', async () => {
    const harness = await createKilledDrainHarness();
    const journal = recordSingleNodeDeploymentActivation(
      harness.input.journal,
      activationEvidence({ ...harness.fixture, desired: harness.target }),
    );
    await expect(
      harness.executor.inspectCoordinator({ ...harness.input, journal }),
    ).rejects.toThrow(/settled deployment release/);
    await expect(
      harness.executor.takeoverCoordinator({
        ...harness.takeoverInput,
        journal,
      }),
    ).rejects.toThrow(/settled deployment release/);
    expect(harness.readIdentity).not.toHaveBeenCalled();
  });

  it.each(['bootstrap', 'host-key'])(
    'rejects changed %s before reading the pending drain',
    async (field) => {
      const harness = await createKilledDrainHarness();
      if (field === 'bootstrap')
        harness.state.bootstrapIdentity = {
          ...harness.fixture.bootstrapIdentity,
          incarnationId: 'wrong-incarnation',
        };
      else
        harness.state.hostFingerprint = `SHA256:${Buffer.alloc(32, 99).toString('base64').replace(/=+$/u, '')}`;
      await expect(
        harness.executor.takeoverCoordinator(harness.takeoverInput),
      ).rejects.toThrow(/conflicts with durable authority/);
      expect(harness.coordinatorCalls).not.toHaveBeenCalled();
      expect(
        harness.runRemoteArgv.mock.calls.some(
          ([request]) => request.argv[2] === 'service',
        ),
      ).toBe(false);
    },
  );
});

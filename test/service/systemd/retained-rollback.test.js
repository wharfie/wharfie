import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { promises as fsp } from 'node:fs';
import net from 'node:net';
import path from 'node:path';

import {
  activationEvidence,
  createProcessOutcome,
  createSingleNodeStatusActiveJournal,
  createSingleNodeStatusAuthorityFixture,
  createSingleNodeStatusUpdateTarget,
} from '../../deployment/fixtures/single-node-status-fixture.js';
import { createCoordinatorQuiescenceBarrier } from '../../../src/ledger/coordinator-quiescence-barrier.js';
import {
  LEDGER_SERVICE_OWNERSHIP_SORT_KEY,
  createLedgerServiceId,
  createLedgerServiceLifecycle,
  createLedgerServiceOwnership,
  createLedgerServiceSessionId,
  getLedgerServiceLifecyclePartitionKey,
} from '../../../src/ledger/ledger-service-lifecycle.js';
import {
  LOCAL_APPLICATION_ACTIVATION_SORT_KEY,
  createLocalApplicationActivation,
  getLocalApplicationServiceStartFence,
} from '../../../src/ledger/local-application-activation.js';
import {
  createCoordinatorAuthority,
  createCoordinatorAuthorityToken,
} from '../../../src/ledger/coordinator-authority.js';
import {
  getLocalServiceSessionEndpoint,
  getLocalServiceSessionOwnerCommandEndpoint,
  getLocalServiceSessionPrincipalId,
  getLocalServiceSessionScopeId,
} from '../../../src/storage/local-service-session.js';
import { createLocalOwnerCommandServer } from '../../../src/service/local-owner-command.js';
import { createLedgerService } from '../../../src/service/ledger-service.js';
import {
  prepareSingleNodeDeploymentReleaseUpdate,
  recordSingleNodeDeploymentActivation,
  settleSingleNodeDeploymentReleaseTransition,
  validateSingleNodeDeploymentJournalSuccessor,
} from '../../../src/deployment/single-node-deployment-journal.js';
import { rollbackSingleNodeDeployment } from '../../../src/deployment/single-node-deployment-rollback.js';
import { SINGLE_NODE_RUNTIME_ACCOUNT } from '../../../src/deployment/single-node-runtime-account.js';
import { createSingleNodeRemoteExecutor } from '../../../src/deployment/single-node-remote-exec.js';
import { readSystemdUserServiceRuntimeState } from '../../../src/service/systemd/systemd-user-service-manager.js';
import {
  REVISION_ID,
  APP_ID,
  TARGET,
  createHarness,
  readActivationRecord,
  systemdMutations,
} from './manager-fixture.js';

describe('systemd user service manager', () => {
  describe('rollback from a release that cannot become healthy', () => {
    /** @type {Array<() => Promise<void>>} */
    const socketCleanups = [];
    afterEach(async () => {
      for (const close of socketCleanups.splice(0).reverse()) await close();
    });

    /**
     * Close the isolated adapter to persist the change before the next
     * manager invocation opens its own view.
     * @param {Record<string,any>} harness - Service harness.
     * @param {(store: ReturnType<typeof createCoordinatorAuthority>) => Promise<any>} work - One transaction.
     */
    async function withAuthority(harness, work) {
      const db = await harness.controlDBClient('lmdb', {
        path: harness.layout.controlPath,
      });
      try {
        return await work(
          createCoordinatorAuthority({
            db,
            tableName: harness.layout.executionLedgerTable,
          }),
        );
      } finally {
        await db.close();
      }
    }

    // Persist the actual lifecycle, claim and authority left by B. Run the
    // controller against serialized guest observations, including the first
    // preflight and an optional interruption after journaling, before dispatch.
    async function preLifecycleRollback(
      history = 'killed',
      killedDuring = 'READY',
      includeOther = false,
    ) {
      const a = await createSingleNodeStatusAuthorityFixture({ appId: APP_ID });
      const b = createSingleNodeStatusUpdateTarget(a, 'b');
      let journal = settleSingleNodeDeploymentReleaseTransition(
        recordSingleNodeDeploymentActivation(
          prepareSingleNodeDeploymentReleaseUpdate(
            createSingleNodeStatusActiveJournal(a),
            b.desired,
            true,
          ),
          activationEvidence({ ...a, ...b }),
        ),
      );
      const faults = {
        endpoint: '',
        interrupt: false,
        crash: '',
        race: '',
        duringScan: '',
        duringStop: '',
        pidDrift: false,
        busy: false,
      };
      let dispatches = 0;
      const h = await createHarness({
        useProductionControlDB: history === 'native',
        artifactBytes: Buffer.from('status Linux SEA payload'),
        listRuns: async () => {
          if (faults.duringScan) {
            if (faults.duringScan === 'pid') faults.pidDrift = true;
            else faults.endpoint = faults.duringScan;
            faults.duringScan = '';
          }
          return {
            items: faults.busy
              ? [
                  {
                    appId: APP_ID,
                    revisionId: b.revision.revisionId,
                    runId: 'new-work',
                    kind: 'workflow',
                    status: 'RUNNING',
                    version: 1,
                    lastSequence: 1,
                    createdAt: 1,
                    updatedAt: 1,
                  },
                ]
              : [],
          };
        },
      });
      let clock = 0;
      const operator = (/** @type {typeof a.revision} */ revision) =>
        h.createOperatorForTarget(TARGET, {
          fsOps: {
            ...fsp,
            rename: async (
              /** @type {string} */ from,
              /** @type {string} */ to,
            ) => {
              await fsp.rename(from, to);
              if (
                ((faults.crash === 'LINK' && to === h.layout.currentLink) ||
                  (faults.crash === 'RECEIPT' &&
                    to === h.layout.installationPath)) &&
                path.basename(await fsp.readlink(h.layout.currentLink)) ===
                  a.artifactRecord.artifactId
              ) {
                const point = faults.crash;
                faults.crash = '';
                throw new Error(`interrupted after ${point} rename`);
              }
            },
          },
          createLocalApplicationActivation: (
            /** @type {Parameters<typeof createLocalApplicationActivation>[0]} */ control,
          ) => {
            const store = createLocalApplicationActivation(control);
            const interruptAfter =
              (/** @type {string} */ method) =>
              async (/** @type {Record<string,any>} */ input) => {
                const result = await store[method](input);
                const { phase, transition } = result.activation;
                if (transition?.retryTarget && faults.crash === phase) {
                  faults.crash = '';
                  throw new Error(`interrupted after ${phase}`);
                }
                return result;
              };
            return {
              ...store,
              beginChange: interruptAfter('beginChange'),
              markQuiescent: interruptAfter('markQuiescent'),
              markSelected: interruptAfter('markSelected'),
              markActivating: interruptAfter('markActivating'),
              assertCanSelect: async (
                /** @type {Record<string,any>} */ input,
              ) => {
                await store.assertCanSelect(input);
                if (faults.race) {
                  faults.endpoint = faults.race;
                  faults.race = '';
                }
              },
            };
          },
          readEmbeddedRevisionRuntimePair: async () => ({
            revision,
            runtime: {
              appId: APP_ID,
              revisionId: revision.revisionId,
              target: TARGET,
            },
          }),
          monotonicNow: () => clock,
          wait: async (/** @type {number} */ ms) => {
            clock += ms;
          },
        });
      const retained = operator(a.revision);
      let other;
      if (includeOther) {
        await fsp.writeFile(h.artifactPath, 'unrelated Linux SEA payload');
        await retained.converge();
        other = JSON.parse(
          await fsp.readFile(h.layout.installationPath, 'utf8'),
        ).current;
        await fsp.writeFile(h.artifactPath, 'status Linux SEA payload');
      }
      await retained.converge();
      await fsp.writeFile(h.artifactPath, 'updated Linux SEA payload b');
      await operator(b.revision).converge();
      await fsp.writeFile(h.artifactPath, 'status Linux SEA payload');
      const serviceId = createLedgerServiceId({ appId: APP_ID });
      const sessionRoot = h.layout.sessionPath;
      const oldId = createLedgerServiceSessionId();
      const newId = createLedgerServiceSessionId();
      const identity = { serviceId, sessionRoot, sessionId: oldId };
      const command = getLocalServiceSessionOwnerCommandEndpoint(identity);
      const session = getLocalServiceSessionEndpoint(identity);
      const newSession = getLocalServiceSessionEndpoint({
        ...identity,
        sessionId: newId,
      });
      const bootId = createLedgerServiceSessionId();
      const native = history === 'native';
      const boot = { serviceId, sessionRoot, sessionId: bootId };
      const bootSession = getLocalServiceSessionEndpoint(boot);
      const bootCommand = getLocalServiceSessionOwnerCommandEndpoint(boot);
      /** @type {(() => Promise<void>) | undefined} */
      let stopBoot;
      async function bootSource(legacy = true) {
        const open = () =>
          h.controlDBClient('lmdb', { path: h.layout.controlPath });
        let db = await open();
        // An already-installed B can still admit the selected source while
        // QUIESCING. Model that old reader only for B's startup, leaving the
        // real pending record and every transaction condition in place.
        const reader = {
          ...db,
          get: async (/** @type {Record<string, any>} */ input) => {
            const row = await db.get(input);
            if (
              legacy &&
              row &&
              input.sortKeyValue === LOCAL_APPLICATION_ACTIVATION_SORT_KEY
            )
              delete row.unhealthy_rollback_id;
            return row;
          },
          transactionWrite: (/** @type {Record<string, any>} */ input) =>
            db.transactionWrite(input),
        };
        const stores = { tableName: h.layout.executionLedgerTable, db: reader };
        const resident = createLedgerService({
          ...boot,
          appId: APP_ID,
          artifactId: b.artifactRecord.artifactId,
          revisionId: b.revision.revisionId,
          lifecycle: createLedgerServiceLifecycle(stores),
          ownership: createLedgerServiceOwnership(stores),
          acquireSession: native
            ? undefined
            : async () => ({
                ...boot,
                endpoint: bootSession,
                ownerCommandEndpoint: bootCommand,
                release: async () => {},
              }),
        });
        try {
          await resident.start({ deferReady: true });
          const session = resident.getLocalOwner()?.commandSession;
          if (native && session) socketCleanups.push(session.release);
          const acquisitionFence = await getLocalApplicationServiceStartFence({
            ...stores,
            appId: APP_ID,
            artifactId: b.artifactRecord.artifactId,
            revisionId: b.revision.revisionId,
          });
          const coordinator = createCoordinatorAuthority({
            ...stores,
            acquisitionFence,
          });
          const { authority } = await coordinator.acquire({
            appId: APP_ID,
            coordinatorId: bootId,
            requestId: `coordinator-authority:acquire:${bootId}`,
          });
          const server = native
            ? await createLocalOwnerCommandServer({
                session,
                handleCommand: async () => {
                  throw new Error('Recovery must not submit a command to B.');
                },
              })
            : undefined;
          if (server) socketCleanups.push(server.close);
          await resident.markReady();
          h.state.active = true;
          stopBoot = async () => {
            db = await open();
            try {
              await resident.beginStopping();
              await server?.close();
              if (faults.duringStop !== 'held')
                await coordinator.release({
                  authority,
                  requestId: `coordinator-authority:release:${bootId}`,
                });
              await resident.stop();
              stopBoot = undefined;
            } finally {
              await db.close();
            }
          };
          return authority;
        } finally {
          await db.close();
        }
      }
      async function publishResident(
        /** @type {typeof a | typeof b} */ release,
      ) {
        const db = await h.controlDBClient('lmdb', {
          path: h.layout.controlPath,
        });
        try {
          const control = { db, tableName: h.layout.executionLedgerTable };
          const lifecycle = createLedgerServiceLifecycle(control);
          const ownership = createLedgerServiceOwnership(control);
          const coordinator = createCoordinatorAuthority(control);
          const sessionId = release === b ? oldId : newId;
          const owner = {
            serviceId,
            sessionId,
            scopeId:
              history === 'foreign'
                ? 'another-root'
                : getLocalServiceSessionScopeId({ sessionRoot }),
            principalId:
              history === 'principal'
                ? 'other-user'
                : getLocalServiceSessionPrincipalId(),
          };
          const expected = await ownership.getOwnership({ serviceId });
          if (release === a && history === 'killed')
            expect(expected).toMatchObject({
              sessionId: oldId,
              ownerKind: 'resident',
            });
          if (release === a) {
            // Run the resident's actual ownership and lifecycle path. Only
            // the candidate socket binding and transport are simulated.
            const resident = createLedgerService({
              appId: APP_ID,
              artifactId: a.artifactRecord.artifactId,
              revisionId: a.revision.revisionId,
              lifecycle,
              ownership,
              sessionId,
              sessionRoot,
              acquireSession: async () => ({
                serviceId,
                sessionId,
                sessionRoot,
                endpoint: newSession,
                ownerCommandEndpoint:
                  getLocalServiceSessionOwnerCommandEndpoint({
                    serviceId,
                    sessionId,
                    sessionRoot,
                  }),
                release: async () => {},
              }),
            });
            await resident.start({ deferReady: true });
            await coordinator.acquire({
              appId: APP_ID,
              coordinatorId: sessionId,
              requestId: `acquire-${sessionId}`,
            });
            await resident.markReady();
            return;
          }
          const claimed = await ownership.claimOwnership({
            ...owner,
            appId: APP_ID,
            ownerKind: 'resident',
            expected,
          });
          const started = await lifecycle.start({
            appId: APP_ID,
            serviceId,
            sessionId,
            artifactId: release.artifactRecord.artifactId,
            revisionId: release.revision.revisionId,
          });
          const token = {
            serviceId,
            sessionId,
            generation: started.lifecycle.generation,
          };
          const acquired = await coordinator.acquire({
            appId: APP_ID,
            coordinatorId: sessionId,
            requestId: `acquire-${sessionId}`,
          });
          if (killedDuring !== 'STARTING') await lifecycle.markReady(token);
          if (killedDuring === 'STOPPING') await lifecycle.markStopping(token);
          if (history === 'stopped' || history === 'native') {
            await lifecycle.markStopping(token);
            await coordinator.release({
              authority: createCoordinatorAuthorityToken(acquired.authority),
              requestId: 'resident-release',
            });
            await lifecycle.markStopped(token);
            await ownership.releaseOwnership({
              ...owner,
              generation: claimed.ownership.generation,
            });
          } else if (history !== 'held') {
            const successor = await coordinator.takeover({
              appId: APP_ID,
              observedAuthority: acquired.authority,
              coordinatorId: 'temporary',
              requestId: 'takeover',
              confirmAuthorityReplacement: true,
            });
            await coordinator.release({
              authority: createCoordinatorAuthorityToken(successor.authority),
              requestId: 'temporary-release',
            });
            if (history === 'mismatched claim')
              await ownership.claimOwnership({
                ...owner,
                sessionId: createLedgerServiceSessionId(),
                appId: APP_ID,
                ownerKind: 'resident',
                expected: claimed.ownership,
              });
          }
        } finally {
          await db.close();
        }
      }
      if (history !== 'empty') await publishResident(b);
      const run = h.execute.getMockImplementation();
      h.execute.mockImplementation(
        async (/** @type {string} */ program, /** @type {string[]} */ args) => {
          if (args[1] === 'stop') h.state.restartPending = false;
          if (args[1] === 'stop' && stopBoot) {
            if (faults.crash === 'BEFORE STOP') {
              faults.crash = '';
              throw new Error('interrupted before stopping B');
            }
            await stopBoot();
          }
          const result = await run(program, args);
          if (native && stopBoot && args.includes('--property=MainPID'))
            return {
              ...result,
              stdout: result.stdout.replace(
                'MainPID=4321',
                `MainPID=${process.pid}`,
              ),
            };
          if (faults.pidDrift && args.includes('--property=MainPID'))
            return {
              ...result,
              stdout: result.stdout.replace('MainPID=4321', 'MainPID=5678'),
            };
          if (args[1] === 'stop' && faults.duringStop) {
            if (faults.duringStop === 'busy') faults.busy = true;
            faults.endpoint = faults.duringStop;
            faults.duringStop = '';
          }
          if (args[1] === 'stop' && faults.crash === 'AFTER STOP') {
            faults.crash = '';
            throw new Error('lost stop response');
          }
          if (
            args[1] === 'start' &&
            (await fsp.readlink(h.layout.currentLink)).endsWith(
              a.artifactRecord.artifactId,
            )
          ) {
            await publishResident(a);
            if (faults.crash === 'RUNNING') {
              faults.crash = '';
              throw new Error('lost start response after A published READY');
            }
          }
          return result;
        },
      );
      // Only the two sockets owned by the isolated native B are real.
      const connect = net.createConnection;
      const connections = jest
        .spyOn(net, 'createConnection')
        .mockImplementation((endpoint) => {
          if (native && (endpoint === bootSession || endpoint === bootCommand))
            return connect(endpoint);
          const socket = new net.Socket();
          const fault = faults.endpoint;
          queueMicrotask(() => {
            if (
              endpoint === newSession ||
              (endpoint === bootSession &&
                ((stopBoot && fault !== 'no liveness') ||
                  fault === 'boot session')) ||
              (fault === 'live PID' && endpoint === session)
            ) {
              socket.emit('connect');
              socket.emit(
                'data',
                Buffer.from(
                  JSON.stringify({
                    schemaVersion: 1,
                    kind: 'wharfie.local-service-session.identity',
                    processId: fault === 'wrong PID' ? 5432 : 4321,
                  }),
                ),
              );
              socket.emit('end');
            } else if (
              (endpoint === bootCommand &&
                ((stopBoot && fault !== 'unknown command') ||
                  fault === 'boot command')) ||
              (fault === 'session' && endpoint === session) ||
              (fault === 'command' && endpoint === command) ||
              (fault === 'after stop' &&
                !h.state.active &&
                endpoint === command)
            ) {
              socket.emit('connect');
              socket.emit('end');
            } else {
              socket.emit(
                'error',
                Object.assign(new Error('probe'), {
                  code:
                    (fault === 'unknown' && endpoint === command) ||
                    (fault === 'unknown command' && endpoint === bootCommand) ||
                    (fault === 'unknown session' && endpoint === session)
                      ? 'EACCES'
                      : 'ECONNREFUSED',
                }),
              );
            }
          });
          return socket;
        });
      h.readRuntimeState.mockImplementation(readSystemdUserServiceRuntimeState);
      const inspect = () => retained.status({ retainedTransition: true });
      const pathA = journal.release.rollback.artifact.remotePath;
      const uid = SINGLE_NODE_RUNTIME_ACCOUNT.uid;
      const runRemoteArgv = async (/** @type {{argv:string[]}} */ { argv }) => {
        const ok = (/** @type {string} */ stdout) =>
          createProcessOutcome({ stdout });
        switch (argv[0]) {
          case '/usr/bin/cat':
            return ok(JSON.stringify(a.bootstrapIdentity));
          case '/usr/bin/realpath':
            return ok(`${pathA}\n`);
          case '/usr/bin/find':
            return ok(
              argv.includes('-mindepth')
                ? [
                    'app-sea',
                    'f',
                    a.artifactRecord.size,
                    '500',
                    uid,
                    '1',
                    '',
                  ].join('\0')
                : `d:700:${uid}`,
            );
          case '/usr/bin/sha256sum':
            return ok(
              `${Buffer.from(a.artifactRecord.byteDigest.value, 'base64url').toString('hex')}  ${pathA}\n`,
            );
          case '/usr/bin/test':
            return ok('');
          default:
            expect(argv[0]).toBe(pathA);
            expect(argv[4]).toBe('--retained-transition');
            if (argv[3] === 'status')
              return ok(JSON.stringify(await inspect()));
            expect(argv[3]).toBe('converge');
            expect(argv[5]).toBe(journal.release.rollbackRequestId);
            dispatches++;
            return ok(
              JSON.stringify(
                await retained.converge({ retainedTransition: argv[5] }),
              ),
            );
        }
      };
      const invoke = (/** @type {'rollback'|'recover'} */ operation) =>
        rollbackSingleNodeDeployment(
          { journal, appId: APP_ID, dataRoot: h.dataRoot },
          operation,
          {
            acquireOperationLock: async () => async () => {},
            createJournalStore: () => ({
              read: async () => journal,
              commit: async (
                /** @type {{next: typeof journal}} */ { next },
              ) => {
                journal = validateSingleNodeDeploymentJournalSuccessor(
                  journal,
                  next,
                );
                if (faults.interrupt) {
                  faults.interrupt = false;
                  throw new Error('controller interrupted');
                }
                return journal;
              },
            }),
            prepareRemoteRollback: createSingleNodeRemoteExecutor({
              readIdentity: async () => a.sshIdentity,
              readHostKey: async () => journal.sshHost,
              createTransport: () => ({ runRemoteArgv }),
            }).prepareRollback,
          },
        );
      h.calls.length = 0;
      return {
        a,
        b,
        h,
        inspect,
        retained,
        faults,
        invoke,
        connections,
        session,
        command,
        bootSource,
        other,
        autoStart: () => publishResident(a),
        dispatches: () => dispatches,
        release: () => journal.release,
        elapsed: () => clock,
      };
    }

    async function readySourceRollback(history = 'stopped') {
      const fixture = await preLifecycleRollback(history);
      const { h, b, invoke, faults, inspect, release, bootSource } = fixture;
      faults.crash = 'QUIESCING';
      await expect(invoke('rollback')).rejects.toThrow();
      const requestId = release().rollbackRequestId;
      const pending = await readActivationRecord(h);
      expect(pending).toMatchObject({
        phase: 'QUIESCING',
        transition: { transitionId: requestId, retryTarget: true },
      });
      const authority = await bootSource();
      const boot = await inspect();
      expect(boot).toMatchObject({
        activation: { phase: 'QUIESCING' },
        drainGeneration: { residentHealth: 'healthy' },
        retainedTransition: { readySource: true },
        runtime: {
          artifactId: b.artifactRecord.artifactId,
          status: 'READY',
          currentOwner: true,
          ownerKind: 'resident',
          session: 'active',
          processId: history === 'native' ? process.pid : 4321,
        },
      });
      expect(JSON.stringify(boot)).not.toContain(authority.coordinatorId);
      expect(JSON.stringify(boot)).not.toContain(authority.authorityId);
      h.calls.length = 0;
      return { ...fixture, authority, pending, requestId };
    }

    it.each(['remote', 'direct'])(
      'gracefully stops exact READY B at QUIESCING (%s)',
      async (entry) => {
        const { h, a, invoke, retained, release, requestId, inspect } =
          await readySourceRollback('native');
        expect(
          (
            await fsp.stat(path.join(h.layout.controlPath, 'lmdb', 'data.mdb'))
          ).isFile(),
        ).toBe(true);
        if (entry === 'direct')
          await expect(
            retained.converge({ retainedTransition: requestId }),
          ).resolves.toMatchObject({
            outcome: 'target-active',
            activeArtifactId: a.artifactRecord.artifactId,
          });
        await expect(invoke('recover')).resolves.toMatchObject({
          status: 'active',
          artifactId: a.artifactRecord.artifactId,
          requestId,
        });
        expect(
          systemdMutations(h.calls)
            .map(({ args }) => args[1])
            .filter((op) => ['stop', 'start'].includes(op)),
        ).toEqual(['stop', 'start']);
        expect(await inspect()).toMatchObject({
          activation: { phase: 'ACTIVE' },
          health: 'healthy',
        });
        expect(release().transition).toBeNull();
      },
      30_000,
    );

    it('blocks a new B owner, start and coordinator fence at target-only QUIESCING', async () => {
      const { h, a, b, invoke, faults, release, bootSource, inspect } =
        await preLifecycleRollback('stopped');
      faults.crash = 'QUIESCING';
      await expect(invoke('rollback')).rejects.toThrow();
      const requestId = release().rollbackRequestId;
      await expect(bootSource(false)).rejects.toThrow(
        /local writer acquisition is closed/,
      );
      const db = await h.controlDBClient('lmdb', {
        path: h.layout.controlPath,
        readOnly: true,
      });
      try {
        await expect(
          getLocalApplicationServiceStartFence({
            db,
            tableName: h.layout.executionLedgerTable,
            appId: APP_ID,
            artifactId: b.artifactRecord.artifactId,
            revisionId: b.revision.revisionId,
          }),
        ).rejects.toThrow(/closed for service-start/);
      } finally {
        await db.close();
      }
      expect(await inspect()).toMatchObject({
        activation: { phase: 'QUIESCING' },
        runtime: { status: 'STOPPED', currentOwner: false },
      });
      await expect(invoke('recover')).resolves.toMatchObject({
        requestId,
        status: 'active',
        artifactId: a.artifactRecord.artifactId,
      });
    }, 30_000);

    it.each(['BEFORE STOP', 'AFTER STOP'])(
      'retries interrupted READY B shutdown at QUIESCING (%s)',
      async (point) => {
        const { h, a, invoke, faults, release, requestId, pending, inspect } =
          await readySourceRollback();
        faults.crash = point;
        await expect(invoke('recover')).rejects.toThrow();
        expect(faults.crash).toBe('');
        expect(await readActivationRecord(h)).toEqual(pending);
        expect(release().rollbackRequestId).toBe(requestId);
        expect((await inspect()).runtime.status).toBe(
          point === 'BEFORE STOP' ? 'READY' : 'STOPPED',
        );
        h.calls.length = 0;
        await expect(invoke('recover')).resolves.toMatchObject({
          requestId,
          status: 'active',
          artifactId: a.artifactRecord.artifactId,
        });
        expect(
          systemdMutations(h.calls)
            .map(({ args }) => args[1])
            .filter((op) => ['stop', 'start'].includes(op)),
        ).toEqual(point === 'BEFORE STOP' ? ['stop', 'start'] : ['start']);
      },
      30_000,
    );

    it.each([
      'wrong PID',
      'no liveness',
      'unknown command',
      'busy',
      'scope',
      'principal',
      'manual',
      'session mismatch',
      'competing authority',
      'same-ID takeover',
      'same-ID reacquisition',
      'released authority',
      'closed admission',
      'unit drift',
      'release drift',
    ])(
      'refuses unsafe READY B at QUIESCING (%s)',
      async (fault) => {
        const {
          h,
          a,
          b,
          invoke,
          faults,
          requestId,
          pending,
          authority,
          retained,
          dispatches,
        } = await readySourceRollback();
        faults.endpoint = fault;
        faults.busy = fault === 'busy';
        if (fault === 'unit drift') h.state.dropInPaths = '/unknown.conf';
        if (fault === 'release drift')
          await fsp.unlink(
            path.join(
              h.layout.releasesRoot,
              a.artifactRecord.artifactId,
              'app',
            ),
          );
        if (fault === 'competing authority' || fault === 'same-ID takeover')
          await withAuthority(h, (store) =>
            store.takeover({
              appId: APP_ID,
              observedAuthority: authority,
              coordinatorId:
                fault === 'same-ID takeover'
                  ? authority.coordinatorId
                  : 'another',
              requestId: 'replace-boot',
              confirmAuthorityReplacement: true,
            }),
          );
        if (fault === 'same-ID reacquisition' || fault === 'released authority')
          await withAuthority(h, async (store) => {
            await store.release({ authority, requestId: 'release-boot' });
            if (fault === 'same-ID reacquisition')
              await store.acquire({
                appId: APP_ID,
                coordinatorId: authority.coordinatorId,
                requestId: 'acquire-another-epoch',
              });
          });
        if (
          [
            'scope',
            'principal',
            'manual',
            'session mismatch',
            'closed admission',
          ].includes(fault)
        ) {
          const db = await h.controlDBClient('lmdb', {
            path: h.layout.controlPath,
          });
          const tableName = h.layout.executionLedgerTable;
          try {
            if (fault === 'closed admission')
              await createCoordinatorQuiescenceBarrier({ db, tableName }).close(
                {
                  authority,
                  requestId: 'close-during-recovery',
                  predecessor: null,
                },
              );
            else {
              const serviceId = createLedgerServiceId({ appId: APP_ID });
              const key = {
                tableName,
                keyName: 'run_id',
                keyValue: getLedgerServiceLifecyclePartitionKey(serviceId),
                sortKeyName: 'sort_key',
                sortKeyValue: LEDGER_SERVICE_OWNERSHIP_SORT_KEY,
              };
              const record = await db.get(key);
              if (fault === 'scope') record.scope_id = 'another-root';
              if (fault === 'principal') record.principal_id = 'other-user';
              if (fault === 'manual') record.owner_kind = 'manual';
              if (fault === 'session mismatch')
                record.session_id = createLedgerServiceSessionId();
              await db.put({
                tableName,
                keyName: key.keyName,
                sortKeyName: key.sortKeyName,
                record,
              });
            }
          } finally {
            await db.close();
          }
        }
        await expect(invoke('recover')).rejects.toThrow();
        if (fault !== 'busy') expect(dispatches()).toBe(1);
        await expect(
          retained.converge({ retainedTransition: requestId }),
        ).rejects.toThrow();
        expect(systemdMutations(h.calls)).toEqual([]);
        expect(await readActivationRecord(h)).toEqual(pending);
        expect(path.basename(await fsp.readlink(h.layout.currentLink))).toBe(
          b.artifactRecord.artifactId,
        );
      },
      30_000,
    );

    it.each(['pid', 'unknown command'])(
      'revalidates READY B after the locked work scan (%s)',
      async (fault) => {
        const { h, retained, requestId, pending, faults } =
          await readySourceRollback();
        const run = h.execute.getMockImplementation();
        h.execute.mockImplementation(
          async (
            /** @type {string} */ program,
            /** @type {string[]} */ args,
          ) => {
            const result = await run(program, args);
            if (args.includes('--property=UnitPath')) {
              if (fault === 'pid') faults.pidDrift = true;
              else faults.endpoint = fault;
            }
            return result;
          },
        );
        await expect(
          retained.converge({ retainedTransition: requestId }),
        ).rejects.toThrow(/changed/);
        expect(systemdMutations(h.calls)).toEqual([]);
        expect(await readActivationRecord(h)).toEqual(pending);
      },
      30_000,
    );

    it.each([
      'boot session',
      'boot command',
      'unknown command',
      'held',
      'busy',
    ])(
      'rechecks graceful READY B release and blocks retries at QUIESCING (%s)',
      async (fault) => {
        const {
          h,
          a,
          b,
          invoke,
          faults,
          retained,
          requestId,
          pending,
          authority,
        } = await readySourceRollback();
        faults.duringStop = fault;
        await expect(invoke('recover')).rejects.toThrow();
        expect(systemdMutations(h.calls).map(({ args }) => args[1])).toEqual([
          'stop',
        ]);
        await expect(invoke('recover')).rejects.toThrow();
        await expect(
          retained.converge({ retainedTransition: requestId }),
        ).rejects.toThrow();
        expect(systemdMutations(h.calls).map(({ args }) => args[1])).toEqual([
          'stop',
        ]);
        expect(await readActivationRecord(h)).toEqual(pending);
        expect(path.basename(await fsp.readlink(h.layout.currentLink))).toBe(
          b.artifactRecord.artifactId,
        );
        faults.endpoint = '';
        faults.busy = false;
        if (fault === 'held')
          await withAuthority(h, (store) =>
            store.release({ authority, requestId: 'release-after-stop' }),
          );
        await expect(invoke('recover')).resolves.toMatchObject({
          requestId,
          status: 'active',
          artifactId: a.artifactRecord.artifactId,
        });
      },
      30_000,
    );

    it.each([
      ['QUIESCING', 'READY', 'session'],
      ['QUIESCENT', 'READY', 'unknown'],
      ['QUIESCING', 'STARTING', 'unknown'],
      ['QUIESCENT', 'STOPPING', 'command'],
      ['QUIESCENT', 'STARTING', 'busy'],
      ['QUIESCING', 'STOPPING', 'busy'],
      ['QUIESCENT', 'READY', 'live PID'],
      ['SELECTED', 'READY', 'session'],
      ['SELECTED', 'STOPPING', 'unknown session'],
      ['ACTIVATING', 'READY', 'command'],
      ['ACTIVATING', 'STARTING', 'command'],
      ['ACTIVATING', 'STOPPING', 'unknown'],
      ['ACTIVATING', 'READY', 'live PID'],
    ])(
      'rechecks the stopped source at %s after SIGKILL during %s (%s)',
      async (phase, killedDuring, fault) => {
        const {
          h,
          a,
          b,
          inspect,
          retained,
          invoke,
          faults,
          release,
          command,
          connections,
          dispatches,
        } = await preLifecycleRollback('killed', killedDuring);
        const before = await inspect();
        expect(before.runtime.status).toBe(killedDuring);
        const requestId = before.retainedTransition.next;
        faults.crash = phase;
        await expect(invoke('rollback')).rejects.toThrow();
        const pending = await readActivationRecord(h);
        const selected = ['SELECTED', 'ACTIVATING'].includes(phase) ? a : b;
        expect(pending).toMatchObject({
          phase,
          selected: { artifactId: selected.artifactRecord.artifactId },
          transition: { transitionId: requestId, retryTarget: true },
        });
        const prior = await fsp.readlink(h.layout.currentLink);
        h.calls.length = 0;
        connections.mockClear();
        faults.endpoint = fault;
        faults.busy = fault === 'busy';
        h.state.active = fault === 'live PID';
        await expect(invoke('recover')).rejects.toThrow();
        if (fault !== 'busy') expect(dispatches()).toBe(1);
        if (fault === 'unknown' || fault === 'command')
          expect(connections).toHaveBeenCalledWith(command);
        // Bypass the controller preflight as a delayed dispatch could.
        await expect(
          retained.converge({ retainedTransition: requestId }),
        ).rejects.toThrow();
        expect(await readActivationRecord(h)).toEqual(pending);
        expect(await fsp.readlink(h.layout.currentLink)).toBe(prior);
        expect(systemdMutations(h.calls)).toEqual([]);
        expect(release().rollbackRequestId).toBe(requestId);
        faults.endpoint = '';
        faults.busy = false;
        h.state.active = false;
        await expect(invoke('recover')).resolves.toMatchObject({
          status: 'active',
          artifactId: a.artifactRecord.artifactId,
          requestId,
        });
        expect(release().transition).toBeNull();
      },
      30_000,
    );

    it.each(['command', 'session', 'unknown', 'unknown session'])(
      'fences automatic A at ACTIVATING after B released ownership (%s)',
      async (fault) => {
        const {
          h,
          a,
          b,
          invoke,
          faults,
          release,
          inspect,
          autoStart,
          retained,
        } = await preLifecycleRollback('stopped');
        faults.crash = 'ACTIVATING';
        await expect(invoke('rollback')).rejects.toThrow();
        const requestId = release().rollbackRequestId;
        const pending = await readActivationRecord(h);
        const before = await inspect();
        expect(before).toMatchObject({
          activation: { phase: 'ACTIVATING' },
          runtime: {
            artifactId: b.artifactRecord.artifactId,
            status: 'STOPPED',
            currentOwner: false,
          },
        });
        h.calls.length = 0;
        faults.endpoint = fault;
        await expect(invoke('recover')).rejects.toThrow();
        await expect(
          retained.converge({ retainedTransition: requestId }),
        ).rejects.toThrow();
        await expect(autoStart()).rejects.toThrow();
        expect(systemdMutations(h.calls)).toEqual([]);
        expect(await readActivationRecord(h)).toEqual(pending);
        await expect(invoke('recover')).rejects.toThrow();
        faults.endpoint = '';
        expect((await inspect()).runtime).toEqual(before.runtime);
        await autoStart();
        h.state.active = true;
        await expect(invoke('recover')).resolves.toMatchObject({
          status: 'active',
          requestId,
          artifactId: a.artifactRecord.artifactId,
        });
        expect(systemdMutations(h.calls)).toEqual([]);
      },
      30_000,
    );

    it.each(['command', 'unknown', 'session'])(
      'vetoes a late %s endpoint during the last ACTIVATING work scan',
      async (fault) => {
        const { h, a, b, invoke, faults, release, inspect, autoStart } =
          await preLifecycleRollback();
        faults.crash = 'ACTIVATING';
        await expect(invoke('rollback')).rejects.toThrow();
        const pending = await readActivationRecord(h);
        const requestId = release().rollbackRequestId;
        h.calls.length = 0;
        faults.duringScan = fault;
        await expect(invoke('recover')).rejects.toThrow();
        expect(faults.endpoint).toBe(fault);
        expect(systemdMutations(h.calls)).toEqual([]);
        // A systemd restart can bypass the driver but not the resident's
        // own claim fence. It must leave B's old generation untouched.
        await expect(autoStart()).rejects.toThrow();
        expect(await readActivationRecord(h)).toEqual(pending);
        expect((await inspect()).runtime).toMatchObject({
          artifactId: b.artifactRecord.artifactId,
          ownerGeneration: 1,
        });
        faults.endpoint = '';
        await expect(invoke('recover')).resolves.toMatchObject({
          status: 'active',
          artifactId: a.artifactRecord.artifactId,
          requestId,
        });
      },
      30_000,
    );

    it.each([
      ['QUIESCING', 'killed'],
      ['QUIESCENT', 'killed'],
      ['SELECTED', 'killed'],
      ['QUIESCING', 'stopped'],
      ['QUIESCENT', 'empty'],
      ['SELECTED', 'stopped'],
    ])(
      'stops the exact enabled unit after a reboot at %s (%s)',
      async (phase, history) => {
        const { h, a, b, invoke, faults, release, inspect } =
          await preLifecycleRollback(history);
        faults.crash = phase;
        await expect(invoke('rollback')).rejects.toThrow();
        const requestId = release().rollbackRequestId;
        h.state.active = true;
        const boot = await inspect();
        expect(boot).toMatchObject({
          activation: { phase },
          retainedTransition: { pending: requestId, retryTarget: true },
          systemd: {
            unitFileState: 'enabled',
            activeState: 'active',
            subState: 'running',
            mainPid: 4321,
          },
          installation: {
            activeArtifactId: (phase === 'SELECTED' ? a : b).artifactRecord
              .artifactId,
          },
        });
        h.calls.length = 0;
        await expect(invoke('recover')).resolves.toMatchObject({
          status: 'active',
          artifactId: a.artifactRecord.artifactId,
          requestId,
        });
        expect(
          systemdMutations(h.calls)
            .map(({ args }) => args[1])
            .filter((operation) => ['stop', 'start'].includes(operation)),
        ).toEqual(['stop', 'start']);
        expect(release().transition).toBeNull();
      },
      30_000,
    );

    it.each(
      ['LINK', 'RECEIPT'].flatMap((point) =>
        ['running', 'auto-restart', 'failed', 'inactive'].map((state) => [
          point,
          state,
        ]),
      ),
    )(
      'recovers QUIESCENT after the A %s rename with a %s unit',
      async (point, state) => {
        const { h, a, b, invoke, faults, release, inspect } =
          await preLifecycleRollback('stopped');
        faults.crash = point;
        await expect(invoke('rollback')).rejects.toThrow();
        expect(faults.crash).toBe('');
        const requestId = release().rollbackRequestId;
        const selected = await fsp.lstat(h.layout.currentLink);
        expect(path.basename(await fsp.readlink(h.layout.currentLink))).toBe(
          a.artifactRecord.artifactId,
        );
        h.state.active = state === 'running' || state === 'failed';
        h.state.restartPending = state === 'auto-restart';
        if (state === 'failed') h.state.systemdMode = 'failed';
        expect(await inspect()).toMatchObject({
          activation: {
            phase: 'QUIESCENT',
            selected: { artifactId: b.artifactRecord.artifactId },
          },
          retainedTransition: {
            pending: requestId,
            retryTarget: true,
            publication: point === 'LINK' ? 'selector' : 'receipt',
          },
          systemd: {
            activeState:
              state === 'running'
                ? 'active'
                : state === 'auto-restart'
                  ? 'activating'
                  : state,
          },
          installation: {
            activeArtifactId: (point === 'LINK' ? b : a).artifactRecord
              .artifactId,
          },
          integrity: { status: 'invalid' },
          runtime: {
            status: 'STOPPED',
            session: 'absent',
            currentOwner: false,
          },
        });
        h.calls.length = 0;
        await expect(invoke('recover')).resolves.toMatchObject({
          status: 'active',
          artifactId: a.artifactRecord.artifactId,
          requestId,
        });
        const mutations = systemdMutations(h.calls).map(({ args }) => args[1]);
        expect(
          mutations.filter((operation) =>
            ['stop', 'start', 'reset-failed'].includes(operation),
          ),
        ).toEqual(
          state === 'inactive'
            ? ['start']
            : state === 'failed'
              ? ['stop', 'reset-failed', 'start']
              : ['stop', 'start'],
        );
        expect((await fsp.lstat(h.layout.currentLink)).ino).toBe(selected.ino);
        expect(await inspect()).toMatchObject({
          activation: { phase: 'ACTIVE' },
          installation: {
            activeArtifactId: a.artifactRecord.artifactId,
            previousArtifactId: b.artifactRecord.artifactId,
          },
          integrity: { status: 'verified' },
        });
        expect(release().transition).toBeNull();
      },
      30_000,
    );

    it.each([
      ['LINK', 'foreign link'],
      ['RECEIPT', 'foreign receipt'],
      ['RECEIPT', 'link back to B'],
      ['LINK', 'changed record'],
      ['LINK', 'command'],
      ['RECEIPT', 'unknown'],
    ])(
      'rejects a QUIESCENT reboot after the %s rename with %s',
      async (point, fault) => {
        const { h, b, invoke, retained, faults, release, other, dispatches } =
          await preLifecycleRollback(
            'killed',
            'READY',
            fault.startsWith('foreign'),
          );
        faults.crash = point;
        await expect(invoke('rollback')).rejects.toThrow();
        expect(faults.crash).toBe('');
        const pending = await readActivationRecord(h);
        const requestId = release().rollbackRequestId;
        expect(pending?.phase).toBe('QUIESCENT');
        const { currentLink, installationPath } = h.layout;
        if (fault === 'foreign link' || fault === 'link back to B') {
          await fsp.unlink(currentLink);
          await fsp.symlink(
            path.join(
              'releases',
              fault === 'foreign link'
                ? other.artifactId
                : b.artifactRecord.artifactId,
            ),
            currentLink,
          );
        } else if (fault === 'foreign receipt' || fault === 'changed record') {
          const receipt = JSON.parse(
            await fsp.readFile(installationPath, 'utf8'),
          );
          if (fault === 'foreign receipt') receipt.previous = other;
          else receipt.current.size++;
          await fsp.writeFile(installationPath, JSON.stringify(receipt));
        } else faults.endpoint = fault;
        const link = await fsp.readlink(currentLink);
        const bytes = await fsp.readFile(installationPath);
        h.state.active = true;
        h.calls.length = 0;
        await expect(invoke('recover')).rejects.toThrow();
        expect(dispatches()).toBe(1);
        await expect(
          retained.converge({ retainedTransition: requestId }),
        ).rejects.toThrow();
        expect(systemdMutations(h.calls)).toEqual([]);
        expect(await readActivationRecord(h)).toEqual(pending);
        expect(await fsp.readlink(currentLink)).toBe(link);
        expect(await fsp.readFile(installationPath)).toEqual(bytes);
      },
      30_000,
    );

    it('rechecks the same QUIESCENT publication after stop before finishing the receipt', async () => {
      const { h, a, b, faults, invoke, release, retained } =
        await preLifecycleRollback();
      faults.crash = 'LINK';
      await expect(invoke('rollback')).rejects.toThrow();
      const pending = await readActivationRecord(h);
      const requestId = release().rollbackRequestId;
      const { currentLink, installationPath } = h.layout;
      const bytes = await fsp.readFile(installationPath);
      const run = h.execute.getMockImplementation();
      h.execute.mockImplementation(
        async (/** @type {string} */ program, /** @type {string[]} */ args) => {
          const result = await run(program, args);
          if (args[1] === 'stop') {
            // A B link and B receipt would each be valid at the start of
            // recovery, but the selector cannot move during the stop.
            await fsp.unlink(currentLink);
            await fsp.symlink(
              path.join('releases', b.artifactRecord.artifactId),
              currentLink,
            );
          }
          return result;
        },
      );
      h.state.active = true;
      h.calls.length = 0;
      await expect(
        retained.converge({ retainedTransition: requestId }),
      ).rejects.toThrow(/publication changed/);
      expect(systemdMutations(h.calls).map(({ args }) => args[1])).toEqual([
        'stop',
      ]);
      expect(await readActivationRecord(h)).toEqual(pending);
      expect(await fsp.readFile(installationPath)).toEqual(bytes);
      expect(path.basename(await fsp.readlink(currentLink))).toBe(
        b.artifactRecord.artifactId,
      );
      h.execute.mockImplementation(run);
      await fsp.unlink(currentLink);
      await fsp.symlink(
        path.join('releases', a.artifactRecord.artifactId),
        currentLink,
      );
      h.state.active = true;
      await expect(invoke('recover')).resolves.toMatchObject({
        requestId,
        status: 'active',
        artifactId: a.artifactRecord.artifactId,
      });
    }, 30_000);

    it.each(['QUIESCENT', 'SELECTED'])(
      'refuses to stop a PID that changes during the %s reboot preflight',
      async (phase) => {
        const { h, invoke, faults, release } = await preLifecycleRollback();
        faults.crash = phase;
        await expect(invoke('rollback')).rejects.toThrow();
        const pending = await readActivationRecord(h);
        const link = await fsp.readlink(h.layout.currentLink);
        h.state.active = true;
        h.calls.length = 0;
        faults.duringScan = 'pid';
        await expect(invoke('recover')).rejects.toThrow();
        expect(faults.pidDrift).toBe(true);
        expect(systemdMutations(h.calls)).toEqual([]);
        expect(await fsp.readlink(h.layout.currentLink)).toBe(link);
        expect(await readActivationRecord(h)).toEqual(pending);
        expect(release().rollbackRequestId).toBe(
          pending?.transition.transitionId,
        );
      },
      30_000,
    );

    it.each([
      ['QUIESCING', 'session'],
      ['QUIESCENT', 'unknown'],
      ['SELECTED', 'command'],
      ['QUIESCENT', 'foreign unit'],
      ['SELECTED', 'drop-in'],
      ['QUIESCENT', 'disabled'],
      ['QUIESCENT', 'damaged release'],
      ['SELECTED', 'busy'],
      ['QUIESCENT', 'unknown manager'],
      ['SELECTED', 'damaged source'],
      ['QUIESCING', 'stale manager'],
      ['QUIESCENT', 'edited unit'],
      ['SELECTED', 'selector drift'],
    ])(
      'leaves an unverified reboot at %s alone (%s)',
      async (phase, fault) => {
        const { h, a, b, retained, invoke, faults, release } =
          await preLifecycleRollback();
        faults.crash = phase;
        await expect(invoke('rollback')).rejects.toThrow();
        const pending = await readActivationRecord(h);
        const requestId = release().rollbackRequestId;
        h.calls.length = 0;
        h.state.active = true;
        faults.endpoint = fault;
        faults.busy = fault === 'busy';
        if (fault === 'foreign unit')
          h.state.fragmentPath = '/etc/systemd/user/foreign.service';
        if (fault === 'drop-in') h.state.dropInPaths = '/foreign.conf';
        if (fault === 'disabled') h.state.enabled = false;
        if (fault === 'unknown manager') h.state.failUnitPath = true;
        if (fault === 'stale manager') h.state.needDaemonReload = true;
        if (fault === 'edited unit')
          await fsp.appendFile(h.layout.unitPath, '# drift\n');
        if (fault === 'damaged source')
          await fsp.unlink(
            path.join(
              h.layout.releasesRoot,
              b.artifactRecord.artifactId,
              'app',
            ),
          );
        if (fault === 'damaged release')
          await fsp.unlink(
            path.join(
              h.layout.releasesRoot,
              a.artifactRecord.artifactId,
              'app',
            ),
          );
        if (fault === 'selector drift') {
          await fsp.unlink(h.layout.currentLink);
          await fsp.symlink(
            path.join('releases', b.artifactRecord.artifactId),
            h.layout.currentLink,
          );
        }
        const link = await fsp.readlink(h.layout.currentLink);
        await expect(invoke('recover')).rejects.toThrow();
        await expect(
          retained.converge({ retainedTransition: requestId }),
        ).rejects.toThrow();
        expect(systemdMutations(h.calls)).toEqual([]);
        expect(await fsp.readlink(h.layout.currentLink)).toBe(link);
        expect(await readActivationRecord(h)).toEqual(pending);
      },
      30_000,
    );

    it('rechecks the command listener after stopping a verified reboot', async () => {
      const { h, b, invoke, faults } = await preLifecycleRollback();
      faults.crash = 'QUIESCENT';
      await expect(invoke('rollback')).rejects.toThrow();
      const pending = await readActivationRecord(h);
      h.calls.length = 0;
      h.state.active = true;
      faults.duringStop = 'command';
      await expect(invoke('recover')).rejects.toThrow();
      expect(systemdMutations(h.calls).map(({ args }) => args[1])).toEqual([
        'stop',
      ]);
      expect(path.basename(await fsp.readlink(h.layout.currentLink))).toBe(
        b.artifactRecord.artifactId,
      );
      expect(await readActivationRecord(h)).toEqual(pending);
    }, 30_000);

    it.each(['remote', 'direct'])(
      'settles an already running exact A after a lost start response (%s)',
      async (path) => {
        const { h, a, inspect, retained, invoke, faults, release } =
          await preLifecycleRollback();
        faults.crash = 'RUNNING';
        await expect(invoke('rollback')).rejects.toThrow();
        const requestId = release().rollbackRequestId;
        expect(await inspect()).toMatchObject({
          activation: {
            phase: 'ACTIVATING',
            selected: { artifactId: a.artifactRecord.artifactId },
          },
          runtime: {
            status: 'READY',
            artifactId: a.artifactRecord.artifactId,
            currentOwner: true,
            session: 'active',
            processId: 4321,
          },
          retainedTransition: { pending: requestId, retryTarget: true },
        });
        h.calls.length = 0;
        if (path === 'direct')
          await expect(
            retained.converge({ retainedTransition: requestId }),
          ).resolves.toMatchObject({
            outcome: 'target-active',
            health: 'healthy',
            activeArtifactId: a.artifactRecord.artifactId,
          });
        await expect(invoke('recover')).resolves.toMatchObject({
          status: 'active',
          artifactId: a.artifactRecord.artifactId,
          requestId,
        });
        expect(release().transition).toBeNull();
        expect(systemdMutations(h.calls)).toEqual([]);
      },
      30_000,
    );

    it.each([false, true])(
      'refuses new coordinator authority after QUIESCING until it is released (reboot: %s)',
      async (reboot) => {
        const { h, a, b, invoke, faults, release } =
          await preLifecycleRollback('stopped');
        faults.crash = 'QUIESCING';
        await expect(invoke('rollback')).rejects.toThrow();
        const requestId = release().rollbackRequestId;
        const { authority } = await withAuthority(h, (store) =>
          store.acquire({
            appId: APP_ID,
            coordinatorId: 'later-writer',
            requestId: 'acquire-later',
          }),
        );
        h.state.active = reboot;
        h.calls.length = 0;
        await expect(invoke('recover')).rejects.toThrow();
        expect(await readActivationRecord(h)).toMatchObject({
          phase: 'QUIESCING',
          transition: { transitionId: requestId, retryTarget: true },
        });
        expect(path.basename(await fsp.readlink(h.layout.currentLink))).toBe(
          b.artifactRecord.artifactId,
        );
        expect(systemdMutations(h.calls)).toEqual([]);
        await withAuthority(h, (store) =>
          store.release({
            authority: createCoordinatorAuthorityToken(authority),
            requestId: 'release-later',
          }),
        );
        await expect(invoke('recover')).resolves.toMatchObject({
          status: 'active',
          artifactId: a.artifactRecord.artifactId,
          requestId,
        });
      },
      30_000,
    );

    it.each(['unknown', 'session'])(
      'rejects a late %s listener after the selection precheck',
      async (fault) => {
        const { h, a, b, inspect, invoke, faults } =
          await preLifecycleRollback();
        const requestId = (await inspect()).retainedTransition.next;
        faults.race = fault;
        await expect(invoke('rollback')).rejects.toThrow();
        expect(faults.endpoint).toBe(fault);
        expect(await readActivationRecord(h)).toMatchObject({
          phase: 'QUIESCENT',
        });
        expect(path.basename(await fsp.readlink(h.layout.currentLink))).toBe(
          b.artifactRecord.artifactId,
        );
        faults.endpoint = '';
        await expect(invoke('recover')).resolves.toMatchObject({
          status: 'active',
          artifactId: a.artifactRecord.artifactId,
          requestId,
        });
      },
      30_000,
    );

    it.each([
      ['stopped', 'running', 'fresh'],
      ['stopped', 'running', 'retry'],
      ['empty', 'running', 'fresh'],
      ['empty', 'running', 'retry'],
      ['empty', 'inactive then hung', 'retry'],
      ['killed', 'running', 'fresh'],
      ['killed', 'running', 'retry'],
      ['killed', 'inactive then hung', 'retry'],
      ['killed', 'clean exit', 'fresh'],
      ['killed', 'failed', 'retry'],
      ['killed', 'auto-restart', 'fresh'],
    ])(
      'uses the retained wrapper after %s B (%s, %s)',
      async (history, state, attempt) => {
        const {
          h,
          a,
          b,
          inspect,
          invoke,
          faults,
          release,
          connections,
          session,
          command,
          elapsed,
        } = await preLifecycleRollback(history);
        if (state === 'clean exit' || state === 'inactive then hung')
          h.state.active = false;
        if (state === 'clean exit')
          h.state.cleanExitArtifactId = b.artifactRecord.artifactId;
        if (state === 'failed')
          h.state.failedArtifactId = b.artifactRecord.artifactId;
        if (state === 'auto-restart') h.state.restartPending = true;
        const before = await inspect();
        expect(before).toMatchObject({
          desiredConvergence: {
            disposition:
              history === 'empty' && !h.state.active
                ? 'authorized'
                : 'conflict',
          },
          admission: { state: 'OPEN', revisionId: null },
          retainedTransition: { awaitingStart: true, pending: null },
          installation: { activeArtifactId: b.artifactRecord.artifactId },
        });
        if (history === 'killed') {
          expect(before.runtime).toMatchObject({
            status: 'READY',
            ownerKind: 'resident',
            currentOwner: true,
            session: 'absent',
            absentResidentOwner: true,
          });
          expect(connections).toHaveBeenCalledWith(session);
          expect(connections).toHaveBeenCalledWith(command);
        } else if (history === 'empty') expect(before.runtime).toBeNull();
        else expect(before.runtime.status).toBe('STOPPED');
        const requestId = before.retainedTransition.next;
        if (attempt === 'retry') {
          faults.interrupt = true;
          await expect(invoke('rollback')).rejects.toThrow(
            /controller interrupted/,
          );
          expect(release().rollbackRequestId).toBe(requestId);
          expect(systemdMutations(h.calls)).toEqual([]);
        }
        await expect(
          invoke(attempt === 'retry' ? 'recover' : 'rollback'),
        ).resolves.toMatchObject({
          status: 'active',
          artifactId: a.artifactRecord.artifactId,
          requestId,
        });
        expect(release().transition).toBeNull();
        expect((await inspect()).runtime).toMatchObject({
          status: 'READY',
          currentOwner: true,
          session: 'active',
          processId: 4321,
          artifactId: a.artifactRecord.artifactId,
          ownerGeneration: history === 'killed' ? 2 : 1,
        });
        if (state === 'running' || state === 'auto-restart') {
          expect(elapsed()).toBe(2);
          expect(
            systemdMutations(h.calls)
              .map(({ args }) => args[1])
              .filter((action) => ['stop', 'start'].includes(action)),
          ).toEqual(['stop', 'start']);
        }
      },
      30_000,
    );

    it.each([
      'held',
      'foreign',
      'principal',
      'mismatched claim',
      'session',
      'command',
      'unknown',
      'after stop',
      'drift',
    ])(
      'rejects conflicting pre-lifecycle rollback evidence (%s)',
      async (fault) => {
        const { h, inspect, retained, invoke, faults, release } =
          await preLifecycleRollback(
            ['held', 'foreign', 'principal', 'mismatched claim'].includes(fault)
              ? fault
              : 'killed',
          );
        const before = await inspect();
        const prior = await readActivationRecord(h);
        faults.endpoint = fault;
        if (fault === 'drift') h.state.needDaemonReload = true;
        if (fault !== 'after stop') {
          expect(
            (await inspect()).retainedTransition.awaitingStart,
          ).toBeUndefined();
          await expect(invoke('rollback')).rejects.toThrow();
          expect(release().transition).toBeNull();
        }
        await expect(
          retained.converge({
            retainedTransition: before.retainedTransition.next,
          }),
        ).rejects.toThrow();
        expect(await readActivationRecord(h)).toEqual(prior);
        expect(systemdMutations(h.calls).map(({ args }) => args[1])).toEqual(
          fault === 'after stop' ? ['stop'] : [],
        );
      },
      30_000,
    );

    it('keeps healthy-source restoration after an inconclusive UnitPath query', async () => {
      const h = await createHarness();
      const a = await h.operator.converge();
      await fsp.writeFile(h.artifactPath, 'packaged-artifact-v2');
      const b = await h.operator.converge();
      await fsp.writeFile(h.artifactPath, 'packaged-artifact-v1');
      const inspect = () => h.operator.status({ retainedTransition: true });
      const before = await inspect();
      const guard = { retainedTransition: before.retainedTransition.next };
      const execute = h.execute.getMockImplementation();
      let failOnce = true;
      h.execute.mockImplementation(
        async (/** @type {string} */ command, /** @type {string[]} */ args) => {
          if (failOnce && args.includes('--property=UnitPath')) {
            failOnce = false;
            throw new Error('UnitPath temporarily unavailable');
          }
          return await execute(command, args);
        },
      );
      h.calls.length = 0;
      h.state.cleanExitArtifactId = a.activeArtifactId;
      await expect(h.operator.converge(guard)).rejects.toThrow(
        /UnitPath temporarily unavailable/,
      );
      expect(systemdMutations(h.calls)).toEqual([]);
      expect((await inspect()).retainedTransition).toEqual(
        before.retainedTransition,
      );
      await expect(h.operator.converge(guard)).resolves.toMatchObject({
        requestStatus: 'failed',
        outcome: 'source-restored',
        activeArtifactId: b.activeArtifactId,
        health: 'healthy',
      });
      await expect(h.operator.converge(guard)).rejects.toThrow(
        /retained release pair/,
      );
    }, 30_000);

    /**
     * Install A then B, break only B, and invoke the retained A.
     * @param {'failed'|'starting'|'clean-exit'|'hung'|'no-lifecycle'} mode - How B is broken.
     * @param {Record<string, any>} [options] - Harness overrides.
     */
    async function createBrokenRelease(mode, options) {
      const harness = await createHarness(options);
      const a = await harness.operator.converge();
      await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v2');
      const b = await harness.operator.converge();
      await fsp.writeFile(harness.artifactPath, 'packaged-artifact-v1');
      if (mode === 'failed')
        harness.state.failedArtifactId = b.activeArtifactId;
      if (mode === 'clean-exit') {
        harness.state.cleanExitArtifactId = b.activeArtifactId;
        harness.state.active = false;
      }
      // A cleanly stopped B whose next exec never publishes STARTING.
      if (mode === 'hung' || mode === 'no-lifecycle')
        harness.state.active = false;
      const read = harness.readRuntimeState.getMockImplementation();
      harness.readRuntimeState.mockImplementation(async () => {
        const runtime = await read();
        // Selecting A changes the symlink, not the last lifecycle written
        // by B. A cannot replace that record until systemd starts it.
        if (runtime.artifactId !== b.activeArtifactId && harness.state.active)
          return runtime;
        if (mode === 'no-lifecycle') return null;
        if (mode === 'starting' && harness.state.active)
          return { ...runtime, status: 'STARTING' };
        return {
          status: 'STOPPED',
          artifactId: b.activeArtifactId,
          revisionId: b.activeRevisionId,
          generation: 3,
          session: 'absent',
          currentOwner: false,
        };
      });
      const inspect = () =>
        harness.operator.status({ retainedTransition: true });
      const before = await inspect();
      expect(before.health).not.toBe('healthy');
      expect(before.desiredConvergence.disposition).toBe('authorized');
      const guard = { retainedTransition: before.retainedTransition.next };
      return { harness, a, b, inspect, guard, read };
    }

    it.each([
      ['hung before STARTING', false, false],
      ['no lifecycle yet', false, false],
      ['crash loop entering auto-restart', false, true],
      ['crash loop leaving auto-restart', true, false],
    ])(
      'rolls back after a verified readiness timeout: %s',
      async (scenario, restartingAtTimeout, restartingAtProbe) => {
        const {
          harness: h,
          a,
          b,
          guard,
        } = await createBrokenRelease(
          scenario === 'no lifecycle yet' ? 'no-lifecycle' : 'hung',
        );
        const run = h.execute.getMockImplementation();
        let clock = 0;
        h.calls.length = 0;
        const operator = h.createOperatorForTarget(TARGET, {
          monotonicNow: () => clock,
          wait: async (/** @type {number} */ ms) => {
            clock += ms;
            // The last bounded poll and the independent recheck can land
            // on opposite sides of systemd's restart timer.
            h.state.restartPending =
              clock === 1 ? restartingAtTimeout : restartingAtProbe;
          },
          execute: async (
            /** @type {string} */ command,
            /** @type {string[]} */ args,
          ) => {
            if (args[1] === 'stop') h.state.restartPending = false;
            return await run(command, args);
          },
        });
        await expect(operator.converge(guard)).resolves.toMatchObject({
          outcome: 'target-active',
          activeArtifactId: a.activeArtifactId,
          rollbackArtifactId: b.activeArtifactId,
          health: 'healthy',
        });
        expect(clock).toBe(2);
        expect(
          systemdMutations(h.calls)
            .map(({ args }) => args[1])
            .filter((action) => ['stop', 'start'].includes(action)),
        ).toEqual(['start', 'stop', 'start']);
      },
      30_000,
    );

    it('continues polling through transient STOPPING in a crash loop', async () => {
      const { harness: h, a, guard, read } = await createBrokenRelease('hung');
      const unready = h.readRuntimeState.getMockImplementation();
      let clock = 0;
      let stopping = false;
      const operator = h.createOperatorForTarget(TARGET, {
        monotonicNow: () => clock,
        startTimeoutMs: 4,
        wait: async (/** @type {number} */ ms) => {
          clock += ms;
        },
        readRuntimeState: async () => {
          if (clock === 1) {
            stopping = true;
            return { ...(await read()), status: 'STOPPING' };
          }
          return await unready();
        },
      });
      await expect(operator.converge(guard)).resolves.toMatchObject({
        outcome: 'target-active',
        activeArtifactId: a.activeArtifactId,
      });
      expect(stopping).toBe(true);
      expect(clock).toBe(4);
    }, 30_000);

    it('preserves restoration when B becomes healthy on the independent probe', async () => {
      const {
        harness: h,
        a,
        b,
        guard,
        read,
      } = await createBrokenRelease('hung');
      h.state.cleanExitArtifactId = a.activeArtifactId;
      let clock = 0;
      const operator = h.createOperatorForTarget(TARGET, {
        monotonicNow: () => clock,
        wait: async (/** @type {number} */ ms) => {
          clock += ms;
          if (clock === 2) h.readRuntimeState.mockImplementation(read);
        },
      });
      await expect(operator.converge(guard)).resolves.toMatchObject({
        outcome: 'source-restored',
        activeArtifactId: b.activeArtifactId,
        health: 'healthy',
      });
    }, 30_000);

    it.each([
      'timeout',
      'recheck',
      'foreign owner',
      'wrong release',
      'after stop',
    ])(
      'leaves the retained request unused on incomplete or conflicting readiness evidence (%s)',
      async (fault) => {
        const { harness: h, a, guard } = await createBrokenRelease('hung');
        const before = await readActivationRecord(h);
        const read = h.readRuntimeState.getMockImplementation();
        let clock = 0;
        let injected = false;
        const operator = h.createOperatorForTarget(TARGET, {
          monotonicNow: () => clock,
          wait: async (/** @type {number} */ ms) => {
            clock += ms;
          },
          readRuntimeState: async () => {
            const runtime = await read();
            if (
              clock === (fault === 'timeout' ? 1 : 2) &&
              h.state.active === (fault !== 'after stop')
            ) {
              injected = true;
              if (fault === 'wrong release')
                return { ...runtime, artifactId: a.activeArtifactId };
              if (fault === 'foreign owner' || fault === 'after stop')
                return { ...runtime, ownerKind: 'manual', session: 'manual' };
              throw new Error('runtime observation unavailable');
            }
            return runtime;
          },
        });
        await expect(operator.converge(guard)).rejects.toThrow();
        expect(injected).toBe(true);
        expect(await readActivationRecord(h)).toEqual(before);
      },
      30_000,
    );

    it.each(
      /** @type {Array<'failed'|'starting'|'clean-exit'>} */ ([
        'failed',
        'starting',
        'clean-exit',
      ]),
    )(
      'selects the retained release when the source is %s',
      async (mode) => {
        const { harness, a, b, inspect, guard } =
          await createBrokenRelease(mode);
        // Ordinary convergence still requires a healthy source.
        await expect(harness.operator.converge()).rejects.toThrow();
        await expect(inspect()).resolves.toMatchObject({
          activation: { phase: 'ACTIVE' },
          retainedTransition: { next: guard.retainedTransition },
        });
        await expect(harness.operator.converge(guard)).resolves.toMatchObject({
          requestStatus: 'fulfilled',
          outcome: 'target-active',
          health: 'healthy',
          activeArtifactId: a.activeArtifactId,
          rollbackArtifactId: b.activeArtifactId,
        });
        await expect(inspect()).resolves.toMatchObject({
          health: 'healthy',
          retainedTransition: { last: guard.retainedTransition },
        });
      },
      30_000,
    );

    it('keeps a transiently failing rollback target selected across repeated restarts and lost replies', async () => {
      const { harness, a, b, inspect, guard } =
        await createBrokenRelease('failed');
      harness.state.cleanExitArtifactId = a.activeArtifactId;
      const pending = { requestStatus: 'pending', outcome: 'in-flight' };
      await expect(harness.operator.converge(guard)).resolves.toMatchObject(
        pending,
      );
      const selected = await readActivationRecord(harness);
      if (!selected) throw new Error('Missing pending rollback');
      await expect(inspect()).resolves.toMatchObject({
        activation: {
          phase: 'ACTIVATING',
          selected: { artifactId: a.activeArtifactId },
          desired: { artifactId: a.activeArtifactId },
        },
        retainedTransition: { pending: guard.retainedTransition },
      });
      harness.calls.length = 0;
      const restart = () => harness.createOperatorForTarget(TARGET);
      await expect(
        restart().converge({
          retainedTransition: selected.lastTransition.transitionId,
        }),
      ).rejects.toThrow();
      expect(
        harness.calls.some(
          (/** @type {{args:string[]}} */ { args }) => args[1] === 'start',
        ),
      ).toBe(false);
      await expect(restart().converge(guard)).resolves.toMatchObject(pending);
      expect(await readActivationRecord(harness)).toEqual(selected);
      harness.state.cleanExitArtifactId = null;
      harness.state.failStartResponseOnce = true;
      await expect(restart().converge(guard)).rejects.toThrow();
      expect(await readActivationRecord(harness)).toEqual(selected);
      harness.calls.length = 0;
      await expect(restart().converge(guard)).resolves.toMatchObject({
        requestStatus: 'fulfilled',
        outcome: 'target-active',
        activeArtifactId: a.activeArtifactId,
        rollbackArtifactId: b.activeArtifactId,
      });
      expect(
        harness.calls.some((/** @type {{args:string[]}} */ { args }) =>
          ['stop', 'start'].includes(args[1]),
        ),
      ).toBe(false);
      await expect(inspect()).resolves.toMatchObject({
        retainedTransition: { last: guard.retainedTransition, pending: null },
      });
    }, 30_000);

    it('refuses unfinished work without beginning a change', async () => {
      let blocked = false;
      const { harness, b, inspect, guard } = await createBrokenRelease(
        'failed',
        {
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
        },
      );
      blocked = true;
      await expect(harness.operator.converge(guard)).rejects.toThrow(
        /not quiescent/,
      );
      await expect(inspect()).resolves.toMatchObject({
        activation: {
          phase: 'ACTIVE',
          action: null,
          selected: { artifactId: b.activeArtifactId },
        },
        retainedTransition: { next: guard.retainedTransition, pending: null },
      });
      blocked = false;
      await expect(harness.operator.converge(guard)).resolves.toMatchObject({
        outcome: 'target-active',
      });
    }, 30_000);

    it('refuses a retained coordinator until it is recovered', async () => {
      const { harness, inspect, guard } = await createBrokenRelease('failed');
      const { authority } = await withAuthority(
        harness,
        async (store) =>
          await store.acquire({
            appId: APP_ID,
            coordinatorId: 'killed-resident',
            requestId: 'acquire-1',
          }),
      );
      await expect(harness.operator.converge(guard)).rejects.toThrow(
        /recover the coordinator before rollback/,
      );
      await expect(inspect()).resolves.toMatchObject({
        activation: { phase: 'ACTIVE', action: null },
        retainedTransition: { next: guard.retainedTransition, pending: null },
      });
      await withAuthority(
        harness,
        async (store) =>
          await store.release({
            authority: createCoordinatorAuthorityToken(authority),
            requestId: 'release-1',
          }),
      );
      await expect(harness.operator.converge(guard)).resolves.toMatchObject({
        outcome: 'target-active',
      });
    }, 30_000);
  });
});

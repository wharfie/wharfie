/* eslint-env jest */
/* eslint-disable jsdoc/require-jsdoc */

import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import createVanillaDB from '../../../src/core/lib/db/adapters/vanilla.js';
import createLMDB from '../../../src/core/lib/db/adapters/lmdb.js';
import {
  LEDGER_SERVICE_LIFECYCLE_SORT_KEY,
  LEDGER_SERVICE_OWNERSHIP_SORT_KEY,
  LedgerServiceLifecycleStatus,
  LedgerServiceOwnerKind,
  createLedgerServiceId,
  createLedgerServiceLifecycle,
  createLedgerServiceOwnership,
  createLedgerServiceSessionId,
} from '../../../src/core/lib/db/tables/ledger-service-lifecycle.js';
import {
  LocalServiceSessionActiveError,
  LocalServiceSessionEndpointError,
  acquireLocalServiceSession,
  getLocalServiceSessionEndpoint,
  getLocalServiceSessionOwnerCommandEndpoint,
  getLocalServiceSessionPrincipalId,
  getLocalServiceSessionScopeId,
  probeLocalServiceSession,
} from '../../../src/core/runtime/local-service-session.js';
import { withLocalLedgerServiceMutationOwnership } from '../../../src/core/runtime/operator/execution-ledger-store.js';
import {
  LedgerServiceRuntimeStatus,
  acquireLocalLedgerServiceSession,
  createLedgerService,
} from '../../../src/core/runtime/services/ledger-service.js';

const APP_ID = 'resident-demo';
const ARTIFACT_A = `waf1_${'A'.repeat(43)}`;
const REVISION_A = `wrv1_${'A'.repeat(43)}`;
const REVISION_B = `wrv1_${'B'.repeat(42)}A`;

/** @type {Array<() => Promise<void>>} */
const cleanups = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    // The DB should release its file handles before its root disappears.
    // eslint-disable-next-line no-await-in-loop
    await cleanups.pop()?.();
  }
  jest.restoreAllMocks();
});

/**
 * @param {{adapter?: 'lmdb'}} [options] - Optional durable adapter selection.
 * @returns {{db: import('../../../src/core/lib/db/base.js').DBClient, controlPath:string, tableName:string, lifecycle: ReturnType<typeof createLedgerServiceLifecycle>, ownership: ReturnType<typeof createLedgerServiceOwnership>, sessionRoot: string}} - Isolated durable lifecycle dependencies.
 */
function createDependencies(options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'wharfie-resident-service-'));
  const controlPath = join(root, 'control');
  const tableName = 'wharfie-execution-ledger-v3';
  const db =
    options.adapter === 'lmdb'
      ? createLMDB({ path: controlPath })
      : createVanillaDB({ path: controlPath });
  cleanups.push(async () => {
    await db.close();
    rmSync(root, { recursive: true, force: true });
  });
  return {
    db,
    controlPath,
    tableName,
    lifecycle: createLedgerServiceLifecycle({ db, tableName }),
    ownership: createLedgerServiceOwnership({ db, tableName }),
    sessionRoot: join(root, 'service-namespace'),
  };
}

/**
 * Bind the real old socket at the requested boundary, or make only that
 * endpoint inconclusive. Leave all candidate probes and binds intact.
 * @param {{serviceId:string,sessionId:string,sessionRoot:string}} old
 * @param {string} fault
 */
function predecessorFault(old, fault) {
  const endpoint = fault.endsWith('command')
    ? getLocalServiceSessionOwnerCommandEndpoint(old)
    : getLocalServiceSessionEndpoint(old);
  const listener = net.createServer((socket) => socket.end());
  const unknown = fault.startsWith('unknown');
  const expose = async () => {
    if (unknown) {
      const connect = net.createConnection;
      jest.spyOn(net, 'createConnection').mockImplementation((address) => {
        if (address === endpoint)
          throw Object.assign(new Error('probe unavailable'), {
            code: 'EACCES',
          });
        return connect(address);
      });
    } else {
      listener.listen(endpoint);
      await once(listener, 'listening');
    }
  };
  const bind = jest.fn(
    async (
      /** @type {Parameters<typeof acquireLocalServiceSession>[0]} */ input,
    ) => {
      const bound = await acquireLocalServiceSession(input);
      cleanups.push(bound.release);
      await expose();
      return bound;
    },
  );
  const close = async () => {
    jest.restoreAllMocks();
    if (!listener.listening) return;
    const closed = once(listener, 'close');
    listener.close();
    await closed;
  };
  return {
    bind,
    expose,
    close,
    error: unknown
      ? LocalServiceSessionEndpointError
      : LocalServiceSessionActiveError,
  };
}

describe('resident ledger service lifecycle', () => {
  it('can defer READY until the composed command endpoint is bound', async () => {
    const { lifecycle, ownership, sessionRoot } = createDependencies();
    const startLifecycle = jest.fn(lifecycle.start);
    const service = createLedgerService({
      appId: APP_ID,
      revisionId: REVISION_A,
      lifecycle: { ...lifecycle, start: startLifecycle },
      ownership,
      sessionRoot,
    });

    await expect(service.start({ deferReady: true })).resolves.toMatchObject({
      status: LedgerServiceLifecycleStatus.STARTING,
      generation: 1,
      artifactId: null,
    });
    expect(startLifecycle.mock.calls[0][0]).not.toHaveProperty('artifactId');
    expect(service.getRuntimeStatus()).toBe(
      LedgerServiceRuntimeStatus.STARTING,
    );
    expect(service.ownsLocalSession()).toBe(true);
    await expect(service.markReady()).resolves.toMatchObject({
      status: LedgerServiceLifecycleStatus.READY,
      generation: 1,
    });
    expect(service.getRuntimeStatus()).toBe(LedgerServiceRuntimeStatus.READY);
    await service.stop();
  });

  it('threads an exact optional artifact into durable service startup', async () => {
    const { lifecycle, ownership, sessionRoot } = createDependencies();
    const startLifecycle = jest.fn(lifecycle.start);
    const service = createLedgerService({
      appId: APP_ID,
      revisionId: REVISION_A,
      artifactId: ARTIFACT_A,
      lifecycle: { ...lifecycle, start: startLifecycle },
      ownership,
      sessionRoot,
    });

    await expect(service.start({ deferReady: true })).resolves.toMatchObject({
      revisionId: REVISION_A,
      artifactId: ARTIFACT_A,
      status: LedgerServiceLifecycleStatus.STARTING,
    });
    expect(startLifecycle.mock.calls[0][0]).toMatchObject({
      appId: APP_ID,
      revisionId: REVISION_A,
      artifactId: ARTIFACT_A,
    });
    await service.stop();

    expect(() =>
      createLedgerService({
        appId: APP_ID,
        revisionId: REVISION_A,
        artifactId: 'not-an-artifact-id',
        lifecycle,
        ownership,
        sessionRoot,
      }),
    ).toThrow(/artifactId/i);
  });

  it('lets shutdown win before deferred readiness without publishing READY', async () => {
    const { lifecycle, ownership, sessionRoot } = createDependencies();
    const markReady = jest.fn(lifecycle.markReady);
    const service = createLedgerService({
      appId: APP_ID,
      revisionId: REVISION_A,
      lifecycle: { ...lifecycle, markReady },
      ownership,
      sessionRoot,
    });

    await service.start({ deferReady: true });
    const stopping = await service.beginStopping();
    await expect(service.markReady()).resolves.toEqual(stopping);
    expect(markReady).not.toHaveBeenCalled();
    const stopped = await service.stop();
    expect(stopped).toMatchObject({
      status: LedgerServiceLifecycleStatus.STOPPED,
    });
    await expect(service.markReady()).resolves.toEqual(stopped);
  });

  it('holds one local owner, persists READY, and lets a later revision recover after graceful stop', async () => {
    const { lifecycle, ownership, sessionRoot } = createDependencies();
    let observedAt = 100;
    const now = () => observedAt++;
    const first = createLedgerService({
      appId: APP_ID,
      revisionId: REVISION_A,
      lifecycle,
      ownership,
      sessionRoot,
      now,
    });

    const ready = await first.start();
    expect(ready).toMatchObject({
      serviceId: createLedgerServiceId({ appId: APP_ID }),
      appId: APP_ID,
      revisionId: REVISION_A,
      generation: 1,
      status: LedgerServiceLifecycleStatus.READY,
    });
    expect(first.getRuntimeStatus()).toBe(LedgerServiceRuntimeStatus.READY);
    expect(first.ownsLocalSession()).toBe(true);

    const concurrent = createLedgerService({
      appId: APP_ID,
      revisionId: REVISION_B,
      lifecycle,
      ownership,
      sessionRoot,
      now,
    });
    await expect(concurrent.start()).rejects.toBeInstanceOf(
      LocalServiceSessionActiveError,
    );
    expect(concurrent.getRuntimeStatus()).toBe(
      LedgerServiceRuntimeStatus.FAILED,
    );

    const stopping = await first.beginStopping();
    expect(stopping).toMatchObject({
      generation: 1,
      status: LedgerServiceLifecycleStatus.STOPPING,
    });
    expect(first.getRuntimeStatus()).toBe(LedgerServiceRuntimeStatus.STOPPING);
    expect(first.ownsLocalSession()).toBe(true);
    await expect(first.beginStopping()).resolves.toEqual(stopping);

    const stopped = await first.stop();
    expect(stopped).toMatchObject({
      generation: 1,
      status: LedgerServiceLifecycleStatus.STOPPED,
    });
    expect(first.ownsLocalSession()).toBe(false);
    await expect(first.stop()).resolves.toEqual(stopped);

    const successor = createLedgerService({
      appId: APP_ID,
      revisionId: REVISION_B,
      lifecycle,
      ownership,
      sessionRoot,
      now,
    });
    await expect(successor.start()).resolves.toMatchObject({
      appId: APP_ID,
      revisionId: REVISION_B,
      generation: 2,
      status: LedgerServiceLifecycleStatus.READY,
    });
    await successor.stop();
  });

  it('releases local ownership without fabricating STOPPED when a durable READY transition fails', async () => {
    const { lifecycle, ownership, sessionRoot } = createDependencies();
    const markReady = jest.fn(async () => {
      throw new Error('durable lifecycle backend unavailable');
    });
    const failingLifecycle = {
      ...lifecycle,
      markReady,
    };
    const failed = createLedgerService({
      appId: APP_ID,
      revisionId: REVISION_A,
      lifecycle: failingLifecycle,
      ownership,
      sessionRoot,
    });

    await expect(failed.start()).rejects.toThrow(
      /durable lifecycle backend unavailable/i,
    );
    expect(failed.getRuntimeStatus()).toBe(LedgerServiceRuntimeStatus.FAILED);
    expect(failed.ownsLocalSession()).toBe(false);

    const persisted = await lifecycle.get({
      serviceId: createLedgerServiceId({ appId: APP_ID }),
    });
    expect(persisted).toMatchObject({
      status: LedgerServiceLifecycleStatus.STARTING,
      generation: 1,
    });

    // A failed start can release its claim without publishing STOPPED.
    const old = predecessorFault(
      {
        serviceId: failed.getServiceId(),
        sessionRoot,
        sessionId: persisted?.sessionId,
      },
      'command',
    );
    await old.expose();
    try {
      await expect(
        acquireLocalLedgerServiceSession({
          appId: APP_ID,
          ownership,
          sessionRoot,
        }),
      ).rejects.toBeInstanceOf(old.error);
    } finally {
      await old.close();
    }

    const successor = createLedgerService({
      appId: APP_ID,
      revisionId: REVISION_B,
      lifecycle,
      ownership,
      sessionRoot,
    });
    await expect(successor.start()).resolves.toMatchObject({
      status: LedgerServiceLifecycleStatus.READY,
      generation: 2,
      revisionId: REVISION_B,
    });
    await successor.stop();
  });

  it.each([
    ['resident', 'command'],
    ['manual', 'command'],
    ['resident', 'session'],
    ['resident', 'unknown command'],
    ['manual', 'unknown command'],
    ['resident', 'unknown session'],
  ])(
    'rechecks the old %s owner after binding the candidate (%s)',
    async (kind, fault) => {
      const { lifecycle, ownership, sessionRoot } = createDependencies({
        adapter: 'lmdb',
      });
      const serviceId = createLedgerServiceId({ appId: APP_ID });
      const old = {
        serviceId,
        sessionId: createLedgerServiceSessionId(),
        sessionRoot,
      };
      const stale = await ownership.claimOwnership({
        serviceId,
        appId: APP_ID,
        sessionId: old.sessionId,
        scopeId: getLocalServiceSessionScopeId({ sessionRoot }),
        principalId: getLocalServiceSessionPrincipalId(),
        ownerKind: kind === 'resident' ? 'resident' : 'manual',
        expected: null,
      });
      if (kind === 'resident')
        await lifecycle.start({
          serviceId,
          appId: APP_ID,
          sessionId: old.sessionId,
          revisionId: REVISION_B,
        });
      const prior = await lifecycle.get({ serviceId });
      const candidate = {
        serviceId,
        sessionId: createLedgerServiceSessionId(),
        sessionRoot,
      };
      const late = predecessorFault(old, fault);
      const service = createLedgerService({
        appId: APP_ID,
        revisionId: REVISION_A,
        artifactId: ARTIFACT_A,
        lifecycle,
        ownership,
        sessionRoot,
        sessionId: candidate.sessionId,
        acquireSession: late.bind,
      });
      try {
        await expect(service.start()).rejects.toBeInstanceOf(late.error);
        expect(service.ownsLocalSession()).toBe(false);
        // An automatic retry with the listener already present must fail
        // before it even binds another candidate.
        const bind = jest.fn(acquireLocalServiceSession);
        const restart = createLedgerService({
          appId: APP_ID,
          revisionId: REVISION_A,
          lifecycle,
          ownership,
          sessionRoot,
          acquireSession: bind,
        });
        await expect(restart.start()).rejects.toBeInstanceOf(late.error);
        expect(bind).not.toHaveBeenCalled();
        expect(await ownership.getOwnership({ serviceId })).toEqual(
          stale.ownership,
        );
        expect(await lifecycle.get({ serviceId })).toEqual(prior);
        await expect(
          probeLocalServiceSession(candidate),
        ).resolves.toMatchObject({ status: 'absent' });
      } finally {
        await late.close();
      }
      const retry = createLedgerService({
        appId: APP_ID,
        revisionId: REVISION_A,
        artifactId: ARTIFACT_A,
        lifecycle,
        ownership,
        sessionRoot,
      });
      try {
        await expect(retry.start()).resolves.toMatchObject({
          status: 'READY',
          artifactId: ARTIFACT_A,
        });
        expect(retry.getLocalOwner()?.ownership.generation).toBe(
          stale.ownership.generation + 1,
        );
      } finally {
        await retry.stop();
      }
    },
  );

  async function releasedSource(packaged = true) {
    const deps = createDependencies({ adapter: 'lmdb' });
    const { lifecycle, ownership, sessionRoot, controlPath, tableName, db } =
      deps;
    const previous = createLedgerService({
      appId: APP_ID,
      revisionId: REVISION_B,
      ...(packaged ? { artifactId: `waf1_${'B'.repeat(42)}A` } : {}),
      lifecycle,
      ownership,
      sessionRoot,
    });
    const { serviceId, sessionId } = await previous.start();
    const stopped = await previous.stop();
    expect(stopped).toMatchObject({ status: 'STOPPED', sessionId });
    expect(await ownership.getOwnership({ serviceId })).toBeNull();
    const context = {
      db,
      controlPath,
      tableName,
      sessionPath: sessionRoot,
      adapterName: /** @type {const} */ ('lmdb'),
      readOnly: false,
    };
    return {
      ...deps,
      context,
      stopped,
      old: { serviceId, sessionId, sessionRoot },
    };
  }

  it.each(
    ['resident', 'manual'].flatMap((kind) =>
      ['session', 'command', 'unknown session', 'unknown command'].map(
        (fault) => [kind, fault],
      ),
    ),
  )(
    'protects the released STOPPED session before and after %s binding (%s)',
    async (kind, fault) => {
      const { lifecycle, ownership, sessionRoot, context, stopped, old } =
        await releasedSource(kind === 'resident');
      const { serviceId } = old;
      const candidate = {
        serviceId,
        sessionRoot,
        sessionId: createLedgerServiceSessionId(),
      };
      const { bind, close, error } = predecessorFault(old, fault);
      const options = { appId: APP_ID, ownership, sessionRoot };
      const start = {
        ...options,
        revisionId: REVISION_A,
        artifactId: ARTIFACT_A,
        lifecycle,
      };
      const handler = jest.fn(async () => 'entered');
      const manual = () =>
        withLocalLedgerServiceMutationOwnership({
          appId: APP_ID,
          context,
          handler,
        });
      try {
        const request = {
          sessionId: candidate.sessionId,
          acquireSession: bind,
        };
        if (kind === 'resident')
          await expect(
            createLedgerService({ ...start, ...request }).start(),
          ).rejects.toBeInstanceOf(error);
        else
          await expect(
            acquireLocalLedgerServiceSession({ ...options, ...request }),
          ).rejects.toBeInstanceOf(error);
        expect(bind).toHaveBeenCalledTimes(1);
        expect(await probeLocalServiceSession(candidate)).toMatchObject({
          status: 'absent',
        });
        const early = jest.fn(acquireLocalServiceSession);
        await expect(
          createLedgerService({ ...start, acquireSession: early }).start(),
        ).rejects.toBeInstanceOf(error);
        await expect(
          acquireLocalLedgerServiceSession({
            ...options,
            acquireSession: early,
          }),
        ).rejects.toBeInstanceOf(error);
        expect(early).not.toHaveBeenCalled();
        await expect(manual()).rejects.toBeInstanceOf(error);
        expect(handler).not.toHaveBeenCalled();
        expect(await ownership.getOwnership({ serviceId })).toBeNull();
        expect(await lifecycle.get({ serviceId })).toEqual(stopped);
      } finally {
        await close();
      }
      await expect(manual()).resolves.toBe('entered');
      expect(await lifecycle.get({ serviceId })).toEqual(stopped);
      const successor = createLedgerService(start);
      try {
        await expect(successor.start()).resolves.toMatchObject({
          status: 'READY',
          generation: 2,
          artifactId: ARTIFACT_A,
        });
      } finally {
        await successor.stop();
      }
    },
  );

  it.each(['during bind', 'before claim commit', 'after claim commit'])(
    'rejects a changed stopped lifecycle %s',
    async (point) => {
      const { db, tableName, lifecycle, ownership, sessionRoot, old } =
        await releasedSource();
      const { serviceId } = old;
      const next = { serviceId, sessionId: createLedgerServiceSessionId() };
      const change = async () => {
        const { lifecycle: started } = await lifecycle.start({
          ...next,
          appId: APP_ID,
          revisionId: REVISION_B,
        });
        const token = { ...next, generation: started.generation };
        await lifecycle.markStopping(token);
        await lifecycle.markStopped(token);
      };
      const guarded = createLedgerServiceOwnership({
        tableName,
        db: {
          ...db,
          transactionWrite: async (input) => {
            const claiming =
              input.putRequests?.[0]?.record.sort_key ===
              LEDGER_SERVICE_OWNERSHIP_SORT_KEY;
            if (claiming && point === 'before claim commit') await change();
            const result = await db.transactionWrite(input);
            if (claiming && point === 'after claim commit') await change();
            return result;
          },
        },
      });
      const successor = createLedgerService({
        appId: APP_ID,
        revisionId: REVISION_A,
        lifecycle,
        ownership: guarded,
        sessionRoot,
        acquireSession: async (input) => {
          const candidate = await acquireLocalServiceSession(input);
          cleanups.push(candidate.release);
          if (point === 'during bind') await change();
          return candidate;
        },
      });
      await expect(successor.start()).rejects.toThrow(
        /changed|concurrent|lifecycle/,
      );
      expect(successor.ownsLocalSession()).toBe(false);
      expect(await ownership.getOwnership({ serviceId })).toBeNull();
      expect(await lifecycle.get({ serviceId })).toMatchObject({
        status: 'STOPPED',
        sessionId: next.sessionId,
        generation: 2,
      });
    },
  );

  it.each(['resident', 'manual'])(
    'rechecks a released predecessor after a lost %s claim reply',
    async (kind) => {
      const {
        old,
        db,
        context,
        sessionRoot,
        tableName,
        ownership,
        lifecycle,
        stopped,
      } = await releasedSource(false);
      const listener = predecessorFault(old, 'command');
      const { serviceId } = old;
      const handler = jest.fn(async () => 'entered');
      let revive = true;
      /** @type {typeof db} */
      const interrupted = {
        ...db,
        transactionWrite: async (input) => {
          const result = await db.transactionWrite(input);
          if (
            input.putRequests?.[0]?.record.sort_key ===
            LEDGER_SERVICE_OWNERSHIP_SORT_KEY
          ) {
            if (revive) await listener.expose();
            throw new Error('lost claim reply');
          }
          return result;
        },
      };
      const attempt = async () => {
        if (kind === 'manual')
          return withLocalLedgerServiceMutationOwnership({
            appId: APP_ID,
            context: { ...context, db: interrupted },
            handler,
          });
        const service = createLedgerService({
          appId: APP_ID,
          revisionId: REVISION_A,
          sessionRoot,
          lifecycle,
          ownership: createLedgerServiceOwnership({
            db: interrupted,
            tableName,
          }),
        });
        try {
          return (await service.start()).status;
        } finally {
          if (service.ownsLocalSession()) await service.stop();
        }
      };
      try {
        await expect(attempt()).rejects.toBeInstanceOf(
          LocalServiceSessionActiveError,
        );
        expect(handler).not.toHaveBeenCalled();
        expect(await ownership.getOwnership({ serviceId })).toBeNull();
        expect(await lifecycle.get({ serviceId })).toEqual(stopped);
      } finally {
        await listener.close();
      }
      revive = false;
      await expect(attempt()).resolves.toBe(
        kind === 'manual' ? 'entered' : 'READY',
      );
      expect(await ownership.getOwnership({ serviceId })).toBeNull();
    },
  );

  it('cannot overwrite STOPPED if another claim wins at the STARTING write', async () => {
    const { old, db, sessionRoot, tableName, ownership, lifecycle, stopped } =
      await releasedSource();
    const { serviceId } = old;
    const otherId = createLedgerServiceSessionId();
    const guarded = createLedgerServiceLifecycle({
      tableName,
      db: {
        ...db,
        transactionWrite: async (input) => {
          if (
            input.putRequests?.[0]?.record.sort_key ===
            LEDGER_SERVICE_LIFECYCLE_SORT_KEY
          ) {
            const expected = await ownership.getOwnership({ serviceId });
            expect(expected).toMatchObject({ ownerKind: 'resident' });
            await ownership.claimOwnership({
              serviceId,
              appId: APP_ID,
              sessionId: otherId,
              ownerKind: 'manual',
              scopeId: getLocalServiceSessionScopeId({ sessionRoot }),
              principalId: getLocalServiceSessionPrincipalId(),
              expected,
            });
          }
          return db.transactionWrite(input);
        },
      },
    });
    const successor = createLedgerService({
      appId: APP_ID,
      revisionId: REVISION_A,
      sessionRoot,
      lifecycle: guarded,
      ownership,
    });
    // The startup transaction and the subsequent stale release must both fail.
    await expect(successor.start()).rejects.toMatchObject({
      errors: [
        { reason: 'concurrent lifecycle update' },
        { reason: 'stale session' },
      ],
    });
    expect(await lifecycle.get({ serviceId })).toEqual(stopped);
    const other = await ownership.getOwnership({ serviceId });
    expect(other).toMatchObject({ sessionId: otherId });
    // The intervening stale claim must not hide the older stopped session.
    const listener = predecessorFault(old, 'session');
    await listener.expose();
    try {
      await expect(
        createLedgerService({
          appId: APP_ID,
          revisionId: REVISION_A,
          sessionRoot,
          lifecycle,
          ownership,
        }).start(),
      ).rejects.toBeInstanceOf(LocalServiceSessionActiveError);
      expect(await ownership.getOwnership({ serviceId })).toEqual(other);
      expect(await lifecycle.get({ serviceId })).toEqual(stopped);
    } finally {
      await listener.close();
    }
  });

  it.each(['scope', 'principal'])(
    'refuses to probe an old owner from a different %s',
    async (fault) => {
      const { lifecycle, ownership, sessionRoot } = createDependencies();
      const serviceId = createLedgerServiceId({ appId: APP_ID });
      const prior = await ownership.claimOwnership({
        serviceId,
        appId: APP_ID,
        sessionId: createLedgerServiceSessionId(),
        ownerKind: 'resident',
        expected: null,
        scopeId: getLocalServiceSessionScopeId({
          sessionRoot:
            fault === 'scope' ? join(sessionRoot, 'other') : sessionRoot,
        }),
        principalId:
          fault === 'principal'
            ? 'other-user'
            : getLocalServiceSessionPrincipalId(),
      });
      const connect = jest.spyOn(net, 'createConnection');
      const service = createLedgerService({
        appId: APP_ID,
        revisionId: REVISION_A,
        lifecycle,
        ownership,
        sessionRoot,
      });
      await expect(service.start()).rejects.toThrow(
        /scope or operating-system principal/,
      );
      expect(connect).not.toHaveBeenCalled();
      expect(await ownership.getOwnership({ serviceId })).toEqual(
        prior.ownership,
      );
    },
  );

  it('lets exactly one fresh session replace an absent stale owner without reusing its endpoint', async () => {
    const { lifecycle, ownership, sessionRoot } = createDependencies({
      adapter: 'lmdb',
    });
    const serviceId = createLedgerServiceId({ appId: APP_ID });
    const staleSessionId = createLedgerServiceSessionId();
    const stale = await ownership.claimOwnership({
      serviceId,
      appId: APP_ID,
      scopeId: getLocalServiceSessionScopeId({ sessionRoot }),
      principalId: getLocalServiceSessionPrincipalId(),
      sessionId: staleSessionId,
      ownerKind: LedgerServiceOwnerKind.RESIDENT,
      expected: null,
      claimedAt: 1,
    });

    const reuse = jest.fn(acquireLocalServiceSession);
    await expect(
      acquireLocalLedgerServiceSession({
        appId: APP_ID,
        ownership,
        sessionRoot,
        sessionId: staleSessionId,
        ownerKind: 'resident',
        acquireSession: reuse,
      }),
    ).rejects.toThrow(/fresh session/);
    expect(reuse).not.toHaveBeenCalled();

    let staleObservations = 0;
    /** @type {() => void} */
    let releaseBarrier = () => {};
    const barrier = new Promise((resolve) => {
      releaseBarrier = () => resolve(undefined);
    });
    const synchronizedOwnership = {
      ...ownership,
      getOwnership: async (/** @type {{serviceId: string}} */ input) => {
        const observed = await ownership.getOwnership(input);
        if (observed?.sessionId === staleSessionId && staleObservations < 2) {
          staleObservations += 1;
          if (staleObservations === 2) releaseBarrier();
          await barrier;
        }
        return observed;
      },
    };
    /** @type {Array<Readonly<{sessionId: string, endpoint: string}>>} */
    const candidates = [];
    const captureSession = async (
      /** @type {{serviceId: string, sessionId: string, sessionRoot?: string}} */ input,
    ) => {
      const session = await acquireLocalServiceSession(input);
      candidates.push(session);
      return session;
    };
    const first = createLedgerService({
      appId: APP_ID,
      revisionId: REVISION_A,
      lifecycle,
      ownership: synchronizedOwnership,
      sessionRoot,
      acquireSession: captureSession,
    });
    const second = createLedgerService({
      appId: APP_ID,
      revisionId: REVISION_B,
      lifecycle,
      ownership: synchronizedOwnership,
      sessionRoot,
      acquireSession: captureSession,
    });

    const results = await Promise.allSettled([first.start(), second.start()]);
    const succeeded = results.filter((result) => result.status === 'fulfilled');
    const failed = results.filter((result) => result.status === 'rejected');
    expect(staleObservations).toBe(2);
    expect(succeeded).toHaveLength(1);
    expect(failed).toHaveLength(1);
    expect(candidates).toHaveLength(2);
    expect(candidates[0].sessionId).not.toBe(candidates[1].sessionId);
    expect(candidates[0].endpoint).not.toBe(candidates[1].endpoint);

    const currentOwner = await ownership.getOwnership({ serviceId });
    expect(currentOwner).toEqual(
      expect.objectContaining({
        generation: stale.ownership.generation + 1,
        sessionId: expect.stringMatching(/^wss_[A-Za-z0-9_-]{43}$/),
      }),
    );
    expect(currentOwner?.sessionId).not.toBe(staleSessionId);
    await expect(
      ownership.releaseOwnership({
        serviceId,
        scopeId: stale.ownership.scopeId,
        principalId: stale.ownership.principalId,
        sessionId: staleSessionId,
        generation: stale.ownership.generation,
      }),
    ).rejects.toMatchObject({ reason: 'stale session' });

    const winner = first.ownsLocalSession() ? first : second;
    const loser = winner === first ? second : first;
    const winnerSession = candidates.find(
      (candidate) => candidate.sessionId === currentOwner?.sessionId,
    );
    const loserSession = candidates.find(
      (candidate) => candidate.sessionId !== currentOwner?.sessionId,
    );
    expect(winnerSession).toBeDefined();
    expect(loserSession).toBeDefined();
    await expect(
      probeLocalServiceSession({
        serviceId,
        sessionId: /** @type {string} */ (winnerSession?.sessionId),
        sessionRoot,
      }),
    ).resolves.toMatchObject({ status: 'active' });
    await expect(
      probeLocalServiceSession({
        serviceId,
        sessionId: /** @type {string} */ (loserSession?.sessionId),
        sessionRoot,
      }),
    ).resolves.toMatchObject({ status: 'absent' });
    await winner.stop();
    await loser.stop();
  });
});

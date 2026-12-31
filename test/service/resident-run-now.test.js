/* eslint-env jest */

import { afterEach, describe, expect, jest, test } from '@jest/globals';

import { createScheduleControl } from '../../src/ledger/schedule-control.js';
import {
  joinRunNowRequest,
  readRunNowRequest,
} from '../../src/ledger/schedule-run-now.js';
import {
  createRunNowId,
  createRunNowRunId,
} from '../../src/ledger/records/run-now.js';
import { createScheduleRunCause } from '../../src/ledger/records/schedule-occurrence.js';
import { createWorkflowRunId } from '../../src/ledger/records/workflow-execution-contract.js';
import { inspectScheduleWindow } from '../../src/operator/local-admission-command.js';
import {
  createRunNowRequest,
  readRunNowDecision,
} from '../../src/service/resident-run-now.js';
import { createResidentScheduleObserver } from '../../src/service/resident-schedule-observer.js';
import { requestWorkflowLedgerRunCancellation } from '../../src/execution/workflow-ledger-run.js';
import {
  APP_ID,
  MINUTE,
  SCHEDULE_ID,
  createRunNowApp,
  createRunNowHarness,
  digest,
  isCalendarWrite,
  isRunNowWrite,
  runNow,
} from '../helpers/run-now-harness.js';

// Every case runs real LMDB transactions and verifies full run history. Each
// commit is flushed, so a busy disk alone can stretch a case past a minute.
jest.setTimeout(180_000);

const STARTED_AT = 2 * MINUTE + 123;
/** @type {ReturnType<typeof createRunNowHarness>[]} */
const harnesses = [];

afterEach(async () => {
  for (const harness of harnesses.splice(0)) await harness.close();
});

/**
 * @param {Parameters<typeof createRunNowApp>[0]} [options]
 * @param {{loginSession?: string}} [worker]
 */
async function setup(options, worker) {
  const harness = createRunNowHarness();
  harnesses.push(harness);
  const app = createRunNowApp(options);
  const resident = await harness.startWorker(app, worker);
  await resident.main.observe({ observedAt: STARTED_AT });
  return { harness, app, resident, binding: app.bindings[SCHEDULE_ID] };
}

/**
 * Race the worker without its in-process ordering, as only the store may
 * decide which of two prepared transactions wins.
 * @param {Awaited<ReturnType<typeof setup>>['resident']} resident
 */
async function openPeer(resident) {
  const peer = resident.observer();
  await peer.observe({ observedAt: STARTED_AT });
  return peer;
}

/** @param {any} ledger @param {string} runId */
async function cancel(ledger, runId) {
  return await requestWorkflowLedgerRunCancellation({
    ledger,
    runId,
    requestId: `cancel:${runId}`,
  });
}

describe('arrival order', () => {
  test('a request joins the run a due minute already started', async () => {
    const { harness, resident, binding } = await setup();
    await resident.main.observe({ observedAt: 3 * MINUTE });
    const before = await harness.cursor();
    const joined = await runNow(resident.main, binding, 'one', 3 * MINUTE + 5);
    expect(joined).toMatchObject({
      outcome: 'joined',
      reason: null,
      origin: 'calendar',
      scheduledAt: 3 * MINUTE,
      status: 'RUNNING',
      runId: (await harness.slot(3))?.runId,
    });
    // Joining consumes nothing: the calendar continues from the same cursor.
    expect(await harness.cursor()).toEqual(before);
    expect(await harness.runs()).toHaveLength(1);
    expect(
      await runNow(resident.main, binding, 'two', 3 * MINUTE + 6),
    ).toMatchObject({ outcome: 'joined', runId: joined.runId });
    await resident.main.observe({ observedAt: 5 * MINUTE });
    expect(await harness.runs()).toHaveLength(1);
    await harness.settle(resident.ledger, String(joined.runId), 'completed');
    await expect(
      resident.main.observe({ observedAt: 5 * MINUTE + 1 }),
    ).resolves.toMatchObject({ admitted: 1 });
    expect(await harness.slot(5)).toMatchObject({
      skipped: { count: 1, firstScheduledAtMs: 4 * MINUTE },
    });
  });

  test('the next due minute joins a run the request started, and only that one', async () => {
    const { harness, resident, binding } = await setup();
    const cursor = await harness.cursor();
    const created = await runNow(resident.main, binding, 'one', STARTED_AT);
    expect(created).toMatchObject({
      outcome: 'created',
      origin: 'manual',
      scheduledAt: null,
      status: 'RUNNING',
    });
    // Only the version changes. No calendar minute was consumed.
    expect(await harness.cursor()).toEqual({
      ...cursor,
      version: cursor.version + 1,
    });
    await expect(
      resident.main.observe({ observedAt: 3 * MINUTE }),
    ).resolves.toMatchObject({ admitted: 0, replayed: 1 });
    expect(await harness.slot(3)).toMatchObject({
      runId: created.runId,
      runNowId: createRunNowId(APP_ID, 'one'),
      scheduledAt: 3 * MINUTE,
      skipped: null,
    });
    expect(await harness.cursor()).toMatchObject({ horizon: 3 * MINUTE });
    // From here it holds the calendar like an ordinary coalescing run, also
    // after a restart.
    await resident.observer().observe({ observedAt: 4 * MINUTE });
    await resident.main.observe({ observedAt: 4 * MINUTE });
    await resident.main.observe({ observedAt: 6 * MINUTE });
    expect(await harness.slot(4)).toBeNull();
    expect(
      await inspectScheduleWindow(
        harness.control,
        binding,
        6 * MINUTE,
        false,
        harness.ledger,
      ),
    ).toMatchObject({
      coalescing: true,
      last: { runId: created.runId, scheduledAt: 3 * MINUTE },
      due: 6 * MINUTE,
      earlierDueCount: 2,
    });
    expect(
      await runNow(resident.main, binding, 'two', 6 * MINUTE),
    ).toMatchObject({
      outcome: 'joined',
      origin: 'manual',
      runId: created.runId,
    });
    expect(await harness.runs()).toHaveLength(1);
    await harness.settle(resident.ledger, String(created.runId), 'completed');
    await resident.main.observe({ observedAt: 6 * MINUTE + 1 });
    expect(await harness.slot(6)).toMatchObject({
      skipped: {
        count: 2,
        firstScheduledAtMs: 4 * MINUTE,
        lastScheduledAtMs: 5 * MINUTE,
      },
    });
    expect((await harness.slot(6))?.runId).not.toBe(created.runId);
    expect(await harness.runs()).toHaveLength(2);
  });

  test('a request that sees a due minute first starts that minute, not a second run', async () => {
    const { harness, resident, binding } = await setup();
    const created = await runNow(resident.main, binding, 'one', 5 * MINUTE + 9);
    expect(created).toMatchObject({
      outcome: 'created',
      origin: 'calendar',
      scheduledAt: 5 * MINUTE,
    });
    expect(await harness.slot(5)).toMatchObject({
      runId: created.runId,
      skipped: { count: 2, firstScheduledAtMs: 3 * MINUTE },
    });
    expect(await harness.slot(5)).not.toHaveProperty('runNowId');
    await expect(
      resident.main.observe({ observedAt: 5 * MINUTE + 10 }),
    ).resolves.toMatchObject({ admitted: 0, advanced: 0 });
    expect(await harness.runs()).toHaveLength(1);
  });
});

describe('concurrent decisions', () => {
  test('two prepared manual starts with one key retain one request and run', async () => {
    const { harness, resident, binding } = await setup();
    const peer = await openPeer(resident);
    const before = await harness.cursor();
    // Force the second view to win after the first prepared its write. A
    // simultaneous start can instead find the receipt before either CAS.
    const fired = harness.once('before', isRunNowWrite, async () => {
      await expect(
        runNow(peer, binding, 'same', STARTED_AT),
      ).resolves.toMatchObject({ origin: 'manual', outcome: 'created' });
    });
    const result = await runNow(resident.main, binding, 'same', STARTED_AT);
    expect(fired()).toBe(true);
    expect(result).toMatchObject({
      origin: 'manual',
      runId: createRunNowRunId(APP_ID, createRunNowId(APP_ID, 'same')),
    });
    expect(await harness.runs()).toHaveLength(1);
    expect(await harness.cursor()).toEqual({
      ...before,
      version: before.version + 1,
    });
    await expect(
      runNow(peer, binding, 'same', STARTED_AT + 1),
    ).resolves.toMatchObject({ outcome: 'replayed', runId: result.runId });
  });

  test('a calendar admission prepared first cannot commit after a request', async () => {
    const { harness, resident, binding } = await setup();
    const peer = await openPeer(resident);
    // At 3:00 a due slot would start the calendar run, so make the request
    // from a view that observed 2:59 while the calendar is about to commit.
    /** @type {any} */
    let created;
    harness.once('before', isCalendarWrite, async () => {
      created = await runNow(peer, binding, 'one', 3 * MINUTE - 1);
    });
    await expect(
      resident.main.observe({ observedAt: 3 * MINUTE }),
    ).rejects.toThrow(/changed concurrently/);
    expect(created).toMatchObject({ outcome: 'created', origin: 'manual' });
    expect(await harness.runs()).toHaveLength(1);
    expect(await harness.slot(3)).toBeNull();
    // A restarted observer finds the minute still due and joins it.
    await resident.observer().observe({ observedAt: 3 * MINUTE });
    expect(await harness.slot(3)).toMatchObject({ runId: created.runId });
    expect(await harness.runs()).toHaveLength(1);
  });

  test('a request prepared first joins the calendar run that beat it', async () => {
    const { harness, resident, binding } = await setup();
    const peer = await openPeer(resident);
    const fired = harness.once('before', isRunNowWrite, async () => {
      await resident.main.observe({ observedAt: 3 * MINUTE });
    });
    const joined = await runNow(peer, binding, 'one', 3 * MINUTE - 1);
    expect(fired()).toBe(true);
    expect(joined).toMatchObject({
      outcome: 'joined',
      origin: 'calendar',
      runId: (await harness.slot(3))?.runId,
    });
    expect(await harness.runs()).toHaveLength(1);
  });

  test('a run that settles during a join is not reused', async () => {
    const { harness, resident, binding } = await setup();
    const first = await runNow(resident.main, binding, 'one', STARTED_AT);
    harness.once('before', isRunNowWrite, () =>
      harness.settle(resident.ledger, String(first.runId), 'completed'),
    );
    const second = await runNow(resident.main, binding, 'two', STARTED_AT + 1);
    expect(second).toMatchObject({ outcome: 'created', status: 'RUNNING' });
    expect(second.runId).not.toBe(first.runId);

    // The same race against the calendar leaves the minute due.
    harness.once('before', isCalendarWrite, () =>
      harness.settle(resident.ledger, String(second.runId), 'completed'),
    );
    await expect(
      resident.main.observe({ observedAt: 3 * MINUTE }),
    ).resolves.toMatchObject({ admitted: 0, replayed: 0 });
    expect(await harness.slot(3)).toBeNull();
    await expect(
      resident.main.observe({ observedAt: 3 * MINUTE + 1 }),
    ).resolves.toMatchObject({ admitted: 1 });
    expect((await harness.slot(3))?.runId).not.toBe(second.runId);
    expect(await harness.runs()).toHaveLength(3);
  });

  test('ordinary progress of the active run does not refuse a join', async () => {
    const { harness, resident, binding } = await setup();
    const first = await runNow(resident.main, binding, 'one', STARTED_AT);
    /** @type {any} */
    let joined;
    await harness.settle(
      resident.ledger,
      String(first.runId),
      'completed',
      async () => {
        joined = await runNow(resident.main, binding, 'two', STARTED_AT + 1);
      },
    );
    expect(joined).toMatchObject({ outcome: 'joined', runId: first.runId });
    expect(await harness.runs()).toHaveLength(1);
  });

  test('unordered observers and repeated keys always converge on one run per minute', async () => {
    const { harness, resident, binding } = await setup();
    const rounds = 8;
    for (let round = 0; round < rounds; round += 1) {
      const at = (3 + round) * MINUTE;
      const views = [1, 2, 3, 4].map(() => resident.observer());
      for (const view of views) {
        // Bind each view before the minute so they all race the same cursor.
        await view.observe({ observedAt: at - 1 });
      }
      const keys = [`a-${round}`, `b-${round}`, `a-${round}`];
      const settled = await Promise.allSettled([
        views[0].observe({ observedAt: at }),
        ...keys.map((key, index) =>
          runNow(views[index + 1], binding, key, at - (round % 2)),
        ),
      ]);
      // Without the worker's ordering an observation may lose its commit.
      // It must fail as a conflict and never as a second admission.
      if (settled[0].status === 'rejected') {
        expect(String(settled[0].reason)).toMatch(
          /changed concurrently|Conditional|conflicts with durable state/,
        );
      }
      await resident.observer().observe({ observedAt: at });
      const slot = await harness.slot(3 + round);
      expect(slot).not.toBeNull();
      for (const result of settled.slice(1)) {
        if (result.status === 'rejected') throw result.reason;
        expect(result.value).toMatchObject({ runId: slot?.runId });
      }
      expect(await harness.runs()).toHaveLength(round + 1);
      await harness.settle(resident.ledger, String(slot?.runId), 'completed');
    }
  });
});

describe('lost replies and restarts', () => {
  test.each([
    ['before the commit', 'before'],
    ['after the commit', 'after'],
  ])('a start interrupted %s happens exactly once', async (_label, point) => {
    const { harness, app, resident, binding } = await setup();
    const interrupted = harness.once(
      /** @type {'before'|'after'} */ (point),
      isRunNowWrite,
      () => {
        throw new Error('interrupted');
      },
    );
    const first = await runNow(resident.main, binding, 'one', STARTED_AT).catch(
      (error) => error,
    );
    expect(interrupted()).toBe(true);
    if (point === 'before') {
      expect(first).toMatchObject({ message: 'interrupted' });
      expect(await harness.runs()).toHaveLength(0);
    } else {
      expect(first).toMatchObject({ outcome: 'created' });
    }
    const next = await harness.startWorker(app, {
      predecessor: await resident.stop(),
    });
    await next.main.observe({ observedAt: STARTED_AT + 1 });
    const retried = await runNow(next.main, binding, 'one', STARTED_AT + 2);
    expect(retried.outcome).toBe(point === 'before' ? 'created' : 'replayed');
    expect(await harness.runs()).toHaveLength(1);
    // The hold is durable: the next minute still joins after the restart.
    await next.main.observe({ observedAt: 3 * MINUTE });
    expect(await harness.slot(3)).toMatchObject({ runId: retried.runId });
    expect(await harness.runs()).toHaveLength(1);
  });

  test('a lost reply to a calendar join is recognized instead of failing the worker', async () => {
    const { harness, resident, binding } = await setup();
    const created = await runNow(resident.main, binding, 'one', STARTED_AT);
    const interrupted = harness.once('after', isCalendarWrite, () => {
      throw new Error('interrupted');
    });
    await expect(
      resident.main.observe({ observedAt: 3 * MINUTE }),
    ).resolves.toMatchObject({ replayed: 1 });
    expect(interrupted()).toBe(true);
    expect(await harness.slot(3)).toMatchObject({ runId: created.runId });
  });

  test('a replaced worker cannot join, start or record a request', async () => {
    const { harness, app, resident, binding } = await setup();
    const active = await runNow(resident.main, binding, 'one', STARTED_AT);
    /** @type {any} */
    let next;
    harness.once('before', isRunNowWrite, async () => {
      next = await harness.startWorker(app, {
        predecessor: await resident.stop(),
      });
    });
    await expect(
      runNow(resident.main, binding, 'two', STARTED_AT + 1),
    ).rejects.toThrow(/ownership was lost/);
    await next.main.observe({ observedAt: STARTED_AT + 2 });
    expect(
      await runNow(next.main, binding, 'two', STARTED_AT + 3),
    ).toMatchObject({ outcome: 'joined', runId: active.runId });
  });

  test('a replacement worker joins a calendar run that is still active', async () => {
    const { harness, app, resident, binding } = await setup();
    await resident.main.observe({ observedAt: 3 * MINUTE });
    const next = await harness.startWorker(app, {
      predecessor: await resident.stop(),
    });
    await next.main.observe({ observedAt: 4 * MINUTE });
    expect(
      await runNow(next.main, binding, 'one', 4 * MINUTE + 1),
    ).toMatchObject({
      outcome: 'joined',
      origin: 'calendar',
      runId: (await harness.slot(3))?.runId,
    });
    expect(await harness.runs()).toHaveLength(1);
  });

  test('a replacement worker joins a requested run that a minute already joined', async () => {
    const { harness, app, resident, binding } = await setup();
    const created = await runNow(resident.main, binding, 'one', STARTED_AT);
    await resident.main.observe({ observedAt: 3 * MINUTE });
    expect((await harness.slot(3))?.runNowId).toBe(
      createRunNowId(APP_ID, 'one'),
    );
    const next = await harness.startWorker(app, {
      predecessor: await resident.stop(),
    });
    await next.main.observe({ observedAt: 4 * MINUTE });
    expect(
      await runNow(next.main, binding, 'two', 4 * MINUTE + 1),
    ).toMatchObject({
      outcome: 'joined',
      origin: 'manual',
      runId: created.runId,
    });
    expect(await harness.runs()).toHaveLength(1);
  });
});

describe('request keys', () => {
  test('a key names its original run forever and a fresh key starts new work', async () => {
    const { harness, app, resident, binding } = await setup();
    const first = await runNow(resident.main, binding, 'one', STARTED_AT);
    const alias = await runNow(resident.main, binding, 'two', STARTED_AT + 1);
    await harness.settle(resident.ledger, String(first.runId), 'completed');
    for (const key of ['one', 'two']) {
      expect(
        await runNow(resident.main, binding, key, STARTED_AT + 2),
      ).toMatchObject({
        outcome: 'replayed',
        status: 'COMPLETED',
        runId: first.runId,
      });
    }
    expect(alias.runId).toBe(first.runId);
    const next = await harness.startWorker(app, {
      predecessor: await resident.stop(),
    });
    await next.main.observe({ observedAt: STARTED_AT + 3 });
    expect(await runNow(next.main, binding, 'one', 9 * MINUTE)).toMatchObject({
      outcome: 'replayed',
      runId: first.runId,
    });
    const fresh = await runNow(next.main, binding, 'three', STARTED_AT + 4);
    expect(fresh).toMatchObject({ outcome: 'created', status: 'RUNNING' });
    expect(fresh.runId).not.toBe(first.runId);
    expect(await harness.runs()).toHaveLength(2);
  });

  test('a failed run is final for its key and does not block a fresh one', async () => {
    const { harness, resident, binding } = await setup();
    const first = await runNow(resident.main, binding, 'one', STARTED_AT);
    await harness.settle(resident.ledger, String(first.runId), 'failed');
    expect(
      await runNow(resident.main, binding, 'one', STARTED_AT + 1),
    ).toMatchObject({ outcome: 'replayed', status: 'FAILED' });
    expect(
      await runNow(resident.main, binding, 'two', STARTED_AT + 2),
    ).toMatchObject({ outcome: 'created', status: 'RUNNING' });
  });

  test('a key conflicts across schedules, and a changed binding is rejected', async () => {
    const { harness, app, resident, binding } = await setup({
      schedules: { [SCHEDULE_ID]: {}, other: { cron: '30 4 1 1 *' } },
    });
    const first = await runNow(resident.main, binding, 'one', STARTED_AT);
    const transactions = harness.transactions();
    expect(
      await runNow(resident.main, app.bindings.other, 'one', STARTED_AT),
    ).toMatchObject({
      outcome: 'refused',
      reason: 'key-conflict',
      scheduleId: 'other',
      runId: first.runId,
      status: 'RUNNING',
    });
    // The definition digest covers the sealed input, calendar and revision.
    const changed = createRunNowApp({
      schedules: { [SCHEDULE_ID]: { input: { requestedBy: 'edited' } } },
    }).bindings[SCHEDULE_ID];
    expect(changed.definitionId).not.toBe(binding.definitionId);
    await expect(
      runNow(resident.main, changed, 'two', STARTED_AT),
    ).rejects.toThrow(/does not match the resident schedule/);
    expect(harness.transactions()).toBe(transactions);
    expect(await harness.runs()).toHaveLength(1);
  });

  test('an ordinary start with a colliding identity is never adopted', async () => {
    const { harness, resident, binding } = await setup();
    const requestId = createRunNowId(APP_ID, 'one');
    await resident.ledger.createWorkflowRun({
      runId: createRunNowRunId(APP_ID, requestId),
      appId: APP_ID,
      revisionId: binding.revisionId,
      workflowId: binding.workflowId,
      definition: binding.workflowPlanPayload.definition,
      input: binding.scheduleDefinition.input,
      callerMetadata: {},
      transitionId: 'operator-start',
      actor: { kind: 'workflow-operator', id: 'local' },
      observedAt: STARTED_AT,
    });
    await expect(
      runNow(resident.main, binding, 'one', STARTED_AT),
    ).rejects.toThrow(/conflict|different/i);
    await expect(
      readRunNowDecision({
        context: harness.context,
        ledger: harness.ledger,
        control: harness.control,
        binding,
        request: createRunNowRequest(binding, requestId),
      }),
    ).rejects.toThrow(/conflict/i);
  });
});

describe('an active run that cannot be joined', () => {
  test('blocked and cancelling runs refuse requests and keep the calendar due', async () => {
    const { harness, resident, binding } = await setup();
    const first = await runNow(resident.main, binding, 'one', STARTED_AT);
    /** @type {any} */
    let cancelling;
    await harness.settle(
      resident.ledger,
      String(first.runId),
      'lost',
      async (port) => {
        const cancelled = await port.requestCancellation({ requestId: 'stop' });
        expect(cancelled.outcome).toBe('cancellation-requested');
        cancelling = await runNow(resident.main, binding, 'two', STARTED_AT);
        await resident.main.observe({ observedAt: 3 * MINUTE });
      },
    );
    expect(cancelling).toMatchObject({
      outcome: 'refused',
      reason: 'active-run-cancelling',
      runId: first.runId,
      status: 'RUNNING',
    });
    expect(
      await runNow(resident.main, binding, 'two', 4 * MINUTE),
    ).toMatchObject({
      outcome: 'refused',
      reason: 'active-run-blocked',
      runId: first.runId,
      status: 'BLOCKED',
    });
    // The original key still reports its own run rather than a refusal.
    expect(
      await runNow(resident.main, binding, 'one', 4 * MINUTE),
    ).toMatchObject({ outcome: 'replayed', status: 'BLOCKED' });
    await resident.main.observe({ observedAt: 5 * MINUTE });
    expect(await harness.cursor()).toMatchObject({ horizon: 2 * MINUTE });
    expect(
      await inspectScheduleWindow(
        harness.control,
        binding,
        5 * MINUTE,
        false,
        harness.ledger,
      ),
    ).toMatchObject({ coalescing: false, due: 5 * MINUTE, earlierDueCount: 2 });

    const blocked = await resident.ledger.rebuildRun(String(first.runId));
    await resident.ledger.retireUnknownWorkflowActivity({
      actor: { kind: 'local', id: 'operator' },
      decision: {
        runId: first.runId,
        requestId: 'retire-blocked',
        expectedVersion: blocked?.run.version,
        attemptId: blocked?.attempts[0].attemptId,
        uncertaintyEventId: blocked?.events.at(-1)?.event_id,
        reason: 'no transcript',
        effectCheckRef: 'checked',
        runnerStopped: true,
        helpersStopped: true,
        noTranscript: true,
      },
    });
    // A refused key was never recorded, so it can now start the due minute.
    expect(
      await runNow(resident.main, binding, 'two', 5 * MINUTE + 1),
    ).toMatchObject({
      outcome: 'created',
      origin: 'calendar',
      scheduledAt: 5 * MINUTE,
    });
    expect(await harness.runs()).toHaveLength(2);
  });

  test('a run waiting on a timer is active work', async () => {
    const { harness, resident, binding } = await setup({
      schedules: { [SCHEDULE_ID]: { cron: '10 * * * *' } },
      waitMs: 24 * 60 * MINUTE,
    });
    const first = await runNow(resident.main, binding, 'one', STARTED_AT);
    expect(
      await runNow(resident.main, binding, 'two', 4 * MINUTE),
    ).toMatchObject({ outcome: 'joined', runId: first.runId });
    // No minute is due yet: the calendar waits without consuming the window.
    const cursor = await harness.cursor();
    await resident.main.observe({ observedAt: 5 * MINUTE });
    await resident.main.observe({ observedAt: 5 * MINUTE + 1 });
    expect(await harness.cursor()).toEqual(cursor);
    await resident.main.observe({ observedAt: 10 * MINUTE });
    expect(await harness.slot(10)).toMatchObject({ runId: first.runId });
    // Cancelling a waiting run settles it, so the next request starts anew.
    await cancel(resident.ledger, String(first.runId));
    expect(
      await runNow(resident.main, binding, 'three', 11 * MINUTE),
    ).toMatchObject({ outcome: 'created', origin: 'manual' });
    expect(await harness.runs()).toHaveLength(2);
  });
});

describe('admission and release changes', () => {
  test('a pause refuses new requests, still answers old ones and keeps the hold', async () => {
    const { harness, resident, binding } = await setup();
    const first = await runNow(resident.main, binding, 'one', STARTED_AT);
    await resident.change('pause', 0, 3);
    const transactions = harness.transactions();
    expect(
      await runNow(resident.main, binding, 'two', 3 * MINUTE),
    ).toMatchObject({
      outcome: 'refused',
      reason: 'admission-closed',
      runId: null,
    });
    expect(
      await runNow(resident.main, binding, 'one', 3 * MINUTE),
    ).toMatchObject({ outcome: 'replayed', runId: first.runId });
    await resident.main.observe({ observedAt: 3 * MINUTE });
    expect(harness.transactions()).toBe(transactions);
    await resident.change('resume', 1, 4);
    await resident.main.observe({ observedAt: 4 * MINUTE });
    expect(await harness.slot(4)).toMatchObject({
      runId: first.runId,
      skipped: { count: 1, firstScheduledAtMs: 3 * MINUTE },
    });
    expect(await harness.runs()).toHaveLength(1);
  });

  test('a pause that commits first wins over a prepared request', async () => {
    const { harness, resident, binding } = await setup();
    harness.once('before', isRunNowWrite, () => resident.change('pause', 0, 3));
    expect(
      await runNow(resident.main, binding, 'one', STARTED_AT),
    ).toMatchObject({ outcome: 'refused', reason: 'admission-closed' });
    expect(await harness.runs()).toHaveLength(0);
  });

  test('a handoff carries the calendar but neither the old keys nor the hold', async () => {
    const { harness, app, resident, binding } = await setup();
    const first = await runNow(resident.main, binding, 'one', STARTED_AT);
    await resident.change('pause', 0, 3);
    const replacement = createRunNowApp({ source: 'replacement' });
    const next = replacement.bindings[SCHEDULE_ID];
    await harness.settle(resident.ledger, String(first.runId), 'completed');
    const b = await harness.startWorker(replacement, {
      predecessor: await resident.stop(),
    });
    await b.change('handoff', 1, 4, { fromRevisionId: app.revisionId });
    expect(await harness.control.getRunNowHold(await harness.cursor())).toBe(
      null,
    );
    await b.main.observe({ observedAt: 4 * MINUTE });
    expect(await harness.slot(4)).toMatchObject({
      revisionId: replacement.revisionId,
      skipped: { count: 1, firstScheduledAtMs: 3 * MINUTE },
    });
    expect(await runNow(b.main, next, 'one', 4 * MINUTE)).toMatchObject({
      outcome: 'refused',
      reason: 'key-conflict',
      runId: first.runId,
      status: 'COMPLETED',
    });
    expect(await runNow(b.main, next, 'two', 4 * MINUTE)).toMatchObject({
      outcome: 'joined',
      runId: (await harness.slot(4))?.runId,
    });
  });
});

describe('builds that predate run-now', () => {
  // Those builds look up a slot only after the activation boundary, and refuse
  // a slot that names run-now work. So the joined slot has to be the boundary.
  test('a joined minute is never where an older build looks', async () => {
    const { harness, app, resident, binding } = await setup({
      schedules: { [SCHEDULE_ID]: { cron: '10 * * * *' } },
    });
    const first = await runNow(resident.main, binding, 'one', STARTED_AT);
    await resident.main.observe({ observedAt: 10 * MINUTE });
    const joined = { activationBoundary: 10 * MINUTE, horizon: 10 * MINUTE };
    expect(await harness.cursor()).toMatchObject(joined);
    const last = {
      scheduledAt: 10 * MINUTE,
      runId: first.runId,
      skipped: null,
    };
    /** @param {typeof binding} build @param {number} minute @param {boolean} [carry] */
    const inspect = async (build, minute, carry) =>
      await inspectScheduleWindow(
        harness.control,
        build,
        minute * MINUTE,
        carry,
        harness.ledger,
      );
    expect(await inspect(binding, 11)).toMatchObject({
      last,
      coalescing: true,
      due: null,
    });

    await harness.settle(resident.ledger, String(first.runId), 'completed');
    await resident.main.observe({ observedAt: 11 * MINUTE });
    expect(await harness.cursor()).toMatchObject({
      ...joined,
      horizon: 11 * MINUTE,
    });
    expect(await inspect(binding, 12)).toMatchObject({
      last,
      coalescing: false,
    });

    // The candidate of a paused switch still reports the shared minute.
    await resident.change('pause', 0, 12);
    const replacement = createRunNowApp({
      schedules: { [SCHEDULE_ID]: { cron: '10 * * * *' } },
      source: 'replacement',
    });
    const next = replacement.bindings[SCHEDULE_ID];
    expect(await inspect(next, 12, true)).toMatchObject({
      binding: 'transferable',
      last,
    });
    const b = await harness.startWorker(replacement, {
      predecessor: await resident.stop(),
    });
    await b.change('handoff', 1, 13, { fromRevisionId: app.revisionId });
    expect(await inspect(next, 13)).toMatchObject({
      binding: 'current',
      last: null,
    });
    // A later ordinary minute is recorded after the boundary as usual.
    await b.main.observe({ observedAt: 70 * MINUTE });
    expect(await inspect(next, 70)).toMatchObject({
      last: { scheduledAt: 70 * MINUTE },
    });
  });

  test('a minute that joins after a login keeps the login consumed', async () => {
    const loginSession = `wls1_${digest('session-a').value}`;
    const { harness, app, resident, binding } = await setup(
      {
        schedules: { [SCHEDULE_ID]: { cron: '10 * * * *', runAtLogin: true } },
      },
      { loginSession },
    );
    const [login] = await harness.runs();
    await harness.settle(resident.ledger, login.runId, 'completed');
    const manual = await runNow(resident.main, binding, 'one', 3 * MINUTE);
    expect(manual).toMatchObject({ outcome: 'created', origin: 'manual' });
    await resident.main.observe({ observedAt: 10 * MINUTE });
    expect(await harness.slot(10)).toMatchObject({ runId: manual.runId });
    await harness.settle(resident.ledger, String(manual.runId), 'completed');
    const again = await harness.startWorker(app, {
      predecessor: await resident.stop(),
      loginSession,
    });
    await again.main.observe({ observedAt: 11 * MINUTE });
    expect(await harness.runs()).toHaveLength(2);
    expect(
      await inspectScheduleWindow(
        harness.control,
        binding,
        11 * MINUTE,
        false,
        harness.ledger,
      ),
    ).toMatchObject({
      last: { scheduledAt: 10 * MINUTE, runId: manual.runId },
      coalescing: false,
    });
  });
});

describe('login refreshes', () => {
  const loginSession = `wls1_${digest('session-a').value}`;
  const schedules = {
    [SCHEDULE_ID]: { cron: '0 5 1 1 *', runAtLogin: true },
  };

  test('a request joins the login run, and a login waits for earlier manual work', async () => {
    const { harness, app, resident, binding } = await setup(
      { schedules },
      { loginSession },
    );
    const joined = await runNow(resident.main, binding, 'one', STARTED_AT + 1);
    expect(joined).toMatchObject({ outcome: 'joined', origin: 'login' });
    await harness.settle(resident.ledger, String(joined.runId), 'completed');
    const manual = await runNow(resident.main, binding, 'two', 3 * MINUTE);
    expect(manual).toMatchObject({ outcome: 'created', origin: 'manual' });

    const relogin = await harness.startWorker(app, {
      predecessor: await resident.stop(),
      loginSession: `wls1_${digest('session-b').value}`,
    });
    await relogin.main.observe({ observedAt: 4 * MINUTE });
    expect(await harness.runs()).toHaveLength(2);
    await harness.settle(relogin.ledger, String(manual.runId), 'completed');
    await expect(
      relogin.main.observe({ observedAt: 5 * MINUTE }),
    ).resolves.toMatchObject({ admitted: 1 });
    expect(await harness.runs()).toHaveLength(3);
  });

  test('a login consumed by a request whose reply was lost is not requested again', async () => {
    const { harness, app, resident, binding } = await setup(
      { schedules },
      { loginSession },
    );
    const [login] = await harness.runs();
    await harness.settle(resident.ledger, login.runId, 'completed');
    const manual = await runNow(resident.main, binding, 'one', 3 * MINUTE);
    const next = await harness.startWorker(app, {
      predecessor: await resident.stop(),
      loginSession: `wls1_${digest('session-b').value}`,
    });
    await next.main.observe({ observedAt: 4 * MINUTE });
    await harness.settle(next.ledger, String(manual.runId), 'completed');
    harness.once('after', isRunNowWrite, () => {
      throw new Error('interrupted');
    });
    const consumed = await runNow(next.main, binding, 'two', 5 * MINUTE);
    expect(consumed).toMatchObject({ outcome: 'created', origin: 'login' });
    await harness.settle(next.ledger, String(consumed.runId), 'completed');
    await expect(
      next.main.observe({ observedAt: 6 * MINUTE }),
    ).resolves.toMatchObject({ admitted: 0, advanced: 1 });
    expect(await harness.runs()).toHaveLength(3);
  });
});

describe('isolation and stored formats', () => {
  test('another schedule neither waits for nor joins held work', async () => {
    const { harness, app, resident, binding } = await setup({
      schedules: { [SCHEDULE_ID]: {}, other: {} },
    });
    const first = await runNow(resident.main, binding, 'one', STARTED_AT);
    await resident.main.observe({ observedAt: 3 * MINUTE });
    const other = await harness.slot(3, 'other');
    expect(other?.runId).not.toBe(first.runId);
    expect(other).not.toHaveProperty('runNowId');
    expect(
      await runNow(resident.main, app.bindings.other, 'two', 3 * MINUTE),
    ).toMatchObject({ outcome: 'joined', runId: other?.runId });
    expect(await harness.runs()).toHaveLength(2);
  });

  test("overlap 'allow' is refused without a write and still admits independently", async () => {
    const { harness, resident, binding } = await setup({
      schedules: { [SCHEDULE_ID]: { overlap: 'allow' } },
    });
    const transactions = harness.transactions();
    expect(
      await runNow(resident.main, binding, 'one', 3 * MINUTE),
    ).toMatchObject({ outcome: 'refused', reason: 'requires-coalesce' });
    expect(harness.transactions()).toBe(transactions);
    await resident.main.observe({ observedAt: 3 * MINUTE });
    await resident.main.observe({ observedAt: 4 * MINUTE });
    expect(await harness.runs()).toHaveLength(2);
  });

  test('cursors keep their original format, and only a joined slot is versioned', async () => {
    const { harness, resident, binding } = await setup();
    const format = Object.keys((await harness.rawCursor()) ?? {}).sort();
    await runNow(resident.main, binding, 'one', STARTED_AT);
    const held = await harness.rawCursor();
    expect(held).toMatchObject({ schema_version: 1 });
    expect(Object.keys(held ?? {}).sort()).toEqual(format);
    await resident.main.observe({ observedAt: 3 * MINUTE });
    expect(Object.keys((await harness.rawCursor()) ?? {}).sort()).toEqual(
      format,
    );

    /** @param {Record<string, any>} changes */
    const readWith = async (changes) => {
      const { db, tableName } = harness.context;
      const control = createScheduleControl({
        tableName,
        db: {
          ...db,
          async get(/** @type {Parameters<typeof db.get>[0]} */ params) {
            const row = await db.get(params);
            return row?.record_kind === 'schedule-occurrence'
              ? { ...row, ...changes }
              : row;
          },
        },
      });
      const slot = await harness.slot(3);
      return await control.getOccurrence({
        occurrenceId: String(slot?.occurrenceId),
      });
    };
    expect(await readWith({})).toMatchObject({ scheduledAt: 3 * MINUTE });
    // Neither an older reader's schema nor another run can claim this slot.
    await expect(readWith({ schema_version: 2 })).rejects.toThrow(/exactly/);
    await expect(readWith({ schema_version: 4 })).rejects.toThrow(/schema/);
    await expect(
      readWith({ run_now_id: createRunNowId(APP_ID, 'another') }),
    ).rejects.toThrow(/invalid/);
  });
});

describe('review regressions: observer abort and empty-window cache', () => {
  test('a stopping observer rejects run-now instead of reporting admission-closed', async () => {
    const { harness, app, resident, binding } = await setup();
    const controller = new AbortController();
    const stopping = createResidentScheduleObserver({
      ledger: resident.ledger,
      ownership: resident.owner,
      execution: app.execution,
      controlContext: harness.context,
      signal: controller.signal,
    });
    await stopping.observe({ observedAt: STARTED_AT });
    controller.abort();
    await expect(
      runNow(stopping, binding, 'stopping-key', STARTED_AT + 1),
    ).rejects.toThrow(/Resident is stopping/);
    expect(await harness.runs()).toHaveLength(0);
  });

  test('an empty held window advances in the same minute once the manual run settles', async () => {
    const { harness, resident, binding } = await setup({
      schedules: { [SCHEDULE_ID]: { cron: '10 * * * *' } },
    });
    const first = await runNow(resident.main, binding, 'one', STARTED_AT);
    const heldVersion = (await harness.cursor()).version;
    await expect(
      resident.main.observe({ observedAt: 3 * MINUTE }),
    ).resolves.toMatchObject({ admitted: 0, advanced: 0 });
    expect(await harness.cursor()).toMatchObject({
      horizon: 2 * MINUTE,
      version: heldVersion,
    });

    await harness.settle(resident.ledger, String(first.runId), 'completed');
    await expect(
      resident.main.observe({ observedAt: 3 * MINUTE + 15_000 }),
    ).resolves.toMatchObject({ admitted: 0, advanced: 1 });
    expect(await harness.cursor()).toMatchObject({
      horizon: 3 * MINUTE,
      version: heldVersion + 1,
    });
  });
});

describe('review regressions: same-transaction join fencing and stale takeover', () => {
  test('joinRunNowRequest fences the schedule hold in the same transaction', async () => {
    const { harness, app, resident, binding } = await setup({
      schedules: { [SCHEDULE_ID]: {}, other: {} },
    });
    const otherRun = await runNow(
      resident.main,
      app.bindings.other,
      'other-manual',
      STARTED_AT,
    );
    const foreignRun = await resident.ledger.getRun(String(otherRun.runId));
    const refreshCursor = await harness.cursor(SCHEDULE_ID);
    const badRequestId = createRunNowId(APP_ID, 'cross-schedule-join');
    const authority = resident.ledger.getCoordinatorAuthority();
    if (!authority || !foreignRun) {
      throw new Error('Expected coordinator authority and foreign run.');
    }
    await expect(
      joinRunNowRequest(
        {
          db: harness.context.db,
          tableName: harness.context.tableName,
          coordinatorAuthority: authority,
        },
        {
          requestId: badRequestId,
          binding,
          cursor: refreshCursor,
          owner: resident.owner,
          run: foreignRun,
          originId: createRunNowId(APP_ID, 'other-manual'),
          observedAt: STARTED_AT + 1,
        },
      ),
    ).rejects.toThrow(/Conditional|condition/i);
    expect(
      await readRunNowRequest(harness.context, APP_ID, badRequestId),
    ).toBeNull();
  });

  test('joinOccurrence fails on stale coordinator takeover instead of swallowing it', async () => {
    const { harness, app, resident, binding } = await setup();
    const created = await runNow(resident.main, binding, 'one', STARTED_AT);
    /** @type {any} */
    let replacement;
    const fired = harness.once('before', isCalendarWrite, async () => {
      replacement = await harness.startWorker(app, {
        predecessor: await resident.stop(),
      });
      await replacement.main.observe({ observedAt: 3 * MINUTE + 20 });
    });
    await expect(
      resident.main.observe({ observedAt: 3 * MINUTE + 50 }),
    ).rejects.toThrow(/stale|authority|superseded|replaced/i);
    expect(fired()).toBe(true);
    expect(await harness.slot(3)).toMatchObject({ runId: created.runId });
  });

  test('joinOccurrence rejects throughInclusive > scheduledAt and fences prior hold', async () => {
    const { harness, resident, binding } = await setup({
      schedules: { [SCHEDULE_ID]: { cron: '10 * * * *' } },
    });
    const created = await runNow(resident.main, binding, 'one', STARTED_AT);
    const run = await resident.ledger.getRun(String(created.runId));
    if (!run) throw new Error('Expected active run.');
    const expectedCursor = await harness.cursor();
    const runNowId = createRunNowId(APP_ID, 'one');
    const authority = resident.ledger.getCoordinatorAuthority();
    const boundControl = createScheduleControl({
      ...harness.context,
      coordinatorAuthority: authority,
    });
    const cause = createScheduleRunCause({
      appId: APP_ID,
      scheduleId: SCHEDULE_ID,
      definitionId: binding.definitionId,
      scheduledAt: 10 * MINUTE,
    });
    const runId = createWorkflowRunId({
      appId: APP_ID,
      idempotencyKey: cause.occurrenceId,
    });
    await expect(
      boundControl.joinOccurrence({
        expectedCursor,
        scheduledAt: 10 * MINUTE,
        throughInclusive: 15 * MINUTE,
        skipped: null,
        workflowId: binding.workflowId,
        planId: binding.planId,
        runId,
        cause,
        owner: resident.owner,
        observedAt: 15 * MINUTE,
        runNowId,
        activeRun: run,
      }),
    ).rejects.toThrow(/cannot join/i);

    // Deleting the hold record before commit must fail the transaction even if
    // the cursor itself was untouched.
    const rawCursor = await harness.rawCursor();
    if (!rawCursor) throw new Error('Expected raw cursor record.');
    harness.once('before', isCalendarWrite, async () => {
      await harness.context.db.remove({
        tableName: harness.context.tableName,
        keyName: 'run_id',
        keyValue: rawCursor.run_id,
        sortKeyName: 'sort_key',
        sortKeyValue: 'schedule-control/v1/run-now-hold',
      });
    });
    await expect(
      boundControl.joinOccurrence({
        expectedCursor,
        scheduledAt: 10 * MINUTE,
        throughInclusive: 10 * MINUTE,
        skipped: null,
        workflowId: binding.workflowId,
        planId: binding.planId,
        runId,
        cause,
        owner: resident.owner,
        observedAt: 10 * MINUTE,
        runNowId,
        activeRun: run,
      }),
    ).rejects.toThrow(/Conditional|condition/i);
    expect(await harness.slot(10)).toBeNull();
  });

  test('joinOccurrence returns the durable retained occurrence on lost reply/replay', async () => {
    const { harness, resident, binding, app } = await setup({
      schedules: { [SCHEDULE_ID]: { cron: '10 * * * *' }, other: {} },
    });
    const created = await runNow(resident.main, binding, 'one', STARTED_AT);
    const run = await resident.ledger.getRun(String(created.runId));
    if (!run) throw new Error('Expected active run.');
    const expectedCursor = await harness.cursor();
    const runNowId = createRunNowId(APP_ID, 'one');
    const authority = resident.ledger.getCoordinatorAuthority();
    const boundControl = createScheduleControl({
      ...harness.context,
      coordinatorAuthority: authority,
    });
    const cause = createScheduleRunCause({
      appId: APP_ID,
      scheduleId: SCHEDULE_ID,
      definitionId: binding.definitionId,
      scheduledAt: 10 * MINUTE,
    });
    const slot = {
      expectedCursor,
      scheduledAt: 10 * MINUTE,
      throughInclusive: 10 * MINUTE,
      skipped: null,
      workflowId: binding.workflowId,
      planId: binding.planId,
      runId: createWorkflowRunId({
        appId: APP_ID,
        idempotencyKey: cause.occurrenceId,
      }),
      cause,
      owner: resident.owner,
      runNowId,
      activeRun: run,
    };
    const earlier = 10 * MINUTE + 11;
    const later = 10 * MINUTE + 555;
    const other = await runNow(
      resident.main,
      app.bindings.other,
      'other',
      STARTED_AT,
    );
    const otherRun = await resident.ledger.getRun(String(other.runId));
    if (!otherRun) throw new Error('Expected another active run.');
    await expect(
      boundControl.joinOccurrence({
        ...slot,
        observedAt: earlier,
        activeRun: otherRun,
      }),
    ).rejects.toThrow(/cannot join/i);
    expect(await harness.slot(10)).toBeNull();
    harness.once('before', isCalendarWrite, async () => {
      await boundControl.joinOccurrence({ ...slot, observedAt: earlier });
    });
    const result = await boundControl.joinOccurrence({
      ...slot,
      observedAt: later,
    });
    expect(result.createdAt).toBe(earlier);
  });
});

describe('review regressions: tampered and partial run-now records', () => {
  test.each(['deleted', 'lowered'])(
    'a %s hold before the first due minute cannot release manual work',
    async (damage) => {
      const { harness, resident, binding } = await setup();
      await runNow(resident.main, binding, 'held', STARTED_AT);
      const cursor = await harness.rawCursor();
      if (!cursor) throw new Error('Expected a cursor.');
      const key = {
        tableName: harness.context.tableName,
        keyName: 'run_id',
        keyValue: cursor.run_id,
        sortKeyName: 'sort_key',
        sortKeyValue: 'schedule-control/v1/run-now-hold',
      };
      const hold = await harness.context.db.get({
        ...key,
        consistentRead: true,
      });
      if (!hold) throw new Error('Expected a hold.');
      if (damage === 'deleted') await harness.context.db.remove(key);
      else
        await harness.context.db.put({
          tableName: key.tableName,
          keyName: key.keyName,
          sortKeyName: key.sortKeyName,
          record: { ...hold, cursor_version: hold.cursor_version - 1 },
        });
      await expect(
        runNow(resident.main, binding, 'new', STARTED_AT + 1),
      ).rejects.toThrow(/hold record/i);
      await expect(
        resident.main.observe({ observedAt: 3 * MINUTE }),
      ).rejects.toThrow(/hold record/i);
      expect(await harness.runs()).toHaveLength(1);
    },
  );

  test('tampered or deleted run-now hold records are rejected instead of allowing a second run or double-join', async () => {
    const { harness, resident, binding } = await setup({
      schedules: { [SCHEDULE_ID]: { cron: '* * * * *' } },
    });
    const first = await runNow(resident.main, binding, 'one', STARTED_AT);
    const rawCursor = await harness.rawCursor();
    if (!rawCursor) throw new Error('Expected raw cursor record.');
    const holdKey = {
      tableName: harness.context.tableName,
      keyName: 'run_id',
      keyValue: rawCursor.run_id,
      sortKeyName: 'sort_key',
      sortKeyValue: 'schedule-control/v1/run-now-hold',
    };
    const originalHold = await harness.context.db.get({
      ...holdKey,
      consistentRead: true,
    });
    if (!originalHold) throw new Error('Expected run-now hold record.');

    // 1. Tampering cursor_version forward must not drop the active hold.
    await harness.context.db.put({
      tableName: harness.context.tableName,
      keyName: 'run_id',
      sortKeyName: 'sort_key',
      record: { ...originalHold, cursor_version: 999 },
    });
    await expect(
      resident.main.observe({ observedAt: 3 * MINUTE }),
    ).rejects.toThrow(/hold record is invalid/i);
    await expect(
      inspectScheduleWindow(harness.control, binding, 3 * MINUTE),
    ).rejects.toThrow(/hold record is invalid/i);
    await expect(resident.change('pause', 0, 3)).rejects.toThrow(
      /hold record is invalid/i,
    );
    expect(await harness.runs()).toHaveLength(1);

    // 2. Flipping joined false -> true without a joined occurrence must fail.
    await harness.context.db.put({
      tableName: harness.context.tableName,
      keyName: 'run_id',
      sortKeyName: 'sort_key',
      record: { ...originalHold, joined: true },
    });
    await expect(
      resident.main.observe({ observedAt: 3 * MINUTE }),
    ).rejects.toThrow(/hold record is invalid|joined schedule occurrence/i);

    // Restore valid hold and let minute 3 join the active manual run.
    await harness.context.db.put({
      tableName: harness.context.tableName,
      keyName: 'run_id',
      sortKeyName: 'sort_key',
      record: originalHold,
    });
    await expect(
      resident.main.observe({ observedAt: 3 * MINUTE }),
    ).resolves.toMatchObject({ admitted: 0, replayed: 1 });
    const joinedHold = await harness.context.db.get({
      ...holdKey,
      consistentRead: true,
    });
    if (!joinedHold) throw new Error('Expected joined run-now hold record.');

    await harness.context.db.put({
      tableName: harness.context.tableName,
      keyName: 'run_id',
      sortKeyName: 'sort_key',
      record: { ...joinedHold, cursor_version: joinedHold.cursor_version - 1 },
    });
    await expect(
      resident.main.observe({ observedAt: 4 * MINUTE }),
    ).rejects.toThrow(/hold record is invalid/i);

    // 3. Flipping joined true -> false must not allow minute 4 to double-join.
    await harness.context.db.put({
      tableName: harness.context.tableName,
      keyName: 'run_id',
      sortKeyName: 'sort_key',
      record: { ...joinedHold, joined: false },
    });
    await expect(
      resident.main.observe({ observedAt: 4 * MINUTE }),
    ).rejects.toThrow(/hold record is invalid/i);
    expect(await harness.slot(4)).toBeNull();

    // 4. Deleting the hold on a joined cursor must fail instead of starting a 2nd run.
    await harness.context.db.remove(holdKey);
    await expect(
      resident.main.observe({ observedAt: 4 * MINUTE }),
    ).rejects.toThrow(/hold record is missing/i);
    await expect(
      inspectScheduleWindow(harness.control, binding, 4 * MINUTE),
    ).rejects.toThrow(/hold record is missing/i);
    expect(await harness.runs()).toHaveLength(1);

    // 5. Restoring the hold, pausing, then deleting the hold fails handoff/resume.
    await harness.context.db.put({
      tableName: harness.context.tableName,
      keyName: 'run_id',
      sortKeyName: 'sort_key',
      record: joinedHold,
    });
    await resident.change('pause', 0, 4);
    await harness.context.db.remove(holdKey);
    await expect(resident.change('resume', 1, 5)).rejects.toThrow(
      /hold record is missing/i,
    );
    expect(first.runId).toBeTruthy();
  });

  test('rolling back to the original revision within the same minute after a joined run succeeds', async () => {
    const { harness, app, resident, binding } = await setup({
      schedules: { [SCHEDULE_ID]: { cron: '10 * * * *' } },
    });
    const first = await runNow(resident.main, binding, 'one', STARTED_AT);
    await resident.main.observe({ observedAt: 10 * MINUTE });
    await harness.settle(resident.ledger, String(first.runId), 'completed');

    // Pause and hand off to Rev B, then pause and roll back to Rev A — all in minute 10.
    const pausedA = await resident.change('pause', 0, 10);
    const revB = createRunNowApp({
      schedules: { [SCHEDULE_ID]: { cron: '10 * * * *' } },
      source: 'rev-b',
    });
    const workerB = await harness.startWorker(revB, {
      predecessor: await resident.stop(),
    });
    const handedB = await workerB.change('handoff', pausedA.version, 10, {
      fromRevisionId: app.revisionId,
    });
    const pausedB = await workerB.change('pause', handedB.version, 10);

    const workerA2 = await harness.startWorker(app, {
      predecessor: await workerB.stop(),
    });
    await workerA2.change('handoff', pausedB.version, 10, {
      fromRevisionId: revB.revisionId,
    });
    await expect(
      workerA2.main.observe({ observedAt: 10 * MINUTE + 30_000 }),
    ).resolves.toMatchObject({ admitted: 0, advanced: 0 });
    await expect(
      inspectScheduleWindow(
        harness.control,
        binding,
        11 * MINUTE,
        false,
        harness.ledger,
      ),
    ).resolves.toMatchObject({
      binding: 'current',
      coalescing: false,
      last: { scheduledAt: 10 * MINUTE, runId: first.runId },
    });
    await expect(
      workerA2.main.observe({ observedAt: 11 * MINUTE }),
    ).resolves.toMatchObject({ admitted: 0, advanced: 1 });
  });

  test('missing or tampered run-now-request records fail projection, replay, conflict and occurrence reads', async () => {
    const { harness, app, resident, binding } = await setup({
      schedules: { [SCHEDULE_ID]: {}, other: {} },
    });
    const first = await runNow(resident.main, binding, 'one', STARTED_AT);
    await runNow(resident.main, binding, 'two', STARTED_AT + 1);
    await resident.main.observe({ observedAt: 3 * MINUTE });
    const req1 = createRunNowId(APP_ID, 'one');
    const req1Key = {
      tableName: harness.context.tableName,
      keyName: 'run_id',
      keyValue: req1,
      sortKeyName: 'sort_key',
      sortKeyValue: 'schedule-control/v1/run-now-request',
    };
    const originalReq1 = await harness.context.db.get({
      ...req1Key,
      consistentRead: true,
    });
    if (!originalReq1) throw new Error('Expected run-now request record.');

    // Tampered workflow_id fails both replay and key-conflict verification.
    await harness.context.db.put({
      tableName: harness.context.tableName,
      keyName: 'run_id',
      sortKeyName: 'sort_key',
      record: { ...originalReq1, workflow_id: 'other-workflow' },
    });
    await expect(
      readRunNowDecision({
        context: harness.context,
        ledger: harness.ledger,
        control: harness.control,
        binding,
        request: createRunNowRequest(binding, req1),
      }),
    ).rejects.toThrow(/Cannot verify run-now request/i);
    await expect(
      readRunNowDecision({
        context: harness.context,
        ledger: harness.ledger,
        control: harness.control,
        binding: app.bindings.other,
        request: createRunNowRequest(app.bindings.other, req1),
      }),
    ).rejects.toThrow(/Cannot verify run-now request/i);

    // Deleting origin request fails joined alias replay, joined occurrence read,
    // and direct manual run replay (must not report busy).
    await harness.context.db.remove(req1Key);
    await expect(
      readRunNowDecision({
        context: harness.context,
        ledger: harness.ledger,
        control: harness.control,
        binding,
        request: createRunNowRequest(binding, createRunNowId(APP_ID, 'two')),
      }),
    ).rejects.toThrow(/request record is missing/i);
    await expect(harness.slot(3)).rejects.toThrow(/request record is missing/i);

    // Settle and advance cursor so run-now retries direct creation with req1.
    await harness.context.db.put({
      tableName: harness.context.tableName,
      keyName: 'run_id',
      sortKeyName: 'sort_key',
      record: originalReq1,
    });
    await harness.settle(resident.ledger, String(first.runId), 'completed');
    await resident.main.observe({ observedAt: 4 * MINUTE });
    await harness.settle(
      resident.ledger,
      String((await harness.slot(4))?.runId),
      'completed',
    );
    await harness.context.db.remove(req1Key);
    await expect(
      runNow(resident.main, binding, 'one', 4 * MINUTE + 100),
    ).rejects.toThrow(/request record is missing/i);
    await expect(
      runNow(resident.main, binding, 'one', 5 * MINUTE),
    ).rejects.toThrow(/request record is missing/i);
    expect(await harness.slot(5)).toBeNull();
  });

  test.each(['created', 'joined'])(
    'losing a %s calendar request cannot reassign its key',
    async (kind) => {
      const { harness, resident, binding } = await setup();
      const first = await runNow(resident.main, binding, 'created', 3 * MINUTE);
      await runNow(resident.main, binding, 'joined', 3 * MINUTE + 1);
      await harness.settle(resident.ledger, String(first.runId), 'completed');
      await harness.context.db.remove({
        tableName: harness.context.tableName,
        keyName: 'run_id',
        keyValue: createRunNowId(APP_ID, kind),
        sortKeyName: 'sort_key',
        sortKeyValue: 'schedule-control/v1/run-now-request',
      });
      await expect(
        runNow(resident.main, binding, kind, 4 * MINUTE),
      ).rejects.toThrow(/request record/i);
      expect(await harness.slot(4)).toBeNull();
      expect(await harness.runs()).toHaveLength(1);
    },
  );
});

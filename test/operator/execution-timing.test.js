/* eslint-env jest */
/* eslint-disable jsdoc/require-jsdoc */

import { afterEach, describe, expect, jest, test } from '@jest/globals';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as realDelay } from 'node:timers/promises';

import createVanillaDB from '../../src/core/lib/db/adapters/vanilla.js';
import {
  createLedgerServiceId,
  createLedgerServiceLifecycle,
  createLedgerServiceSessionId,
} from '../../src/core/lib/db/tables/ledger-service-lifecycle.js';
import { createExecutionLedger } from '../../src/core/lib/db/tables/execution-ledger.js';
import { createWorkflowRunId } from '../../src/core/lib/ledger/workflow-execution-contract.js';
import { createLocalExecutionPayloadStore } from '../../src/core/lib/payload-store/local.js';
import WharfieFunction from '../../src/core/resources/builds/function.js';
import { getActivityAttemptProtocolSymbol } from '../../src/core/runtime/activity-attempt.js';
import { createExecutionLedgerOperatorView } from '../../src/core/runtime/operator/execution-ledger-view.js';
import {
  describeRunTiming,
  describeWorkerStartup,
  formatRunTimingRows,
} from '../../src/core/runtime/operator/execution-timing.js';
import {
  recoverWorkflowLedgerActivity,
  runWorkflowLedgerActivity,
} from '../../src/core/runtime/workflow-ledger-run.js';

const APP_ID = 'timing-app';
const ACTIVITY_ID = 'perform-work';
const REVISION_ID = `wrv1_${createHash('sha256').update('timing').digest('base64url')}`;
const ACTOR = Object.freeze({ kind: 'resident-workflow', id: 'timing-test' });
const symbol = `globalThis[Symbol.for(${JSON.stringify(getActivityAttemptProtocolSymbol(ACTIVITY_ID))})]`;
const pause = (/** @type {number} */ ms) =>
  `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${ms});`;
const completing = `${symbol} = async ({ startFrame, transport }) => {
  await transport.onComponentFrame({
    protocol: 'wharfie.activity', protocolVersion: 1, type: 'completed',
    attemptId: startFrame.attemptId, sequence: 1, result: {},
  });
};`;

/** @type {Array<() => Promise<void>>} */
const cleanups = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

/** @param {{timeoutMs?: number}} [step] */
async function createRun(step = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'wharfie-timing-'));
  const db = createVanillaDB({ path: join(directory, 'control') });
  cleanups.push(async () => {
    await db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  // The durable clock can move independently of the physical attempt.
  let skew = 0;
  const ledger = createExecutionLedger({
    db,
    tableName: 'timing',
    payloadStore: createLocalExecutionPayloadStore({
      path: join(directory, 'payloads'),
      storeId: 'timing-store',
    }),
    now: () => Date.now() + skew,
  });
  const runId = createWorkflowRunId({ appId: APP_ID, idempotencyKey: 'run' });
  await ledger.createWorkflowRun({
    runId,
    appId: APP_ID,
    revisionId: REVISION_ID,
    workflowId: 'example',
    definition: {
      steps: [
        {
          id: 'work',
          kind: 'activity',
          activity: ACTIVITY_ID,
          input: { kind: 'workflow-input' },
          ...step,
        },
      ],
    },
    input: {},
    callerMetadata: {},
    transitionId: 'create',
    actor: ACTOR,
  });
  const inspect = async () => {
    const view = await ledger.rebuildRun(runId);
    if (!view) throw new Error('Expected a retained run.');
    return view;
  };
  return {
    ledger,
    runId,
    effect: join(directory, 'entered'),
    inspect,
    wait: (/** @type {number} */ ms) => {
      skew += ms;
    },
    timing: async () =>
      describeRunTiming(createExecutionLedgerOperatorView(await inspect())),
    /** @param {string} codeString @param {number} [readyTimeoutMs] */
    run: async (codeString, readyTimeoutMs = 10_000) => {
      const view = await inspect();
      const { workflowCursor: cursor, invocations } = view;
      if (!cursor) throw new Error('Expected a workflow cursor.');
      return await runWorkflowLedgerActivity(
        /** @type {Parameters<typeof runWorkflowLedgerActivity>[0]} */ ({
          ledger,
          runId,
          appId: APP_ID,
          revisionId: REVISION_ID,
          workflowId: 'example',
          planId: cursor.planId,
          invocationId: invocations[0].invocationId,
          activityId: ACTIVITY_ID,
          generation: invocations[0].generation,
          cursor: {
            version: cursor.version,
            continuationId: cursor.continuationId,
            stepId: cursor.stepId,
            stepIndex: cursor.stepIndex,
          },
          actor: ACTOR,
          createFencingToken: () => 'timing-fence',
          executeAttempt: (
            /** @type {Readonly<Record<string, any>>} */ start,
          ) =>
            WharfieFunction.runPreparedActivityAttempt(
              ACTIVITY_ID,
              { codeString },
              start,
              { readyTimeoutMs, cancellationGraceMs: 50 },
            ),
        }),
      );
    },
  };
}

/**
 * The real worker must reach the chosen phase before its host watchdog fires.
 * A wall-clock timer can fire at a floored 999 ms for a 1,000 ms delay.
 * @param {Awaited<ReturnType<typeof createRun>>} run
 * @param {'startup'|'handler'} phase
 */
async function runToTimeout(run, phase) {
  const enter = `require('node:fs').writeFileSync(${JSON.stringify(run.effect)}, '');`;
  const startup = phase === 'startup';
  jest.useFakeTimers({
    doNotFake: ['nextTick', 'setImmediate', 'clearImmediate', 'hrtime'],
  });
  try {
    const pending = startup
      ? run.run(`${enter} ${pause(30_000)}`, 1000)
      : run.run(
          `${symbol} = () => { ${enter} return new Promise(() => {}); };`,
        );
    try {
      const signal = AbortSignal.timeout(10_000);
      while (!existsSync(run.effect)) {
        const early = await Promise.race([
          pending,
          realDelay(10, undefined, { signal }),
        ]);
        if (early) throw new Error(`Worker ended before entering ${phase}.`);
      }
    } finally {
      // Handler deadline plus cancellation grace. Worker I/O stays real.
      await jest.advanceTimersByTimeAsync(startup ? 1000 : 1500 + 50);
      await pending;
    }
  } finally {
    jest.useRealTimers();
  }
}

describe('execution timing', () => {
  test('attributes a long queue wait separately from a slow successful attempt', async () => {
    const run = await createRun();
    run.wait(90_000);
    await run.run(completing.replace('=> {', `=> { ${pause(300)}`));
    const { attempts, admissionDelayMs } = await run.timing();
    expect(admissionDelayMs).toBeNull();
    expect(attempts).toHaveLength(1);
    const [attempt] = attempts;
    expect(attempt.queueMs).toBeGreaterThanOrEqual(90_000);
    expect(attempt.dispatchMs).toBeLessThan(90_000);
    expect(attempt.attemptMs).toBeGreaterThanOrEqual(300);
    expect(attempt.attemptMs).toBeLessThan(90_000);
    expect(attempt).toMatchObject({
      lastPhase: 'settled',
      startFrame: 'sent',
      outcome: 'verified',
      // Successful attempts do not retain when their runner became ready.
      runnerMs: null,
    });
  });

  test('distinguishes a loaded runner that never became ready from a slow handler', async () => {
    const loaded = await createRun();
    // Module initialization outlasts the ready limit, like a starved host. It
    // already had an effect, so an unsent start frame cannot justify a retry.
    await runToTimeout(loaded, 'startup');
    expect(existsSync(loaded.effect)).toBe(true);
    const slow = await createRun({ timeoutMs: 1500 });
    await runToTimeout(slow, 'handler');

    const [startup] = (await loaded.timing()).attempts;
    const [handler] = (await slow.timing()).attempts;
    expect(startup).toMatchObject({
      lastPhase: 'runner-startup',
      startFrame: 'not-sent',
      outcome: 'uncertain',
    });
    expect(startup.runnerMs).toBe(1000);
    expect(handler).toMatchObject({
      lastPhase: 'handler',
      startFrame: 'sent',
      outcome: 'uncertain',
    });
    expect(handler.runnerMs).toBe(1550);
    expect(handler.attemptMs).toBe(1550);
    for (const run of [loaded, slow]) {
      const view = createExecutionLedgerOperatorView(await run.inspect());
      expect(view.run.status).toBe('BLOCKED');
      expect(
        (
          await run.ledger.listReadyWork({
            appId: APP_ID,
            revisionId: REVISION_ID,
            observedAt: Number.MAX_SAFE_INTEGER,
            limit: 10,
          })
        ).items,
      ).toEqual([]);
      expect(formatRunTimingRows(describeRunTiming(view))[0].outcome).toBe(
        'uncertain: check effects before any retry',
      );
    }
  }, 30_000);

  test('restarts the queue clock after a claim is released before its start', async () => {
    const run = await createRun();
    const {
      workflowCursor: cursor,
      invocations,
      run: head,
    } = await run.inspect();
    if (!cursor) throw new Error('Expected a workflow cursor.');
    await run.ledger.claimWorkflowActivity({
      runId: run.runId,
      invocationId: invocations[0].invocationId,
      cursor: {
        version: cursor.version,
        continuationId: cursor.continuationId,
        stepId: cursor.stepId,
        stepIndex: cursor.stepIndex,
      },
      fencingToken: 'released',
      expectedGeneration: 0,
      expectedVersion: head.version,
      transitionId: 'claim',
      actor: ACTOR,
      coordinatorEpoch: 0,
    });
    expect((await run.timing()).attempts[0]).toMatchObject({
      lastPhase: 'claimed',
      outcome: 'not-started',
      endedAt: null,
    });
    run.wait(60_000);
    await recoverWorkflowLedgerActivity({
      ledger: run.ledger,
      runId: run.runId,
      invocationId: invocations[0].invocationId,
      actor: ACTOR,
    });
    run.wait(30_000);
    await run.run(completing);
    const { attempts } = await run.timing();
    expect(attempts.map(({ generation }) => generation)).toEqual([1, 2]);
    expect(attempts[0]).toMatchObject({
      outcome: 'not-started',
      startedAt: null,
      attemptMs: null,
    });
    expect(attempts[1].runnableAt).toBe(attempts[0].endedAt);
    expect(attempts[1].queueMs).toBeGreaterThanOrEqual(30_000);
    expect(attempts[1].queueMs).toBeLessThan(60_000);
  });

  test('reports the calendar delay but no due time for a login-only run', () => {
    const view = (/** @type {Record<string, any>} */ cause) => ({
      run: { createdAt: 500_000, trigger: { kind: 'workflow', cause } },
      invocations: [],
      attempts: [],
    });
    expect(describeRunTiming(view({ scheduledAt: 120_000 }))).toMatchObject({
      scheduledAt: 120_000,
      admissionDelayMs: 380_000,
    });
    expect(
      describeRunTiming(view({ scheduledAt: 120_000, loginMode: 'catch-up' })),
    ).toMatchObject({ admissionDelayMs: 380_000 });
    expect(
      describeRunTiming(view({ scheduledAt: 480_000, loginMode: 'only' })),
    ).toMatchObject({ scheduledAt: null, admissionDelayMs: null });
  });

  test('leaves durations unknown when evidence is missing or the clock moved back', () => {
    const attempt = {
      invocationId: 'work',
      attemptId: 'attempt',
      generation: 2,
      claimedAt: 2000,
      startedAt: 1000,
      updatedAt: 1500,
      status: 'ABANDONED',
    };
    const [timing] = describeRunTiming({
      run: { createdAt: 1, trigger: { kind: 'manual' } },
      invocations: [{ invocationId: 'work', createdAt: 1 }],
      attempts: [attempt],
    }).attempts;
    expect(timing).toMatchObject({
      queueMs: null,
      dispatchMs: null,
      attemptMs: 500,
      lastPhase: 'unknown',
      startFrame: 'unknown',
      outcome: 'uncertain',
    });
  });

  test('separates resident startup from work and forgets READY once stopping', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'wharfie-startup-'));
    const db = createVanillaDB({ path: directory });
    cleanups.push(async () => {
      await db.close();
      rmSync(directory, { recursive: true, force: true });
    });
    jest.spyOn(Date, 'now').mockReturnValue(20_000);
    try {
      expect(describeWorkerStartup(null)).toEqual({
        observedAt: 20_000,
        startingAt: null,
        readyAt: null,
        startupMs: null,
      });
      const lifecycle = createLedgerServiceLifecycle({ db, tableName: 'life' });
      const serviceId = createLedgerServiceId({ appId: APP_ID });
      const service = {
        serviceId,
        sessionId: createLedgerServiceSessionId(),
      };
      const { lifecycle: starting } = await lifecycle.start({
        ...service,
        appId: APP_ID,
        revisionId: REVISION_ID,
        observedAt: 1000,
      });
      expect(describeWorkerStartup(starting)).toMatchObject({
        startingAt: 1000,
        readyAt: null,
        startupMs: null,
      });
      const { generation } = starting;
      await lifecycle.markReady({ ...service, generation, observedAt: 9500 });
      expect(
        describeWorkerStartup(await lifecycle.get({ serviceId })),
      ).toMatchObject({ startingAt: 1000, readyAt: 9500, startupMs: 8500 });
      await lifecycle.markStopping({
        ...service,
        generation,
        observedAt: 11_000,
      });
      expect(
        describeWorkerStartup(await lifecycle.get({ serviceId })),
      ).toMatchObject({ startingAt: 1000, readyAt: null, startupMs: null });
    } finally {
      jest.restoreAllMocks();
    }
  });
});

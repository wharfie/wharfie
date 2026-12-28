import { afterEach, describe, expect, jest, test } from '@jest/globals';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { workloadProgress } from '../../src/app.js';
import { withLocalAppStorageLayout } from '../../src/core/lib/config/local-app-storage-context.js';
import { createCoordinatorAuthority } from '../../src/core/lib/db/tables/coordinator-authority.js';
import { createExecutionLedger } from '../../src/core/lib/db/tables/execution-ledger.js';
import {
  createLedgerServiceId,
  createLedgerServiceOwnership,
  createLedgerServiceSessionId,
} from '../../src/core/lib/db/tables/ledger-service-lifecycle.js';
import { createScheduleControl } from '../../src/core/lib/db/tables/schedule-control.js';
import {
  createScheduleOccurrenceId,
  createScheduleRunCause,
} from '../../src/core/lib/ledger/schedule-occurrence.js';
import { createWorkflowRunId } from '../../src/core/lib/ledger/workflow-execution-contract.js';
import {
  createWorkloadScan,
  observeWorkloadRun,
  summarizeWorkloads,
} from '../../src/core/lib/ledger/workload-health.js';
import { createProgram } from '../../src/core/resources/builds/actor-system-cli/index.js';
import {
  ARTIFACT_RUNTIME_KIND,
  ARTIFACT_RUNTIME_SCHEMA_VERSION,
} from '../../src/core/resources/builds/lib/revision-runtime-assets.js';
import { runNodeActivityAttempt } from '../../src/core/runtime/activity-attempt.js';
import { resolveManifestActivityExecutionIdentity } from '../../src/core/runtime/app-runs.js';
import {
  createApplicationRevision,
  DEPENDENCY_LOCK_INPUT_FORMAT,
  RUNTIME_INPUT_FORMAT,
  SOURCE_TREE_INPUT_FORMAT,
} from '../../src/core/runtime/application-revision.js';
import { createLocalAppStorageLayout } from '../../src/core/runtime/local-app-storage.js';
import { resolveManifestScheduleBindings } from '../../src/core/runtime/manifest-schedule-binding.js';
import {
  createManualLedgerRunId,
  runManualLedgerActivity,
} from '../../src/core/runtime/manual-ledger-run.js';
import { withExecutionLedger } from '../../src/core/runtime/operator/execution-ledger-store.js';
import { summarizeOperatorWork } from '../../src/core/runtime/operator/operator-status-work.js';
import { createResidentScheduleObserver } from '../../src/core/runtime/services/resident-schedule-observer.js';
import { readWorkloadProgress } from '../../src/core/runtime/workload-progress.js';
import {
  requestWorkflowLedgerRunCancellation,
  runWorkflowLedgerActivity,
} from '../../src/core/runtime/workflow-ledger-run.js';

/** @typedef {import('../../src/core/lib/db/tables/execution-ledger.js').ExecutionLedgerStore} Ledger */

// Every write syncs to disk, which is slow on a busy machine.
jest.setTimeout(60_000);

const appId = 'catalog';
const minute = 60_000;
const hour = 60 * minute;
const noon = Date.UTC(2026, 10, 25, 12);
const target = Object.freeze({
  nodeVersion: '24.13.1',
  platform: 'linux',
  architecture: 'x64',
  libc: 'glibc',
});
/** @param {string} cron */
const schedule = (cron) => ({
  cron,
  workflow: 'sync',
  input: { subject: 'private-schedule' },
  missed: 'latest',
  overlap: 'allow',
});
const contract = {
  schemaVersion: 4,
  app: { id: appId },
  cli: { entrypoint: { kind: 'node', path: 'cli.js', export: 'main' } },
  activities: {
    refresh: {
      entrypoint: { kind: 'node', path: 'refresh.js', export: 'refresh' },
    },
  },
  workflows: {
    sync: {
      steps: [
        {
          id: 'refresh',
          kind: 'activity',
          activity: 'refresh',
          input: { kind: 'workflow-input' },
        },
      ],
    },
  },
};
const workloads = {
  direct: { activity: 'refresh', maxAgeMs: 10 * minute },
  started: { workflow: 'sync', maxAgeMs: 10 * minute },
};

/**
 * @param {Record<string, any>} appContract
 * @param {string} [source] - Distinguishes otherwise identical revisions.
 */
function build(appContract, source = 'A') {
  const digest = { algorithm: 'sha256', value: source.repeat(42) + 'A' };
  const revision = createApplicationRevision({
    contract: appContract,
    inputs: {
      source: { format: SOURCE_TREE_INPUT_FORMAT, digest },
      dependencies: { format: DEPENDENCY_LOCK_INPUT_FORMAT, digest },
      runtime: { format: RUNTIME_INPUT_FORMAT, digest },
    },
  });
  const { revisionId } = revision;
  return {
    revisionId,
    execution:
      /** @type {import('../../src/core/runtime/durable-activity-host.js').ManifestActivityExecution} */ ({
        kind: 'embedded',
        manifest: { ...appContract, targets: [target] },
        embeddedRevision: {
          revision,
          runtime: {
            schemaVersion: ARTIFACT_RUNTIME_SCHEMA_VERSION,
            kind: ARTIFACT_RUNTIME_KIND,
            appId,
            revisionId,
            target,
          },
        },
      }),
  };
}

/** @type {string[]} */
const roots = [];
afterEach(() => {
  jest.restoreAllMocks();
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

/** @param {ReturnType<typeof build>} built */
function fixture(built) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'wharfie-workload-health-'));
  roots.push(dataRoot);
  const layout = createLocalAppStorageLayout({ dataRoot, appId });
  const log = jest.spyOn(console, 'log').mockImplementation(() => {});
  const error = jest.spyOn(console, 'error').mockImplementation(() => {});
  const clock = jest.spyOn(Date, 'now').mockReturnValue(noon);
  const processRef = Object.assign(new EventEmitter(), { exitCode: 0 });
  let keys = 0;

  /** @param {string[]} args @param {ReturnType<typeof build>} [reader] */
  const print = async (args, reader = built) => {
    log.mockClear();
    error.mockClear();
    processRef.exitCode = 0;
    const program = createProgram({
      loadDurableWorkerExecution: async () => ({ execution: reader.execution }),
      processRef,
    });
    await withLocalAppStorageLayout(layout, () =>
      program.parseAsync(args, { from: 'user' }),
    );
    expect(error).not.toHaveBeenCalled();
    const text = String(log.mock.calls[0]?.[0]);
    // A fixed next step says "privately". Everything else is a planted value.
    expect(text).not.toMatch(/private(?!ly)|wharfieWorkloadProgress/);
    expect(text).not.toContain(dataRoot);
    return text;
  };
  return {
    layout,
    clock,
    processRef,
    print,
    /** @param {ReturnType<typeof build>} [reader] */
    async status(reader) {
      return JSON.parse(await print(['status', '--json'], reader));
    },
    /**
     * @template T
     * @param {(ledger: Ledger, context: Parameters<Parameters<typeof withExecutionLedger>[0]>[1]) => Promise<T>} write
     */
    store: async (write) =>
      await withLocalAppStorageLayout(layout, () => withExecutionLedger(write)),
    /**
     * Run the reporting activity to a real committed end.
     * @param {Ledger} ledger
     * @param {() => unknown} handler
     * @param {{workflow?: boolean, startedAt?: number, finishedAt: number, revisionId?: string}} options
     */
    async finish(ledger, handler, options) {
      const { workflow = false, finishedAt, startedAt = finishedAt } = options;
      const revisionId = options.revisionId ?? built.revisionId;
      const idempotencyKey = `private-${keys++}`;
      clock.mockReturnValue(startedAt);
      const executeAttempt = attempt(clock, handler, finishedAt);
      if (!workflow) {
        const runId = createManualLedgerRunId({ appId, idempotencyKey });
        await runManualLedgerActivity({
          ledger,
          runId,
          appId,
          revisionId,
          activityId: 'refresh',
          input: { subject: 'private-input' },
          executeAttempt,
        });
        return runId;
      }
      const runId = createWorkflowRunId({ appId, idempotencyKey });
      await ledger.createWorkflowRun({
        appId,
        revisionId,
        workflowId: 'sync',
        definition: contract.workflows.sync,
        runId,
        transitionId: 'create',
        input: { subject: 'private-input' },
        callerMetadata: { caller: 'private-caller' },
      });
      await runWorkflow(ledger, runId, executeAttempt);
      return runId;
    },
  };
}

/** @param {jest.SpiedFunction<typeof Date.now>} clock @param {() => unknown} handler @param {number} finishedAt */
function attempt(clock, handler, finishedAt) {
  return async (/** @type {Readonly<Record<string, any>>} */ startFrame) => {
    clock.mockReturnValue(finishedAt);
    return await runNodeActivityAttempt({ startFrame, handler });
  };
}

/** @param {Ledger} ledger @param {string} runId @param {Parameters<typeof runWorkflowLedgerActivity>[0]['executeAttempt']} executeAttempt */
async function runWorkflow(ledger, runId, executeAttempt) {
  const view = await ledger.rebuildRun(runId);
  if (!view?.workflowCursor) throw new Error('Missing workflow.');
  const { continuationId, version, stepId, stepIndex } = view.workflowCursor;
  const { invocationId, generation, activityId } = view.invocations[0];
  return await runWorkflowLedgerActivity({
    ledger,
    appId,
    runId,
    revisionId: view.run.revisionId,
    workflowId: 'sync',
    planId: view.run.trigger.planId,
    invocationId,
    generation,
    activityId,
    cursor: { continuationId, version, stepId, stepIndex },
    executeAttempt,
  });
}

/** @param {number} checkedThrough @param {Partial<Parameters<typeof workloadProgress>[0]['counts']>} [counts] @param {import('../../src/app.js').WorkloadReasonCode[]} [reasonCodes] */
const report = (checkedThrough, counts, reasonCodes) => () => ({
  privateResult: 'private-result',
  ...workloadProgress({
    checkedThrough,
    counts: { completed: 3, ...counts },
    ...(reasonCodes ? { reasonCodes } : {}),
  }),
});
const fail = () => {
  throw new Error('private-failure at /private/path');
};

describe('workload progress reports', () => {
  test('fills omitted counts and returns only the versioned member', () => {
    expect(
      workloadProgress({ checkedThrough: 5, counts: { completed: 2 } }),
    ).toEqual({
      wharfieWorkloadProgress: {
        schemaVersion: 1,
        checkedThrough: 5,
        counts: { completed: 2, failed: 0, deferred: 0, remaining: 0 },
        reasonCodes: [],
      },
    });
    // The helper never consults a clock: skew must not fail finished work.
    expect(
      workloadProgress({
        checkedThrough: Date.now() + 86_400_000,
        counts: { completed: 0 },
      }).wharfieWorkloadProgress.counts.completed,
    ).toBe(0);
  });

  test.each([
    ['free text reason', { reasonCodes: ['private upstream said no'] }],
    ['URL reason', { reasonCodes: ['https://private.invalid/a'] }],
    ['repeated reason', { reasonCodes: ['incomplete', 'incomplete'] }],
    [
      'too many reasons',
      {
        reasonCodes: [
          'access-denied',
          'batch-limit',
          'incomplete',
          'rate-limited',
          'unavailable',
        ],
      },
    ],
    ['reason object', { reasonCodes: [{ message: 'private' }] }],
    ['extra field', { privateMessage: 'private' }],
    ['extra count', { counts: { completed: 1, 'private-count': 2 } }],
    ['missing completed', { counts: {} }],
    ['negative count', { counts: { completed: -1 } }],
    ['fractional count', { counts: { completed: 0.5 } }],
    ['unsafe count', { counts: { completed: 2 ** 53 } }],
    ['text count', { counts: { completed: 'private' } }],
    ['array counts', { counts: [] }],
    ['number for counts', { counts: 4 }],
    ['full work without coverage', { checkedThrough: null }],
    ['text coverage', { checkedThrough: 'private' }],
    ['negative coverage', { checkedThrough: -1 }],
    ['caller-chosen version', { schemaVersion: 1 }],
    ['oversized text', { privateMessage: 'private'.repeat(200) }],
    ['undefined extra count', { counts: { completed: 1, private: undefined } }],
    ['non-finite extra count', { counts: { completed: 1, private: NaN } }],
    ['nested reason', { reasonCodes: [{ private: undefined }] }],
    // Read as zero, a misspelled source property would report full success.
    ['undefined count', { counts: { completed: 1, failed: undefined } }],
  ])('refuses %s without repeating it', (_label, change) => {
    const value = /** @type {any} */ ({
      checkedThrough: 5,
      counts: { completed: 1 },
      ...change,
    });
    let message = '';
    try {
      workloadProgress(value);
    } catch (error) {
      message = String(error);
    }
    expect(message).toMatch(/^TypeError: Workload progress/);
    expect(message).not.toContain('private');
  });

  test('decodes committed reports without trusting the author helper', () => {
    const valid = workloadProgress({
      checkedThrough: null,
      counts: { completed: 0, remaining: 4 },
      reasonCodes: ['unavailable'],
    }).wharfieWorkloadProgress;
    expect(readWorkloadProgress(valid)).toEqual({
      checkedThrough: null,
      counts: { completed: 0, failed: 0, deferred: 0, remaining: 4 },
      reasonCodes: ['unavailable'],
    });
    for (const malformed of [
      null,
      'private',
      [],
      {},
      { ...valid, schemaVersion: 2 },
      { ...valid, note: 'private' },
      { ...valid, counts: { completed: 1 } },
      { ...valid, counts: { ...valid.counts, note: 'private' } },
      { ...valid, reasonCodes: ['private'] },
      { ...valid, reasonCodes: 'unavailable' },
      { ...valid, note: 'x'.repeat(5_000_000) },
    ])
      expect(readWorkloadProgress(malformed)).toBeNull();
  });
});

describe('workload health in operator status', () => {
  const app = build({ ...contract, workloads });

  test('leaves an undeclared app with its existing revision and report', async () => {
    const undeclared = build(contract);
    // Computed before workloads existed. A change would strand retained runs.
    expect(undeclared.revisionId).toBe(
      'wrv1_K3OtkFC8Km2a8jRerUpWBgWTNB63ITXVY58ua3TuZFU',
    );
    expect(app.revisionId).not.toBe(undeclared.revisionId);
    const { store, finish, status, print } = fixture(undeclared);
    await store((ledger) => finish(ledger, report(noon), { finishedAt: noon }));
    expect(Object.keys(await status())).toEqual([
      'schemaVersion',
      'kind',
      'authority',
      'appId',
      'revisionId',
      'observedAt',
      'controlStore',
      'readiness',
      'serving',
      'ownerProbe',
      'recorded',
      'admission',
      'work',
      'schedules',
      'nextSteps',
    ]);
    expect(await print(['status'])).not.toMatch(/workload/i);
  });

  test('reports unknown before any run and with no store', async () => {
    const { status, print } = fixture(app);
    const { controlStore, workloads: rows, nextSteps } = await status();
    expect(controlStore).toBe('absent');
    expect(rows).toEqual([
      {
        workloadId: 'direct',
        scheduleId: null,
        workflowId: null,
        activityId: 'refresh',
        maxAgeMs: 10 * minute,
        state: 'unknown',
        stale: null,
        reasonCodes: ['no-finished-run'],
        counts: null,
        checkedThrough: null,
        lastRunId: null,
        lastFinishedAt: null,
        lastFullSuccessAt: null,
        lastFullCheckedThrough: null,
      },
      expect.objectContaining({
        workloadId: 'started',
        workflowId: 'sync',
        activityId: 'refresh',
        state: 'unknown',
      }),
    ]);
    expect(nextSteps).toEqual([expect.objectContaining({ argv: null })]);
    expect(await print(['status'])).toContain(
      [
        'Workloads (inspecting revision): 2',
        '  direct (activity refresh): unknown · no-finished-run',
        '    last finished run: none',
        '    last full success: none',
        '  started (workflow sync): unknown · no-finished-run',
      ].join('\n'),
    );
  });

  test('moves through current, stale, failed, partial and back while keeping the last full success', async () => {
    const { store, finish, status, print, clock, processRef } = fixture(app);
    /** @param {() => unknown} handler @param {number} finishedAt */
    const run = (handler, finishedAt) =>
      store((ledger) => finish(ledger, handler, { finishedAt }));
    const direct = async () => (await status()).workloads[0];

    await run(report(noon - minute), noon);
    const success = {
      lastFullSuccessAt: noon,
      lastFullCheckedThrough: noon - minute,
    };
    expect(await direct()).toMatchObject({
      ...success,
      state: 'current',
      stale: false,
      reasonCodes: [],
      counts: { completed: 3, failed: 0, deferred: 0, remaining: 0 },
      checkedThrough: noon - minute,
      lastFinishedAt: noon,
    });
    // The age limit counts from verified coverage, not from the run.
    clock.mockReturnValue(noon + 9 * minute);
    expect((await direct()).state).toBe('current');
    clock.mockReturnValue(noon + 9 * minute + 1);
    expect(await direct()).toMatchObject({ state: 'stale', stale: true });
    expect(await print(['status'])).toContain(
      `last full success: 2026-11-25T12:00:00.000Z · checked through 2026-11-25T11:59:00.000Z (stale)`,
    );

    const failedRun = await run(fail, noon + 2 * minute);
    expect(await direct()).toMatchObject({
      ...success,
      state: 'failed',
      stale: false,
      reasonCodes: ['run-failed'],
      counts: null,
      checkedThrough: null,
      lastRunId: failedRun,
      lastFinishedAt: noon + 2 * minute,
    });
    expect((await status()).nextSteps).toContainEqual({
      code: 'inspect-workload',
      message: 'Inspect the last finished run of workload direct.',
      argv: ['inspect', '--run-id', failedRun, '--json'],
    });

    // A partial run is newer, but it can't refresh full coverage.
    await run(
      report(noon + 11 * minute, { failed: 1, deferred: 2, remaining: 40 }, [
        'rate-limited',
        'time-budget',
      ]),
      noon + 12 * minute,
    );
    expect(await direct()).toMatchObject({
      ...success,
      state: 'partial',
      stale: true,
      reasonCodes: ['rate-limited', 'time-budget'],
      counts: { completed: 3, failed: 1, deferred: 2, remaining: 40 },
      checkedThrough: noon + 11 * minute,
    });
    expect(await print(['status'])).toMatch(
      /direct \(activity refresh\): partial · rate-limited, time-budget\n.*3 completed, 1 failed, 2 deferred, 40 remaining\n.*\(stale\)/,
    );

    await run(report(noon + 13 * minute), noon + 13 * minute);
    expect(await direct()).toMatchObject({
      state: 'current',
      reasonCodes: [],
      lastFullSuccessAt: noon + 13 * minute,
      lastFullCheckedThrough: noon + 13 * minute,
    });
    // The other workload never ran, whatever its shared activity did.
    expect((await status()).workloads[1].reasonCodes).toEqual([
      'no-finished-run',
    ]);
    expect(processRef.exitCode).toBe(0);
  });

  test.each([
    ['deferred', { deferred: 1 }, undefined],
    ['failed', { failed: 1 }, undefined],
    ['remaining', { remaining: 1 }, undefined],
    ['a reason code', {}, ['incomplete']],
  ])('treats any %s work as partial', async (_label, counts, reasons) => {
    const { store, finish, status } = fixture(app);
    await store((ledger) =>
      finish(ledger, report(noon, counts, /** @type {any} */ (reasons)), {
        finishedAt: noon,
        workflow: true,
      }),
    );
    const { workloads: rows, nextSteps } = await status();
    expect(rows[1]).toMatchObject({
      state: 'partial',
      lastFullSuccessAt: null,
      stale: null,
    });
    // The first workload is unknown too, but it has no run to inspect.
    expect(nextSteps).toContainEqual(
      expect.objectContaining({
        code: 'inspect-workload',
        argv: ['inspect', '--run-id', rows[1].lastRunId, '--json'],
      }),
    );
  });

  test('suggests the failed workload before a partial one', async () => {
    const { store, finish, status } = fixture(app);
    const failed = await store(async (ledger) => {
      await finish(ledger, report(noon, { failed: 1 }), { finishedAt: noon });
      return await finish(ledger, fail, { finishedAt: noon, workflow: true });
    });
    const { workloads: rows, nextSteps } = await status();
    expect(rows.map((/** @type {any} */ row) => row.state)).toEqual([
      'partial',
      'failed',
    ]);
    expect(
      nextSteps.filter(
        (/** @type {any} */ step) => step.code === 'inspect-workload',
      ),
    ).toEqual([
      expect.objectContaining({
        argv: ['inspect', '--run-id', failed, '--json'],
      }),
    ]);
  });

  test.each([
    ['report-missing', () => ({ note: 'private' })],
    ['report-missing', () => null],
    ['report-missing', () => ['private']],
    ['report-invalid', () => ({ wharfieWorkloadProgress: 'private' })],
    [
      'report-invalid',
      () => ({
        wharfieWorkloadProgress: {
          ...report(noon)().wharfieWorkloadProgress,
          reasonCodes: ['/private/path'],
        },
      }),
    ],
    [
      'report-invalid',
      () => ({
        wharfieWorkloadProgress: {
          ...report(noon)().wharfieWorkloadProgress,
          note: 'private'.repeat(1_000),
        },
      }),
    ],
    ['report-in-future', report(noon + 1)],
    ['report-in-future', report(Number.MAX_SAFE_INTEGER, { failed: 1 })],
  ])('never calls a completed run healthy with %s', async (reason, handler) => {
    const { store, finish, status, print } = fixture(app);
    await store(async (ledger) => {
      await finish(ledger, report(noon - minute), {
        finishedAt: noon - minute,
      });
      await finish(ledger, handler, { finishedAt: noon });
    });
    expect((await status()).workloads[0]).toMatchObject({
      state: 'unknown',
      reasonCodes: [reason],
      counts: null,
      checkedThrough: null,
      lastFinishedAt: noon,
      lastFullSuccessAt: noon - minute,
    });
    expect(await print(['status'])).toContain(`unknown · ${reason}`);
  });

  test('orders runs by their start, so an older run that settles late hides nothing', async () => {
    const { store, finish, status, clock } = fixture(app);
    await store(async (ledger) => {
      await finish(ledger, fail, { finishedAt: noon });
      await finish(ledger, report(noon + 2 * minute), {
        startedAt: noon - minute,
        finishedAt: noon + 2 * minute,
      });
    });
    clock.mockReturnValue(noon + 3 * minute);
    expect((await status()).workloads[0]).toMatchObject({
      state: 'failed',
      lastFinishedAt: noon,
      lastFullSuccessAt: noon + 2 * minute,
    });
  });

  /** @param {string} id */
  const directoryKey = (id) => Buffer.from(id, 'utf8').toString('base64url');
  const [firstTieId, secondTieId] = [
    createManualLedgerRunId({ appId, idempotencyKey: 'private-tie-1' }),
    createManualLedgerRunId({ appId, idempotencyKey: 'private-tie-2' }),
  ].sort((a, b) => (directoryKey(a) < directoryKey(b) ? -1 : 1));

  test('breaks equal-timestamp full ties in favor of stale coverage, independent of runId order', async () => {
    for (const [currentId, staleId] of [
      [firstTieId, secondTieId],
      [secondTieId, firstTieId],
    ]) {
      const { store, status, clock } = fixture(app);
      await store(async (ledger) => {
        for (const [runId, checkedThrough] of /** @type {const} */ ([
          [currentId, noon],
          [staleId, noon - 20 * minute],
        ])) {
          clock.mockReturnValue(noon);
          await runManualLedgerActivity({
            ledger,
            runId,
            appId,
            revisionId: app.revisionId,
            activityId: 'refresh',
            input: {},
            executeAttempt: attempt(clock, report(checkedThrough), noon),
          });
        }
      });
      clock.mockReturnValue(noon);
      expect((await status()).workloads[0]).toMatchObject({
        state: 'stale',
        stale: true,
        lastRunId: staleId,
        checkedThrough: noon - 20 * minute,
        lastFullCheckedThrough: noon - 20 * minute,
      });
    }
  });

  test('breaks equal-start ties in favor of a faster failure over a slower full run', async () => {
    for (const [fullId, failedId] of [
      [firstTieId, secondTieId],
      [secondTieId, firstTieId],
    ]) {
      const { store, status, clock } = fixture(app);
      await store(async (ledger) => {
        clock.mockReturnValue(noon);
        await runManualLedgerActivity({
          ledger,
          runId: fullId,
          appId,
          revisionId: app.revisionId,
          activityId: 'refresh',
          input: {},
          executeAttempt: attempt(clock, report(noon), noon + 5_000),
        });
        clock.mockReturnValue(noon);
        await runManualLedgerActivity({
          ledger,
          runId: failedId,
          appId,
          revisionId: app.revisionId,
          activityId: 'refresh',
          input: {},
          executeAttempt: attempt(clock, fail, noon + 10),
        });
      });
      clock.mockReturnValue(noon + 6_000);
      expect((await status()).workloads[0]).toMatchObject({
        state: 'failed',
        lastRunId: failedId,
        lastFinishedAt: noon + 10,
        lastFullSuccessAt: noon + 5_000,
      });
    }
  });

  test('breaks equal-timestamp partial ties in favor of unknown checkedThrough', async () => {
    for (const [knownId, unknownId] of [
      [firstTieId, secondTieId],
      [secondTieId, firstTieId],
    ]) {
      const { store, status, clock } = fixture(app);
      await store(async (ledger) => {
        clock.mockReturnValue(noon);
        await runManualLedgerActivity({
          ledger,
          runId: knownId,
          appId,
          revisionId: app.revisionId,
          activityId: 'refresh',
          input: {},
          executeAttempt: attempt(clock, report(noon, { remaining: 1 }), noon),
        });
        clock.mockReturnValue(noon);
        await runManualLedgerActivity({
          ledger,
          runId: unknownId,
          appId,
          revisionId: app.revisionId,
          activityId: 'refresh',
          input: {},
          executeAttempt: attempt(
            clock,
            () =>
              workloadProgress({
                checkedThrough: null,
                counts: { completed: 0, remaining: 5 },
                reasonCodes: ['unavailable'],
              }),
            noon,
          ),
        });
      });
      clock.mockReturnValue(noon);
      expect((await status()).workloads[0]).toMatchObject({
        state: 'partial',
        lastRunId: unknownId,
        checkedThrough: null,
      });
    }
  });

  test('observes a run that commits between listRuns and rebuildRun with no extra payload reads', async () => {
    for (const [label, handler, expected] of /** @type {const} */ ([
      ['failed', fail, { state: 'failed', reasonCodes: ['run-failed'] }],
      [
        'partial',
        report(noon + 1_000, { remaining: 2 }, ['batch-limit']),
        {
          state: 'partial',
          reasonCodes: ['batch-limit'],
          checkedThrough: noon + 1_000,
        },
      ],
    ])) {
      const { store, finish, clock } = fixture(app);
      const pending = createWorkflowRunId({
        appId,
        idempotencyKey: `private-mid-scan-${label}`,
      });
      await store(async (ledger) => {
        await finish(ledger, report(noon - minute), {
          finishedAt: noon - minute,
          workflow: true,
        });
        clock.mockReturnValue(noon);
        await ledger.createWorkflowRun({
          appId,
          revisionId: app.revisionId,
          workflowId: 'sync',
          definition: contract.workflows.sync,
          runId: pending,
          transitionId: 'create',
          input: {},
          callerMetadata: {},
        });
      });

      const observed = await store(
        async (writerLedger, { db, tableName, payloadStore }) => {
          const readBytes = jest.fn(payloadStore.readBytes);
          const scanLedger = createExecutionLedger({
            db,
            tableName,
            payloadStore: { ...payloadStore, readBytes },
          });
          const scan = createWorkloadScan(
            {
              appId,
              revisionId: app.revisionId,
              manifest: { ...contract, workloads },
            },
            [],
          );
          let committed = false;
          const racingLedger = {
            /** @type {Ledger['listRuns']} */
            listRuns: async (options, collector) => {
              const page = await scanLedger.listRuns(options, collector);
              if (!committed) {
                committed = true;
                await runWorkflow(
                  writerLedger,
                  pending,
                  attempt(clock, handler, noon + 1_000),
                );
              }
              return page;
            },
            /** @type {Ledger['rebuildRun']} */
            rebuildRun: (runId, collector) =>
              scanLedger.rebuildRun(runId, collector),
          };
          const work = await summarizeOperatorWork(
            racingLedger,
            appId,
            undefined,
            scan,
          );
          // Compare rebuildRun payload reads with vs without a scan collector.
          readBytes.mockClear();
          const plain = await scanLedger.rebuildRun(pending);
          const plainReads = readBytes.mock.calls.length;
          readBytes.mockClear();
          const checkScan = createWorkloadScan(
            {
              appId,
              revisionId: app.revisionId,
              manifest: { ...contract, workloads },
            },
            [],
          );
          expect(await scanLedger.rebuildRun(pending, checkScan)).toEqual(
            plain,
          );
          expect(readBytes).toHaveBeenCalledTimes(plainReads);
          return {
            work,
            started: summarizeWorkloads(
              /** @type {NonNullable<typeof scan>} */ (scan),
              noon + 2_000,
            )[1],
          };
        },
      );

      expect(observed.work.nonterminal).toBe(0);
      expect(observed.started).toMatchObject({
        ...expected,
        lastRunId: pending,
        lastFinishedAt: noon + 1_000,
        lastFullSuccessAt: noon - minute,
        lastFullCheckedThrough: noon - minute,
      });
    }
  });

  test('reports unknown, not healthy, for a finish later than now or before its start', async () => {
    const { store, finish, status, clock } = fixture(app);
    const run = await store((ledger) =>
      finish(ledger, report(noon), { finishedAt: noon }),
    );
    clock.mockReturnValue(noon - 1);
    const moved = {
      state: 'unknown',
      stale: null,
      reasonCodes: ['clock-moved-back'],
      counts: null,
      checkedThrough: null,
      lastRunId: run,
      lastFinishedAt: null,
      lastFullSuccessAt: null,
      lastFullCheckedThrough: null,
    };
    expect((await status()).workloads[0]).toMatchObject(moved);
    clock.mockReturnValue(noon);
    expect((await status()).workloads[0].state).toBe('current');
    const backwards = await store((ledger) =>
      finish(ledger, report(noon), {
        startedAt: noon + 5 * minute,
        finishedAt: noon + 4 * minute,
      }),
    );
    clock.mockReturnValue(noon + 6 * minute);
    expect((await status()).workloads[0]).toMatchObject({
      ...moved,
      lastRunId: backwards,
    });
  });

  test('shows a cancelled run as unknown and an uncertain one as outstanding work', async () => {
    const { store, finish, status, clock } = fixture(app);
    const cancelled = createWorkflowRunId({ appId, idempotencyKey: 'cancel' });
    const uncertain = createWorkflowRunId({ appId, idempotencyKey: 'lost' });
    /** @param {Ledger} ledger @param {string} runId */
    const create = (ledger, runId) =>
      ledger.createWorkflowRun({
        appId,
        revisionId: app.revisionId,
        workflowId: 'sync',
        definition: contract.workflows.sync,
        runId,
        transitionId: 'create',
        input: {},
        callerMetadata: {},
      });
    await store(async (ledger) => {
      await finish(ledger, report(noon), { finishedAt: noon, workflow: true });
      clock.mockReturnValue(noon + minute);
      await create(ledger, uncertain);
      await runWorkflow(ledger, uncertain, async () => {
        throw new Error('private-lost-response');
      });
    });
    // Nothing committed an outcome, so only the durable work count changes.
    const blocked = await status();
    expect(blocked.work.blocked).toBe(1);
    expect(blocked.workloads[1].state).toBe('current');
    await store(async (ledger) => {
      clock.mockReturnValue(noon + 2 * minute);
      await create(ledger, cancelled);
      await requestWorkflowLedgerRunCancellation({
        ledger,
        runId: cancelled,
        requestId: 'cancel-request',
      });
    });
    expect((await status()).workloads[1]).toMatchObject({
      state: 'unknown',
      reasonCodes: ['run-cancelled'],
      lastRunId: cancelled,
      lastFullSuccessAt: noon,
    });
  });

  test('ignores a blocked run until an operator reconciles or retires it', async () => {
    const { store, status, clock } = fixture(app);
    /** @param {Ledger} ledger @param {string} idempotencyKey @param {number} at */
    const lose = async (ledger, idempotencyKey, at) => {
      const runId = createWorkflowRunId({ appId, idempotencyKey });
      clock.mockReturnValue(at);
      await ledger.createWorkflowRun({
        appId,
        revisionId: app.revisionId,
        workflowId: 'sync',
        definition: contract.workflows.sync,
        runId,
        transitionId: 'create',
        input: {},
        callerMetadata: {},
      });
      /** @type {any} */
      let evidence;
      await runWorkflow(ledger, runId, async (startFrame) => {
        evidence = await attempt(clock, report(at), at)(startFrame);
        throw new Error('private-lost-response');
      });
      const view = await ledger.rebuildRun(runId);
      const uncertainty = view?.events.at(-1);
      if (!view?.workflowCursor || !uncertainty)
        throw new Error('Not blocked.');
      return { runId, evidence, view, uncertainty };
    };
    /** @param {(ledger: Ledger) => Promise<void>} write */
    const own = (write) =>
      store(async (ledger, context) => {
        const owners = createCoordinatorAuthority(context);
        const { authority } = await owners.acquire({
          appId,
          coordinatorId: 'resident',
          requestId: 'acquire',
        });
        await write(ledger.bindCoordinatorAuthority(authority));
      });

    await own(async (ledger) => {
      const { runId, evidence, view, uncertainty } = await lose(
        ledger,
        'reconciled',
        noon,
      );
      // A first run that blocks never becomes stale, however long it waits.
      clock.mockReturnValue(noon + 60 * minute);
      const blocked = await status();
      expect(blocked.work.blocked).toBe(1);
      expect(blocked.workloads[1]).toMatchObject({
        state: 'unknown',
        stale: null,
        reasonCodes: ['no-finished-run'],
        lastRunId: null,
      });
      expect(blocked.nextSteps[0]).toMatchObject({
        code: 'inspect-run',
        argv: ['inspect', '--run-id', runId, '--json'],
      });

      const { continuationId, version, stepId, stepIndex } =
        view.workflowCursor;
      const { invocationId, attemptId, fencingToken, generation } =
        view.attempts[0];
      await ledger.reconcileUncertainWorkflowActivityAttempt({
        runId,
        invocationId,
        cursor: { continuationId, version, stepId, stepIndex },
        attemptId,
        fencingToken,
        generation,
        coordinatorEpoch: view.attempts[0].coordinatorEpoch,
        expectedVersion: view.run.version,
        uncertaintyEventId: uncertainty.event_id,
        uncertaintySequence: uncertainty.sequence,
        transitionId: 'reconcile',
        reconciliationId: 'reconcile',
        reason: { kind: 'private-reason' },
        evidence,
      });
      expect((await status()).workloads[1]).toMatchObject({
        state: 'stale',
        lastRunId: runId,
        checkedThrough: noon,
        lastFinishedAt: noon + 60 * minute,
      });

      const retired = await lose(ledger, 'retired', noon + 61 * minute);
      await ledger.retireUnknownWorkflowActivity({
        actor: { kind: 'local', id: 'operator' },
        decision: {
          runId: retired.runId,
          requestId: 'retire',
          expectedVersion: retired.view.run.version,
          attemptId: retired.view.attempts[0].attemptId,
          uncertaintyEventId: retired.uncertainty.event_id,
          effectCheckRef: 'private-check',
          reason: 'private-reason',
          runnerStopped: true,
          helpersStopped: true,
          noTranscript: true,
        },
      });
      expect((await status()).workloads[1]).toMatchObject({
        state: 'unknown',
        stale: true,
        reasonCodes: ['run-retired'],
        counts: null,
        lastRunId: retired.runId,
        lastFullSuccessAt: noon + 60 * minute,
      });
    });
  });

  test('starts an upgraded revision unknown and keeps the old revision separate', async () => {
    const { store, finish, status, clock } = fixture(app);
    const upgraded = build({ ...contract, workloads }, 'B');
    expect(upgraded.revisionId).not.toBe(app.revisionId);
    await store(async (ledger) => {
      await finish(ledger, report(noon), { finishedAt: noon });
    });
    expect((await status(upgraded)).workloads[0]).toMatchObject({
      state: 'unknown',
      reasonCodes: ['no-finished-run'],
      lastFullSuccessAt: null,
    });
    await store((ledger) =>
      finish(ledger, fail, {
        finishedAt: noon + minute,
        revisionId: upgraded.revisionId,
      }),
    );
    clock.mockReturnValue(noon + 2 * minute);
    expect((await status(upgraded)).workloads[0].state).toBe('failed');
    expect((await status(app)).workloads[0].state).toBe('current');
  });

  test('keeps the doctor verdict and exit status independent of the application', async () => {
    const undeclared = build(contract);
    const { store, finish, print, processRef } = fixture(app);
    await store((ledger) => finish(ledger, fail, { finishedAt: noon }));
    const declared = JSON.parse(await print(['doctor', '--json']));
    const { exitCode } = processRef;
    const plain = JSON.parse(await print(['doctor', '--json'], undeclared));
    expect(declared.workloads[0].state).toBe('failed');
    expect(plain.workloads).toBeUndefined();
    expect(declared).toMatchObject({
      kind: 'wharfie.resident-health',
      healthy: plain.healthy,
      issues: plain.issues,
    });
    expect([exitCode, processRef.exitCode]).toEqual([2, 2]);
  });

  test('scans many pages with no write, no extra payload read and one row per workload', async () => {
    const { store, finish, status, layout } = fixture(app);
    await store(async (ledger) => {
      await finish(ledger, report(noon), { finishedAt: noon });
      // Queued runs of another activity push the failure past the first page.
      for (let index = 1; index <= 101; index++)
        await ledger.createManualRun({
          runId: `queued-${index}`,
          appId,
          revisionId: app.revisionId,
          invocationId: 'main',
          activityId: 'other',
          input: {},
          callerMetadata: {},
          transitionId: 'create',
          observedAt: noon + index,
        });
      await finish(ledger, fail, { finishedAt: noon + minute });
    });
    const dataPath = join(layout.controlPath, 'lmdb', 'data.mdb');
    const before = readFileSync(dataPath);
    const { work, workloads: rows } = await status();
    expect(work.scanned).toBe(103);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      state: 'failed',
      lastFinishedAt: noon + minute,
      lastFullSuccessAt: noon,
    });
    expect(readFileSync(dataPath).equals(before)).toBe(true);

    await store(async (_ledger, { db, tableName, payloadStore }) => {
      const readBytes = jest.fn(payloadStore.readBytes);
      const ledger = createExecutionLedger({
        db,
        tableName,
        payloadStore: { ...payloadStore, readBytes },
      });
      /** @param {Parameters<Ledger['listRuns']>[1]} [collect] */
      const readAll = async (collect) => {
        readBytes.mockClear();
        const pages = [];
        /** @type {string | undefined} */
        let cursor;
        do {
          const page = await ledger.listRuns(
            { appId, limit: 100, ...(cursor ? { cursor } : {}) },
            collect,
          );
          pages.push(page);
          cursor = page.nextCursor;
        } while (cursor);
        return { pages, reads: readBytes.mock.calls.length };
      };
      const plain = await readAll();
      const scan = createWorkloadScan(
        {
          appId,
          revisionId: app.revisionId,
          manifest: { ...contract, workloads },
        },
        [],
      );
      expect(plain.pages).toHaveLength(2);
      expect(await readAll(scan)).toEqual(plain);
      // The full report sits on the last page, behind the newer failure.
      expect(scan?.histories.get('activity:refresh')).toMatchObject({
        latest: { outcome: 'failed' },
        full: { outcome: 'full' },
      });
      expect(JSON.stringify([...(scan?.histories ?? [])])).not.toContain(
        'private',
      );
    });
  });
});

describe('scheduled workload identity', () => {
  const calendar = build({
    ...contract,
    schedules: { hourly: schedule('0 * * * *'), often: schedule('* * * * *') },
    workloads: {
      hourly: { schedule: 'hourly', maxAgeMs: 90 * minute },
      often: { schedule: 'often', maxAgeMs: 5 * minute },
      started: { workflow: 'sync', maxAgeMs: 5 * minute },
    },
  });

  // The history scan follows creation order, so neither order may matter.
  test.each([
    ['creation time', { createdAt: noon + 1 }, { createdAt: noon + 2 }],
    [
      'finish on a creation tie',
      { finishedAt: noon + hour },
      { finishedAt: noon + hour + 1 },
    ],
    ['the worse outcome on an exact tie', {}, { status: 'FAILED' }],
    [
      'the scheduled minute after the clock was set back',
      { scheduledAt: noon, createdAt: noon + 4 * minute },
      { scheduledAt: noon + minute, createdAt: noon + 3 * minute },
    ],
    [
      'run-now creation time against a delayed calendar occurrence',
      { scheduledAt: noon, createdAt: noon + 4 * minute },
      { runNow: true, createdAt: noon + 3 * minute },
    ],
    [
      'login-only failure after a manual success in the same minute',
      { runNow: true, createdAt: noon + 10_000, finishedAt: noon + 15_000 },
      { loginOnly: true, status: 'FAILED', createdAt: noon + 40_000 },
    ],
    [
      'login-only success after a manual failure in the same minute',
      {
        runNow: true,
        status: 'FAILED',
        createdAt: noon + 10_000,
        finishedAt: noon + 15_000,
      },
      { loginOnly: true, createdAt: noon + 40_000 },
    ],
  ])('selects the newest run by %s', async (_label, older, newer) => {
    const loginCalendar = build({
      ...contract,
      schedules: {
        hourly: {
          ...schedule('0 * * * *'),
          overlap: 'coalesce',
          runAtLogin: true,
        },
      },
      workloads: { hourly: { schedule: 'hourly', maxAgeMs: 90 * minute } },
    });
    const bindings = resolveManifestScheduleBindings(loginCalendar.execution);
    const { scheduleId, workflowId, planId, definitionId } = bindings[0];
    /** @param {string} runId @param {{createdAt?: number, finishedAt?: number, scheduledAt?: number, status?: string, runNow?: boolean, loginOnly?: boolean}} run */
    const state = (runId, run) => {
      const {
        createdAt = noon + 1,
        finishedAt = noon + hour,
        status = 'COMPLETED',
      } = run;
      const cause = {
        scheduleId,
        definitionId,
        scheduledAt: run.scheduledAt ?? noon,
        ...(run.loginOnly ? { loginMode: 'only' } : {}),
      };
      return {
        run: {
          runId,
          appId,
          revisionId: loginCalendar.revisionId,
          status,
          createdAt,
          // A signal rejected after the end can move this, never the finish.
          updatedAt: finishedAt + 100,
          trigger: {
            kind: 'workflow',
            workflowId,
            planId,
            ...(run.runNow ? {} : { cause }),
          },
        },
        events: [
          {
            sequence: 1,
            type: 'workflow-run-created',
            actor: run.runNow
              ? { kind: 'resident-run-now', id: definitionId }
              : { kind: 'resident-schedule', id: appId },
            observed_at: createdAt,
            payload: { run: { status: 'RUNNING' } },
          },
          {
            observed_at: finishedAt,
            payload: { run: { status }, invocation: { activityId: 'refresh' } },
          },
          { observed_at: finishedAt + 100, payload: { run: { status } } },
        ],
        invocations: new Map(),
      };
    };
    const states = [state('older', older), state('newer', newer)];
    for (const order of [states, states.toReversed()]) {
      const scan = createWorkloadScan(
        resolveManifestActivityExecutionIdentity(loginCalendar.execution),
        bindings,
      );
      if (!scan) throw new Error('Missing scan.');
      for (const run of order)
        await observeWorkloadRun(scan, run, async () => report(1)());
      expect(
        summarizeWorkloads(scan, noon + 2 * hour).find(
          (row) => row.scheduleId === scheduleId,
        ),
      ).toMatchObject({
        lastRunId: 'newer',
        lastFinishedAt: 'finishedAt' in newer ? newer.finishedAt : noon + hour,
      });
    }
  });

  test('ordinary starts cannot claim schedule credit via actor or caller metadata', async () => {
    const app = build({
      ...contract,
      schedules: {
        hourly: schedule('0 * * * *'),
      },
      workloads: {
        hourly: { schedule: 'hourly', maxAgeMs: hour },
        started: { workflow: 'sync', maxAgeMs: hour },
      },
    });
    const [hourly] = resolveManifestScheduleBindings(app.execution);
    const { store, status, clock } = fixture(app);
    const runNow = { kind: 'resident-run-now', id: hourly.definitionId };
    const direct = await store(async (ledger) => {
      /**
       * @param {number} offset
       * @param {{kind: string, id: string}} actor
       * @param {() => unknown} handler
       */
      const start = async (offset, actor, handler) => {
        const runId = createWorkflowRunId({
          appId,
          idempotencyKey: `start-${offset}`,
        });
        clock.mockReturnValue(noon + offset);
        await ledger.createWorkflowRun({
          appId,
          runId,
          revisionId: app.revisionId,
          workflowId: 'sync',
          definition: contract.workflows.sync,
          actor,
          transitionId: 'workflow-start',
          // Matching input or caller metadata is not proof of a scheduled start.
          input: hourly.scheduleDefinition.input,
          callerMetadata: { actor: runNow },
        });
        await runWorkflow(
          ledger,
          runId,
          attempt(clock, handler, noon + offset + 1),
        );
        return runId;
      };
      const direct = await start(
        0,
        { kind: 'local', id: hourly.definitionId },
        fail,
      );
      await expect(start(10, runNow, report(noon))).rejects.toThrow(
        /resident-run-now actor requires a manual schedule admission/,
      );
      return direct;
    });
    expect((await status()).workloads).toMatchObject([
      {
        workloadId: 'hourly',
        scheduleId: 'hourly',
        state: 'unknown',
        lastRunId: null,
        lastFullSuccessAt: null,
      },
      {
        workloadId: 'started',
        scheduleId: null,
        state: 'failed',
        lastRunId: direct,
        lastFullSuccessAt: null,
      },
    ]);
  });

  test('separates schedules sharing a workflow, other starts and out-of-order occurrences', async () => {
    const { store, finish, status, clock } = fixture(calendar);
    /** @type {{one: string, hour: string, two: string}} */
    const runs = await store(async (ledger, context) => {
      const start = noon - 90_000;
      clock.mockReturnValue(start);
      const sessionId = createLedgerServiceSessionId();
      const { ownership } = await createLedgerServiceOwnership(
        context,
      ).claimOwnership({
        serviceId: createLedgerServiceId({ appId }),
        appId,
        scopeId: 'schedule-scope',
        principalId: 'schedule-principal',
        sessionId,
        ownerKind: 'resident',
        expected: null,
        claimedAt: start,
      });
      const { authority } = await createCoordinatorAuthority(context).acquire({
        appId,
        coordinatorId: sessionId,
        requestId: 'acquire',
        observedAt: start,
      });
      const bound = ledger.bindCoordinatorAuthority(authority);
      const observer = createResidentScheduleObserver({
        ledger: bound,
        execution: calendar.execution,
        controlContext: context,
        ownership,
      });
      /** @param {string} scheduleId @param {number} scheduledAt */
      const runFor = async (scheduleId, scheduledAt) => {
        const found = await createScheduleControl(context).getOccurrence({
          occurrenceId: createScheduleOccurrenceId({
            appId,
            scheduleId,
            scheduledAt,
          }),
        });
        if (!found) throw new Error(`Missing ${scheduleId} occurrence.`);
        return found.runId;
      };
      await observer.observe({ observedAt: start });
      for (const observedAt of [noon + 1_000, noon + minute + 1_000]) {
        clock.mockReturnValue(observedAt);
        await observer.observe({ observedAt });
      }
      const found = {
        one: await runFor('often', noon),
        hour: await runFor('hourly', noon),
        two: await runFor('often', noon + minute),
      };
      const finishedAt = noon + 2 * minute;
      // The 12:01 occurrence fails first. 12:00 then succeeds late.
      await runWorkflow(bound, found.two, attempt(clock, fail, finishedAt));
      await runWorkflow(
        bound,
        found.one,
        attempt(clock, report(noon + minute), finishedAt + 1),
      );
      await runWorkflow(
        bound,
        found.hour,
        attempt(clock, report(noon, { remaining: 9 }), finishedAt + 2),
      );
      // An ordinary start of the same workflow belongs to neither schedule.
      await finish(bound, report(finishedAt), {
        startedAt: finishedAt + 3,
        finishedAt: finishedAt + 4,
        workflow: true,
      });
      return found;
    });
    const { workloads: rows } = await status();
    expect(rows).toEqual([
      expect.objectContaining({
        workloadId: 'hourly',
        scheduleId: 'hourly',
        workflowId: 'sync',
        state: 'partial',
        lastRunId: runs.hour,
        counts: { completed: 3, failed: 0, deferred: 0, remaining: 9 },
        lastFullSuccessAt: null,
      }),
      expect.objectContaining({
        workloadId: 'often',
        state: 'failed',
        lastRunId: runs.two,
        lastFullSuccessAt: noon + 2 * minute + 1,
        lastFullCheckedThrough: noon + minute,
      }),
      expect.objectContaining({
        workloadId: 'started',
        scheduleId: null,
        state: 'current',
        lastFinishedAt: noon + 2 * minute + 4,
      }),
    ]);
    // An edited schedule is a different revision with its own history.
    const edited = build({
      ...contract,
      schedules: { often: schedule('0 0 * * *') },
      workloads: { often: { schedule: 'often', maxAgeMs: 5 * minute } },
    });
    expect((await status(edited)).workloads).toEqual([
      expect.objectContaining({
        workloadId: 'often',
        reasonCodes: ['no-finished-run'],
      }),
    ]);
    expect(resolveManifestScheduleBindings(edited.execution)).toHaveLength(1);
  });

  test('reports unknown, not current, when a scheduled run is created before its scheduled minute', async () => {
    const { store, status, clock } = fixture(calendar);
    const binding = resolveManifestScheduleBindings(calendar.execution).find(
      (row) => row.scheduleId === 'often',
    );
    if (!binding) throw new Error('Missing often binding.');
    const futureRunId = await store(async (ledger, context) => {
      const start = noon - 2 * minute;
      clock.mockReturnValue(start);
      const sessionId = createLedgerServiceSessionId();
      const { ownership } = await createLedgerServiceOwnership(
        context,
      ).claimOwnership({
        serviceId: createLedgerServiceId({ appId }),
        appId,
        scopeId: 'schedule-scope',
        principalId: 'schedule-principal',
        sessionId,
        ownerKind: 'resident',
        expected: null,
        claimedAt: start,
      });
      const { authority } = await createCoordinatorAuthority(context).acquire({
        appId,
        coordinatorId: sessionId,
        requestId: 'acquire-clock-step',
        observedAt: start,
      });
      const bound = ledger.bindCoordinatorAuthority(authority);
      const scheduleControl = createScheduleControl({
        ...context,
        coordinatorAuthority: authority,
      });
      const activated = await scheduleControl.activate({
        appId,
        scheduleId: 'often',
        revisionId: calendar.revisionId,
        definitionId: binding.definitionId,
        owner: ownership,
        observedAt: start,
      });
      // First, a normal scheduled run fails at 11:59.
      const earlierCause = createScheduleRunCause({
        appId,
        scheduleId: 'often',
        definitionId: binding.definitionId,
        scheduledAt: noon - minute,
      });
      const earlierRunId = createWorkflowRunId({
        appId,
        idempotencyKey: earlierCause.occurrenceId,
      });
      const earlierAdmission = await scheduleControl.prepareWorkflowAdmission({
        expectedCursor: activated.cursor,
        scheduledAt: noon - minute,
        throughInclusive: noon - minute,
        skipped: null,
        workflowId: 'sync',
        planId: binding.planId,
        runId: earlierRunId,
        cause: earlierCause,
        owner: ownership,
        observedAt: noon - minute + 1_000,
      });
      clock.mockReturnValue(noon - minute + 1_000);
      await bound.createWorkflowRun({
        runId: earlierRunId,
        appId,
        revisionId: calendar.revisionId,
        workflowId: 'sync',
        definition: contract.workflows.sync,
        input: {},
        callerMetadata: {},
        cause: earlierCause,
        scheduleAdmission: earlierAdmission,
        transitionId: 'workflow-start',
        actor: { kind: 'resident-schedule', id: appId },
        observedAt: noon - minute + 1_000,
      });
      await runWorkflow(
        bound,
        earlierRunId,
        attempt(clock, fail, noon - minute + 2_000),
      );
      // A future slot (12:05) is prepared before the clock steps back to 11:59:30.
      const cursor = await scheduleControl.getCursor({
        appId,
        scheduleId: 'often',
      });
      if (!cursor) throw new Error('Missing often cursor.');
      const futureSlot = noon + 5 * minute;
      const futureCause = createScheduleRunCause({
        appId,
        scheduleId: 'often',
        definitionId: binding.definitionId,
        scheduledAt: futureSlot,
      });
      const runId = createWorkflowRunId({
        appId,
        idempotencyKey: futureCause.occurrenceId,
      });
      const futureAdmission = await scheduleControl.prepareWorkflowAdmission({
        expectedCursor: cursor,
        scheduledAt: futureSlot,
        throughInclusive: futureSlot,
        skipped: {
          count: 5,
          firstScheduledAtMs: noon,
          lastScheduledAtMs: noon + 4 * minute,
        },
        workflowId: 'sync',
        planId: binding.planId,
        runId,
        cause: futureCause,
        owner: ownership,
        observedAt: futureSlot + 1_000,
      });
      clock.mockReturnValue(noon - 30_000);
      await bound.createWorkflowRun({
        runId,
        appId,
        revisionId: calendar.revisionId,
        workflowId: 'sync',
        definition: contract.workflows.sync,
        input: {},
        callerMetadata: {},
        cause: futureCause,
        scheduleAdmission: futureAdmission,
        transitionId: 'workflow-start',
        actor: { kind: 'resident-schedule', id: appId },
        observedAt: noon - 30_000,
      });
      await runWorkflow(
        bound,
        runId,
        attempt(clock, report(noon - 30_000), noon - 25_000),
      );
      return runId;
    });
    clock.mockReturnValue(noon - 20_000);
    expect((await status()).workloads[1]).toMatchObject({
      workloadId: 'often',
      state: 'unknown',
      stale: null,
      reasonCodes: ['clock-moved-back'],
      counts: null,
      checkedThrough: null,
      lastRunId: futureRunId,
      lastFinishedAt: null,
      lastFullSuccessAt: null,
      lastFullCheckedThrough: null,
    });
    // Even after wall clock passes 12:05, a run created before its scheduled
    // minute remains implausible and cannot report current.
    clock.mockReturnValue(noon + 6 * minute);
    expect((await status()).workloads[1]).toMatchObject({
      workloadId: 'often',
      state: 'unknown',
      reasonCodes: ['clock-moved-back'],
      lastRunId: futureRunId,
    });
  });
});

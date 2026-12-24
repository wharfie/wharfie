import { afterEach, describe, expect, jest, test } from '@jest/globals';
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

import { withLocalAppStorageLayout } from '../../src/core/lib/config/local-app-storage-context.js';
import { createCoordinatorAuthority } from '../../src/core/lib/db/tables/coordinator-authority.js';
import { createCoordinatorQuiescenceBarrier } from '../../src/core/lib/db/tables/coordinator-quiescence-barrier.js';
import {
  createLedgerServiceId,
  createLedgerServiceLifecycle,
  createLedgerServiceOwnership,
  createLedgerServiceSessionId,
} from '../../src/core/lib/db/tables/ledger-service-lifecycle.js';
import { createLocalApplicationActivation } from '../../src/core/lib/db/tables/local-application-activation.js';
import {
  createScheduleControl,
  scheduleCursorFence,
} from '../../src/core/lib/db/tables/schedule-control.js';
import { admissionRequestId } from '../../src/core/lib/ledger/local-admission.js';
import { getEventSortKey } from '../../src/core/lib/ledger/record-key.js';
import { createScheduleOccurrenceId } from '../../src/core/lib/ledger/schedule-occurrence.js';
import { createWorkflowRunId } from '../../src/core/lib/ledger/workflow-execution-contract.js';
import { createProgram } from '../../src/core/resources/builds/actor-system-cli/index.js';
import {
  ARTIFACT_RUNTIME_KIND,
  ARTIFACT_RUNTIME_SCHEMA_VERSION,
} from '../../src/core/resources/builds/lib/revision-runtime-assets.js';
import {
  createApplicationRevision,
  DEPENDENCY_LOCK_INPUT_FORMAT,
  RUNTIME_INPUT_FORMAT,
  SOURCE_TREE_INPUT_FORMAT,
} from '../../src/core/runtime/application-revision.js';
import { createSha256Id } from '../../src/core/runtime/content-id.js';
import { createLocalAppStorageLayout } from '../../src/core/runtime/local-app-storage.js';
import {
  acquireLocalServiceSession,
  getLocalServiceSessionPrincipalId,
  getLocalServiceSessionScopeId,
} from '../../src/core/runtime/local-service-session.js';
import { findLocalStoreHost } from '../../src/core/runtime/local-store-host.js';
import { resolveManifestScheduleBindings } from '../../src/core/runtime/manifest-schedule-binding.js';
import { createManualLedgerRunId } from '../../src/core/runtime/manual-ledger-run.js';
import { withExecutionLedger } from '../../src/core/runtime/operator/execution-ledger-store.js';
import { createLocalOwnerCommandServer } from '../../src/core/runtime/operator/local-owner-command.js';
import { createOperatorStatusCommand } from '../../src/core/runtime/operator/operator-status-command.js';
import { summarizeOperatorWork } from '../../src/core/runtime/operator/operator-status-work.js';
import { changeLocalAdmission } from '../../src/core/runtime/services/local-admission.js';
import { RESIDENT_STATUS_COMMAND } from '../../src/core/runtime/services/resident-activity-worker.js';
import { createResidentScheduleObserver } from '../../src/core/runtime/services/resident-schedule-observer.js';
import { deliverWorkflowLedgerSignal } from '../../src/core/runtime/workflow-ledger-continuation.js';
import { runWorkflowLedgerActivity } from '../../src/core/runtime/workflow-ledger-run.js';

const appId = 'status-test';
const target = Object.freeze({
  nodeVersion: '24.13.1',
  platform: 'linux',
  architecture: 'x64',
  libc: 'glibc',
});
const contract = {
  schemaVersion: 4,
  app: { id: appId },
  cli: { entrypoint: { kind: 'node', path: 'cli.js', export: 'main' } },
  activities: {
    work: { entrypoint: { kind: 'node', path: 'work.js', export: 'work' } },
  },
  workflows: {
    wait: { steps: [{ id: 'approval', kind: 'signal' }] },
    delay: { steps: [{ id: 'later', kind: 'timer', delayMs: 1000 }] },
  },
  schedules: {
    minute: {
      cron: '* * * * *',
      workflow: 'wait',
      input: { subject: 'private-schedule' },
      missed: 'latest',
      overlap: 'allow',
    },
  },
};
const digest = {
  algorithm: /** @type {const} */ ('sha256'),
  value: 'A'.repeat(43),
};
/**
 * @param {Record<string, any>} appContract
 * @returns {{execution: import('../../src/core/runtime/durable-activity-host.js').ManifestActivityExecution, revisionId: string}}
 */
function makeExecution(appContract) {
  const built = createApplicationRevision({
    contract: appContract,
    inputs: {
      source: { format: SOURCE_TREE_INPUT_FORMAT, digest },
      dependencies: { format: DEPENDENCY_LOCK_INPUT_FORMAT, digest },
      runtime: { format: RUNTIME_INPUT_FORMAT, digest },
    },
  });
  return {
    revisionId: built.revisionId,
    execution: {
      kind: 'embedded',
      manifest: { ...appContract, targets: [target] },
      embeddedRevision: {
        revision: built,
        runtime: {
          schemaVersion: ARTIFACT_RUNTIME_SCHEMA_VERSION,
          kind: ARTIFACT_RUNTIME_KIND,
          appId,
          revisionId: built.revisionId,
          target,
        },
      },
    },
  };
}
const { execution, revisionId } = makeExecution(contract);
const minute = 60_000;
const STORE_HOST = fileURLToPath(
  new URL('../fixtures/local-store-host-child.js', import.meta.url),
);
const testOnUnix = process.platform === 'win32' ? test.skip : test;
const now = Date.UTC(2026, 10, 25, 13, 25);

/** @type {string[]} */
const roots = [];
afterEach(() => {
  jest.restoreAllMocks();
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function fixture(selectedExecution = execution) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'wharfie-operator-status-'));
  roots.push(dataRoot);
  const layout = createLocalAppStorageLayout({ dataRoot, appId });
  const log = jest.spyOn(console, 'log').mockImplementation(() => {});
  const error = jest.spyOn(console, 'error').mockImplementation(() => {});
  const processRef = Object.assign(new EventEmitter(), { exitCode: 0 });
  const status = async (
    json = true,
    mode = 'status',
    extra = /** @type {string[]} */ ([]),
  ) => {
    log.mockClear();
    error.mockClear();
    const program = createProgram({
      loadDurableWorkerExecution: async () => ({
        execution: selectedExecution,
      }),
      processRef,
    });
    await withLocalAppStorageLayout(
      layout,
      async () =>
        await program.parseAsync(
          [mode, ...extra, ...(json ? ['--json'] : [])],
          { from: 'user' },
        ),
    );
    return String(log.mock.calls[0]?.[0]);
  };
  return { dataRoot, layout, status, log, error, processRef };
}

/** @param {import('../../src/core/lib/db/tables/execution-ledger.js').ExecutionLedgerStore} ledger */
async function seedRuns(ledger) {
  const runId = createManualLedgerRunId({
    appId,
    idempotencyKey: 'private-key',
  });
  const manual = {
    appId,
    revisionId: `wrv1_${'B'.repeat(42)}A`,
    invocationId: 'main',
    activityId: 'work',
    input: { secret: 'private-input' },
    callerMetadata: { name: 'private-name' },
    transitionId: 'private-transition',
  };
  await ledger.createManualRun({
    ...manual,
    runId: 'private-other-app',
    appId: 'other',
  });
  const created = await ledger.createManualRun({ ...manual, runId });
  const attempt = {
    runId,
    invocationId: 'main',
    fencingToken: 'private-fence',
  };
  const claimed = await ledger.claimInvocation({
    ...attempt,
    expectedVersion: created.run.version,
    expectedGeneration: 0,
    transitionId: 'claim',
  });
  const started = await ledger.markAttemptStarted({
    ...attempt,
    attemptId: claimed.attempt.attemptId,
    generation: 1,
    expectedVersion: claimed.run.version,
    transitionId: 'start',
  });
  await ledger.markAttemptUncertain({
    ...attempt,
    attemptId: claimed.attempt.attemptId,
    generation: 1,
    expectedVersion: started.run.version,
    transitionId: 'uncertain',
    reason: { code: 'delivery-lost', lastAcknowledgedSequence: 0 },
  });
  for (const [workflowId, definition] of Object.entries(contract.workflows)) {
    await ledger.createWorkflowRun({
      appId,
      revisionId,
      workflowId,
      definition,
      runId: createWorkflowRunId({ appId, idempotencyKey: workflowId }),
      transitionId: 'create',
      input: 'private-workflow',
      callerMetadata: {},
    });
  }
  // Bury the actionable wait and blocked run beyond the first directory page.
  for (let index = 0; index < 101; index++)
    await ledger.createManualRun({
      ...manual,
      revisionId,
      runId: `queued-${index}`,
    });
  return runId;
}

/**
 * Run the doctor once natively while another process waits to host the store,
 * then again once that process serves it.
 * @param {ReturnType<typeof fixture>['layout']} layout
 * @param {{waiting: () => Promise<void>, serving: () => Promise<void>}} checks
 */
async function besideWaitingHost(layout, { waiting, serving }) {
  const storePath = layout.controlPath;
  /** @type {import('node:child_process').ChildProcessWithoutNullStreams | undefined} */
  let host;
  /** @type {Promise<unknown> | undefined} */
  let exited;
  try {
    // An open native read keeps the host waiting after it binds its endpoint.
    // The doctor shares that read, exactly as it would hold its own.
    await withLocalAppStorageLayout(
      layout,
      async () =>
        await withExecutionLedger(
          async () => {
            host = spawn(process.execPath, [STORE_HOST, storePath, '0']);
            exited = once(host, 'close');
            const deadline = Date.now() + 5_000;
            while ((await findLocalStoreHost({ storePath })) === undefined) {
              if (host.exitCode !== null || Date.now() >= deadline)
                throw new Error('Replacement did not bind.');
              await new Promise((resolve) => setTimeout(resolve, 20));
            }
            await waiting();
          },
          { readOnly: true },
        ),
    );
    if (!host) throw new Error('Expected a waiting store host.');
    const { value } = await createInterface({ input: host.stdout })
      [Symbol.asyncIterator]()
      .next();
    expect(JSON.parse(value ?? 'null')).toMatchObject({ ready: true });
    await serving();
  } finally {
    host?.stdin.end('stop\n');
    await exited;
  }
}

describe('packaged operator status', () => {
  test('forecasts an inactive calendar without creating the embedded application store', async () => {
    const { layout, status, log, error, processRef } = fixture();
    const report = JSON.parse(await status());
    expect(processRef.exitCode).toBe(0);
    expect(error).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledTimes(1);
    expect(report).toMatchObject({
      schemaVersion: 1,
      kind: 'wharfie.operator-status',
      authority: 'none',
      appId,
      revisionId,
      readiness: 'UNKNOWN',
      serving: null,
      controlStore: 'absent',
      admission: null,
      recorded: { lifecycle: null, activation: null, coordinatorStatus: null },
      work: { scanned: 0, nonterminal: 0, blockers: [] },
      schedules: [
        {
          scheduleId: 'minute',
          binding: 'inactive',
          next: expect.any(Number),
          due: null,
        },
      ],
      nextSteps: [{ code: 'check-store', argv: null }],
    });
    expect(existsSync(layout.appRoot)).toBe(false);
    expect(JSON.parse(await status(true, 'doctor'))).toMatchObject({
      kind: 'wharfie.resident-health',
      healthy: false,
      issues: ['missing-store'],
    });
    expect(processRef.exitCode).toBe(2);
    expect(existsSync(layout.appRoot)).toBe(false);
    expect(
      createProgram()
        .commands.find((cmd) => cmd.name() === 'status')
        ?.options.map((option) => option.long),
    ).toEqual(['--json']);
  });

  test('counts verified waits and uncertainty across revisions and pages without consuming due slots or changing durable bytes', async () => {
    const { dataRoot, layout, status, error } = fixture();
    const blocked = await withLocalAppStorageLayout(
      layout,
      async () =>
        await withExecutionLedger(async (ledger, context) => {
          const runId = await seedRuns(ledger);
          const { ownership } = await createLedgerServiceOwnership(
            context,
          ).claimOwnership({
            serviceId: createLedgerServiceId({ appId }),
            appId,
            scopeId: 'private-scope',
            principalId: 'private-principal',
            sessionId: createLedgerServiceSessionId(),
            ownerKind: 'resident',
            expected: null,
            claimedAt: now - 3 * minute,
          });
          const [binding] = resolveManifestScheduleBindings(execution);
          await createScheduleControl(context).activate({
            appId,
            revisionId,
            scheduleId: binding.scheduleId,
            definitionId: binding.definitionId,
            owner: ownership,
            observedAt: now - 3 * minute,
          });
          const activation = createLocalApplicationActivation(context);
          const begun = await activation.beginInstall({
            appId,
            target: { revisionId, artifactId: `waf1_${'A'.repeat(43)}` },
          });
          const transitionId = begun.activation.transition.transitionId;
          await activation.markQuiescent({ appId, transitionId });
          await activation.markSelected({
            appId,
            transitionId,
            destination: 'target',
          });
          await activation.markActivating({ appId, transitionId });
          await activation.completeActivation({ appId, transitionId });
          return runId;
        }),
    );
    const dataPath = join(layout.controlPath, 'lmdb', 'data.mdb');
    const before = readFileSync(dataPath);
    jest.spyOn(Date, 'now').mockReturnValue(now);
    const raw = await status();
    expect(error).not.toHaveBeenCalled();
    const report = JSON.parse(raw);
    expect(report).toMatchObject({
      readiness: 'UNKNOWN',
      serving: null,
      controlStore: 'present',
      recorded: {
        activation: { phase: 'ACTIVE', selectedRevisionId: revisionId },
      },
      work: {
        scanned: 104,
        nonterminal: 104,
        blocked: 1,
        waiting: { signal: 1, timer: 1 },
        runnable: 101,
        inProgress: 0,
        blockersTruncated: true,
      },
      schedules: [
        {
          binding: 'current',
          due: now,
          earlierDueCount: 2,
          next: now + minute,
          overLimit: false,
        },
      ],
    });
    expect(report.work.blockers).toHaveLength(20);
    expect(report.work.blockers.slice(0, 3)).toMatchObject([
      {
        runId: blocked,
        state: 'blocked',
        revisionId: `wrv1_${'B'.repeat(42)}A`,
      },
      { state: 'signal', stepId: 'approval' },
      { state: 'timer', stepId: 'later' },
    ]);
    expect(
      report.nextSteps.map((/** @type {any} */ step) => step.argv),
    ).toEqual([
      ['inspect', '--run-id', blocked, '--json'],
      ['list', '--json'],
      ['coordinator', 'inspect', '--json'],
      ['service', 'status', '--json'],
      ['admission', 'status', '--json'],
    ]);
    const human = await status(false);
    const diagnosis = await status(false, 'doctor');
    expect(diagnosis).toContain('unconfirmed-owner');
    expect(diagnosis).toContain('blocked-work');
    expect(diagnosis).not.toMatch(/stranded-owner|private-|sessionId|takeover/);
    expect(human).toContain('Readiness: UNKNOWN');
    expect(human).toContain('waiting: 1 timer, 1 signal · 1 blocked');
    expect(human).toContain(`wharfie inspect --run-id ${blocked}`);
    expect(human).toContain(`due ${new Date(now).toISOString()}`);
    expect(raw + human).not.toContain(dataRoot);
    expect(raw + human).not.toMatch(
      /private-|sessionId|fencingToken|payload|takeover|--confirm/,
    );
    expect(readFileSync(dataPath).equals(before)).toBe(true);
  }, 60_000);

  test('reports an elapsed timer as runnable rather than still waiting', async () => {
    const { layout, status, error } = fixture();
    const runId = createWorkflowRunId({ appId, idempotencyKey: 'elapsed' });
    const dueAt = await withLocalAppStorageLayout(
      layout,
      async () =>
        await withExecutionLedger(async (ledger) => {
          await ledger.createWorkflowRun({
            appId,
            revisionId,
            workflowId: 'delay',
            definition: contract.workflows.delay,
            runId,
            transitionId: 'create',
            input: {},
            callerMetadata: {},
          });
          return (await ledger.rebuildRun(runId))?.timers[0].dueAt;
        }),
    );
    const clock = jest.spyOn(Date, 'now').mockReturnValue(dueAt - 1);
    const early = JSON.parse(await status()).work;
    clock.mockReturnValue(dueAt);
    const elapsed = JSON.parse(await status()).work;
    expect(error).not.toHaveBeenCalled();
    expect(early).toMatchObject({
      nonterminal: 1,
      waiting: { signal: 0, timer: 1 },
      runnable: 0,
      blockers: [{ runId, state: 'timer', stepId: 'later' }],
    });
    expect(elapsed).toMatchObject({
      nonterminal: 1,
      waiting: { signal: 0, timer: 0 },
      runnable: 1,
      blockers: [{ runId, state: 'runnable', stepId: 'later' }],
    });
  });

  test('diagnoses an interrupted service activation without changing it', async () => {
    const { layout, status, processRef } = fixture();
    await withLocalAppStorageLayout(
      layout,
      async () =>
        await withExecutionLedger(async (_ledger, context) => {
          await createLocalApplicationActivation(context).beginInstall({
            appId,
            target: { revisionId, artifactId: `waf1_${'A'.repeat(43)}` },
          });
        }),
    );
    const dataPath = join(layout.controlPath, 'lmdb', 'data.mdb');
    const before = readFileSync(dataPath);
    const report = JSON.parse(await status(true, 'doctor'));
    expect(processRef.exitCode).toBe(2);
    expect(report).toMatchObject({
      ownerProbe: 'none',
      recorded: { activation: { selectedRevisionId: null } },
      issues: expect.arrayContaining(['activation-incomplete']),
    });
    expect(readFileSync(dataPath).equals(before)).toBe(true);
  });

  testOnUnix(
    'abandons a paged native scan before its next page while a host waits for the store',
    async () => {
      const { dataRoot, layout, status, log, error, processRef } = fixture();
      await withLocalAppStorageLayout(
        layout,
        async () =>
          await withExecutionLedger(async (ledger, { db, tableName }) => {
            // Damage a run beyond the first page, so only a scan that stops
            // there can still name the waiting process.
            await db.remove({
              tableName,
              keyName: 'run_id',
              keyValue: await seedRuns(ledger),
              sortKeyName: 'sort_key',
              sortKeyValue: getEventSortKey(1),
            });
          }),
      );
      const failure = async () => {
        await status(true, 'doctor');
        expect(processRef.exitCode).toBe(1);
        expect(log).not.toHaveBeenCalled();
        expect(error).toHaveBeenCalledTimes(1);
        const message = String(error.mock.calls[0][0]);
        expect(message).not.toContain(dataRoot);
        return message;
      };
      await besideWaitingHost(layout, {
        waiting: async () =>
          expect(await failure()).toMatch(/It may be starting.*then retry/),
        // Reads through the serving host never yield to it.
        serving: async () => expect(await failure()).toMatch(/LMDB data root/),
      });
    },
    60_000,
  );

  testOnUnix(
    'never reports a stranded owner while its replacement waits, even after a single page',
    async () => {
      const { layout, status, log, processRef } = fixture();
      await withLocalAppStorageLayout(
        layout,
        async () =>
          await withExecutionLedger(async (_ledger, context) => {
            const session = {
              serviceId: createLedgerServiceId({ appId }),
              sessionId: createLedgerServiceSessionId(),
            };
            await createLedgerServiceOwnership(context).claimOwnership({
              ...session,
              appId,
              scopeId: getLocalServiceSessionScopeId({
                sessionRoot: layout.sessionPath,
              }),
              principalId: getLocalServiceSessionPrincipalId(),
              ownerKind: 'resident',
              expected: null,
              claimedAt: now,
            });
            const lifecycle = createLedgerServiceLifecycle(context);
            const { generation } = (
              await lifecycle.start({
                ...session,
                appId,
                revisionId,
                observedAt: now,
              })
            ).lifecycle;
            await lifecycle.markReady({
              ...session,
              generation,
              observedAt: now,
            });
            await createCoordinatorAuthority(context).acquire({
              appId,
              coordinatorId: session.sessionId,
              requestId: 'acquire-stranded',
              observedAt: now,
            });
          }),
      );
      const issues = async () =>
        JSON.parse(await status(true, 'doctor')).issues;
      expect(await issues()).toEqual(['stranded-owner']);
      await besideWaitingHost(layout, {
        waiting: async () => {
          await status(true, 'doctor');
          expect(processRef.exitCode).toBe(1);
          expect(log).not.toHaveBeenCalled();
        },
        serving: async () =>
          expect(await issues()).toEqual(['unconfirmed-owner']),
      });
      expect(await issues()).toEqual(['stranded-owner']);
    },
    60_000,
  );

  test('refuses a damaged store with no partial report or path disclosure', async () => {
    const { layout, dataRoot, status, log, error, processRef } = fixture();
    const directory = join(layout.controlPath, 'lmdb');
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'data.mdb'), '');
    await status(true, 'doctor');
    expect(processRef.exitCode).toBe(1);
    expect(log).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledTimes(1);
    expect(String(error.mock.calls[0][0])).toContain('LMDB data root');
    expect(String(error.mock.calls[0][0])).not.toContain(dataRoot);
  });

  test('refuses a broken symbolic link at the control root rather than reporting an absent store', async () => {
    const { layout, dataRoot, status, log, error, processRef } = fixture();
    mkdirSync(layout.stateRoot, { recursive: true });
    symlinkSync(join(dataRoot, 'missing-target'), layout.controlPath);
    await status();
    expect(processRef.exitCode).toBe(1);
    expect(log).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledTimes(1);
    expect(String(error.mock.calls[0][0])).not.toContain(dataRoot);
  });

  test('treats malformed status probe replies as UNKNOWN without aborting the report', async () => {
    if (process.platform === 'win32') return;
    const { layout, status, error, processRef } = fixture();
    const serviceId = createLedgerServiceId({ appId });
    const sessionId = createLedgerServiceSessionId();
    const runId = createWorkflowRunId({ appId, idempotencyKey: 'probe-run' });
    await withLocalAppStorageLayout(layout, async () => {
      await withExecutionLedger(async (ledger, context) => {
        await ledger.createWorkflowRun({
          appId,
          revisionId,
          workflowId: 'wait',
          definition: contract.workflows.wait,
          runId,
          transitionId: 'create',
          input: {},
          callerMetadata: {},
        });
        await createLedgerServiceOwnership(context).claimOwnership({
          serviceId,
          appId,
          scopeId: getLocalServiceSessionScopeId({
            sessionRoot: layout.sessionPath,
          }),
          principalId: getLocalServiceSessionPrincipalId(),
          sessionId,
          ownerKind: 'resident',
          expected: null,
          claimedAt: now,
        });
        const lifecycle = createLedgerServiceLifecycle(context);
        const started = await lifecycle.start({
          serviceId,
          appId,
          revisionId,
          sessionId,
          observedAt: now,
        });
        await lifecycle.markReady({
          serviceId,
          sessionId,
          generation: started.lifecycle.generation,
          observedAt: now,
        });
        await createCoordinatorAuthority(context).acquire({
          appId,
          coordinatorId: sessionId,
          requestId: 'acquire-probe-test',
          observedAt: now,
        });
      });
    });

    const localSession = await acquireLocalServiceSession({
      serviceId,
      sessionId,
      sessionRoot: layout.sessionPath,
    });
    /** @type {Record<string, any>} */
    let reply = {
      appId,
      revisionId,
      foregroundRunId: null,
      activeWork: null,
    };
    let legacy = false;
    const server = await createLocalOwnerCommandServer({
      session: localSession,
      handleCommand: async (command) => {
        if (command.command !== RESIDENT_STATUS_COMMAND)
          throw new Error('Unexpected command');
        if (legacy && Object.keys(command.request).length !== 1)
          throw new Error('Unsupported status request');
        return reply;
      },
    });
    try {
      const malformedReplies = [
        { ...reply, supervision: 'private-sentinel' },
        { ...reply, supervision: 'attached', extra: true },
        { appId, revisionId, foregroundRunId: '', activeWork: null },
        {
          appId,
          revisionId,
          foregroundRunId: null,
          activeWork: { kind: 'manual', runId: '' },
        },
        {
          appId,
          revisionId,
          foregroundRunId: null,
          activeWork: { kind: 'workflow', runId, extra: true },
        },
        {
          appId,
          revisionId,
          foregroundRunId: null,
          activeWork: null,
          extra: true,
        },
      ];
      for (const candidate of malformedReplies) {
        reply = candidate;
        processRef.exitCode = 0;
        const report = JSON.parse(await status());
        expect(processRef.exitCode).toBe(0);
        expect(error).not.toHaveBeenCalled();
        expect(report).toMatchObject({
          readiness: 'UNKNOWN',
          serving: null,
          recorded: {
            lifecycle: { status: 'READY', revisionId },
            coordinatorStatus: 'ACTIVE',
          },
          work: { nonterminal: 1, waiting: { signal: 1, timer: 0 } },
        });
      }
      reply = {
        appId,
        revisionId,
        foregroundRunId: null,
        activeWork: { kind: 'workflow', runId },
      };
      legacy = true;
      const verified = JSON.parse(await status());
      expect(verified).toMatchObject({
        readiness: 'READY',
        serving: {
          revisionId,
          supervision: 'unknown',
          foregroundRunId: null,
          activeWork: { kind: 'workflow', runId },
        },
      });
      legacy = false;
      reply.supervision = 'lost';
      const diagnosis = JSON.parse(await status(true, 'doctor'));
      expect(diagnosis.issues).toEqual(['supervisor-lost', 'calendar-unbound']);
      expect(diagnosis.nextSteps).toContainEqual(
        expect.objectContaining({ code: 'check-supervisor', argv: null }),
      );
      reply = {
        appId,
        revisionId,
        foregroundRunId: runId,
        activeWork: null,
        supervision: 'unmanaged',
      };
      expect(JSON.parse(await status(true, 'doctor'))).toMatchObject({
        readiness: 'FOREGROUND_ONLY',
        ownerProbe: 'responding',
        issues: ['foreground-only'],
      });
    } finally {
      await server.close();
      await localSession.release();
    }
  });

  test('fails closed when a paused schedule cursor disappears or drifts from its watermark', async () => {
    const { layout, status, log, error, processRef } = fixture();
    const serviceId = createLedgerServiceId({ appId });
    const sessionId = createLedgerServiceSessionId();
    const [binding] = resolveManifestScheduleBindings(execution);
    const cursorRecordKey = await withLocalAppStorageLayout(
      layout,
      async () => {
        return await withExecutionLedger(async (ledger, context) => {
          const { ownership } = await createLedgerServiceOwnership(
            context,
          ).claimOwnership({
            serviceId,
            appId,
            scopeId: 'pause-scope',
            principalId: 'pause-principal',
            sessionId,
            ownerKind: 'resident',
            expected: null,
            claimedAt: now - 3 * minute,
          });
          const { authority } = await createCoordinatorAuthority(
            context,
          ).acquire({
            appId,
            coordinatorId: sessionId,
            requestId: 'acquire-pause',
            observedAt: now - 3 * minute,
          });
          const bound = ledger.bindCoordinatorAuthority(authority);
          const schedules = createScheduleControl({
            ...context,
            coordinatorAuthority: authority,
          });
          await schedules.activate({
            appId,
            revisionId,
            scheduleId: binding.scheduleId,
            definitionId: binding.definitionId,
            owner: ownership,
            observedAt: now - 3 * minute,
          });
          const request = {
            appId,
            revisionId,
            expectedVersion: 0,
            action: /** @type {const} */ ('pause'),
          };
          await changeLocalAdmission({
            ledger: bound,
            controlContext: context,
            execution,
            ownership,
            requestId: admissionRequestId(request),
            request,
            now: () => now - 2 * minute,
          });
          const expectedCursor = await schedules.getCursor({
            appId,
            scheduleId: binding.scheduleId,
          });
          if (!expectedCursor) throw new Error('Missing fixture cursor.');
          const { keyName, keyValue, sortKeyName, sortKeyValue } =
            scheduleCursorFence(expectedCursor);
          return {
            tableName: context.tableName,
            keyName,
            keyValue,
            sortKeyName,
            sortKeyValue,
          };
        });
      },
    );

    // Sanity check: unmodified paused store reports cleanly.
    const clean = JSON.parse(await status());
    expect(clean.admission).toMatchObject({
      state: 'CLOSED',
      pausedRevisionId: revisionId,
    });

    // Remove the schedule cursor out-of-band while the pause barrier remains CLOSED.
    await withLocalAppStorageLayout(layout, async () => {
      await withExecutionLedger(async (_ledger, context) => {
        await context.db.remove(cursorRecordKey);
      });
    });
    processRef.exitCode = 0;
    await status();
    expect(processRef.exitCode).toBe(1);
    expect(log).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledTimes(1);
  });

  test('summarizeOperatorWork classifies effect successors and fails closed on corrupt or cyclic pages', async () => {
    const baseItem = {
      runId: 'succ-1',
      appId,
      revisionId,
      kind: 'effect-successor',
      status: 'RUNNING',
    };
    const validSummary = await summarizeOperatorWork(
      /** @type {any} */ ({
        listRuns: async () => ({
          items: [
            baseItem,
            { ...baseItem, runId: 'succ-2' },
            {
              runId: 'done-1',
              appId,
              revisionId,
              kind: 'manual',
              status: 'COMPLETED',
            },
          ],
        }),
        rebuildRun: async (/** @type {string} */ id) => ({
          run: {
            runId: id,
            appId,
            revisionId,
            status: 'RUNNING',
            trigger: { kind: 'effect-successor' },
          },
          invocations: [{ status: id === 'succ-1' ? 'RUNNABLE' : 'RUNNING' }],
        }),
      }),
      appId,
    );
    expect(validSummary).toMatchObject({
      scanned: 3,
      nonterminal: 2,
      runnable: 1,
      inProgress: 1,
      blocked: 0,
    });

    // Cursor-less running workflow must fail closed instead of falling back to invocations.
    await expect(
      summarizeOperatorWork(
        /** @type {any} */ ({
          listRuns: async () => ({
            items: [
              {
                runId: 'wf-no-cursor',
                appId,
                revisionId,
                kind: 'workflow',
                status: 'RUNNING',
              },
            ],
          }),
          rebuildRun: async () => ({
            run: {
              runId: 'wf-no-cursor',
              appId,
              revisionId,
              status: 'RUNNING',
              trigger: { kind: 'workflow' },
            },
            invocations: [{ status: 'RUNNABLE' }],
          }),
        }),
        appId,
      ),
    ).rejects.toThrow(/workflow activation/i);

    // Non-workflow with unexpected invocation status must fail closed.
    await expect(
      summarizeOperatorWork(
        /** @type {any} */ ({
          listRuns: async () => ({
            items: [
              {
                runId: 'man-bad',
                appId,
                revisionId,
                kind: 'manual',
                status: 'RUNNING',
              },
            ],
          }),
          rebuildRun: async () => ({
            run: {
              runId: 'man-bad',
              appId,
              revisionId,
              status: 'RUNNING',
              trigger: { kind: 'manual' },
            },
            invocations: [{ status: 'COMPLETED' }],
          }),
        }),
        appId,
      ),
    ).rejects.toThrow(/invocation state/i);

    // Repeated cursor or cross-app item must fail closed.
    await expect(
      summarizeOperatorWork(
        /** @type {any} */ ({
          listRuns: async () => ({
            items: [
              {
                runId: 'other-run',
                appId: 'other-app',
                revisionId,
                kind: 'manual',
                status: 'COMPLETED',
              },
            ],
          }),
          rebuildRun: async () => null,
        }),
        appId,
      ),
    ).rejects.toThrow(/Unverified status run/i);

    await expect(
      summarizeOperatorWork(
        /** @type {any} */ ({
          listRuns: async () => ({
            items: [],
            nextCursor: 'loop-cursor',
          }),
          rebuildRun: async () => null,
        }),
        appId,
      ),
    ).rejects.toThrow(/Unverified status run page/i);
  });

  test('reports FOREGROUND_ONLY with both inspect-foreground and check-service when activation is ACTIVE', async () => {
    if (process.platform === 'win32') return;
    const { layout, status, error, processRef } = fixture();
    const serviceId = createLedgerServiceId({ appId });
    const sessionId = createLedgerServiceSessionId();
    const runId = createWorkflowRunId({
      appId,
      idempotencyKey: 'foreground-run',
    });
    await withLocalAppStorageLayout(layout, async () => {
      await withExecutionLedger(async (ledger, context) => {
        await ledger.createWorkflowRun({
          appId,
          revisionId,
          workflowId: 'wait',
          definition: contract.workflows.wait,
          runId,
          transitionId: 'create',
          input: {},
          callerMetadata: {},
        });
        await createLedgerServiceOwnership(context).claimOwnership({
          serviceId,
          appId,
          scopeId: getLocalServiceSessionScopeId({
            sessionRoot: layout.sessionPath,
          }),
          principalId: getLocalServiceSessionPrincipalId(),
          sessionId,
          ownerKind: 'resident',
          expected: null,
          claimedAt: now,
        });
        const lifecycle = createLedgerServiceLifecycle(context);
        const started = await lifecycle.start({
          serviceId,
          appId,
          revisionId,
          sessionId,
          observedAt: now,
        });
        await lifecycle.markReady({
          serviceId,
          sessionId,
          generation: started.lifecycle.generation,
          observedAt: now,
        });
        await createCoordinatorAuthority(context).acquire({
          appId,
          coordinatorId: sessionId,
          requestId: 'acquire-foreground-test',
          observedAt: now,
        });
        const activation = createLocalApplicationActivation(context);
        const begun = await activation.beginInstall({
          appId,
          target: { revisionId, artifactId: `waf1_${'A'.repeat(43)}` },
        });
        const transitionId = begun.activation.transition.transitionId;
        await activation.markQuiescent({ appId, transitionId });
        await activation.markSelected({
          appId,
          transitionId,
          destination: 'target',
        });
        await activation.markActivating({ appId, transitionId });
        await activation.completeActivation({ appId, transitionId });
      });
    });

    const localSession = await acquireLocalServiceSession({
      serviceId,
      sessionId,
      sessionRoot: layout.sessionPath,
    });
    const server = await createLocalOwnerCommandServer({
      session: localSession,
      handleCommand: async (command) =>
        command.command === RESIDENT_STATUS_COMMAND
          ? {
              appId,
              revisionId,
              foregroundRunId: runId,
              activeWork: null,
            }
          : { outcome: 'request-unavailable' },
    });
    try {
      const report = JSON.parse(await status());
      expect(processRef.exitCode).toBe(0);
      expect(error).not.toHaveBeenCalled();
      expect(report).toMatchObject({
        readiness: 'FOREGROUND_ONLY',
        serving: {
          revisionId,
          foregroundRunId: runId,
          activeWork: null,
        },
        recorded: {
          activation: { phase: 'ACTIVE', selectedRevisionId: revisionId },
        },
      });
      expect(
        report.nextSteps.map((/** @type {any} */ step) => ({
          code: step.code,
          argv: step.argv,
        })),
      ).toEqual([
        { code: 'inspect-run', argv: ['inspect', '--run-id', runId, '--json'] },
        {
          code: 'inspect-foreground',
          argv: ['inspect', '--run-id', runId, '--json'],
        },
        { code: 'check-service', argv: ['service', 'status', '--json'] },
      ]);
    } finally {
      await server.close();
      await localSession.release();
    }
  });

  test('emits check-revision and handoff schedule bindings when inspecting a paused store with a candidate revision', async () => {
    const { layout, log, error, processRef } = fixture();
    const pausedContract = {
      ...contract,
      schedules: {
        minute: contract.schedules.minute,
        changed: {
          cron: '0 * * * *',
          workflow: 'wait',
          input: {},
          missed: 'latest',
          overlap: 'allow',
        },
        removed: {
          cron: '30 * * * *',
          workflow: 'wait',
          input: {},
          missed: 'latest',
          overlap: 'allow',
        },
      },
    };
    const candidateContract = {
      ...contract,
      schedules: {
        minute: contract.schedules.minute,
        changed: {
          cron: '5 * * * *',
          workflow: 'wait',
          input: {},
          missed: 'latest',
          overlap: 'allow',
        },
        added: {
          cron: '15 * * * *',
          workflow: 'wait',
          input: {},
          missed: 'latest',
          overlap: 'allow',
        },
      },
    };
    const paused = makeExecution(pausedContract);
    const candidate = makeExecution(candidateContract);

    const serviceId = createLedgerServiceId({ appId });
    const sessionId = createLedgerServiceSessionId();
    await withLocalAppStorageLayout(layout, async () => {
      await withExecutionLedger(async (ledger, context) => {
        const { ownership } = await createLedgerServiceOwnership(
          context,
        ).claimOwnership({
          serviceId,
          appId,
          scopeId: 'candidate-scope',
          principalId: 'candidate-principal',
          sessionId,
          ownerKind: 'resident',
          expected: null,
          claimedAt: now - 3 * minute,
        });
        const { authority } = await createCoordinatorAuthority(context).acquire(
          {
            appId,
            coordinatorId: sessionId,
            requestId: 'acquire-candidate-pause',
            observedAt: now - 3 * minute,
          },
        );
        const lifecycle = createLedgerServiceLifecycle(context);
        const started = await lifecycle.start({
          serviceId,
          appId,
          revisionId: paused.revisionId,
          sessionId,
          observedAt: now - 3 * minute,
        });
        const ready = await lifecycle.markReady({
          serviceId,
          sessionId,
          generation: started.lifecycle.generation,
          observedAt: now - 3 * minute,
        });
        const schedules = createScheduleControl({
          ...context,
          coordinatorAuthority: authority,
        });
        for (const binding of resolveManifestScheduleBindings(
          paused.execution,
        )) {
          await schedules.activate({
            appId,
            revisionId: paused.revisionId,
            scheduleId: binding.scheduleId,
            definitionId: binding.definitionId,
            owner: ownership,
            observedAt: now - 3 * minute,
          });
        }
        const request = {
          appId,
          revisionId: paused.revisionId,
          expectedVersion: 0,
          action: /** @type {const} */ ('pause'),
        };
        await changeLocalAdmission({
          ledger: ledger.bindCoordinatorAuthority(authority),
          controlContext: context,
          execution: paused.execution,
          ownership,
          requestId: admissionRequestId(request),
          request,
          now: () => now - 2 * minute,
        });
        const stopping = await lifecycle.markStopping({
          serviceId,
          sessionId,
          generation: ready.lifecycle.generation,
          observedAt: now - minute,
        });
        await lifecycle.markStopped({
          serviceId,
          sessionId,
          generation: stopping.lifecycle.generation,
          observedAt: now - minute,
        });
      });
    });

    jest.spyOn(Date, 'now').mockReturnValue(now);
    const program = createProgram({
      loadDurableWorkerExecution: async () => ({
        execution: candidate.execution,
      }),
      processRef,
    });
    await withLocalAppStorageLayout(
      layout,
      async () =>
        await program.parseAsync(['status', '--json'], { from: 'user' }),
    );
    expect(processRef.exitCode).toBe(0);
    expect(error).not.toHaveBeenCalled();
    const report = JSON.parse(String(log.mock.calls[0]?.[0]));
    expect(report).toMatchObject({
      revisionId: candidate.revisionId,
      readiness: 'UNKNOWN',
      serving: null,
      recorded: {
        lifecycle: { status: 'STOPPED', revisionId: paused.revisionId },
      },
      admission: {
        state: 'CLOSED',
        version: 1,
        selectedRevisionId: null,
        pausedRevisionId: paused.revisionId,
      },
      schedules: [
        {
          scheduleId: 'added',
          binding: 'inactive',
          cursorRevisionId: null,
          due: null,
          next: expect.any(Number),
        },
        {
          scheduleId: 'changed',
          binding: 'different',
          cursorRevisionId: paused.revisionId,
          due: null,
          next: expect.any(Number),
        },
        {
          scheduleId: 'minute',
          binding: 'transferable',
          cursorRevisionId: paused.revisionId,
          due: now,
          earlierDueCount: 2,
          next: now + minute,
        },
      ],
    });
    expect(
      report.nextSteps.map((/** @type {any} */ step) => ({
        code: step.code,
        argv: step.argv,
      })),
    ).toEqual([
      { code: 'check-owner', argv: ['coordinator', 'inspect', '--json'] },
      { code: 'check-revision', argv: null },
      { code: 'check-admission', argv: ['admission', 'status', '--json'] },
    ]);
  });

  test('emits check-recovery rather than check-admission for a non-local closed barrier', async () => {
    const { layout, status, error, processRef } = fixture();
    const serviceId = createLedgerServiceId({ appId });
    const sessionId = createLedgerServiceSessionId();
    const [binding] = resolveManifestScheduleBindings(execution);
    await withLocalAppStorageLayout(layout, async () => {
      await withExecutionLedger(async (_ledger, context) => {
        const { ownership } = await createLedgerServiceOwnership(
          context,
        ).claimOwnership({
          serviceId,
          appId,
          scopeId: 'recovery-scope',
          principalId: 'recovery-principal',
          sessionId,
          ownerKind: 'resident',
          expected: null,
          claimedAt: now - 3 * minute,
        });
        const { authority } = await createCoordinatorAuthority(context).acquire(
          {
            appId,
            coordinatorId: sessionId,
            requestId: 'acquire-recovery',
            observedAt: now - 3 * minute,
          },
        );
        await createScheduleControl({
          ...context,
          coordinatorAuthority: authority,
        }).activate({
          appId,
          revisionId,
          scheduleId: binding.scheduleId,
          definitionId: binding.definitionId,
          owner: ownership,
          observedAt: now - 3 * minute,
        });
        await createCoordinatorQuiescenceBarrier(context).close({
          authority,
          requestId: 'recovery-close-1',
          predecessor: null,
          observedAt: now - 2 * minute,
        });
      });
    });

    jest.spyOn(Date, 'now').mockReturnValue(now);
    const report = JSON.parse(await status());
    expect(processRef.exitCode).toBe(0);
    expect(error).not.toHaveBeenCalled();
    expect(report).toMatchObject({
      admission: {
        state: 'CLOSED',
        version: 1,
        selectedRevisionId: null,
        pausedRevisionId: null,
      },
      schedules: [{ scheduleId: 'minute', binding: 'current', due: now }],
    });
    expect(
      report.nextSteps.map((/** @type {any} */ step) => ({
        code: step.code,
        argv: step.argv,
      })),
    ).toEqual([
      { code: 'check-owner', argv: ['coordinator', 'inspect', '--json'] },
      { code: 'check-recovery', argv: null },
    ]);
  });

  test('keeps terminal control sequences and newlines inert in run IDs', async () => {
    const { layout, status, error, processRef } = fixture();
    const unsafeRunId = 'bad-\u001b[31m\n\r\u2028run';
    await withLocalAppStorageLayout(layout, async () => {
      await withExecutionLedger(async (ledger) => {
        await ledger.createManualRun({
          appId,
          revisionId,
          runId: unsafeRunId,
          invocationId: 'main',
          activityId: 'work',
          input: {},
          callerMetadata: {},
          transitionId: 'create-unsafe',
        });
      });
    });

    const raw = await status(true);
    const human = await status(false);
    expect(processRef.exitCode).toBe(0);
    expect(error).not.toHaveBeenCalled();
    expect(JSON.parse(raw).work.blockers[0].runId).toBe(unsafeRunId);
    expect(
      ['\u001b', '\r', '\n', '\u2028', '\u2029'].some((char) =>
        raw.includes(char),
      ),
    ).toBe(false);
    expect(
      ['\u001b', '\r', '\u2028', '\u2029'].some((char) => human.includes(char)),
    ).toBe(false);
    expect(human).toContain('\\u001b[31m\\n\\r\\u2028run');
  });

  test('validates --dir strictly on the source operator status command', async () => {
    const { layout, log, error, processRef } = fixture();
    const loadExecution = jest.fn(
      async (/** @type {Record<string, any>} */ _flags) => ({ execution }),
    );
    const makeCommand = () =>
      createOperatorStatusCommand({
        loadExecution,
        includeDirOption: true,
        processRef,
      })
        .exitOverride()
        .configureOutput({ writeOut: () => {}, writeErr: () => {} });

    await expect(
      makeCommand().parseAsync(['--dir', ''], { from: 'user' }),
    ).rejects.toThrow(/--dir must be specified once/i);
    await expect(
      makeCommand().parseAsync(['--dir', '/tmp/a', '--dir', '/tmp/b'], {
        from: 'user',
      }),
    ).rejects.toThrow(/--dir must be specified once/i);
    await expect(
      makeCommand().parseAsync(['--dir', 'a\0b'], { from: 'user' }),
    ).rejects.toThrow(/--dir must be specified once/i);
    expect(loadExecution).not.toHaveBeenCalled();

    await withLocalAppStorageLayout(
      layout,
      async () =>
        await makeCommand().parseAsync(['--dir', './app', '--json'], {
          from: 'user',
        }),
    );
    expect(loadExecution).toHaveBeenCalledWith({ dir: './app', json: true });
    expect(processRef.exitCode).toBe(0);
    expect(error).not.toHaveBeenCalled();
    expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({
      controlStore: 'absent',
      appId,
      revisionId,
    });
  });

  test('distinguishes a failed application load from a failed store read', async () => {
    const { layout, log, error, processRef } = fixture();
    await createProgram({
      loadDurableWorkerExecution: async () => {
        throw new Error('/private/path/to/app is damaged');
      },
      processRef,
    }).parseAsync(['status', '--json'], { from: 'user' });
    expect(processRef.exitCode).toBe(1);
    expect(log).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledTimes(1);
    expect(String(error.mock.calls[0][0])).toContain(
      'load the embedded application',
    );
    expect(String(error.mock.calls[0][0])).not.toMatch(/private|data root/);
    expect(existsSync(layout.appRoot)).toBe(false);
  });
});

describe('resident calendar health', () => {
  const nine = Date.UTC(2026, 10, 25, 9);
  const loginTime = nine - minute;
  /** @param {string} cron @param {string} workflow */
  const schedule = (cron, workflow) => ({
    cron,
    workflow,
    input: { subject: `private-${workflow}` },
    missed: 'latest',
    overlap: 'coalesce',
  });
  const calendar = makeExecution({
    ...contract,
    workflows: {
      ...contract.workflows,
      delay: { steps: [{ id: 'later', kind: 'timer', delayMs: 180 * minute }] },
      task: {
        steps: [
          {
            id: 'do',
            kind: 'activity',
            activity: 'work',
            input: { kind: 'workflow-input' },
          },
        ],
      },
    },
    schedules: {
      allow: { ...schedule('0 10,11 * * *', 'wait'), overlap: 'allow' },
      login: { ...schedule('0 9 * * *', 'delay'), runAtLogin: true },
      task: schedule('0,2 * * * *', 'task'),
      wait: schedule('* * * * *', 'wait'),
    },
  });
  const loginSession = createSha256Id({
    prefix: 'wls1',
    payload: 'private-login-session',
  });

  /**
   * @param {ReturnType<typeof fixture>} client
   * @param {import('../../src/core/lib/db/tables/execution-ledger.js').ExecutionLedgerStore} ledger
   * @param {{db: import('../../src/core/lib/db/base.js').DBClient, tableName: string}} context
   */
  async function startResident(client, ledger, context) {
    const { layout, status, log, error, processRef } = client;
    const clock = jest.spyOn(Date, 'now').mockReturnValue(loginTime + 2_000);
    /** @param {number} exit @param {string[]} [issues] @param {Record<string, object>} [rows] */
    const doctor = async (exit, issues, rows) => {
      processRef.exitCode = 0;
      const raw = await status(true, 'doctor', ['--require-supervisor']);
      expect(processRef.exitCode).toBe(exit);
      if (exit === 1) {
        expect(log).not.toHaveBeenCalled();
        expect(error).toHaveBeenCalledTimes(1);
        expect(String(error.mock.calls[0][0])).toContain(
          'Unable to verify operator status',
        );
        return;
      }
      expect(error).not.toHaveBeenCalled();
      expect(raw).not.toMatch(/private-|wls1_|loginSessionId/);
      const data = JSON.parse(raw);
      expect(data.healthy).toBe(exit === 0);
      if (issues) expect(data.issues).toEqual(issues);
      for (const [scheduleId, expected] of Object.entries(rows ?? {})) {
        expect(data.schedules).toContainEqual(
          expect.objectContaining({ scheduleId, ...expected }),
        );
      }
      return data;
    };

    const serviceId = createLedgerServiceId({ appId });
    const sessionId = createLedgerServiceSessionId();
    const ids = { serviceId, appId, sessionId };
    const scopeId = getLocalServiceSessionScopeId({
      sessionRoot: layout.sessionPath,
    });
    const { ownership } = await createLedgerServiceOwnership(
      context,
    ).claimOwnership({
      ...ids,
      scopeId,
      principalId: getLocalServiceSessionPrincipalId(),
      ownerKind: 'resident',
      expected: null,
      claimedAt: loginTime,
    });
    const lifecycle = createLedgerServiceLifecycle(context);
    const started = await lifecycle.start({
      ...ids,
      revisionId: calendar.revisionId,
      observedAt: loginTime,
    });
    await lifecycle.markReady({
      serviceId,
      sessionId,
      generation: started.lifecycle.generation,
      observedAt: loginTime,
    });
    const { authority } = await createCoordinatorAuthority(context).acquire({
      appId,
      coordinatorId: sessionId,
      requestId: `acq-${sessionId}`,
      observedAt: loginTime,
    });
    const bound = ledger.bindCoordinatorAuthority(authority);
    const observer = createResidentScheduleObserver({
      ledger: bound,
      execution: calendar.execution,
      controlContext: context,
      ownership,
      readLoginSession: () => loginSession,
    });
    const session = await acquireLocalServiceSession({
      serviceId,
      sessionId,
      sessionRoot: layout.sessionPath,
    });
    // Activate the schedules during the challenge, before responding READY.
    // A reader that looked at the calendars first would report them unbound.
    /** @type {(() => Promise<void>) | undefined} */
    let onProbe = async () => {
      await observer.observe({ observedAt: loginTime + 1_000 });
      onProbe = undefined;
    };
    const server = await createLocalOwnerCommandServer({
      session,
      handleCommand: async (cmd) => {
        if (cmd.command !== RESIDENT_STATUS_COMMAND)
          throw new Error('Unexpected owner command.');
        await onProbe?.();
        return {
          appId,
          revisionId: calendar.revisionId,
          foregroundRunId: null,
          activeWork: null,
          supervision: 'attached',
        };
      },
    });
    const schedules = createScheduleControl(context);
    return {
      clock,
      doctor,
      status,
      observer,
      schedules,
      context,
      ledger: bound,
      async close() {
        await server.close();
        await session.release();
      },
      /** @param {string} scheduleId */
      async runFor(scheduleId) {
        const occurrenceId = createScheduleOccurrenceId({
          appId,
          scheduleId,
          scheduledAt: nine,
        });
        const occurrence = await schedules.getOccurrence({ occurrenceId });
        if (!occurrence) throw new Error(`Missing ${scheduleId} occurrence.`);
        return occurrence.runId;
      },
      pauseOnProbe() {
        onProbe = async () => {
          const request = {
            appId,
            revisionId: calendar.revisionId,
            expectedVersion: 0,
            action: /** @type {const} */ ('pause'),
          };
          await changeLocalAdmission({
            ledger: bound,
            controlContext: context,
            execution: calendar.execution,
            ownership,
            requestId: admissionRequestId(request),
            request,
            now: Date.now,
          });
        };
      },
    };
  }

  /** @param {(resident: Awaited<ReturnType<typeof startResident>>) => Promise<void>} check */
  async function withCalendar(check) {
    const client = fixture(calendar.execution);
    await withLocalAppStorageLayout(client.layout, () =>
      withExecutionLedger(
        async (ledger, context) => {
          const resident = await startResident(client, ledger, context);
          try {
            await resident.doctor(0, [], {
              login: { binding: 'current', coalescing: true },
            });
            await resident.observer.observe({ observedAt: nine + 1_000 });
            await resident.observer.observe({
              observedAt: nine + 3 * minute + 1_000,
            });
            resident.clock.mockReturnValue(nine + 3 * minute + 5_000);
            await check(resident);
          } finally {
            await resident.close();
          }
        },
        { hostReads: true },
      ),
    );
  }

  testOnUnix(
    'reads calendars after readiness and accepts coalescing behind a login timer, a signal and runnable work',
    async () => {
      await withCalendar(async ({ doctor, status }) => {
        const ok = await doctor(0, [], {
          allow: { coalescing: false, due: null },
          login: { runAtLogin: true, coalescing: true, due: nine },
          task: {
            coalescing: true,
            due: nine + 2 * minute,
            earlierDueCount: 0,
          },
          wait: {
            coalescing: true,
            due: nine + 3 * minute,
            earlierDueCount: 2,
          },
        });
        expect(ok).toMatchObject({
          kind: 'wharfie.resident-health',
          work: { waiting: { timer: 1, signal: 1 }, runnable: 1, blocked: 0 },
        });
        expect(ok.nextSteps).toContainEqual(
          expect.objectContaining({
            code: 'inspect-run',
            argv: expect.arrayContaining(['inspect']),
          }),
        );
        expect(ok.nextSteps).toContainEqual(
          expect.objectContaining({
            code: 'check-admission',
            argv: ['admission', 'status', '--json'],
          }),
        );
        expect(await status(false, 'doctor', ['--require-supervisor'])).toMatch(
          /Resident: healthy[\s\S]*login \(current, coalescing\)[\s\S]*wait \(current, coalescing\)/,
        );
      });
    },
  );

  testOnUnix(
    'allows the current minute but flags a late non-coalescing schedule independently of other waits',
    async () => {
      await withCalendar(async ({ clock, doctor }) => {
        const ten = nine + 60 * minute;
        clock.mockReturnValue(ten + minute - 1);
        expect(
          (await doctor(0, [], { allow: { due: ten } })).work.waiting,
        ).toEqual({
          timer: 1,
          signal: 1,
        });
        clock.mockReturnValue(ten + minute);
        await doctor(2, ['calendar-behind']);
        clock.mockReturnValue(ten + 60 * minute);
        await doctor(2, ['calendar-behind'], { allow: { earlierDueCount: 1 } });
      });
    },
  );

  testOnUnix(
    'reports overdue minutes once a coalescing signal wait settles',
    async () => {
      await withCalendar(async ({ doctor, ledger, runFor }) => {
        await deliverWorkflowLedgerSignal({
          ledger,
          appId,
          runId: await runFor('wait'),
          signalId: 'approval',
          deliveryId: 'approve',
          payload: { ok: true },
          observedAt: Date.now(),
        });
        await doctor(2, ['calendar-behind'], {
          allow: { due: null },
          login: { coalescing: true },
          task: { coalescing: true },
          wait: { coalescing: false, earlierDueCount: 2 },
        });
      });
    },
  );

  testOnUnix(
    'keeps scan overflow visible even when all overdue schedules are coalescing',
    async () => {
      await withCalendar(async ({ clock, doctor, observer }) => {
        const limit = nine + 366 * 24 * 60 * minute;
        await observer.observe({ observedAt: limit });
        clock.mockReturnValue(limit + minute);
        await doctor(2, ['calendar-behind'], {
          allow: { due: null, earlierDueCount: 0, overLimit: false },
          login: { coalescing: true, overLimit: true },
          wait: { coalescing: true, overLimit: true },
        });
      });
    },
  );

  testOnUnix(
    'reports both blocked work and a late calendar when the prior occurrence is uncertain',
    async () => {
      await withCalendar(async ({ doctor, ledger, runFor }) => {
        const runId = await runFor('task');
        const ready = await ledger.rebuildRun(runId);
        if (!ready?.workflowCursor)
          throw new Error('Missing scheduled workflow.');
        const { continuationId, version, stepId, stepIndex } =
          ready.workflowCursor;
        const { invocationId, generation, activityId } = ready.invocations[0];
        const result = await runWorkflowLedgerActivity({
          ledger,
          appId,
          runId,
          revisionId: calendar.revisionId,
          workflowId: 'task',
          planId: ready.run.trigger.planId,
          invocationId,
          generation,
          activityId,
          cursor: { continuationId, version, stepId, stepIndex },
          async executeAttempt() {
            throw new Error('Lost response');
          },
        });
        expect(result.run.status).toBe('BLOCKED');
        await doctor(2, ['blocked-work', 'calendar-behind'], {
          allow: { due: null },
          login: { coalescing: true },
          task: { coalescing: false, due: nine + 2 * minute },
          wait: { coalescing: true },
        });
      });
    },
  );

  testOnUnix(
    'refuses a coalescing cursor that no longer matches its receipt',
    async () => {
      await withCalendar(
        async ({ doctor, schedules, context: { db, tableName } }) => {
          const cursor = await schedules.getCursor({
            appId,
            scheduleId: 'login',
          });
          if (!cursor) throw new Error('Missing login cursor.');
          const fence = scheduleCursorFence(cursor);
          const raw = await db.get({ tableName, ...fence });
          if (!raw) throw new Error('Missing stored cursor.');
          await db.put({
            tableName,
            keyName: fence.keyName,
            sortKeyName: fence.sortKeyName,
            record: { ...raw, updated_at: raw.updated_at + 1 },
          });
          await doctor(1);
        },
      );
    },
  );

  testOnUnix(
    'refuses a report when admission changes during the owner probe',
    async () => {
      await withCalendar(async ({ doctor, pauseOnProbe }) => {
        pauseOnProbe();
        await doctor(1);
      });
    },
  );
});

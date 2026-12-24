import { afterEach, describe, expect, jest, test } from '@jest/globals';
import { EventEmitter } from 'node:events';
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

import { withLocalAppStorageLayout } from '../../src/core/lib/config/local-app-storage-context.js';
import { createCoordinatorAuthority } from '../../src/core/lib/db/tables/coordinator-authority.js';
import {
  createLedgerServiceId,
  createLedgerServiceLifecycle,
  createLedgerServiceOwnership,
  createLedgerServiceSessionId,
} from '../../src/core/lib/db/tables/ledger-service-lifecycle.js';
import { createLocalApplicationActivation } from '../../src/core/lib/db/tables/local-application-activation.js';
import { createScheduleControl } from '../../src/core/lib/db/tables/schedule-control.js';
import { admissionRequestId } from '../../src/core/lib/ledger/local-admission.js';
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
import { createLocalAppStorageLayout } from '../../src/core/runtime/local-app-storage.js';
import {
  acquireLocalServiceSession,
  getLocalServiceSessionPrincipalId,
  getLocalServiceSessionScopeId,
} from '../../src/core/runtime/local-service-session.js';
import { resolveManifestScheduleBindings } from '../../src/core/runtime/manifest-schedule-binding.js';
import { createManualLedgerRunId } from '../../src/core/runtime/manual-ledger-run.js';
import { withExecutionLedger } from '../../src/core/runtime/operator/execution-ledger-store.js';
import { createLocalOwnerCommandServer } from '../../src/core/runtime/operator/local-owner-command.js';
import { summarizeOperatorWork } from '../../src/core/runtime/operator/operator-status-work.js';
import { changeLocalAdmission } from '../../src/core/runtime/services/local-admission.js';
import { RESIDENT_STATUS_COMMAND } from '../../src/core/runtime/services/resident-activity-worker.js';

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
const revision = createApplicationRevision({
  contract,
  inputs: {
    source: { format: SOURCE_TREE_INPUT_FORMAT, digest },
    dependencies: { format: DEPENDENCY_LOCK_INPUT_FORMAT, digest },
    runtime: { format: RUNTIME_INPUT_FORMAT, digest },
  },
});
const { revisionId } = revision;
/** @type {import('../../src/core/runtime/durable-activity-host.js').ManifestActivityExecution} */
const execution = {
  kind: 'embedded',
  manifest: { ...contract, targets: [target] },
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
};
const minute = 60_000;
const now = Date.UTC(2026, 10, 25, 13, 25);

/** @type {string[]} */
const roots = [];
afterEach(() => {
  jest.restoreAllMocks();
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'wharfie-operator-status-'));
  roots.push(dataRoot);
  const layout = createLocalAppStorageLayout({ dataRoot, appId });
  const log = jest.spyOn(console, 'log').mockImplementation(() => {});
  const error = jest.spyOn(console, 'error').mockImplementation(() => {});
  const processRef = Object.assign(new EventEmitter(), { exitCode: 0 });
  const status = async (json = true) => {
    log.mockClear();
    error.mockClear();
    const program = createProgram({
      loadDurableWorkerExecution: async () => ({ execution }),
      processRef,
    });
    await withLocalAppStorageLayout(
      layout,
      async () =>
        await program.parseAsync(['status', ...(json ? ['--json'] : [])], {
          from: 'user',
        }),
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

  test('refuses a damaged store with no partial report or path disclosure', async () => {
    const { layout, dataRoot, status, log, error, processRef } = fixture();
    const directory = join(layout.controlPath, 'lmdb');
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'data.mdb'), '');
    await status();
    expect(processRef.exitCode).toBe(1);
    expect(log).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledTimes(1);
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
    const server = await createLocalOwnerCommandServer({
      session: localSession,
      handleCommand: async (command) =>
        command.command === RESIDENT_STATUS_COMMAND
          ? reply
          : { outcome: 'request-unavailable' },
    });
    try {
      const malformedReplies = [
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
      const verified = JSON.parse(await status());
      expect(verified).toMatchObject({
        readiness: 'READY',
        serving: {
          revisionId,
          foregroundRunId: null,
          activeWork: { kind: 'workflow', runId },
        },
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
    let cursorRecordKey;
    await withLocalAppStorageLayout(layout, async () => {
      await withExecutionLedger(async (ledger, context) => {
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
        const { authority } = await createCoordinatorAuthority(context).acquire(
          {
            appId,
            coordinatorId: sessionId,
            requestId: 'acquire-pause',
            observedAt: now - 3 * minute,
          },
        );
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
        const partition = (
          await import('../../src/core/runtime/content-id.js')
        ).createCanonicalJsonSha256Id({
          domain: 'wharfie:schedule-control-cursor:v1',
          prefix: 'wscp',
          value: { appId, scheduleId: binding.scheduleId },
          valuePath: 'schedule cursor partition',
        });
        cursorRecordKey = {
          tableName: context.tableName,
          keyName: 'run_id',
          keyValue: partition,
          sortKeyName: 'sort_key',
          sortKeyValue: 'schedule-control/v1/cursor',
        };
        expect(expectedCursor).not.toBeNull();
      });
    });

    // Sanity check: unmodified paused store reports cleanly.
    const clean = JSON.parse(await status());
    expect(clean.admission).toMatchObject({
      state: 'CLOSED',
      pausedRevisionId: revisionId,
    });

    // Remove the schedule cursor out-of-band while the pause barrier remains CLOSED.
    await withLocalAppStorageLayout(layout, async () => {
      await withExecutionLedger(async (_ledger, context) => {
        await context.db.remove(/** @type {any} */ (cursorRecordKey));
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
});

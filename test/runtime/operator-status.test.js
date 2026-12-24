import { afterEach, describe, expect, jest, test } from '@jest/globals';
import { EventEmitter } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { withLocalAppStorageLayout } from '../../src/core/lib/config/local-app-storage-context.js';
import {
  createLedgerServiceId,
  createLedgerServiceOwnership,
  createLedgerServiceSessionId,
} from '../../src/core/lib/db/tables/ledger-service-lifecycle.js';
import { createLocalApplicationActivation } from '../../src/core/lib/db/tables/local-application-activation.js';
import { createScheduleControl } from '../../src/core/lib/db/tables/schedule-control.js';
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
import { resolveManifestScheduleBindings } from '../../src/core/runtime/manifest-schedule-binding.js';
import { createManualLedgerRunId } from '../../src/core/runtime/manual-ledger-run.js';
import { withExecutionLedger } from '../../src/core/runtime/operator/execution-ledger-store.js';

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
  const status = async (json = true, mode = 'status') => {
    log.mockClear();
    error.mockClear();
    const program = createProgram({
      loadDurableWorkerExecution: async () => ({ execution }),
      processRef,
    });
    await withLocalAppStorageLayout(
      layout,
      async () =>
        await program.parseAsync([mode, ...(json ? ['--json'] : [])], {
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

  test('refuses a damaged store with no partial report or path disclosure', async () => {
    const { layout, dataRoot, status, log, error, processRef } = fixture();
    const directory = join(layout.controlPath, 'lmdb');
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'data.mdb'), '');
    await status(true, 'doctor');
    expect(processRef.exitCode).toBe(1);
    expect(log).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledTimes(1);
    expect(String(error.mock.calls[0][0])).not.toContain(dataRoot);
  });
});

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { runCommand } from '../../package-verification.js';
import {
  SEA_ACTIVITY_DISPATCH_BREAKPOINT,
  SEA_APP_CLI_DISPATCH_BREAKPOINT,
  SEA_WORKFLOW_CLAIMED_BREAKPOINT,
  SEA_WORKFLOW_DISPATCH_BREAKPOINT,
  SEA_WORKFLOW_EVIDENCE_RETURNED_BREAKPOINT,
  SEA_WORKFLOW_RECONCILIATION_RETURNED_BREAKPOINT,
  SEA_WORKFLOW_RECOVERY_RETURNED_BREAKPOINT,
  SEA_WORKFLOW_TERMINAL_COMMITTED_BREAKPOINT,
} from './breakpoints.js';
import {
  SEA_WORKFLOW_ACTIVITY_ID,
  parseFinalJsonLine,
  workflowReadySummary,
} from './workflow-evidence.js';
import {
  seaCoordinatorHandoff,
  delay,
  spawnResidentService,
  signalResidentService,
  stopResidentServiceForCleanup,
  waitForDurableLifecycle,
  waitForDurableRun,
  waitForResidentLifecycle,
} from './children.js';
import {
  createVerifierPackagedStorageLayout,
  createInstalledLedgerLifecycleObserver,
} from './installed-store.js';
import { createInstalledExecutionLedgerFixture } from './installed-ledger.js';
import { readPayloadReachability } from './payloads.js';
import {
  cleanupWorkflowPause,
  pauseRelocatedSeaAtWorkflowBoundary,
  runInspectorGuardedSeaJson,
} from './inspector.js';

// Allow the bundle's full 60-second loading limit before the run settles.
const BUNDLE_LOAD_FAILURE_TIMEOUT_MS = 120_000;

const SEA_WORKFLOW_ID = 'portable-linear';

/**
 * Create one isolated public workflow run through the relocated SEA.
 * @param {{artifactPath: string, appId: string, cleanEnvironment: Record<string, string>, installedPackageRoot: string, revisionId: string, root: string}} options - Shared matrix inputs.
 * @param {string} boundary - Stable case identity.
 * @returns {Promise<Record<string, any>>} - Isolated workflow case.
 */
async function createRelocatedSeaWorkflowCase(options, boundary) {
  const caseRoot = path.join(options.root, boundary);
  const {
    dataRoot,
    controlPath,
    payloadPath,
    sessionPath,
    applicationStatePath,
    tableName,
  } = createVerifierPackagedStorageLayout({
    appId: options.appId,
    root: caseRoot,
  });
  const markerDirectory = path.join(caseRoot, 'workflow-markers');
  mkdirSync(markerDirectory, { recursive: true, mode: 0o700 });
  const environment = {
    ...options.cleanEnvironment,
    WHARFIE_DATA_ROOT: dataRoot,
  };
  const fixture = await createInstalledExecutionLedgerFixture({
    installedPackageRoot: options.installedPackageRoot,
    controlPath,
    tableName,
    payloadPath,
    applicationStatePath,
    revisionId: options.revisionId,
  });
  const lifecycle = await createInstalledLedgerLifecycleObserver({
    installedPackageRoot: options.installedPackageRoot,
    controlPath,
    applicationStatePath,
    tableName,
    appId: options.appId,
  });
  const idempotencyKey = `sea-workflow-${boundary}`;
  const runId = fixture.createWorkflowRunId(options.appId, idempotencyKey);
  const secret = `private-workflow-${boundary}-${randomUUID()}`;
  const callerSecret = `private-workflow-caller-${boundary}`;
  const input = { ordinal: 1, markerDirectory, secret };
  const startArgs = [
    'wharfie',
    'start',
    '--workflow',
    SEA_WORKFLOW_ID,
    '--idempotency-key',
    idempotencyKey,
    '--input',
    JSON.stringify(input),
    '--caller-metadata',
    JSON.stringify({ requestId: callerSecret, boundary }),
    '--json',
  ];
  const startText = runCommand(options.artifactPath, startArgs, {
    cwd: caseRoot,
    capture: true,
    env: environment,
  }).stdout.trim();
  const start = parseFinalJsonLine(startText);
  assert.deepEqual(start, {
    schemaVersion: 1,
    kind: 'wharfie.execution-ledger.workflow-start',
    appId: options.appId,
    runId,
    revisionId: options.revisionId,
    workflowId: SEA_WORKFLOW_ID,
    idempotencyKey,
    reused: false,
    runStatus: 'RUNNING',
    cursor: {
      disposition: 'ACTIVITY_RUNNABLE',
      stepId: 'first',
      stepIndex: 0,
    },
    nextActivation: {
      kind: 'activity',
      status: 'RUNNABLE',
    },
  });
  for (const privateValue of [secret, callerSecret, markerDirectory]) {
    assert.equal(startText.includes(privateValue), false);
  }
  const initial = await fixture.readRun(runId);
  assert.ok(initial);
  assert.equal(initial.run.version, 1);
  assert.equal(initial.run.trigger.kind, 'workflow');
  assert.equal(initial.run.trigger.workflowId, SEA_WORKFLOW_ID);
  assert.equal(initial.workflowCursor.disposition, 'ACTIVITY_RUNNABLE');
  assert.equal(initial.workflowCursor.stepId, 'first');
  assert.equal(initial.invocations[0].activityId, SEA_WORKFLOW_ACTIVITY_ID);
  assert.equal(initial.invocations[0].status, 'RUNNABLE');
  assert.deepEqual(
    initial.events.map((event) => event.type),
    ['workflow-run-created'],
  );
  assert.deepEqual(initial.events[0].actor, {
    kind: 'workflow-operator',
    id: options.revisionId,
  });
  const ready = await fixture.listReadyWork(options.appId, options.revisionId);
  assert.deepEqual(workflowReadySummary(ready), [
    {
      kind: 'ACTIVITY',
      runId,
      invocationId: initial.invocations[0].invocationId,
      generation: 0,
      cursorVersion: 1,
      stepId: 'first',
      stepIndex: 0,
    },
  ]);
  return {
    boundary,
    caseRoot,
    controlPath,
    payloadPath,
    sessionPath,
    applicationStatePath,
    tableName,
    markerDirectory,
    environment,
    fixture,
    lifecycle,
    idempotencyKey,
    runId,
    secret,
    callerSecret,
    input,
    startArgs,
    initial,
  };
}

/**
 * Kill one exact inspected boundary, retain stale ownership evidence, and
 * explicitly fence that killed coordinator before any replacement mutation.
 * @param {Record<string, any>} paused - Paused inspector and child process.
 * @param {{artifactPath: string, appId: string}} options - SEA inputs.
 * @param {Record<string, any>} context - Isolated workflow case.
 * @returns {Promise<Record<string, any>>} - Retained ownership and endpoint.
 */
async function killPausedWorkflowBoundary(paused, options, context) {
  const { lifecycle, sessionPath } = context;
  const ownership = await lifecycle.readOwnership();
  assert.ok(ownership);
  const endpoint = lifecycle.getSessionEndpoint(
    ownership.sessionId,
    sessionPath,
  );
  assert.equal(existsSync(endpoint), true);
  const killed = await signalResidentService(paused.service, 'SIGKILL');
  assert.deepEqual(killed, { code: null, signal: 'SIGKILL' });
  paused.inspector.close();
  assert.deepEqual(await lifecycle.readOwnership(), ownership);
  assert.equal(existsSync(endpoint), true);
  seaCoordinatorHandoff.afterSigkill({
    artifactPath: options.artifactPath,
    appId: options.appId,
    cwd: context.caseRoot,
    env: context.environment,
    label: `workflow ${context.boundary} killed-owner handoff`,
    exit: killed,
    ownership,
  });
  return { ownership, endpoint };
}

/**
 * Kill a public command after its mutation service released local ownership
 * but before its JSON response was constructed.
 * @param {Record<string, any>} paused - Paused inspector and child process.
 * @param {{artifactPath: string, appId: string}} options - SEA inputs.
 * @param {Record<string, any>} context - Isolated workflow case.
 * @returns {Promise<void>} - Resolves after the owner-free SIGKILL.
 */
async function killPausedWorkflowResponse(paused, options, context) {
  const { lifecycle } = context;
  assert.equal(await lifecycle.readOwnership(), null);
  assert.equal(paused.service.getOutput().stdout, '');
  const authorityInput = {
    artifactPath: options.artifactPath,
    appId: options.appId,
    cwd: context.caseRoot,
    env: context.environment,
    label: `workflow ${context.boundary} released response`,
  };
  const released = seaCoordinatorHandoff.assertReleased(authorityInput);
  const killed = await signalResidentService(paused.service, 'SIGKILL');
  assert.deepEqual(killed, { code: null, signal: 'SIGKILL' });
  paused.inspector.close();
  assert.equal(await lifecycle.readOwnership(), null);
  assert.deepEqual(
    seaCoordinatorHandoff.assertReleased(authorityInput),
    released,
    'response-loss SIGKILL changed released coordinator authority',
  );
}

/**
 * Run a public packaged recovery while forbidding every authored path.
 * @param {{artifactPath: string, installedPackageRoot: string}} options - SEA inputs.
 * @param {Record<string, any>} context - Isolated workflow case.
 * @param {string} label - Inspector assertion label.
 * @returns {Promise<Record<string, any>>} - Guarded command result.
 */
async function runSeaWorkflowRecovery(options, context, label) {
  return await runInspectorGuardedSeaJson(
    options.artifactPath,
    [
      'wharfie',
      'recover',
      '--run-id',
      context.runId,
      '--confirm-runner-stopped',
      '--json',
    ],
    {
      cwd: context.caseRoot,
      env: context.environment,
      installedPackageRoot: options.installedPackageRoot,
      label,
      forbiddenTargets: [
        {
          name: 'workflow-activity-dispatch',
          target: SEA_WORKFLOW_DISPATCH_BREAKPOINT,
        },
        {
          name: 'manual-activity-dispatch',
          target: SEA_ACTIVITY_DISPATCH_BREAKPOINT,
        },
        {
          name: 'developer-cli-dispatch',
          target: SEA_APP_CLI_DISPATCH_BREAKPOINT,
        },
      ],
    },
  );
}

/**
 * Start a public packaged worker, wait for workflow completion, and drain it.
 * @param {{artifactPath: string, appId: string}} options - SEA inputs.
 * @param {Record<string, any>} context - Isolated workflow case.
 * @param {string} label - Lifecycle assertion label.
 * @returns {Promise<Record<string, any>>} - Completed durable run.
 */
async function completeSeaWorkflow(options, context, label) {
  const previousLifecycle = await context.lifecycle.read();
  const previousGeneration = previousLifecycle?.generation ?? 0;
  const previousSessionId = previousLifecycle?.sessionId;
  const service = spawnResidentService(options.artifactPath, {
    cwd: context.caseRoot,
    env: context.environment,
    args: ['wharfie', 'worker'],
  });
  try {
    const ready = await waitForResidentLifecycle(
      context.lifecycle,
      (snapshot) =>
        snapshot?.status === 'READY' &&
        snapshot.generation === previousGeneration + 1,
      service,
      `${label} resident READY`,
    );
    assert.notEqual(ready.sessionId, previousSessionId);
    const ownership = await context.lifecycle.readOwnership();
    assert.equal(ownership?.ownerKind, 'resident');
    assert.equal(ownership?.sessionId, ready.sessionId);
    assert.equal(ownership?.appId, options.appId);
    assert.ok(
      Number.isSafeInteger(ownership?.generation) && ownership.generation > 0,
    );
    const completed = await waitForDurableRun(
      { read: async () => await context.fixture.readRun(context.runId) },
      (snapshot) =>
        snapshot?.run.status === 'COMPLETED' &&
        snapshot.workflowCursor?.disposition === 'COMPLETED',
      service,
      `${label} workflow completion`,
    );
    const exit = await signalResidentService(service, 'SIGTERM');
    assert.deepEqual(exit, { code: 0, signal: null });
    const stopped = await waitForDurableLifecycle(
      context.lifecycle,
      (snapshot) =>
        snapshot?.status === 'STOPPED' &&
        snapshot.generation === ready.generation,
      `${label} resident STOPPED`,
    );
    assert.equal(stopped.sessionId, ready.sessionId);
    return completed;
  } finally {
    await stopResidentServiceForCleanup(service);
  }
}

/**
 * Assert one completed two-step workflow has exact linear authority.
 * @param {{artifactPath: string, appId: string, revisionId: string}} options - SEA inputs.
 * @param {Record<string, any>} context - Isolated workflow case.
 * @param {Record<string, any>} run - Completed durable run.
 * @param {{firstGeneration?: number, abandonedAttempts?: number, completedAttempts?: number, eventTypes?: string[]}} [expectations] - Recovery-specific retained history.
 * @returns {Promise<void>} - Resolves after exact durable assertions.
 */
async function assertCompletedSeaWorkflow(
  options,
  context,
  run,
  expectations = {},
) {
  const expectedEventTypes = expectations.eventTypes ?? [
    'workflow-run-created',
    'workflow-activity-claimed',
    'workflow-activity-started',
    'workflow-activity-succeeded',
    'workflow-activity-claimed',
    'workflow-activity-started',
    'workflow-activity-succeeded',
  ];
  const expectedFirstGeneration = expectations.firstGeneration ?? 1;
  const expectedAbandonedAttempts = expectations.abandonedAttempts ?? 0;
  const expectedCompletedAttempts = expectations.completedAttempts ?? 2;
  assert.equal(run.run.status, 'COMPLETED');
  assert.equal(run.run.version, expectedEventTypes.length);
  assert.equal(run.run.lastSequence, expectedEventTypes.length);
  assert.equal(run.workflowCursor.disposition, 'COMPLETED');
  assert.deepEqual(
    run.events.map((/** @type {Record<string, any>} */ event) => event.type),
    expectedEventTypes,
  );
  assert.deepEqual(
    run.workflowCursor.outputs.map(
      (/** @type {Record<string, any>} */ output) => ({
        stepId: output.stepId,
        stepIndex: output.stepIndex,
      }),
    ),
    [
      { stepId: 'first', stepIndex: 0 },
      { stepId: 'second', stepIndex: 1 },
    ],
  );
  assert.deepEqual(
    [...run.invocations]
      .sort((left, right) => left.workflow.stepIndex - right.workflow.stepIndex)
      .map((/** @type {Record<string, any>} */ invocation) => ({
        stepId: invocation.workflow.stepId,
        status: invocation.status,
        generation: invocation.generation,
      })),
    [
      {
        stepId: 'first',
        status: 'COMPLETED',
        generation: expectedFirstGeneration,
      },
      { stepId: 'second', status: 'COMPLETED', generation: 1 },
    ],
  );
  assert.equal(
    run.attempts.filter(
      (/** @type {Record<string, any>} */ attempt) =>
        attempt.status === 'ABANDONED',
    ).length,
    expectedAbandonedAttempts,
  );
  assert.equal(
    run.attempts.filter(
      (/** @type {Record<string, any>} */ attempt) =>
        attempt.status === 'COMPLETED',
    ).length,
    expectedCompletedAttempts,
  );
  assert.equal(
    run.attempts.length,
    expectedAbandonedAttempts + expectedCompletedAttempts,
  );
  assert.deepEqual(
    await context.fixture.listReadyWork(options.appId, options.revisionId),
    [],
  );
  assert.equal(run.effects.length, 0);
  assert.equal(
    readPayloadReachability(context.payloadPath, run).orphans.length,
    0,
  );
  for (const ordinal of [1, 2]) {
    const marker = JSON.parse(
      readFileSync(
        path.join(context.markerDirectory, `${ordinal}.json`),
        'utf8',
      ),
    );
    assert.deepEqual(marker, {
      kind: 'packaged-workflow-step',
      ordinal,
      executable: realpathSync(options.artifactPath),
      result: {
        ordinal: ordinal + 1,
        markerDirectory: context.markerDirectory,
        secret: context.secret,
        value: `portable-workflow-step-${ordinal}`,
      },
    });
  }
}

/**
 * Read through the relocated CLI after the reporting process has exited.
 * @param {string} artifactPath - Moved SEA.
 * @param {Record<string, any>} context - Isolated workflow case.
 * @returns {Record<string, any>} - Public redacted run.
 */
function inspectSeaWorkflow(artifactPath, context) {
  const { stdout, stderr } = runCommand(
    artifactPath,
    ['wharfie', 'inspect', '--run-id', context.runId, '--json'],
    { cwd: context.caseRoot, env: context.environment, capture: true },
  );
  for (const secret of [
    context.secret,
    context.callerSecret,
    context.markerDirectory,
  ]) {
    assert.equal((stdout + stderr).includes(secret), false);
  }
  return JSON.parse(stdout);
}

/**
 * Exercise real worker startup, handler failure and transport loss without a
 * test seam in the runtime. Only the generated fixture consumes the fault flag.
 * @param {Parameters<typeof createRelocatedSeaWorkflowCase>[0]} options - Matrix inputs.
 * @param {'ready-timeout'|'slow-load'|'worker-error'|'handler-failure'} fault - Fixture behavior.
 */
async function verifySeaWorkflowDiagnostic(options, fault) {
  const context = await createRelocatedSeaWorkflowCase(options, fault);
  const service = spawnResidentService(options.artifactPath, {
    cwd: context.caseRoot,
    env: {
      ...context.environment,
      WHARFIE_SEA_VERIFIER_ATTEMPT_FAULT: fault,
      WHARFIE_SEA_VERIFIER_PRIVATE: context.callerSecret,
    },
    args: ['wharfie', 'worker'],
  });
  try {
    await waitForDurableRun(
      { read: async () => await context.fixture.readRun(context.runId) },
      (snapshot) => snapshot && snapshot.run.status !== 'RUNNING',
      service,
      fault,
      BUNDLE_LOAD_FAILURE_TIMEOUT_MS,
    );
    assert.deepEqual(await signalResidentService(service, 'SIGTERM'), {
      code: 0,
      signal: null,
    });
    const output = service.getOutput();
    for (const secret of [
      context.secret,
      context.callerSecret,
      context.markerDirectory,
    ]) {
      assert.equal((output.stdout + output.stderr).includes(secret), false);
    }
    const view = inspectSeaWorkflow(options.artifactPath, context);
    if (fault === 'slow-load') {
      // One attempt per step: waiting for the bundle is not a retry.
      assert.equal(view.run.status, 'COMPLETED');
      assert.equal(view.attempts.length, 2);
      for (const attempt of view.attempts) {
        assert.equal(attempt.status, 'COMPLETED');
        assert.ok(attempt.updatedAt - attempt.startedAt >= 5_900);
      }
      return;
    }
    const beforeStart = fault === 'ready-timeout';
    assert.equal(
      existsSync(path.join(context.markerDirectory, 'entered')),
      !beforeStart,
    );
    assert.equal(view.attempts.length, 1);
    const [attempt] = view.attempts;
    if (fault === 'handler-failure') {
      assert.equal(view.run.status, 'FAILED');
      assert.equal(attempt.status, 'FAILED');
      assert.equal(attempt.diagnostic, undefined);
    } else {
      assert.equal(view.run.status, 'BLOCKED');
      assert.equal(attempt.status, 'ABANDONED');
      assert.ok(Number.isSafeInteger(attempt.diagnostic.elapsedMs));
      if (beforeStart) assert.ok(attempt.diagnostic.elapsedMs >= 59_900);
      assert.deepEqual(attempt.diagnostic, {
        schemaVersion: 1,
        category: fault,
        stage: beforeStart ? 'startup' : 'execution',
        startFrame: beforeStart ? 'not-sent' : 'sent',
        terminalFrame: 'none',
        elapsedMs: attempt.diagnostic.elapsedMs,
      });
    }
    assert.deepEqual(
      await context.fixture.listReadyWork(options.appId, options.revisionId),
      [],
    );
  } finally {
    await stopResidentServiceForCleanup(service);
    rmSync(context.caseRoot, { recursive: true, force: true });
  }
}

/**
 * Prove public workflow start, resident execution, conservative recovery, and
 * response-loss reconciliation through one relocated SEA with no Node on PATH.
 * @param {{artifactPath: string, appId: string, cleanEnvironment: Record<string, string>, installedPackageRoot: string, revisionId: string, root: string, wharfieBin: string, appDirectory: string}} options - Matrix inputs.
 * @returns {Promise<void>} - Resolves after every exact boundary converges.
 */
export async function verifyRelocatedSeaWorkflowCrashMatrix(options) {
  rmSync(options.root, { recursive: true, force: true });
  mkdirSync(options.root, { recursive: true, mode: 0o700 });
  try {
    await verifySeaWorkflowDiagnostic(options, 'ready-timeout');
    await verifySeaWorkflowDiagnostic(options, 'slow-load');
    await verifySeaWorkflowDiagnostic(options, 'worker-error');
    await verifySeaWorkflowDiagnostic(options, 'handler-failure');

    // Source public start and packaged public replay share one stable request
    // identity. The relocated SEA then consumes that source-created run.
    const cross = await createRelocatedSeaWorkflowCase(
      options,
      'cross-surface-public-start',
    );
    try {
      rmSync(cross.controlPath, { recursive: true, force: true });
      const sourceEnvironment = {
        ...process.env,
        WHARFIE_CONTROL_ADAPTER: 'lmdb',
        WHARFIE_CONTROL_PATH: cross.controlPath,
        WHARFIE_EXECUTION_LEDGER_TABLE: cross.tableName,
        WHARFIE_EXECUTION_PAYLOAD_PATH: cross.payloadPath,
        WHARFIE_LEDGER_SERVICE_SESSION_PATH: cross.sessionPath,
        WHARFIE_APPLICATION_STATE_ADAPTER: 'lmdb',
        WHARFIE_APPLICATION_STATE_PATH: cross.applicationStatePath,
      };
      const sourceText = runCommand(
        process.execPath,
        [
          options.wharfieBin,
          'ops',
          'start',
          '--dir',
          options.appDirectory,
          ...cross.startArgs.slice(2),
        ],
        {
          cwd: cross.caseRoot,
          capture: true,
          env: sourceEnvironment,
        },
      ).stdout.trim();
      const sourceStart = parseFinalJsonLine(sourceText);
      assert.deepEqual(sourceStart, {
        schemaVersion: 1,
        kind: 'wharfie.execution-ledger.workflow-start',
        appId: options.appId,
        runId: cross.runId,
        revisionId: options.revisionId,
        workflowId: SEA_WORKFLOW_ID,
        idempotencyKey: cross.idempotencyKey,
        reused: false,
        runStatus: 'RUNNING',
        cursor: {
          disposition: 'ACTIVITY_RUNNABLE',
          stepId: 'first',
          stepIndex: 0,
        },
        nextActivation: {
          kind: 'activity',
          status: 'RUNNABLE',
        },
      });
      const sourceRun = await cross.fixture.readRun(cross.runId);
      assert.ok(sourceRun);
      const packagedReplay = parseFinalJsonLine(
        runCommand(options.artifactPath, cross.startArgs, {
          cwd: cross.caseRoot,
          capture: true,
          env: cross.environment,
        }).stdout,
      );
      assert.deepEqual(packagedReplay, { ...sourceStart, reused: true });
      assert.deepEqual(await cross.fixture.readRun(cross.runId), sourceRun);
      const completed = await completeSeaWorkflow(
        options,
        cross,
        'cross-surface public workflow',
      );
      await assertCompletedSeaWorkflow(options, cross, completed);
    } finally {
      rmSync(cross.caseRoot, { recursive: true, force: true });
    }

    // A moved executable can consume a runnable workflow cursor without ever
    // loading or dispatching authored activity code. Losing and retrying the
    // same public request must observe the one retained cancellation decision.
    const cancelled = await createRelocatedSeaWorkflowCase(
      options,
      'offline-cancellation',
    );
    try {
      const requestId = 'sea-workflow-offline-cancellation';
      const cancelArgs = [
        'wharfie',
        'cancel',
        '--run-id',
        cancelled.runId,
        '--request-id',
        requestId,
        '--json',
      ];
      const cancellationText = runCommand(options.artifactPath, cancelArgs, {
        cwd: cancelled.caseRoot,
        capture: true,
        env: cancelled.environment,
      }).stdout.trim();
      assert.deepEqual(JSON.parse(cancellationText), {
        schemaVersion: 1,
        kind: 'wharfie.execution-ledger.cancel',
        runId: cancelled.runId,
        requestId,
        outcome: 'cancellation-requested',
        delivery: 'not-required',
        runStatus: 'CANCELLED',
        invocationStatus: 'CANCELLED',
      });
      const cancelledRun = await cancelled.fixture.readRun(cancelled.runId);
      assert.ok(cancelledRun);
      assert.equal(cancelledRun.run.status, 'CANCELLED');
      assert.equal(cancelledRun.run.version, 2);
      assert.equal(cancelledRun.run.lastSequence, 2);
      assert.equal(cancelledRun.run.cancellationRequest.requestId, requestId);
      assert.equal(cancelledRun.workflowCursor.disposition, 'CANCELLED');
      assert.equal(cancelledRun.workflowCursor.stepId, 'first');
      assert.equal(cancelledRun.workflowCursor.stepIndex, 0);
      assert.deepEqual(cancelledRun.workflowCursor.outputs, []);
      assert.equal(cancelledRun.invocations.length, 1);
      assert.equal(cancelledRun.invocations[0].status, 'CANCELLED');
      assert.equal(
        cancelledRun.invocations[0].cancellationRequest.requestId,
        requestId,
      );
      assert.deepEqual(cancelledRun.attempts, []);
      assert.deepEqual(
        cancelledRun.events.map(
          (/** @type {Record<string, any>} */ event) => event.type,
        ),
        ['workflow-run-created', 'workflow-cancellation-requested'],
      );
      assert.deepEqual(
        await cancelled.fixture.listReadyWork(
          options.appId,
          options.revisionId,
        ),
        [],
      );
      assert.deepEqual(readdirSync(cancelled.markerDirectory), []);
      assert.equal(await cancelled.lifecycle.readOwnership(), null);
      assert.equal(
        readPayloadReachability(cancelled.payloadPath, cancelledRun).orphans
          .length,
        0,
      );
      for (const privateValue of [
        cancelled.secret,
        cancelled.callerSecret,
        cancelled.markerDirectory,
      ]) {
        assert.equal(cancellationText.includes(privateValue), false);
      }

      const replayText = runCommand(options.artifactPath, cancelArgs, {
        cwd: cancelled.caseRoot,
        capture: true,
        env: cancelled.environment,
      }).stdout.trim();
      assert.deepEqual(JSON.parse(replayText), JSON.parse(cancellationText));
      assert.deepEqual(
        await cancelled.fixture.readRun(cancelled.runId),
        cancelledRun,
      );
      assert.deepEqual(readdirSync(cancelled.markerDirectory), []);
      assert.equal(await cancelled.lifecycle.readOwnership(), null);
    } finally {
      rmSync(cancelled.caseRoot, { recursive: true, force: true });
    }

    /** @type {Awaited<ReturnType<typeof pauseRelocatedSeaAtWorkflowBoundary>> | undefined} */
    let paused;
    const claim = await createRelocatedSeaWorkflowCase(
      options,
      'claim-committed',
    );
    try {
      paused = await pauseRelocatedSeaAtWorkflowBoundary(
        options.artifactPath,
        ['wharfie', 'worker'],
        {
          cwd: claim.caseRoot,
          env: claim.environment,
          installedPackageRoot: options.installedPackageRoot,
          label: 'workflow claim committed',
          target: SEA_WORKFLOW_CLAIMED_BREAKPOINT,
          expectedWorkflowDispatches: 0,
        },
      );
      const before = await claim.fixture.readRun(claim.runId);
      assert.ok(before);
      assert.equal(before.run.version, 2);
      assert.equal(before.workflowCursor.disposition, 'ACTIVITY_RUNNING');
      assert.equal(before.invocations[0].status, 'RUNNING');
      assert.equal(before.invocations[0].generation, 1);
      assert.equal(before.attempts[0].status, 'CLAIMED');
      assert.deepEqual(
        before.events.map((event) => event.type),
        ['workflow-run-created', 'workflow-activity-claimed'],
      );
      assert.equal(
        existsSync(path.join(claim.markerDirectory, '1.json')),
        false,
      );
      await killPausedWorkflowBoundary(paused, options, claim);
      paused = undefined;
      const recovery = await runSeaWorkflowRecovery(
        options,
        claim,
        'claimed workflow recovery',
      );
      assert.deepEqual(recovery.value.recovery, {
        action: 'released-unstarted-claim',
        changed: true,
      });
      const recovered = await claim.fixture.readRun(claim.runId);
      assert.ok(recovered);
      assert.equal(recovered.run.version, 3);
      assert.equal(recovered.workflowCursor.disposition, 'ACTIVITY_RUNNABLE');
      assert.equal(recovered.invocations[0].status, 'RUNNABLE');
      assert.equal(recovered.attempts[0].status, 'ABANDONED');
      const abandonedClaimAttempt = JSON.parse(
        JSON.stringify(recovered.attempts[0]),
      );
      assert.deepEqual(
        recovered.events.map(
          (/** @type {Record<string, any>} */ event) => event.type,
        ),
        [
          'workflow-run-created',
          'workflow-activity-claimed',
          'workflow-activity-abandoned-before-start',
        ],
      );
      assert.deepEqual(
        workflowReadySummary(
          await claim.fixture.listReadyWork(options.appId, options.revisionId),
        ).map(({ kind, generation, stepId }) => ({ kind, generation, stepId })),
        [{ kind: 'ACTIVITY', generation: 1, stepId: 'first' }],
      );
      const replay = await runSeaWorkflowRecovery(
        options,
        claim,
        'claimed workflow recovery replay',
      );
      assert.deepEqual(replay.value.recovery, {
        action: 'none',
        changed: false,
      });
      assert.deepEqual(await claim.fixture.readRun(claim.runId), recovered);
      const completed = await completeSeaWorkflow(
        options,
        claim,
        'released workflow claim',
      );
      assert.deepEqual(
        completed.attempts.find(
          (/** @type {Record<string, any>} */ attempt) =>
            attempt.attemptId === abandonedClaimAttempt.attemptId,
        ),
        abandonedClaimAttempt,
      );
      await assertCompletedSeaWorkflow(options, claim, completed, {
        firstGeneration: 2,
        abandonedAttempts: 1,
        completedAttempts: 2,
        eventTypes: [
          'workflow-run-created',
          'workflow-activity-claimed',
          'workflow-activity-abandoned-before-start',
          'workflow-activity-claimed',
          'workflow-activity-started',
          'workflow-activity-succeeded',
          'workflow-activity-claimed',
          'workflow-activity-started',
          'workflow-activity-succeeded',
        ],
      });
    } finally {
      await cleanupWorkflowPause(paused);
      rmSync(claim.caseRoot, { recursive: true, force: true });
    }

    const started = await createRelocatedSeaWorkflowCase(
      options,
      'start-committed',
    );
    try {
      paused = await pauseRelocatedSeaAtWorkflowBoundary(
        options.artifactPath,
        ['wharfie', 'worker'],
        {
          cwd: started.caseRoot,
          env: started.environment,
          installedPackageRoot: options.installedPackageRoot,
          label: 'workflow STARTED committed',
          target: SEA_WORKFLOW_DISPATCH_BREAKPOINT,
          expectedWorkflowDispatches: 0,
        },
      );
      const before = await started.fixture.readRun(started.runId);
      assert.ok(before);
      assert.equal(before.run.version, 3);
      assert.equal(before.workflowCursor.disposition, 'ACTIVITY_RUNNING');
      assert.equal(before.attempts[0].status, 'STARTED');
      assert.deepEqual(
        before.events.map((event) => event.type),
        [
          'workflow-run-created',
          'workflow-activity-claimed',
          'workflow-activity-started',
        ],
      );
      assert.equal(
        existsSync(path.join(started.markerDirectory, '1.json')),
        false,
      );
      await killPausedWorkflowBoundary(paused, options, started);
      paused = undefined;
      const recovery = await runSeaWorkflowRecovery(
        options,
        started,
        'started workflow recovery',
      );
      assert.deepEqual(recovery.value.recovery, {
        action: 'marked-started-uncertain',
        changed: true,
      });
      const blocked = await started.fixture.readRun(started.runId);
      assert.ok(blocked);
      assert.deepEqual(
        inspectSeaWorkflow(options.artifactPath, started).attempts[0]
          .diagnostic,
        {
          schemaVersion: 1,
          category: 'resident-restart-after-start',
          startFrame: 'unknown',
          terminalFrame: 'unknown',
        },
      );
      assert.equal(blocked.run.status, 'BLOCKED');
      assert.equal(blocked.run.version, 4);
      assert.equal(blocked.workflowCursor.disposition, 'ACTIVITY_UNCERTAIN');
      assert.equal(blocked.invocations[0].status, 'UNCERTAIN');
      assert.equal(blocked.attempts[0].status, 'ABANDONED');
      assert.deepEqual(
        blocked.events.map(
          (/** @type {Record<string, any>} */ event) => event.type,
        ),
        [
          'workflow-run-created',
          'workflow-activity-claimed',
          'workflow-activity-started',
          'workflow-activity-became-uncertain',
        ],
      );
      assert.deepEqual(
        await started.fixture.listReadyWork(options.appId, options.revisionId),
        [],
      );
      const previousLifecycle = await started.lifecycle.read();
      const previousGeneration = previousLifecycle?.generation ?? 0;
      const parkedWorker = spawnResidentService(options.artifactPath, {
        cwd: started.caseRoot,
        env: started.environment,
        args: ['wharfie', 'worker'],
      });
      try {
        const parkedReady = await waitForResidentLifecycle(
          started.lifecycle,
          (snapshot) =>
            snapshot?.status === 'READY' &&
            snapshot.generation === previousGeneration + 1,
          parkedWorker,
          'blocked workflow worker READY',
        );
        assert.notEqual(parkedReady.sessionId, previousLifecycle?.sessionId);
        const parkedOwnership = await started.lifecycle.readOwnership();
        assert.equal(parkedOwnership?.ownerKind, 'resident');
        assert.equal(parkedOwnership?.sessionId, parkedReady.sessionId);
        assert.equal(parkedOwnership?.appId, options.appId);
        assert.ok(
          Number.isSafeInteger(parkedOwnership?.generation) &&
            parkedOwnership.generation > 0,
        );
        await delay(250);
        assert.deepEqual(await started.fixture.readRun(started.runId), blocked);
        assert.equal(
          existsSync(path.join(started.markerDirectory, '1.json')),
          false,
        );
        assert.deepEqual(await signalResidentService(parkedWorker, 'SIGTERM'), {
          code: 0,
          signal: null,
        });
        const parkedStopped = await waitForDurableLifecycle(
          started.lifecycle,
          (snapshot) =>
            snapshot?.status === 'STOPPED' &&
            snapshot.generation === parkedReady.generation,
          'blocked workflow worker STOPPED',
        );
        assert.equal(parkedStopped.sessionId, parkedReady.sessionId);
        assert.equal(await started.lifecycle.readOwnership(), null);
      } finally {
        await stopResidentServiceForCleanup(parkedWorker);
      }
    } finally {
      await cleanupWorkflowPause(paused);
      rmSync(started.caseRoot, { recursive: true, force: true });
    }

    const terminal = await createRelocatedSeaWorkflowCase(
      options,
      'terminal-committed',
    );
    try {
      paused = await pauseRelocatedSeaAtWorkflowBoundary(
        options.artifactPath,
        ['wharfie', 'worker'],
        {
          cwd: terminal.caseRoot,
          env: terminal.environment,
          installedPackageRoot: options.installedPackageRoot,
          label: 'workflow terminal committed',
          target: SEA_WORKFLOW_TERMINAL_COMMITTED_BREAKPOINT,
          expectedWorkflowDispatches: 1,
        },
      );
      const firstMarkerText = readFileSync(
        path.join(terminal.markerDirectory, '1.json'),
        'utf8',
      );
      assert.deepEqual(readdirSync(terminal.markerDirectory).sort(), [
        '1.json',
      ]);
      const before = await terminal.fixture.readRun(terminal.runId);
      assert.ok(before);
      assert.equal(before.run.version, 4);
      assert.equal(before.run.status, 'RUNNING');
      assert.equal(before.workflowCursor.disposition, 'ACTIVITY_RUNNABLE');
      assert.equal(before.workflowCursor.stepId, 'second');
      assert.deepEqual(
        before.workflowCursor.outputs.map((output) => ({
          stepId: output.stepId,
          stepIndex: output.stepIndex,
        })),
        [{ stepId: 'first', stepIndex: 0 }],
      );
      assert.deepEqual(
        [...before.invocations]
          .sort(
            (left, right) => left.workflow.stepIndex - right.workflow.stepIndex,
          )
          .map(
            (/** @type {Record<string, any>} */ invocation) =>
              invocation.status,
          ),
        ['COMPLETED', 'RUNNABLE'],
      );
      assert.deepEqual(
        before.attempts.map((attempt) => attempt.status),
        ['COMPLETED'],
      );
      assert.equal(
        readPayloadReachability(terminal.payloadPath, before).orphans.length,
        0,
      );
      await killPausedWorkflowBoundary(paused, options, terminal);
      paused = undefined;
      const completed = await completeSeaWorkflow(
        options,
        terminal,
        'terminal successor workflow',
      );
      assert.equal(
        readFileSync(path.join(terminal.markerDirectory, '1.json'), 'utf8'),
        firstMarkerText,
      );
      await assertCompletedSeaWorkflow(options, terminal, completed);
    } finally {
      await cleanupWorkflowPause(paused);
      rmSync(terminal.caseRoot, { recursive: true, force: true });
    }

    // One auxiliary pre-terminal crash retains an honestly completed authored
    // result for the public recovery/reconciliation response-loss boundaries.
    const response = await createRelocatedSeaWorkflowCase(
      options,
      'operator-response-loss',
    );
    try {
      paused = await pauseRelocatedSeaAtWorkflowBoundary(
        options.artifactPath,
        ['wharfie', 'worker'],
        {
          cwd: response.caseRoot,
          env: response.environment,
          installedPackageRoot: options.installedPackageRoot,
          label: 'workflow terminal evidence returned',
          target: SEA_WORKFLOW_EVIDENCE_RETURNED_BREAKPOINT,
          expectedWorkflowDispatches: 1,
        },
      );
      const markerPath = path.join(response.markerDirectory, '1.json');
      const marker = JSON.parse(readFileSync(markerPath, 'utf8'));
      assert.deepEqual(readdirSync(response.markerDirectory).sort(), [
        '1.json',
      ]);
      const startedBeforeRecovery = await response.fixture.readRun(
        response.runId,
      );
      assert.ok(startedBeforeRecovery);
      assert.equal(startedBeforeRecovery.run.version, 3);
      assert.equal(startedBeforeRecovery.attempts[0].status, 'STARTED');
      await killPausedWorkflowBoundary(paused, options, response);
      paused = undefined;

      const recoveryArgs = [
        'wharfie',
        'recover',
        '--run-id',
        response.runId,
        '--confirm-runner-stopped',
        '--json',
      ];
      paused = await pauseRelocatedSeaAtWorkflowBoundary(
        options.artifactPath,
        recoveryArgs,
        {
          cwd: response.caseRoot,
          env: response.environment,
          installedPackageRoot: options.installedPackageRoot,
          label: 'workflow recovery response returned',
          target: SEA_WORKFLOW_RECOVERY_RETURNED_BREAKPOINT,
          expectedWorkflowDispatches: 0,
        },
      );
      const blocked = await response.fixture.readRun(response.runId);
      assert.ok(blocked);
      assert.equal(blocked.run.version, 4);
      assert.equal(blocked.run.status, 'BLOCKED');
      assert.equal(blocked.workflowCursor.disposition, 'ACTIVITY_UNCERTAIN');
      const retainedAttempt = JSON.parse(JSON.stringify(blocked.attempts[0]));
      await killPausedWorkflowResponse(paused, options, response);
      paused = undefined;
      const recoveryReplay = await runSeaWorkflowRecovery(
        options,
        response,
        'workflow recovery response replay',
      );
      assert.deepEqual(recoveryReplay.value.recovery, {
        action: 'none',
        changed: false,
      });
      assert.deepEqual(await response.fixture.readRun(response.runId), blocked);
      assert.deepEqual(JSON.parse(readFileSync(markerPath, 'utf8')), marker);

      const evidence = await response.fixture.createCompletedWorkflowEvidence(
        response.runId,
        marker.result,
      );
      const evidencePath = path.join(
        response.caseRoot,
        'workflow-evidence.json',
      );
      writeFileSync(evidencePath, `${JSON.stringify(evidence)}\n`, {
        mode: 0o600,
      });
      const reconciliationId = 'sea-workflow-response-loss';
      const reconcileArgs = [
        'wharfie',
        'reconcile',
        '--run-id',
        response.runId,
        '--reconciliation-id',
        reconciliationId,
        '--evidence-file',
        evidencePath,
        '--confirm-runner-stopped',
        '--json',
      ];
      paused = await pauseRelocatedSeaAtWorkflowBoundary(
        options.artifactPath,
        reconcileArgs,
        {
          cwd: response.caseRoot,
          env: response.environment,
          installedPackageRoot: options.installedPackageRoot,
          label: 'workflow reconciliation response returned',
          target: SEA_WORKFLOW_RECONCILIATION_RETURNED_BREAKPOINT,
          expectedWorkflowDispatches: 0,
        },
      );
      const reconciled = await response.fixture.readRun(response.runId);
      assert.ok(reconciled);
      assert.equal(reconciled.run.version, 5);
      assert.equal(reconciled.run.status, 'RUNNING');
      assert.equal(reconciled.workflowCursor.disposition, 'ACTIVITY_RUNNABLE');
      assert.equal(reconciled.workflowCursor.stepId, 'second');
      assert.deepEqual(reconciled.attempts, [retainedAttempt]);
      assert.deepEqual(
        reconciled.events.map(
          (/** @type {Record<string, any>} */ event) => event.type,
        ),
        [
          'workflow-run-created',
          'workflow-activity-claimed',
          'workflow-activity-started',
          'workflow-activity-became-uncertain',
          'workflow-activity-uncertainty-reconciled',
        ],
      );
      assert.deepEqual(
        workflowReadySummary(
          await response.fixture.listReadyWork(
            options.appId,
            options.revisionId,
          ),
        ).map(({ kind, generation, stepId }) => ({ kind, generation, stepId })),
        [{ kind: 'ACTIVITY', generation: 0, stepId: 'second' }],
      );
      assert.equal(
        readPayloadReachability(response.payloadPath, reconciled).orphans
          .length,
        0,
      );
      await killPausedWorkflowResponse(paused, options, response);
      paused = undefined;
      const reconciliationReplay = await runInspectorGuardedSeaJson(
        options.artifactPath,
        reconcileArgs,
        {
          cwd: response.caseRoot,
          env: response.environment,
          installedPackageRoot: options.installedPackageRoot,
          label: 'workflow reconciliation response replay',
          forbiddenTargets: [
            {
              name: 'workflow-activity-dispatch',
              target: SEA_WORKFLOW_DISPATCH_BREAKPOINT,
            },
            {
              name: 'manual-activity-dispatch',
              target: SEA_ACTIVITY_DISPATCH_BREAKPOINT,
            },
            {
              name: 'developer-cli-dispatch',
              target: SEA_APP_CLI_DISPATCH_BREAKPOINT,
            },
          ],
        },
      );
      assert.deepEqual(reconciliationReplay.value.reconciliation, {
        reconciliationId,
        changed: false,
      });
      assert.deepEqual(
        await response.fixture.readRun(response.runId),
        reconciled,
      );
      for (const privateValue of [
        response.secret,
        response.callerSecret,
        response.markerDirectory,
        retainedAttempt.fencingToken,
        marker.result.value,
      ]) {
        assert.equal(
          reconciliationReplay.serialized.includes(privateValue),
          false,
        );
      }
      const completed = await completeSeaWorkflow(
        options,
        response,
        'reconciled workflow successor',
      );
      assert.deepEqual(JSON.parse(readFileSync(markerPath, 'utf8')), marker);
      assert.deepEqual(
        completed.attempts.find(
          (/** @type {Record<string, any>} */ attempt) =>
            attempt.attemptId === retainedAttempt.attemptId,
        ),
        retainedAttempt,
      );
      await assertCompletedSeaWorkflow(options, response, completed, {
        abandonedAttempts: 1,
        completedAttempts: 1,
        eventTypes: [
          'workflow-run-created',
          'workflow-activity-claimed',
          'workflow-activity-started',
          'workflow-activity-became-uncertain',
          'workflow-activity-uncertainty-reconciled',
          'workflow-activity-claimed',
          'workflow-activity-started',
          'workflow-activity-succeeded',
        ],
      });
    } finally {
      await cleanupWorkflowPause(paused);
      rmSync(response.caseRoot, { recursive: true, force: true });
    }
  } finally {
    rmSync(options.root, { recursive: true, force: true });
  }
}

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { runCommand } from '../../package-verification.js';
import {
  seaCoordinatorHandoff,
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
  parseFinalJsonLine,
  parseFirstJsonLine,
  workflowReadySummary,
} from './workflow-evidence.js';

const SEA_TIMER_SIGNAL_WORKFLOW_ID = 'portable-timer-signal';

/**
 * Prove that a moved SEA persists one timer decision across resident death,
 * consumes only its current signal wait, and resumes the exact next activity.
 * The clean environment deliberately exposes no Node executable on PATH.
 * @param {{artifactPath: string, appId: string, cleanEnvironment: Record<string, string>, installedPackageRoot: string, revisionId: string, root: string}} options - Packaged workflow inputs.
 * @returns {Promise<void>} - Resolves after exact replay and cleanup checks.
 */
export async function verifyRelocatedSeaTimerSignalWorkflow(options) {
  rmSync(options.root, { recursive: true, force: true });
  mkdirSync(options.root, { recursive: true, mode: 0o700 });
  const {
    dataRoot,
    controlPath,
    payloadPath,
    sessionPath,
    applicationStatePath,
    tableName,
  } = createVerifierPackagedStorageLayout({
    appId: options.appId,
    root: options.root,
  });
  const markerDirectory = path.join(options.root, 'workflow-markers');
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
  const idempotencyKey = 'sea-timer-signal-workflow';
  const runId = fixture.createWorkflowRunId(options.appId, idempotencyKey);
  const secret = `private-timer-signal-${randomUUID()}`;
  const input = { ordinal: 1, markerDirectory, secret };
  const startText = runCommand(
    options.artifactPath,
    [
      'wharfie',
      'start',
      '--workflow',
      SEA_TIMER_SIGNAL_WORKFLOW_ID,
      '--idempotency-key',
      idempotencyKey,
      '--input',
      JSON.stringify(input),
      '--json',
    ],
    { cwd: options.root, capture: true, env: environment },
  ).stdout.trim();
  assert.deepEqual(parseFinalJsonLine(startText), {
    schemaVersion: 1,
    kind: 'wharfie.execution-ledger.workflow-start',
    appId: options.appId,
    runId,
    revisionId: options.revisionId,
    workflowId: SEA_TIMER_SIGNAL_WORKFLOW_ID,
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
  for (const privateValue of [secret, markerDirectory]) {
    assert.equal(startText.includes(privateValue), false);
  }

  /** @type {ReturnType<typeof spawnResidentService> | undefined} */
  let firstService;
  /** @type {ReturnType<typeof spawnResidentService> | undefined} */
  let secondService;
  /** @type {string | undefined} */
  let staleEndpoint;
  try {
    firstService = spawnResidentService(options.artifactPath, {
      cwd: options.root,
      env: environment,
      args: ['wharfie', 'worker'],
    });
    const firstReady = await waitForResidentLifecycle(
      lifecycle,
      (snapshot) => snapshot?.status === 'READY' && snapshot.generation === 1,
      firstService,
      'timer workflow resident READY generation 1',
    );
    const observedWaitingTimerRun = await waitForDurableRun(
      { read: async () => await fixture.readRun(runId) },
      (snapshot) => snapshot?.workflowCursor?.disposition === 'TIMER_WAITING',
      firstService,
      'persisted TIMER_WAITING',
    );
    // Kill as soon as the durable wait is observed. Assertions and read-only
    // fixture queries below can then take arbitrarily long without racing the
    // live resident against the five-second timer deadline.
    const firstExit = await signalResidentService(firstService, 'SIGKILL');
    assert.deepEqual(firstExit, {
      code: null,
      signal: 'SIGKILL',
    });
    firstService = undefined;
    const waitingTimerRun = await fixture.readRun(runId);
    assert.deepEqual(waitingTimerRun, observedWaitingTimerRun);
    assert.ok(waitingTimerRun);
    assert.equal(waitingTimerRun.run.status, 'RUNNING');
    assert.equal(waitingTimerRun.timers.length, 1);
    const waitingTimer = waitingTimerRun.timers[0];
    assert.equal(waitingTimer.status, 'WAITING');
    assert.equal(waitingTimer.stepId, 'pause');
    assert.equal(waitingTimer.stepIndex, 1);
    assert.equal(waitingTimer.dueAt - waitingTimer.scheduledAt, 5_000);
    assert.equal(waitingTimerRun.workflowCursor.timerId, waitingTimer.timerId);
    const futureReady = await fixture.listReadyWork(
      options.appId,
      options.revisionId,
      Number.MAX_SAFE_INTEGER,
    );
    assert.deepEqual(workflowReadySummary(futureReady), [
      {
        kind: 'TIMER',
        runId,
        cursorVersion: waitingTimerRun.workflowCursor.version,
        stepId: 'pause',
        stepIndex: 1,
        timerId: waitingTimer.timerId,
      },
    ]);
    assert.equal(futureReady[0].availableAt, waitingTimer.dueAt);
    const firstOwnership = await lifecycle.readOwnership();
    assert.equal(firstOwnership?.ownerKind, 'resident');
    assert.equal(firstOwnership?.appId, options.appId);
    assert.equal(firstOwnership?.generation, firstReady.generation);
    assert.equal(firstOwnership?.sessionId, firstReady.sessionId);
    staleEndpoint = lifecycle.getSessionEndpoint(
      firstReady.sessionId,
      sessionPath,
    );
    assert.equal(existsSync(staleEndpoint), true);
    seaCoordinatorHandoff.afterSigkill({
      artifactPath: options.artifactPath,
      appId: options.appId,
      cwd: options.root,
      env: environment,
      label: 'timer workflow killed-owner handoff',
      exit: firstExit,
      ownership: firstOwnership,
    });
    secondService = spawnResidentService(options.artifactPath, {
      cwd: options.root,
      env: environment,
      args: ['wharfie', 'worker'],
    });
    const secondReady = await waitForResidentLifecycle(
      lifecycle,
      (snapshot) =>
        snapshot?.status === 'READY' &&
        snapshot.generation === firstReady.generation + 1,
      secondService,
      'timer workflow resident READY generation 2',
    );
    assert.notEqual(secondReady.sessionId, firstReady.sessionId);
    const waitingSignalRun = await waitForDurableRun(
      { read: async () => await fixture.readRun(runId) },
      (snapshot) => snapshot?.workflowCursor?.disposition === 'SIGNAL_WAITING',
      secondService,
      'persisted SIGNAL_WAITING after timer fire',
    );
    assert.equal(waitingSignalRun.run.status, 'RUNNING');
    assert.equal(waitingSignalRun.timers.length, 1);
    const firedTimer = waitingSignalRun.timers[0];
    assert.equal(firedTimer.timerId, waitingTimer.timerId);
    assert.equal(firedTimer.status, 'FIRED');
    assert.equal(firedTimer.scheduledAt, waitingTimer.scheduledAt);
    assert.equal(firedTimer.dueAt, waitingTimer.dueAt);
    assert.ok(firedTimer.firedAt >= waitingTimer.dueAt);
    assert.equal(waitingSignalRun.signalWaits.length, 1);
    const waitingSignal = waitingSignalRun.signalWaits[0];
    assert.equal(waitingSignal.status, 'WAITING');
    assert.equal(waitingSignal.signalId, 'continue');
    assert.equal(
      waitingSignalRun.workflowCursor.signalWaitId,
      waitingSignal.signalWaitId,
    );
    assert.deepEqual(
      JSON.parse(
        JSON.stringify(
          await fixture.readExecutionPayload(firedTimer.outputRef),
        ),
      ),
      {
        schemaVersion: 1,
        kind: 'workflowOutput',
        value: {
          scheduledAt: firedTimer.scheduledAt,
          dueAt: firedTimer.dueAt,
          firedAt: firedTimer.firedAt,
        },
      },
    );

    const deliveryId = 'sea-timer-signal-delivery';
    const signalPayload = {
      ordinal: 2,
      markerDirectory,
      secret,
      value: 'continue-after-durable-wait',
    };
    const signalArgs = [
      'wharfie',
      'signal',
      '--run-id',
      runId,
      '--signal',
      'continue',
      '--delivery-id',
      deliveryId,
      '--payload',
      JSON.stringify(signalPayload),
      '--json',
    ];
    const acceptedText = runCommand(options.artifactPath, signalArgs, {
      cwd: options.root,
      capture: true,
      env: environment,
    }).stdout.trim();
    const accepted = parseFirstJsonLine(acceptedText);
    assert.deepEqual(accepted, {
      schemaVersion: 1,
      kind: 'wharfie.execution-ledger.signal',
      runId,
      signalId: 'continue',
      deliveryId,
      outcome: 'accepted',
      reused: false,
      runStatus: 'RUNNING',
      cursor: {
        disposition: 'ACTIVITY_RUNNABLE',
        stepId: 'second',
        stepIndex: 3,
      },
      nextActivation: { kind: 'activity' },
    });
    for (const privateValue of [secret, markerDirectory, signalPayload.value]) {
      assert.equal(acceptedText.includes(privateValue), false);
    }
    const completed = await waitForDurableRun(
      { read: async () => await fixture.readRun(runId) },
      (snapshot) =>
        snapshot?.run?.status === 'COMPLETED' &&
        snapshot.workflowCursor?.disposition === 'COMPLETED',
      secondService,
      'completed timer/signal workflow',
    );
    assert.deepEqual(await signalResidentService(secondService, 'SIGTERM'), {
      code: 0,
      signal: null,
    });
    secondService = undefined;
    const stopped = await waitForDurableLifecycle(
      lifecycle,
      (snapshot) =>
        snapshot?.status === 'STOPPED' &&
        snapshot.generation === secondReady.generation,
      'timer workflow resident STOPPED generation 2',
    );
    assert.equal(stopped.sessionId, secondReady.sessionId);
    assert.equal(await lifecycle.readOwnership(), null);
    assert.equal(existsSync(staleEndpoint), true);

    assert.equal(completed.run.version, 9);
    assert.equal(completed.run.lastSequence, 9);
    assert.deepEqual(
      completed.events.map(
        (/** @type {Record<string, any>} */ event) => event.type,
      ),
      [
        'workflow-run-created',
        'workflow-activity-claimed',
        'workflow-activity-started',
        'workflow-activity-succeeded',
        'workflow-timer-fired',
        'workflow-signal-accepted',
        'workflow-activity-claimed',
        'workflow-activity-started',
        'workflow-activity-succeeded',
      ],
    );
    assert.deepEqual(
      completed.workflowCursor.outputs.map(
        (/** @type {Record<string, any>} */ output) => ({
          stepId: output.stepId,
          stepIndex: output.stepIndex,
        }),
      ),
      [
        { stepId: 'first', stepIndex: 0 },
        { stepId: 'pause', stepIndex: 1 },
        { stepId: 'continue', stepIndex: 2 },
        { stepId: 'second', stepIndex: 3 },
      ],
    );
    assert.deepEqual(
      [...completed.invocations]
        .sort(
          (/** @type {Record<string, any>} */ left, right) =>
            left.workflow.stepIndex - right.workflow.stepIndex,
        )
        .map((/** @type {Record<string, any>} */ invocation) => ({
          stepId: invocation.workflow.stepId,
          status: invocation.status,
        })),
      [
        { stepId: 'first', status: 'COMPLETED' },
        { stepId: 'second', status: 'COMPLETED' },
      ],
    );
    assert.deepEqual(
      completed.attempts.map(
        (/** @type {Record<string, any>} */ attempt) => attempt.status,
      ),
      ['COMPLETED', 'COMPLETED'],
    );
    assert.equal(completed.timers[0].status, 'FIRED');
    assert.equal(completed.signalWaits[0].status, 'CONSUMED');
    assert.deepEqual(
      completed.signalDeliveries.map(
        (/** @type {Record<string, any>} */ delivery) => ({
          deliveryId: delivery.deliveryId,
          signalId: delivery.signalId,
          status: delivery.status,
        }),
      ),
      [{ deliveryId, signalId: 'continue', status: 'ACCEPTED' }],
    );
    const signalBinding = completed.workflowCursor.outputs.find(
      (/** @type {Record<string, any>} */ output) =>
        output.stepId === 'continue',
    );
    assert.ok(signalBinding);
    assert.equal(
      (await fixture.readExecutionPayload(signalBinding.outputRef)).value.value,
      signalPayload.value,
    );
    assert.deepEqual(
      await fixture.listReadyWork(options.appId, options.revisionId),
      [],
    );
    assert.equal(
      readPayloadReachability(payloadPath, completed).orphans.length,
      0,
    );
    assert.deepEqual(readdirSync(markerDirectory).sort(), ['1.json', '2.json']);

    const beforeReplay = JSON.parse(JSON.stringify(completed));
    const replayText = runCommand(options.artifactPath, signalArgs, {
      cwd: options.root,
      capture: true,
      env: environment,
    }).stdout.trim();
    assert.deepEqual(parseFirstJsonLine(replayText), {
      ...accepted,
      reused: true,
    });
    assert.deepEqual(await fixture.readRun(runId), beforeReplay);
    for (const privateValue of [secret, markerDirectory, signalPayload.value]) {
      assert.equal(replayText.includes(privateValue), false);
    }
    const inspectionText = runCommand(
      options.artifactPath,
      ['wharfie', 'inspect', '--run-id', runId, '--json'],
      { cwd: options.root, capture: true, env: environment },
    ).stdout.trim();
    const inspection = JSON.parse(inspectionText);
    assert.equal(inspection.run.runId, runId);
    for (const privateValue of [secret, markerDirectory, signalPayload.value]) {
      assert.equal(inspectionText.includes(privateValue), false);
    }
  } finally {
    await Promise.all([
      stopResidentServiceForCleanup(firstService),
      stopResidentServiceForCleanup(secondService),
    ]);
    if (staleEndpoint) rmSync(staleEndpoint, { force: true });
    rmSync(options.root, { recursive: true, force: true });
  }
}

import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  createPackageTarball,
  NPM_COMMAND,
  readJson,
  REPO_ROOT,
  runCommand,
} from './package-verification.js';
import {
  parsePackageSeaReceipt,
  verifierChildStatuses,
  verifyPackageSeaArtifactHandoff,
} from './package-sea-verification.js';
import { createPackageSeaScheduleRestartProof } from './package-sea-schedule-restart-proof.js';
import {
  attachSeaInspector,
  spawnInspectorPausedProcess,
} from './sea-inspector.js';
import {
  SEA_ACTIVITY_DISPATCH_BREAKPOINT,
  SEA_APP_CLI_DISPATCH_BREAKPOINT,
  SEA_CRASH_ADAPTER_BREAKPOINT,
  SEA_CRASH_CASES,
  SEA_CRASH_DESTINATION_TRANSACTION_BREAKPOINT,
  SEA_CRASH_DESTINATION_WRITE_BREAKPOINT,
  SEA_CRASH_EFFECT_ID,
  SEA_EFFECT_RECONCILIATION_CRASH_CASES,
  SEA_EFFECT_RESOLUTION_WRITE_BREAKPOINT,
  SEA_MIXED_SETTLEMENT_CRASH_CASES,
  SEA_SUCCESSOR_CRASH_CASES,
  SEA_WORKFLOW_CLAIMED_BREAKPOINT,
  SEA_WORKFLOW_DISPATCH_BREAKPOINT,
  SEA_WORKFLOW_EVIDENCE_RETURNED_BREAKPOINT,
  SEA_WORKFLOW_RECONCILIATION_RETURNED_BREAKPOINT,
  SEA_WORKFLOW_RECOVERY_RETURNED_BREAKPOINT,
  SEA_WORKFLOW_TERMINAL_COMMITTED_BREAKPOINT,
} from './packaging/sea/breakpoints.js';
import {
  getCommandFailure,
  retainFailureDiagnostic,
} from './validation-failure.js';
import {
  CRASH_RECOVERY_TIMEOUT_MS,
  CRASH_RECOVERY_POLL_INTERVAL_MS,
  seaCoordinatorHandoff,
  delay,
  spawnResidentService,
  residentServiceError,
  signalResidentService,
  waitForPausedStdoutByte,
  stopResidentServiceForCleanup,
  waitForDurableLifecycle,
  waitForDurableRun,
  waitForResidentLifecycle,
  waitForResidentControlVolume,
} from './packaging/sea/children.js';
import {
  SEA_STOPPED_ATTEMPT_DIAGNOSTIC,
  seededManagedEffectEventTypes,
  assertManagedEffectBatchInspectionView,
  assertManagedEffectBatchRecoveryView,
  assertSettledManagedEffectBatchRun,
  readManagedEffectBatchDestinations,
  readManagedEffectBatchDeliveries,
  terminalDeliveryAuthority,
} from './packaging/sea/effect-evidence.js';
import {
  SEA_WORKFLOW_ACTIVITY_ID,
  parseFinalJsonLine,
  parseFirstJsonLine,
  workflowReadySummary,
} from './packaging/sea/workflow-evidence.js';
import {
  createVerifierPackagedStorageLayout,
  observerControlReads,
  assertApplicationStateResidual,
  createInstalledLedgerLifecycleObserver,
  createInstalledScheduleControlObserver,
} from './packaging/sea/installed-store.js';
import { createInstalledExecutionLedgerFixture } from './packaging/sea/installed-ledger.js';
import {
  assertUncertainManagedEffectReconciliationRun,
  assertManagedEffectReconciliationView,
  assertManagedEffectReconciliationPayload,
} from './packaging/sea/reconciliation-evidence.js';
import {
  readPayloadReachability,
  readPayloadStorageSnapshot,
  readPayloadStorageSnapshotForRuns,
  readSeaPhysicalPayload,
} from './packaging/sea/payloads.js';
import {
  bindInstalledBreakpointSource,
  resumeToSeaCrashBoundary,
  resumeToSeaSuccessorCrashBoundary,
  pauseRelocatedSeaAtWorkflowBoundary,
  runInspectorGuardedSeaJson,
} from './packaging/sea/inspector.js';

// Allow the bundle's full 60-second loading limit before the run settles.
const BUNDLE_LOAD_FAILURE_TIMEOUT_MS = 120_000;

const SEA_SCHEDULE_PROOF_TIMEOUT_MS = 180_000;

const SEA_SCHEDULE_PROOF_MINIMUM_START_LEAD_MS = 45_000;

const SEA_SCHEDULE_PROOF_RESTART_GUARD_MS = 10_000;

const CRASH_RECOVERY_MIN_RESPONSE_BYTES = 512 * 1024;

const CRASH_RECOVERY_TERMINAL_PADDING_EFFECTS = 20;

const SEA_WORKFLOW_ID = 'portable-linear';

const SEA_TIMER_SIGNAL_WORKFLOW_ID = 'portable-timer-signal';

const SEA_SCHEDULE_WORKFLOW_ID = 'portable-scheduled';

const SEA_SCHEDULE_ID = 'portable-schedule';

const SEA_SCHEDULE_MARKER_DIRECTORY = 'scheduled-workflow-markers';

const SEA_SCHEDULE_PROOF_CRON =
  '0,2,4,6,8,10,12,14,16,18,20,22,24,26,28,30,32,34,36,38,40,42,44,46,48,50,52,54,56,58 * * * *';

const SEA_MIXED_SETTLEMENT_EFFECT_SPECS = Object.freeze([
  {
    effectId: '01-pending',
    state: /** @type {const} */ ('PENDING'),
  },
  {
    effectId: '02-receipt',
    state: /** @type {const} */ ('STARTED_RECEIPT'),
  },
  {
    effectId: '03-absent',
    state: /** @type {const} */ ('STARTED_ABSENT'),
  },
  {
    effectId: '04-terminal',
    state: /** @type {const} */ ('TERMINAL'),
  },
]);

const SEA_EFFECT_RECONCILIATION_SPECS = Object.freeze([
  {
    effectId: '01-late-receipt',
    state: /** @type {const} */ ('STARTED_ABSENT'),
  },
  {
    effectId: '02-resolution-before-ledger',
    state: /** @type {const} */ ('STARTED_ABSENT'),
  },
  {
    effectId: '03-payload-before-ledger',
    state: /** @type {const} */ ('STARTED_ABSENT'),
  },
  {
    effectId: '04-ledger-before-response',
    state: /** @type {const} */ ('STARTED_ABSENT'),
  },
]);

const SEA_SUCCESSOR_SOURCE_EFFECT_ID = 'successor-source-effect';

/**
 * Return the next exact even UTC minute used by the schedule proof's
 * deliberately sparse canonical cron expression.
 * @param {number} observedAt - Current wall-clock timestamp.
 * @returns {number} - Next matching minute boundary.
 */
function nextSeaScheduleProofMinute(observedAt) {
  const minuteMs = 60_000;
  let minute = Math.floor(observedAt / minuteMs) + 1;
  if (minute % 2 !== 0) minute += 1;
  return minute * minuteMs;
}

/**
 * Avoid starting native packaging proof work too close to its selected due
 * minute. If necessary, cross the imminent boundary before selecting the next
 * occurrence; the resulting wait remains below one minute.
 * @returns {Promise<number>} - Due minute with enough resident-start lead.
 */
async function selectSeaScheduleProofMinute() {
  let observedAt = Date.now();
  let scheduledAt = nextSeaScheduleProofMinute(observedAt);
  if (scheduledAt - observedAt < SEA_SCHEDULE_PROOF_MINIMUM_START_LEAD_MS) {
    await delay(scheduledAt - observedAt + 1_000);
    observedAt = Date.now();
    scheduledAt = nextSeaScheduleProofMinute(observedAt);
  }
  assert.ok(
    scheduledAt - observedAt >= SEA_SCHEDULE_PROOF_MINIMUM_START_LEAD_MS,
    'SEA schedule proof could not reserve enough resident-start lead time',
  );
  return scheduledAt;
}

/**
 * Prove one sibling's effect/request/attempt authority is unchanged while the
 * enclosing run and invocation legitimately advance for another effect.
 * @param {Record<string, any>} before - Delivery before aggregate advance.
 * @param {Record<string, any>} after - Delivery after aggregate advance.
 * @param {string} label - Assertion context.
 * @returns {void}
 */
function assertManagedEffectSiblingDeliveryStable(before, after, label) {
  assert.ok(before, `${label} has no prior delivery`);
  assert.ok(after, `${label} has no current delivery`);
  const beforeStable = { ...before };
  const afterStable = { ...after };
  delete beforeStable.run;
  delete beforeStable.invocation;
  delete afterStable.run;
  delete afterStable.invocation;
  assert.deepEqual(afterStable, beforeStable, label);
}

/**
 * Assert recovered delivery authority while preserving request and preterminal
 * sibling evidence exactly.
 * @param {{readExecutionPayload: (reference: Record<string, any>) => Promise<any>}} ledgerFixture - Installed fixture reader.
 * @param {{effects: {effectId: string}[]}} batch - Seeded batch.
 * @param {Record<string, Record<string, any> | null>} before - Seeded deliveries.
 * @param {Record<string, Record<string, any> | null>} after - Settled deliveries.
 * @param {string} recoveredOutcomeKey - Exact newly published payload key.
 * @returns {Promise<void>} - Resolves after delivery evidence verifies.
 */
async function assertSettledManagedEffectBatchDeliveries(
  ledgerFixture,
  batch,
  before,
  after,
  recoveredOutcomeKey,
) {
  for (const effect of batch.effects) {
    assert.ok(before[effect.effectId]);
    assert.ok(after[effect.effectId]);
    assert.deepEqual(
      after[effect.effectId].request,
      before[effect.effectId].request,
      `settlement rewrote request ${effect.effectId}`,
    );
  }

  for (const effectId of ['01-pending', '03-absent']) {
    const delivery = after[effectId];
    assert.equal(
      delivery.effect.status,
      effectId === '01-pending' ? 'CANCELLED' : 'UNCERTAIN',
    );
    assert.equal(delivery.outcome, undefined);
    assert.equal(delivery.resultFrame, undefined);
    assert.equal(
      Object.prototype.hasOwnProperty.call(delivery.effect, 'outcomeRef'),
      false,
    );
  }

  const recovered = after['02-receipt'];
  assert.equal(recovered.effect.status, 'COMPLETED');
  assert.equal(recovered.effect.outcomeRef.storage.key, recoveredOutcomeKey);
  assert.equal(recovered.outcome.ok, true);
  assert.equal(
    recovered.outcome.destinationEffectId,
    recovered.effect.destinationEffectId,
  );
  assert.equal(
    recovered.outcome.evidence.destinationEffectId,
    recovered.effect.destinationEffectId,
  );
  assert.deepEqual(recovered.resultFrame.result, { inserted: true });
  assert.deepEqual(
    JSON.parse(
      JSON.stringify(
        await ledgerFixture.readExecutionPayload(recovered.effect.outcomeRef),
      ),
    ),
    JSON.parse(JSON.stringify(recovered.outcome)),
  );

  assert.deepEqual(
    terminalDeliveryAuthority(after['04-terminal']),
    terminalDeliveryAuthority(before['04-terminal']),
    'settlement rewrote existing terminal delivery authority',
  );
}

/**
 * @param {number} runVersion - Durable run version before recovery.
 * @returns {string[]} - Exact crash-run event vocabulary.
 */
function seaCrashEventTypes(runVersion) {
  const types = ['manual-run-created', 'attempt-claimed', 'attempt-started'];
  if (runVersion >= 4) types.push('effect-requested');
  if (runVersion >= 5) types.push('effect-started');
  if (runVersion >= 6) types.push('effect-completed');
  return types;
}

/**
 * Assert the redacted packaged recovery response for one crash case.
 * @param {string} serialized - Exact response bytes without trailing newline.
 * @param {Record<string, any>} view - Parsed recovery response.
 * @param {Record<string, any>} scenario - Crash case.
 * @param {{runId: string, effectVersion: number | null, actor: Record<string, any>, secrets: string[]}} expected - Public truth.
 * @returns {void}
 */
function assertSeaCrashRecoveryView(serialized, view, scenario, expected) {
  assert.equal(view.schemaVersion, 8);
  assert.equal(view.kind, 'wharfie.execution-ledger.recovery');
  assert.deepEqual(view.integrity, { verified: true });
  assert.equal(view.run.runId, expected.runId);
  assert.equal(view.run.status, 'BLOCKED');
  assert.equal(view.invocations.length, 1);
  assert.equal(view.invocations[0].status, 'UNCERTAIN');
  assert.equal(view.attempts.length, 1);
  assert.equal(view.attempts[0].status, 'ABANDONED');
  assert.deepEqual(view.attempts[0].diagnostic, SEA_STOPPED_ATTEMPT_DIAGNOSTIC);
  const expectedRecovery = {
    action: scenario.recoveryAction,
    changed: true,
    ...(scenario.managedAction
      ? {
          managedEffects: [
            {
              effectId: SEA_CRASH_EFFECT_ID,
              action: scenario.managedAction,
              status: scenario.effectAfter,
            },
          ],
        }
      : {}),
  };
  assert.deepEqual(view.recovery, expectedRecovery);
  assert.equal(view.effects.length, scenario.effectAfter === null ? 0 : 1);
  if (scenario.effectAfter !== null) {
    assert.equal(view.effects[0].effectId, SEA_CRASH_EFFECT_ID);
    assert.equal(view.effects[0].status, scenario.effectAfter);
    assert.equal(view.effects[0].version, expected.effectVersion);
  }
  assert.deepEqual(
    view.history.map((/** @type {Record<string, any>} */ event) => event.type),
    [...seaCrashEventTypes(scenario.runVersion), 'attempt-became-uncertain'],
  );
  assert.deepEqual(view.history.at(-1)?.actor, expected.actor);
  for (const secret of expected.secrets) {
    assert.equal(
      serialized.includes(secret),
      false,
      `${scenario.label} recovery disclosed ${secret}`,
    );
  }
}

/**
 * Assert one raw run at the exact paused pre-kill boundary.
 * @param {Record<string, any>} run - Verified rebuilt run.
 * @param {Record<string, any>} scenario - Crash case.
 * @param {{runId: string, revisionId: string, destinationEffectId: string}} expected - Durable identities.
 * @returns {void}
 */
function assertSeaCrashRunBeforeRecovery(run, scenario, expected) {
  assert.equal(run.run.runId, expected.runId);
  assert.equal(run.run.revisionId, expected.revisionId);
  assert.equal(run.run.status, 'RUNNING');
  assert.equal(run.run.version, scenario.runVersion);
  assert.equal(run.invocations.length, 1);
  assert.equal(run.invocations[0].status, 'RUNNING');
  assert.equal(run.attempts.length, 1);
  assert.equal(run.attempts[0].status, 'STARTED');
  assert.equal(run.attempts[0].generation, 1);
  assert.deepEqual(
    run.events.map((/** @type {Record<string, any>} */ event) => event.type),
    seaCrashEventTypes(scenario.runVersion),
  );
  const packagedActor = {
    kind: 'packaged-operator',
    id: expected.revisionId,
  };
  assert.deepEqual(
    run.events.map((/** @type {Record<string, any>} */ event) => event.actor),
    [
      packagedActor,
      packagedActor,
      packagedActor,
      ...Array.from({ length: scenario.runVersion - 3 }, () => ({
        kind: 'runtime',
        id: 'managed-effect',
      })),
    ],
  );
  assert.equal(run.effects.length, scenario.effectBefore === null ? 0 : 1);
  if (scenario.effectBefore !== null) {
    assert.equal(run.effects[0].effectId, SEA_CRASH_EFFECT_ID);
    assert.equal(run.effects[0].status, scenario.effectBefore);
    assert.equal(run.effects[0].version, scenario.effectVersionBefore);
    assert.equal(
      run.effects[0].destinationEffectId,
      expected.destinationEffectId,
    );
  }
}

/**
 * Assert raw post-recovery state and the one compound closure event.
 * @param {Record<string, any>} before - Paused pre-kill run.
 * @param {Record<string, any>} after - Recovered run.
 * @param {Record<string, any>} scenario - Crash case.
 * @param {Record<string, any>} actor - Expected packaged recovery actor.
 * @returns {void}
 */
function assertSeaCrashRunAfterRecovery(before, after, scenario, actor) {
  assert.equal(after.run.status, 'BLOCKED');
  assert.equal(after.run.version, before.run.version + 1);
  assert.equal(after.invocations[0].status, 'UNCERTAIN');
  assert.equal(after.attempts[0].status, 'ABANDONED');
  assert.equal(after.effects.length, scenario.effectAfter === null ? 0 : 1);
  if (scenario.effectAfter !== null) {
    assert.equal(after.effects[0].effectId, SEA_CRASH_EFFECT_ID);
    assert.equal(after.effects[0].status, scenario.effectAfter);
    assert.equal(after.effects[0].version, scenario.effectVersionAfter);
  }
  assert.equal(after.events.length, before.events.length + 1);
  const closure = after.events.at(-1);
  assert.equal(closure.type, 'attempt-became-uncertain');
  assert.deepEqual(closure.actor, actor);
  assert.deepEqual(
    closure.payload.effects.map(
      (/** @type {Record<string, any>} */ effect) => ({
        effectId: effect.effectId,
        status: effect.status,
      }),
    ),
    scenario.eventEffects,
  );
}

/**
 * Exercise every managed-effect persistence boundary through the relocated
 * SEA, real SIGKILL, packaged recovery, and packaged recovery replay.
 * @param {{artifactPath: string, appId: string, cleanEnvironment: Record<string, string>, installedPackageRoot: string, revisionId: string, root: string}} options - Matrix inputs.
 * @returns {Promise<void>} - Resolves after all crash cases recover exactly.
 */
async function verifyRelocatedSeaCrashMatrix(options) {
  const recoveryActor = {
    kind: 'packaged-operator',
    id: options.revisionId,
  };
  for (const scenario of SEA_CRASH_CASES) {
    const caseRoot = path.join(options.root, scenario.boundary);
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
    const markerPath = path.join(caseRoot, 'user-continuation.json');
    mkdirSync(caseRoot, { recursive: true, mode: 0o700 });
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
    const nonce = randomUUID();
    const idempotencyKey = `sea-crash-${scenario.boundary}`;
    const runId = fixture.createRunId(options.appId, idempotencyKey);
    const destinationEffectId = fixture.createDestinationEffectId(
      options.appId,
      runId,
      SEA_CRASH_EFFECT_ID,
    );
    const logicalKey = `sea-crash-key-${scenario.boundary}`;
    const inputValue = {
      boundary: scenario.boundary,
      nonce,
      guarantee: 'destination-atomic-effect-id',
    };
    const callerRequestId = `sea-crash-request-${scenario.boundary}`;
    const input = {
      key: logicalKey,
      value: inputValue,
      crash: {
        continuationMarkerPath: markerPath,
        nonce,
        pauseAfterEffect: true,
      },
    };
    const runArgs = [
      'wharfie',
      'activity',
      'run',
      '--activity',
      'persist-once',
      '--idempotency-key',
      idempotencyKey,
      '--input',
      JSON.stringify(input),
      '--caller-metadata',
      JSON.stringify({
        requestId: callerRequestId,
        boundary: scenario.boundary,
      }),
      '--json',
    ];
    const recoveryArgs = [
      'wharfie',
      'recover',
      '--run-id',
      runId,
      '--confirm-runner-stopped',
      '--json',
    ];
    /** @type {ReturnType<typeof spawnInspectorPausedProcess> | undefined} */
    let service;
    /** @type {Record<string, any> | undefined} */
    let inspector;
    /** @type {string | undefined} */
    let staleEndpoint;
    try {
      service = spawnInspectorPausedProcess(options.artifactPath, runArgs, {
        cwd: caseRoot,
        env: environment,
        timeoutMs: CRASH_RECOVERY_TIMEOUT_MS,
      });
      inspector = await attachSeaInspector(service, {
        timeoutMs: CRASH_RECOVERY_TIMEOUT_MS,
      });
      const adapterBreakpoint = await inspector.setSourceBreakpoint(
        'destination-adapter-entry',
        bindInstalledBreakpointSource(
          options.installedPackageRoot,
          SEA_CRASH_ADAPTER_BREAKPOINT,
        ),
      );
      const targetBreakpoint = scenario.breakpoint
        ? await inspector.setSourceBreakpoint(
            scenario.boundary,
            bindInstalledBreakpointSource(
              options.installedPackageRoot,
              scenario.breakpoint,
            ),
          )
        : null;
      const boundaryEvidence = await resumeToSeaCrashBoundary(
        inspector,
        service,
        scenario,
        adapterBreakpoint,
        targetBreakpoint,
        markerPath,
      );
      assert.equal(boundaryEvidence.adapterEntries, scenario.adapterEntries);
      if (scenario.breakpoint) {
        assert.equal(boundaryEvidence.marker, null);
        assert.equal(
          existsSync(markerPath),
          false,
          `${scenario.label} allowed authored user continuation before SIGKILL`,
        );
      } else {
        assert.deepEqual(boundaryEvidence.marker, {
          kind: 'packaged-activity-continuation',
          nonce,
          executable: realpathSync(options.artifactPath),
          effect: { inserted: true },
        });
      }

      const runBefore = await fixture.readRun(runId);
      assert.ok(runBefore, `${scenario.label} retained no durable run`);
      assertSeaCrashRunBeforeRecovery(runBefore, scenario, {
        runId,
        revisionId: options.revisionId,
        destinationEffectId,
      });
      const deliveryBefore = await fixture.readManagedEffectDelivery(
        runId,
        SEA_CRASH_EFFECT_ID,
      );
      if (scenario.effectBefore === null) {
        assert.equal(deliveryBefore, null);
      } else {
        assert.equal(deliveryBefore?.effect.status, scenario.effectBefore);
        assert.equal(deliveryBefore?.request.input.key, logicalKey);
        assert.deepEqual(deliveryBefore?.request.input.value, inputValue);
      }
      const terminalAuthorityBefore = terminalDeliveryAuthority(deliveryBefore);
      if (scenario.effectBefore === 'COMPLETED') {
        assert.ok(
          terminalAuthorityBefore,
          `${scenario.label} omitted terminal redelivery authority`,
        );
        assert.deepEqual(terminalAuthorityBefore.resultFrame.result, {
          inserted: true,
        });
      } else {
        assert.equal(terminalAuthorityBefore, null);
      }

      const destinationBefore = await fixture.readApplicationStateDestination(
        options.appId,
        destinationEffectId,
        logicalKey,
      );
      assert.equal(
        destinationBefore.receipt !== null,
        scenario.destinationState,
        `${scenario.label} has the wrong destination receipt state`,
      );
      assert.equal(
        destinationBefore.business !== null,
        scenario.destinationState,
        `${scenario.label} has the wrong destination business state`,
      );
      if (scenario.destinationState) {
        assert.deepEqual(
          {
            destinationEffectId:
              destinationBefore.receipt.destination_effect_id,
            outcomeCode: destinationBefore.receipt.outcome_code,
            inserted: destinationBefore.receipt.inserted,
            namespace: destinationBefore.business.namespace,
            logicalKey: destinationBefore.business.logical_key,
            value: destinationBefore.business.value,
            createdBy:
              destinationBefore.business.created_by_destination_effect_id,
          },
          {
            destinationEffectId,
            outcomeCode: 'inserted',
            inserted: true,
            namespace: options.appId,
            logicalKey,
            value: inputValue,
            createdBy: destinationEffectId,
          },
        );
      }
      const payloadBefore = readPayloadReachability(payloadPath, runBefore);
      assert.equal(
        payloadBefore.orphans.length,
        scenario.orphanPayloadsBefore,
        `${scenario.label} has the wrong pre-recovery payload reachability`,
      );
      assert.equal(
        payloadBefore.physical.length,
        payloadBefore.reachable.length + scenario.orphanPayloadsBefore,
      );

      const ownershipBefore = await lifecycle.readOwnership();
      assert.ok(ownershipBefore, `${scenario.label} has no mutation owner`);
      assert.equal(ownershipBefore.appId, options.appId);
      assert.equal(ownershipBefore.ownerKind, 'manual');
      assert.equal(ownershipBefore.generation, 1);
      staleEndpoint = lifecycle.getSessionEndpoint(
        ownershipBefore.sessionId,
        sessionPath,
      );
      assert.equal(
        existsSync(staleEndpoint),
        true,
        `${scenario.label} owner endpoint was not held`,
      );

      const killed = await signalResidentService(service, 'SIGKILL');
      assert.deepEqual(killed, { code: null, signal: 'SIGKILL' });
      inspector.close();
      inspector = undefined;
      assert.deepEqual(
        await lifecycle.readOwnership(),
        ownershipBefore,
        `${scenario.label} SIGKILL did not leave exact stale ownership`,
      );
      assert.equal(existsSync(staleEndpoint), true);

      seaCoordinatorHandoff.afterSigkill({
        artifactPath: options.artifactPath,
        appId: options.appId,
        cwd: caseRoot,
        env: environment,
        label: `${scenario.label} killed-owner handoff`,
        exit: killed,
        ownership: ownershipBefore,
      });

      const recovery = await runInspectorGuardedSeaJson(
        options.artifactPath,
        recoveryArgs,
        {
          cwd: caseRoot,
          env: environment,
          installedPackageRoot: options.installedPackageRoot,
          label: `${scenario.label} recovery`,
        },
      );
      assertSeaCrashRecoveryView(
        recovery.serialized,
        recovery.value,
        scenario,
        {
          runId,
          effectVersion: scenario.effectVersionAfter,
          actor: recoveryActor,
          secrets: [
            logicalKey,
            nonce,
            callerRequestId,
            destinationEffectId,
            markerPath,
            'destinationEffectId',
            'continuationMarkerPath',
          ],
        },
      );
      const runAfter = await fixture.readRun(runId);
      assert.ok(runAfter, `${scenario.label} recovery lost the durable run`);
      assertSeaCrashRunAfterRecovery(
        runBefore,
        runAfter,
        scenario,
        recoveryActor,
      );
      assert.equal(await lifecycle.readOwnership(), null);
      assert.deepEqual(
        await fixture.readApplicationStateDestination(
          options.appId,
          destinationEffectId,
          logicalKey,
        ),
        destinationBefore,
        `${scenario.label} recovery changed destination state`,
      );
      const deliveryAfter = await fixture.readManagedEffectDelivery(
        runId,
        SEA_CRASH_EFFECT_ID,
      );
      if (terminalAuthorityBefore) {
        assert.deepEqual(
          terminalDeliveryAuthority(deliveryAfter),
          terminalAuthorityBefore,
          `${scenario.label} recovery rewrote terminal delivery authority`,
        );
      } else if (scenario.effectAfter === 'COMPLETED') {
        assert.deepEqual(deliveryAfter?.resultFrame.result, { inserted: true });
        assert.equal(deliveryAfter?.outcome.ok, true);
      } else {
        assert.equal(deliveryAfter?.resultFrame, undefined);
      }

      const payloadAfter = readPayloadReachability(payloadPath, runAfter);
      assert.equal(
        payloadAfter.orphans.length,
        scenario.orphanPayloadsAfter,
        `${scenario.label} has the wrong recovered payload reachability`,
      );
      if (scenario.boundary === 'destination-transaction-committed') {
        assert.equal(
          payloadAfter.physical.length,
          payloadBefore.physical.length + 1,
        );
      } else {
        assert.deepEqual(
          payloadAfter.physical,
          payloadBefore.physical,
          `${scenario.label} recovery changed immutable payload files`,
        );
      }
      if (scenario.boundary === 'outcome-payload-published') {
        assert.deepEqual(payloadBefore.orphans, [
          runAfter.effects[0].outcomeRef.storage.key,
        ]);
      }
      assert.equal(
        existsSync(markerPath),
        scenario.breakpoint === null,
        `${scenario.label} changed authored continuation evidence`,
      );
      if (scenario.breakpoint === null) {
        assert.deepEqual(
          JSON.parse(readFileSync(markerPath, 'utf8')),
          boundaryEvidence.marker,
        );
      }

      const replay = await runInspectorGuardedSeaJson(
        options.artifactPath,
        recoveryArgs,
        {
          cwd: caseRoot,
          env: environment,
          installedPackageRoot: options.installedPackageRoot,
          label: `${scenario.label} recovery replay`,
        },
      );
      assert.deepEqual(replay.value.recovery, {
        action: 'none',
        changed: false,
      });
      const { recovery: _firstRecovery, ...firstStableView } = recovery.value;
      const { recovery: _replayRecovery, ...replayStableView } = replay.value;
      assert.deepEqual(replayStableView, firstStableView);
      assert.deepEqual(await fixture.readRun(runId), runAfter);
      assert.equal(await lifecycle.readOwnership(), null);
      assert.deepEqual(
        await fixture.readApplicationStateDestination(
          options.appId,
          destinationEffectId,
          logicalKey,
        ),
        destinationBefore,
      );
      assert.deepEqual(
        readPayloadReachability(payloadPath, runAfter),
        payloadAfter,
      );
      assert.equal(existsSync(staleEndpoint), true);
    } finally {
      inspector?.close();
      await stopResidentServiceForCleanup(service);
      if (staleEndpoint) rmSync(staleEndpoint, { force: true });
      rmSync(caseRoot, { recursive: true, force: true });
    }
  }
}

/**
 * Exercise stopped mixed-effect settlement persistence through the relocated
 * SEA, real SIGKILL, packaged recovery, and packaged recovery replay.
 * @param {{artifactPath: string, appId: string, cleanEnvironment: Record<string, string>, installedPackageRoot: string, revisionId: string, root: string}} options - Matrix inputs.
 * @returns {Promise<void>} - Resolves after all mixed crash cases recover exactly.
 */
async function verifyRelocatedSeaMixedSettlementCrashMatrix(options) {
  const recoveryActor = {
    kind: 'packaged-operator',
    id: options.revisionId,
  };
  for (const scenario of SEA_MIXED_SETTLEMENT_CRASH_CASES) {
    const caseRoot = path.join(options.root, scenario.boundary);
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
    const markerPath = path.join(
      caseRoot,
      'authored-marker-must-not-exist.json',
    );
    mkdirSync(caseRoot, { recursive: true, mode: 0o700 });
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
    const batch = await fixture.createApplicationStateRecoveryBatchRun(
      options.appId,
      `sea-mixed-settlement-crash-${scenario.boundary}`,
      [...SEA_MIXED_SETTLEMENT_EFFECT_SPECS],
    );
    const recoveryArgs = [
      'wharfie',
      'recover',
      '--run-id',
      batch.runId,
      '--confirm-runner-stopped',
      '--json',
    ];
    /** @type {ReturnType<typeof spawnInspectorPausedProcess> | undefined} */
    let service;
    /** @type {Record<string, any> | undefined} */
    let inspector;
    /** @type {string | undefined} */
    let staleEndpoint;
    try {
      const seededRun = await fixture.readRun(batch.runId);
      assert.ok(seededRun, `${scenario.label} retained no seeded run`);
      assert.equal(seededRun.run.status, 'RUNNING');
      assert.equal(seededRun.invocations[0].status, 'RUNNING');
      assert.equal(seededRun.attempts[0].status, 'STARTED');
      assert.deepEqual(
        seededRun.effects.map(
          (/** @type {Record<string, any>} */ effect) => effect.status,
        ),
        batch.effects.map((effect) => effect.initialStatus),
      );
      assert.deepEqual(
        seededRun.events.map(
          (/** @type {Record<string, any>} */ event) => event.type,
        ),
        seededManagedEffectEventTypes(batch),
      );
      const seededPayload = readPayloadStorageSnapshot(payloadPath, seededRun);
      assert.deepEqual(seededPayload.orphans, []);
      assert.deepEqual(seededPayload.physical, seededPayload.reachable);
      const destinationsBefore = await readManagedEffectBatchDestinations(
        fixture,
        options.appId,
        batch,
      );
      for (const effect of batch.effects) {
        assert.equal(
          destinationsBefore[effect.effectId].receipt !== null,
          effect.receiptPresent,
          `${scenario.label} ${effect.effectId} began with the wrong receipt state`,
        );
        assert.equal(
          destinationsBefore[effect.effectId].business !== null,
          effect.receiptPresent,
          `${scenario.label} ${effect.effectId} began with the wrong business state`,
        );
      }
      const deliveriesBefore = await readManagedEffectBatchDeliveries(
        fixture,
        batch,
      );
      for (const effect of batch.effects) {
        assert.equal(
          deliveriesBefore[effect.effectId]?.effect.status,
          effect.initialStatus,
        );
      }
      assert.ok(
        terminalDeliveryAuthority(deliveriesBefore['04-terminal']),
        `${scenario.label} seeded no terminal sibling authority`,
      );
      assert.equal(await lifecycle.readOwnership(), null);

      service = spawnInspectorPausedProcess(
        options.artifactPath,
        recoveryArgs,
        {
          cwd: caseRoot,
          env: environment,
          timeoutMs: CRASH_RECOVERY_TIMEOUT_MS,
        },
      );
      inspector = await attachSeaInspector(service, {
        timeoutMs: CRASH_RECOVERY_TIMEOUT_MS,
      });
      const adapterBreakpoint = await inspector.setSourceBreakpoint(
        'destination-adapter-entry',
        bindInstalledBreakpointSource(
          options.installedPackageRoot,
          SEA_CRASH_ADAPTER_BREAKPOINT,
        ),
      );
      const writeBreakpoint = await inspector.setSourceBreakpoint(
        'application-state-write-entry',
        bindInstalledBreakpointSource(
          options.installedPackageRoot,
          SEA_CRASH_DESTINATION_WRITE_BREAKPOINT,
        ),
      );
      const targetBreakpoint = await inspector.setSourceBreakpoint(
        scenario.boundary,
        bindInstalledBreakpointSource(
          options.installedPackageRoot,
          scenario.breakpoint,
        ),
      );
      const boundaryEvidence = await resumeToSeaCrashBoundary(
        inspector,
        service,
        { ...scenario, adapterEntries: 0 },
        adapterBreakpoint,
        targetBreakpoint,
        markerPath,
        [writeBreakpoint],
      );
      assert.deepEqual(boundaryEvidence, { adapterEntries: 0, marker: null });
      assert.equal(
        service.getOutput().stdout,
        '',
        `${scenario.label} returned output before its crash boundary`,
      );
      assert.equal(existsSync(markerPath), false);

      const runAtBoundary = await fixture.readRun(batch.runId);
      assert.ok(runAtBoundary, `${scenario.label} lost its paused run`);
      const payloadAtBoundary = readPayloadStorageSnapshot(
        payloadPath,
        runAtBoundary,
      );
      const seededPayloadKeys = new Set(seededPayload.physical);
      const newPayloadKeys = payloadAtBoundary.physical.filter(
        (key) => !seededPayloadKeys.has(key),
      );
      assert.equal(
        newPayloadKeys.length,
        1,
        `${scenario.label} published the wrong payload set`,
      );
      const recoveredPayloadFile = payloadAtBoundary.files.find(
        (file) => file.key === newPayloadKeys[0],
      );
      assert.ok(
        recoveredPayloadFile,
        `${scenario.label} omitted recovered outcome payload bytes`,
      );
      if (scenario.settledAtBoundary) {
        assertSettledManagedEffectBatchRun(
          seededRun,
          runAtBoundary,
          batch,
          recoveryActor,
          recoveredPayloadFile,
        );
      } else {
        assert.deepEqual(
          runAtBoundary,
          seededRun,
          `${scenario.label} changed control truth before settlement`,
        );
      }
      for (const seededFile of seededPayload.files) {
        assert.deepEqual(
          payloadAtBoundary.files.find((file) => file.key === seededFile.key),
          seededFile,
          `${scenario.label} rewrote immutable payload ${seededFile.key}`,
        );
      }
      if (scenario.settledAtBoundary) {
        assert.deepEqual(payloadAtBoundary.orphans, []);
        assert.equal(
          payloadAtBoundary.reachable.length,
          seededPayload.reachable.length + 1,
        );
        assert.equal(
          runAtBoundary.effects.find(
            (/** @type {Record<string, any>} */ effect) =>
              effect.effectId === '02-receipt',
          )?.outcomeRef.storage.key,
          newPayloadKeys[0],
        );
        await assertSettledManagedEffectBatchDeliveries(
          fixture,
          batch,
          deliveriesBefore,
          await readManagedEffectBatchDeliveries(fixture, batch),
          newPayloadKeys[0],
        );
      } else {
        assert.deepEqual(payloadAtBoundary.reachable, seededPayload.reachable);
        assert.deepEqual(payloadAtBoundary.orphans, newPayloadKeys);
        assert.deepEqual(
          await readManagedEffectBatchDeliveries(fixture, batch),
          deliveriesBefore,
        );
      }
      assert.deepEqual(
        await readManagedEffectBatchDestinations(fixture, options.appId, batch),
        destinationsBefore,
        `${scenario.label} changed destination state before SIGKILL`,
      );

      const ownershipBefore = await lifecycle.readOwnership();
      assert.ok(ownershipBefore, `${scenario.label} has no mutation owner`);
      assert.equal(ownershipBefore.appId, options.appId);
      assert.equal(ownershipBefore.ownerKind, 'manual');
      assert.equal(ownershipBefore.generation, 1);
      staleEndpoint = lifecycle.getSessionEndpoint(
        ownershipBefore.sessionId,
        sessionPath,
      );
      assert.equal(
        existsSync(staleEndpoint),
        true,
        `${scenario.label} owner endpoint was not held`,
      );

      const killed = await signalResidentService(service, 'SIGKILL');
      assert.deepEqual(killed, { code: null, signal: 'SIGKILL' });
      inspector.close();
      inspector = undefined;
      assert.deepEqual(await fixture.readRun(batch.runId), runAtBoundary);
      assert.deepEqual(
        readPayloadStorageSnapshot(payloadPath, runAtBoundary),
        payloadAtBoundary,
      );
      assert.deepEqual(
        await readManagedEffectBatchDestinations(fixture, options.appId, batch),
        destinationsBefore,
      );
      assert.deepEqual(
        await lifecycle.readOwnership(),
        ownershipBefore,
        `${scenario.label} SIGKILL did not leave exact stale ownership`,
      );
      assert.equal(existsSync(staleEndpoint), true);

      seaCoordinatorHandoff.afterSigkill({
        artifactPath: options.artifactPath,
        appId: options.appId,
        cwd: caseRoot,
        env: environment,
        label: `${scenario.label} killed-owner handoff`,
        exit: killed,
        ownership: ownershipBefore,
      });

      const recovery = await runInspectorGuardedSeaJson(
        options.artifactPath,
        recoveryArgs,
        {
          cwd: caseRoot,
          env: environment,
          installedPackageRoot: options.installedPackageRoot,
          label: `${scenario.label} recovery`,
        },
      );
      const recoveredView = assertManagedEffectBatchRecoveryView(
        recovery.serialized,
        batch,
        {
          adapter: fixture.ApplicationStateAdapterDescriptor,
          actor: recoveryActor,
          ...(scenario.settledAtBoundary
            ? { recovery: { action: 'none', changed: false } }
            : {}),
        },
      );
      const runAfterRecovery = await fixture.readRun(batch.runId);
      assert.ok(
        runAfterRecovery,
        `${scenario.label} recovery lost the durable run`,
      );
      assertSettledManagedEffectBatchRun(
        seededRun,
        runAfterRecovery,
        batch,
        recoveryActor,
        recoveredPayloadFile,
      );
      if (scenario.settledAtBoundary) {
        assert.deepEqual(
          runAfterRecovery,
          runAtBoundary,
          `${scenario.label} restarted recovery rewrote settled control truth`,
        );
      }
      const payloadAfterRecovery = readPayloadStorageSnapshot(
        payloadPath,
        runAfterRecovery,
      );
      assert.deepEqual(
        payloadAfterRecovery.physical,
        payloadAtBoundary.physical,
      );
      assert.deepEqual(payloadAfterRecovery.files, payloadAtBoundary.files);
      assert.deepEqual(payloadAfterRecovery.orphans, []);
      assert.ok(payloadAfterRecovery.reachable.includes(newPayloadKeys[0]));
      const deliveriesAfterRecovery = await readManagedEffectBatchDeliveries(
        fixture,
        batch,
      );
      await assertSettledManagedEffectBatchDeliveries(
        fixture,
        batch,
        deliveriesBefore,
        deliveriesAfterRecovery,
        newPayloadKeys[0],
      );
      assert.deepEqual(
        await readManagedEffectBatchDestinations(fixture, options.appId, batch),
        destinationsBefore,
        `${scenario.label} recovery dispatched or rewrote destination state`,
      );
      assert.equal(await lifecycle.readOwnership(), null);
      assert.equal(existsSync(staleEndpoint), true);

      const replay = await runInspectorGuardedSeaJson(
        options.artifactPath,
        recoveryArgs,
        {
          cwd: caseRoot,
          env: environment,
          installedPackageRoot: options.installedPackageRoot,
          label: `${scenario.label} recovery replay`,
        },
      );
      const replayView = assertManagedEffectBatchRecoveryView(
        replay.serialized,
        batch,
        {
          adapter: fixture.ApplicationStateAdapterDescriptor,
          actor: recoveryActor,
          recovery: { action: 'none', changed: false },
        },
      );
      const { recovery: _firstRecovery, ...firstStableView } = recoveredView;
      const { recovery: _replayRecovery, ...replayStableView } = replayView;
      assert.deepEqual(replayStableView, firstStableView);
      assert.deepEqual(await fixture.readRun(batch.runId), runAfterRecovery);
      assert.deepEqual(
        readPayloadStorageSnapshot(payloadPath, runAfterRecovery),
        payloadAfterRecovery,
      );
      assert.deepEqual(
        await readManagedEffectBatchDeliveries(fixture, batch),
        deliveriesAfterRecovery,
      );
      assert.deepEqual(
        await readManagedEffectBatchDestinations(fixture, options.appId, batch),
        destinationsBefore,
      );
      assert.equal(await lifecycle.readOwnership(), null);
      assert.equal(existsSync(staleEndpoint), true);
    } finally {
      inspector?.close();
      await stopResidentServiceForCleanup(service);
      if (staleEndpoint) rmSync(staleEndpoint, { force: true });
      rmSync(caseRoot, { recursive: true, force: true });
    }
  }
}

/**
 * Exercise destination-backed reconciliation through one relocated SEA and
 * one shared stopped attempt. Four uncertain siblings prove the late-receipt
 * terminal plus destination-resolution, payload-publication, and ledger-
 * response crashes without dispatching authored activity or a normal adapter.
 * @param {{artifactPath: string, appId: string, cleanEnvironment: Record<string, string>, installedPackageRoot: string, revisionId: string, root: string}} options - Matrix inputs.
 * @returns {Promise<void>} - Resolves after every disposition and replay is exact.
 */
async function verifyRelocatedSeaEffectReconciliationCrashMatrix(options) {
  const caseRoot = options.root;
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
  const markerPath = path.join(caseRoot, 'authored-activity-must-not-run.json');
  const packagedActor = {
    kind: 'packaged-operator',
    id: options.revisionId,
  };
  const staleEndpoints = new Set();
  mkdirSync(caseRoot, { recursive: true, mode: 0o700 });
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
  const forbiddenActivityTarget = {
    name: 'authored-activity-dispatch',
    target: SEA_ACTIVITY_DISPATCH_BREAKPOINT,
  };
  const forbiddenAppCliTarget = {
    name: 'authored-app-cli-dispatch',
    target: SEA_APP_CLI_DISPATCH_BREAKPOINT,
  };
  const forbiddenResolutionWriteTarget = {
    name: 'application-state-resolution-write',
    target: SEA_EFFECT_RESOLUTION_WRITE_BREAKPOINT,
  };
  const unavailableNode = spawnSync('node', ['--version'], {
    encoding: 'utf8',
    env: environment,
  });
  assert.equal(
    /** @type {NodeJS.ErrnoException | undefined} */ (unavailableNode.error)
      ?.code,
    'ENOENT',
    'Effect reconciliation matrix unexpectedly exposes a Node executable',
  );

  try {
    const batch = await fixture.createApplicationStateRecoveryBatchRun(
      options.appId,
      'sea-effect-reconciliation-crash-matrix',
      [...SEA_EFFECT_RECONCILIATION_SPECS],
    );
    const seededRun = await fixture.readRun(batch.runId);
    assert.ok(seededRun, 'effect reconciliation matrix retained no seeded run');
    assert.equal(seededRun.run.status, 'RUNNING');
    assert.equal(seededRun.invocations[0].status, 'RUNNING');
    assert.equal(seededRun.attempts[0].status, 'STARTED');
    assert.deepEqual(
      seededRun.effects.map((effect) => effect.status),
      Array.from({ length: batch.effects.length }, () => 'STARTED'),
    );
    const seededPayload = readPayloadStorageSnapshot(payloadPath, seededRun);
    const seededDestinations = await readManagedEffectBatchDestinations(
      fixture,
      options.appId,
      batch,
    );
    for (const effect of batch.effects) {
      assert.deepEqual(seededDestinations[effect.effectId], {
        receipt: null,
        resolution: null,
        business: null,
      });
    }

    const recoveryArgs = [
      'wharfie',
      'recover',
      '--run-id',
      batch.runId,
      '--confirm-runner-stopped',
      '--json',
    ];
    const recovery = await runInspectorGuardedSeaJson(
      options.artifactPath,
      recoveryArgs,
      {
        cwd: caseRoot,
        env: environment,
        installedPackageRoot: options.installedPackageRoot,
        label: 'effect reconciliation stopped-attempt setup',
        forbiddenTargets: [
          forbiddenActivityTarget,
          forbiddenAppCliTarget,
          forbiddenResolutionWriteTarget,
        ],
      },
    );
    assertManagedEffectBatchRecoveryView(recovery.serialized, batch, {
      adapter: fixture.ApplicationStateAdapterDescriptor,
      actor: packagedActor,
    });
    const stoppedRun = await fixture.readRun(batch.runId);
    assert.ok(stoppedRun, 'effect reconciliation recovery lost its run');
    assertSettledManagedEffectBatchRun(
      seededRun,
      stoppedRun,
      batch,
      packagedActor,
      /** @type {any} */ ({}),
    );
    assert.equal(stoppedRun.run.status, 'BLOCKED');
    assert.equal(stoppedRun.invocations[0].status, 'UNCERTAIN');
    assert.equal(stoppedRun.attempts[0].status, 'ABANDONED');
    assert.deepEqual(
      stoppedRun.effects.map((effect) => effect.status),
      Array.from({ length: batch.effects.length }, () => 'UNCERTAIN'),
    );
    assert.deepEqual(
      readPayloadStorageSnapshot(payloadPath, stoppedRun),
      seededPayload,
      'absence-only stopped recovery changed immutable payload storage',
    );
    assert.deepEqual(
      await readManagedEffectBatchDestinations(fixture, options.appId, batch),
      seededDestinations,
      'absence-only stopped recovery changed application state',
    );
    assert.equal(await lifecycle.readOwnership(), null);
    assert.equal(existsSync(markerPath), false);

    const lateReceiptEffectId = SEA_EFFECT_RECONCILIATION_SPECS[0].effectId;
    const beforeLateReceiptRun = await fixture.readRun(batch.runId);
    assert.ok(beforeLateReceiptRun, 'late receipt setup lost its durable run');
    const beforeLateReceiptPayload = readPayloadStorageSnapshot(
      payloadPath,
      beforeLateReceiptRun,
    );
    const lateOutcome = await fixture.materializeApplicationStateReceipt(
      options.appId,
      batch.runId,
      lateReceiptEffectId,
    );
    assert.deepEqual(lateOutcome.result, { inserted: true });
    assert.deepEqual(
      await fixture.readRun(batch.runId),
      beforeLateReceiptRun,
      'late destination receipt rewrote control-ledger uncertainty',
    );
    assert.deepEqual(
      readPayloadStorageSnapshot(payloadPath, beforeLateReceiptRun),
      beforeLateReceiptPayload,
      'late destination receipt changed execution payload storage',
    );
    const destinationsAfterLateReceipt =
      await readManagedEffectBatchDestinations(fixture, options.appId, batch);
    assert.ok(destinationsAfterLateReceipt[lateReceiptEffectId].receipt);
    assert.ok(destinationsAfterLateReceipt[lateReceiptEffectId].business);
    assert.equal(
      destinationsAfterLateReceipt[lateReceiptEffectId].resolution,
      null,
    );
    for (const effect of batch.effects.slice(1)) {
      assert.deepEqual(
        destinationsAfterLateReceipt[effect.effectId],
        seededDestinations[effect.effectId],
      );
    }

    const lateReconciliationId = 'sea-late-receipt-reconciliation';
    const latePrivateReason = `sea-private-late-receipt-${randomUUID()}`;
    const lateArgs = [
      'wharfie',
      'reconcile-effect',
      '--run-id',
      batch.runId,
      '--effect-id',
      lateReceiptEffectId,
      '--reconciliation-id',
      lateReconciliationId,
      '--confirm-runner-stopped',
      '--reason',
      latePrivateReason,
      '--json',
    ];
    const lateBefore = await fixture.readRun(batch.runId);
    assert.ok(lateBefore, 'late receipt reconciliation lost its durable run');
    const latePayloadBefore = readPayloadStorageSnapshot(
      payloadPath,
      lateBefore,
    );
    const lateDeliveriesBefore = await readManagedEffectBatchDeliveries(
      fixture,
      batch,
    );
    const lateDeliveryBefore = lateDeliveriesBefore[lateReceiptEffectId];
    assert.ok(lateDeliveryBefore, 'late receipt reconciliation lost delivery');
    const lateResponse = await runInspectorGuardedSeaJson(
      options.artifactPath,
      lateArgs,
      {
        cwd: caseRoot,
        env: environment,
        installedPackageRoot: options.installedPackageRoot,
        label: 'receipt-backed effect reconciliation',
        forbiddenTargets: [
          forbiddenActivityTarget,
          forbiddenAppCliTarget,
          forbiddenResolutionWriteTarget,
        ],
      },
    );
    const lateAfter = await fixture.readRun(batch.runId);
    assert.ok(lateAfter, 'receipt-backed reconciliation lost its run');
    const lateTargetBefore = lateBefore.effects.find(
      (effect) => effect.effectId === lateReceiptEffectId,
    );
    assert.ok(lateTargetBefore, 'late receipt target is not retained');
    const lateAuthority = assertUncertainManagedEffectReconciliationRun(
      lateBefore,
      lateAfter,
      batch,
      {
        effectId: lateReceiptEffectId,
        reconciliationId: lateReconciliationId,
        status: 'COMPLETED',
        actor: packagedActor,
        reason: latePrivateReason,
        verifier: lateTargetBefore.verifier,
      },
    );
    const latePayloadAfter = readPayloadStorageSnapshot(payloadPath, lateAfter);
    assert.equal(
      latePayloadAfter.physical.length,
      latePayloadBefore.physical.length + 1,
    );
    assert.equal(
      latePayloadAfter.reachable.length,
      latePayloadBefore.reachable.length + 1,
    );
    assert.deepEqual(latePayloadAfter.orphans, []);
    assert.deepEqual(
      latePayloadAfter.physical.filter(
        (key) => !latePayloadBefore.physical.includes(key),
      ),
      [lateAuthority.reconciliation.evidenceRef.storage.key],
    );
    const lateDestinations = await readManagedEffectBatchDestinations(
      fixture,
      options.appId,
      batch,
    );
    assert.deepEqual(lateDestinations, destinationsAfterLateReceipt);
    await assertManagedEffectReconciliationPayload(
      fixture,
      lateAuthority.effect,
      lateDestinations[lateReceiptEffectId],
      latePayloadAfter,
    );
    assertManagedEffectReconciliationView(
      lateResponse.serialized,
      batch,
      lateAfter,
      {
        effectId: lateReceiptEffectId,
        reconciliationId: lateReconciliationId,
        status: 'COMPLETED',
        changed: true,
        privateReason: latePrivateReason,
        adapter: fixture.ApplicationStateAdapterDescriptor,
        extraSecrets: [
          applicationStatePath,
          controlPath,
          lateDestinations[lateReceiptEffectId].receipt.contract_digest,
          lateDestinations[lateReceiptEffectId].receipt.receipt_digest,
          lateDestinations[lateReceiptEffectId].business.record_digest,
        ],
      },
    );
    const lateDeliveriesAfter = await readManagedEffectBatchDeliveries(
      fixture,
      batch,
    );
    const lateDeliveryAfter = lateDeliveriesAfter[lateReceiptEffectId];
    assert.ok(lateDeliveryAfter, 'late receipt reconciliation lost delivery');
    assert.deepEqual(lateDeliveryAfter.request, lateDeliveryBefore.request);
    assert.equal(lateDeliveryAfter.effect.status, 'COMPLETED');
    assert.deepEqual(lateDeliveryAfter.resultFrame.result, { inserted: true });
    assert.deepEqual(lateDeliveryAfter.outcomeRef, undefined);
    assert.deepEqual(
      JSON.parse(JSON.stringify(lateDeliveryAfter.outcome)),
      JSON.parse(
        JSON.stringify(
          await fixture.readExecutionPayload(
            lateAuthority.reconciliation.evidenceRef,
          ),
        ),
      ),
    );
    for (const effect of batch.effects.slice(1)) {
      assertManagedEffectSiblingDeliveryStable(
        lateDeliveriesBefore[effect.effectId],
        lateDeliveriesAfter[effect.effectId],
        `late receipt reconciliation rewrote sibling delivery ${effect.effectId}`,
      );
    }
    assert.equal(await lifecycle.readOwnership(), null);
    assert.equal(existsSync(markerPath), false);

    const lateReplay = await runInspectorGuardedSeaJson(
      options.artifactPath,
      lateArgs,
      {
        cwd: caseRoot,
        env: environment,
        installedPackageRoot: options.installedPackageRoot,
        label: 'receipt-backed effect reconciliation replay',
        forbiddenTargets: [
          forbiddenActivityTarget,
          forbiddenAppCliTarget,
          forbiddenResolutionWriteTarget,
        ],
      },
    );
    assertManagedEffectReconciliationView(
      lateReplay.serialized,
      batch,
      lateAfter,
      {
        effectId: lateReceiptEffectId,
        reconciliationId: lateReconciliationId,
        status: 'COMPLETED',
        changed: false,
        privateReason: latePrivateReason,
        adapter: fixture.ApplicationStateAdapterDescriptor,
        extraSecrets: [
          applicationStatePath,
          controlPath,
          lateDestinations[lateReceiptEffectId].receipt.contract_digest,
          lateDestinations[lateReceiptEffectId].receipt.receipt_digest,
          lateDestinations[lateReceiptEffectId].business.record_digest,
        ],
      },
    );
    assert.deepEqual(await fixture.readRun(batch.runId), lateAfter);
    assert.deepEqual(
      readPayloadStorageSnapshot(payloadPath, lateAfter),
      latePayloadAfter,
    );
    assert.deepEqual(
      await readManagedEffectBatchDestinations(fixture, options.appId, batch),
      lateDestinations,
    );
    assert.deepEqual(
      await readManagedEffectBatchDeliveries(fixture, batch),
      lateDeliveriesAfter,
    );

    let currentRun = lateAfter;
    let currentPayload = latePayloadAfter;
    let currentDestinations = lateDestinations;
    for (const scenario of SEA_EFFECT_RECONCILIATION_CRASH_CASES) {
      const privateReason = `sea-private-${scenario.effectId}-${randomUUID()}`;
      const reconciliationArgs = [
        'wharfie',
        'reconcile-effect',
        '--run-id',
        batch.runId,
        '--effect-id',
        scenario.effectId,
        '--reconciliation-id',
        scenario.reconciliationId,
        '--confirm-runner-stopped',
        '--reason',
        privateReason,
        '--json',
      ];
      const beforeRun = currentRun;
      const beforePayload = currentPayload;
      const beforeDestinations = currentDestinations;
      const beforeDeliveries = await readManagedEffectBatchDeliveries(
        fixture,
        batch,
      );
      const beforeTarget = beforeRun.effects.find(
        (effect) => effect.effectId === scenario.effectId,
      );
      assert.ok(beforeTarget);
      assert.equal(beforeTarget.status, 'UNCERTAIN');
      /** @type {ReturnType<typeof spawnInspectorPausedProcess> | undefined} */
      let service;
      /** @type {Record<string, any> | undefined} */
      let inspector;
      /** @type {string | undefined} */
      let staleEndpoint;
      try {
        service = spawnInspectorPausedProcess(
          options.artifactPath,
          reconciliationArgs,
          {
            cwd: caseRoot,
            env: environment,
            timeoutMs: CRASH_RECOVERY_TIMEOUT_MS,
          },
        );
        inspector = await attachSeaInspector(service, {
          timeoutMs: CRASH_RECOVERY_TIMEOUT_MS,
        });
        const resolutionWriteBreakpoint = await inspector.setSourceBreakpoint(
          'application-state-resolution-write',
          bindInstalledBreakpointSource(
            options.installedPackageRoot,
            SEA_EFFECT_RESOLUTION_WRITE_BREAKPOINT,
          ),
        );
        const targetBreakpoint = await inspector.setSourceBreakpoint(
          scenario.effectId,
          bindInstalledBreakpointSource(
            options.installedPackageRoot,
            scenario.breakpoint,
          ),
        );
        const normalAdapterBreakpoint = await inspector.setSourceBreakpoint(
          'forbidden-normal-effect-adapter',
          bindInstalledBreakpointSource(
            options.installedPackageRoot,
            SEA_CRASH_ADAPTER_BREAKPOINT,
          ),
        );
        const normalWriteBreakpoint = await inspector.setSourceBreakpoint(
          'forbidden-normal-application-state-write',
          bindInstalledBreakpointSource(
            options.installedPackageRoot,
            SEA_CRASH_DESTINATION_WRITE_BREAKPOINT,
          ),
        );
        const activityBreakpoint = await inspector.setSourceBreakpoint(
          'forbidden-authored-activity-dispatch',
          bindInstalledBreakpointSource(
            options.installedPackageRoot,
            SEA_ACTIVITY_DISPATCH_BREAKPOINT,
          ),
        );
        const appCliBreakpoint = await inspector.setSourceBreakpoint(
          'forbidden-authored-app-cli-dispatch',
          bindInstalledBreakpointSource(
            options.installedPackageRoot,
            SEA_APP_CLI_DISPATCH_BREAKPOINT,
          ),
        );
        const boundaryEvidence = await resumeToSeaCrashBoundary(
          inspector,
          service,
          {
            ...scenario,
            adapterEntries: 1,
          },
          resolutionWriteBreakpoint,
          targetBreakpoint,
          markerPath,
          [
            normalAdapterBreakpoint,
            normalWriteBreakpoint,
            activityBreakpoint,
            appCliBreakpoint,
          ],
        );
        assert.deepEqual(boundaryEvidence, {
          adapterEntries: 1,
          marker: null,
        });
        assert.equal(
          service.getOutput().stdout,
          '',
          `${scenario.label} returned output before its crash boundary`,
        );
        assert.equal(existsSync(markerPath), false);

        const destinationsAtBoundary = await readManagedEffectBatchDestinations(
          fixture,
          options.appId,
          batch,
        );
        const targetDestination = destinationsAtBoundary[scenario.effectId];
        assert.equal(targetDestination.receipt, null);
        assert.equal(targetDestination.business, null);
        assert.ok(targetDestination.resolution);
        assert.deepEqual(
          {
            schemaVersion: targetDestination.resolution.schema_version,
            destinationEffectId:
              targetDestination.resolution.destination_effect_id,
            disposition: targetDestination.resolution.disposition,
            businessObservation:
              targetDestination.resolution.business_observation,
          },
          {
            schemaVersion: 2,
            destinationEffectId: beforeTarget.destinationEffectId,
            disposition: 'not-applied',
            businessObservation: { kind: 'absent' },
          },
        );
        for (const effect of batch.effects) {
          if (effect.effectId === scenario.effectId) continue;
          assert.deepEqual(
            destinationsAtBoundary[effect.effectId],
            beforeDestinations[effect.effectId],
            `${scenario.label} changed sibling destination ${effect.effectId}`,
          );
        }

        const runAtBoundary = await fixture.readRun(batch.runId);
        assert.ok(runAtBoundary, `${scenario.label} lost its durable run`);
        let authorityAtBoundary;
        if (scenario.ledgerCommittedAtBoundary) {
          authorityAtBoundary = assertUncertainManagedEffectReconciliationRun(
            beforeRun,
            runAtBoundary,
            batch,
            {
              effectId: scenario.effectId,
              reconciliationId: scenario.reconciliationId,
              status: 'NOT_APPLIED',
              actor: packagedActor,
              reason: privateReason,
              verifier:
                fixture.ApplicationStateReconciliationVerifierDescriptor,
            },
          );
        } else {
          assert.deepEqual(
            runAtBoundary,
            beforeRun,
            `${scenario.label} changed ledger truth before reconciliation`,
          );
        }
        const payloadAtBoundary = readPayloadStorageSnapshot(
          payloadPath,
          runAtBoundary,
        );
        if (scenario.ledgerCommittedAtBoundary) {
          assert.equal(
            payloadAtBoundary.physical.length,
            beforePayload.physical.length + 1,
          );
          assert.equal(
            payloadAtBoundary.reachable.length,
            beforePayload.reachable.length + 1,
          );
          assert.deepEqual(payloadAtBoundary.orphans, []);
          assert.deepEqual(
            payloadAtBoundary.physical.filter(
              (key) => !beforePayload.physical.includes(key),
            ),
            [authorityAtBoundary.reconciliation.evidenceRef.storage.key],
          );
          await assertManagedEffectReconciliationPayload(
            fixture,
            authorityAtBoundary.effect,
            targetDestination,
            payloadAtBoundary,
          );
        } else if (scenario.payloadPublishedAtBoundary) {
          const publishedKeys = payloadAtBoundary.physical.filter(
            (key) => !beforePayload.physical.includes(key),
          );
          assert.equal(
            payloadAtBoundary.physical.length,
            beforePayload.physical.length + 1,
          );
          assert.deepEqual(
            payloadAtBoundary.reachable,
            beforePayload.reachable,
          );
          assert.deepEqual(payloadAtBoundary.orphans, publishedKeys);
          assert.equal(publishedKeys.length, 1);
          assert.deepEqual(
            payloadAtBoundary.files.filter((file) =>
              publishedKeys.includes(file.key),
            ).length,
            1,
          );
        } else {
          assert.deepEqual(
            payloadAtBoundary,
            beforePayload,
            `${scenario.label} published ledger evidence before its boundary`,
          );
        }
        const deliveriesAtBoundary = await readManagedEffectBatchDeliveries(
          fixture,
          batch,
        );
        if (scenario.ledgerCommittedAtBoundary) {
          assert.equal(
            deliveriesAtBoundary[scenario.effectId].effect.status,
            'NOT_APPLIED',
          );
          assert.deepEqual(
            deliveriesAtBoundary[scenario.effectId].request,
            beforeDeliveries[scenario.effectId].request,
          );
          assert.equal(
            deliveriesAtBoundary[scenario.effectId].outcome,
            undefined,
          );
          assert.equal(
            deliveriesAtBoundary[scenario.effectId].resultFrame,
            undefined,
          );
          for (const effect of batch.effects) {
            if (effect.effectId === scenario.effectId) continue;
            assertManagedEffectSiblingDeliveryStable(
              beforeDeliveries[effect.effectId],
              deliveriesAtBoundary[effect.effectId],
              `${scenario.label} rewrote sibling delivery ${effect.effectId}`,
            );
          }
        } else {
          assert.deepEqual(deliveriesAtBoundary, beforeDeliveries);
        }

        const ownershipBeforeKill = await lifecycle.readOwnership();
        assert.ok(
          ownershipBeforeKill,
          `${scenario.label} has no mutation owner`,
        );
        assert.equal(ownershipBeforeKill.appId, options.appId);
        assert.equal(ownershipBeforeKill.ownerKind, 'manual');
        staleEndpoint = lifecycle.getSessionEndpoint(
          ownershipBeforeKill.sessionId,
          sessionPath,
        );
        staleEndpoints.add(staleEndpoint);
        assert.equal(existsSync(staleEndpoint), true);

        const killed = await signalResidentService(service, 'SIGKILL');
        assert.deepEqual(killed, { code: null, signal: 'SIGKILL' });
        inspector.close();
        inspector = undefined;
        assert.deepEqual(await lifecycle.readOwnership(), ownershipBeforeKill);
        assert.deepEqual(await fixture.readRun(batch.runId), runAtBoundary);
        assert.deepEqual(
          readPayloadStorageSnapshot(payloadPath, runAtBoundary),
          payloadAtBoundary,
        );
        assert.deepEqual(
          await readManagedEffectBatchDestinations(
            fixture,
            options.appId,
            batch,
          ),
          destinationsAtBoundary,
        );

        seaCoordinatorHandoff.afterSigkill({
          artifactPath: options.artifactPath,
          appId: options.appId,
          cwd: caseRoot,
          env: environment,
          label: `${scenario.label} killed-owner handoff`,
          exit: killed,
          ownership: ownershipBeforeKill,
        });

        const replay = await runInspectorGuardedSeaJson(
          options.artifactPath,
          reconciliationArgs,
          {
            cwd: caseRoot,
            env: environment,
            installedPackageRoot: options.installedPackageRoot,
            label: `${scenario.label} restart`,
            forbiddenTargets: [
              forbiddenActivityTarget,
              forbiddenAppCliTarget,
              forbiddenResolutionWriteTarget,
            ],
          },
        );
        const runAfterReplay = await fixture.readRun(batch.runId);
        assert.ok(runAfterReplay, `${scenario.label} replay lost its run`);
        let finalAuthority;
        if (scenario.ledgerCommittedAtBoundary) {
          assert.deepEqual(
            runAfterReplay,
            runAtBoundary,
            `${scenario.label} replay duplicated ledger reconciliation`,
          );
          finalAuthority = authorityAtBoundary;
        } else {
          finalAuthority = assertUncertainManagedEffectReconciliationRun(
            beforeRun,
            runAfterReplay,
            batch,
            {
              effectId: scenario.effectId,
              reconciliationId: scenario.reconciliationId,
              status: 'NOT_APPLIED',
              actor: packagedActor,
              reason: privateReason,
              verifier:
                fixture.ApplicationStateReconciliationVerifierDescriptor,
            },
          );
        }
        const payloadAfterReplay = readPayloadStorageSnapshot(
          payloadPath,
          runAfterReplay,
        );
        if (scenario.ledgerCommittedAtBoundary) {
          assert.deepEqual(payloadAfterReplay, payloadAtBoundary);
        } else if (scenario.payloadPublishedAtBoundary) {
          assert.deepEqual(
            payloadAfterReplay.physical,
            payloadAtBoundary.physical,
          );
          assert.equal(
            payloadAfterReplay.reachable.length,
            payloadAtBoundary.reachable.length + 1,
          );
          assert.deepEqual(payloadAfterReplay.orphans, []);
          assert.deepEqual(payloadAtBoundary.orphans, [
            finalAuthority.reconciliation.evidenceRef.storage.key,
          ]);
          assert.deepEqual(payloadAfterReplay.files, payloadAtBoundary.files);
        } else {
          assert.equal(
            payloadAfterReplay.physical.length,
            payloadAtBoundary.physical.length + 1,
          );
          assert.equal(
            payloadAfterReplay.reachable.length,
            payloadAtBoundary.reachable.length + 1,
          );
          assert.deepEqual(payloadAfterReplay.orphans, []);
          assert.deepEqual(
            payloadAfterReplay.physical.filter(
              (key) => !payloadAtBoundary.physical.includes(key),
            ),
            [finalAuthority.reconciliation.evidenceRef.storage.key],
          );
        }
        const destinationsAfterReplay =
          await readManagedEffectBatchDestinations(
            fixture,
            options.appId,
            batch,
          );
        assert.deepEqual(destinationsAfterReplay, destinationsAtBoundary);
        await assertManagedEffectReconciliationPayload(
          fixture,
          finalAuthority.effect,
          destinationsAfterReplay[scenario.effectId],
          payloadAfterReplay,
        );
        assertManagedEffectReconciliationView(
          replay.serialized,
          batch,
          runAfterReplay,
          {
            effectId: scenario.effectId,
            reconciliationId: scenario.reconciliationId,
            status: 'NOT_APPLIED',
            changed: !scenario.ledgerCommittedAtBoundary,
            privateReason,
            adapter: fixture.ApplicationStateAdapterDescriptor,
            extraSecrets: [
              applicationStatePath,
              controlPath,
              destinationsAfterReplay[scenario.effectId].resolution
                .contract_digest,
              destinationsAfterReplay[scenario.effectId].resolution
                .resolution_digest,
            ],
          },
        );
        const deliveriesAfterReplay = await readManagedEffectBatchDeliveries(
          fixture,
          batch,
        );
        assert.deepEqual(
          deliveriesAfterReplay[scenario.effectId].request,
          beforeDeliveries[scenario.effectId].request,
        );
        assert.equal(
          deliveriesAfterReplay[scenario.effectId].effect.status,
          'NOT_APPLIED',
        );
        assert.equal(
          deliveriesAfterReplay[scenario.effectId].outcome,
          undefined,
        );
        assert.equal(
          deliveriesAfterReplay[scenario.effectId].resultFrame,
          undefined,
        );
        for (const effect of batch.effects) {
          if (effect.effectId === scenario.effectId) continue;
          assertManagedEffectSiblingDeliveryStable(
            beforeDeliveries[effect.effectId],
            deliveriesAfterReplay[effect.effectId],
            `${scenario.label} replay rewrote sibling delivery ${effect.effectId}`,
          );
        }
        assert.equal(await lifecycle.readOwnership(), null);
        assert.equal(existsSync(staleEndpoint), true);
        assert.equal(existsSync(markerPath), false);

        if (!scenario.ledgerCommittedAtBoundary) {
          const idempotentReplay = await runInspectorGuardedSeaJson(
            options.artifactPath,
            reconciliationArgs,
            {
              cwd: caseRoot,
              env: environment,
              installedPackageRoot: options.installedPackageRoot,
              label: `${scenario.label} idempotent replay`,
              forbiddenTargets: [
                forbiddenActivityTarget,
                forbiddenAppCliTarget,
                forbiddenResolutionWriteTarget,
              ],
            },
          );
          assertManagedEffectReconciliationView(
            idempotentReplay.serialized,
            batch,
            runAfterReplay,
            {
              effectId: scenario.effectId,
              reconciliationId: scenario.reconciliationId,
              status: 'NOT_APPLIED',
              changed: false,
              privateReason,
              adapter: fixture.ApplicationStateAdapterDescriptor,
              extraSecrets: [
                applicationStatePath,
                controlPath,
                destinationsAfterReplay[scenario.effectId].resolution
                  .contract_digest,
                destinationsAfterReplay[scenario.effectId].resolution
                  .resolution_digest,
              ],
            },
          );
          assert.deepEqual(await fixture.readRun(batch.runId), runAfterReplay);
          assert.deepEqual(
            readPayloadStorageSnapshot(payloadPath, runAfterReplay),
            payloadAfterReplay,
          );
          assert.deepEqual(
            await readManagedEffectBatchDestinations(
              fixture,
              options.appId,
              batch,
            ),
            destinationsAfterReplay,
          );
          assert.deepEqual(
            await readManagedEffectBatchDeliveries(fixture, batch),
            deliveriesAfterReplay,
          );
        }

        currentRun = runAfterReplay;
        currentPayload = payloadAfterReplay;
        currentDestinations = destinationsAfterReplay;
      } finally {
        inspector?.close();
        await stopResidentServiceForCleanup(service);
      }
    }

    assert.deepEqual(
      currentRun.effects.map((effect) => ({
        effectId: effect.effectId,
        status: effect.status,
      })),
      [
        { effectId: '01-late-receipt', status: 'COMPLETED' },
        { effectId: '02-resolution-before-ledger', status: 'NOT_APPLIED' },
        { effectId: '03-payload-before-ledger', status: 'NOT_APPLIED' },
        { effectId: '04-ledger-before-response', status: 'NOT_APPLIED' },
      ],
    );
    assert.equal(currentRun.run.status, 'BLOCKED');
    assert.equal(currentRun.invocations[0].status, 'UNCERTAIN');
    assert.deepEqual(currentRun.attempts[0], stoppedRun.attempts[0]);
    assert.deepEqual(
      currentRun.events.slice(-4).map((event) => event.type),
      Array.from({ length: 4 }, () => 'uncertain-effect-reconciled'),
    );
    assert.ok(currentDestinations['01-late-receipt'].receipt);
    assert.ok(currentDestinations['01-late-receipt'].business);
    assert.equal(currentDestinations['01-late-receipt'].resolution, null);
    for (const effectId of [
      '02-resolution-before-ledger',
      '03-payload-before-ledger',
      '04-ledger-before-response',
    ]) {
      assert.equal(currentDestinations[effectId].receipt, null);
      assert.equal(currentDestinations[effectId].business, null);
      assert.equal(
        currentDestinations[effectId].resolution.disposition,
        'not-applied',
      );
      assert.deepEqual(
        currentDestinations[effectId].resolution.business_observation,
        { kind: 'absent' },
      );
    }
    assert.deepEqual(currentPayload.orphans, []);
    assert.equal(existsSync(markerPath), false);
    assert.equal(await lifecycle.readOwnership(), null);
  } finally {
    for (const endpoint of staleEndpoints) rmSync(endpoint, { force: true });
    rmSync(caseRoot, { recursive: true, force: true });
  }
}

/**
 * Reproduce the stable schema-v8 projection used by the packaged operator so
 * successor responses can be compared as complete JSON values, not partial
 * shapes.
 * @param {Record<string, any>} raw - Verified rebuilt ledger run.
 * @param {string} [kind] - Public response kind.
 * @returns {Record<string, any>} - Exact redacted operator run view.
 */
function createExpectedSeaOperatorRunView(
  raw,
  kind = 'wharfie.execution-ledger.run',
) {
  return {
    schemaVersion: 8,
    kind,
    integrity: { verified: true },
    run: {
      runId: raw.run.runId,
      appId: raw.run.appId,
      revisionId: raw.run.revisionId,
      trigger:
        raw.run.trigger.kind === 'workflow'
          ? {
              kind: raw.run.trigger.kind,
              workflowId: raw.run.trigger.workflowId,
              planId: raw.run.trigger.planId,
            }
          : { kind: raw.run.trigger.kind },
      status: raw.run.status,
      version: raw.run.version,
      lastSequence: raw.run.lastSequence,
      createdAt: raw.run.createdAt,
      updatedAt: raw.run.updatedAt,
      ...(raw.run.cancellationRequest
        ? {
            cancellationRequest: {
              requestId: raw.run.cancellationRequest.requestId,
              requestedAt: raw.run.cancellationRequest.requestedAt,
            },
          }
        : {}),
    },
    invocations: raw.invocations.map((invocation) => ({
      invocationId: invocation.invocationId,
      activityId: invocation.activityId,
      status: invocation.status,
      generation: invocation.generation,
      version: invocation.version,
      lastSequence: invocation.lastSequence,
      createdAt: invocation.createdAt,
      updatedAt: invocation.updatedAt,
      ...(invocation.workflow
        ? {
            workflow: {
              workflowId: invocation.workflow.workflowId,
              planId: invocation.workflow.planId,
              continuationId: invocation.workflow.continuationId,
              stepId: invocation.workflow.stepId,
              stepIndex: invocation.workflow.stepIndex,
            },
          }
        : {}),
    })),
    attempts: raw.attempts.map((attempt) => ({
      invocationId: attempt.invocationId,
      attemptId: attempt.attemptId,
      status: attempt.status,
      generation: attempt.generation,
      version: attempt.version,
      claimedAt: attempt.claimedAt,
      ...(attempt.startedAt === undefined
        ? {}
        : { startedAt: attempt.startedAt }),
      updatedAt: attempt.updatedAt,
      lastSequence: attempt.lastSequence,
      ...(attempt.abandonment?.kind === 'operator-recovery-after-start'
        ? { diagnostic: SEA_STOPPED_ATTEMPT_DIAGNOSTIC }
        : {}),
    })),
    effects: raw.effects.map((effect) => ({
      invocationId: effect.invocationId,
      effectId: effect.effectId,
      status: effect.status,
      adapter: {
        id: effect.adapter.id,
        version: effect.adapter.version,
      },
      version: effect.version,
      lastSequence: effect.lastSequence,
      createdAt: effect.createdAt,
      updatedAt: effect.updatedAt,
    })),
    timers: (raw.timers || []).map((timer) => ({
      timerId: timer.timerId,
      workflowId: timer.workflowId,
      planId: timer.planId,
      continuationId: timer.continuationId,
      stepId: timer.stepId,
      stepIndex: timer.stepIndex,
      status: timer.status,
      scheduledAt: timer.scheduledAt,
      dueAt: timer.dueAt,
      ...(timer.firedAt === undefined ? {} : { firedAt: timer.firedAt }),
      version: timer.version,
      lastSequence: timer.lastSequence,
      createdAt: timer.createdAt,
      updatedAt: timer.updatedAt,
      ...(timer.cancellationRequest
        ? {
            cancellationRequest: {
              requestId: timer.cancellationRequest.requestId,
              requestedAt: timer.cancellationRequest.requestedAt,
            },
          }
        : {}),
    })),
    signalWaits: (raw.signalWaits || []).map((wait) => ({
      signalWaitId: wait.signalWaitId,
      workflowId: wait.workflowId,
      planId: wait.planId,
      continuationId: wait.continuationId,
      stepId: wait.stepId,
      stepIndex: wait.stepIndex,
      signalId: wait.signalId,
      status: wait.status,
      ...(wait.deliveryId === undefined ? {} : { deliveryId: wait.deliveryId }),
      ...(wait.acceptedAt === undefined ? {} : { acceptedAt: wait.acceptedAt }),
      version: wait.version,
      lastSequence: wait.lastSequence,
      createdAt: wait.createdAt,
      updatedAt: wait.updatedAt,
      ...(wait.cancellationRequest
        ? {
            cancellationRequest: {
              requestId: wait.cancellationRequest.requestId,
              requestedAt: wait.cancellationRequest.requestedAt,
            },
          }
        : {}),
    })),
    signalDeliveries: (raw.signalDeliveries || []).map((delivery) => ({
      deliveryId: delivery.deliveryId,
      signalId: delivery.signalId,
      status: delivery.status,
      ...(delivery.rejectionReason === undefined
        ? {}
        : { rejectionReason: delivery.rejectionReason }),
      ...(delivery.signalWaitId === undefined
        ? {}
        : { signalWaitId: delivery.signalWaitId }),
      version: delivery.version,
      lastSequence: delivery.lastSequence,
      observedAt: delivery.observedAt,
    })),
    history: raw.events.map((event) => ({
      sequence: event.sequence,
      type: event.type,
      observedAt: event.observed_at,
      actor: event.actor,
    })),
    ...(raw.workflowCursor
      ? {
          workflowCursor: {
            runId: raw.workflowCursor.runId,
            appId: raw.workflowCursor.appId,
            revisionId: raw.workflowCursor.revisionId,
            workflowId: raw.workflowCursor.workflowId,
            planId: raw.workflowCursor.planId,
            stepId: raw.workflowCursor.stepId,
            stepIndex: raw.workflowCursor.stepIndex,
            continuationId: raw.workflowCursor.continuationId,
            ...(Object.prototype.hasOwnProperty.call(
              raw.workflowCursor,
              'invocationId',
            )
              ? { invocationId: raw.workflowCursor.invocationId }
              : Object.prototype.hasOwnProperty.call(
                    raw.workflowCursor,
                    'timerId',
                  )
                ? { timerId: raw.workflowCursor.timerId }
                : { signalWaitId: raw.workflowCursor.signalWaitId }),
            disposition: raw.workflowCursor.disposition,
            outputs: raw.workflowCursor.outputs.map((output) => ({
              stepId: output.stepId,
              stepIndex: output.stepIndex,
            })),
            version: raw.workflowCursor.version,
            lastSequence: raw.workflowCursor.lastSequence,
            createdAt: raw.workflowCursor.createdAt,
            updatedAt: raw.workflowCursor.updatedAt,
          },
        }
      : {}),
  };
}

/**
 * Assert a complete causal retry response and both independently redacted run
 * projections.
 * @param {string} serialized - Exact one-line SEA JSON response.
 * @param {Record<string, any>} source - Verified source aggregate.
 * @param {Record<string, any>} target - Verified target aggregate.
 * @param {{successorId: string, sourceEffectId: string, targetEffectId: string, authorizationApplied: boolean, disposition: string, secrets: string[], label: string}} expected - Safe response truth and private values.
 * @returns {Record<string, any>} - Parsed response.
 */
function assertSeaSuccessorOperatorView(serialized, source, target, expected) {
  const value = JSON.parse(serialized);
  assert.deepEqual(value, {
    schemaVersion: 8,
    kind: 'wharfie.execution-ledger.effect-successor',
    integrity: { verified: true },
    effectSuccessor: {
      successorId: expected.successorId,
      intent: 'retry',
      authorizationApplied: expected.authorizationApplied,
      source: {
        runId: source.run.runId,
        effectId: expected.sourceEffectId,
        status: source.run.status,
      },
      target: {
        runId: target.run.runId,
        effectId: expected.targetEffectId,
        status: target.run.status,
        disposition: expected.disposition,
      },
    },
    source: createExpectedSeaOperatorRunView(source),
    target: createExpectedSeaOperatorRunView(target),
  });
  for (const secret of [
    ...expected.secrets,
    'destinationEffectId',
    'requestDigest',
    'fencingToken',
    'coordinatorEpoch',
    'outcomeRef',
    'evidenceRef',
    'businessObservation',
    'contractDigest',
    'receiptDigest',
    '"planRef"',
    '"requestRef"',
    '"startRef"',
    '"payload"',
  ]) {
    assert.equal(
      serialized.includes(secret),
      false,
      `${expected.label} successor response disclosed ${secret}`,
    );
  }
  return value;
}

/**
 * Find one exact source-side successor authorization.
 * @param {Record<string, any>} source - Verified source aggregate.
 * @param {string} successorId - Stable public identity.
 * @param {number} expectedCount - Required matching event count.
 * @returns {Record<string, any> | null} - Retained authorization.
 */
function findSeaSuccessorAuthorization(source, successorId, expectedCount) {
  const events = source.events.filter(
    (event) =>
      event.type === 'effect-successor-authorized' &&
      event.payload?.authorization?.successorId === successorId,
  );
  assert.equal(events.length, expectedCount);
  return events[0]?.payload?.authorization || null;
}

/**
 * Derive the only target identity and authorization an exact retained source
 * can publish. This deliberately uses the installed package's derivation so a
 * crash before the cross-run transaction can prove every target-side record is
 * absent rather than merely waiting for a source event to reveal its ID.
 * @param {{createManagedEffectSuccessorAuthorization: (options: Record<string, any>) => Record<string, any>}} fixture - Installed successor-contract helper.
 * @param {Record<string, any>} source - Verified source aggregate after reconciliation.
 * @param {Record<string, any>} sourceRequest - Exact logical source request.
 * @param {{successorId: string, reason: string}} expected - Operator retry input.
 * @returns {Record<string, any>} - Deterministically derived authorization.
 */
function createExpectedSeaSuccessorAuthorization(
  fixture,
  source,
  sourceRequest,
  expected,
) {
  const sourceEffect = source.effects.find(
    (effect) => effect.effectId === SEA_SUCCESSOR_SOURCE_EFFECT_ID,
  );
  assert.ok(sourceEffect?.reconciliation);
  const sourceAttempt = source.attempts.find(
    (attempt) => attempt.attemptId === sourceEffect.requestedBy.attemptId,
  );
  assert.ok(sourceAttempt);
  const reconciliationEvents = source.events.filter(
    (event) =>
      event.type === 'uncertain-effect-reconciled' &&
      event.payload?.effect?.effectId === sourceEffect.effectId &&
      event.payload?.reconciliation?.reconciliationId ===
        sourceEffect.reconciliation.reconciliationId,
  );
  assert.equal(reconciliationEvents.length, 1);
  const reconciliationEvent = reconciliationEvents[0];
  return fixture.createManagedEffectSuccessorAuthorization({
    appId: source.run.appId,
    revisionId: source.run.revisionId,
    successorId: expected.successorId,
    reason: {
      kind: 'operator-managed-effect-successor-retry',
      successorId: expected.successorId,
      message: expected.reason,
    },
    source: {
      runId: source.run.runId,
      invocationId: sourceEffect.invocationId,
      attemptId: sourceAttempt.attemptId,
      effectId: sourceEffect.effectId,
      uncertaintyEventId: sourceEffect.reconciliation.uncertaintyEventId,
      uncertaintySequence: sourceEffect.reconciliation.uncertaintySequence,
      reconciliationEventId: reconciliationEvent.event_id,
      reconciliationSequence: reconciliationEvent.sequence,
      reconciliationId: sourceEffect.reconciliation.reconciliationId,
      disposition: 'NOT_APPLIED',
    },
    contract: {
      adapter: sourceEffect.adapter,
      destination: sourceEffect.destination,
      verifier: sourceEffect.verifier,
      substantiatedReplayProperties: sourceEffect.substantiatedReplayProperties,
    },
    request: sourceRequest,
  });
}

/**
 * Prove authorization advances only the source aggregate envelope while its
 * abandoned attempt and permanently decided effect remain byte-identical.
 * @param {Record<string, any>} before - Source before authorization.
 * @param {Record<string, any>} after - Source after authorization.
 * @param {{successorId: string, sourceEffectId: string, actor: Record<string, any>, coordinatorAuthority: Record<string, any>, reason: string, revisionId: string}} expected - Exact causal authority.
 * @returns {Record<string, any>} - Verified immutable authorization.
 */
function assertSeaSuccessorSourceAuthorization(before, after, expected) {
  assert.deepEqual(Object.keys(after).sort(), Object.keys(before).sort());
  assert.equal(before.run.status, 'BLOCKED');
  assert.equal(after.run.status, 'BLOCKED');
  assert.equal(before.invocations[0].status, 'UNCERTAIN');
  assert.equal(after.invocations[0].status, 'UNCERTAIN');
  assert.deepEqual(after.attempts, before.attempts);
  assert.deepEqual(after.effects, before.effects);
  assert.deepEqual(after.events.slice(0, before.events.length), before.events);
  assert.equal(after.events.length, before.events.length + 1);
  const event = after.events.at(-1);
  assert.equal(event.type, 'effect-successor-authorized');
  assert.deepEqual(event.actor, expected.actor);
  assert.equal(event.sequence, before.head.sequence + 1);
  assert.deepEqual(after.head, {
    ...before.head,
    version: before.head.version + 1,
    sequence: event.sequence,
  });
  assert.deepEqual(after.run, {
    ...before.run,
    version: before.run.version + 1,
    lastSequence: event.sequence,
    updatedAt: event.observed_at,
  });
  assert.deepEqual(after.invocations[0], {
    ...before.invocations[0],
    version: before.invocations[0].version + 1,
    lastSequence: event.sequence,
    updatedAt: event.observed_at,
  });
  const authorization = event.payload.authorization;
  assert.deepEqual(Object.keys(authorization).sort(), [
    'contract',
    'intent',
    'kind',
    'policy',
    'reason',
    'slotId',
    'source',
    'successorId',
    'target',
  ]);
  assert.equal(authorization.kind, 'effect-successor');
  assert.equal(authorization.intent, 'retry');
  assert.equal(authorization.successorId, expected.successorId);
  assert.deepEqual(authorization.policy, {
    kind: 'application-state-put-if-absent-not-applied-retry',
    version: 1,
  });
  assert.deepEqual(authorization.reason, {
    kind: 'operator-managed-effect-successor-retry',
    successorId: expected.successorId,
    message: expected.reason,
  });
  const sourceEffect = before.effects.find(
    (effect) => effect.effectId === expected.sourceEffectId,
  );
  assert.ok(sourceEffect?.reconciliation);
  assert.deepEqual(authorization.source, {
    runId: before.run.runId,
    invocationId: sourceEffect.invocationId,
    attemptId: before.attempts[0].attemptId,
    effectId: sourceEffect.effectId,
    uncertaintyEventId: sourceEffect.reconciliation.uncertaintyEventId,
    uncertaintySequence: sourceEffect.reconciliation.uncertaintySequence,
    reconciliationEventId: before.events.at(-1).event_id,
    reconciliationSequence: before.events.at(-1).sequence,
    reconciliationId: sourceEffect.reconciliation.reconciliationId,
    disposition: 'NOT_APPLIED',
  });
  assert.deepEqual(authorization.contract, {
    adapter: sourceEffect.adapter,
    destination: sourceEffect.destination,
    verifier: sourceEffect.verifier,
    substantiatedReplayProperties: sourceEffect.substantiatedReplayProperties,
  });
  assert.equal(authorization.target.revisionId, expected.revisionId);
  assert.notEqual(authorization.target.runId, before.run.runId);
  assert.notEqual(authorization.target.invocationId, sourceEffect.invocationId);
  assert.notEqual(authorization.target.effectId, sourceEffect.effectId);
  assert.notEqual(
    authorization.target.destinationEffectId,
    sourceEffect.destinationEffectId,
  );
  const coordinatorAuthority = {
    schemaVersion: expected.coordinatorAuthority.schemaVersion,
    appId: expected.coordinatorAuthority.appId,
    coordinatorId: expected.coordinatorAuthority.coordinatorId,
    authorityId: expected.coordinatorAuthority.authorityId,
    epoch: expected.coordinatorAuthority.epoch,
  };
  assert.deepEqual(event.payload.coordinatorAuthority, coordinatorAuthority);
  assert.deepEqual(event.payload, {
    run: after.run,
    invocation: after.invocations[0],
    authorization,
    coordinatorAuthority,
  });
  return authorization;
}

/**
 * Assert the exact finite target state retained at one successor boundary.
 * @param {Record<string, any>} target - Verified target aggregate.
 * @param {Record<string, any>} authorization - Immutable target trigger.
 * @param {{run: string, invocation: string, attempt: string | null, effect: string | null, events: string[]}} expected - Required lifecycle state.
 * @param {Record<string, any>} actor - Packaged operator authority.
 * @param {string} label - Assertion context.
 * @returns {void}
 */
function assertSeaSuccessorTargetState(
  target,
  authorization,
  expected,
  actor,
  label,
) {
  assert.equal(target.run.runId, authorization.target.runId);
  assert.deepEqual(target.run.trigger, authorization);
  assert.equal(target.run.status, expected.run);
  assert.equal(target.invocations.length, 1);
  assert.equal(
    target.invocations[0].invocationId,
    authorization.target.invocationId,
  );
  assert.equal(target.invocations[0].activityId, 'wharfie-effect-successor');
  assert.equal(target.invocations[0].status, expected.invocation);
  assert.equal(target.attempts.length, expected.attempt === null ? 0 : 1);
  assert.equal(target.attempts[0]?.status || null, expected.attempt);
  assert.equal(target.effects.length, expected.effect === null ? 0 : 1);
  assert.equal(target.effects[0]?.status || null, expected.effect);
  if (target.effects[0]) {
    assert.equal(target.effects[0].effectId, authorization.target.effectId);
    assert.equal(
      target.effects[0].destinationEffectId,
      authorization.target.destinationEffectId,
    );
  }
  assert.deepEqual(
    target.events.map((event) => event.type),
    expected.events,
    `${label} retained the wrong successor event vocabulary`,
  );
  assert.deepEqual(
    target.events.map((event) => event.actor),
    Array.from({ length: expected.events.length }, () => actor),
  );
}

/**
 * Assert that a target copies only the verified logical request into fresh,
 * target-owned durable authority. The source's old physical attempt must never
 * become the new run's fence, request envelope, or effect identity.
 * @param {{readExecutionPayload: (reference: Record<string, any>) => Promise<any>}} fixture - Installed payload reader.
 * @param {Record<string, any>} source - Verified source aggregate.
 * @param {Record<string, any>} target - Verified successor target aggregate.
 * @param {Record<string, any>} authorization - Immutable target trigger.
 * @param {Record<string, any>} sourceRequest - Exact logical source request.
 * @param {number} coordinatorEpoch - Exact coordinator epoch that started the target.
 * @param {string} label - Assertion context.
 * @returns {Promise<void>} - Resolves after every retained authority verifies.
 */
async function assertSeaSuccessorTargetAuthority(
  fixture,
  source,
  target,
  authorization,
  sourceRequest,
  coordinatorEpoch,
  label,
) {
  const [invocation] = target.invocations;
  assert.ok(invocation, `${label} has no successor invocation`);
  assert.deepEqual(target.run.requestRef, invocation.requestRef);
  assert.deepEqual(
    JSON.parse(
      JSON.stringify(await fixture.readExecutionPayload(target.run.requestRef)),
    ),
    JSON.parse(
      JSON.stringify({
        input: {
          effectRequest: {
            effectId: authorization.target.effectId,
            ...sourceRequest,
          },
        },
        callerMetadata: {},
      }),
    ),
  );
  const [effect] = target.effects;
  if (!effect) return;
  const attempt = target.attempts.find(
    (candidate) => candidate.attemptId === effect.requestedBy.attemptId,
  );
  assert.ok(attempt, `${label} effect has no matching target attempt`);
  const sourceAttempt = source.attempts.find(
    (candidate) => candidate.attemptId === authorization.source.attemptId,
  );
  assert.ok(sourceAttempt, `${label} source attempt disappeared`);
  assert.deepEqual(effect.adapter, authorization.contract.adapter);
  assert.deepEqual(effect.destination, authorization.contract.destination);
  assert.deepEqual(effect.verifier, authorization.contract.verifier);
  assert.deepEqual(
    effect.requestedReplayProperties,
    sourceRequest.requestedReplayProperties,
  );
  assert.deepEqual(
    effect.substantiatedReplayProperties,
    authorization.contract.substantiatedReplayProperties,
  );
  assert.deepEqual(
    await fixture.readExecutionPayload(effect.requestRef),
    sourceRequest,
  );
  assert.notEqual(attempt.attemptId, sourceAttempt.attemptId);
  assert.equal(attempt.generation, 1);
  assert.equal(invocation.generation, 1);
  assert.ok(Number.isSafeInteger(coordinatorEpoch) && coordinatorEpoch > 0);
  assert.equal(attempt.coordinatorEpoch, coordinatorEpoch);
  assert.notEqual(attempt.fencingToken, sourceAttempt.fencingToken);
  assert.deepEqual(effect.requestedBy, {
    attemptId: attempt.attemptId,
    generation: attempt.generation,
    coordinatorEpoch: attempt.coordinatorEpoch,
    fencingToken: attempt.fencingToken,
    protocolSequence: 1,
  });
  assert.deepEqual(effect.startedBy, {
    attemptId: attempt.attemptId,
    generation: attempt.generation,
    coordinatorEpoch: attempt.coordinatorEpoch,
    fencingToken: attempt.fencingToken,
  });
}

/**
 * Bind the direct terminal outcome and complete target-owned transcript to
 * the actual destination receipt. Reconciled terminal outcomes intentionally
 * use their separate reconciliation-evidence assertion instead.
 * @param {{payloadStoreId: string, readExecutionPayload: (reference: Record<string, any>) => Promise<any>}} fixture - Installed payload reader.
 * @param {Record<string, any>} target - Verified terminal successor target.
 * @param {Record<string, any>} authorization - Immutable target trigger.
 * @param {Record<string, any>} sourceRequest - Exact logical source request.
 * @param {{receipt: Record<string, any> | null}} destination - Physical destination truth.
 * @param {{files: {key: string, size: number, sha256: string}[]}} payloadStorage - Physical payload snapshot.
 * @param {string} label - Assertion context.
 * @returns {Promise<void>} - Resolves after terminal evidence verifies.
 */
async function assertSeaSuccessorTerminalOutcomeEvidence(
  fixture,
  target,
  authorization,
  sourceRequest,
  destination,
  payloadStorage,
  label,
) {
  if (
    !target.events.some((event) => event.type === 'effect-successor-terminal')
  ) {
    return;
  }
  assert.ok(destination.receipt, `${label} direct terminal has no receipt`);
  const [invocation] = target.invocations;
  const [attempt] = target.attempts;
  const [effect] = target.effects;
  assert.ok(invocation);
  assert.ok(attempt);
  assert.ok(effect);
  assert.equal(invocation.status, 'COMPLETED');
  assert.equal(attempt.status, 'COMPLETED');
  assert.equal(effect.status, 'COMPLETED');
  assert.ok(effect.outcomeRef, `${label} terminal has no outcome reference`);
  assert.ok(attempt.evidenceRef, `${label} terminal has no evidence reference`);
  const normalizedSourceRequest = JSON.parse(JSON.stringify(sourceRequest));
  const expectedOutcome = JSON.parse(
    JSON.stringify({
      destinationEffectId: authorization.target.destinationEffectId,
      adapter: authorization.contract.adapter,
      destination: authorization.contract.destination,
      verifier: authorization.contract.verifier,
      ok: true,
      result: { inserted: destination.receipt.inserted },
      substantiatedReplayProperties:
        authorization.contract.substantiatedReplayProperties,
      evidence: {
        kind: 'application-state-put-if-absent-receipt',
        version: 2,
        destinationEffectId: destination.receipt.destination_effect_id,
        contractDigest: destination.receipt.contract_digest,
        receiptDigest: destination.receipt.receipt_digest,
        businessRecordDigest: destination.receipt.business_record_digest,
        disposition: destination.receipt.outcome_code,
      },
    }),
  );
  const outcome = await readSeaPhysicalPayload(
    fixture,
    effect.outcomeRef,
    payloadStorage,
    'wharfie.execution.managed-effect-outcome.v2',
    `${label} outcome`,
  );
  assert.deepEqual(outcome, expectedOutcome);
  const evidence = await readSeaPhysicalPayload(
    fixture,
    attempt.evidenceRef,
    payloadStorage,
    'wharfie.execution.activity-evidence.v1',
    `${label} evidence`,
  );
  const expectedStart = {
    protocol: 'wharfie.activity',
    protocolVersion: 1,
    type: 'start',
    revisionId: authorization.target.revisionId,
    activityId: 'wharfie-effect-successor',
    runId: authorization.target.runId,
    invocationId: authorization.target.invocationId,
    attemptId: attempt.attemptId,
    fencingToken: attempt.fencingToken,
    input: {
      effectRequest: {
        effectId: authorization.target.effectId,
        ...normalizedSourceRequest,
      },
    },
    caller: { metadata: {} },
  };
  const expectedRequestFrame = {
    protocol: 'wharfie.activity',
    protocolVersion: 1,
    type: 'effect-request',
    attemptId: attempt.attemptId,
    sequence: 1,
    effectId: authorization.target.effectId,
    ...normalizedSourceRequest,
  };
  const expectedResultFrame = {
    protocol: 'wharfie.activity',
    protocolVersion: 1,
    type: 'effect-result',
    attemptId: attempt.attemptId,
    effectId: authorization.target.effectId,
    ok: true,
    result: expectedOutcome.result,
    substantiatedReplayProperties:
      authorization.contract.substantiatedReplayProperties,
    evidence: expectedOutcome.evidence,
  };
  const expectedTerminal = {
    protocol: 'wharfie.activity',
    protocolVersion: 1,
    type: 'completed',
    attemptId: attempt.attemptId,
    sequence: 2,
    result: expectedOutcome.result,
  };
  assert.equal(evidence.status, 'completed');
  assert.deepEqual(evidence.start, expectedStart);
  assert.deepEqual(evidence.frames, [
    expectedStart,
    expectedRequestFrame,
    expectedResultFrame,
    expectedTerminal,
  ]);
  assert.deepEqual(evidence.terminal, expectedTerminal);
  assert.deepEqual(invocation.terminal, {
    type: 'completed',
    attemptId: attempt.attemptId,
  });
}

/**
 * Assert destination truth for the successor's fresh physical identity.
 * @param {{receipt: Record<string, any> | null, resolution: Record<string, any> | null, business: Record<string, any> | null}} destination - Physical application-state truth.
 * @param {Record<string, any>} authorization - Immutable target identity.
 * @param {Record<string, any>} sourceRequest - Exact logical source request.
 * @param {string} appId - Application namespace.
 * @param {true | false | 'not-applied'} expectedOutcome - Expected destination state.
 * @param {{destinationEffectId: string, value: Record<string, any>} | null} [preexistingBusiness] - Independent writer that owns an already-present value.
 * @returns {void}
 */
function assertSeaSuccessorDestination(
  destination,
  authorization,
  sourceRequest,
  appId,
  expectedOutcome,
  preexistingBusiness = null,
) {
  if (expectedOutcome === false) {
    assert.deepEqual(destination, {
      receipt: null,
      resolution: null,
      business: null,
    });
    return;
  }
  if (expectedOutcome === 'not-applied') {
    assert.equal(destination.receipt, null);
    assert.equal(destination.business, null);
    assert.ok(destination.resolution);
    assert.equal(
      destination.resolution.destination_effect_id,
      authorization.target.destinationEffectId,
    );
    assert.equal(destination.resolution.operation, 'put-if-absent');
    assert.equal(destination.resolution.disposition, 'not-applied');
    assert.deepEqual(destination.resolution.business_observation, {
      kind: 'absent',
    });
    return;
  }
  const inserted = preexistingBusiness === null;
  assert.ok(destination.receipt);
  assert.ok(destination.business);
  assert.equal(destination.resolution, null);
  assert.deepEqual(
    {
      destinationEffectId: destination.receipt.destination_effect_id,
      outcomeCode: destination.receipt.outcome_code,
      inserted: destination.receipt.inserted,
      namespace: destination.business.namespace,
      logicalKey: destination.business.logical_key,
      createdBy: destination.business.created_by_destination_effect_id,
    },
    {
      destinationEffectId: authorization.target.destinationEffectId,
      outcomeCode: inserted ? 'inserted' : 'already-present',
      inserted,
      namespace: appId,
      logicalKey: sourceRequest.input.key,
      createdBy: inserted
        ? authorization.target.destinationEffectId
        : preexistingBusiness.destinationEffectId,
    },
  );
  assert.deepEqual(
    destination.business.value,
    inserted
      ? JSON.parse(JSON.stringify(sourceRequest.input.value))
      : preexistingBusiness.value,
  );
  if (inserted) {
    assert.equal(
      destination.business.contract_digest,
      destination.receipt.contract_digest,
    );
  } else {
    assert.notEqual(
      destination.business.contract_digest,
      destination.receipt.contract_digest,
    );
  }
  assert.equal(
    destination.business.record_digest,
    destination.receipt.business_record_digest,
  );
}

/**
 * Prove the public packaged successor command preserves its dedicated
 * lifecycle across every durable publication and transaction boundary. Every
 * execution is the relocated SEA with Node absent from PATH; host-side imports
 * only seed and independently read durable truth.
 * @param {{artifactPath: string, appId: string, cleanEnvironment: Record<string, string>, installedPackageRoot: string, revisionId: string, root: string}} options - Matrix inputs.
 * @returns {Promise<void>} - Resolves after all six crash/recovery cases pass.
 */
async function verifyRelocatedSeaManagedEffectSuccessorCrashMatrix(options) {
  mkdirSync(options.root, { recursive: true, mode: 0o700 });
  try {
    for (const [
      scenarioIndex,
      scenario,
    ] of SEA_SUCCESSOR_CRASH_CASES.entries()) {
      const caseId = `case-${scenarioIndex + 1}`;
      const caseRoot = path.join(options.root, scenario.boundary);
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
      const markerPath = path.join(
        caseRoot,
        'authored-activity-must-not-run.json',
      );
      const packagedActor = {
        kind: 'packaged-operator',
        id: options.revisionId,
      };
      const successorId = `sea-${caseId}`;
      const sourceReconciliationId = `source-${caseId}`;
      const targetReconciliationId = `target-${caseId}`;
      const sourceReason = `sea-private-source-${randomUUID()}`;
      const retryReason = `sea-private-successor-${randomUUID()}`;
      const targetReason = `sea-private-target-${randomUUID()}`;
      const staleEndpoints = new Set();
      mkdirSync(caseRoot, { recursive: true, mode: 0o700 });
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
      // The packaged operator is source-free, so setup, execution, recovery,
      // and reconciliation must never enter authored app CLI or activity
      // dispatch.
      const operatorForbiddenTargets = [
        {
          name: 'authored-activity-dispatch',
          target: SEA_ACTIVITY_DISPATCH_BREAKPOINT,
        },
        {
          name: 'authored-app-cli-dispatch',
          target: SEA_APP_CLI_DISPATCH_BREAKPOINT,
        },
      ];
      /** @type {ReturnType<typeof spawnInspectorPausedProcess> | undefined} */
      let service;
      /** @type {Record<string, any> | undefined} */
      let inspector;
      try {
        const unavailableNode = spawnSync('node', ['--version'], {
          encoding: 'utf8',
          env: environment,
        });
        assert.equal(
          /** @type {NodeJS.ErrnoException | undefined} */ (
            unavailableNode.error
          )?.code,
          'ENOENT',
          `${scenario.label} unexpectedly exposes Node on PATH`,
        );

        const batch = await fixture.createApplicationStateRecoveryBatchRun(
          options.appId,
          `sea-source-${caseId}`,
          [
            {
              effectId: SEA_SUCCESSOR_SOURCE_EFFECT_ID,
              state: 'STARTED_ABSENT',
            },
          ],
        );
        const sourceEffectFixture = batch.effects[0];
        const sourceRecoveryArgs = [
          'wharfie',
          'recover',
          '--run-id',
          batch.runId,
          '--confirm-runner-stopped',
          '--json',
        ];
        const sourceRecovery = await runInspectorGuardedSeaJson(
          options.artifactPath,
          sourceRecoveryArgs,
          {
            cwd: caseRoot,
            env: environment,
            installedPackageRoot: options.installedPackageRoot,
            label: `${scenario.label} source recovery setup`,
            forbiddenTargets: operatorForbiddenTargets,
          },
        );
        assertManagedEffectBatchRecoveryView(sourceRecovery.serialized, batch, {
          adapter: fixture.ApplicationStateAdapterDescriptor,
          actor: packagedActor,
        });
        const sourceReconciliationArgs = [
          'wharfie',
          'reconcile-effect',
          '--run-id',
          batch.runId,
          '--effect-id',
          SEA_SUCCESSOR_SOURCE_EFFECT_ID,
          '--reconciliation-id',
          sourceReconciliationId,
          '--confirm-runner-stopped',
          '--reason',
          sourceReason,
          '--json',
        ];
        const sourceBeforeReconciliation = await fixture.readRun(batch.runId);
        assert.ok(sourceBeforeReconciliation);
        const sourceReconciliation = await runInspectorGuardedSeaJson(
          options.artifactPath,
          sourceReconciliationArgs,
          {
            cwd: caseRoot,
            env: environment,
            installedPackageRoot: options.installedPackageRoot,
            label: `${scenario.label} source not-applied setup`,
            forbiddenTargets: operatorForbiddenTargets,
          },
        );
        const sourceBeforeRetry = await fixture.readRun(batch.runId);
        assert.ok(sourceBeforeRetry);
        const sourceAuthority = assertUncertainManagedEffectReconciliationRun(
          sourceBeforeReconciliation,
          sourceBeforeRetry,
          batch,
          {
            effectId: SEA_SUCCESSOR_SOURCE_EFFECT_ID,
            reconciliationId: sourceReconciliationId,
            status: 'NOT_APPLIED',
            actor: packagedActor,
            reason: sourceReason,
            verifier: fixture.ApplicationStateReconciliationVerifierDescriptor,
          },
        );
        assertManagedEffectReconciliationView(
          sourceReconciliation.serialized,
          batch,
          sourceBeforeRetry,
          {
            effectId: SEA_SUCCESSOR_SOURCE_EFFECT_ID,
            reconciliationId: sourceReconciliationId,
            status: 'NOT_APPLIED',
            changed: true,
            privateReason: sourceReason,
            adapter: fixture.ApplicationStateAdapterDescriptor,
            extraSecrets: [applicationStatePath, controlPath],
          },
        );
        const sourceDestination = await fixture.readApplicationStateDestination(
          options.appId,
          sourceEffectFixture.destinationEffectId,
          sourceEffectFixture.requestKey,
        );
        const sourcePayload = readPayloadStorageSnapshotForRuns(payloadPath, [
          sourceBeforeRetry,
        ]);
        assert.deepEqual(sourcePayload.orphans, []);
        await assertManagedEffectReconciliationPayload(
          fixture,
          sourceAuthority.effect,
          sourceDestination,
          sourcePayload,
        );
        const sourceEffect = sourceBeforeRetry.effects.find(
          (effect) => effect.effectId === SEA_SUCCESSOR_SOURCE_EFFECT_ID,
        );
        assert.ok(sourceEffect);
        const sourceRequest = await fixture.readExecutionPayload(
          sourceEffect.requestRef,
        );
        assert.equal(sourceRequest.input.key, sourceEffectFixture.requestKey);
        const expectedAuthorization = createExpectedSeaSuccessorAuthorization(
          fixture,
          sourceBeforeRetry,
          sourceRequest,
          { successorId, reason: retryReason },
        );
        const expectedTargetRequest = {
          input: {
            effectRequest: {
              effectId: expectedAuthorization.target.effectId,
              ...sourceRequest,
            },
          },
          callerMetadata: {},
        };
        const expectedTargetRequestRef =
          fixture.createExecutionPayloadReference({
            bytes: fixture.encodeCanonicalJsonPayload(expectedTargetRequest),
            payloadSchema: 'wharfie.execution.activity-request.v1',
            storeId: fixture.payloadStoreId,
          });
        const directoryBeforeRetry = await fixture.listRunDirectory(
          options.appId,
        );
        const preexistingBusiness = scenario.preexistingBusiness
          ? await fixture.writeApplicationStateExternalValue(
              options.appId,
              sourceEffectFixture.requestKey,
              {
                writer: 'sea-external-writer',
                credential: `sea-external-state-secret-${caseId}`,
              },
              caseId,
              batch.storeId,
            )
          : null;
        if (preexistingBusiness) {
          assert.deepEqual(preexistingBusiness.outcome.result, {
            inserted: true,
          });
        }
        assert.equal(await lifecycle.readOwnership(), null);
        assert.equal(existsSync(markerPath), false);

        const retryArgs = [
          'wharfie',
          'retry-effect',
          '--run-id',
          batch.runId,
          '--effect-id',
          SEA_SUCCESSOR_SOURCE_EFFECT_ID,
          '--successor-id',
          successorId,
          '--confirm-runner-stopped',
          '--reason',
          retryReason,
          '--json',
        ];
        service = spawnInspectorPausedProcess(options.artifactPath, retryArgs, {
          cwd: caseRoot,
          env: environment,
          timeoutMs: CRASH_RECOVERY_TIMEOUT_MS,
        });
        inspector = await attachSeaInspector(service, {
          timeoutMs: CRASH_RECOVERY_TIMEOUT_MS,
        });
        const adapterBreakpoint = await inspector.setSourceBreakpoint(
          'successor-adapter-entry',
          bindInstalledBreakpointSource(
            options.installedPackageRoot,
            SEA_CRASH_ADAPTER_BREAKPOINT,
          ),
        );
        const writeBreakpoint = await inspector.setSourceBreakpoint(
          'successor-application-state-write',
          bindInstalledBreakpointSource(
            options.installedPackageRoot,
            SEA_CRASH_DESTINATION_TRANSACTION_BREAKPOINT,
          ),
        );
        const targetBreakpoint = await inspector.setSourceBreakpoint(
          scenario.boundary,
          bindInstalledBreakpointSource(
            options.installedPackageRoot,
            scenario.breakpoint,
          ),
        );
        const forbiddenBreakpoints = await Promise.all(
          operatorForbiddenTargets.map(
            async ({ name, target }) =>
              await inspector.setSourceBreakpoint(
                name,
                bindInstalledBreakpointSource(
                  options.installedPackageRoot,
                  target,
                ),
              ),
          ),
        );
        assert.deepEqual(
          await resumeToSeaSuccessorCrashBoundary(
            inspector,
            service,
            scenario,
            adapterBreakpoint,
            writeBreakpoint,
            targetBreakpoint,
            forbiddenBreakpoints,
          ),
          {
            adapterEntries: scenario.adapterEntries,
            applicationStateWrites: scenario.applicationStateWrites,
          },
        );
        assert.equal(
          service.getOutput().stdout,
          '',
          `${scenario.label} returned a response before its crash boundary`,
        );
        assert.equal(existsSync(markerPath), false);

        const ownershipAtBoundary = await lifecycle.readOwnership();
        assert.ok(ownershipAtBoundary, `${scenario.label} has no owner`);
        assert.equal(ownershipAtBoundary.appId, options.appId);
        assert.equal(ownershipAtBoundary.ownerKind, 'manual');
        // The paused retry holds the store, so the public inspect runs only
        // after its SIGKILL (afterSigkill, below) and must match this read.
        const coordinatorAtBoundary = await fixture.readCoordinatorAuthority(
          options.appId,
        );
        assert.equal(coordinatorAtBoundary?.status, 'ACTIVE');
        assert.equal(
          coordinatorAtBoundary.coordinatorId,
          ownershipAtBoundary.sessionId,
        );
        let targetCoordinatorEpoch = coordinatorAtBoundary.epoch;
        const sourceAtBoundary = await fixture.readRun(batch.runId);
        assert.ok(sourceAtBoundary);
        let authorization;
        let targetAtBoundary = null;
        if (!scenario.authorizationCommitted) {
          assert.deepEqual(sourceAtBoundary, sourceBeforeRetry);
          assert.equal(
            findSeaSuccessorAuthorization(sourceAtBoundary, successorId, 0),
            null,
          );
          assert.equal(
            await fixture.readRun(expectedAuthorization.target.runId),
            null,
          );
          assert.deepEqual(
            await fixture.readRawLedgerRunRows(
              expectedAuthorization.target.runId,
            ),
            [],
          );
          assert.deepEqual(
            await fixture.listRunDirectory(options.appId),
            directoryBeforeRetry,
          );
          assert.equal(
            await fixture.readSuccessorIdentity(options.appId, successorId),
            null,
          );
        } else {
          authorization = assertSeaSuccessorSourceAuthorization(
            sourceBeforeRetry,
            sourceAtBoundary,
            {
              successorId,
              sourceEffectId: SEA_SUCCESSOR_SOURCE_EFFECT_ID,
              actor: packagedActor,
              coordinatorAuthority: coordinatorAtBoundary,
              reason: retryReason,
              revisionId: options.revisionId,
            },
          );
          assert.deepEqual(authorization, expectedAuthorization);
          targetAtBoundary = await fixture.readRun(authorization.target.runId);
          assert.ok(targetAtBoundary);
          assertSeaSuccessorTargetState(
            targetAtBoundary,
            authorization,
            scenario.target,
            packagedActor,
            scenario.label,
          );
          await assertSeaSuccessorTargetAuthority(
            fixture,
            sourceBeforeRetry,
            targetAtBoundary,
            authorization,
            sourceRequest,
            targetCoordinatorEpoch,
            scenario.label,
          );
        }
        const destinationAtBoundary = authorization
          ? await fixture.readApplicationStateDestination(
              options.appId,
              authorization.target.destinationEffectId,
              sourceEffectFixture.requestKey,
            )
          : null;
        if (destinationAtBoundary) {
          assertSeaSuccessorDestination(
            destinationAtBoundary,
            authorization,
            sourceRequest,
            options.appId,
            scenario.destinationApplied,
            preexistingBusiness,
          );
        }
        const payloadAtBoundary = readPayloadStorageSnapshotForRuns(
          payloadPath,
          [sourceAtBoundary, ...(targetAtBoundary ? [targetAtBoundary] : [])],
        );
        assert.equal(payloadAtBoundary.orphans.length, scenario.orphanPayloads);
        assert.equal(
          payloadAtBoundary.physical.length,
          payloadAtBoundary.reachable.length + scenario.orphanPayloads,
        );
        assert.deepEqual(
          payloadAtBoundary.files.filter((file) =>
            sourcePayload.physical.includes(file.key),
          ),
          sourcePayload.files,
          `${scenario.label} rewrote preexisting immutable payloads`,
        );
        let preauthorizationRequestKey;
        if (!scenario.authorizationCommitted) {
          const added = payloadAtBoundary.physical.filter(
            (key) => !sourcePayload.physical.includes(key),
          );
          assert.deepEqual(
            payloadAtBoundary.reachable,
            sourcePayload.reachable,
          );
          assert.deepEqual(added, [expectedTargetRequestRef.storage.key]);
          assert.deepEqual(payloadAtBoundary.orphans, [
            expectedTargetRequestRef.storage.key,
          ]);
          assert.deepEqual(
            JSON.parse(
              JSON.stringify(
                await fixture.readExecutionPayload(expectedTargetRequestRef),
              ),
            ),
            JSON.parse(JSON.stringify(expectedTargetRequest)),
          );
          preauthorizationRequestKey = expectedTargetRequestRef.storage.key;
        }
        const terminalPayloadKeys =
          scenario.boundary === 'successor-terminal-payloads-published'
            ? [...payloadAtBoundary.orphans]
            : [];

        const staleEndpoint = lifecycle.getSessionEndpoint(
          ownershipAtBoundary.sessionId,
          sessionPath,
        );
        staleEndpoints.add(staleEndpoint);
        assert.equal(existsSync(staleEndpoint), true);
        const killed = await signalResidentService(service, 'SIGKILL');
        assert.deepEqual(killed, { code: null, signal: 'SIGKILL' });
        inspector.close();
        inspector = undefined;
        service = undefined;
        assert.deepEqual(await lifecycle.readOwnership(), ownershipAtBoundary);
        assert.deepEqual(await fixture.readRun(batch.runId), sourceAtBoundary);
        if (!scenario.authorizationCommitted) {
          assert.equal(
            await fixture.readRun(expectedAuthorization.target.runId),
            null,
          );
          assert.deepEqual(
            await fixture.readRawLedgerRunRows(
              expectedAuthorization.target.runId,
            ),
            [],
          );
          assert.deepEqual(
            await fixture.listRunDirectory(options.appId),
            directoryBeforeRetry,
          );
          assert.equal(
            await fixture.readSuccessorIdentity(options.appId, successorId),
            null,
          );
        } else if (authorization) {
          assert.deepEqual(
            await fixture.readRun(authorization.target.runId),
            targetAtBoundary,
          );
        }
        assert.deepEqual(
          readPayloadStorageSnapshotForRuns(payloadPath, [
            sourceAtBoundary,
            ...(targetAtBoundary ? [targetAtBoundary] : []),
          ]),
          payloadAtBoundary,
        );
        if (authorization) {
          assert.deepEqual(
            await fixture.readApplicationStateDestination(
              options.appId,
              authorization.target.destinationEffectId,
              sourceEffectFixture.requestKey,
            ),
            destinationAtBoundary,
          );
        }

        const coordinatorHandoff = seaCoordinatorHandoff.afterSigkill({
          artifactPath: options.artifactPath,
          appId: options.appId,
          cwd: caseRoot,
          env: environment,
          label: `${scenario.label} killed-owner handoff`,
          exit: killed,
          ownership: ownershipAtBoundary,
        });
        assert.deepEqual(
          coordinatorHandoff.observedAuthority,
          coordinatorAtBoundary,
          `${scenario.label} changed coordinator authority across SIGKILL`,
        );

        const commonSecrets = [
          ...batch.secrets,
          sourceEffectFixture.destinationEffectId,
          sourceEffectFixture.requestKey,
          batch.storeId,
          sourceReason,
          retryReason,
          targetReason,
          applicationStatePath,
          controlPath,
          ...(preexistingBusiness
            ? [
                preexistingBusiness.destinationEffectId,
                preexistingBusiness.value.credential,
              ]
            : []),
        ];
        let finalSource;
        let finalTarget;
        let finalDestination;
        let finalPayload;
        let finalDisposition;

        if (
          scenario.boundary === 'successor-target-request-published' ||
          scenario.boundary === 'successor-authorization-committed'
        ) {
          targetCoordinatorEpoch = coordinatorHandoff.resultAuthority.epoch + 1;
          const continuation = await runInspectorGuardedSeaJson(
            options.artifactPath,
            retryArgs,
            {
              cwd: caseRoot,
              env: environment,
              installedPackageRoot: options.installedPackageRoot,
              label: `${scenario.label} restart completion`,
              forbiddenTargets: operatorForbiddenTargets,
              allowedAdapterEntries: 1,
              allowedApplicationStateWrites: 1,
              writeBreakpointTarget:
                SEA_CRASH_DESTINATION_TRANSACTION_BREAKPOINT,
            },
          );
          const completedCoordinator = seaCoordinatorHandoff.assertReleased({
            artifactPath: options.artifactPath,
            appId: options.appId,
            cwd: caseRoot,
            env: environment,
            label: `${scenario.label} completed coordinator`,
          });
          assert.equal(completedCoordinator.epoch, targetCoordinatorEpoch);
          finalSource = await fixture.readRun(batch.runId);
          assert.ok(finalSource);
          if (!scenario.authorizationCommitted) {
            authorization = assertSeaSuccessorSourceAuthorization(
              sourceBeforeRetry,
              finalSource,
              {
                successorId,
                sourceEffectId: SEA_SUCCESSOR_SOURCE_EFFECT_ID,
                actor: packagedActor,
                coordinatorAuthority: completedCoordinator,
                reason: retryReason,
                revisionId: options.revisionId,
              },
            );
            assert.deepEqual(authorization, expectedAuthorization);
          } else {
            assert.deepEqual(finalSource, sourceAtBoundary);
          }
          finalTarget = await fixture.readRun(authorization.target.runId);
          assert.ok(finalTarget);
          assertSeaSuccessorTargetState(
            finalTarget,
            authorization,
            {
              run: 'COMPLETED',
              invocation: 'COMPLETED',
              attempt: 'COMPLETED',
              effect: 'COMPLETED',
              events: [
                'effect-successor-run-created',
                'effect-successor-started',
                'effect-successor-terminal',
              ],
            },
            packagedActor,
            `${scenario.label} completed target`,
          );
          await assertSeaSuccessorTargetAuthority(
            fixture,
            sourceBeforeRetry,
            finalTarget,
            authorization,
            sourceRequest,
            targetCoordinatorEpoch,
            `${scenario.label} completed target`,
          );
          finalDestination = await fixture.readApplicationStateDestination(
            options.appId,
            authorization.target.destinationEffectId,
            sourceEffectFixture.requestKey,
          );
          assertSeaSuccessorDestination(
            finalDestination,
            authorization,
            sourceRequest,
            options.appId,
            true,
            preexistingBusiness,
          );
          finalPayload = readPayloadStorageSnapshotForRuns(payloadPath, [
            finalSource,
            finalTarget,
          ]);
          assert.deepEqual(finalPayload.orphans, []);
          if (preauthorizationRequestKey) {
            assert.deepEqual(
              finalTarget.run.requestRef,
              expectedTargetRequestRef,
              'restart did not reuse the pre-authorization request payload',
            );
            assert.ok(
              finalPayload.reachable.includes(preauthorizationRequestKey),
            );
            assert.deepEqual(
              finalPayload.files.find(
                (file) => file.key === preauthorizationRequestKey,
              ),
              payloadAtBoundary.files.find(
                (file) => file.key === preauthorizationRequestKey,
              ),
            );
          }
          assertSeaSuccessorOperatorView(
            continuation.serialized,
            finalSource,
            finalTarget,
            {
              successorId,
              sourceEffectId: SEA_SUCCESSOR_SOURCE_EFFECT_ID,
              targetEffectId: authorization.target.effectId,
              authorizationApplied: !scenario.authorizationCommitted,
              disposition: 'completed',
              secrets: [
                ...commonSecrets,
                authorization.target.destinationEffectId,
              ],
              label: `${scenario.label} continuation`,
            },
          );
          for (const secret of commonSecrets) {
            assert.equal(continuation.stderr.includes(secret), false);
          }
          finalDisposition = 'completed';
        } else {
          if (scenario.boundary !== 'successor-atomic-terminal-committed') {
            const retained = await runInspectorGuardedSeaJson(
              options.artifactPath,
              retryArgs,
              {
                cwd: caseRoot,
                env: environment,
                installedPackageRoot: options.installedPackageRoot,
                label: `${scenario.label} retained pre-recovery replay`,
                forbiddenTargets: operatorForbiddenTargets,
                expectedExitCode: 1,
                writeBreakpointTarget:
                  SEA_CRASH_DESTINATION_TRANSACTION_BREAKPOINT,
              },
            );
            assertSeaSuccessorOperatorView(
              retained.serialized,
              sourceAtBoundary,
              targetAtBoundary,
              {
                successorId,
                sourceEffectId: SEA_SUCCESSOR_SOURCE_EFFECT_ID,
                targetEffectId: authorization.target.effectId,
                authorizationApplied: false,
                disposition: 'in-progress',
                secrets: [
                  ...commonSecrets,
                  authorization.target.destinationEffectId,
                ],
                label: `${scenario.label} retained replay`,
              },
            );
            assert.match(retained.stderr, /already in progress/i);
            for (const secret of commonSecrets) {
              assert.equal(retained.stderr.includes(secret), false);
            }
            assert.deepEqual(
              await fixture.readRun(batch.runId),
              sourceAtBoundary,
            );
            assert.deepEqual(
              await fixture.readRun(authorization.target.runId),
              targetAtBoundary,
            );
          }

          const recoveryArgs = [
            'wharfie',
            'recover',
            '--run-id',
            authorization.target.runId,
            '--confirm-runner-stopped',
            '--json',
          ];
          const recovery = await runInspectorGuardedSeaJson(
            options.artifactPath,
            recoveryArgs,
            {
              cwd: caseRoot,
              env: environment,
              installedPackageRoot: options.installedPackageRoot,
              label: `${scenario.label} target recovery`,
              forbiddenTargets: operatorForbiddenTargets,
            },
          );
          const recoveredTarget = await fixture.readRun(
            authorization.target.runId,
          );
          assert.ok(recoveredTarget);
          if (scenario.boundary === 'successor-atomic-terminal-committed') {
            assert.deepEqual(recoveredTarget, targetAtBoundary);
            assert.deepEqual(JSON.parse(recovery.serialized), {
              ...createExpectedSeaOperatorRunView(
                recoveredTarget,
                'wharfie.execution-ledger.recovery',
              ),
              recovery: { action: 'none', changed: false },
            });
            finalSource = sourceAtBoundary;
            finalTarget = recoveredTarget;
            finalDestination = destinationAtBoundary;
            finalPayload = payloadAtBoundary;
            finalDisposition = 'completed';
          } else {
            assertSeaSuccessorTargetState(
              recoveredTarget,
              authorization,
              {
                run: 'BLOCKED',
                invocation: 'UNCERTAIN',
                attempt: 'ABANDONED',
                effect: 'UNCERTAIN',
                events: [
                  'effect-successor-run-created',
                  'effect-successor-started',
                  'effect-successor-interrupted',
                ],
              },
              packagedActor,
              `${scenario.label} recovered target`,
            );
            await assertSeaSuccessorTargetAuthority(
              fixture,
              sourceBeforeRetry,
              recoveredTarget,
              authorization,
              sourceRequest,
              targetCoordinatorEpoch,
              `${scenario.label} recovered target`,
            );
            assert.deepEqual(JSON.parse(recovery.serialized), {
              ...createExpectedSeaOperatorRunView(
                recoveredTarget,
                'wharfie.execution-ledger.recovery',
              ),
              recovery: {
                action: 'marked-successor-uncertain',
                changed: true,
              },
            });
            assert.deepEqual(
              readPayloadStorageSnapshotForRuns(payloadPath, [
                sourceAtBoundary,
                recoveredTarget,
              ]),
              payloadAtBoundary,
              `${scenario.label} recovery published payloads`,
            );
            assert.deepEqual(
              await fixture.readApplicationStateDestination(
                options.appId,
                authorization.target.destinationEffectId,
                sourceEffectFixture.requestKey,
              ),
              destinationAtBoundary,
            );

            const reconciliationArgs = [
              'wharfie',
              'reconcile-effect',
              '--run-id',
              authorization.target.runId,
              '--effect-id',
              authorization.target.effectId,
              '--reconciliation-id',
              targetReconciliationId,
              '--confirm-runner-stopped',
              '--reason',
              targetReason,
              '--json',
            ];
            const reconciliation = await runInspectorGuardedSeaJson(
              options.artifactPath,
              reconciliationArgs,
              {
                cwd: caseRoot,
                env: environment,
                installedPackageRoot: options.installedPackageRoot,
                label: `${scenario.label} target reconciliation`,
                forbiddenTargets: operatorForbiddenTargets,
              },
            );
            finalSource = await fixture.readRun(batch.runId);
            finalTarget = await fixture.readRun(authorization.target.runId);
            assert.ok(finalSource);
            assert.ok(finalTarget);
            assert.deepEqual(finalSource, sourceAtBoundary);
            const completed = scenario.destinationApplied;
            assertSeaSuccessorTargetState(
              finalTarget,
              authorization,
              {
                run: completed ? 'COMPLETED' : 'FAILED',
                invocation: completed ? 'COMPLETED' : 'FAILED',
                attempt: 'ABANDONED',
                effect: completed ? 'COMPLETED' : 'NOT_APPLIED',
                events: [
                  'effect-successor-run-created',
                  'effect-successor-started',
                  'effect-successor-interrupted',
                  'effect-successor-reconciled',
                ],
              },
              packagedActor,
              `${scenario.label} reconciled target`,
            );
            await assertSeaSuccessorTargetAuthority(
              fixture,
              sourceBeforeRetry,
              finalTarget,
              authorization,
              sourceRequest,
              targetCoordinatorEpoch,
              `${scenario.label} reconciled target`,
            );
            assert.deepEqual(finalTarget.attempts, recoveredTarget.attempts);
            assert.deepEqual(JSON.parse(reconciliation.serialized), {
              ...createExpectedSeaOperatorRunView(
                finalTarget,
                'wharfie.execution-ledger.effect-reconciliation',
              ),
              effectReconciliation: {
                reconciliationId: targetReconciliationId,
                effectId: authorization.target.effectId,
                status: completed ? 'COMPLETED' : 'NOT_APPLIED',
                changed: true,
              },
            });
            finalDestination = await fixture.readApplicationStateDestination(
              options.appId,
              authorization.target.destinationEffectId,
              sourceEffectFixture.requestKey,
            );
            assertSeaSuccessorDestination(
              finalDestination,
              authorization,
              sourceRequest,
              options.appId,
              completed ? true : 'not-applied',
              preexistingBusiness,
            );
            finalPayload = readPayloadStorageSnapshotForRuns(payloadPath, [
              finalSource,
              finalTarget,
            ]);
            await assertManagedEffectReconciliationPayload(
              fixture,
              finalTarget.effects[0],
              finalDestination,
              finalPayload,
            );
            if (scenario.boundary === 'successor-terminal-payloads-published') {
              assert.deepEqual(
                finalPayload.physical,
                payloadAtBoundary.physical,
              );
              assert.deepEqual(finalPayload.files, payloadAtBoundary.files);
              assert.equal(finalPayload.orphans.length, 1);
              const reusedOutcomeKey =
                finalTarget.effects[0].reconciliation.evidenceRef.storage.key;
              assert.equal(
                finalTarget.effects[0].outcomeRef.storage.key,
                reusedOutcomeKey,
              );
              assert.ok(terminalPayloadKeys.includes(reusedOutcomeKey));
              assert.deepEqual(
                finalPayload.orphans,
                terminalPayloadKeys.filter((key) => key !== reusedOutcomeKey),
              );
            } else {
              assert.deepEqual(finalPayload.orphans, []);
            }
            finalDisposition = completed ? 'completed' : 'failed';
          }
        }

        assert.ok(authorization);
        assert.ok(finalSource);
        assert.ok(finalTarget);
        assert.ok(finalDestination);
        assert.ok(finalPayload);
        assert.deepEqual(authorization, expectedAuthorization);
        await assertSeaSuccessorTargetAuthority(
          fixture,
          sourceBeforeRetry,
          finalTarget,
          authorization,
          sourceRequest,
          targetCoordinatorEpoch,
          `${scenario.label} final target`,
        );
        await assertSeaSuccessorTerminalOutcomeEvidence(
          fixture,
          finalTarget,
          authorization,
          sourceRequest,
          finalDestination,
          finalPayload,
          `${scenario.label} final terminal`,
        );
        assert.deepEqual(
          findSeaSuccessorAuthorization(finalSource, successorId, 1),
          authorization,
        );
        const beforeFinalReplay = {
          source: finalSource,
          target: finalTarget,
          destination: finalDestination,
          payload: finalPayload,
        };
        const finalReplay = await runInspectorGuardedSeaJson(
          options.artifactPath,
          retryArgs,
          {
            cwd: caseRoot,
            env: environment,
            installedPackageRoot: options.installedPackageRoot,
            label: `${scenario.label} terminal replay`,
            forbiddenTargets: operatorForbiddenTargets,
            expectedExitCode: finalDisposition === 'failed' ? 1 : 0,
            writeBreakpointTarget: SEA_CRASH_DESTINATION_TRANSACTION_BREAKPOINT,
          },
        );
        assertSeaSuccessorOperatorView(
          finalReplay.serialized,
          finalSource,
          finalTarget,
          {
            successorId,
            sourceEffectId: SEA_SUCCESSOR_SOURCE_EFFECT_ID,
            targetEffectId: authorization.target.effectId,
            authorizationApplied: false,
            disposition: finalDisposition,
            secrets: [
              ...commonSecrets,
              authorization.target.destinationEffectId,
            ],
            label: `${scenario.label} terminal replay`,
          },
        );
        if (finalDisposition === 'failed') {
          assert.match(finalReplay.stderr, /finished FAILED/i);
        }
        for (const secret of commonSecrets) {
          assert.equal(finalReplay.stderr.includes(secret), false);
        }
        assert.deepEqual(
          await fixture.readRun(batch.runId),
          beforeFinalReplay.source,
        );
        assert.deepEqual(
          await fixture.readRun(authorization.target.runId),
          beforeFinalReplay.target,
        );
        assert.deepEqual(
          await fixture.readApplicationStateDestination(
            options.appId,
            authorization.target.destinationEffectId,
            sourceEffectFixture.requestKey,
          ),
          beforeFinalReplay.destination,
        );
        assert.deepEqual(
          readPayloadStorageSnapshotForRuns(payloadPath, [
            beforeFinalReplay.source,
            beforeFinalReplay.target,
          ]),
          beforeFinalReplay.payload,
        );
        const finalSourceDestination =
          await fixture.readApplicationStateDestination(
            options.appId,
            sourceEffectFixture.destinationEffectId,
            sourceEffectFixture.requestKey,
          );
        assert.deepEqual(
          {
            receipt: finalSourceDestination.receipt,
            resolution: finalSourceDestination.resolution,
          },
          {
            receipt: sourceDestination.receipt,
            resolution: sourceDestination.resolution,
          },
          `${scenario.label} rewrote the source effect disposition`,
        );
        assert.deepEqual(
          finalSourceDestination.business,
          finalDestination.business,
          `${scenario.label} did not retain one shared successor business row`,
        );
        assert.equal(await lifecycle.readOwnership(), null);
        assert.equal(existsSync(staleEndpoint), true);
        assert.equal(existsSync(markerPath), false);
      } finally {
        inspector?.close();
        await stopResidentServiceForCleanup(service);
        for (const endpoint of staleEndpoints)
          rmSync(endpoint, { force: true });
        rmSync(caseRoot, { recursive: true, force: true });
      }
    }
  } finally {
    rmSync(options.root, { recursive: true, force: true });
  }
}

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
 * Prove that a moved SEA persists one timer decision across resident death,
 * consumes only its current signal wait, and resumes the exact next activity.
 * The clean environment deliberately exposes no Node executable on PATH.
 * @param {{artifactPath: string, appId: string, cleanEnvironment: Record<string, string>, installedPackageRoot: string, revisionId: string, root: string}} options - Packaged workflow inputs.
 * @returns {Promise<void>} - Resolves after exact replay and cleanup checks.
 */
async function verifyRelocatedSeaTimerSignalWorkflow(options) {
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

/**
 * Prove one actually due schedule through a copied Linux SEA, real process
 * death, replacement ownership, and an observer poll with Node absent from
 * PATH. The proof owns and removes only its exact work root.
 * @param {{artifactPath: string, appId: string, cleanEnvironment: Record<string, string>, installedPackageRoot: string, manifest: Record<string, any>, revisionId: string, root: string}} options - Scheduled SEA proof inputs.
 * @returns {Promise<Readonly<Record<string, any>>>} - Cleanup-complete proof evidence.
 */
async function verifyRelocatedSeaScheduleRestartProof(options) {
  assert.equal(
    process.platform,
    'linux',
    'the relocated SEA schedule/restart proof is Linux-only',
  );
  const {
    dataRoot,
    controlPath,
    payloadPath,
    applicationStatePath,
    tableName,
  } = createVerifierPackagedStorageLayout({
    appId: options.appId,
    root: options.root,
  });
  const markerDirectory = path.join(
    options.root,
    SEA_SCHEDULE_MARKER_DIRECTORY,
  );
  const markerPath = path.join(markerDirectory, '1.json');
  const dispatchLogPath = path.join(options.root, 'workflow-dispatch.jsonl');
  const environment = {
    ...options.cleanEnvironment,
    WHARFIE_DATA_ROOT: dataRoot,
    WHARFIE_SEA_VERIFIER_WORKFLOW_DISPATCH_LOG: dispatchLogPath,
  };
  const lifecycle = await createInstalledLedgerLifecycleObserver({
    installedPackageRoot: options.installedPackageRoot,
    controlPath,
    applicationStatePath,
    tableName,
    appId: options.appId,
  });
  const schedule = await createInstalledScheduleControlObserver({
    installedPackageRoot: options.installedPackageRoot,
    controlPath,
    tableName,
    appId: options.appId,
    revisionId: options.revisionId,
    manifest: options.manifest,
    scheduleId: SEA_SCHEDULE_ID,
  });
  const fixture = await createInstalledExecutionLedgerFixture({
    installedPackageRoot: options.installedPackageRoot,
    controlPath,
    tableName,
    payloadPath,
    applicationStatePath,
    revisionId: options.revisionId,
  });
  assert.equal(schedule.workflowId, SEA_SCHEDULE_WORKFLOW_ID);
  const scheduledAt = await selectSeaScheduleProofMinute();
  const scheduleIdentity = schedule.occurrenceIdentity(scheduledAt);

  /**
   * Read and independently validate every durable and physical oracle that
   * must remain byte-equivalent after resident replacement.
   * @param {Readonly<Record<string, any>>} expected - Harness-derived identity.
   * @returns {Promise<Record<string, any>>} - Exact bounded snapshot.
   */
  const readCompletedSnapshot = async (expected) => {
    assert.equal(expected.occurrenceId, scheduleIdentity.occurrenceId);
    assert.equal(expected.runId, scheduleIdentity.runId);
    const [cursor, occurrence, run, rawRows, runDirectory, readyWork] =
      await Promise.all([
        schedule.readCursor(),
        schedule.readOccurrence(expected.occurrenceId),
        fixture.readRun(expected.runId),
        fixture.readRawLedgerRunRows(expected.runId),
        fixture.listRunDirectory(options.appId),
        fixture.listReadyWork(options.appId, options.revisionId),
      ]);
    assert.ok(cursor, 'scheduled SEA proof cursor is unavailable');
    assert.ok(occurrence, 'scheduled SEA proof occurrence is unavailable');
    assert.ok(run, 'scheduled SEA proof run is unavailable');
    assert.equal(occurrence.skipped, null);
    assert.ok(
      Number.isSafeInteger(occurrence.scannedMinuteCount) &&
        occurrence.scannedMinuteCount >= 1,
    );
    assert.equal(
      occurrence.windowAfterExclusive + occurrence.scannedMinuteCount * 60_000,
      occurrence.throughInclusive,
    );
    assert.deepEqual(
      run.events.map((/** @type {Record<string, any>} */ event) => event.type),
      [
        'workflow-run-created',
        'workflow-activity-claimed',
        'workflow-activity-started',
        'workflow-activity-succeeded',
      ],
    );
    assert.deepEqual(
      run.invocations.map(
        (/** @type {Record<string, any>} */ invocation) => invocation.status,
      ),
      ['COMPLETED'],
    );
    assert.deepEqual(
      run.attempts.map(
        (/** @type {Record<string, any>} */ attempt) => attempt.status,
      ),
      ['COMPLETED'],
    );
    assert.equal(run.effects.length, 0);
    assert.equal(run.timers.length, 0);
    assert.equal(run.signalWaits.length, 0);
    assert.equal(run.signalDeliveries.length, 0);
    assert.deepEqual(readyWork, []);
    assert.equal(readPayloadReachability(payloadPath, run).orphans.length, 0);
    assert.deepEqual(readdirSync(markerDirectory).sort(), ['1.json']);
    const markerBytes = readFileSync(markerPath);
    const markerRecord = JSON.parse(markerBytes.toString('utf8'));
    assert.deepEqual(markerRecord, {
      kind: 'packaged-workflow-step',
      ordinal: 1,
      executable: realpathSync(options.artifactPath),
      result: {
        ordinal: 2,
        markerDirectory: SEA_SCHEDULE_MARKER_DIRECTORY,
        secret: null,
        value: 'portable-workflow-step-1',
      },
    });
    const dispatchLogBytes = readFileSync(dispatchLogPath);
    const dispatchRecords = dispatchLogBytes
      .toString('utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const expectedDispatchRecord = {
      kind: 'packaged-workflow-step-dispatch',
      ordinal: 1,
      executable: realpathSync(options.artifactPath),
    };
    assert.deepEqual(dispatchRecords, [expectedDispatchRecord]);
    assert.equal(
      dispatchLogBytes.toString('utf8'),
      `${JSON.stringify(expectedDispatchRecord)}\n`,
    );
    return {
      cursor,
      occurrence,
      run,
      rawRows,
      runDirectory,
      readyWork,
      marker: {
        bytesBase64: markerBytes.toString('base64'),
        record: markerRecord,
      },
      dispatchCount: dispatchRecords.length,
    };
  };

  /**
   * Await the exact due occurrence and terminal workflow without permitting a
   * silent resident exit.
   * @param {ReturnType<typeof spawnResidentService>} service - Live SEA.
   * @param {Readonly<Record<string, any>>} expected - Exact proof identity.
   * @returns {Promise<Record<string, any>>} - Completed durable snapshot.
   */
  const waitForCompletion = async (service, expected) => {
    const deadline = Date.now() + SEA_SCHEDULE_PROOF_TIMEOUT_MS;
    /** @type {unknown} */
    let lastError;
    while (Date.now() < deadline) {
      if (service.getExit()) {
        throw residentServiceError(
          service,
          'Relocated SEA exited before its due schedule completed.',
        );
      }
      try {
        const occurrence = await schedule.readOccurrence(expected.occurrenceId);
        const run = occurrence ? await fixture.readRun(expected.runId) : null;
        if (
          occurrence &&
          run?.run?.status === 'COMPLETED' &&
          run.workflowCursor?.disposition === 'COMPLETED'
        ) {
          return await readCompletedSnapshot(expected);
        }
      } catch (error) {
        lastError = error;
      }
      await delay(CRASH_RECOVERY_POLL_INTERVAL_MS);
    }
    const detail = lastError instanceof Error ? ` ${lastError.message}` : '';
    throw residentServiceError(
      service,
      `Relocated SEA did not complete its due schedule within ${SEA_SCHEDULE_PROOF_TIMEOUT_MS}ms.${detail}`,
    );
  };

  /** @type {Map<string, Record<string, any>>} */
  const readyByPhase = new Map();
  const proof = createPackageSeaScheduleRestartProof({
    ports: {
      startResident: ({ phase }) => {
        if (phase === 'initial') {
          rmSync(options.root, { recursive: true, force: true });
          mkdirSync(markerDirectory, { recursive: true, mode: 0o700 });
        } else {
          assert.ok(
            Date.now() <
              scheduledAt + 60_000 - SEA_SCHEDULE_PROOF_RESTART_GUARD_MS,
            'too little time remains for an unchanged post-restart schedule poll',
          );
        }
        return spawnResidentService(options.artifactPath, {
          cwd: options.root,
          env: environment,
          args: ['wharfie', 'worker'],
        });
      },
      waitReady: async ({ phase, resident }) => {
        const ready = await waitForResidentLifecycle(
          lifecycle,
          (snapshot) =>
            snapshot?.status === 'READY' &&
            snapshot.revisionId === options.revisionId &&
            snapshot.generation === (phase === 'initial' ? 1 : 2),
          resident,
          `schedule proof ${phase} resident READY`,
        );
        readyByPhase.set(phase, ready);
        return ready;
      },
      waitForCompletion: async ({ resident, expected }) =>
        await waitForCompletion(resident, expected),
      signalResident: async ({ phase, resident, signal }) => {
        const exit = await signalResidentService(resident, signal);
        const ready = readyByPhase.get(phase);
        assert.ok(ready, `schedule proof ${phase} READY snapshot is missing`);
        if (signal === 'SIGKILL') {
          const ownership = await lifecycle.readOwnership();
          assert.equal(ownership?.ownerKind, 'resident');
          assert.equal(ownership?.generation, ready.generation);
          assert.equal(ownership?.sessionId, ready.sessionId);
          // The proof has observed this exact child's SIGKILL exit. Fence and
          // release only that retained owner before startResident can replace it.
          seaCoordinatorHandoff.afterSigkill({
            artifactPath: options.artifactPath,
            appId: options.appId,
            cwd: options.root,
            env: environment,
            label: `schedule proof ${phase} killed-owner handoff`,
            exit,
            ownership,
          });
        } else {
          const stopped = await waitForDurableLifecycle(
            lifecycle,
            (snapshot) =>
              snapshot?.status === 'STOPPED' &&
              snapshot.generation === ready.generation &&
              snapshot.sessionId === ready.sessionId,
            'schedule proof replacement resident STOPPED',
          );
          assert.equal(stopped.revisionId, options.revisionId);
          assert.equal(await lifecycle.readOwnership(), null);
        }
        return exit;
      },
      pollAfterRestart: async ({ resident, expected }) => {
        await delay(2_500);
        if (
          Date.now() >=
          scheduledAt + 60_000 - SEA_SCHEDULE_PROOF_RESTART_GUARD_MS
        ) {
          throw residentServiceError(
            resident,
            'Post-restart schedule poll crossed into another cursor minute.',
          );
        }
        return await readCompletedSnapshot(expected);
      },
      cleanup: async ({ residents }) => {
        await Promise.all(
          residents.map(
            async (
              /** @type {{resident: ReturnType<typeof spawnResidentService>}} */ item,
            ) => await stopResidentServiceForCleanup(item.resident),
          ),
        );
        rmSync(options.root, { recursive: true, force: true });
      },
      workRootAbsent: () => !existsSync(options.root),
    },
  });
  const result = await proof.verify({
    appId: options.appId,
    revisionId: options.revisionId,
    scheduleId: SEA_SCHEDULE_ID,
    definitionId: schedule.definitionId,
    workflowId: schedule.workflowId,
    planId: schedule.planId,
    scheduledAt,
    workRoot: path.resolve(options.root),
  });
  assert.equal(result.expected.occurrenceId, scheduleIdentity.occurrenceId);
  assert.equal(result.expected.runId, scheduleIdentity.runId);
  return result;
}

/**
 * Build a dedicated frequent-schedule revision on Linux, relocate its only
 * executable, remove the original publication, and run the restart proof.
 * The main verifier artifact remains on its inert leap-day definition.
 * @param {{wharfieBin: string, appDirectory: string, cleanEnvironment: Record<string, string>, cleanRunDirectory: string, installedPackageRoot: string, baseRevisionId: string}} options - Installed-package build inputs.
 * @returns {Promise<Readonly<Record<string, any>>>} - Schedule proof evidence.
 */
async function packageAndVerifyRelocatedSeaScheduleRestart(options) {
  assert.equal(process.platform, 'linux');
  const outputDirectory = path.join(
    options.appDirectory,
    'schedule-proof-dist',
  );
  const publicationRoot = path.join(
    options.cleanRunDirectory,
    'schedule-proof-publication',
  );
  const proofRoot = path.join(
    options.cleanRunDirectory,
    'schedule-proof-state',
  );
  rmSync(outputDirectory, { recursive: true, force: true });
  rmSync(publicationRoot, { recursive: true, force: true });
  rmSync(proofRoot, { recursive: true, force: true });
  mkdirSync(publicationRoot, { recursive: true, mode: 0o700 });
  try {
    const packageReceipt = parsePackageSeaReceipt(
      runCommand(
        options.wharfieBin,
        [
          'app',
          'package',
          options.appDirectory,
          '--output-dir',
          outputDirectory,
          '--json',
          '--no-pretty',
        ],
        {
          cwd: options.appDirectory,
          capture: true,
          env: {
            ...process.env,
            WHARFIE_SEA_VERIFIER_SCHEDULE_CRON: SEA_SCHEDULE_PROOF_CRON,
          },
        },
      ).stdout,
    );
    assert.equal(packageReceipt.artifacts.length, 1);
    assert.notEqual(packageReceipt.revisionId, options.baseRevisionId);
    const packagedArtifact = packageReceipt.artifacts[0];
    const artifactRecord = readJson(packagedArtifact.recordPath);
    const movedArtifactPath = path.join(
      publicationRoot,
      'wharfie-schedule-proof',
    );
    copyFileSync(packagedArtifact.path, movedArtifactPath);
    chmodSync(movedArtifactPath, 0o755);
    assert.equal(
      createHash('sha256')
        .update(readFileSync(movedArtifactPath))
        .digest('base64url'),
      packagedArtifact.byteDigest.value,
    );

    // Execution below must depend only on the relocated bytes. Removing the
    // original output also bounds the second native build's disk lifetime.
    rmSync(outputDirectory, { recursive: true, force: true });
    assert.equal(existsSync(outputDirectory), false);
    const manifest = JSON.parse(
      runCommand(movedArtifactPath, ['wharfie', 'manifest', '--no-pretty'], {
        cwd: publicationRoot,
        capture: true,
        env: options.cleanEnvironment,
      }).stdout,
    );
    assert.deepEqual(manifest.schedules[SEA_SCHEDULE_ID], {
      cron: SEA_SCHEDULE_PROOF_CRON,
      workflow: SEA_SCHEDULE_WORKFLOW_ID,
      input: {
        ordinal: 1,
        markerDirectory: SEA_SCHEDULE_MARKER_DIRECTORY,
      },
      missed: 'latest',
      overlap: 'allow',
    });
    const metadata = JSON.parse(
      runCommand(movedArtifactPath, ['wharfie', 'metadata', '--no-pretty'], {
        cwd: publicationRoot,
        capture: true,
        env: options.cleanEnvironment,
      }).stdout,
    );
    const authority = verifyPackageSeaArtifactHandoff({
      receipt: packageReceipt,
      artifactBytes: readFileSync(movedArtifactPath),
      artifactRecord,
      embeddedManifest: manifest,
      embeddedMetadata: metadata,
    });
    assert.equal(authority.revision.revisionId, packageReceipt.revisionId);
    const proof = await verifyRelocatedSeaScheduleRestartProof({
      artifactPath: movedArtifactPath,
      appId: manifest.app.id,
      cleanEnvironment: options.cleanEnvironment,
      installedPackageRoot: options.installedPackageRoot,
      manifest,
      revisionId: authority.revision.revisionId,
      root: proofRoot,
    });
    assert.deepEqual(proof.cleanup, { workRootRemoved: true });
    return proof;
  } finally {
    rmSync(outputDirectory, { recursive: true, force: true });
    rmSync(proofRoot, { recursive: true, force: true });
    rmSync(publicationRoot, { recursive: true, force: true });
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
async function verifyRelocatedSeaWorkflowCrashMatrix(options) {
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

    const claim = await createRelocatedSeaWorkflowCase(
      options,
      'claim-committed',
    );
    try {
      const paused = await pauseRelocatedSeaAtWorkflowBoundary(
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
      rmSync(claim.caseRoot, { recursive: true, force: true });
    }

    const started = await createRelocatedSeaWorkflowCase(
      options,
      'start-committed',
    );
    try {
      const paused = await pauseRelocatedSeaAtWorkflowBoundary(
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
      rmSync(started.caseRoot, { recursive: true, force: true });
    }

    const terminal = await createRelocatedSeaWorkflowCase(
      options,
      'terminal-committed',
    );
    try {
      const paused = await pauseRelocatedSeaAtWorkflowBoundary(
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
      rmSync(terminal.caseRoot, { recursive: true, force: true });
    }

    // One auxiliary pre-terminal crash retains an honestly completed authored
    // result for the public recovery/reconciliation response-loss boundaries.
    const response = await createRelocatedSeaWorkflowCase(
      options,
      'operator-response-loss',
    );
    try {
      const evidencePaused = await pauseRelocatedSeaAtWorkflowBoundary(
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
      await killPausedWorkflowBoundary(evidencePaused, options, response);

      const recoveryArgs = [
        'wharfie',
        'recover',
        '--run-id',
        response.runId,
        '--confirm-runner-stopped',
        '--json',
      ];
      const recoveryPaused = await pauseRelocatedSeaAtWorkflowBoundary(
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
      await killPausedWorkflowResponse(recoveryPaused, options, response);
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
      const reconciliationPaused = await pauseRelocatedSeaAtWorkflowBoundary(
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
      await killPausedWorkflowResponse(reconciliationPaused, options, response);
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
      rmSync(response.caseRoot, { recursive: true, force: true });
    }
  } finally {
    rmSync(options.root, { recursive: true, force: true });
  }
}

const verificationStartedAt = performance.now();
let verificationPhase = 'preflight';
/**
 * @param {unknown} error - Original verifier failure.
 * @returns {void} - The report never replaces the original failure.
 */
function retainSeaFailure(error) {
  retainFailureDiagnostic({
    runner: 'package-sea',
    phase: verificationPhase,
    durationMs: performance.now() - verificationStartedAt,
    command: 'package-sea',
    ...getCommandFailure(error),
  });
}

/**
 * Report the stuck phase and the verifier's own resources. Never dump the
 * host's command lines or socket paths into the job log.
 */
const VERIFY_PACKAGE_SEA_TIMEOUT_MS = Number(
  process.env.WHARFIE_VERIFY_PACKAGE_SEA_TIMEOUT_MS || 25 * 60 * 1000,
);
const verificationWatchdog = setTimeout(() => {
  const message = `Package SEA verification exceeded ${VERIFY_PACKAGE_SEA_TIMEOUT_MS}ms in phase '${verificationPhase}'.`;
  const snapshot = spawnSync('ps', ['-A', '-o', 'pid=,ppid=,etime=,stat='], {
    encoding: 'utf8',
    timeout: 10_000,
  });
  const children = verifierChildStatuses(snapshot.stdout || '', process.pid);
  process.stderr.write(
    `${message} Observer control-store reads: ${JSON.stringify(observerControlReads)}. Active resources: ${JSON.stringify(process.getActiveResourcesInfo())}.\nVerifier children (pid ppid elapsed state):\n${children.join('\n')}\n`,
  );
  retainSeaFailure(new Error(message));
  spawnSync('pkill', ['-KILL', '-P', String(process.pid)], { timeout: 10_000 });
  // The awaited step is stuck by definition, so throwing cannot unwind it.
  // eslint-disable-next-line n/no-process-exit -- bounded hang watchdog
  process.exit(124);
}, VERIFY_PACKAGE_SEA_TIMEOUT_MS);
verificationWatchdog.unref();

const { sourceMetadata, verificationRoot } = (() => {
  try {
    if (!['darwin', 'linux'].includes(process.platform)) {
      throw new Error(
        'The real package SEA smoke test requires macOS or Linux',
      );
    }
    if (!['arm64', 'x64'].includes(process.arch)) {
      throw new Error(
        `Unsupported SEA smoke-test architecture: ${process.arch}`,
      );
    }

    // Keep npm/bin commands on the exact Node binary used by the SEA generator.
    process.env.PATH = [path.dirname(process.execPath), process.env.PATH]
      .filter(Boolean)
      .join(path.delimiter);
    const sourceMetadata = readJson(path.join(REPO_ROOT, 'package.json'));
    assert.equal(
      process.versions.node,
      sourceMetadata.devEngines.runtime.version,
      'the SEA smoke test must run under the exact repository Node version',
    );
    verificationPhase = 'workspace-create';
    const verificationRoot = mkdtempSync(
      path.join(os.tmpdir(), 'wharfie-package-sea-'),
    );
    return { sourceMetadata, verificationRoot };
  } catch (error) {
    retainSeaFailure(error);
    throw error;
  }
})();
const verificationHome = path.join(verificationRoot, 'home');
const verificationTemporaryDirectory = path.join(verificationRoot, 'tmp');
const installDirectory = path.join(verificationRoot, 'install');
const cleanRunDirectory = path.join(verificationRoot, 'relocated-run');
/** @type {ReturnType<typeof createPackageTarball> | undefined} */
let packaged;
/** @type {unknown} */
let verificationError;
/** @type {unknown[]} */
const verificationCleanupErrors = [];
try {
  verificationPhase = 'workspace-setup';
  for (const directory of [
    verificationHome,
    verificationTemporaryDirectory,
    installDirectory,
    cleanRunDirectory,
  ]) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
  }
  Object.assign(process.env, {
    HOME: verificationHome,
    TMPDIR: verificationTemporaryDirectory,
    XDG_CACHE_HOME: path.join(verificationRoot, 'xdg-cache'),
    XDG_CONFIG_HOME: path.join(verificationRoot, 'xdg-config'),
    XDG_DATA_HOME: path.join(verificationRoot, 'xdg-data'),
    npm_config_cache: path.join(verificationRoot, 'npm-cache'),
  });
  delete process.env.WHARFIE_SEA_VERIFIER_SCHEDULE_CRON;
  verificationPhase = 'package-tarball';
  packaged = createPackageTarball();
  assert.ok(
    path
      .resolve(packaged.directory)
      .startsWith(`${path.resolve(verificationTemporaryDirectory)}${path.sep}`),
    'package verification escaped its owned temporary root',
  );
  writeFileSync(
    path.join(installDirectory, 'package.json'),
    `${JSON.stringify(
      {
        name: 'wharfie-package-smoke',
        private: true,
        version: '0.0.0',
      },
      null,
      2,
    )}\n`,
  );

  verificationPhase = 'install-package';
  runCommand(
    NPM_COMMAND,
    ['install', '--no-audit', '--no-fund', packaged.tarballPath],
    {
      cwd: installDirectory,
      env: {
        ...process.env,
      },
    },
  );

  const installedPackageRoot = path.join(
    installDirectory,
    'node_modules',
    '@wharfie',
    'wharfie',
  );
  const installedMetadata = readJson(
    path.join(installedPackageRoot, 'package.json'),
  );
  assert.equal(installedMetadata.version, sourceMetadata.version);
  const installedLmdbMetadata = readJson(
    path.join(installDirectory, 'node_modules', 'lmdb', 'package.json'),
  );

  const wharfieBin = path.join(
    installDirectory,
    'node_modules',
    '.bin',
    'wharfie',
  );
  assert.ok(
    existsSync(wharfieBin),
    `Missing installed bin link: ${wharfieBin}`,
  );

  const installedVersion = runCommand(wharfieBin, ['--version'], {
    cwd: installDirectory,
    capture: true,
  }).stdout.trim();
  assert.equal(installedVersion, installedMetadata.version);

  verificationPhase = 'source-fixture';
  const appDirectory = path.join(installDirectory, 'portable-app');
  const sourceDirectory = path.join(appDirectory, 'src');
  const outputDirectory = path.join(appDirectory, 'dist');
  mkdirSync(sourceDirectory, { recursive: true });

  writeFileSync(
    path.join(appDirectory, 'package.json'),
    `${JSON.stringify(
      {
        name: 'wharfie-generated-sea-smoke',
        private: true,
        type: 'module',
        dependencies: {
          lmdb: installedLmdbMetadata.version,
        },
      },
      null,
      2,
    )}\n`,
  );
  runCommand(
    NPM_COMMAND,
    [
      'install',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      `lmdb@${installedLmdbMetadata.version}`,
    ],
    {
      cwd: appDirectory,
      env: {
        ...process.env,
      },
    },
  );
  writeFileSync(
    path.join(sourceDirectory, 'activity.ts'),
    `import { closeSync, fsyncSync, openSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parentPort } from 'node:worker_threads';
import { open } from 'lmdb';

type GreetInput = { name?: string };
type GreetRuntime = { caller?: { metadata?: { requestId?: string } } };
type WorkflowStepInput = {
  ordinal?: number;
  markerDirectory?: string;
  secret?: string;
};
type PersistInput = {
  key?: string;
  value?: unknown;
  crash?: {
    continuationMarkerPath: string;
    nonce: string;
    pauseAfterEffect: boolean;
  };
};
type PersistRuntime = {
  caller?: { metadata?: { requestId?: string } };
  effects: {
    request(request: {
      effectId: string;
      capability: 'application-state';
      operation: 'put-if-absent';
      input: { key: string; value: unknown };
      requestedReplayProperties: ['idempotent', 'transactional'];
    }): Promise<{ inserted: boolean }>;
  };
};

function writeDurableMarker(filePath: string, value: unknown) {
  const handle = openSync(filePath, 'wx', 0o600);
  try {
    writeFileSync(handle, JSON.stringify(value) + '\\n');
    fsyncSync(handle);
  } finally {
    closeSync(handle);
  }
  const directory = openSync(dirname(filePath), 'r');
  try {
    fsyncSync(directory);
  } finally {
    closeSync(directory);
  }
}

function appendDurableRecord(filePath: string, value: unknown) {
  const handle = openSync(filePath, 'a', 0o600);
  try {
    writeFileSync(handle, JSON.stringify(value) + '\\n');
    fsyncSync(handle);
  } finally {
    closeSync(handle);
  }
  const directory = openSync(dirname(filePath), 'r');
  try {
    fsyncSync(directory);
  } finally {
    closeSync(directory);
  }
}

function waitForever() {
  const word = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(word, 0, 0);
}

export async function greet(
  input: GreetInput = {},
  runtime: GreetRuntime = {},
) {
  const dispatchMarkerPath =
    process.env.WHARFIE_SEA_VERIFIER_ACTIVITY_DISPATCH_MARKER;
  if (dispatchMarkerPath) {
    writeDurableMarker(dispatchMarkerPath, {
      kind: 'packaged-greet-activity-dispatch',
    });
  }
  const message = \`hello \${input.name || 'world'}\`;
  const database = open({
    path: './lmdb-smoke',
    eventTurnBatching: false,
    commitDelay: 0,
  });
  try {
    database.putSync('greeting', { message });
    return {
      message,
      requestId: runtime.caller?.metadata?.requestId || null,
      runtime: 'activity',
      nativeRecord: database.get('greeting'),
    };
  } finally {
    await database.close();
  }
}

const fault = process.env.WHARFIE_SEA_VERIFIER_ATTEMPT_FAULT;
if (fault === 'ready-timeout' || fault === 'slow-load') {
  console.error(process.env.WHARFIE_SEA_VERIFIER_PRIVATE);
  // A hang must outlast the 60-second limit. A slow load must merely exceed
  // the five seconds that once blocked a run on a busy host.
  const stallMs = fault === 'ready-timeout' ? 90000 : 6000;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, stallMs);
}

export async function workflowStep(input: WorkflowStepInput = {}) {
  const ordinal = Number.isSafeInteger(input.ordinal) ? input.ordinal! : 1;
  if (ordinal < 1 || !input.markerDirectory) {
    throw new Error('workflowStep requires a positive ordinal and markerDirectory');
  }
  if (fault && fault !== 'slow-load') {
    writeDurableMarker(join(input.markerDirectory, 'entered'), { ordinal });
    console.log(input.secret);
    console.error(input.markerDirectory);
    parentPort?.postMessage({ type: 'fatal', error: process.env.WHARFIE_SEA_VERIFIER_PRIVATE });
    if (fault === 'worker-error') {
      queueMicrotask(() => { throw new Error(input.secret); });
      await new Promise(() => {});
    }
    throw new Error(input.secret);
  }
  const dispatchLogPath =
    process.env.WHARFIE_SEA_VERIFIER_WORKFLOW_DISPATCH_LOG;
  if (dispatchLogPath) {
    appendDurableRecord(dispatchLogPath, {
      kind: 'packaged-workflow-step-dispatch',
      ordinal,
      executable: process.execPath,
    });
  }
  const result = {
    ordinal: ordinal + 1,
    markerDirectory: input.markerDirectory,
    secret: input.secret || null,
    value: 'portable-workflow-step-' + ordinal,
  };
  writeDurableMarker(join(input.markerDirectory, ordinal + '.json'), {
    kind: 'packaged-workflow-step',
    ordinal,
    executable: process.execPath,
    result,
  });
  return result;
}

export async function persistOnce(
  input: PersistInput,
  runtime: PersistRuntime,
) {
  const effect = await runtime.effects.request({
    effectId: 'persist-portable-state',
    capability: 'application-state',
    operation: 'put-if-absent',
    input: {
      key: input.key || 'packaged-durable-key',
      value: input.value ?? null,
    },
    requestedReplayProperties: ['idempotent', 'transactional'],
  });
  if (input.crash?.pauseAfterEffect) {
    writeDurableMarker(input.crash.continuationMarkerPath, {
      kind: 'packaged-activity-continuation',
      nonce: input.crash.nonce,
      executable: process.execPath,
      effect,
    });
    waitForever();
  }
  return {
    continuedAfterEffectDelivery: true,
    effect,
    requestId: runtime.caller?.metadata?.requestId || null,
  };
}

export default greet;
`,
  );
  writeFileSync(
    path.join(sourceDirectory, 'cli.ts'),
    `import { invokeActivity } from '@wharfie/wharfie/app';

export async function main(argv: string[] = process.argv) {
  const [command, ...args] = argv.slice(2);
  if (command === 'probe-cli') {
    const [rawExitCode, ...applicationArgs] = args;
    const exitCode = Number(rawExitCode);
    if (!Number.isSafeInteger(exitCode) || exitCode < 0 || exitCode > 255) {
      throw new Error('probe-cli requires an exit code between 0 and 255');
    }

    let stdin = '';
    for await (const chunk of process.stdin) {
      stdin += String(chunk);
    }

    process.stdout.write(JSON.stringify({
      argvTail: argv.slice(2),
      applicationArgs,
      execArgv: process.execArgv,
      stdin,
    }) + '\\n');
    process.stderr.write('portable-stderr\\n');
    process.exitCode = exitCode;
    return;
  }

  if (command !== 'greet') {
    throw new Error("Usage: portable-app greet <name>");
  }

  const result = await invokeActivity('greet', {
    input: { name: args[0] || 'world' },
    callerMetadata: { requestId: 'portable-smoke' },
  });
  process.stdout.write(JSON.stringify(result) + '\\n');
}

export default main;
`,
  );
  writeFileSync(
    path.join(appDirectory, 'source-runner.js'),
    `import { main } from './src/cli.ts';
await main(process.argv);
`,
  );
  writeFileSync(
    path.join(appDirectory, 'wharfie.app.js'),
    `import { defineApp } from '@wharfie/wharfie/app';

export default defineApp({
  schemaVersion: 4,
  app: { id: 'portable-app' },
  cli: {
    entrypoint: {
      kind: 'node',
      path: './src/cli.ts',
      export: 'main',
    },
  },
  targets: [{
    nodeVersion: process.versions.node,
    platform: process.platform,
    architecture: process.arch,
    ...(process.platform === 'linux' ? { libc: 'glibc' } : {}),
  }],
  activities: {
    greet: {
      entrypoint: {
        kind: 'node',
        path: './src/activity.ts',
        export: 'greet',
      },
      externalPackages: [{
        name: 'lmdb',
        version: ${JSON.stringify(installedLmdbMetadata.version)},
      }],
    },
    'persist-once': {
      entrypoint: {
        kind: 'node',
        path: './src/activity.ts',
        export: 'persistOnce',
      },
      externalPackages: [{
        name: 'lmdb',
        version: ${JSON.stringify(installedLmdbMetadata.version)},
      }],
    },
    'workflow-step': {
      entrypoint: {
        kind: 'node',
        path: './src/activity.ts',
        export: 'workflowStep',
      },
      externalPackages: [{
        name: 'lmdb',
        version: ${JSON.stringify(installedLmdbMetadata.version)},
      }],
    },
  },
  workflows: {
    'portable-linear': {
      steps: [{
        id: 'first',
        kind: 'activity',
        activity: 'workflow-step',
        input: { kind: 'workflow-input' },
      }, {
        id: 'second',
        kind: 'activity',
        activity: 'workflow-step',
        input: { kind: 'step-output', step: 'first' },
      }],
    },
    'portable-timer-signal': {
      steps: [{
        id: 'first',
        kind: 'activity',
        activity: 'workflow-step',
        input: { kind: 'workflow-input' },
      }, {
        id: 'pause',
        kind: 'timer',
        delayMs: 5_000,
      }, {
        id: 'continue',
        kind: 'signal',
      }, {
        id: 'second',
        kind: 'activity',
        activity: 'workflow-step',
        input: { kind: 'step-output', step: 'continue' },
      }],
    },
    'portable-scheduled': {
      steps: [{
        id: 'scheduled',
        kind: 'activity',
        activity: 'workflow-step',
        input: { kind: 'workflow-input' },
      }],
    },
  },
  schedules: {
    'portable-schedule': {
      cron: process.env.WHARFIE_SEA_VERIFIER_SCHEDULE_CRON || '0 0 29 2 *',
      workflow: 'portable-scheduled',
      input: {
        ordinal: 1,
        markerDirectory: 'scheduled-workflow-markers',
      },
      missed: 'latest',
      overlap: 'allow',
    },
  },
});
`,
  );

  verificationPhase = 'source-cli';
  const sourceResult = JSON.parse(
    runCommand(
      process.execPath,
      [path.join(appDirectory, 'source-runner.js'), 'greet', 'source-user'],
      { cwd: appDirectory, capture: true },
    ).stdout,
  );
  assert.deepEqual(sourceResult, {
    message: 'hello source-user',
    requestId: 'portable-smoke',
    runtime: 'activity',
    nativeRecord: { message: 'hello source-user' },
  });

  const cliProbeArgs = [
    'probe-cli',
    '23',
    'alpha',
    'two words',
    'snowman-☃',
    '',
  ];
  const cliProbeInput = 'first line\nsecond line without newline';
  const expectedCliProbe = {
    argvTail: cliProbeArgs,
    applicationArgs: cliProbeArgs.slice(2),
    execArgv: [],
    stdin: cliProbeInput,
  };
  const sourceCliProbe = spawnSync(
    process.execPath,
    [path.join(appDirectory, 'source-runner.js'), ...cliProbeArgs],
    {
      cwd: appDirectory,
      encoding: 'utf8',
      env: process.env,
      input: cliProbeInput,
      maxBuffer: 20 * 1024 * 1024,
    },
  );
  if (sourceCliProbe.error) throw sourceCliProbe.error;
  assert.equal(sourceCliProbe.signal, null);
  assert.equal(sourceCliProbe.status, 23);
  assert.deepEqual(JSON.parse(sourceCliProbe.stdout), expectedCliProbe);
  assert.equal(sourceCliProbe.stderr, 'portable-stderr\n');

  rmSync(path.join(appDirectory, 'lmdb-smoke'), {
    recursive: true,
    force: true,
  });

  verificationPhase = 'package-sea';
  const packageOutput = runCommand(
    wharfieBin,
    [
      'app',
      'package',
      appDirectory,
      '--output-dir',
      outputDirectory,
      '--json',
      '--no-pretty',
    ],
    { cwd: appDirectory, capture: true },
  ).stdout;
  const packageReceipt = parsePackageSeaReceipt(packageOutput);
  assert.match(packageReceipt.revisionId, /^wrv1_[A-Za-z0-9_-]{43}$/);
  assert.equal(packageReceipt.artifacts.length, 1);
  const packagedArtifact = packageReceipt.artifacts[0];
  const packagedRevisionId = packageReceipt.revisionId;
  const artifactName = packagedArtifact.fileName;
  const artifactPath = path.join(outputDirectory, artifactName);
  assert.ok(
    existsSync(artifactPath),
    `Missing generated SEA artifact: ${artifactPath}`,
  );
  assert.equal(packagedArtifact.path, artifactPath);
  assert.ok(
    existsSync(packagedArtifact.recordPath),
    `Missing generated artifact record: ${packagedArtifact.recordPath}`,
  );
  const packagedArtifactRecord = readJson(packagedArtifact.recordPath);

  verificationPhase = 'relocated-cli';
  const cleanArtifactPath = path.join(cleanRunDirectory, artifactName);
  copyFileSync(artifactPath, cleanArtifactPath);
  chmodSync(cleanArtifactPath, 0o755);

  const emptyBinDirectory = path.join(cleanRunDirectory, 'empty-bin');
  const cleanTemporaryDirectory = path.join(cleanRunDirectory, 'tmp');
  mkdirSync(emptyBinDirectory);
  mkdirSync(cleanTemporaryDirectory, { mode: 0o700 });
  const cleanEnvironment = {
    HOME: cleanRunDirectory,
    LANG: 'C.UTF-8',
    PATH: emptyBinDirectory,
    TMPDIR: cleanTemporaryDirectory,
    TZ: 'UTC',
  };
  const unavailableNode = spawnSync('node', ['--version'], {
    encoding: 'utf8',
    env: cleanEnvironment,
  });
  assert.equal(
    /** @type {NodeJS.ErrnoException | undefined} */ (unavailableNode.error)
      ?.code,
    'ENOENT',
    'Clean SEA smoke environment unexpectedly exposes a Node executable',
  );
  const operatorHelp = runCommand(cleanArtifactPath, ['wharfie', '--help'], {
    cwd: cleanRunDirectory,
    capture: true,
    env: cleanEnvironment,
  }).stdout;
  assert.match(operatorHelp, /\bretry-effect\b/);
  assert.match(operatorHelp, /\bstart\b/);
  assert.match(operatorHelp, /\bsignal\b/);
  assert.match(operatorHelp, /\bservice\b/);
  assert.match(operatorHelp, /\bdeployment\b/);
  assert.doesNotMatch(operatorHelp, /^\s+mcp\b/m);
  const deploymentHelp = runCommand(
    cleanArtifactPath,
    ['wharfie', 'deployment', '--help'],
    {
      cwd: cleanRunDirectory,
      capture: true,
      env: cleanEnvironment,
    },
  ).stdout;
  assert.match(deploymentHelp, /\bpreview\b/);
  assert.match(deploymentHelp, /\bapply\b/);
  assert.match(deploymentHelp, /\bstatus\b/);
  assert.match(deploymentHelp, /\bupdate\b/);
  assert.match(deploymentHelp, /\brecover\b/);
  assert.match(deploymentHelp, /\bexec\b/);
  assert.match(deploymentHelp, /\bdestroy\b/);
  const deploymentPreviewHelp = runCommand(
    cleanArtifactPath,
    ['wharfie', 'deployment', 'preview', '--help'],
    {
      cwd: cleanRunDirectory,
      capture: true,
      env: cleanEnvironment,
    },
  ).stdout;
  assert.doesNotMatch(deploymentPreviewHelp, /--dir\b/);
  assert.doesNotMatch(deploymentPreviewHelp, /--output-dir\b/);
  const serviceStatus = spawnSync(
    cleanArtifactPath,
    ['wharfie', 'service', 'status', '--json'],
    {
      cwd: cleanRunDirectory,
      encoding: 'utf8',
      env: {
        ...cleanEnvironment,
        XDG_DATA_HOME: path.join(cleanRunDirectory, 'service-data'),
        XDG_CONFIG_HOME: path.join(cleanRunDirectory, 'service-config'),
      },
      maxBuffer: 20 * 1024 * 1024,
    },
  );
  if (serviceStatus.error) throw serviceStatus.error;
  assert.equal(serviceStatus.signal, null);
  assert.equal(serviceStatus.stderr, '');
  const serviceStatusReceipt = JSON.parse(serviceStatus.stdout);
  if (serviceStatusReceipt.kind === 'wharfie.service.status') {
    assert.equal(serviceStatus.status, 0);
    assert.equal(serviceStatusReceipt.schemaVersion, 3);
    assert.equal(serviceStatusReceipt.appId, 'portable-app');
    assert.equal(serviceStatusReceipt.unit, 'wharfie-portable-app.service');
    assert.equal(serviceStatusReceipt.installation?.state, 'absent');
    const desiredConvergence = serviceStatusReceipt.desiredConvergence;
    assert.deepEqual(Object.keys(desiredConvergence).sort(), [
      'appId',
      'basis',
      'desired',
      'disposition',
      'kind',
      'schemaVersion',
      'unit',
    ]);
    assert.equal(desiredConvergence.schemaVersion, 1);
    assert.equal(
      desiredConvergence.kind,
      'wharfie.service.desired-convergence',
    );
    assert.equal(desiredConvergence.appId, 'portable-app');
    assert.equal(desiredConvergence.unit, 'wharfie-portable-app.service');
    assert.deepEqual(Object.keys(desiredConvergence.desired).sort(), [
      'artifactId',
      'revisionId',
    ]);
    assert.equal(
      desiredConvergence.desired.artifactId,
      packagedArtifact.artifactId,
    );
    assert.equal(desiredConvergence.desired.revisionId, packagedRevisionId);
    assert.equal(desiredConvergence.disposition, 'authorized');
    assert.equal(desiredConvergence.basis, 'physical-absence');
  } else {
    assert.equal(serviceStatus.status, 1);
    assert.equal(serviceStatusReceipt.kind, 'wharfie.service.error');
    assert.equal(serviceStatusReceipt.action, 'status');
  }
  const workflowStartHelp = spawnSync(
    cleanArtifactPath,
    ['wharfie', 'start', '--help'],
    {
      cwd: cleanRunDirectory,
      encoding: 'utf8',
      env: cleanEnvironment,
      maxBuffer: 20 * 1024 * 1024,
    },
  );
  if (workflowStartHelp.error) {
    throw workflowStartHelp.error;
  }
  assert.equal(workflowStartHelp.signal, null);
  assert.equal(workflowStartHelp.status, 0);
  for (const option of [
    '--workflow',
    '--idempotency-key',
    '--input',
    '--caller-metadata',
    '--json',
  ]) {
    assert.match(
      workflowStartHelp.stdout,
      new RegExp(`\\b${option.slice(2)}\\b`),
    );
  }
  assert.doesNotMatch(workflowStartHelp.stdout, /\bdir\b/);
  const workflowSignalHelp = spawnSync(
    cleanArtifactPath,
    ['wharfie', 'signal', '--help'],
    {
      cwd: cleanRunDirectory,
      encoding: 'utf8',
      env: cleanEnvironment,
      maxBuffer: 20 * 1024 * 1024,
    },
  );
  if (workflowSignalHelp.error) {
    throw workflowSignalHelp.error;
  }
  assert.equal(workflowSignalHelp.signal, null);
  assert.equal(workflowSignalHelp.status, 0);
  for (const option of [
    '--run-id',
    '--signal',
    '--delivery-id',
    '--payload',
    '--json',
  ]) {
    assert.match(
      workflowSignalHelp.stdout,
      new RegExp(`\\b${option.slice(2)}\\b`),
    );
  }
  assert.doesNotMatch(workflowSignalHelp.stdout, /\bdir\b/);
  const retryEffectHelp = spawnSync(
    cleanArtifactPath,
    ['wharfie', 'retry-effect', '--help'],
    {
      cwd: cleanRunDirectory,
      encoding: 'utf8',
      env: cleanEnvironment,
      maxBuffer: 20 * 1024 * 1024,
    },
  );
  if (retryEffectHelp.error) {
    throw retryEffectHelp.error;
  }
  assert.equal(retryEffectHelp.signal, null);
  assert.equal(retryEffectHelp.status, 0);
  for (const option of [
    '--run-id',
    '--effect-id',
    '--successor-id',
    '--confirm-runner-stopped',
  ]) {
    assert.match(
      retryEffectHelp.stdout,
      new RegExp(`\\b${option.slice(2)}\\b`),
    );
  }
  const generatedResult = JSON.parse(
    runCommand(cleanArtifactPath, ['greet', 'packaged-user'], {
      cwd: cleanRunDirectory,
      capture: true,
      env: cleanEnvironment,
    }).stdout,
  );
  assert.deepEqual(generatedResult, {
    message: 'hello packaged-user',
    requestId: 'portable-smoke',
    runtime: 'activity',
    nativeRecord: { message: 'hello packaged-user' },
  });

  const generatedCliProbe = spawnSync(cleanArtifactPath, cliProbeArgs, {
    cwd: cleanRunDirectory,
    encoding: 'utf8',
    env: cleanEnvironment,
    input: cliProbeInput,
    maxBuffer: 20 * 1024 * 1024,
  });
  if (generatedCliProbe.error) throw generatedCliProbe.error;
  assert.equal(generatedCliProbe.signal, null);
  assert.equal(generatedCliProbe.status, 23);
  assert.deepEqual(JSON.parse(generatedCliProbe.stdout), expectedCliProbe);
  assert.equal(generatedCliProbe.stderr, 'portable-stderr\n');

  const explicitRuntimeOptionsProbe = spawnSync(
    cleanArtifactPath,
    ['--node-options=--no-warnings', ...cliProbeArgs],
    {
      cwd: cleanRunDirectory,
      encoding: 'utf8',
      env: cleanEnvironment,
      input: cliProbeInput,
      maxBuffer: 20 * 1024 * 1024,
    },
  );
  if (explicitRuntimeOptionsProbe.error) {
    throw explicitRuntimeOptionsProbe.error;
  }
  assert.equal(explicitRuntimeOptionsProbe.signal, null);
  assert.equal(explicitRuntimeOptionsProbe.status, 23);
  assert.deepEqual(JSON.parse(explicitRuntimeOptionsProbe.stdout), {
    ...expectedCliProbe,
    execArgv: ['--no-warnings'],
  });
  assert.equal(explicitRuntimeOptionsProbe.stderr, 'portable-stderr\n');

  const inheritedRuntimeOptionsProbe = spawnSync(
    cleanArtifactPath,
    cliProbeArgs,
    {
      cwd: cleanRunDirectory,
      encoding: 'utf8',
      env: {
        ...cleanEnvironment,
        NODE_OPTIONS: '--require=wharfie-deliberately-missing-preload',
      },
      input: cliProbeInput,
      maxBuffer: 20 * 1024 * 1024,
    },
  );
  if (inheritedRuntimeOptionsProbe.error) {
    throw inheritedRuntimeOptionsProbe.error;
  }
  assert.equal(inheritedRuntimeOptionsProbe.signal, null);
  assert.equal(inheritedRuntimeOptionsProbe.status, 23);
  assert.deepEqual(
    JSON.parse(inheritedRuntimeOptionsProbe.stdout),
    expectedCliProbe,
  );
  assert.equal(inheritedRuntimeOptionsProbe.stderr, 'portable-stderr\n');

  const embeddedManifest = JSON.parse(
    runCommand(cleanArtifactPath, ['wharfie', 'manifest', '--no-pretty'], {
      cwd: cleanRunDirectory,
      capture: true,
      env: cleanEnvironment,
    }).stdout,
  );
  assert.equal(embeddedManifest.schemaVersion, 4);
  assert.deepEqual(embeddedManifest.app, { id: 'portable-app' });
  assert.deepEqual(embeddedManifest.targets, [
    {
      nodeVersion: process.versions.node,
      platform: process.platform,
      architecture: process.arch,
      ...(process.platform === 'linux' ? { libc: 'glibc' } : {}),
    },
  ]);
  assert.deepEqual(embeddedManifest.cli.entrypoint, {
    kind: 'node',
    path: 'src/cli.ts',
    export: 'main',
  });
  assert.equal(
    embeddedManifest.activities.greet.entrypoint.path,
    'src/activity.ts',
  );
  assert.deepEqual(embeddedManifest.activities.greet.externalPackages, [
    { name: 'lmdb', version: installedLmdbMetadata.version },
  ]);
  assert.deepEqual(embeddedManifest.activities['persist-once'], {
    entrypoint: {
      kind: 'node',
      path: 'src/activity.ts',
      export: 'persistOnce',
    },
    externalPackages: [
      { name: 'lmdb', version: installedLmdbMetadata.version },
    ],
  });
  assert.deepEqual(embeddedManifest.activities['workflow-step'], {
    entrypoint: {
      kind: 'node',
      path: 'src/activity.ts',
      export: 'workflowStep',
    },
    externalPackages: [
      { name: 'lmdb', version: installedLmdbMetadata.version },
    ],
  });
  assert.deepEqual(embeddedManifest.workflows['portable-linear'], {
    steps: [
      {
        id: 'first',
        kind: 'activity',
        activity: 'workflow-step',
        input: { kind: 'workflow-input' },
      },
      {
        id: 'second',
        kind: 'activity',
        activity: 'workflow-step',
        input: { kind: 'step-output', step: 'first' },
      },
    ],
  });
  assert.deepEqual(embeddedManifest.workflows['portable-timer-signal'], {
    steps: [
      {
        id: 'first',
        kind: 'activity',
        activity: 'workflow-step',
        input: { kind: 'workflow-input' },
      },
      { id: 'pause', kind: 'timer', delayMs: 5_000 },
      { id: 'continue', kind: 'signal' },
      {
        id: 'second',
        kind: 'activity',
        activity: 'workflow-step',
        input: { kind: 'step-output', step: 'continue' },
      },
    ],
  });
  assert.deepEqual(embeddedManifest.workflows[SEA_SCHEDULE_WORKFLOW_ID], {
    steps: [
      {
        id: 'scheduled',
        kind: 'activity',
        activity: SEA_WORKFLOW_ACTIVITY_ID,
        input: { kind: 'workflow-input' },
      },
    ],
  });
  assert.deepEqual(embeddedManifest.schedules, {
    [SEA_SCHEDULE_ID]: {
      cron: '0 0 29 2 *',
      workflow: SEA_SCHEDULE_WORKFLOW_ID,
      input: {
        ordinal: 1,
        markerDirectory: SEA_SCHEDULE_MARKER_DIRECTORY,
      },
      missed: 'latest',
      overlap: 'allow',
    },
  });
  const embeddedMetadata = JSON.parse(
    runCommand(cleanArtifactPath, ['wharfie', 'metadata', '--no-pretty'], {
      cwd: cleanRunDirectory,
      capture: true,
      env: cleanEnvironment,
    }).stdout,
  );
  const packagedAuthority = verifyPackageSeaArtifactHandoff({
    receipt: packageReceipt,
    artifactBytes: readFileSync(cleanArtifactPath),
    artifactRecord: packagedArtifactRecord,
    embeddedManifest,
    embeddedMetadata,
  });
  assert.equal(packagedAuthority.revision.revisionId, packagedRevisionId);
  assert.deepEqual(
    embeddedManifest.schedules,
    JSON.parse(JSON.stringify(packagedAuthority.revision.contract.schedules)),
  );

  const {
    dataRoot,
    controlPath,
    payloadPath,
    sessionPath,
    applicationStatePath,
    tableName: ledgerTableName,
  } = createVerifierPackagedStorageLayout({
    appId: embeddedManifest.app.id,
    root: cleanRunDirectory,
  });
  const residentActivityDispatchMarkerPath = path.join(
    cleanRunDirectory,
    'resident-activity-dispatch-must-remain-absent.json',
  );
  const lifecycleObserver = await createInstalledLedgerLifecycleObserver({
    installedPackageRoot,
    controlPath,
    applicationStatePath,
    tableName: ledgerTableName,
    appId: embeddedManifest.app.id,
  });
  const operatorEnvironment = {
    ...cleanEnvironment,
    WHARFIE_DATA_ROOT: dataRoot,
  };
  const sourceOperatorEnvironment = {
    ...cleanEnvironment,
    WHARFIE_CONTROL_ADAPTER: 'lmdb',
    WHARFIE_CONTROL_PATH: controlPath,
    WHARFIE_EXECUTION_LEDGER_TABLE: ledgerTableName,
    WHARFIE_EXECUTION_PAYLOAD_PATH: payloadPath,
    WHARFIE_LEDGER_SERVICE_SESSION_PATH: sessionPath,
    WHARFIE_APPLICATION_STATE_ADAPTER: 'lmdb',
    WHARFIE_APPLICATION_STATE_PATH: applicationStatePath,
  };
  const residentEnvironment = {
    ...operatorEnvironment,
    WHARFIE_RUNTIME_COMMAND: 'ledger-service',
    WHARFIE_SEA_VERIFIER_ACTIVITY_DISPATCH_MARKER:
      residentActivityDispatchMarkerPath,
  };
  const ledgerFixture = await createInstalledExecutionLedgerFixture({
    installedPackageRoot,
    controlPath,
    tableName: ledgerTableName,
    payloadPath,
    applicationStatePath,
    revisionId: packagedRevisionId,
  });
  const historicalOperatorRevisionId = `wrv1_${createHash('sha256')
    .update(
      `wharfie:sea-verifier:historical-operator-revision:v1\0${packagedRevisionId}`,
      'utf8',
    )
    .digest('base64url')}`;
  assert.notEqual(historicalOperatorRevisionId, packagedRevisionId);
  const operatorLedgerFixture = await createInstalledExecutionLedgerFixture({
    installedPackageRoot,
    controlPath,
    tableName: ledgerTableName,
    payloadPath,
    applicationStatePath,
    revisionId: historicalOperatorRevisionId,
  });
  verificationPhase = 'durable-execution';
  const durableIdempotencyKey = 'packaged-durable-managed-effect';
  const durableRunId = ledgerFixture.createRunId(
    embeddedManifest.app.id,
    durableIdempotencyKey,
  );
  const durableInput = {
    key: 'packaged-durable-key',
    value: { message: 'packaged-durable-value', ordinal: 1 },
  };
  const durableCallerMetadata = {
    requestId: 'packaged-durable-request',
    channel: 'relocated-sea',
  };
  const durableRunArgs = [
    'wharfie',
    'activity',
    'run',
    '--activity',
    'persist-once',
    '--idempotency-key',
    durableIdempotencyKey,
    '--input',
    JSON.stringify(durableInput),
    '--caller-metadata',
    JSON.stringify(durableCallerMetadata),
    '--json',
  ];
  const firstDurableRunText = runCommand(cleanArtifactPath, durableRunArgs, {
    cwd: cleanRunDirectory,
    capture: true,
    env: operatorEnvironment,
  }).stdout.trim();
  const firstDurableRunReceipt = JSON.parse(firstDurableRunText);
  assert.deepEqual(firstDurableRunReceipt, {
    schemaVersion: 1,
    kind: 'wharfie.execution-ledger.activity-run',
    appId: embeddedManifest.app.id,
    runId: durableRunId,
    revisionId: packagedRevisionId,
    activityId: 'persist-once',
    idempotencyKey: durableIdempotencyKey,
    disposition: 'completed',
    reused: false,
    runStatus: ledgerFixture.RunStatus.COMPLETED,
    invocationStatus: ledgerFixture.InvocationStatus.COMPLETED,
    attempt: {
      generation: 1,
      status: ledgerFixture.AttemptStatus.COMPLETED,
    },
  });
  for (const secret of [
    durableInput.key,
    durableInput.value.message,
    durableCallerMetadata.requestId,
    durableCallerMetadata.channel,
    'continuedAfterEffectDelivery',
  ]) {
    assert.equal(
      firstDurableRunText.includes(secret),
      false,
      `packaged durable-run row disclosed ${secret}`,
    );
  }

  const durableRunBeforeRetry = await ledgerFixture.readRun(durableRunId);
  assert.ok(durableRunBeforeRetry, 'packaged durable run was not retained');
  assert.deepEqual(
    {
      runId: durableRunBeforeRetry.run.runId,
      appId: durableRunBeforeRetry.run.appId,
      revisionId: durableRunBeforeRetry.run.revisionId,
      status: durableRunBeforeRetry.run.status,
      version: durableRunBeforeRetry.run.version,
    },
    {
      runId: durableRunId,
      appId: embeddedManifest.app.id,
      revisionId: packagedRevisionId,
      status: ledgerFixture.RunStatus.COMPLETED,
      version: 7,
    },
  );
  assert.deepEqual(
    durableRunBeforeRetry.invocations.map((invocation) => ({
      activityId: invocation.activityId,
      status: invocation.status,
      generation: invocation.generation,
    })),
    [
      {
        activityId: 'persist-once',
        status: ledgerFixture.InvocationStatus.COMPLETED,
        generation: 1,
      },
    ],
  );
  assert.equal(durableRunBeforeRetry.attempts.length, 1);
  assert.equal(
    durableRunBeforeRetry.attempts[0].status,
    ledgerFixture.AttemptStatus.COMPLETED,
  );
  assert.equal(durableRunBeforeRetry.attempts[0].generation, 1);
  assert.equal(durableRunBeforeRetry.effects.length, 1);
  const durableEffect = durableRunBeforeRetry.effects[0];
  assert.equal(durableEffect.effectId, 'persist-portable-state');
  assert.equal(durableEffect.status, ledgerFixture.EffectStatus.COMPLETED);
  assert.deepEqual(
    durableEffect.adapter,
    ledgerFixture.ApplicationStateAdapterDescriptor,
  );
  assert.deepEqual(durableEffect.requestedReplayProperties, [
    'idempotent',
    'transactional',
  ]);
  assert.deepEqual(durableEffect.substantiatedReplayProperties, [
    'idempotent',
    'transactional',
  ]);
  assert.deepEqual(
    {
      kind: durableEffect.destination.kind,
      namespace: durableEffect.destination.configuration.namespace,
    },
    {
      kind: 'application-state',
      namespace: embeddedManifest.app.id,
    },
  );
  const durableEventTypes = durableRunBeforeRetry.events.map(
    (event) => event.type,
  );
  assert.deepEqual(durableEventTypes, [
    'manual-run-created',
    'attempt-claimed',
    'attempt-started',
    'effect-requested',
    'effect-started',
    'effect-completed',
    'attempt-terminal',
  ]);
  const packagedActor = {
    kind: 'packaged-operator',
    id: packagedRevisionId,
  };
  const managedEffectActor = { kind: 'runtime', id: 'managed-effect' };
  assert.deepEqual(
    durableRunBeforeRetry.events.map((event) => event.actor),
    [
      packagedActor,
      packagedActor,
      packagedActor,
      managedEffectActor,
      managedEffectActor,
      managedEffectActor,
      packagedActor,
    ],
  );
  const durableEvidenceRef = durableRunBeforeRetry.attempts[0].evidenceRef;
  assert.ok(durableEvidenceRef, 'packaged durable run omitted evidence');
  const durableEvidence =
    await ledgerFixture.readExecutionPayload(durableEvidenceRef);
  assert.deepEqual(
    durableEvidence.frames.map(
      (/** @type {Record<string, any>} */ frame) => frame.type,
    ),
    ['start', 'effect-request', 'effect-result', 'completed'],
  );
  assert.equal(
    durableEvidence.frames[1].attemptId,
    durableEvidence.frames[0].attemptId,
  );
  assert.equal(
    durableEvidence.frames[2].attemptId,
    durableEvidence.frames[0].attemptId,
  );
  assert.equal(
    durableEvidence.frames[3].attemptId,
    durableEvidence.frames[0].attemptId,
  );
  assert.equal(durableEvidence.frames[1].effectId, SEA_CRASH_EFFECT_ID);
  assert.equal(durableEvidence.frames[2].effectId, SEA_CRASH_EFFECT_ID);
  assert.deepEqual(
    JSON.parse(JSON.stringify(durableEvidence.terminal.result)),
    {
      continuedAfterEffectDelivery: true,
      effect: { inserted: true },
      requestId: durableCallerMetadata.requestId,
    },
  );
  const durableReceiptBeforeRetry =
    await ledgerFixture.readApplicationStateReceipt(
      embeddedManifest.app.id,
      durableEffect.destinationEffectId,
    );
  assert.ok(
    durableReceiptBeforeRetry,
    'packaged durable effect has no receipt',
  );
  assert.deepEqual(
    {
      destinationEffectId: durableReceiptBeforeRetry.destination_effect_id,
      outcomeCode: durableReceiptBeforeRetry.outcome_code,
      inserted: durableReceiptBeforeRetry.inserted,
    },
    {
      destinationEffectId: durableEffect.destinationEffectId,
      outcomeCode: 'inserted',
      inserted: true,
    },
  );

  const secondDurableRunText = runCommand(cleanArtifactPath, durableRunArgs, {
    cwd: cleanRunDirectory,
    capture: true,
    env: operatorEnvironment,
  }).stdout.trim();
  assert.deepEqual(JSON.parse(secondDurableRunText), {
    ...firstDurableRunReceipt,
    reused: true,
  });
  assert.deepEqual(
    await ledgerFixture.readRun(durableRunId),
    durableRunBeforeRetry,
    'repeated packaged durable run changed ledger/effect history',
  );
  assert.deepEqual(
    await ledgerFixture.readApplicationStateReceipt(
      embeddedManifest.app.id,
      durableEffect.destinationEffectId,
    ),
    durableReceiptBeforeRetry,
    'repeated packaged durable run changed its destination receipt',
  );

  verificationPhase = 'managed-effect-crash';
  await verifyRelocatedSeaCrashMatrix({
    artifactPath: cleanArtifactPath,
    appId: embeddedManifest.app.id,
    cleanEnvironment,
    installedPackageRoot,
    revisionId: packagedRevisionId,
    root: path.join(cleanRunDirectory, 'managed-effect-crash-matrix'),
  });
  verificationPhase = 'mixed-settlement-crash';
  await verifyRelocatedSeaMixedSettlementCrashMatrix({
    artifactPath: cleanArtifactPath,
    appId: embeddedManifest.app.id,
    cleanEnvironment,
    installedPackageRoot,
    revisionId: packagedRevisionId,
    root: path.join(cleanRunDirectory, 'mixed-settlement-crash-matrix'),
  });
  verificationPhase = 'effect-reconciliation-crash';
  await verifyRelocatedSeaEffectReconciliationCrashMatrix({
    artifactPath: cleanArtifactPath,
    appId: embeddedManifest.app.id,
    cleanEnvironment,
    installedPackageRoot,
    revisionId: packagedRevisionId,
    root: path.join(cleanRunDirectory, 'effect-reconciliation-crash-matrix'),
  });
  verificationPhase = 'effect-successor-crash';
  await verifyRelocatedSeaManagedEffectSuccessorCrashMatrix({
    artifactPath: cleanArtifactPath,
    appId: embeddedManifest.app.id,
    cleanEnvironment,
    installedPackageRoot,
    revisionId: packagedRevisionId,
    root: path.join(cleanRunDirectory, 'managed-effect-successor-crash-matrix'),
  });
  verificationPhase = 'workflow-crash';
  await verifyRelocatedSeaWorkflowCrashMatrix({
    artifactPath: cleanArtifactPath,
    appId: embeddedManifest.app.id,
    cleanEnvironment,
    installedPackageRoot,
    revisionId: packagedRevisionId,
    root: path.join(cleanRunDirectory, 'workflow-crash-matrix'),
    wharfieBin,
    appDirectory,
  });
  verificationPhase = 'timer-signal-workflow';
  await verifyRelocatedSeaTimerSignalWorkflow({
    artifactPath: cleanArtifactPath,
    appId: embeddedManifest.app.id,
    cleanEnvironment,
    installedPackageRoot,
    revisionId: packagedRevisionId,
    root: path.join(cleanRunDirectory, 'timer-signal-workflow'),
  });

  // Destination setup needs a fresh authority of its own. Prepare historical
  // effect batches before the resident holds its long-lived token; their
  // distinct revision keeps its worker from consuming these operator targets.
  verificationPhase = 'resident-recovery';
  const recoveryEffectSpecs = (/** @type {string} */ prefix) => [
    {
      effectId: `${prefix}-01-pending`,
      state: /** @type {const} */ ('PENDING'),
    },
    {
      effectId: `${prefix}-02-receipt`,
      state: /** @type {const} */ ('STARTED_RECEIPT'),
    },
    {
      effectId: `${prefix}-03-absent`,
      state: /** @type {const} */ ('STARTED_ABSENT'),
    },
    {
      effectId: `${prefix}-04-terminal`,
      state: /** @type {const} */ ('TERMINAL'),
    },
  ];
  const sourceEffectBatch =
    await operatorLedgerFixture.createApplicationStateRecoveryBatchRun(
      embeddedManifest.app.id,
      'source-mixed-effect-recovery',
      recoveryEffectSpecs('source'),
    );
  const seaEffectBatch =
    await operatorLedgerFixture.createApplicationStateRecoveryBatchRun(
      embeddedManifest.app.id,
      'sea-mixed-effect-recovery',
      recoveryEffectSpecs('sea'),
    );
  const crashEffectIdSuffix = 'e'.repeat(470);
  const crashEffectSpecs = [
    ...Array.from(
      { length: CRASH_RECOVERY_TERMINAL_PADDING_EFFECTS },
      (_value, index) => ({
        effectId: `crash-terminal-${String(index).padStart(2, '0')}-${crashEffectIdSuffix}`,
        state: /** @type {const} */ ('TERMINAL'),
      }),
    ),
    {
      effectId: `crash-pending-${crashEffectIdSuffix}`,
      state: /** @type {const} */ ('PENDING'),
    },
    ...Array.from({ length: 15 }, (_value, index) => ({
      effectId: `crash-started-${String(index).padStart(2, '0')}-${crashEffectIdSuffix}`,
      state: /** @type {const} */ ('STARTED_ABSENT'),
    })),
  ];
  const seaCrashEffectBatch =
    await operatorLedgerFixture.createApplicationStateRecoveryBatchRun(
      embeddedManifest.app.id,
      'sea-output-backpressure-crash-recovery',
      crashEffectSpecs,
      {
        // These remain valid 500-byte opaque IDs. JSON's required control-
        // character escaping expands each public history row enough to
        // exceed ordinary Darwin/Linux child-pipe capacity with a modest
        // durable fixture.
        actor: {
          kind: '\u0001'.repeat(500),
          id: '\u0002'.repeat(500),
        },
      },
    );

  const residentEffectBatch =
    await ledgerFixture.createApplicationStateRecoveryBatchRun(
      embeddedManifest.app.id,
      'resident-current-revision-effect-recovery',
      [
        { effectId: 'resident-pending', state: 'PENDING' },
        { effectId: 'resident-started', state: 'STARTED_ABSENT' },
      ],
    );
  const residentRunBeforeRecovery = await ledgerFixture.readRun(
    residentEffectBatch.runId,
  );
  assert.ok(residentRunBeforeRecovery);
  assert.deepEqual(
    residentRunBeforeRecovery.effects.map((effect) => effect.status),
    ['PENDING', 'STARTED'],
  );
  const residentDestinationsBeforeRecovery =
    await readManagedEffectBatchDestinations(
      ledgerFixture,
      embeddedManifest.app.id,
      residentEffectBatch,
    );
  assert.equal(existsSync(residentActivityDispatchMarkerPath), false);

  /** @type {ReturnType<typeof spawnResidentService> | undefined} */
  let firstResidentService;
  /** @type {ReturnType<typeof spawnResidentService> | undefined} */
  let secondResidentService;
  /** @type {ReturnType<typeof spawnResidentService> | undefined} */
  let outputBlockedRecovery;
  /** @type {string | undefined} */
  let abruptlyTerminatedSessionEndpoint;
  try {
    firstResidentService = spawnResidentService(cleanArtifactPath, {
      cwd: cleanRunDirectory,
      env: residentEnvironment,
    });
    await waitForResidentControlVolume(controlPath, firstResidentService);
    const firstReady = await waitForResidentLifecycle(
      lifecycleObserver,
      (snapshot) => snapshot?.status === 'READY' && snapshot.generation === 1,
      firstResidentService,
      'READY generation 1',
    );
    assert.equal(firstReady.serviceId, lifecycleObserver.serviceId);
    assert.equal(firstReady.appId, embeddedManifest.app.id);
    assert.equal(firstReady.revisionId, packagedRevisionId);
    const firstSessionId = firstReady.sessionId;
    abruptlyTerminatedSessionEndpoint = lifecycleObserver.getSessionEndpoint(
      firstSessionId,
      sessionPath,
    );
    const firstOwnership = await lifecycleObserver.readOwnership();
    assert.equal(firstOwnership?.sessionId, firstSessionId);
    assert.equal(firstOwnership?.ownerKind, 'resident');
    assert.equal(firstOwnership?.generation, 1);

    const residentRunAfterRecovery = await waitForDurableRun(
      {
        read: async () =>
          await ledgerFixture.readRun(residentEffectBatch.runId),
      },
      (snapshot) =>
        snapshot?.events.length ===
          residentRunBeforeRecovery.events.length + 1 &&
        snapshot.events.at(-1)?.type === 'attempt-became-uncertain',
      firstResidentService,
      'atomic resident recovery of current-revision STARTED work',
    );
    assertSettledManagedEffectBatchRun(
      residentRunBeforeRecovery,
      residentRunAfterRecovery,
      residentEffectBatch,
      { kind: 'resident-recovery', id: embeddedManifest.app.id },
      undefined,
    );
    assert.deepEqual(
      await readManagedEffectBatchDestinations(
        ledgerFixture,
        embeddedManifest.app.id,
        residentEffectBatch,
      ),
      residentDestinationsBeforeRecovery,
    );
    assert.equal(existsSync(residentActivityDispatchMarkerPath), false);
    assert.equal(firstResidentService.getExit(), null);
    await lifecycleObserver.assertReady(await lifecycleObserver.read());

    const postRecoveryIdempotencyKey = 'resident-post-managed-effect-recovery';
    const postRecoveryRunId = ledgerFixture.createRunId(
      embeddedManifest.app.id,
      postRecoveryIdempotencyKey,
    );
    const postRecoverySubmit = JSON.parse(
      runCommand(
        cleanArtifactPath,
        [
          'wharfie',
          'submit',
          '--activity',
          'persist-once',
          '--idempotency-key',
          postRecoveryIdempotencyKey,
          '--input',
          JSON.stringify({
            key: 'resident-post-recovery-key',
            value: { message: 'resident worker remained usable' },
          }),
          '--caller-metadata',
          JSON.stringify({ requestId: 'resident-post-recovery-request' }),
          '--json',
        ],
        {
          cwd: cleanRunDirectory,
          capture: true,
          env: operatorEnvironment,
        },
      ).stdout,
    );
    assert.deepEqual(postRecoverySubmit, {
      schemaVersion: 1,
      kind: 'wharfie.execution-ledger.activity-submit',
      appId: embeddedManifest.app.id,
      runId: postRecoveryRunId,
      revisionId: packagedRevisionId,
      activityId: 'persist-once',
      idempotencyKey: postRecoveryIdempotencyKey,
      reused: false,
      runStatus: ledgerFixture.RunStatus.RUNNING,
      invocationStatus: ledgerFixture.InvocationStatus.RUNNABLE,
    });
    const postRecoveryRun = await waitForDurableRun(
      { read: async () => await ledgerFixture.readRun(postRecoveryRunId) },
      (snapshot) =>
        snapshot?.run.status === ledgerFixture.RunStatus.COMPLETED &&
        snapshot.invocations[0]?.status ===
          ledgerFixture.InvocationStatus.COMPLETED &&
        snapshot.attempts[0]?.status === ledgerFixture.AttemptStatus.COMPLETED,
      firstResidentService,
      'post-recovery resident activity completion',
    );
    assert.equal(postRecoveryRun.attempts.length, 1);
    assert.equal(postRecoveryRun.attempts[0].generation, 1);
    assert.equal(postRecoveryRun.effects.length, 1);
    assert.equal(
      postRecoveryRun.effects[0].status,
      ledgerFixture.EffectStatus.COMPLETED,
    );
    assert.ok(
      await ledgerFixture.readApplicationStateReceipt(
        embeddedManifest.app.id,
        postRecoveryRun.effects[0].destinationEffectId,
      ),
    );
    assert.equal(existsSync(residentActivityDispatchMarkerPath), false);
    assert.equal(firstResidentService.getExit(), null);
    await lifecycleObserver.assertReady(await lifecycleObserver.read());

    // These runs exercise app-scoped, source-independent operator recovery for
    // historical revisions. Keeping them distinct from the resident's exact
    // embedded revision prevents the live worker from legitimately recovering
    // or dispatching verifier-injected work before the ownership assertions.
    const claimedRunId = await operatorLedgerFixture.createClaimedRun(
      embeddedManifest.app.id,
      'packaged-operator-claimed-run',
    );
    const crossAppRunId = await operatorLedgerFixture.createClaimedRun(
      'other-portable-app',
      'packaged-operator-cross-app-run',
    );
    const missingRunId = operatorLedgerFixture.createRunId(
      embeddedManifest.app.id,
      'packaged-operator-missing-run',
    );
    const effectRecoveryTargets = [
      {
        label: 'source mixed-effect batch',
        fixture: sourceEffectBatch,
        command: process.execPath,
        operatorPrefix: [wharfieBin, 'ops'],
        environment: sourceOperatorEnvironment,
        actor: { kind: 'local', id: 'cli' },
      },
      {
        label: 'SEA mixed-effect batch',
        fixture: seaEffectBatch,
        command: cleanArtifactPath,
        operatorPrefix: ['wharfie'],
        environment: operatorEnvironment,
        actor: {
          kind: 'packaged-operator',
          id: packagedRevisionId,
        },
      },
    ];
    const effectReceiptsBeforeRecovery = new Map();
    for (const target of effectRecoveryTargets) {
      for (const effect of target.fixture.effects) {
        const receipt = await ledgerFixture.readApplicationStateReceipt(
          embeddedManifest.app.id,
          effect.destinationEffectId,
        );
        effectReceiptsBeforeRecovery.set(effect.destinationEffectId, receipt);
        assert.equal(
          receipt !== null,
          effect.receiptPresent,
          `${target.label} ${effect.effectId} began with the wrong receipt state`,
        );
      }
    }
    const crashRunBeforeRecovery = await ledgerFixture.readRun(
      seaCrashEffectBatch.runId,
    );
    assert.ok(crashRunBeforeRecovery);
    assert.equal(
      crashRunBeforeRecovery.effects.length,
      crashEffectSpecs.length,
    );
    const crashReceiptIds = seaCrashEffectBatch.effects.map(
      (effect) => effect.destinationEffectId,
    );
    const crashReceiptsBeforeRecovery =
      await ledgerFixture.readApplicationStateReceipts(
        embeddedManifest.app.id,
        crashReceiptIds,
      );
    for (const effect of seaCrashEffectBatch.effects) {
      assert.equal(
        crashReceiptsBeforeRecovery.get(effect.destinationEffectId) !== null,
        effect.receiptPresent,
        `crash fixture ${effect.effectId} began with the wrong receipt state`,
      );
    }

    const sourceInspectionText = runCommand(
      process.execPath,
      [wharfieBin, 'ops', 'inspect', '--run-id', claimedRunId, '--json'],
      {
        cwd: cleanRunDirectory,
        capture: true,
        env: sourceOperatorEnvironment,
      },
    ).stdout.trim();
    const packagedInspectionText = runCommand(
      cleanArtifactPath,
      ['wharfie', 'inspect', '--run-id', claimedRunId, '--json'],
      {
        cwd: cleanRunDirectory,
        capture: true,
        env: operatorEnvironment,
      },
    ).stdout.trim();
    assert.deepEqual(
      JSON.parse(packagedInspectionText),
      JSON.parse(sourceInspectionText),
      'source and packaged exact-run inspection views diverged',
    );
    for (const secret of [
      'sea-input-secret',
      'sea-caller-secret',
      'sea-fencing-secret',
      'payload',
      'evidence',
      'transcript',
    ]) {
      assert.equal(
        packagedInspectionText.includes(secret),
        false,
        `packaged inspection disclosed ${secret}`,
      );
    }
    for (const target of effectRecoveryTargets) {
      const sourceEffectInspectionText = runCommand(
        process.execPath,
        [
          wharfieBin,
          'ops',
          'inspect',
          '--run-id',
          target.fixture.runId,
          '--json',
        ],
        {
          cwd: cleanRunDirectory,
          capture: true,
          env: sourceOperatorEnvironment,
        },
      ).stdout.trim();
      const seaEffectInspectionText = runCommand(
        cleanArtifactPath,
        ['wharfie', 'inspect', '--run-id', target.fixture.runId, '--json'],
        {
          cwd: cleanRunDirectory,
          capture: true,
          env: operatorEnvironment,
        },
      ).stdout.trim();
      const sourceEffectInspection = assertManagedEffectBatchInspectionView(
        sourceEffectInspectionText,
        target.fixture,
        ledgerFixture.ApplicationStateAdapterDescriptor,
      );
      const seaEffectInspection = assertManagedEffectBatchInspectionView(
        seaEffectInspectionText,
        target.fixture,
        ledgerFixture.ApplicationStateAdapterDescriptor,
      );
      assert.deepEqual(
        seaEffectInspection,
        sourceEffectInspection,
        `${target.label} source and SEA effect inspections diverged`,
      );
    }
    const crashInspectionBytes = Buffer.byteLength(
      runCommand(
        cleanArtifactPath,
        ['wharfie', 'inspect', '--run-id', seaCrashEffectBatch.runId, '--json'],
        {
          cwd: cleanRunDirectory,
          capture: true,
          env: operatorEnvironment,
        },
      ).stdout,
      'utf8',
    );
    assert.ok(
      crashInspectionBytes >= CRASH_RECOVERY_MIN_RESPONSE_BYTES,
      `crash fixture operator response is only ${crashInspectionBytes} bytes; ${CRASH_RECOVERY_MIN_RESPONSE_BYTES} bytes are required for deterministic stdout backpressure`,
    );

    const sourceRunPage = JSON.parse(
      runCommand(
        process.execPath,
        [
          wharfieBin,
          'ops',
          'list',
          '--dir',
          appDirectory,
          '--limit',
          '100',
          '--json',
        ],
        {
          cwd: cleanRunDirectory,
          capture: true,
          env: sourceOperatorEnvironment,
        },
      ).stdout,
    );
    const packagedRunPage = JSON.parse(
      runCommand(
        cleanArtifactPath,
        ['wharfie', 'list', '--limit', '100', '--json'],
        {
          cwd: cleanRunDirectory,
          capture: true,
          env: operatorEnvironment,
        },
      ).stdout,
    );
    assert.deepEqual(
      packagedRunPage,
      sourceRunPage,
      'source and packaged durable run-history views diverged',
    );
    assert.ok(
      packagedRunPage.items.some(
        (item) =>
          item.runId === claimedRunId &&
          item.revisionId === historicalOperatorRevisionId,
      ),
      'packaged durable run history omitted the seeded historical run',
    );

    const missingCancellation = spawnSync(
      cleanArtifactPath,
      [
        'wharfie',
        'cancel',
        '--run-id',
        missingRunId,
        '--request-id',
        'sea-missing-cancel-request',
        '--json',
      ],
      {
        cwd: cleanRunDirectory,
        encoding: 'utf8',
        env: operatorEnvironment,
      },
    );
    if (missingCancellation.error) throw missingCancellation.error;
    assert.equal(missingCancellation.status, 1);
    assert.match(
      missingCancellation.stderr,
      /cancellation refuses to create work/,
    );

    const missingInspection = spawnSync(
      cleanArtifactPath,
      ['wharfie', 'inspect', '--run-id', missingRunId, '--json'],
      {
        cwd: cleanRunDirectory,
        encoding: 'utf8',
        env: operatorEnvironment,
      },
    );
    if (missingInspection.error) throw missingInspection.error;
    assert.equal(missingInspection.status, 1);
    assert.match(missingInspection.stderr, /No durable execution-ledger run/);
    const missingRecovery = spawnSync(
      cleanArtifactPath,
      [
        'wharfie',
        'recover',
        '--run-id',
        missingRunId,
        '--confirm-runner-stopped',
        '--json',
      ],
      {
        cwd: cleanRunDirectory,
        encoding: 'utf8',
        env: operatorEnvironment,
      },
    );
    if (missingRecovery.error) throw missingRecovery.error;
    assert.equal(missingRecovery.status, 1);
    assert.match(missingRecovery.stderr, /refuses to create work/);
    const missingReconciliation = spawnSync(
      cleanArtifactPath,
      [
        'wharfie',
        'reconcile',
        '--run-id',
        missingRunId,
        '--reconciliation-id',
        'sea-missing-reconciliation-request',
        '--evidence-file',
        'evidence-is-not-read-for-a-missing-run.json',
        '--confirm-runner-stopped',
        '--json',
      ],
      {
        cwd: cleanRunDirectory,
        encoding: 'utf8',
        env: operatorEnvironment,
      },
    );
    if (missingReconciliation.error) throw missingReconciliation.error;
    assert.equal(missingReconciliation.status, 1);
    assert.match(
      missingReconciliation.stderr,
      /reconciliation refuses to create work/,
    );
    assert.equal(await ledgerFixture.readRun(missingRunId), null);

    for (const command of ['inspect', 'recover', 'reconcile', 'cancel']) {
      const args = ['wharfie', command, '--run-id', crossAppRunId, '--json'];
      if (command === 'recover') args.push('--confirm-runner-stopped');
      if (command === 'reconcile') {
        args.push(
          '--reconciliation-id',
          'sea-cross-app-reconciliation-request',
          '--evidence-file',
          'evidence-is-not-read-for-a-cross-app-run.json',
          '--confirm-runner-stopped',
        );
      }
      if (command === 'cancel') {
        args.push('--request-id', 'sea-cross-app-cancel-request');
      }
      const result = spawnSync(cleanArtifactPath, args, {
        cwd: cleanRunDirectory,
        encoding: 'utf8',
        env: operatorEnvironment,
      });
      if (result.error) throw result.error;
      assert.equal(result.status, 1);
      assert.equal(result.stdout, '');
      assert.match(result.stderr, /does not belong to packaged application/);
    }
    assert.equal(
      (await ledgerFixture.readRun(crossAppRunId))?.attempts[0].status,
      ledgerFixture.AttemptStatus.CLAIMED,
    );

    const activeRecovery = spawnSync(
      cleanArtifactPath,
      [
        'wharfie',
        'recover',
        '--run-id',
        claimedRunId,
        '--confirm-runner-stopped',
        '--json',
      ],
      {
        cwd: cleanRunDirectory,
        encoding: 'utf8',
        env: operatorEnvironment,
      },
    );
    if (activeRecovery.error) throw activeRecovery.error;
    assert.equal(activeRecovery.status, 1);
    assert.match(
      activeRecovery.stderr,
      /Local service session is already active/,
    );
    assert.equal(
      (await ledgerFixture.readRun(claimedRunId))?.attempts[0].status,
      ledgerFixture.AttemptStatus.CLAIMED,
    );

    const effectsBeforeActiveRefusal = new Map();
    for (const target of effectRecoveryTargets) {
      effectsBeforeActiveRefusal.set(
        target.fixture.runId,
        await ledgerFixture.readRun(target.fixture.runId),
      );
    }
    for (const target of effectRecoveryTargets) {
      const refused = spawnSync(
        target.command,
        [
          ...target.operatorPrefix,
          'recover',
          '--run-id',
          target.fixture.runId,
          '--confirm-runner-stopped',
          '--json',
        ],
        {
          cwd: cleanRunDirectory,
          encoding: 'utf8',
          env: target.environment,
        },
      );
      if (refused.error) throw refused.error;
      assert.equal(refused.status, 1);
      assert.equal(refused.stdout, '');
      assert.match(
        refused.stderr,
        /Local service session is already active/,
        `${target.label} recovery did not refuse the active owner`,
      );
    }
    for (const target of effectRecoveryTargets) {
      assert.deepEqual(
        await ledgerFixture.readRun(target.fixture.runId),
        effectsBeforeActiveRefusal.get(target.fixture.runId),
        `${target.label} active-owner refusal mutated its STARTED effect`,
      );
    }

    const firstExit = await signalResidentService(
      firstResidentService,
      'SIGKILL',
    );
    assert.equal(firstExit.code, null);
    assert.equal(firstExit.signal, 'SIGKILL');
    const afterKill = await waitForDurableLifecycle(
      lifecycleObserver,
      (snapshot) => snapshot?.status === 'READY' && snapshot.generation === 1,
      'READY generation 1 after abrupt termination',
    );
    assert.equal(afterKill.sessionId, firstSessionId);
    const staleFirstOwnership = await lifecycleObserver.readOwnership();
    assert.equal(staleFirstOwnership?.sessionId, firstSessionId);
    assert.equal(staleFirstOwnership?.ownerKind, 'resident');
    assert.equal(staleFirstOwnership?.generation, 1);
    if (process.platform !== 'win32') {
      assert.equal(
        existsSync(abruptlyTerminatedSessionEndpoint),
        true,
        'abrupt resident termination did not retain its exact Unix liveness socket',
      );
    }

    seaCoordinatorHandoff.afterSigkill({
      artifactPath: cleanArtifactPath,
      appId: embeddedManifest.app.id,
      cwd: cleanRunDirectory,
      env: operatorEnvironment,
      label: 'resident crash recovery killed-owner handoff',
      exit: firstExit,
      ownership: staleFirstOwnership,
    });

    outputBlockedRecovery = spawnResidentService(cleanArtifactPath, {
      cwd: cleanRunDirectory,
      env: operatorEnvironment,
      args: [
        'wharfie',
        'recover',
        '--run-id',
        seaCrashEffectBatch.runId,
        '--confirm-runner-stopped',
        '--json',
      ],
      consumeStdout: false,
    });
    const crashRecoverySequence = crashRunBeforeRecovery.events.length + 1;
    await waitForDurableRun(
      {
        read: async () =>
          await ledgerFixture.readRun(seaCrashEffectBatch.runId),
      },
      (snapshot) =>
        snapshot?.events.length === crashRecoverySequence &&
        snapshot.events.at(-1)?.type === 'attempt-became-uncertain' &&
        snapshot.run.status === ledgerFixture.RunStatus.BLOCKED &&
        snapshot.invocations[0]?.status ===
          ledgerFixture.InvocationStatus.UNCERTAIN &&
        snapshot.attempts[0]?.status === ledgerFixture.AttemptStatus.ABANDONED,
      outputBlockedRecovery,
      'one compound managed-effect settlement',
    );
    const firstRecoveryResponseByte = await waitForPausedStdoutByte(
      outputBlockedRecovery,
    );
    assert.equal(firstRecoveryResponseByte.length, 1);
    assert.equal(firstRecoveryResponseByte.toString('utf8'), '{');
    // Mutation ownership is intentionally released before the command writes
    // its response. The crash boundary is therefore durable settlement after
    // a clean owner release, with only response delivery still in flight.
    assert.equal(await lifecycleObserver.readOwnership(), null);
    const responseAuthorityInput = {
      artifactPath: cleanArtifactPath,
      appId: embeddedManifest.app.id,
      cwd: cleanRunDirectory,
      env: operatorEnvironment,
      label: 'compound recovery released response',
    };
    const releasedResponseAuthority = seaCoordinatorHandoff.assertReleased(
      responseAuthorityInput,
    );
    assert.equal(
      outputBlockedRecovery.getExit(),
      null,
      `Relocated SEA drained a ${crashInspectionBytes}-byte response after the verifier consumed only its first byte.`,
    );
    const outputBlockedExit = await signalResidentService(
      outputBlockedRecovery,
      'SIGKILL',
    );
    assert.equal(outputBlockedExit.code, null);
    assert.equal(outputBlockedExit.signal, 'SIGKILL');
    outputBlockedRecovery.child.stdout?.destroy();
    assert.equal(
      await lifecycleObserver.readOwnership(),
      null,
      'response-loss SIGKILL resurrected released mutation ownership',
    );
    assert.deepEqual(
      seaCoordinatorHandoff.assertReleased(responseAuthorityInput),
      releasedResponseAuthority,
      'response-loss SIGKILL changed released coordinator authority',
    );

    const crashRunAfterKill = await ledgerFixture.readRun(
      seaCrashEffectBatch.runId,
    );
    assert.ok(crashRunAfterKill);
    assert.equal(
      crashRunAfterKill.events.length,
      crashRecoverySequence,
      'response-loss crash appended more than one compound recovery event',
    );
    assert.equal(
      crashRunAfterKill.events.at(-1)?.type,
      'attempt-became-uncertain',
    );
    assert.deepEqual(crashRunAfterKill.events.at(-1)?.actor, {
      kind: 'packaged-operator',
      id: packagedRevisionId,
    });
    const crashEffectsBeforeById = new Map(
      crashRunBeforeRecovery.effects.map((effect) => [effect.effectId, effect]),
    );
    const crashEffectsAfterKillById = new Map(
      crashRunAfterKill.effects.map((effect) => [effect.effectId, effect]),
    );
    const compoundRecoverySequence = crashRunAfterKill.events.at(-1).sequence;
    for (const effect of seaCrashEffectBatch.effects) {
      const before = crashEffectsBeforeById.get(effect.effectId);
      const after = crashEffectsAfterKillById.get(effect.effectId);
      assert.ok(before, `crash fixture lost pre-recovery ${effect.effectId}`);
      assert.ok(after, `crash recovery lost ${effect.effectId}`);
      assert.equal(
        after.status,
        effect.recoveredStatus || effect.initialStatus,
        `crash recovery settled ${effect.effectId} incorrectly`,
      );
      if (effect.recoveryAction) {
        assert.equal(
          after.lastSequence,
          compoundRecoverySequence,
          `crash recovery did not atomically settle ${effect.effectId}`,
        );
      } else {
        assert.deepEqual(
          after,
          before,
          `crash recovery rewrote terminal padding effect ${effect.effectId}`,
        );
      }
    }
    const crashReceiptsAfterKill =
      await ledgerFixture.readApplicationStateReceipts(
        embeddedManifest.app.id,
        crashReceiptIds,
      );
    assert.deepEqual(
      crashReceiptsAfterKill,
      crashReceiptsBeforeRecovery,
      'response-loss recovery dispatched an unresolved effect or rewrote a permanent receipt',
    );

    const repeatedCrashRecoveryText = runCommand(
      cleanArtifactPath,
      [
        'wharfie',
        'recover',
        '--run-id',
        seaCrashEffectBatch.runId,
        '--confirm-runner-stopped',
        '--json',
      ],
      {
        cwd: cleanRunDirectory,
        capture: true,
        env: operatorEnvironment,
      },
    ).stdout.trim();
    assert.ok(
      Buffer.byteLength(repeatedCrashRecoveryText, 'utf8') >=
        CRASH_RECOVERY_MIN_RESPONSE_BYTES,
      'restarted generic recovery response no longer exceeds the asserted backpressure floor',
    );
    const repeatedCrashRecovery = JSON.parse(repeatedCrashRecoveryText);
    assert.deepEqual(repeatedCrashRecovery.recovery, {
      action: 'none',
      changed: false,
    });
    assert.equal(repeatedCrashRecovery.run.status, 'BLOCKED');
    assert.equal(repeatedCrashRecovery.invocations[0].status, 'UNCERTAIN');
    assert.equal(repeatedCrashRecovery.attempts[0].status, 'ABANDONED');
    assert.equal(
      await lifecycleObserver.readOwnership(),
      null,
      'restarted recovery retained manual mutation ownership after output',
    );
    const crashRunAfterRestart = await ledgerFixture.readRun(
      seaCrashEffectBatch.runId,
    );
    assert.deepEqual(
      crashRunAfterRestart,
      crashRunAfterKill,
      'restarted packaged recovery changed durable run/effect/event truth',
    );
    assert.deepEqual(
      await ledgerFixture.readApplicationStateReceipts(
        embeddedManifest.app.id,
        crashReceiptIds,
      ),
      crashReceiptsBeforeRecovery,
      'restarted packaged recovery dispatched an unresolved effect or changed a receipt',
    );

    for (const target of effectRecoveryTargets) {
      const recoveryText = runCommand(
        target.command,
        [
          ...target.operatorPrefix,
          'recover',
          '--run-id',
          target.fixture.runId,
          '--confirm-runner-stopped',
          '--json',
        ],
        {
          cwd: cleanRunDirectory,
          capture: true,
          env: target.environment,
        },
      ).stdout.trim();
      assertManagedEffectBatchRecoveryView(recoveryText, target.fixture, {
        adapter: ledgerFixture.ApplicationStateAdapterDescriptor,
        actor: target.actor,
      });

      const durable = await ledgerFixture.readRun(target.fixture.runId);
      assert.equal(durable?.run.status, ledgerFixture.RunStatus.BLOCKED);
      assert.equal(
        durable?.invocations[0].status,
        ledgerFixture.InvocationStatus.UNCERTAIN,
      );
      assert.equal(
        durable?.attempts[0].status,
        ledgerFixture.AttemptStatus.ABANDONED,
      );
      const effectsById = new Map(
        durable?.effects.map((effect) => [effect.effectId, effect]),
      );
      const recoverySequence = durable?.events.at(-1)?.sequence;
      for (const effect of target.fixture.effects) {
        const retained = effectsById.get(effect.effectId);
        assert.ok(retained, `${target.label} lost ${effect.effectId}`);
        assert.equal(
          retained.status,
          effect.recoveredStatus || effect.initialStatus,
          `${target.label} settled ${effect.effectId} incorrectly`,
        );
        if (effect.recoveryAction) {
          assert.equal(
            retained.lastSequence,
            recoverySequence,
            `${target.label} did not settle ${effect.effectId} atomically`,
          );
        } else {
          assert.ok(
            retained.lastSequence < recoverySequence,
            `${target.label} rewrote terminal sibling ${effect.effectId}`,
          );
        }
      }
      const eventTypes = [
        ...seededManagedEffectEventTypes(target.fixture),
        'attempt-became-uncertain',
      ];
      const eventActors = [
        ...Array.from({ length: eventTypes.length - 1 }, () => ({
          kind: 'local',
          id: 'sea-verifier',
        })),
        target.actor,
      ];
      assert.deepEqual(
        durable?.events.map((/** @type {Record<string, any>} */ event) => ({
          type: event.type,
          actor: event.actor,
        })),
        eventTypes.map((type, index) => ({
          type,
          actor: eventActors[index],
        })),
        `${target.label} durable event truth diverged from its operator view`,
      );
      assert.equal(
        durable?.events.length,
        effectsBeforeActiveRefusal.get(target.fixture.runId).events.length + 1,
        `${target.label} recovery was not one compound ledger event`,
      );
      for (const effect of target.fixture.effects) {
        const durableReceipt = await ledgerFixture.readApplicationStateReceipt(
          embeddedManifest.app.id,
          effect.destinationEffectId,
        );
        assert.deepEqual(
          durableReceipt,
          effectReceiptsBeforeRecovery.get(effect.destinationEffectId),
          effect.receiptPresent
            ? `${target.label} recovery rewrote ${effect.effectId}'s permanent receipt`
            : `${target.label} recovery created a receipt for ${effect.effectId}`,
        );
      }
    }

    const packagedRecovery = JSON.parse(
      runCommand(
        cleanArtifactPath,
        [
          'wharfie',
          'recover',
          '--run-id',
          claimedRunId,
          '--confirm-runner-stopped',
          '--json',
        ],
        {
          cwd: cleanRunDirectory,
          capture: true,
          env: operatorEnvironment,
        },
      ).stdout,
    );
    assert.deepEqual(packagedRecovery.recovery, {
      action: 'released-unstarted-claim',
      changed: true,
    });
    assert.equal(packagedRecovery.run.revisionId, historicalOperatorRevisionId);
    assert.equal(
      packagedRecovery.invocations[0].status,
      ledgerFixture.InvocationStatus.RUNNABLE,
    );
    assert.equal(
      packagedRecovery.attempts[0].status,
      ledgerFixture.AttemptStatus.ABANDONED,
    );
    assert.equal(
      (await ledgerFixture.readRun(claimedRunId))?.attempts[0].status,
      ledgerFixture.AttemptStatus.ABANDONED,
    );

    secondResidentService = spawnResidentService(cleanArtifactPath, {
      cwd: cleanRunDirectory,
      env: residentEnvironment,
    });
    await waitForResidentControlVolume(controlPath, secondResidentService);
    const secondReady = await waitForResidentLifecycle(
      lifecycleObserver,
      (snapshot) => snapshot?.status === 'READY' && snapshot.generation === 2,
      secondResidentService,
      'READY generation 2 after recovery',
    );
    assert.notEqual(secondReady.sessionId, firstSessionId);
    assert.equal(secondReady.revisionId, packagedRevisionId);

    const secondExit = await signalResidentService(
      secondResidentService,
      'SIGTERM',
    );
    assert.equal(secondExit.code, 0);
    assert.equal(secondExit.signal, null);
    const stopped = await waitForDurableLifecycle(
      lifecycleObserver,
      (snapshot) => snapshot?.status === 'STOPPED' && snapshot.generation === 2,
      'STOPPED generation 2 after SIGTERM',
    );
    assert.equal(stopped.sessionId, secondReady.sessionId);
  } finally {
    await Promise.all([
      stopResidentServiceForCleanup(firstResidentService),
      stopResidentServiceForCleanup(secondResidentService),
      stopResidentServiceForCleanup(outputBlockedRecovery),
    ]);
    if (process.platform !== 'win32' && abruptlyTerminatedSessionEndpoint) {
      rmSync(abruptlyTerminatedSessionEndpoint, { force: true });
    }
  }

  if (process.platform !== 'win32' && abruptlyTerminatedSessionEndpoint) {
    assert.equal(
      existsSync(abruptlyTerminatedSessionEndpoint),
      false,
      'SEA verifier left the abruptly terminated resident socket behind',
    );
  }

  // The relocated main artifact is the only remaining consumer of its build
  // output. Remove those duplicate SEA bytes before the Linux-only second
  // revision is constructed.
  rmSync(outputDirectory, { recursive: true, force: true });
  assert.equal(existsSync(outputDirectory), false);
  verificationPhase = 'schedule-restart';
  const scheduleProof =
    process.platform === 'linux'
      ? await packageAndVerifyRelocatedSeaScheduleRestart({
          wharfieBin,
          appDirectory,
          cleanEnvironment,
          cleanRunDirectory,
          installedPackageRoot,
          baseRevisionId: packagedRevisionId,
        })
      : null;

  verificationPhase = 'artifact-integrity';
  const artifactSize = statSync(cleanArtifactPath).size;
  const artifactSha256 = createHash('sha256')
    .update(readFileSync(cleanArtifactPath))
    .digest('hex');
  assert.equal(
    artifactSha256,
    Buffer.from(packagedArtifact.byteDigest.value, 'base64url').toString('hex'),
  );
  process.stdout.write(
    `Observer control-store reads: ${JSON.stringify(observerControlReads)}\n`,
  );
  assertApplicationStateResidual();
  process.stdout.write(
    `Verified installed Wharfie ${installedVersion}, source and generated CLI argv/stdio/exit semantics, source CLI activity, clean generated ${process.platform} SEA activity, and relocated-SEA durable managed-effect execution/idempotent replay plus app-scoped exact-run inspection/recovery/reconciliation/cancellation command boundaries, explicit public coordinator takeover-and-release with exact receipt replay before every confirmed killed-owner restart and unchanged RELEASED authority across owner-free response-loss crashes, eight-boundary relocated-SEA managed-effect SIGKILL recovery/replay without destination redispatch, three-boundary relocated-SEA mixed-settlement SIGKILL recovery/replay with exact payload reuse and no destination redispatch, four-disposition relocated-SEA effect reconciliation from a late receipt and permanent not-applied resolution with destination, payload-publication, and ledger-response SIGKILL replay and no authored app, activity, or normal adapter dispatch, six-boundary public-command relocated-SEA managed-effect successor authorization/start/destination/terminal SIGKILL recovery with response-loss replay, orphan payload reuse, inserted and already-present receipt outcomes, immutable causal source/target history, and no authored app, activity, or normal-adapter redispatch, cross-surface public workflow start/replay, offline run-level workflow cancellation, persisted timer-deadline SIGKILL/takeover plus current-wait signal acceptance and exact replay, and five-boundary relocated-SEA workflow claim/start/terminal/recovery-response/reconciliation-response SIGKILL recovery with exact linear successor authority and no authored redispatch, atomic mixed PENDING/STARTED managed-effect settlement from permanent receipt/absence evidence, live current-revision resident recovery without authored activity redispatch or process exit, relocated-SEA compound-recovery response-loss SIGKILL/restart, durable ledger-service crash recovery with locked LMDB and Node unavailable on PATH${scheduleProof ? `, and due schedule ${scheduleProof.expected.occurrenceId} with one physical dispatch across real SIGKILL/replacement and an unchanged post-restart poll` : ', with the due-schedule/restart proof correctly gated to Linux'} (${artifactSize} bytes; sha256 ${artifactSha256})\n`,
  );
} catch (error) {
  verificationError = error;
  retainSeaFailure(error);
} finally {
  for (const cleanup of [
    () => packaged?.cleanup(),
    () => rmSync(verificationRoot, { recursive: true, force: true }),
  ]) {
    try {
      cleanup();
    } catch (error) {
      verificationCleanupErrors.push(error);
    }
  }
  if (existsSync(verificationRoot)) {
    verificationCleanupErrors.push(
      new Error(`SEA verifier work remains after cleanup: ${verificationRoot}`),
    );
  }
}
if (verificationError || verificationCleanupErrors.length > 0) {
  if (!verificationError) {
    verificationPhase = 'cleanup';
    retainSeaFailure(verificationCleanupErrors[0]);
  }
  if (verificationError && verificationCleanupErrors.length === 0) {
    throw verificationError;
  }
  throw new AggregateError(
    [
      ...(verificationError ? [verificationError] : []),
      ...verificationCleanupErrors,
    ],
    'Package SEA verification failed and cleanup was incomplete.',
  );
}

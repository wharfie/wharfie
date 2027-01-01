import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import path from 'node:path';
import {
  attachSeaInspector,
  spawnInspectorPausedProcess,
} from '../../sea-inspector.js';
import {
  SEA_CRASH_ADAPTER_BREAKPOINT,
  SEA_CRASH_CASES,
  SEA_CRASH_EFFECT_ID,
} from './breakpoints.js';
import {
  CRASH_RECOVERY_TIMEOUT_MS,
  seaCoordinatorHandoff,
  signalResidentService,
  stopResidentServiceForCleanup,
} from './children.js';
import {
  SEA_STOPPED_ATTEMPT_DIAGNOSTIC,
  terminalDeliveryAuthority,
} from './effect-evidence.js';
import {
  createVerifierPackagedStorageLayout,
  createInstalledLedgerLifecycleObserver,
} from './installed-store.js';
import { createInstalledExecutionLedgerFixture } from './installed-ledger.js';
import { readPayloadReachability } from './payloads.js';
import {
  bindInstalledBreakpointSource,
  resumeToSeaCrashBoundary,
  runInspectorGuardedSeaJson,
  assertCompletedCases,
} from './inspector.js';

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
export async function verifyRelocatedSeaCrashMatrix(options) {
  const recoveryActor = {
    kind: 'packaged-operator',
    id: options.revisionId,
  };
  const completed = [];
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
    completed.push(scenario.label);
  }
  assertCompletedCases(SEA_CRASH_CASES, completed);
}

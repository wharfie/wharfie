import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  attachSeaInspector,
  spawnInspectorPausedProcess,
} from '../../sea-inspector.js';
import {
  SEA_ACTIVITY_DISPATCH_BREAKPOINT,
  SEA_APP_CLI_DISPATCH_BREAKPOINT,
  SEA_CRASH_ADAPTER_BREAKPOINT,
  SEA_CRASH_DESTINATION_WRITE_BREAKPOINT,
  SEA_EFFECT_RECONCILIATION_CRASH_CASES,
  SEA_EFFECT_RESOLUTION_WRITE_BREAKPOINT,
} from './breakpoints.js';
import {
  CRASH_RECOVERY_TIMEOUT_MS,
  seaCoordinatorHandoff,
  signalResidentService,
  stopResidentServiceForCleanup,
} from './children.js';
import {
  createVerifierPackagedStorageLayout,
  createInstalledLedgerLifecycleObserver,
} from './installed-store.js';
import { createInstalledExecutionLedgerFixture } from './installed-ledger.js';
import {
  assertManagedEffectBatchRecoveryView,
  assertSettledManagedEffectBatchRun,
  readManagedEffectBatchDestinations,
  readManagedEffectBatchDeliveries,
} from './effect-evidence.js';
import {
  assertUncertainManagedEffectReconciliationRun,
  assertManagedEffectReconciliationView,
  assertManagedEffectReconciliationPayload,
} from './reconciliation-evidence.js';
import { readPayloadStorageSnapshot } from './payloads.js';
import {
  bindInstalledBreakpointSource,
  resumeToSeaCrashBoundary,
  runInspectorGuardedSeaJson,
  assertCompletedCases,
} from './inspector.js';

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
 * Exercise destination-backed reconciliation through one relocated SEA and
 * one shared stopped attempt. Four uncertain siblings prove the late-receipt
 * terminal plus destination-resolution, payload-publication, and ledger-
 * response crashes without dispatching authored activity or a normal adapter.
 * @param {{artifactPath: string, appId: string, cleanEnvironment: Record<string, string>, installedPackageRoot: string, revisionId: string, root: string}} options - Matrix inputs.
 * @returns {Promise<void>} - Resolves after every disposition and replay is exact.
 */
export async function verifyRelocatedSeaEffectReconciliationCrashMatrix(
  options,
) {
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
    const completed = [];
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
      completed.push(scenario.label);
    }
    assertCompletedCases(SEA_EFFECT_RECONCILIATION_CRASH_CASES, completed);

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

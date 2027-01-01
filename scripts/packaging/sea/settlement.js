import assert from 'node:assert/strict';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import {
  attachSeaInspector,
  spawnInspectorPausedProcess,
} from '../../sea-inspector.js';
import {
  SEA_CRASH_ADAPTER_BREAKPOINT,
  SEA_CRASH_DESTINATION_WRITE_BREAKPOINT,
  SEA_MIXED_SETTLEMENT_CRASH_CASES,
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
  seededManagedEffectEventTypes,
  assertManagedEffectBatchRecoveryView,
  assertSettledManagedEffectBatchRun,
  readManagedEffectBatchDestinations,
  readManagedEffectBatchDeliveries,
  terminalDeliveryAuthority,
} from './effect-evidence.js';
import { readPayloadStorageSnapshot } from './payloads.js';
import {
  bindInstalledBreakpointSource,
  resumeToSeaCrashBoundary,
  runInspectorGuardedSeaJson,
  assertCompletedCases,
} from './inspector.js';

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
 * Exercise stopped mixed-effect settlement persistence through the relocated
 * SEA, real SIGKILL, packaged recovery, and packaged recovery replay.
 * @param {{artifactPath: string, appId: string, cleanEnvironment: Record<string, string>, installedPackageRoot: string, revisionId: string, root: string}} options - Matrix inputs.
 * @returns {Promise<void>} - Resolves after all mixed crash cases recover exactly.
 */
export async function verifyRelocatedSeaMixedSettlementCrashMatrix(options) {
  const recoveryActor = {
    kind: 'packaged-operator',
    id: options.revisionId,
  };
  const completed = [];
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
    completed.push(scenario.label);
  }
  assertCompletedCases(SEA_MIXED_SETTLEMENT_CRASH_CASES, completed);
}

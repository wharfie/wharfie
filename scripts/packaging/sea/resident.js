import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { runCommand } from '../../package-verification.js';
import {
  seaCoordinatorHandoff,
  spawnResidentService,
  signalResidentService,
  waitForPausedStdoutByte,
  stopResidentServiceForCleanup,
  waitForDurableLifecycle,
  waitForDurableRun,
  waitForResidentLifecycle,
  waitForResidentControlVolume,
} from './children.js';
import {
  createVerifierPackagedStorageLayout,
  createInstalledLedgerLifecycleObserver,
} from './installed-store.js';
import { createInstalledExecutionLedgerFixture } from './installed-ledger.js';
import {
  seededManagedEffectEventTypes,
  assertManagedEffectBatchInspectionView,
  assertManagedEffectBatchRecoveryView,
  assertSettledManagedEffectBatchRun,
  readManagedEffectBatchDestinations,
} from './effect-evidence.js';

const CRASH_RECOVERY_MIN_RESPONSE_BYTES = 512 * 1024;

const CRASH_RECOVERY_TERMINAL_PADDING_EFFECTS = 20;

/**
 * @typedef {object} ResidentFixture
 * @property {string} controlPath - Shared control store.
 * @property {string} sessionPath - Resident session directory.
 * @property {Record<string, string>} operatorEnvironment - Packaged commands.
 * @property {Record<string, string>} sourceOperatorEnvironment - Installed source commands.
 * @property {Record<string, string>} residentEnvironment - Packaged resident.
 * @property {string} residentActivityDispatchMarkerPath - Detect authored redispatch.
 * @property {import('./installed-store.js').InstalledLedgerLifecycleObserver} lifecycleObserver - Ownership and readiness checks.
 * @property {import('./installed-ledger.js').InstalledExecutionLedgerFixture} ledgerFixture - Current revision.
 * @property {string} historicalOperatorRevisionId - Historical revision unavailable to the resident.
 * @property {import('./installed-ledger.js').InstalledExecutionLedgerFixture} operatorLedgerFixture - Historical command targets.
 */

/**
 * Prepare both revisions before the first durable command opens the store.
 * @param {{cleanRunDirectory: string, cleanEnvironment: Record<string, string>, installedPackageRoot: string, appId: string, packagedRevisionId: string}} options - Relocated application and its installed runtime.
 * @returns {Promise<ResidentFixture>} - Shared stores and process environments.
 */
export async function createResidentFixture({
  cleanRunDirectory,
  cleanEnvironment,
  installedPackageRoot,
  appId,
  packagedRevisionId,
}) {
  const {
    dataRoot,
    controlPath,
    payloadPath,
    sessionPath,
    applicationStatePath,
    tableName: ledgerTableName,
  } = createVerifierPackagedStorageLayout({
    appId,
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
    appId,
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
  return {
    operatorEnvironment,
    ledgerFixture,
    controlPath,
    sessionPath,
    sourceOperatorEnvironment,
    residentEnvironment,
    residentActivityDispatchMarkerPath,
    lifecycleObserver,
    historicalOperatorRevisionId,
    operatorLedgerFixture,
  };
}

/**
 * Exercise recovery before, during and after ownership, including response loss.
 * @param {ResidentFixture & {
 *   cleanArtifactPath: string,
 *   cleanRunDirectory: string,
 *   appId: string,
 *   packagedRevisionId: string,
 *   appDirectory: string,
 *   wharfieBin: string
 * }} options - Exact source and SEA commands, resident and historical fixtures.
 * @returns {Promise<void>} - Resolves after both residents and the blocked response are cleaned up.
 */
export async function verifyResidentRecovery({
  cleanArtifactPath,
  cleanRunDirectory,
  appId,
  packagedRevisionId,
  appDirectory,
  wharfieBin,
  operatorEnvironment,
  ledgerFixture,
  controlPath,
  sessionPath,
  sourceOperatorEnvironment,
  residentEnvironment,
  residentActivityDispatchMarkerPath,
  lifecycleObserver,
  historicalOperatorRevisionId,
  operatorLedgerFixture,
}) {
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
      appId,
      'source-mixed-effect-recovery',
      recoveryEffectSpecs('source'),
    );
  const seaEffectBatch =
    await operatorLedgerFixture.createApplicationStateRecoveryBatchRun(
      appId,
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
      appId,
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
      appId,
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
      appId,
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
    assert.equal(firstReady.appId, appId);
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
      { kind: 'resident-recovery', id: appId },
      undefined,
    );
    assert.deepEqual(
      await readManagedEffectBatchDestinations(
        ledgerFixture,
        appId,
        residentEffectBatch,
      ),
      residentDestinationsBeforeRecovery,
    );
    assert.equal(existsSync(residentActivityDispatchMarkerPath), false);
    assert.equal(firstResidentService.getExit(), null);
    await lifecycleObserver.assertReady(await lifecycleObserver.read());

    const postRecoveryIdempotencyKey = 'resident-post-managed-effect-recovery';
    const postRecoveryRunId = ledgerFixture.createRunId(
      appId,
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
      appId,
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
        appId,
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
      appId,
      'packaged-operator-claimed-run',
    );
    const crossAppRunId = await operatorLedgerFixture.createClaimedRun(
      'other-portable-app',
      'packaged-operator-cross-app-run',
    );
    const missingRunId = operatorLedgerFixture.createRunId(
      appId,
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
          appId,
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
      await ledgerFixture.readApplicationStateReceipts(appId, crashReceiptIds);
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
      appId,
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
      appId,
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
      await ledgerFixture.readApplicationStateReceipts(appId, crashReceiptIds);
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
      await ledgerFixture.readApplicationStateReceipts(appId, crashReceiptIds),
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
          appId,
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
}

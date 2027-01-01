import assert from 'node:assert/strict';
import { runCommand } from '../../package-verification.js';
import { SEA_CRASH_EFFECT_ID } from './breakpoints.js';

/**
 * Prove completion and idempotent replay before any recovery work.
 * @param {{
 *   cleanArtifactPath: string,
 *   cleanRunDirectory: string,
 *   appId: string,
 *   packagedRevisionId: string,
 *   operatorEnvironment: Record<string, string>,
 *   ledgerFixture: Pick<import('./installed-ledger.js').InstalledExecutionLedgerFixture, 'createRunId' | 'RunStatus' | 'InvocationStatus' | 'AttemptStatus' | 'EffectStatus' | 'ApplicationStateAdapterDescriptor' | 'readRun' | 'readExecutionPayload' | 'readApplicationStateReceipt'>
 * }} options - Relocated command and installed readback.
 * @returns {Promise<void>} - Resolves after verifying the unchanged ledger and destination receipt.
 */
export async function verifyDurableExecution({
  cleanArtifactPath,
  cleanRunDirectory,
  appId,
  packagedRevisionId,
  operatorEnvironment,
  ledgerFixture,
}) {
  const durableIdempotencyKey = 'packaged-durable-managed-effect';
  const durableRunId = ledgerFixture.createRunId(appId, durableIdempotencyKey);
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
    appId,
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
      appId,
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
      namespace: appId,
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
      appId,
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
      appId,
      durableEffect.destinationEffectId,
    ),
    durableReceiptBeforeRetry,
    'repeated packaged durable run changed its destination receipt',
  );
}

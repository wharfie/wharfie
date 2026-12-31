import assert from 'node:assert/strict';

const SEA_RECOVERY_CANCELLATION_REASON = Object.freeze({
  kind: 'managed-effect-cancelled-before-start',
  phase: 'before-durable-effect-start',
  message:
    'The retained request never crossed the durable adapter-dispatch boundary before runner exclusion.',
});

const SEA_RECOVERY_UNCERTAINTY_REASON = Object.freeze({
  kind: 'managed-effect-recovery-outcome-unknown',
  phase: 'after-runner-exclusion',
  message:
    'The retained effect was started, but its destination exposed no permanent verifier-backed outcome receipt.',
});

const SEA_STOPPED_ATTEMPT_RECOVERY_REASON = Object.freeze({
  kind: 'operator-recovery-after-start',
  phase: 'after-runner-exclusion',
  message:
    'The prior runner stopped after durable attempt start; its physical activity outcome is unknown.',
});

export const SEA_STOPPED_ATTEMPT_DIAGNOSTIC = Object.freeze({
  schemaVersion: 1,
  category: 'operator-recovery-after-start',
  startFrame: 'unknown',
  terminalFrame: 'unknown',
});

/**
 * Assert the effect/history surface has one exact public shape and contains no
 * retained destination or logical-request material.
 * @param {string} serialized - Exact CLI JSON output.
 * @param {{runId: string, storeId: string, effects: {effectId: string, destinationEffectId: string, requestKey: string}[], secrets: string[]}} fixture - Seeded retained effect set.
 * @param {Record<string, any>} view - Parsed operator view.
 * @param {{adapter: Record<string, any>, statuses: Map<string, string>}} expected - Public effect rows.
 */
export function assertManagedEffectOperatorRedaction(
  serialized,
  fixture,
  view,
  expected,
) {
  for (const attempt of view.attempts) {
    const recovered = attempt.status === 'ABANDONED';
    assert.deepEqual(Object.keys(attempt).sort(), [
      'attemptId',
      'claimedAt',
      ...(recovered ? ['diagnostic'] : []),
      'generation',
      'invocationId',
      'lastSequence',
      'startedAt',
      'status',
      'updatedAt',
      'version',
    ]);
    if (recovered) {
      assert.deepEqual(attempt.diagnostic, SEA_STOPPED_ATTEMPT_DIAGNOSTIC);
    }
  }
  assert.equal(view.effects.length, fixture.effects.length);
  const rowsByEffectId = new Map(
    view.effects.map((/** @type {Record<string, any>} */ effect) => [
      effect.effectId,
      effect,
    ]),
  );
  for (const effect of fixture.effects) {
    const row = rowsByEffectId.get(effect.effectId);
    assert.ok(row, `operator view omitted managed effect ${effect.effectId}`);
    assert.deepEqual(Object.keys(row).sort(), [
      'adapter',
      'createdAt',
      'effectId',
      'invocationId',
      'lastSequence',
      'status',
      'updatedAt',
      'version',
    ]);
    assert.equal(row.status, expected.statuses.get(effect.effectId));
    assert.deepEqual(row.adapter, expected.adapter);
  }
  for (const event of view.history) {
    assert.deepEqual(Object.keys(event).sort(), [
      'actor',
      'observedAt',
      'sequence',
      'type',
    ]);
  }
  for (const secret of [
    ...fixture.secrets,
    ...fixture.effects.flatMap((effect) => [
      effect.requestKey,
      effect.destinationEffectId,
    ]),
    fixture.storeId,
    'destinationEffectId',
    'destination',
    'evidence',
    'coordinatorEpoch',
    'invocationGeneration',
    '"fence"',
    'fencingToken',
  ]) {
    assert.equal(
      serialized.includes(secret),
      false,
      `managed-effect operator view disclosed ${secret}`,
    );
  }
}

/**
 * @param {{effects: {initialStatus: string}[]}} fixture - Seeded effect set.
 * @returns {string[]} - Exact event vocabulary before stopped recovery.
 */
export function seededManagedEffectEventTypes(fixture) {
  const eventTypes = [
    'manual-run-created',
    'attempt-claimed',
    'attempt-started',
  ];
  for (const effect of fixture.effects) {
    eventTypes.push('effect-requested');
    if (effect.initialStatus !== 'PENDING') eventTypes.push('effect-started');
    if (effect.initialStatus === 'COMPLETED') {
      eventTypes.push('effect-completed');
    }
  }
  return eventTypes;
}

/**
 * Assert source and packaged pre-recovery inspection expose the same exact
 * schema-v4 mixed effect set without retained requests or destinations.
 * @param {string} serialized - Exact CLI JSON output.
 * @param {{runId: string, storeId: string, effects: {effectId: string, initialStatus: string, destinationEffectId: string, requestKey: string, receiptPresent: boolean, recoveryAction?: string, recoveredStatus?: string}[], secrets: string[]}} fixture - Seeded retained effect set.
 * @param {Record<string, any>} adapter - Expected public adapter descriptor.
 * @returns {Record<string, any>} - Parsed inspection view.
 */
export function assertManagedEffectBatchInspectionView(
  serialized,
  fixture,
  adapter,
) {
  const view = JSON.parse(serialized);
  assert.deepEqual(Object.keys(view).sort(), [
    'attempts',
    'effects',
    'history',
    'integrity',
    'invocations',
    'kind',
    'run',
    'schemaVersion',
    'signalDeliveries',
    'signalWaits',
    'timers',
  ]);
  assert.equal(view.schemaVersion, 8);
  assert.equal(view.kind, 'wharfie.execution-ledger.run');
  assert.deepEqual(view.integrity, { verified: true });
  assert.equal(view.run.runId, fixture.runId);
  assert.equal(view.run.status, 'RUNNING');
  assert.equal(view.invocations.length, 1);
  assert.equal(view.invocations[0].status, 'RUNNING');
  assert.equal(view.attempts.length, 1);
  assert.equal(view.attempts[0].status, 'STARTED');
  assertManagedEffectOperatorRedaction(serialized, fixture, view, {
    adapter,
    statuses: new Map(
      fixture.effects.map((effect) => [effect.effectId, effect.initialStatus]),
    ),
  });
  const expectedEventTypes = seededManagedEffectEventTypes(fixture);
  assert.deepEqual(
    view.history.map((/** @type {Record<string, any>} */ event) => event.type),
    expectedEventTypes,
  );
  assert.deepEqual(
    view.history.map((/** @type {Record<string, any>} */ event) => event.actor),
    Array.from({ length: expectedEventTypes.length }, () => ({
      kind: 'local',
      id: 'sea-verifier',
    })),
  );
  return view;
}

/**
 * Assert one CLI recovery response remains both semantically complete and
 * operator-redacted.
 * @param {string} serialized - Exact CLI JSON output.
 * @param {{runId: string, storeId: string, effects: {effectId: string, initialStatus: string, destinationEffectId: string, requestKey: string, receiptPresent: boolean, recoveryAction?: string, recoveredStatus?: string}[], secrets: string[]}} fixture - Seeded retained effect set.
 * @param {{adapter: Record<string, any>, actor: Record<string, any>, recovery?: Record<string, any>}} expected - Recovery truth.
 * @returns {Record<string, any>} - Parsed recovery view.
 */
export function assertManagedEffectBatchRecoveryView(
  serialized,
  fixture,
  expected,
) {
  const view = JSON.parse(serialized);
  assert.deepEqual(Object.keys(view).sort(), [
    'attempts',
    'effects',
    'history',
    'integrity',
    'invocations',
    'kind',
    'recovery',
    'run',
    'schemaVersion',
    'signalDeliveries',
    'signalWaits',
    'timers',
  ]);
  assert.equal(view.schemaVersion, 8);
  assert.equal(view.kind, 'wharfie.execution-ledger.recovery');
  assert.deepEqual(view.integrity, { verified: true });
  assert.equal(view.run.runId, fixture.runId);
  assert.equal(view.run.status, 'BLOCKED');
  assert.equal(view.invocations.length, 1);
  assert.equal(view.invocations[0].status, 'UNCERTAIN');
  assert.equal(view.attempts.length, 1);
  assert.equal(view.attempts[0].status, 'ABANDONED');
  const managedEffects = fixture.effects
    .filter((effect) => effect.recoveryAction)
    .map((effect) => ({
      effectId: effect.effectId,
      action: effect.recoveryAction,
      status: effect.recoveredStatus,
    }))
    .sort((left, right) => left.effectId.localeCompare(right.effectId));
  assert.deepEqual(
    view.recovery,
    expected.recovery || {
      action: 'settled-managed-effect-set',
      changed: true,
      managedEffects,
    },
  );
  assertManagedEffectOperatorRedaction(serialized, fixture, view, {
    adapter: expected.adapter,
    statuses: new Map(
      fixture.effects.map((effect) => [
        effect.effectId,
        effect.recoveredStatus || effect.initialStatus,
      ]),
    ),
  });
  const eventTypes = [
    ...seededManagedEffectEventTypes(fixture),
    'attempt-became-uncertain',
  ];
  const eventActors = [
    ...Array.from({ length: view.history.length - 1 }, () => ({
      kind: 'local',
      id: 'sea-verifier',
    })),
    expected.actor,
  ];
  assert.deepEqual(
    view.history.map((/** @type {Record<string, any>} */ event) => event.type),
    eventTypes,
  );
  assert.deepEqual(
    view.history.map((/** @type {Record<string, any>} */ event) => event.actor),
    eventActors,
  );
  return view;
}

/**
 * Assert one atomic stopped-attempt settlement without weakening terminal
 * sibling authority.
 * @param {Record<string, any>} before - Exact seeded run.
 * @param {Record<string, any>} after - Exact settled run.
 * @param {{payloadStoreId: string, effects: {effectId: string, initialStatus: string, recoveryAction?: string, recoveredStatus?: string}[]}} fixture - Seeded effect batch.
 * @param {Record<string, any>} actor - Expected settlement actor.
 * @param {{key: string, size: number, sha256: string} | undefined} recoveredPayloadFile - Exact recovered outcome payload bytes when the fixture includes receipt recovery.
 * @returns {Record<string, any>} - Compound settlement event.
 */
export function assertSettledManagedEffectBatchRun(
  before,
  after,
  fixture,
  actor,
  recoveredPayloadFile,
) {
  assert.deepEqual(Object.keys(after).sort(), Object.keys(before).sort());
  assert.equal(before.invocations.length, 1);
  assert.equal(after.invocations.length, before.invocations.length);
  assert.equal(before.attempts.length, 1);
  assert.equal(after.attempts.length, before.attempts.length);
  assert.equal(after.effects.length, before.effects.length);
  assert.deepEqual(after.events.slice(0, before.events.length), before.events);
  assert.equal(after.events.length, before.events.length + 1);
  const closure = after.events.at(-1);
  assert.equal(closure.type, 'attempt-became-uncertain');
  assert.deepEqual(closure.actor, actor);
  assert.equal(closure.sequence, before.head.sequence + 1);
  assert.equal(closure.observed_at, after.run.updatedAt);

  const expectedRun = {
    ...before.run,
    status: 'BLOCKED',
    version: before.run.version + 1,
    lastSequence: closure.sequence,
    updatedAt: closure.observed_at,
  };
  const expectedInvocation = {
    ...before.invocations[0],
    status: 'UNCERTAIN',
    uncertainty: SEA_STOPPED_ATTEMPT_RECOVERY_REASON,
    version: before.invocations[0].version + 1,
    lastSequence: closure.sequence,
    updatedAt: closure.observed_at,
  };
  const expectedAttempt = {
    ...before.attempts[0],
    status: 'ABANDONED',
    abandonment: SEA_STOPPED_ATTEMPT_RECOVERY_REASON,
    version: before.attempts[0].version + 1,
    lastSequence: closure.sequence,
    updatedAt: closure.observed_at,
  };
  assert.deepEqual(after.head, {
    ...before.head,
    version: before.head.version + 1,
    sequence: closure.sequence,
  });
  assert.deepEqual(after.run, expectedRun);
  assert.deepEqual(after.invocations[0], expectedInvocation);
  assert.deepEqual(after.attempts[0], expectedAttempt);
  assert.deepEqual(closure.payload.run, expectedRun);
  assert.deepEqual(closure.payload.invocation, expectedInvocation);
  assert.deepEqual(closure.payload.attempt, expectedAttempt);

  const beforeById = new Map(
    before.effects.map((/** @type {Record<string, any>} */ effect) => [
      effect.effectId,
      effect,
    ]),
  );
  const afterById = new Map(
    after.effects.map((/** @type {Record<string, any>} */ effect) => [
      effect.effectId,
      effect,
    ]),
  );
  assert.deepEqual(
    after.effects.map(
      (/** @type {Record<string, any>} */ effect) => effect.effectId,
    ),
    before.effects.map(
      (/** @type {Record<string, any>} */ effect) => effect.effectId,
    ),
  );
  const closureEffects = closure.payload.effects || [];
  assert.deepEqual(
    closureEffects.map(
      (/** @type {Record<string, any>} */ effect) => effect.effectId,
    ),
    fixture.effects
      .filter((effect) => effect.recoveryAction)
      .map((effect) => effect.effectId),
  );
  const closureById = new Map(
    closureEffects.map((/** @type {Record<string, any>} */ effect) => [
      effect.effectId,
      effect,
    ]),
  );
  for (const expected of fixture.effects) {
    const prior = beforeById.get(expected.effectId);
    const retained = afterById.get(expected.effectId);
    assert.ok(prior, `seeded batch omitted ${expected.effectId}`);
    assert.ok(retained, `settled batch omitted ${expected.effectId}`);
    if (!expected.recoveryAction) {
      assert.deepEqual(
        retained,
        prior,
        `settlement rewrote terminal sibling ${expected.effectId}`,
      );
      assert.equal(closureById.has(expected.effectId), false);
      continue;
    }
    /** @type {Record<string, any>} */
    let intendedDelta;
    if (expected.recoveryAction === 'cancelled-before-start') {
      intendedDelta = {
        status: 'CANCELLED',
        cancellation: SEA_RECOVERY_CANCELLATION_REASON,
      };
    } else if (expected.recoveryAction === 'outcome-uncertain') {
      intendedDelta = {
        status: 'UNCERTAIN',
        uncertainty: SEA_RECOVERY_UNCERTAINTY_REASON,
      };
    } else {
      assert.equal(expected.recoveryAction, 'outcome-recovered');
      assert.ok(
        recoveredPayloadFile,
        'receipt recovery requires the exact recovered payload file',
      );
      const outcomeRef = retained.outcomeRef;
      assert.ok(outcomeRef, 'recovered effect omitted its outcome reference');
      assert.deepEqual(Object.keys(outcomeRef).sort(), [
        'digest',
        'kind',
        'mediaType',
        'payloadId',
        'payloadSchema',
        'schemaVersion',
        'size',
        'storage',
      ]);
      assert.equal(outcomeRef.schemaVersion, 1);
      assert.equal(outcomeRef.kind, 'executionPayloadReference');
      assert.equal(outcomeRef.mediaType, 'application/json');
      assert.equal(
        outcomeRef.payloadSchema,
        'wharfie.execution.managed-effect-outcome.v2',
      );
      assert.deepEqual(outcomeRef.digest, {
        algorithm: 'sha256',
        value: Buffer.from(recoveredPayloadFile.sha256, 'hex').toString(
          'base64url',
        ),
      });
      assert.equal(outcomeRef.size, recoveredPayloadFile.size);
      assert.deepEqual(outcomeRef.storage, {
        kind: 'wharfie.local-content-addressed.v1',
        storeId: fixture.payloadStoreId,
        key: recoveredPayloadFile.key,
      });
      intendedDelta = {
        status: 'COMPLETED',
        terminal: { ok: true },
        outcomeRef,
      };
    }
    const intended = {
      ...prior,
      ...intendedDelta,
      version: prior.version + 1,
      lastSequence: closure.sequence,
      updatedAt: closure.observed_at,
    };
    assert.equal(intended.status, expected.recoveredStatus);
    assert.deepEqual(retained, intended);
    assert.deepEqual(closureById.get(expected.effectId), intended);
  }
  return closure;
}

/**
 * Read exact receipt and business authority for every batch member.
 * @param {{readApplicationStateDestination: (appId: string, destinationEffectId: string, logicalKey: string) => Promise<{receipt: Record<string, any> | null, resolution: Record<string, any> | null, business: Record<string, any> | null}>}} ledgerFixture - Installed fixture reader.
 * @param {string} appId - Packaged application identity.
 * @param {{effects: {effectId: string, destinationEffectId: string, requestKey: string}[]}} batch - Seeded batch.
 * @returns {Promise<Record<string, any>>} - Stable destination snapshots by effect.
 */
export async function readManagedEffectBatchDestinations(
  ledgerFixture,
  appId,
  batch,
) {
  return Object.fromEntries(
    await Promise.all(
      batch.effects.map(async (effect) => [
        effect.effectId,
        await ledgerFixture.readApplicationStateDestination(
          appId,
          effect.destinationEffectId,
          effect.requestKey,
        ),
      ]),
    ),
  );
}

/**
 * Read verified effect delivery authority for every batch member.
 * @param {{readManagedEffectDelivery: (runId: string, effectId: string) => Promise<Record<string, any> | null>}} ledgerFixture - Installed fixture reader.
 * @param {{runId: string, effects: {effectId: string}[]}} batch - Seeded batch.
 * @returns {Promise<Record<string, Record<string, any> | null>>} - Delivery snapshots by effect.
 */
export async function readManagedEffectBatchDeliveries(ledgerFixture, batch) {
  return Object.fromEntries(
    await Promise.all(
      batch.effects.map(async (effect) => [
        effect.effectId,
        await ledgerFixture.readManagedEffectDelivery(
          batch.runId,
          effect.effectId,
        ),
      ]),
    ),
  );
}

/**
 * Project only terminal effect authority that recovery must preserve exactly.
 * @param {Record<string, any> | null} delivery - Verified effect delivery.
 * @returns {Record<string, any> | null} - Stable terminal authority.
 */
export function terminalDeliveryAuthority(delivery) {
  if (!delivery?.resultFrame) return null;
  return {
    effect: delivery.effect,
    outcome: delivery.outcome,
    resultFrame: delivery.resultFrame,
  };
}

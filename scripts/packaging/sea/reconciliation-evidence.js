import assert from 'node:assert/strict';
import { assertManagedEffectOperatorRedaction } from './effect-evidence.js';

/**
 * Assert the singular V8 event advances only one uncertain effect while the
 * enclosing stopped attempt and every sibling remain exact retained history.
 * @param {Record<string, any>} before - Verified run immediately before reconciliation.
 * @param {Record<string, any>} after - Verified run immediately after reconciliation.
 * @param {{effects: {effectId: string}[]}} batch - Shared stopped-effect batch.
 * @param {{effectId: string, reconciliationId: string, status: 'COMPLETED'|'NOT_APPLIED', actor: Record<string, any>, reason: string, verifier: Record<string, any>}} expected - Exact reconciliation authority.
 * @returns {{event: Record<string, any>, effect: Record<string, any>, reconciliation: Record<string, any>}} - Verified appended authority.
 */
export function assertUncertainManagedEffectReconciliationRun(
  before,
  after,
  batch,
  expected,
) {
  assert.deepEqual(Object.keys(after).sort(), Object.keys(before).sort());
  assert.equal(before.run.status, 'BLOCKED');
  assert.equal(after.run.status, 'BLOCKED');
  assert.equal(before.invocations.length, 1);
  assert.equal(after.invocations.length, 1);
  assert.equal(before.attempts.length, 1);
  assert.equal(after.attempts.length, 1);
  assert.equal(before.effects.length, batch.effects.length);
  assert.equal(after.effects.length, batch.effects.length);
  assert.deepEqual(after.events.slice(0, before.events.length), before.events);
  assert.equal(after.events.length, before.events.length + 1);

  const event = after.events.at(-1);
  assert.equal(event.type, 'uncertain-effect-reconciled');
  assert.equal(
    event.transition_id,
    `reconcile-effect:${expected.reconciliationId}`,
  );
  assert.equal(event.sequence, before.head.sequence + 1);
  assert.deepEqual(event.actor, expected.actor);
  assert.deepEqual(after.head, {
    ...before.head,
    version: before.head.version + 1,
    sequence: event.sequence,
  });

  const expectedRun = {
    ...before.run,
    version: before.run.version + 1,
    lastSequence: event.sequence,
    updatedAt: event.observed_at,
  };
  const expectedInvocation = {
    ...before.invocations[0],
    version: before.invocations[0].version + 1,
    lastSequence: event.sequence,
    updatedAt: event.observed_at,
  };
  assert.deepEqual(after.run, expectedRun);
  assert.deepEqual(after.invocations[0], expectedInvocation);
  assert.deepEqual(
    after.attempts[0],
    before.attempts[0],
    `${expected.effectId} reconciliation rewrote its abandoned physical attempt`,
  );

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
    [...afterById.keys()],
    [...beforeById.keys()],
    `${expected.effectId} reconciliation reordered effect projections`,
  );
  for (const effect of batch.effects) {
    if (effect.effectId === expected.effectId) continue;
    assert.deepEqual(
      afterById.get(effect.effectId),
      beforeById.get(effect.effectId),
      `${expected.effectId} reconciliation rewrote sibling ${effect.effectId}`,
    );
  }

  const priorEffect = beforeById.get(expected.effectId);
  const effect = afterById.get(expected.effectId);
  assert.ok(priorEffect, `missing pre-reconciliation ${expected.effectId}`);
  assert.ok(effect, `missing reconciled ${expected.effectId}`);
  assert.equal(priorEffect.status, 'UNCERTAIN');
  const uncertaintyEvent = before.events.find(
    (/** @type {Record<string, any>} */ candidate) =>
      candidate.sequence === priorEffect.lastSequence,
  );
  assert.ok(
    uncertaintyEvent &&
      ['effect-became-uncertain', 'attempt-became-uncertain'].includes(
        uncertaintyEvent.type,
      ),
    `${expected.effectId} has no retained uncertainty event`,
  );

  const reconciliation = effect.reconciliation;
  assert.ok(reconciliation, `${expected.effectId} omitted reconciliation`);
  assert.deepEqual(Object.keys(reconciliation).sort(), [
    'attemptId',
    'coordinatorEpoch',
    'effectId',
    'evidenceRef',
    'fencingToken',
    'generation',
    'invocationId',
    'reason',
    'reconciliationId',
    'resolutionStatus',
    'uncertaintyEventId',
    'uncertaintySequence',
    'verifier',
  ]);
  assert.deepEqual(reconciliation, {
    reconciliationId: expected.reconciliationId,
    invocationId: priorEffect.invocationId,
    attemptId: before.attempts[0].attemptId,
    effectId: expected.effectId,
    generation: before.attempts[0].generation,
    coordinatorEpoch: before.attempts[0].coordinatorEpoch,
    fencingToken: before.attempts[0].fencingToken,
    uncertaintyEventId: uncertaintyEvent.event_id,
    uncertaintySequence: uncertaintyEvent.sequence,
    verifier: expected.verifier,
    evidenceRef: reconciliation.evidenceRef,
    resolutionStatus: expected.status,
    reason: {
      kind: 'operator-managed-effect-reconciliation',
      reconciliationId: expected.reconciliationId,
      message: expected.reason,
    },
  });
  assert.deepEqual(Object.keys(reconciliation.evidenceRef).sort(), [
    'digest',
    'kind',
    'mediaType',
    'payloadId',
    'payloadSchema',
    'schemaVersion',
    'size',
    'storage',
  ]);
  assert.equal(reconciliation.evidenceRef.schemaVersion, 1);
  assert.equal(reconciliation.evidenceRef.kind, 'executionPayloadReference');
  assert.equal(reconciliation.evidenceRef.mediaType, 'application/json');
  assert.equal(
    reconciliation.evidenceRef.payloadSchema,
    expected.status === 'COMPLETED'
      ? 'wharfie.execution.managed-effect-outcome.v2'
      : 'wharfie.execution.managed-effect-reconciliation-evidence.v1',
  );

  const intendedEffect = {
    ...priorEffect,
    status: expected.status,
    reconciliation,
    ...(expected.status === 'COMPLETED'
      ? {
          terminal: { ok: true },
          outcomeRef: reconciliation.evidenceRef,
        }
      : {}),
    version: priorEffect.version + 1,
    lastSequence: event.sequence,
    updatedAt: event.observed_at,
  };
  delete intendedEffect.uncertainty;
  assert.deepEqual(effect, intendedEffect);
  assert.deepEqual(event.fence, {
    coordinatorEpoch: before.attempts[0].coordinatorEpoch,
    invocationGeneration: before.attempts[0].generation,
  });
  assert.deepEqual(event.payload, {
    run: expectedRun,
    invocation: expectedInvocation,
    effect: intendedEffect,
    reconciliation,
  });
  return { event, effect, reconciliation };
}

/**
 * Assert the public response contains the exact safe effect disposition and
 * mirrors the verified raw event stream without exposing destination truth.
 * @param {string} serialized - Exact one-line packaged JSON response.
 * @param {{runId: string, storeId: string, effects: {effectId: string, destinationEffectId: string, requestKey: string}[], secrets: string[]}} batch - Shared retained batch.
 * @param {Record<string, any>} raw - Verified rebuilt run behind the response.
 * @param {{effectId: string, reconciliationId: string, status: string, changed: boolean, privateReason: string, adapter: Record<string, any>, extraSecrets?: string[]}} expected - Public and private authority.
 * @returns {Record<string, any>} - Parsed redacted view.
 */
export function assertManagedEffectReconciliationView(
  serialized,
  batch,
  raw,
  expected,
) {
  const view = JSON.parse(serialized);
  assert.deepEqual(Object.keys(view).sort(), [
    'attempts',
    'effectReconciliation',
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
  assert.equal(view.kind, 'wharfie.execution-ledger.effect-reconciliation');
  assert.deepEqual(view.integrity, { verified: true });
  assert.equal(view.run.runId, batch.runId);
  assert.equal(view.run.status, 'BLOCKED');
  assert.equal(view.invocations.length, 1);
  assert.equal(view.invocations[0].status, 'UNCERTAIN');
  assert.equal(view.attempts.length, 1);
  assert.equal(view.attempts[0].status, 'ABANDONED');
  assert.deepEqual(view.effectReconciliation, {
    reconciliationId: expected.reconciliationId,
    effectId: expected.effectId,
    status: expected.status,
    changed: expected.changed,
  });
  assertManagedEffectOperatorRedaction(serialized, batch, view, {
    adapter: expected.adapter,
    statuses: new Map(
      raw.effects.map((effect) => [effect.effectId, effect.status]),
    ),
  });
  assert.deepEqual(
    view.history,
    raw.events.map((/** @type {Record<string, any>} */ event) => ({
      sequence: event.sequence,
      type: event.type,
      observedAt: event.observed_at,
      actor: event.actor,
    })),
  );
  for (const secret of [
    expected.privateReason,
    'resolutionDigest',
    'businessObservation',
    'contractDigest',
    'receiptDigest',
    'outcomeRef',
    'evidenceRef',
    'coordinatorEpoch',
    'invocationGeneration',
    '"fence"',
    ...(expected.extraSecrets || []),
  ]) {
    assert.equal(
      serialized.includes(secret),
      false,
      `${expected.effectId} reconciliation disclosed ${secret}`,
    );
  }
  return view;
}

/**
 * Bind one reconciliation reference to its exact immutable payload file and
 * destination record without relying on the redacted operator response.
 * @param {{readExecutionPayload: (reference: Record<string, any>) => Promise<any>, payloadStoreId: string}} fixture - Installed fixture payload reader.
 * @param {Record<string, any>} effect - Reconciled effect projection.
 * @param {{receipt: Record<string, any> | null, resolution: Record<string, any> | null, business: Record<string, any> | null}} destination - Exact physical destination snapshot.
 * @param {{files: {key: string, size: number, sha256: string}[]}} payloadStorage - Physical immutable payload snapshot.
 * @returns {Promise<Record<string, any>>} - Verified referenced payload.
 */
export async function assertManagedEffectReconciliationPayload(
  fixture,
  effect,
  destination,
  payloadStorage,
) {
  const reference = effect.reconciliation.evidenceRef;
  const file = payloadStorage.files.find(
    (candidate) => candidate.key === reference.storage.key,
  );
  assert.ok(file, `${effect.effectId} reconciliation payload is not physical`);
  assert.deepEqual(reference.storage, {
    kind: 'wharfie.local-content-addressed.v1',
    storeId: fixture.payloadStoreId,
    key: file.key,
  });
  assert.equal(reference.size, file.size);
  assert.deepEqual(reference.digest, {
    algorithm: 'sha256',
    value: Buffer.from(file.sha256, 'hex').toString('base64url'),
  });
  const payload = JSON.parse(
    JSON.stringify(await fixture.readExecutionPayload(reference)),
  );
  const destinationStoreId = effect.destination.configuration.storeId;
  if (effect.status === 'COMPLETED') {
    assert.ok(destination.receipt);
    assert.ok(destination.business);
    assert.equal(destination.resolution, null);
    assert.equal(destination.receipt.store_id, destinationStoreId);
    assert.equal(destination.business.store_id, destinationStoreId);
    assert.equal(
      destination.receipt.business_resource_id,
      destination.business.resource_id,
    );
    assert.equal(
      destination.receipt.business_sort_key,
      destination.business.sort_key,
    );
    assert.equal(
      destination.receipt.business_record_digest,
      destination.business.record_digest,
    );
    if (destination.receipt.inserted) {
      assert.equal(
        destination.business.created_by_destination_effect_id,
        effect.destinationEffectId,
      );
      assert.equal(
        destination.business.contract_digest,
        destination.receipt.contract_digest,
      );
    } else {
      assert.notEqual(
        destination.business.created_by_destination_effect_id,
        effect.destinationEffectId,
      );
      assert.notEqual(
        destination.business.contract_digest,
        destination.receipt.contract_digest,
      );
    }
    assert.equal(payload.ok, true);
    assert.deepEqual(payload.result, {
      inserted: destination.receipt.inserted,
    });
    assert.deepEqual(payload.evidence, {
      kind: 'application-state-put-if-absent-receipt',
      version: 2,
      destinationEffectId: effect.destinationEffectId,
      contractDigest: destination.receipt.contract_digest,
      receiptDigest: destination.receipt.receipt_digest,
      businessRecordDigest: destination.receipt.business_record_digest,
      disposition: destination.receipt.outcome_code,
    });
  } else {
    assert.equal(effect.status, 'NOT_APPLIED');
    assert.equal(destination.receipt, null);
    assert.equal(destination.business, null);
    assert.ok(destination.resolution);
    assert.equal(destination.resolution.store_id, destinationStoreId);
    assert.equal(
      destination.resolution.destination_effect_id,
      effect.destinationEffectId,
    );
    assert.deepEqual(destination.resolution.business_observation, {
      kind: 'absent',
    });
    assert.deepEqual(payload, {
      kind: 'application-state-put-if-absent-not-applied',
      version: 2,
      destinationEffectId: effect.destinationEffectId,
      contractDigest: destination.resolution.contract_digest,
      resolutionDigest: destination.resolution.resolution_digest,
      businessObservation: destination.resolution.business_observation,
      disposition: 'not-applied',
    });
  }
  return payload;
}

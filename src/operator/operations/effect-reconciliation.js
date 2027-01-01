import {
  AttemptStatus,
  EffectStatus,
  InvocationStatus,
  RunStatus,
} from '../../ledger/execution-ledger.js';
import { assertLedgerOpaqueId } from '../../ledger/records/record-key.js';
import { hasSameCanonicalJson } from '../../ledger/records/execution-ledger-contract.js';
import { normalizeManagedEffectSuccessorAuthorization } from '../../ledger/records/managed-effect-successor-contract.js';
import {
  assertApplicationStateStoreIsolation,
  openApplicationStateDB,
  resolveApplicationStateStoreConfiguration,
  withApplicationStateDB,
} from '../../application-state/application-state-store.js';
import { resolveApplicationStateCoordinatorAuthority } from '../../application-state/application-state-authority.js';
import {
  preflightApplicationStateStoreIdentity,
  resolveApplicationStateWriteBinding,
} from '../../application-state/application-state-readiness.js';
import { APPLICATION_STATE_RECONCILIATION_VERIFIER_DESCRIPTOR } from '../../ledger/destinations/application-state-effect.js';
import { createBuiltinManagedEffectReconciliationCatalog } from '../../execution/builtin-catalog.js';
import {
  resolveExecutionLedgerStoreConfiguration,
  withExecutionLedger,
} from '../../service/execution-ledger-store.js';
import { assertExpectedApp, inspectExecutionLedgerRun } from './inspection.js';
import {
  resolveRecoveryOperatorActor,
  withDirectOperatorMutationAuthority,
} from './mutation-authority.js';
import {
  EFFECT_RECONCILIATION_TRANSITION_PREFIX,
  resolveEffectReconciliationId,
  createReconciliationReason,
} from './reconciliation-input.js';
import {
  assertRecoverableApplicationStateEffect,
  reconstructOperatorManagedEffectRequest,
} from './managed-effect.js';

/**
 * @param {unknown} value - Candidate exact managed-effect identity.
 * @returns {string} - Validated effect identity.
 */
export function requireEffectId(value) {
  if (value === undefined) {
    throw new Error('reconcile-effect requires --effect-id <effectId>.');
  }
  return assertLedgerOpaqueId(value, 'reconcile-effect effectId');
}

/**
 * Locate the exact uncertainty event retained by one managed effect. A new
 * reconciliation advances the aggregate head; an idempotent retry instead
 * recovers the original expected versions from the effect's reconciliation
 * event. The abandoned attempt itself never advances in either case.
 * @param {Record<string, any>} view - Fresh verified run projection.
 * @param {string} effectId - Exact logical managed-effect identity.
 * @param {string} reconciliationId - Stable caller reconciliation identity.
 * @param {{kind: string, id: string}} actor - Exact durable operator actor.
 * @param {Record<string, any>} reason - Exact durable reconciliation reason.
 * @returns {{effect: Record<string, any>, invocation: Record<string, any>, attempt: Record<string, any>, uncertaintyEvent: Record<string, any>, expectedVersion: number, expectedEffectVersion: number, reconciled: boolean, successor: boolean}} - Exact retained target and original request versions.
 */
function getUncertainEffectReconciliationTarget(
  view,
  effectId,
  reconciliationId,
  actor,
  reason,
) {
  const matches = (view.effects || []).filter(
    (/** @type {Record<string, any>} */ effect) => effect.effectId === effectId,
  );
  if (matches.length !== 1) {
    throw new Error(
      matches.length === 0
        ? `Durable run ${view.run.runId} has no managed effect ${effectId}.`
        : `Durable run ${view.run.runId} has more than one managed effect named ${effectId}; reconciliation requires an unambiguous effect identity.`,
    );
  }
  const effect = matches[0];
  assertRecoverableApplicationStateEffect(effect, view.run.appId);
  const invocation = view.invocations.find(
    (/** @type {Record<string, any>} */ candidate) =>
      candidate.invocationId === effect.invocationId,
  );
  const attempt = view.attempts.find(
    (/** @type {Record<string, any>} */ candidate) =>
      candidate.invocationId === effect.invocationId &&
      candidate.attemptId === effect.requestedBy?.attemptId,
  );
  const successor = view.run.trigger?.kind === 'effect-successor';
  if (successor) {
    let authorization;
    try {
      authorization = normalizeManagedEffectSuccessorAuthorization(
        view.run.trigger,
      );
    } catch {
      throw new Error(
        `Managed effect ${effectId} has an invalid successor trigger.`,
      );
    }
    if (
      authorization.target.runId !== view.run.runId ||
      authorization.target.invocationId !== invocation?.invocationId ||
      authorization.target.effectId !== effect.effectId ||
      authorization.target.destinationEffectId !== effect.destinationEffectId
    ) {
      throw new Error(
        `Managed effect ${effectId} does not match its successor trigger authority.`,
      );
    }
  }
  if (
    attempt?.status !== AttemptStatus.ABANDONED ||
    invocation.generation !== attempt.generation ||
    effect.requestedBy?.generation !== attempt.generation ||
    effect.requestedBy?.coordinatorEpoch !== attempt.coordinatorEpoch ||
    effect.requestedBy?.fencingToken !== attempt.fencingToken ||
    effect.startedBy?.attemptId !== attempt.attemptId ||
    effect.startedBy?.generation !== attempt.generation ||
    effect.startedBy?.coordinatorEpoch !== attempt.coordinatorEpoch ||
    effect.startedBy?.fencingToken !== attempt.fencingToken
  ) {
    throw new Error(
      `Managed effect ${effectId} is not bound to its retained abandoned attempt.`,
    );
  }

  const isUncertain = effect.status === EffectStatus.UNCERTAIN;
  const isReconciled =
    [
      EffectStatus.COMPLETED,
      EffectStatus.FAILED,
      EffectStatus.NOT_APPLIED,
    ].includes(effect.status) && Boolean(effect.reconciliation);
  if (!isUncertain && !isReconciled) {
    throw new Error(
      `Managed effect ${effectId} is ${effect.status}; it has no retained uncertain disposition to reconcile.`,
    );
  }
  if (
    isUncertain &&
    (view.run.status !== RunStatus.BLOCKED ||
      invocation.status !== InvocationStatus.UNCERTAIN)
  ) {
    throw new Error(
      `Managed effect ${effectId} is not in a blocked uncertain aggregate.`,
    );
  }
  if (
    isReconciled &&
    effect.reconciliation.reconciliationId !== reconciliationId
  ) {
    throw new Error(
      `Managed effect ${effectId} was already reconciled by ${effect.reconciliation.reconciliationId}; reuse that reconciliation ID after a lost response.`,
    );
  }

  const transitionId = `${EFFECT_RECONCILIATION_TRANSITION_PREFIX}${reconciliationId}`;
  const retainedTransitionEvents = (view.events || []).filter(
    (/** @type {Record<string, any>} */ event) =>
      event.transition_id === transitionId,
  );
  if (retainedTransitionEvents.length > 1) {
    throw new Error(
      `Managed-effect reconciliation transition ${transitionId} is not unique.`,
    );
  }
  const retainedTransitionEvent = retainedTransitionEvents[0];
  if (isUncertain && retainedTransitionEvent) {
    throw new Error(
      `Managed-effect reconciliation transition ${transitionId} is already owned by another durable event.`,
    );
  }

  const uncertaintySequence = isUncertain
    ? effect.lastSequence
    : effect.reconciliation.uncertaintySequence;
  const uncertaintyEventId = isUncertain
    ? undefined
    : effect.reconciliation.uncertaintyEventId;
  const uncertaintyEvent = view.events.find(
    (/** @type {Record<string, any>} */ event) =>
      event.sequence === uncertaintySequence &&
      (uncertaintyEventId === undefined ||
        event.event_id === uncertaintyEventId) &&
      (event.type === 'effect-became-uncertain' ||
        event.type === 'attempt-became-uncertain' ||
        (successor && event.type === 'effect-successor-interrupted')),
  );
  const uncertaintyEffect =
    uncertaintyEvent?.type === 'effect-became-uncertain' ||
    uncertaintyEvent?.type === 'effect-successor-interrupted'
      ? uncertaintyEvent.payload?.effect
      : uncertaintyEvent?.payload?.effects?.find(
          (/** @type {Record<string, any>} */ candidate) =>
            candidate.effectId === effectId,
        );
  if (
    !uncertaintyEvent ||
    uncertaintyEvent.fence?.coordinatorEpoch !== attempt.coordinatorEpoch ||
    uncertaintyEvent.fence?.invocationGeneration !== attempt.generation ||
    uncertaintyEvent.payload?.run?.status !== RunStatus.BLOCKED ||
    uncertaintyEvent.payload?.invocation?.status !==
      InvocationStatus.UNCERTAIN ||
    uncertaintyEffect?.status !== EffectStatus.UNCERTAIN ||
    uncertaintyEffect?.invocationId !== invocation.invocationId ||
    uncertaintyEffect?.effectId !== effect.effectId ||
    uncertaintyEffect?.requestedBy?.attemptId !== attempt.attemptId ||
    !Number.isSafeInteger(uncertaintyEffect?.version) ||
    uncertaintyEffect.version < 1
  ) {
    throw new Error(
      `Managed effect ${effectId} has no exact retained uncertainty event.`,
    );
  }

  let expectedVersion;
  let expectedEffectVersion;
  let reconciliationEvent;
  if (isUncertain) {
    expectedVersion = view.run.version;
    expectedEffectVersion = effect.version;
  } else {
    reconciliationEvent = view.events.find(
      (/** @type {Record<string, any>} */ event) =>
        event.sequence === effect.lastSequence &&
        event.type ===
          (successor
            ? 'effect-successor-reconciled'
            : 'uncertain-effect-reconciled') &&
        event.payload?.effect?.effectId === effect.effectId &&
        event.payload?.reconciliation?.reconciliationId ===
          effect.reconciliation.reconciliationId,
    );
    expectedVersion = reconciliationEvent?.payload?.run?.version - 1;
    expectedEffectVersion = reconciliationEvent?.payload?.effect?.version - 1;
  }
  if (
    !Number.isSafeInteger(expectedVersion) ||
    expectedVersion < 1 ||
    !Number.isSafeInteger(expectedEffectVersion) ||
    expectedEffectVersion < 1
  ) {
    throw new Error(
      `Managed effect ${effectId} has no valid retained reconciliation versions.`,
    );
  }
  if (
    isReconciled &&
    (retainedTransitionEvent !== reconciliationEvent ||
      reconciliationEvent?.transition_id !== transitionId ||
      !hasSameCanonicalJson(reconciliationEvent.actor, actor) ||
      !hasSameCanonicalJson(
        reconciliationEvent.payload?.reconciliation?.reason,
        reason,
      ))
  ) {
    throw new Error(
      `Managed-effect reconciliation ${reconciliationId} does not match its retained durable request.`,
    );
  }
  return {
    effect,
    invocation,
    attempt,
    uncertaintyEvent,
    expectedVersion,
    expectedEffectVersion,
    reconciled: isReconciled,
    successor,
  };
}

/**
 * Finalize one retained destination effect and append its matching ledger
 * disposition. The caller must hold the local mutation owner before entering
 * this boundary. It never resolves or dispatches application code.
 * @param {{ledger: import('../../ledger/execution-ledger.js').ExecutionLedgerStore, runId: string, effectId: string, reconciliationId: string, reconcileEffect: (input: {destinationEffectId: string, destination: Record<string, any>, identity: {runId: string, invocationId: string, effectId: string}, request: Record<string, any>}) => Promise<{kind: 'outcome', outcome: Record<string, any>}|{kind: 'not-applied', evidence: Record<string, any>}>, actor: {kind: string, id: string}, reason: Record<string, any>}} options - Exact operator reconciliation inputs.
 * @returns {Promise<{reconciliationId: string, effectId: string, status: string, changed: boolean, view: Record<string, any>} | null>} - Redacted metadata plus verified readback.
 */
export async function reconcileUncertainManagedEffectAtOperatorBoundary(
  options,
) {
  const view = await options.ledger.rebuildRun(options.runId);
  if (!view) return null;
  const target = getUncertainEffectReconciliationTarget(
    view,
    options.effectId,
    options.reconciliationId,
    options.actor,
    options.reason,
  );
  if (target.reconciled) {
    return {
      reconciliationId: options.reconciliationId,
      effectId: target.effect.effectId,
      status: target.effect.status,
      changed: false,
      view,
    };
  }
  const delivery = await options.ledger.readManagedEffectDelivery(
    options.runId,
    target.invocation.invocationId,
    target.effect.effectId,
  );
  if (
    !delivery ||
    !hasSameCanonicalJson(delivery.run, view.run) ||
    !hasSameCanonicalJson(delivery.invocation, target.invocation) ||
    !hasSameCanonicalJson(delivery.attempt, target.attempt) ||
    !hasSameCanonicalJson(delivery.effect, target.effect)
  ) {
    throw new Error(
      `Managed effect ${target.effect.effectId} changed before reconciliation.`,
    );
  }
  const destination = await options.reconcileEffect({
    destinationEffectId: target.effect.destinationEffectId,
    destination: target.effect.destination,
    identity: {
      runId: options.runId,
      invocationId: target.invocation.invocationId,
      effectId: target.effect.effectId,
    },
    request: reconstructOperatorManagedEffectRequest(delivery),
  });
  let resolution;
  if (destination?.kind === 'outcome') {
    resolution = { kind: 'outcome', outcome: destination.outcome };
  } else if (destination?.kind === 'not-applied') {
    resolution = {
      kind: 'not-applied',
      verifier: APPLICATION_STATE_RECONCILIATION_VERIFIER_DESCRIPTOR,
      evidence: destination.evidence,
    };
  } else {
    throw new TypeError(
      'Application-state reconciliation returned an unsupported destination disposition.',
    );
  }
  const result = target.successor
    ? await options.ledger.reconcileManagedEffectSuccessor({
        runId: options.runId,
        fencingToken: target.attempt.fencingToken,
        generation: target.attempt.generation,
        coordinatorEpoch: target.attempt.coordinatorEpoch,
        expectedVersion: target.expectedVersion,
        expectedEffectVersion: target.expectedEffectVersion,
        uncertaintyEventId: target.uncertaintyEvent.event_id,
        uncertaintySequence: target.uncertaintyEvent.sequence,
        transitionId: `${EFFECT_RECONCILIATION_TRANSITION_PREFIX}${options.reconciliationId}`,
        reconciliationId: options.reconciliationId,
        actor: options.actor,
        reason: options.reason,
        resolution,
      })
    : await options.ledger.reconcileUncertainManagedEffect({
        runId: options.runId,
        invocationId: target.invocation.invocationId,
        attemptId: target.attempt.attemptId,
        effectId: target.effect.effectId,
        fencingToken: target.attempt.fencingToken,
        generation: target.attempt.generation,
        coordinatorEpoch: target.attempt.coordinatorEpoch,
        expectedVersion: target.expectedVersion,
        expectedEffectVersion: target.expectedEffectVersion,
        uncertaintyEventId: target.uncertaintyEvent.event_id,
        uncertaintySequence: target.uncertaintyEvent.sequence,
        transitionId: `${EFFECT_RECONCILIATION_TRANSITION_PREFIX}${options.reconciliationId}`,
        reconciliationId: options.reconciliationId,
        actor: options.actor,
        reason: options.reason,
        resolution,
      });
  const current = await options.ledger.rebuildRun(options.runId);
  if (!current || !result.effect) {
    throw new Error(
      `Managed effect ${target.effect.effectId} reconciliation committed without a verified readback.`,
    );
  }
  return {
    reconciliationId: options.reconciliationId,
    effectId: target.effect.effectId,
    status: result.effect.status,
    changed: result.applied,
    view: current,
  };
}

/**
 * Permanently reconcile one retained uncertain built-in managed effect. The
 * destination is resolved first under the same held local mutation owner; a
 * crash before the ledger append leaves a replayable receipt or not-applied
 * resolution rather than an unfenced read-time absence claim.
 * @param {{runId: string, effectId: string, reconciliationId: string, reason?: string, expectedAppId?: string, actor?: {kind: string, id: string}, requireLocalOwnership?: boolean, configuration?: ReturnType<typeof resolveExecutionLedgerStoreConfiguration>, applicationStateConfiguration?: ReturnType<typeof resolveApplicationStateStoreConfiguration>}} options - Exact destination-backed reconciliation request.
 * @returns {Promise<{reconciliation: {reconciliationId: string, effectId: string, status: string, changed: boolean}, view: Record<string, any>} | null>} - Redacted metadata and verified readback, or null.
 */
export async function reconcileExecutionLedgerEffect(options) {
  const configuration =
    options.configuration || resolveExecutionLedgerStoreConfiguration();
  if (
    options.requireLocalOwnership === true &&
    configuration.adapterName !== 'lmdb'
  ) {
    throw new Error(
      `Packaged effect reconciliation requires the LMDB control adapter until '${configuration.adapterName}' has a coordinator ownership contract.`,
    );
  }
  const effectId = requireEffectId(options.effectId);
  const reconciliationId = resolveEffectReconciliationId(
    options.reconciliationId,
  );
  const actor = resolveRecoveryOperatorActor(options.actor);
  const reason = createReconciliationReason(
    reconciliationId,
    options.reason,
    'operator-managed-effect-reconciliation',
    'reconcile-effect',
  );
  const preflight = await inspectExecutionLedgerRun({
    runId: options.runId,
    expectedAppId: options.expectedAppId,
    configuration,
  });
  if (!preflight) return null;
  getUncertainEffectReconciliationTarget(
    preflight,
    effectId,
    reconciliationId,
    actor,
    reason,
  );

  return await withExecutionLedger(
    async (unboundLedger, context) =>
      await withDirectOperatorMutationAuthority({
        appId: options.expectedAppId || preflight.run.appId,
        ledger: unboundLedger,
        context,
        handler: async (ledger, localOwner) => {
          const current = await ledger.rebuildRun(options.runId);
          if (!current) return null;
          assertExpectedApp(current, options.expectedAppId);
          const target = getUncertainEffectReconciliationTarget(
            current,
            effectId,
            reconciliationId,
            actor,
            reason,
          );
          if (!localOwner || context.adapterName !== 'lmdb') {
            throw new Error(
              'Application-state effect reconciliation requires the held LMDB local-owner protocol.',
            );
          }
          if (target.reconciled) {
            return {
              reconciliation: {
                reconciliationId,
                effectId: target.effect.effectId,
                status: target.effect.status,
                changed: false,
              },
              view: current,
            };
          }
          const applicationStateConfiguration =
            options.applicationStateConfiguration ||
            resolveApplicationStateStoreConfiguration();
          if (applicationStateConfiguration.adapterName !== 'lmdb') {
            throw new Error(
              'Application-state effect reconciliation requires the LMDB application-state adapter.',
            );
          }
          assertApplicationStateStoreIsolation(
            applicationStateConfiguration,
            context,
          );

          /** @type {Record<string, any> | undefined} */
          let applicationState;
          /** @type {Record<string, any> | null | undefined} */
          let reconciliation;
          /** @type {unknown} */
          let operationError;
          let operationFailed = false;
          try {
            const coordinatorAuthority =
              await resolveApplicationStateCoordinatorAuthority({
                ledger,
                appId: current.run.appId,
                controlContext: context,
              });
            const writeBinding = await resolveApplicationStateWriteBinding({
              appId: current.run.appId,
              controlContext: context,
              applicationStateContext: applicationStateConfiguration,
              expectedStoreId: target.effect.destination.configuration.storeId,
            });
            if (!writeBinding) {
              throw new Error(
                'Application-state reconciliation write binding is unavailable.',
              );
            }
            await preflightApplicationStateStoreIdentity({
              configuration: applicationStateConfiguration,
              controlContext: context,
              expectedStoreId: writeBinding.expectedStoreId,
              ...(writeBinding.destinationAuthorityFloor === undefined
                ? {}
                : {
                    appId: current.run.appId,
                    coordinatorAuthority,
                    destinationAuthorityFloor:
                      writeBinding.destinationAuthorityFloor,
                  }),
            });
            await withApplicationStateDB(
              async (db, readOnlyContext) => {
                assertApplicationStateStoreIsolation(readOnlyContext, context);
                const catalog =
                  await createBuiltinManagedEffectReconciliationCatalog({
                    db,
                    appId: current.run.appId,
                    adapterName: readOnlyContext.adapterName,
                    tableName: readOnlyContext.tableName,
                  });
                if (
                  !hasSameCanonicalJson(
                    catalog.destination,
                    target.effect.destination,
                  )
                ) {
                  throw new Error(
                    'Application-state reconciliation store does not match the retained destination.',
                  );
                }
              },
              {
                configuration: applicationStateConfiguration,
                readOnly: true,
              },
            );
            applicationState = await openApplicationStateDB({
              configuration: applicationStateConfiguration,
              readOnly: false,
            });
            assertApplicationStateStoreIsolation(
              applicationState.context,
              context,
            );
            const catalog =
              await createBuiltinManagedEffectReconciliationCatalog({
                db: applicationState.db,
                appId: current.run.appId,
                adapterName: applicationState.context.adapterName,
                tableName: applicationState.context.tableName,
                coordinatorAuthority,
                expectedStoreId: writeBinding.expectedStoreId,
                ...(writeBinding.destinationAuthorityFloor === undefined
                  ? {}
                  : {
                      destinationAuthorityFloor:
                        writeBinding.destinationAuthorityFloor,
                    }),
              });
            reconciliation =
              await reconcileUncertainManagedEffectAtOperatorBoundary({
                ledger,
                runId: options.runId,
                effectId,
                reconciliationId,
                reconcileEffect: catalog.reconcileEffect,
                actor,
                reason,
              });
          } catch (error) {
            operationFailed = true;
            operationError = error;
          }

          /** @type {unknown} */
          let closeError;
          let closeFailed = false;
          try {
            await applicationState?.close();
          } catch (error) {
            closeFailed = true;
            closeError = error;
          }
          if (operationFailed && closeFailed) {
            throw new AggregateError(
              [operationError, closeError],
              'Effect reconciliation and application-state cleanup both failed.',
            );
          }
          if (operationFailed) throw operationError;
          if (closeFailed) throw closeError;
          if (!reconciliation) {
            throw new Error(
              'Managed-effect reconciliation returned no result.',
            );
          }
          return {
            reconciliation: {
              reconciliationId: reconciliation.reconciliationId,
              effectId: reconciliation.effectId,
              status: reconciliation.status,
              changed: reconciliation.changed,
            },
            view: reconciliation.view,
          };
        },
      }),
    { configuration },
  );
}

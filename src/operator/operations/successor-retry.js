import {
  AttemptStatus,
  EffectStatus,
  InvocationStatus,
  RunStatus,
} from '../../ledger/execution-ledger.js';
import { assertLedgerOpaqueId } from '../../ledger/records/record-key.js';
import { hasSameCanonicalJson } from '../../ledger/records/execution-ledger-contract.js';
import {
  assertInitialManagedEffectSuccessorRetryEligible,
  normalizeManagedEffectSuccessorAuthorization,
} from '../../ledger/records/managed-effect-successor-contract.js';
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
import {
  createBuiltinManagedEffectCatalog,
  createBuiltinManagedEffectRecoveryCatalog,
} from '../../execution/builtin-catalog.js';
import { executeManagedEffectSuccessorRun } from '../../execution/managed-effect-successor.js';
import {
  resolveExecutionLedgerStoreConfiguration,
  withExecutionLedger,
} from '../../service/execution-ledger-store.js';
import { assertExpectedApp, inspectExecutionLedgerRun } from './inspection.js';
import {
  resolveRecoveryOperatorActor,
  withDirectOperatorMutationAuthority,
} from './mutation-authority.js';
import { resolveReconciliationReasonText } from './reconciliation-input.js';
import { reconstructOperatorManagedEffectRequest } from './managed-effect.js';

const MANAGED_EFFECT_SUCCESSOR_REASON_KIND =
  'operator-managed-effect-successor-retry';

/**
 * @param {unknown} value - Candidate source managed-effect identity.
 * @returns {string} - Validated source effect identity.
 */
export function requireSuccessorEffectId(value) {
  if (value === undefined) {
    throw new Error('retry-effect requires --effect-id <effectId>.');
  }
  return assertLedgerOpaqueId(value, 'retry-effect effectId');
}

/**
 * @param {unknown} value - Candidate public idempotency identity.
 * @returns {string} - Validated stable successor identity.
 */
export function requireSuccessorId(value) {
  if (value === undefined) {
    throw new Error(
      'retry-effect requires --successor-id <successorId>; reuse the same value after a lost response.',
    );
  }
  return assertLedgerOpaqueId(value, 'retry-effect successorId');
}

/**
 * Build the exact private reason persisted with a fresh-identity retry. The
 * stable successor ID is included so a replay cannot silently change prose
 * while claiming the same operator request.
 * @param {string} successorId - Stable public successor identity.
 * @param {unknown} reasonText - Optional private explanation.
 * @returns {Record<string, any>} - Bounded structured durable reason.
 */
function createManagedEffectSuccessorReason(successorId, reasonText) {
  const message = resolveReconciliationReasonText(reasonText, 'retry-effect');
  return {
    kind: MANAGED_EFFECT_SUCCESSOR_REASON_KIND,
    successorId,
    ...(message === undefined ? {} : { message }),
  };
}

/**
 * Locate the one destination-finalized source that the initial retry policy
 * can consider. This is deliberately stricter than merely finding an effect
 * by ID: a direct manual source remains BLOCKED/UNCERTAIN, while a prior
 * successor that was permanently proven NOT_APPLIED is terminal FAILED/FAILED
 * with its abandoned physical attempt retained exactly. The ledger performs
 * the full event-link proof; this preflight mirrors only those two legal
 * source families before opening a destination catalog.
 * @param {Record<string, any>} view - Verified source run.
 * @param {string} effectId - Exact source effect identity.
 * @returns {{effect: Record<string, any>, invocation: Record<string, any>, attempt: Record<string, any>}} - Exact retained source projections.
 */
function getManagedEffectSuccessorRetryTarget(view, effectId) {
  const effects = (view.effects || []).filter(
    (/** @type {Record<string, any>} */ effect) => effect.effectId === effectId,
  );
  const effect = effects.length === 1 ? effects[0] : undefined;
  const invocation = view.invocations.find(
    (/** @type {Record<string, any>} */ candidate) =>
      candidate.invocationId === effect?.invocationId,
  );
  const attempt = view.attempts.find(
    (/** @type {Record<string, any>} */ candidate) =>
      candidate.invocationId === effect?.invocationId &&
      candidate.attemptId === effect?.requestedBy?.attemptId,
  );
  const directSource =
    view.run.trigger?.kind === 'manual' &&
    view.run.status === RunStatus.BLOCKED &&
    invocation?.status === InvocationStatus.UNCERTAIN;
  let chainedSource = false;
  if (view.run.trigger?.kind === 'effect-successor') {
    try {
      const authorization = normalizeManagedEffectSuccessorAuthorization(
        view.run.trigger,
      );
      chainedSource =
        view.run.status === RunStatus.FAILED &&
        invocation?.status === InvocationStatus.FAILED &&
        invocation.terminal?.type === 'failed' &&
        invocation.terminal?.attemptId === attempt?.attemptId &&
        authorization.target.runId === view.run.runId &&
        authorization.target.invocationId === invocation?.invocationId &&
        authorization.target.effectId === effect?.effectId &&
        authorization.target.destinationEffectId ===
          effect?.destinationEffectId;
    } catch {
      chainedSource = false;
    }
  }
  if (
    !effect ||
    !invocation ||
    !attempt ||
    (!directSource && !chainedSource) ||
    attempt.status !== AttemptStatus.ABANDONED ||
    effect.status !== EffectStatus.NOT_APPLIED ||
    effect.reconciliation?.resolutionStatus !== EffectStatus.NOT_APPLIED
  ) {
    throw new Error(
      `Managed effect ${effectId} is not an exact not-applied retry source.`,
    );
  }
  return { effect, invocation, attempt };
}

/**
 * Re-read the immutable source request and prove the currently open finite
 * catalog is the exact adapter/destination contract retained by the source.
 * This runs before the atomic authorization so catalog drift cannot create an
 * inert successor run.
 * @param {{ledger: import('../../ledger/execution-ledger.js').ExecutionLedgerStore, view: Record<string, any>, effectId: string, catalog: Record<string, any>}} options - Pinned catalog preflight.
 * @returns {Promise<void>} - Resolves only for the supported exact contract.
 */
async function assertManagedEffectSuccessorCatalogPreflight(options) {
  const target = getManagedEffectSuccessorRetryTarget(
    options.view,
    options.effectId,
  );
  const delivery = await options.ledger.readManagedEffectDelivery(
    options.view.run.runId,
    target.invocation.invocationId,
    target.effect.effectId,
  );
  if (
    !delivery ||
    !hasSameCanonicalJson(delivery.run, options.view.run) ||
    !hasSameCanonicalJson(delivery.invocation, target.invocation) ||
    !hasSameCanonicalJson(delivery.attempt, target.attempt) ||
    !hasSameCanonicalJson(delivery.effect, target.effect)
  ) {
    throw new Error(
      `Managed effect ${target.effect.effectId} changed before successor authorization.`,
    );
  }
  assertInitialManagedEffectSuccessorRetryEligible({
    effect: delivery.effect,
    request: delivery.request,
  });
  const adapter = options.catalog.resolve(
    reconstructOperatorManagedEffectRequest(delivery),
  );
  if (
    !hasSameCanonicalJson(adapter.descriptor, target.effect.adapter) ||
    !hasSameCanonicalJson(adapter.destination, target.effect.destination) ||
    !hasSameCanonicalJson(adapter.verifier, target.effect.verifier) ||
    !hasSameCanonicalJson(
      adapter.substantiatedReplayProperties,
      target.effect.substantiatedReplayProperties,
    ) ||
    !hasSameCanonicalJson(
      options.catalog.destination,
      target.effect.destination,
    )
  ) {
    throw new Error(
      'The current application-state catalog does not match the retained retry source.',
    );
  }
}

/**
 * @param {{handoff: Record<string, any>, execution: Record<string, any>, sourceView: Record<string, any>, targetView: Record<string, any>}} input - Verified successor readbacks.
 * @returns {{successor: {successorId: string, intent: string, authorizationApplied: boolean, sourceEffectId: string, targetEffectId: string, targetDisposition: 'completed'|'failed'|'blocked'|'in-progress'}, sourceView: Record<string, any>, targetView: Record<string, any>}} - Safe internal operator result.
 */
function createManagedEffectSuccessorResult(input) {
  const targetDisposition = input.execution.outcome?.disposition;
  if (
    targetDisposition !== 'completed' &&
    targetDisposition !== 'failed' &&
    targetDisposition !== 'blocked' &&
    targetDisposition !== 'in-progress'
  ) {
    throw new Error(
      'Managed-effect successor execution returned an unsupported target disposition.',
    );
  }
  return {
    successor: {
      successorId: input.handoff.authorization.successorId,
      intent: input.handoff.authorization.intent,
      authorizationApplied: input.handoff.applied,
      sourceEffectId: input.handoff.authorization.source.effectId,
      targetEffectId: input.handoff.authorization.target.effectId,
      targetDisposition,
    },
    sourceView: input.sourceView,
    targetView: input.targetView,
  };
}

/**
 * Authorize and execute the initial finite managed-effect successor policy.
 * The source application handler is never loaded: after proving local owner
 * exclusion and the exact retained application-state destination, the ledger
 * atomically creates a causally linked effect-only run and a framework-owned
 * handler executes that run against the already-open catalog.
 * @param {{runId: string, effectId: string, successorId: string, reason?: string, expectedAppId?: string, actor?: {kind: string, id: string}, configuration?: ReturnType<typeof resolveExecutionLedgerStoreConfiguration>, applicationStateConfiguration?: ReturnType<typeof resolveApplicationStateStoreConfiguration>}} options - Exact successor retry request.
 * @returns {Promise<{successor: {successorId: string, intent: string, authorizationApplied: boolean, sourceEffectId: string, targetEffectId: string, targetDisposition: 'completed'|'failed'|'blocked'|'in-progress'}, sourceView: Record<string, any>, targetView: Record<string, any>} | null>} - Safe successor metadata and verified readbacks, or null.
 */
export async function retryExecutionLedgerEffect(options) {
  const configuration =
    options.configuration || resolveExecutionLedgerStoreConfiguration();
  if (configuration.adapterName !== 'lmdb') {
    throw new Error(
      `Managed-effect successor retry requires the LMDB local-owner protocol until '${configuration.adapterName}' has a coordinator ownership contract.`,
    );
  }
  const effectId = requireSuccessorEffectId(options.effectId);
  const successorId = requireSuccessorId(options.successorId);
  const actor = resolveRecoveryOperatorActor(options.actor);
  const reason = createManagedEffectSuccessorReason(
    successorId,
    options.reason,
  );
  const preflight = await inspectExecutionLedgerRun({
    runId: options.runId,
    expectedAppId: options.expectedAppId,
    configuration,
  });
  if (!preflight) return null;
  getManagedEffectSuccessorRetryTarget(preflight, effectId);

  return await withExecutionLedger(
    async (unboundLedger, context) =>
      await withDirectOperatorMutationAuthority({
        appId: options.expectedAppId || preflight.run.appId,
        ledger: unboundLedger,
        context,
        handler: async (ledger, localOwner) => {
          if (!localOwner || context.adapterName !== 'lmdb') {
            throw new Error(
              'Managed-effect successor retry requires the held LMDB local-owner protocol.',
            );
          }
          const current = await ledger.rebuildRun(options.runId);
          if (!current) return null;
          assertExpectedApp(current, options.expectedAppId);
          const retryTarget = getManagedEffectSuccessorRetryTarget(
            current,
            effectId,
          );

          const retainedAuthorization = current.events.find(
            (/** @type {Record<string, any>} */ event) =>
              event.type === 'effect-successor-authorized' &&
              event.payload?.authorization?.successorId === successorId,
          );
          if (retainedAuthorization) {
            const handoff = await ledger.authorizeManagedEffectSuccessorRetry({
              sourceRunId: current.run.runId,
              sourceEffectId: effectId,
              successorId,
              reason,
              actor,
            });
            const retainedTarget = await ledger.rebuildRun(
              handoff.authorization.target.runId,
            );
            const retainedInvocation = retainedTarget?.invocations.find(
              (/** @type {Record<string, any>} */ invocation) =>
                invocation.invocationId ===
                handoff.authorization.target.invocationId,
            );
            if (!retainedTarget || !retainedInvocation) {
              throw new Error(
                'Retained managed-effect successor target is unavailable.',
              );
            }
            if (
              retainedTarget.run.status !== RunStatus.RUNNING ||
              retainedInvocation.status !== InvocationStatus.RUNNABLE
            ) {
              const execution = await executeManagedEffectSuccessorRun({
                ledger,
                authorization: handoff.authorization,
                request: handoff.request,
                actor,
              });
              const sourceView = await ledger.rebuildRun(current.run.runId);
              const targetView = await ledger.rebuildRun(
                handoff.authorization.target.runId,
              );
              if (!sourceView || !targetView) {
                throw new Error(
                  'Retained managed-effect successor readback is unavailable.',
                );
              }
              return createManagedEffectSuccessorResult({
                handoff,
                execution,
                sourceView,
                targetView,
              });
            }
          }

          const applicationStateConfiguration =
            options.applicationStateConfiguration ||
            resolveApplicationStateStoreConfiguration();
          if (applicationStateConfiguration.adapterName !== 'lmdb') {
            throw new Error(
              'Managed-effect successor retry requires the LMDB application-state adapter.',
            );
          }
          assertApplicationStateStoreIsolation(
            applicationStateConfiguration,
            context,
          );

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
            expectedStoreId:
              retryTarget.effect.destination.configuration.storeId,
          });
          if (!writeBinding) {
            throw new Error(
              'Managed-effect successor write binding is unavailable.',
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

          // A wrong or absent local volume must fail without materializing a
          // replacement store. The executable catalog is opened only after
          // this existing-identity probe proves the retained destination.
          await withApplicationStateDB(
            async (db, readOnlyContext) => {
              assertApplicationStateStoreIsolation(readOnlyContext, context);
              const readOnlyCatalog =
                await createBuiltinManagedEffectRecoveryCatalog({
                  db,
                  appId: current.run.appId,
                  adapterName: readOnlyContext.adapterName,
                  tableName: readOnlyContext.tableName,
                });
              const target = getManagedEffectSuccessorRetryTarget(
                current,
                effectId,
              );
              if (
                !hasSameCanonicalJson(
                  readOnlyCatalog.destination,
                  target.effect.destination,
                )
              ) {
                throw new Error(
                  'The configured application-state store does not match the retained retry destination.',
                );
              }
            },
            {
              configuration: applicationStateConfiguration,
              readOnly: true,
            },
          );

          const applicationState = await openApplicationStateDB({
            configuration: applicationStateConfiguration,
            readOnly: false,
          });
          /** @type {{successor: {successorId: string, intent: string, authorizationApplied: boolean, sourceEffectId: string, targetEffectId: string, targetDisposition: 'completed'|'failed'|'blocked'|'in-progress'}, sourceView: Record<string, any>, targetView: Record<string, any>} | null | undefined} */
          let result;
          /** @type {unknown} */
          let operationError;
          let operationFailed = false;
          try {
            assertApplicationStateStoreIsolation(
              applicationState.context,
              context,
            );
            const catalog = await createBuiltinManagedEffectCatalog({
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
            await assertManagedEffectSuccessorCatalogPreflight({
              ledger,
              view: current,
              effectId,
              catalog,
            });
            const handoff = await ledger.authorizeManagedEffectSuccessorRetry({
              sourceRunId: current.run.runId,
              sourceEffectId: effectId,
              successorId,
              reason,
              actor,
            });
            const execution = await executeManagedEffectSuccessorRun({
              ledger,
              authorization: handoff.authorization,
              request: handoff.request,
              catalog,
              actor,
            });
            const sourceView = await ledger.rebuildRun(current.run.runId);
            const targetView = await ledger.rebuildRun(
              handoff.authorization.target.runId,
            );
            if (!sourceView || !targetView) {
              throw new Error(
                'Managed-effect successor execution committed without verified source and target readbacks.',
              );
            }
            result = createManagedEffectSuccessorResult({
              handoff,
              execution,
              sourceView,
              targetView,
            });
          } catch (error) {
            operationFailed = true;
            operationError = error;
          }

          /** @type {unknown} */
          let closeError;
          let closeFailed = false;
          try {
            await applicationState.close();
          } catch (error) {
            closeFailed = true;
            closeError = error;
          }
          if (operationFailed && closeFailed) {
            throw new AggregateError(
              [operationError, closeError],
              'Managed-effect successor retry and application-state cleanup both failed.',
            );
          }
          if (operationFailed) throw operationError;
          if (closeFailed) throw closeError;
          return result || null;
        },
      }),
    { configuration },
  );
}

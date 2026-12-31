import { recoverStoppedManagedEffectsAtOperatorBoundary } from '../../execution/stopped-effect-recovery.js';
import {
  AttemptStatus,
  EXECUTION_LEDGER_MAX_UNRESOLVED_MANAGED_EFFECTS,
  EffectStatus,
  InvocationStatus,
  RunStatus,
} from '../../ledger/execution-ledger.js';
import {
  ManualLedgerRecoveryAction,
  recoverManualLedgerActivity,
} from '../../execution/manual-ledger-run.js';
import {
  WorkflowLedgerRecoveryAction,
  recoverWorkflowLedgerActivity,
} from '../../execution/workflow-ledger-run.js';
import {
  assertApplicationStateStoreIsolation,
  openApplicationStateDB,
  resolveApplicationStateStoreConfiguration,
} from '../../application-state/application-state-store.js';
import { createCanonicalJsonSha256Id } from '../../contracts/content-id.js';
import { createBuiltinManagedEffectRecoveryCatalog } from '../../execution/builtin-catalog.js';
import { recoverManagedEffectSuccessorRun } from '../../execution/managed-effect-successor.js';
import {
  resolveExecutionLedgerStoreConfiguration,
  withExecutionLedger,
} from '../../service/execution-ledger-store.js';
import {
  assertExpectedApp,
  inspectExecutionLedgerRun,
  getRecoverableInvocation,
} from './inspection.js';
import {
  resolveRecoveryOperatorActor,
  withDirectOperatorMutationAuthority,
} from './mutation-authority.js';
import { assertRecoverableApplicationStateEffect } from './managed-effect.js';

export const MANAGED_EFFECT_SUCCESSOR_RECOVERY_ACTION =
  'marked-successor-uncertain';

/**
 * Select and fingerprint the complete bounded unresolved effect set before
 * ownership mutation. PENDING is safe from the ledger's generic no-dispatch
 * authority; only STARTED members require the exact built-in LMDB receipt
 * contract. Both statuses settle in one later ledger transition.
 * @param {Record<string, any>} view - Fresh verified run projection.
 * @returns {{invocationId: string, attemptId: string, attempt: Record<string, any>, effects: Record<string, any>[], hasStarted: boolean, fingerprint: string} | undefined} - Exact recovery set.
 */
function getStoppedEffectRecoveryTarget(view) {
  const invocation = getRecoverableInvocation(view);
  if (
    view.run.status !== RunStatus.RUNNING ||
    invocation?.status !== InvocationStatus.RUNNING
  ) {
    return undefined;
  }
  const attempt = view.attempts.find(
    (/** @type {Record<string, any>} */ candidate) =>
      candidate.invocationId === invocation.invocationId &&
      candidate.generation === invocation.generation,
  );
  if (attempt?.status !== AttemptStatus.STARTED) return undefined;

  const unresolved = (view.effects || []).filter(
    (/** @type {Record<string, any>} */ effect) =>
      effect.invocationId === invocation.invocationId &&
      effect.requestedBy?.attemptId === attempt.attemptId &&
      ![
        EffectStatus.COMPLETED,
        EffectStatus.FAILED,
        EffectStatus.CANCELLED,
        EffectStatus.NOT_APPLIED,
      ].includes(effect.status),
  );
  if (unresolved.length === 0) return undefined;
  if (unresolved.length > EXECUTION_LEDGER_MAX_UNRESOLVED_MANAGED_EFFECTS) {
    throw new RangeError(
      `Recovery supports at most ${EXECUTION_LEDGER_MAX_UNRESOLVED_MANAGED_EFFECTS} unresolved managed effects for one attempt; found ${unresolved.length}.`,
    );
  }
  unresolved.sort(
    (
      /** @type {Record<string, any>} */ left,
      /** @type {Record<string, any>} */ right,
    ) =>
      left.effectId < right.effectId
        ? -1
        : left.effectId > right.effectId
          ? 1
          : 0,
  );
  for (const effect of unresolved) {
    const requestedBy = effect.requestedBy;
    const exactRequestFence =
      requestedBy?.attemptId === attempt.attemptId &&
      requestedBy?.generation === attempt.generation &&
      requestedBy?.coordinatorEpoch === attempt.coordinatorEpoch &&
      requestedBy?.fencingToken === attempt.fencingToken;
    const exactStartFence =
      effect.status !== EffectStatus.STARTED ||
      (effect.startedBy?.attemptId === attempt.attemptId &&
        effect.startedBy?.generation === attempt.generation &&
        effect.startedBy?.coordinatorEpoch === attempt.coordinatorEpoch &&
        effect.startedBy?.fencingToken === attempt.fencingToken);
    if (
      effect.status !== EffectStatus.PENDING &&
      effect.status !== EffectStatus.STARTED
    ) {
      throw new Error(
        `Managed effect ${effect.effectId} has unsupported recovery status ${effect.status}.`,
      );
    }
    if (!exactRequestFence || !exactStartFence) {
      throw new Error(
        `Managed effect ${effect.effectId} does not belong to the exact current attempt fence.`,
      );
    }
    if (effect.status === EffectStatus.STARTED) {
      assertRecoverableApplicationStateEffect(effect, view.run.appId);
    }
  }
  const fingerprint = createCanonicalJsonSha256Id({
    domain: 'wharfie:operator-stopped-managed-effect-set:v1',
    prefix: 'wor',
    value: {
      schemaVersion: 1,
      run: view.run,
      invocation,
      attempt,
      effects: unresolved,
    },
    valuePath: 'operator stopped managed-effect recovery set',
  });
  return {
    invocationId: invocation.invocationId,
    attemptId: attempt.attemptId,
    attempt,
    effects: unresolved,
    hasStarted: unresolved.some(
      (/** @type {Record<string, any>} */ effect) =>
        effect.status === EffectStatus.STARTED,
    ),
    fingerprint,
  };
}

/**
 * Reconcile one exact run after a read-only existence/scope preflight. The
 * mutable phase reacquires the store, takes local ownership when available,
 * and rechecks packaged app scope inside that fence before changing state.
 * @param {{runId: string, expectedAppId?: string, actor?: {kind: string, id: string}, requireLocalOwnership?: boolean, configuration?: ReturnType<typeof resolveExecutionLedgerStoreConfiguration>, applicationStateConfiguration?: ReturnType<typeof resolveApplicationStateStoreConfiguration>}} options - Exact recovery request.
 * @returns {Promise<{recovery: Record<string, any>, view: Record<string, any>} | null>} - Recovery and verified readback, or null.
 */
export async function recoverExecutionLedgerRun(options) {
  const actor = resolveRecoveryOperatorActor(options.actor);
  const configuration =
    options.configuration || resolveExecutionLedgerStoreConfiguration();
  if (
    options.requireLocalOwnership === true &&
    configuration.adapterName !== 'lmdb'
  ) {
    throw new Error(
      `Packaged recovery requires the LMDB control adapter until '${configuration.adapterName}' has a coordinator ownership contract.`,
    );
  }
  const preflight = await inspectExecutionLedgerRun({
    runId: options.runId,
    expectedAppId: options.expectedAppId,
    configuration,
  });
  if (!preflight) return null;

  // Refuse unsupported effect sets while every opened store is still
  // read-only. The same selection is repeated under local ownership below so
  // a concurrent transition cannot authorize work from this stale view.
  const preflightTarget = ['effect-successor', 'workflow'].includes(
    preflight.run.trigger?.kind,
  )
    ? undefined
    : getStoppedEffectRecoveryTarget(preflight);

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
          if (current.run.trigger?.kind === 'effect-successor') {
            if (!localOwner || context.adapterName !== 'lmdb') {
              throw new Error(
                'Recovery of a managed-effect successor requires the held LMDB local-owner protocol.',
              );
            }
            const successorRecovery = await recoverManagedEffectSuccessorRun({
              ledger,
              runId: current.run.runId,
              actor,
            });
            if (!successorRecovery) return null;
            const view = await ledger.rebuildRun(options.runId);
            if (!view) return null;
            assertExpectedApp(view, options.expectedAppId);
            const invocation = getRecoverableInvocation(view);
            const mayExecute =
              successorRecovery.outcome.disposition === 'in-progress' &&
              view.run.status === RunStatus.RUNNING &&
              invocation?.status === InvocationStatus.RUNNABLE;
            return {
              recovery: {
                found: true,
                mayExecute,
                action:
                  successorRecovery.outcome.reused === false
                    ? MANAGED_EFFECT_SUCCESSOR_RECOVERY_ACTION
                    : ManualLedgerRecoveryAction.NONE,
                changed: successorRecovery.outcome.reused === false,
              },
              view,
            };
          }
          if (current.run.trigger?.kind === 'workflow') {
            const cursor = current.workflowCursor;
            const invocation = cursor
              ? current.invocations.find(
                  (/** @type {Record<string, any>} */ candidate) =>
                    candidate.invocationId === cursor.invocationId,
                )
              : undefined;
            if (!cursor) {
              throw new Error(
                'The recoverable workflow cursor is unavailable.',
              );
            }
            if (!invocation) {
              if (
                typeof cursor.timerId !== 'string' &&
                typeof cursor.signalWaitId !== 'string'
              ) {
                throw new Error(
                  'The workflow cursor has no recoverable activation identity.',
                );
              }
              return {
                recovery: {
                  found: true,
                  mayExecute: false,
                  action: WorkflowLedgerRecoveryAction.NONE,
                  changed: false,
                },
                view: current,
              };
            }
            const workflowRecovery = await recoverWorkflowLedgerActivity({
              ledger,
              runId: options.runId,
              invocationId: invocation.invocationId,
              actor,
            });
            const view = await ledger.rebuildRun(options.runId);
            if (!workflowRecovery.found || !view) return null;
            assertExpectedApp(view, options.expectedAppId);
            return { recovery: workflowRecovery, view };
          }
          const target = getStoppedEffectRecoveryTarget(current);
          if (target?.fingerprint !== preflightTarget?.fingerprint) {
            throw new Error(
              'The managed-effect recovery set changed before local ownership was acquired; retry from a fresh read-only preflight.',
            );
          }
          /** @type {Record<string, any> | undefined} */
          let applicationState;
          /** @type {Record<string, any> | undefined} */
          let recovery;
          /** @type {unknown} */
          let operationError;
          let operationFailed = false;

          try {
            /** @type {((input: {destinationEffectId: string, destination: Record<string, any>, identity: {runId: string, invocationId: string, effectId: string}, request: Record<string, any>}) => Promise<unknown>|unknown) | undefined} */
            let recoverOutcome;
            if (target?.hasStarted) {
              if (!localOwner || context.adapterName !== 'lmdb') {
                throw new Error(
                  'Recovery of STARTED managed effects requires the held LMDB local-owner protocol.',
                );
              }
              const applicationStateConfiguration =
                options.applicationStateConfiguration ||
                resolveApplicationStateStoreConfiguration();
              if (applicationStateConfiguration.adapterName !== 'lmdb') {
                throw new Error(
                  'Recovery of a STARTED application-state effect requires the LMDB application-state adapter.',
                );
              }
              assertApplicationStateStoreIsolation(
                applicationStateConfiguration,
                context,
              );
              applicationState = await openApplicationStateDB({
                configuration: applicationStateConfiguration,
                readOnly: true,
              });
              assertApplicationStateStoreIsolation(
                applicationState.context,
                context,
              );
              const catalog = await createBuiltinManagedEffectRecoveryCatalog({
                db: applicationState.db,
                appId: current.run.appId,
                adapterName: applicationState.context.adapterName,
                tableName: applicationState.context.tableName,
              });
              recoverOutcome = catalog.recoverOutcome;
            }

            if (target) {
              if (!localOwner || context.adapterName !== 'lmdb') {
                throw new Error(
                  'Recovery of managed effects requires the held LMDB local-owner protocol.',
                );
              }
              recovery = await recoverStoppedManagedEffectsAtOperatorBoundary({
                ledger,
                runId: current.run.runId,
                target,
                ...(recoverOutcome ? { recoverOutcome } : {}),
                actor,
              });
            } else {
              const invocation = getRecoverableInvocation(current);
              if (!invocation) {
                throw new Error(
                  'The recoverable execution-ledger invocation is unavailable.',
                );
              }
              recovery = await recoverManualLedgerActivity({
                ledger,
                runId: options.runId,
                invocationId: invocation.invocationId,
                actor,
              });
            }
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
              'Managed-effect recovery and application-state cleanup both failed.',
            );
          }
          if (operationFailed) throw operationError;
          if (closeFailed) throw closeError;
          if (!recovery) {
            throw new Error('Durable recovery returned no result.');
          }

          const view = await ledger.rebuildRun(options.runId);
          if (!recovery.found || !view) return null;
          assertExpectedApp(view, options.expectedAppId);
          return {
            recovery,
            view,
          };
        },
      }),
    { configuration },
  );
}

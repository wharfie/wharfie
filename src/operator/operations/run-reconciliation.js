import {
  AttemptStatus,
  InvocationStatus,
  RunStatus,
  projectWorkflowActivityUncertainty,
} from '../../ledger/execution-ledger.js';
import { hasSameCanonicalJson } from '../../ledger/records/execution-ledger-contract.js';
import { WorkflowCursorDisposition } from '../../ledger/records/workflow-execution-contract.js';
import { reconcileManualLedgerActivity } from '../../execution/manual-ledger-run.js';
import { cloneBoundedJsonObject } from '../../contracts/json-value.js';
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
import {
  EXECUTION_LEDGER_RECONCILIATION_EVIDENCE_FILE_MAX_BYTES,
  RECONCILIATION_TRANSITION_PREFIX,
  resolveReconciliationId,
  createReconciliationReason,
} from './reconciliation-input.js';

/**
 * Reduce a verified workflow cursor to the exact optimistic mutation guard
 * accepted by the ledger. Payload references and the output prefix remain
 * separately protected by the verified event snapshots.
 * @param {Record<string, any>} cursor - Verified workflow cursor.
 * @returns {{version: number, continuationId: string, stepId: string, stepIndex: number}} - Exact cursor guard.
 */
function workflowCursorGuard(cursor) {
  return {
    version: cursor.version,
    continuationId: cursor.continuationId,
    stepId: cursor.stepId,
    stepIndex: cursor.stepIndex,
  };
}

/**
 * Keep the uncertainty event and physical fence fixed, but reconstruct the
 * run and cursor guards at the original reconciliation boundary on replay.
 * @param {Record<string, any>} view - Verified complete run history.
 * @param {Record<string, any>} event - Candidate uncertainty event.
 * @param {number} throughSequence - Last event before the reconciliation.
 * @param {string} label - Diagnostic boundary.
 * @returns {{run: Record<string, any>, cursor: Record<string, any>, invocation: Record<string, any>, attempt: Record<string, any>, uncertaintyEvent: Record<string, any>} | undefined} - Exact authority if the workflow remained blocked.
 */
function getWorkflowUncertaintyAuthorityFromEvent(
  view,
  event,
  throughSequence,
  label,
) {
  const run = event?.payload?.run;
  const cursor = event?.payload?.workflowCursor;
  const invocation = event?.payload?.invocation;
  const attempt = event?.payload?.attempt;
  if (
    event?.type !== 'workflow-activity-became-uncertain' ||
    !run ||
    !cursor ||
    !invocation ||
    !attempt ||
    run.runId !== view.run.runId ||
    run.trigger?.kind !== 'workflow' ||
    run.status !== RunStatus.BLOCKED ||
    run.lastSequence !== event.sequence ||
    cursor.runId !== run.runId ||
    cursor.appId !== run.appId ||
    cursor.revisionId !== run.revisionId ||
    cursor.workflowId !== run.trigger.workflowId ||
    cursor.planId !== run.trigger.planId ||
    !hasSameCanonicalJson(cursor.planRef, run.trigger.planRef) ||
    !hasSameCanonicalJson(cursor.startRef, run.requestRef) ||
    cursor.disposition !== WorkflowCursorDisposition.ACTIVITY_UNCERTAIN ||
    cursor.lastSequence !== event.sequence ||
    invocation.runId !== run.runId ||
    invocation.appId !== run.appId ||
    invocation.revisionId !== run.revisionId ||
    invocation.invocationId !== cursor.invocationId ||
    invocation.status !== InvocationStatus.UNCERTAIN ||
    invocation.lastSequence !== event.sequence ||
    invocation.workflow?.workflowId !== cursor.workflowId ||
    invocation.workflow?.planId !== cursor.planId ||
    invocation.workflow?.continuationId !== cursor.continuationId ||
    invocation.workflow?.stepId !== cursor.stepId ||
    invocation.workflow?.stepIndex !== cursor.stepIndex ||
    attempt.runId !== run.runId ||
    attempt.appId !== run.appId ||
    attempt.revisionId !== run.revisionId ||
    attempt.invocationId !== invocation.invocationId ||
    attempt.activityId !== invocation.activityId ||
    attempt.generation !== invocation.generation ||
    attempt.status !== AttemptStatus.ABANDONED ||
    attempt.lastSequence !== event.sequence ||
    event.fence?.coordinatorEpoch !== attempt.coordinatorEpoch ||
    event.fence?.invocationGeneration !== attempt.generation
  ) {
    throw new Error(
      `${label} has inconsistent workflow uncertainty authority.`,
    );
  }
  const projected = projectWorkflowActivityUncertainty(
    event.payload,
    view.events,
    throughSequence,
  );
  return projected && { ...projected, attempt, uncertaintyEvent: event };
}

/**
 * Select a fresh uncertain workflow target or reconstruct the original target
 * of an already-committed same-ID reconciliation. The latter must follow the
 * immutable reconciliation link back to its uncertainty event: the current
 * cursor may already name a successor or terminal workflow.
 * @param {Record<string, any>} view - Verified complete workflow view.
 * @param {string} reconciliationId - Stable public retry identity.
 * @returns {{run: Record<string, any>, cursor: Record<string, any>, invocation: Record<string, any>, attempt: Record<string, any>, uncertaintyEvent: Record<string, any>, expectedVersion: number, transitionId: string}} - Exact original mutation authority.
 */
function getWorkflowReconciliationAuthority(view, reconciliationId) {
  if (view.run.trigger?.kind !== 'workflow') {
    throw new Error('The requested run is not a workflow run.');
  }
  const transitionId = `${RECONCILIATION_TRANSITION_PREFIX}${reconciliationId}`;
  const retained = view.events.filter(
    (/** @type {Record<string, any>} */ event) =>
      event.transition_id === transitionId,
  );
  if (retained.length > 1) {
    throw new Error(
      'The workflow reconciliation identity has multiple durable events.',
    );
  }
  const reconciliationEvent = retained[0];
  if (reconciliationEvent) {
    const reconciliation = reconciliationEvent.payload?.reconciliation;
    const reconciliationRun = reconciliationEvent.payload?.run;
    const uncertaintySequence = reconciliation?.uncertaintySequence;
    const uncertaintyEvent = Number.isSafeInteger(uncertaintySequence)
      ? view.events[uncertaintySequence - 1]
      : undefined;
    if (
      reconciliationEvent.type !== 'workflow-activity-uncertainty-reconciled' ||
      !reconciliation ||
      reconciliation.reconciliationId !== reconciliationId ||
      reconciliationEvent.payload?.invocation?.invocationId !==
        reconciliation.invocationId ||
      !reconciliationRun ||
      reconciliationRun.runId !== view.run.runId ||
      reconciliationRun.lastSequence !== reconciliationEvent.sequence ||
      !Number.isSafeInteger(reconciliationRun.version) ||
      reconciliationRun.version < 2 ||
      !uncertaintyEvent ||
      uncertaintyEvent.event_id !== reconciliation.uncertaintyEventId ||
      uncertaintyEvent.sequence !== reconciliation.uncertaintySequence
    ) {
      throw new Error(
        'The retained workflow reconciliation has inconsistent event authority.',
      );
    }
    const authority = getWorkflowUncertaintyAuthorityFromEvent(
      view,
      uncertaintyEvent,
      reconciliationEvent.sequence - 1,
      'Retained workflow reconciliation',
    );
    if (
      !authority ||
      reconciliation.invocationId !== authority.invocation.invocationId ||
      reconciliation.attemptId !== authority.attempt.attemptId ||
      reconciliation.generation !== authority.attempt.generation ||
      reconciliation.coordinatorEpoch !== authority.attempt.coordinatorEpoch ||
      reconciliation.fencingToken !== authority.attempt.fencingToken ||
      reconciliationEvent.fence?.coordinatorEpoch !==
        authority.attempt.coordinatorEpoch ||
      reconciliationEvent.fence?.invocationGeneration !==
        authority.attempt.generation ||
      reconciliationRun.version - 1 !== authority.run.version
    ) {
      throw new Error(
        'The retained workflow reconciliation does not match its original uncertainty.',
      );
    }
    return {
      ...authority,
      expectedVersion: reconciliationRun.version - 1,
      transitionId,
    };
  }

  const cursor = view.workflowCursor;
  const invocation = cursor
    ? view.invocations.find(
        (/** @type {Record<string, any>} */ candidate) =>
          candidate.invocationId === cursor.invocationId,
      )
    : undefined;
  const attempt = invocation
    ? view.attempts.find(
        (/** @type {Record<string, any>} */ candidate) =>
          candidate.invocationId === invocation.invocationId &&
          candidate.generation === invocation.generation,
      )
    : undefined;
  const uncertaintyEvent = attempt
    ? view.events[attempt.lastSequence - 1]
    : undefined;
  if (!cursor || !invocation || !attempt || !uncertaintyEvent) {
    throw new Error(
      'The workflow run has no retained uncertain activity to reconcile.',
    );
  }
  const authority = getWorkflowUncertaintyAuthorityFromEvent(
    view,
    uncertaintyEvent,
    view.run.lastSequence,
    'Current workflow',
  );
  if (
    !authority ||
    !hasSameCanonicalJson(authority.run, view.run) ||
    !hasSameCanonicalJson(authority.cursor, cursor) ||
    !hasSameCanonicalJson(authority.invocation, invocation) ||
    !hasSameCanonicalJson(authority.attempt, attempt)
  ) {
    throw new Error(
      'The current workflow uncertainty event does not match its projections.',
    );
  }
  return {
    ...authority,
    expectedVersion: view.run.version,
    transitionId,
  };
}

/**
 * Reconcile one exact retained uncertain run using evidence supplied by the
 * operator. Like recovery, this is source-free and performs a fresh
 * read-only scope/existence preflight before it acquires the mutation fence.
 * It deliberately does not contact a live owner, retry against a new head,
 * or select a new attempt: the core transition validates the original
 * uncertainty fence and stable reconciliation receipt.
 * @param {{runId: string, reconciliationId: string, evidence: Record<string, any>, reason?: string, expectedAppId?: string, actor?: {kind: string, id: string}, requireLocalOwnership?: boolean, configuration?: ReturnType<typeof resolveExecutionLedgerStoreConfiguration>}} options - Exact evidence-backed reconciliation request.
 * @returns {Promise<{reconciliation: {reconciliationId?: string, changed: boolean}, view: Record<string, any>} | null>} - Reconciliation and verified redaction source, or null.
 */
export async function reconcileExecutionLedgerRun(options) {
  const configuration =
    options.configuration || resolveExecutionLedgerStoreConfiguration();
  if (
    options.requireLocalOwnership === true &&
    configuration.adapterName !== 'lmdb'
  ) {
    throw new Error(
      `Packaged reconciliation requires the LMDB control adapter until '${configuration.adapterName}' has a coordinator ownership contract.`,
    );
  }
  const reconciliationId = resolveReconciliationId(options.reconciliationId);
  const reason = createReconciliationReason(reconciliationId, options.reason);
  const actor = resolveRecoveryOperatorActor(options.actor);
  if (
    !options.evidence ||
    typeof options.evidence !== 'object' ||
    Array.isArray(options.evidence)
  ) {
    throw new TypeError(
      'reconcileExecutionLedgerRun.evidence must be a JSON object.',
    );
  }
  const evidence = cloneBoundedJsonObject(
    options.evidence,
    EXECUTION_LEDGER_RECONCILIATION_EVIDENCE_FILE_MAX_BYTES,
    'reconcileExecutionLedgerRun.evidence',
  );
  const preflight = await inspectExecutionLedgerRun({
    runId: options.runId,
    expectedAppId: options.expectedAppId,
    configuration,
  });
  if (!preflight) return null;

  return await withExecutionLedger(
    async (unboundLedger, context) =>
      await withDirectOperatorMutationAuthority({
        appId: options.expectedAppId || preflight.run.appId,
        ledger: unboundLedger,
        context,
        handler: async (ledger) => {
          const current = await ledger.rebuildRun(options.runId);
          if (!current) return null;
          assertExpectedApp(current, options.expectedAppId);
          if (current.run.trigger?.kind === 'workflow') {
            const authority = getWorkflowReconciliationAuthority(
              current,
              reconciliationId,
            );
            const result =
              await ledger.reconcileUncertainWorkflowActivityAttempt({
                runId: options.runId,
                invocationId: authority.invocation.invocationId,
                cursor: workflowCursorGuard(authority.cursor),
                attemptId: authority.attempt.attemptId,
                fencingToken: authority.attempt.fencingToken,
                generation: authority.attempt.generation,
                coordinatorEpoch: authority.attempt.coordinatorEpoch,
                expectedVersion: authority.expectedVersion,
                uncertaintyEventId: authority.uncertaintyEvent.event_id,
                uncertaintySequence: authority.uncertaintyEvent.sequence,
                transitionId: authority.transitionId,
                reconciliationId,
                reason,
                evidence,
                actor,
              });
            const view = await ledger.rebuildRun(options.runId);
            if (!view) {
              throw new Error(
                `Workflow reconciliation committed without a verified readback: ${options.runId}`,
              );
            }
            assertExpectedApp(view, options.expectedAppId);
            return {
              reconciliation: {
                reconciliationId,
                changed: result.applied,
              },
              view,
            };
          }
          const invocation = getRecoverableInvocation(current);
          if (!invocation) {
            throw new Error(
              'The reconcilable execution-ledger invocation is unavailable.',
            );
          }
          const reconciliation = await reconcileManualLedgerActivity({
            ledger,
            runId: options.runId,
            invocationId: invocation.invocationId,
            reconciliationId,
            evidence,
            reason,
            actor,
          });
          if (!reconciliation.found || !reconciliation.view) return null;
          assertExpectedApp(reconciliation.view, options.expectedAppId);
          return { reconciliation, view: reconciliation.view };
        },
      }),
    { configuration },
  );
}

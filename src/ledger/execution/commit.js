import {
  cloneBoundedJsonObject,
  cloneJsonObject,
} from '../../contracts/json-value.js';
import { CONDITION_TYPE } from '../../storage/base.js';
import {
  assertCoordinatorAuthorityCurrent,
  createCoordinatorAuthorityFence,
} from '../coordinator-authority.js';
import { CoordinatorQuiescenceBarrierClosedError } from '../coordinator-quiescence-barrier.js';
import { getLocalApplicationRunCreationFence } from '../local-application-activation.js';
import {
  AttemptStatus,
  EXECUTION_LEDGER_MAX_REFERENCED_PAYLOAD_BYTES,
  EXECUTION_LEDGER_MAX_UNRESOLVED_MANAGED_EFFECTS,
  ExecutionLedgerConflictError,
  ExecutionLedgerProjectionError,
  ExecutionLedgerTransitionConflictError,
  InvocationStatus,
  RunStatus,
  assertNonnegativeSafeInteger,
  assertOpaqueId,
  assertPositiveSafeInteger,
} from '../records/execution-ledger-contract.js';
import { assertLocalAdmissionRevision } from '../records/local-admission.js';
import {
  getAttemptProjectionSortKey,
  getRunHeadSortKey,
  getTransitionSortKey,
} from '../records/record-key.js';
import { WorkflowCursorDisposition } from '../records/workflow-execution-contract.js';
import {
  reconcilePreparedScheduleWorkflowAdmission,
  resolvePreparedScheduleWorkflowAdmission,
} from '../schedule-control.js';
import { readRunNowRequest } from '../schedule-run-now.js';
import { workflowCursorAtOrBeforeSequence } from './cursors.js';
import {
  createTransitionRecord,
  eventSnapshots,
  normalizeTransitionReceipt,
} from './events.js';
import { createLedgerAttemptStart } from './evidence.js';
import { createLedgerPayloadReader } from './payloads.js';
import {
  createLifecycleReadyWorkRecord,
  createWorkflowReadyWorkRecord,
  getReadyWorkAttempt,
} from './ready-projection.js';
import {
  KEY_NAME,
  SORT_KEY_NAME,
  assertSupportedKeys,
  attemptMapKey,
  createAttemptProjectionRecord,
  createEffectProjectionRecord,
  createHeadRecord,
  createInvocationProjectionRecord,
  createRunDirectoryRecord,
  createRunProjectionRecord,
  createSuccessorIdentityRecord,
  createWorkflowCursorProjectionRecord,
  createWorkflowSignalDeliveryProjectionRecord,
  createWorkflowSignalWaitProjectionRecord,
  createWorkflowTimerProjectionRecord,
  effectMapKey,
  normalizeActor,
  normalizeObservedAt,
} from './snapshots.js';

/** @typedef {{appId: string, revisionId: string, activityId: string, runId: string, invocationId: string, attemptId: string, generation: number, coordinatorEpoch: number, fencingToken: string}} ActivityAttemptLogScope */

// A caller that misses its own commit can lose dispatch authority for good.
// Outlast every transition that parallel managed effects can append meanwhile.
const COMMITTED_RUN_READ_MAX_ATTEMPTS =
  EXECUTION_LEDGER_MAX_UNRESOLVED_MANAGED_EFFECTS * 4;

/**
 * @param {string} propertyName - Property name.
 * @param {unknown} propertyValue - Required value.
 * @returns {import('../../storage/base.js').KeyCondition} - Equality condition.
 */
function eq(propertyName, propertyValue) {
  return {
    conditionType: CONDITION_TYPE.EQUALS,
    propertyName,
    propertyValue,
  };
}

/**
 * @param {string} propertyName - Property name.
 * @returns {import('../../storage/base.js').KeyCondition} - Nonexistence condition.
 */
function notExists(propertyName) {
  return {
    conditionType: CONDITION_TYPE.NOT_EXISTS,
    propertyName,
  };
}

/**
 * @param {unknown} error - Candidate conditional failure.
 * @returns {boolean} - Whether a conditional transaction lost its race.
 */
export function isConditionalCheckFailed(error) {
  return (
    error instanceof Error && error.name === 'ConditionalCheckFailedException'
  );
}

/**
 * @param {Record<string, any>} state - Verified folded state.
 * @param {Record<string, any> | undefined} attempt - Current affected attempt.
 * @param {Record<string, any>} receipt - Transition receipt.
 * @param {boolean} applied - Whether this call appended the transition.
 * @param {Record<string, any> | undefined} effect - Current affected effect.
 * @param {Record<string, any>[] | undefined} effects - Current compound affected effects.
 * @returns {{applied: boolean, receipt: Record<string, any>, run: Record<string, any>, invocation: Record<string, any>, coordinatorAuthority?: import('../coordinator-authority.js').CoordinatorAuthorityToken, workflowCursor?: Record<string, any>, nextInvocation?: Record<string, any>, nextTimer?: Record<string, any>, nextSignalWait?: Record<string, any>, timer?: Record<string, any>, signalWait?: Record<string, any>, signalDelivery?: Record<string, any>, outputRef?: Record<string, any>, attempt?: Record<string, any>, effect?: Record<string, any>, effects?: Record<string, any>[]}} - Public transition view. Wait-only workflow transitions omit invocation at runtime.
 */
export function transitionResult(
  state,
  attempt,
  receipt,
  applied,
  effect = undefined,
  effects = undefined,
) {
  const isWorkflowReceipt = receipt.type.startsWith('workflow-');
  const invocation =
    (typeof receipt.invocation_id === 'string'
      ? state.invocations.get(receipt.invocation_id)
      : state.workflowCursor?.invocationId
        ? state.invocations.get(state.workflowCursor.invocationId)
        : state.invocations.size === 1
          ? [...state.invocations.values()][0]
          : undefined) || undefined;
  if (!invocation && state.run.trigger?.kind !== 'workflow') {
    throw new ExecutionLedgerProjectionError(
      state.run.runId,
      'transition result invocation is unavailable',
    );
  }
  /** @type {Record<string, any>} */
  const result = {
    applied,
    receipt: cloneJsonObject(receipt, 'transition receipt'),
    run: cloneJsonObject(state.run, 'run result'),
    ...(invocation
      ? { invocation: cloneJsonObject(invocation, 'invocation result') }
      : {}),
  };
  if (receipt.type === 'manual-run-created') {
    const event = state.events[receipt.sequence - 1];
    if (!event || event.event_id !== receipt.event_id) {
      throw new ExecutionLedgerProjectionError(
        state.run.runId,
        'manual admission result event is unavailable',
      );
    }
    const authority = eventSnapshots(
      event,
      state.run.runId,
    ).coordinatorAuthority;
    if (authority) {
      result.coordinatorAuthority = cloneJsonObject(
        authority,
        'manual admission coordinator authority result',
      );
    }
  }
  if (receipt.type === 'workflow-signal-rejected') {
    const event = state.events[receipt.sequence - 1];
    if (!event || event.event_id !== receipt.event_id) {
      throw new ExecutionLedgerProjectionError(
        state.run.runId,
        'rejected workflow signal result event is unavailable',
      );
    }
    const snapshots = event
      ? eventSnapshots(event, state.run.runId)
      : undefined;
    const eventCursor = workflowCursorAtOrBeforeSequence(
      state,
      receipt.sequence - 1,
    );
    if (!snapshots?.signalDelivery || !eventCursor) {
      throw new ExecutionLedgerProjectionError(
        state.run.runId,
        'rejected workflow signal result is unavailable',
      );
    }
    result.run = cloneJsonObject(snapshots.run, 'workflow run result');
    delete result.invocation;
    result.workflowCursor = cloneJsonObject(
      eventCursor,
      'workflow cursor result',
    );
    result.signalDelivery = cloneJsonObject(
      snapshots.signalDelivery,
      'workflow signal delivery result',
    );
  }
  if (
    receipt.type.startsWith('workflow-activity-') ||
    receipt.type === 'workflow-cancellation-requested' ||
    receipt.type === 'workflow-timer-fired' ||
    receipt.type === 'workflow-signal-accepted'
  ) {
    const event = state.events[receipt.sequence - 1];
    if (!event || event.event_id !== receipt.event_id) {
      throw new ExecutionLedgerProjectionError(
        state.run.runId,
        'workflow transition result event is unavailable',
      );
    }
    const snapshots = eventSnapshots(event, state.run.runId);
    if (
      !snapshots.workflowCursor ||
      (receipt.type.startsWith('workflow-activity-') && !snapshots.invocation)
    ) {
      throw new ExecutionLedgerProjectionError(
        state.run.runId,
        'workflow transition result snapshots are unavailable',
      );
    }
    result.workflowCursor = cloneJsonObject(
      snapshots.workflowCursor,
      'workflow cursor result',
    );
    result.run = cloneJsonObject(snapshots.run, 'workflow run result');
    if (snapshots.invocation) {
      result.invocation = cloneJsonObject(
        snapshots.invocation,
        'workflow invocation result',
      );
    } else {
      delete result.invocation;
    }
    if (snapshots.nextInvocation) {
      result.nextInvocation = cloneJsonObject(
        snapshots.nextInvocation,
        'workflow successor invocation result',
      );
    }
    if (snapshots.timer) {
      result.timer = cloneJsonObject(snapshots.timer, 'workflow timer result');
    }
    if (snapshots.nextTimer) {
      result.nextTimer = cloneJsonObject(
        snapshots.nextTimer,
        'workflow successor timer result',
      );
    }
    if (snapshots.signalWait) {
      result.signalWait = cloneJsonObject(
        snapshots.signalWait,
        'workflow signal-wait result',
      );
    }
    if (snapshots.nextSignalWait) {
      result.nextSignalWait = cloneJsonObject(
        snapshots.nextSignalWait,
        'workflow successor signal-wait result',
      );
    }
    if (snapshots.signalDelivery) {
      result.signalDelivery = cloneJsonObject(
        snapshots.signalDelivery,
        'workflow signal delivery result',
      );
    }
    if (snapshots.attempt) {
      result.attempt = cloneJsonObject(
        snapshots.attempt,
        'workflow attempt result',
      );
    } else if (receipt.type === 'workflow-activity-uncertainty-reconciled') {
      const reconciliation = snapshots.reconciliation;
      const uncertaintyEvent = reconciliation
        ? state.events[reconciliation.uncertaintySequence - 1]
        : undefined;
      const uncertaintySnapshots = uncertaintyEvent
        ? eventSnapshots(uncertaintyEvent, state.run.runId)
        : undefined;
      const historicalAttempt = uncertaintySnapshots?.attempt;
      if (
        !reconciliation ||
        !uncertaintyEvent ||
        uncertaintyEvent.type !== 'workflow-activity-became-uncertain' ||
        uncertaintyEvent.event_id !== reconciliation.uncertaintyEventId ||
        !historicalAttempt ||
        historicalAttempt.invocationId !== receipt.invocation_id ||
        historicalAttempt.attemptId !== receipt.attempt_id
      ) {
        throw new ExecutionLedgerProjectionError(
          state.run.runId,
          'workflow reconciliation result attempt is unavailable',
        );
      }
      result.attempt = cloneJsonObject(
        historicalAttempt,
        'workflow reconciliation attempt result',
      );
    } else if (
      receipt.type.startsWith('workflow-activity-') ||
      (receipt.type === 'workflow-cancellation-requested' &&
        typeof receipt.attempt_id === 'string')
    ) {
      throw new ExecutionLedgerProjectionError(
        state.run.runId,
        'workflow transition result attempt is unavailable',
      );
    }
    const completedDecision =
      receipt.type === 'workflow-activity-succeeded' ||
      (receipt.type === 'workflow-activity-uncertainty-reconciled' &&
        snapshots.reconciliation?.terminal.type === 'completed');
    if (completedDecision) {
      const priorCursor = workflowCursorAtOrBeforeSequence(
        state,
        receipt.sequence - 1,
      );
      const output = priorCursor
        ? snapshots.workflowCursor.outputs[priorCursor.stepIndex]
        : undefined;
      if (output) {
        result.outputRef = cloneJsonObject(
          output.outputRef,
          'workflow output reference result',
        );
      } else if (
        snapshots.workflowCursor.disposition !==
        WorkflowCursorDisposition.CANCELLED
      ) {
        throw new ExecutionLedgerProjectionError(
          state.run.runId,
          'workflow success result output is unavailable',
        );
      }
    }
    const waitOutputRef =
      snapshots.timer?.outputRef || snapshots.signalWait?.payloadRef;
    if (waitOutputRef) {
      result.outputRef = cloneJsonObject(
        waitOutputRef,
        'workflow wait output reference result',
      );
    }
  }
  if (!isWorkflowReceipt && attempt) {
    result.attempt = cloneJsonObject(attempt, 'attempt result');
  }
  if (effect) result.effect = cloneJsonObject(effect, 'effect result');
  if (effects) {
    result.effects = effects.map((item) =>
      cloneJsonObject(item, 'compound effect result'),
    );
  }
  return /** @type {any} */ (result);
}

/**
 * Attach the exact host start frame to a successfully persisted STARTED
 * transition. This deliberately happens only after the durable transition is
 * readable again, so callers cannot accidentally dispatch an attempt from a
 * merely claimed projection.
 * @param {{applied: boolean, receipt: Record<string, any>, run: Record<string, any>, invocation: Record<string, any>, attempt?: Record<string, any>}} result - Persisted transition result.
 * @param {string} runId - Durable run identity for diagnostics.
 * @param {{readBytes: (reference: unknown) => Promise<unknown>}} payloadStore - Immutable payload store.
 * @returns {Promise<{applied: boolean, dispatchAuthorized: boolean, receipt: Record<string, any>, run: Record<string, any>, invocation: Record<string, any>, attempt: Record<string, any>, startFrame: Readonly<Record<string, any>>}>} - Started transition result.
 */
export async function startedTransitionResult(result, runId, payloadStore) {
  if (!result.attempt) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'started transition has no attempt',
    );
  }
  return {
    ...result,
    attempt: result.attempt,
    // A receipt replay proves only that a start was durably observed, not
    // whether another process already dispatched it. Never authorize a second
    // physical delivery from that ambiguous response. The post-write read can
    // also observe a newer recovery or terminal transition, so an accepted
    // write alone is not enough: dispatch remains authorized only while this
    // exact attempt is still the live STARTED attempt.
    dispatchAuthorized:
      result.applied &&
      result.run.status === RunStatus.RUNNING &&
      result.invocation.status === InvocationStatus.RUNNING &&
      result.attempt.status === AttemptStatus.STARTED,
    startFrame: await createLedgerAttemptStart(
      result.run,
      result.invocation,
      result.attempt,
      createLedgerPayloadReader(payloadStore, runId),
    ),
  };
}

/**
 * @param {Record<string, any>} options - Candidate transition options.
 * @param {string[]} allowed - Supported keys.
 * @param {string} label - Human-readable boundary label.
 * @param {() => number} now - Clock used when the caller omits observedAt.
 * @returns {{runId: string, transitionId: string, expectedVersion: number, actor: {kind: string, id: string}, observedAt: number, coordinatorEpoch: number}} - Common transition fields.
 */
export function normalizeTransitionOptions(options, allowed, label, now) {
  const value = cloneBoundedJsonObject(
    options,
    EXECUTION_LEDGER_MAX_REFERENCED_PAYLOAD_BYTES,
    label,
  );
  assertSupportedKeys(value, allowed, label);
  return {
    runId: assertOpaqueId(value.runId, `${label}.runId`),
    transitionId: assertOpaqueId(value.transitionId, `${label}.transitionId`),
    expectedVersion: assertPositiveSafeInteger(
      value.expectedVersion,
      `${label}.expectedVersion`,
    ),
    actor: normalizeActor(value.actor),
    observedAt: normalizeObservedAt(
      Object.prototype.hasOwnProperty.call(value, 'observedAt')
        ? value.observedAt
        : now(),
      `${label}.observedAt`,
    ),
    coordinatorEpoch: assertNonnegativeSafeInteger(
      Object.prototype.hasOwnProperty.call(value, 'coordinatorEpoch')
        ? value.coordinatorEpoch
        : 0,
      `${label}.coordinatorEpoch`,
    ),
  };
}

/**
 * @param {Record<string, any>} record - Existing projection record.
 * @param {import('../../storage/base.js').KeyCondition[]} extraConditions - Additional preconditions.
 * @returns {import('../../storage/base.js').KeyCondition[]} - Full replacement conditions.
 */
function replacementConditions(record, extraConditions = []) {
  return [
    eq('version', record.version),
    eq('status', record.status),
    eq('revision_id', record.revision_id),
    ...extraConditions,
  ];
}

/**
 * @param {Record<string, any>} record - Existing workflow cursor projection.
 * @returns {import('../../storage/base.js').KeyCondition[]} - Cursor stale-write fence.
 */
function workflowCursorReplacementConditions(record) {
  return [
    eq('record_type', record.record_type),
    eq('schema_version', record.schema_version),
    eq('disposition', record.disposition),
    eq('version', record.version),
    eq('sequence', record.sequence),
    eq('revision_id', record.revision_id),
  ];
}

/**
 * @param {Record<string, any>} record - Existing typed run-directory row.
 * @returns {import('../../storage/base.js').KeyCondition[]} - Full stale-write fence.
 */
function runDirectoryReplacementConditions(record) {
  return [
    eq('record_type', record.record_type),
    eq('schema_version', record.schema_version),
    eq('service_id', record.service_id),
    eq('app_id', record.app_id),
    eq('ledger_run_id', record.ledger_run_id),
    eq('revision_id', record.revision_id),
    eq('run_kind', record.run_kind),
    eq('status', record.status),
    eq('version', record.version),
    eq('sequence', record.sequence),
    eq('created_at', record.created_at),
    eq('updated_at', record.updated_at),
  ];
}

/**
 * @param {Record<string, any>} state - Existing verified state.
 * @param {Record<string, any> | null} receipt - Existing receipt, if any.
 * @param {string} requestDigest - Expected semantic request digest.
 * @returns {Record<string, any> | null} - Matching receipt, if any.
 */
export function assertMatchingReceipt(state, receipt, requestDigest) {
  if (!receipt) return null;
  if (receipt.request_digest !== requestDigest) {
    throw new ExecutionLedgerTransitionConflictError(
      state.run.runId,
      receipt.transition_id,
    );
  }
  return receipt;
}

/**
 * Match the exact prior locator before replacing or deleting it. Conditions
 * deliberately cover both lifecycle coordinates and storage scope so a
 * forged or stale row makes the authoritative transition fail closed.
 * @param {Record<string, any>} record - Prior canonical ready-work row.
 * @returns {import('../../storage/base.js').KeyCondition[]} - Replacement conditions.
 */
function readyWorkReplacementConditions(record) {
  return Object.entries(record)
    .filter(([property]) => ![KEY_NAME, SORT_KEY_NAME].includes(property))
    .map(([property, value]) => eq(property, value));
}

/**
 * @param {Record<string, any>} state - Verified folded state.
 * @param {Record<string, any>} receipt - Immutable transition receipt.
 * @returns {boolean} - Whether the fold contains the receipt's exact event.
 */
function stateContainsTransitionReceipt(state, receipt) {
  const event = state.events[receipt.sequence - 1];
  return (
    event?.event_id === receipt.event_id &&
    event.transition_id === receipt.transition_id &&
    event.request_digest === receipt.request_digest &&
    event.type === receipt.type
  );
}

/**
 * Match every mutable scalar on a retained auxiliary head. The entry put is
 * immutable; this condition makes its hash-chain predecessor and cumulative
 * budget advance atomically.
 * @param {Readonly<Record<string, any>>} head - Canonical retained head.
 * @returns {import('../../storage/base.js').KeyCondition[]} - Exact replacement conditions.
 */
function activityAttemptLogHeadReplacementConditions(head) {
  return Object.entries(head)
    .filter(([property]) => ![KEY_NAME, SORT_KEY_NAME].includes(property))
    .map(([property, value]) => eq(property, value));
}

/**
 * @typedef {{
 *   db: import('../../storage/base.js').DBClient,
 *   resolvedTableName: string,
 *   additionalFences: import('../../storage/base.js').TransactionConditionCheck[],
 *   resolvedCoordinatorAuthority: import('../coordinator-authority.js').CoordinatorAuthorityToken | undefined,
 *   coordinatorAdmissionBarrier: ReturnType<typeof import('../coordinator-quiescence-barrier.js').createCoordinatorQuiescenceBarrier>,
 * } &
 * Pick<ReturnType<typeof import('./history.js').bindHistory>, 'readVerifiedRun'>} CommitCapabilities
 */

// Bind the only ledger writer to this exact store and authority.
export const bindCommit = (
  /** @type {CommitCapabilities} */ {
    db,
    resolvedTableName,
    additionalFences,
    resolvedCoordinatorAuthority,
    coordinatorAdmissionBarrier,
    readVerifiedRun,
  },
) => {
  /**
   * @param {string} runId - Run identity.
   * @param {string} transitionId - Transition identity.
   * @returns {Promise<Record<string, any> | null>} - Existing immutable receipt.
   */
  async function getTransitionReceipt(runId, transitionId) {
    const sortKey = getTransitionSortKey(transitionId);
    const record = await db.get({
      tableName: resolvedTableName,
      keyName: KEY_NAME,
      keyValue: runId,
      sortKeyName: SORT_KEY_NAME,
      sortKeyValue: sortKey,
      consistentRead: true,
    });
    if (!record) return null;
    const receipt = normalizeTransitionReceipt(
      /** @type {Record<string, any>} */ (record),
      runId,
    );
    if (
      receipt.transition_id !== transitionId ||
      receipt[SORT_KEY_NAME] !== sortKey
    ) {
      throw new ExecutionLedgerProjectionError(
        runId,
        'transition receipt shape',
      );
    }
    return receipt;
  }

  /**
   * Execute one coordinator-authoritative transaction. The stable active
   * authority tuple is condition-checked in the same table transaction as the
   * ledger mutation, so a takeover that advances the epoch fences a delayed
   * writer.
   * Attempt `coordinatorEpoch` remains a separate assignment coordinate: a
   * successor may need to close an older attempt while holding newer current
   * authority.
   * @param {import('../../storage/base.js').TransactionWriteParams} params - Ledger transaction.
   * @param {string} appId - Application scope mutated by the transaction.
   * @returns {Promise<void>} - Resolves only after the guarded transaction commits.
   */
  async function transactionWrite(params, appId) {
    const conditionChecks = [
      ...(params.conditionChecks || []),
      ...additionalFences,
    ];
    if (resolvedCoordinatorAuthority) {
      if (resolvedCoordinatorAuthority.appId !== appId) {
        throw new TypeError(
          'Execution ledger coordinator authority must bind the mutated appId.',
        );
      }
      conditionChecks.push(
        createCoordinatorAuthorityFence(resolvedCoordinatorAuthority),
      );
    }
    await db.transactionWrite({
      ...params,
      ...(conditionChecks.length === 0 ? {} : { conditionChecks }),
    });
  }

  /**
   * Reclassify a failed guarded transaction only when takeover actually made
   * this ledger's token stale. Callers first preserve any exact immutable
   * receipt replay; this strong read is for a transaction that made no known
   * commit.
   * @returns {Promise<void>} - Resolves when the stable authority remains current.
   */
  async function assertCurrentCoordinatorAuthority() {
    if (!resolvedCoordinatorAuthority) return;
    await assertCoordinatorAuthorityCurrent({
      db,
      tableName: resolvedTableName,
      authority: resolvedCoordinatorAuthority,
    });
  }

  /**
   * Capture the exact retained coordinator-admission generation for one fresh
   * mutation. Missing barrier state is the compatibility OPEN generation, so
   * bound and unbound current writers both lose atomically to a first close.
   * @param {string} appId - Application scope being admitted.
   * @param {string} revisionId - Exact revision requesting fresh work.
   * @returns {Promise<import('../../storage/base.js').TransactionConditionCheck>} - Exact OPEN/absent fence.
   */
  async function prepareCoordinatorAdmissionFence(appId, revisionId) {
    try {
      const admission = await coordinatorAdmissionBarrier.prepareFreshAdmission(
        { appId },
      );
      assertLocalAdmissionRevision(admission.barrier, revisionId);
      return admission.conditionCheck;
    } catch (error) {
      if (
        resolvedCoordinatorAuthority &&
        error instanceof CoordinatorQuiescenceBarrierClosedError
      ) {
        await assertCurrentCoordinatorAuthority();
      }
      throw error;
    }
  }

  /**
   * New physical assignments must be stamped by the authority that issues
   * them. Recovery and settlement deliberately do not use this assertion:
   * their attempt coordinates may belong to a predecessor epoch.
   * @param {number} coordinatorEpoch - Proposed assignment epoch.
   * @param {string} operation - Assignment operation.
   * @returns {void} - Returns when the assignment epoch is current.
   */
  function assertCurrentAssignmentEpoch(coordinatorEpoch, operation) {
    if (
      resolvedCoordinatorAuthority &&
      coordinatorEpoch !== resolvedCoordinatorAuthority.epoch
    ) {
      throw new TypeError(
        `${operation}.coordinatorEpoch must match the current coordinator authority epoch.`,
      );
    }
  }

  /**
   * Atomically append exactly one event, its receipt, the next run head, and
   * the affected projections, including the current ready-work locator. The
   * caller supplies already-folded snapshots so the event remains sufficient
   * to reconstruct every authoritative projection.
   * @param {{state: Record<string, any> | null, runId: string, transitionId: string, requestDigest: string, event: Record<string, any>, nextRun: Record<string, any>, conditionChecks?: import('../../storage/base.js').TransactionConditionCheck[], scheduleMutation?: {conditionChecks: Array<import('../../storage/base.js').TransactionConditionCheck>, putRequests: Array<import('../../storage/base.js').TransactionPutRequest>}, nextInvocation?: Record<string, any>, nextAdditionalInvocation?: Record<string, any>, nextTimer?: Record<string, any>, currentTimer?: Record<string, any>, nextAdditionalTimer?: Record<string, any>, nextSignalWait?: Record<string, any>, currentSignalWait?: Record<string, any>, nextAdditionalSignalWait?: Record<string, any>, nextSignalDelivery?: Record<string, any>, signalDeliveryIdentityRecord?: Record<string, any>, nextWorkflowCursor?: Record<string, any>, nextAttempt?: Record<string, any>, currentAttempt?: Record<string, any>, nextEffect?: Record<string, any>, currentEffect?: Record<string, any>, effectTransitions?: Array<{currentEffect?: Record<string, any>, nextEffect: Record<string, any>}>}} input - Fully validated transition.
   * @returns {Promise<void>} - Resolves only after the durable transaction commits.
   */
  async function appendTransition(input) {
    const effectTransitions =
      input.effectTransitions ||
      (input.nextEffect
        ? [
            {
              currentEffect: input.currentEffect,
              nextEffect: input.nextEffect,
            },
          ]
        : []);
    if (
      effectTransitions.length >
        EXECUTION_LEDGER_MAX_UNRESOLVED_MANAGED_EFFECTS ||
      new Set(effectTransitions.map(({ nextEffect }) => nextEffect.effectId))
        .size !== effectTransitions.length
    ) {
      throw new TypeError(
        'execution ledger transition effects must be unique and within the managed-effect limit.',
      );
    }
    const eventRecord = input.event;
    const headRecord = createHeadRecord(
      input.runId,
      input.nextRun.version,
      input.nextRun.lastSequence,
      input.nextRun.appId,
      input.nextRun.revisionId,
    );
    const runRecord = createRunProjectionRecord(input.runId, input.nextRun);
    const directoryRecord = createRunDirectoryRecord(
      input.runId,
      input.nextRun,
    );
    const receiptRecord = createTransitionRecord(
      input.runId,
      input.transitionId,
      input.requestDigest,
      eventRecord,
    );
    const currentWorkflowCursor = input.state?.workflowCursor;
    const nextWorkflowCursor =
      input.nextWorkflowCursor || currentWorkflowCursor;
    if (
      input.nextRun.trigger?.kind === 'workflow'
        ? !nextWorkflowCursor
        : Boolean(currentWorkflowCursor || nextWorkflowCursor)
    ) {
      throw new ExecutionLedgerProjectionError(
        input.runId,
        'transition workflow cursor presence mismatch',
      );
    }
    const currentInvocation =
      input.state && input.nextInvocation
        ? input.state.invocations.get(input.nextInvocation.invocationId)
        : undefined;
    if (input.state && input.nextInvocation && !currentInvocation) {
      throw new ExecutionLedgerProjectionError(
        input.runId,
        'transition invocation missing',
      );
    }
    const nextAdditionalInvocation = input.nextAdditionalInvocation;
    if (
      nextAdditionalInvocation &&
      (!input.state ||
        nextAdditionalInvocation.invocationId ===
          input.nextInvocation?.invocationId ||
        input.state.invocations.has(nextAdditionalInvocation.invocationId))
    ) {
      throw new ExecutionLedgerProjectionError(
        input.runId,
        'additional transition invocation conflicts with retained state',
      );
    }
    const persistedInvocation = currentInvocation;
    const currentReadyWork = input.state
      ? currentWorkflowCursor
        ? createWorkflowReadyWorkRecord(
            input.state.run,
            currentWorkflowCursor,
            Object.prototype.hasOwnProperty.call(
              currentWorkflowCursor,
              'invocationId',
            )
              ? input.state.invocations.get(currentWorkflowCursor.invocationId)
              : undefined,
            Object.prototype.hasOwnProperty.call(
              currentWorkflowCursor,
              'invocationId',
            )
              ? getReadyWorkAttempt(
                  input.state,
                  input.state.invocations.get(
                    currentWorkflowCursor.invocationId,
                  ),
                )
              : undefined,
            Object.prototype.hasOwnProperty.call(
              currentWorkflowCursor,
              'timerId',
            )
              ? input.state.timers.get(currentWorkflowCursor.timerId)
              : undefined,
          )
        : persistedInvocation
          ? createLifecycleReadyWorkRecord(
              input.state.run,
              persistedInvocation,
              getReadyWorkAttempt(input.state, persistedInvocation),
            )
          : undefined
      : undefined;
    const nextReadyInvocation =
      nextWorkflowCursor &&
      Object.prototype.hasOwnProperty.call(nextWorkflowCursor, 'invocationId')
        ? [nextAdditionalInvocation, input.nextInvocation]
            .filter((candidate) => candidate !== undefined)
            .find(
              (candidate) =>
                candidate.invocationId === nextWorkflowCursor.invocationId,
            ) || input.state?.invocations.get(nextWorkflowCursor.invocationId)
        : nextAdditionalInvocation || input.nextInvocation;
    const nextReadyAttempt =
      nextReadyInvocation?.status === InvocationStatus.RUNNING
        ? input.nextInvocation &&
          nextReadyInvocation.invocationId === input.nextInvocation.invocationId
          ? input.nextAttempt ||
            (input.state && persistedInvocation
              ? getReadyWorkAttempt(input.state, persistedInvocation)
              : undefined)
          : input.state
            ? getReadyWorkAttempt(input.state, nextReadyInvocation)
            : undefined
        : undefined;
    const nextReadyTimer =
      nextWorkflowCursor &&
      Object.prototype.hasOwnProperty.call(nextWorkflowCursor, 'timerId')
        ? [input.nextAdditionalTimer, input.nextTimer]
            .filter((candidate) => candidate !== undefined)
            .find(
              (candidate) => candidate.timerId === nextWorkflowCursor.timerId,
            ) || input.state?.timers.get(nextWorkflowCursor.timerId)
        : undefined;
    const nextReadyWork = nextWorkflowCursor
      ? createWorkflowReadyWorkRecord(
          input.nextRun,
          nextWorkflowCursor,
          nextReadyInvocation,
          nextReadyAttempt,
          nextReadyTimer,
        )
      : nextReadyInvocation
        ? createLifecycleReadyWorkRecord(
            input.nextRun,
            nextReadyInvocation,
            nextReadyAttempt,
          )
        : undefined;

    /** @type {import('../../storage/base.js').TransactionPutRequest[]} */
    const putRequests = [
      {
        keyName: KEY_NAME,
        sortKeyName: SORT_KEY_NAME,
        record: headRecord,
        conditions: input.state
          ? [
              eq('version', input.state.head.version),
              eq('sequence', input.state.head.sequence),
              eq('revision_id', input.state.head.revision_id),
            ]
          : [notExists(SORT_KEY_NAME)],
      },
      {
        keyName: KEY_NAME,
        sortKeyName: SORT_KEY_NAME,
        record: eventRecord,
        conditions: [notExists(SORT_KEY_NAME)],
      },
      {
        keyName: KEY_NAME,
        sortKeyName: SORT_KEY_NAME,
        record: receiptRecord,
        conditions: [notExists(SORT_KEY_NAME)],
      },
      {
        keyName: KEY_NAME,
        sortKeyName: SORT_KEY_NAME,
        record: runRecord,
        conditions: input.state
          ? replacementConditions(
              createRunProjectionRecord(input.runId, input.state.run),
            )
          : [notExists(SORT_KEY_NAME)],
      },
      {
        keyName: KEY_NAME,
        sortKeyName: SORT_KEY_NAME,
        record: directoryRecord,
        conditions: input.state
          ? runDirectoryReplacementConditions(
              createRunDirectoryRecord(input.runId, input.state.run),
            )
          : [notExists(SORT_KEY_NAME)],
      },
    ];
    if (input.scheduleMutation) {
      putRequests.push(...input.scheduleMutation.putRequests);
    }
    if (input.nextInvocation) {
      const invocationRecord = createInvocationProjectionRecord(
        input.runId,
        input.nextInvocation,
      );
      putRequests.push({
        keyName: KEY_NAME,
        sortKeyName: SORT_KEY_NAME,
        record: invocationRecord,
        conditions: persistedInvocation
          ? replacementConditions(
              createInvocationProjectionRecord(
                input.runId,
                persistedInvocation,
              ),
              [eq('generation', persistedInvocation.generation)],
            )
          : [notExists(SORT_KEY_NAME)],
      });
    }
    if (nextAdditionalInvocation) {
      putRequests.push({
        keyName: KEY_NAME,
        sortKeyName: SORT_KEY_NAME,
        record: createInvocationProjectionRecord(
          input.runId,
          nextAdditionalInvocation,
        ),
        conditions: [notExists(SORT_KEY_NAME)],
      });
    }
    for (const [current, next, additional] of [
      [input.currentTimer, input.nextTimer, input.nextAdditionalTimer],
      [
        input.currentSignalWait,
        input.nextSignalWait,
        input.nextAdditionalSignalWait,
      ],
    ]) {
      if (next) {
        const isTimer = Object.prototype.hasOwnProperty.call(next, 'timerId');
        const record = isTimer
          ? createWorkflowTimerProjectionRecord(input.runId, next)
          : createWorkflowSignalWaitProjectionRecord(input.runId, next);
        const priorRecord = current
          ? isTimer
            ? createWorkflowTimerProjectionRecord(input.runId, current)
            : createWorkflowSignalWaitProjectionRecord(input.runId, current)
          : undefined;
        putRequests.push({
          keyName: KEY_NAME,
          sortKeyName: SORT_KEY_NAME,
          record,
          conditions: priorRecord
            ? replacementConditions(priorRecord)
            : [notExists(SORT_KEY_NAME)],
        });
      }
      if (additional) {
        const record = Object.prototype.hasOwnProperty.call(
          additional,
          'timerId',
        )
          ? createWorkflowTimerProjectionRecord(input.runId, additional)
          : createWorkflowSignalWaitProjectionRecord(input.runId, additional);
        putRequests.push({
          keyName: KEY_NAME,
          sortKeyName: SORT_KEY_NAME,
          record,
          conditions: [notExists(SORT_KEY_NAME)],
        });
      }
    }
    if (input.nextSignalDelivery) {
      putRequests.push({
        keyName: KEY_NAME,
        sortKeyName: SORT_KEY_NAME,
        record: createWorkflowSignalDeliveryProjectionRecord(
          input.runId,
          input.nextSignalDelivery,
        ),
        conditions: [notExists(SORT_KEY_NAME)],
      });
    }
    if (input.signalDeliveryIdentityRecord) {
      putRequests.push({
        keyName: KEY_NAME,
        sortKeyName: SORT_KEY_NAME,
        record: input.signalDeliveryIdentityRecord,
        conditions: [notExists(SORT_KEY_NAME)],
      });
    }
    if (input.nextAttempt) {
      const attemptRecord = createAttemptProjectionRecord(
        input.runId,
        input.nextAttempt,
      );
      putRequests.push({
        keyName: KEY_NAME,
        sortKeyName: SORT_KEY_NAME,
        record: attemptRecord,
        conditions: input.currentAttempt
          ? replacementConditions(
              createAttemptProjectionRecord(input.runId, input.currentAttempt),
              [eq('generation', input.currentAttempt.generation)],
            )
          : [notExists(SORT_KEY_NAME)],
      });
    }
    for (const { currentEffect, nextEffect } of effectTransitions) {
      const effectRecord = createEffectProjectionRecord(
        input.runId,
        nextEffect,
      );
      putRequests.push({
        keyName: KEY_NAME,
        sortKeyName: SORT_KEY_NAME,
        record: effectRecord,
        conditions: currentEffect
          ? replacementConditions(
              createEffectProjectionRecord(input.runId, currentEffect),
            )
          : [notExists(SORT_KEY_NAME)],
      });
    }

    /** @type {import('../../storage/base.js').TransactionDeleteRequest[]} */
    const deleteRequests = [];
    if (input.nextWorkflowCursor) {
      const cursorRecord = createWorkflowCursorProjectionRecord(
        input.runId,
        input.nextWorkflowCursor,
      );
      putRequests.push({
        keyName: KEY_NAME,
        sortKeyName: SORT_KEY_NAME,
        record: cursorRecord,
        conditions: currentWorkflowCursor
          ? workflowCursorReplacementConditions(
              createWorkflowCursorProjectionRecord(
                input.runId,
                currentWorkflowCursor,
              ),
            )
          : [notExists(SORT_KEY_NAME)],
      });
    }
    if (currentReadyWork && nextReadyWork) {
      const sameReadyWorkKey =
        currentReadyWork[KEY_NAME] === nextReadyWork[KEY_NAME] &&
        currentReadyWork[SORT_KEY_NAME] === nextReadyWork[SORT_KEY_NAME];
      if (sameReadyWorkKey) {
        putRequests.push({
          keyName: KEY_NAME,
          sortKeyName: SORT_KEY_NAME,
          record: nextReadyWork,
          conditions: readyWorkReplacementConditions(currentReadyWork),
        });
      } else {
        deleteRequests.push({
          keyName: KEY_NAME,
          keyValue: currentReadyWork[KEY_NAME],
          sortKeyName: SORT_KEY_NAME,
          sortKeyValue: currentReadyWork[SORT_KEY_NAME],
          conditions: readyWorkReplacementConditions(currentReadyWork),
        });
        putRequests.push({
          keyName: KEY_NAME,
          sortKeyName: SORT_KEY_NAME,
          record: nextReadyWork,
          conditions: [notExists(SORT_KEY_NAME)],
        });
      }
    } else if (nextReadyWork) {
      putRequests.push({
        keyName: KEY_NAME,
        sortKeyName: SORT_KEY_NAME,
        record: nextReadyWork,
        conditions: [notExists(SORT_KEY_NAME)],
      });
    } else if (currentReadyWork) {
      deleteRequests.push({
        keyName: KEY_NAME,
        keyValue: currentReadyWork[KEY_NAME],
        sortKeyName: SORT_KEY_NAME,
        sortKeyValue: currentReadyWork[SORT_KEY_NAME],
        conditions: readyWorkReplacementConditions(currentReadyWork),
      });
    }

    await transactionWrite(
      {
        tableName: resolvedTableName,
        ...(input.conditionChecks?.length ||
        input.scheduleMutation?.conditionChecks.length
          ? {
              conditionChecks: [
                ...(input.conditionChecks || []),
                ...(input.scheduleMutation?.conditionChecks || []),
              ],
            }
          : {}),
        putRequests,
        ...(deleteRequests.length === 0 ? {} : { deleteRequests }),
      },
      input.nextRun.appId,
    );
  }

  /**
   * Refresh a fold when a receipt appeared after the caller's state read.
   * @param {Record<string, any>} state - Possibly stale verified state.
   * @param {Record<string, any>} receipt - Newly observed receipt.
   * @returns {Promise<Record<string, any>>} - Verified state containing the receipt event.
   */
  async function stateContainingTransitionReceipt(state, receipt) {
    if (stateContainsTransitionReceipt(state, receipt)) return state;
    const refreshed = await readVerifiedRun(state.run.runId);
    if (!refreshed || !stateContainsTransitionReceipt(refreshed, receipt)) {
      throw new ExecutionLedgerProjectionError(
        state.run.runId,
        'transition receipt is not represented by folded state',
      );
    }
    return refreshed;
  }

  /**
   * @param {Record<string, any>} state - Current verified state.
   * @param {Record<string, any>} receipt - Existing transition receipt.
   * @param {string[]} [effectIds] - Compound effect IDs to return.
   * @returns {Promise<{applied: boolean, receipt: Record<string, any>, run: Record<string, any>, invocation: Record<string, any>, attempt?: Record<string, any>}>} - Idempotent receipt result from a fold that contains the receipt event.
   */
  async function existingTransitionResult(
    state,
    receipt,
    effectIds = undefined,
  ) {
    const durableState = await stateContainingTransitionReceipt(state, receipt);
    const attempt =
      typeof receipt.invocation_id === 'string' &&
      typeof receipt.attempt_id === 'string'
        ? durableState.attempts.get(
            attemptMapKey(receipt.invocation_id, receipt.attempt_id),
          )
        : undefined;
    const effect =
      typeof receipt.invocation_id === 'string' &&
      typeof receipt.effect_id === 'string'
        ? durableState.effects.get(
            effectMapKey(receipt.invocation_id, receipt.effect_id),
          )
        : undefined;
    const effects = effectIds
      ? effectIds.map((effectId) => {
          const item = durableState.effects.get(
            effectMapKey(receipt.invocation_id, effectId),
          );
          if (!item) {
            throw new ExecutionLedgerProjectionError(
              durableState.run.runId,
              'compound transition effect is unavailable',
            );
          }
          return item;
        })
      : undefined;
    return transitionResult(
      durableState,
      attempt,
      receipt,
      false,
      effect,
      effects,
    );
  }

  /**
   * @param {{state: Record<string, any>, runId: string, transitionId: string, requestDigest: string, event: Record<string, any>, nextRun: Record<string, any>, nextInvocation: Record<string, any>, nextAdditionalInvocation?: Record<string, any>, nextAdditionalTimer?: Record<string, any>, nextAdditionalSignalWait?: Record<string, any>, nextTimer?: Record<string, any>, currentTimer?: Record<string, any>, nextSignalWait?: Record<string, any>, currentSignalWait?: Record<string, any>, nextSignalDelivery?: Record<string, any>, signalDeliveryIdentityRecord?: Record<string, any>, nextWorkflowCursor?: Record<string, any>, nextAttempt?: Record<string, any>, currentAttempt?: Record<string, any>, nextEffect?: Record<string, any>, currentEffect?: Record<string, any>, effectTransitions?: Array<{currentEffect?: Record<string, any>, nextEffect: Record<string, any>}>, resultEffectIds?: string[]}} input - Fully validated existing-run transition.
   * @returns {Promise<{applied: boolean, receipt: Record<string, any>, run: Record<string, any>, invocation: Record<string, any>, attempt?: Record<string, any>, effect?: Record<string, any>}>} - Accepted or idempotently replayed transition.
   */
  async function appendOrReplay(input) {
    const existing = assertMatchingReceipt(
      input.state,
      await getTransitionReceipt(input.runId, input.transitionId),
      input.requestDigest,
    );
    if (existing) {
      return await existingTransitionResult(
        input.state,
        existing,
        input.resultEffectIds,
      );
    }

    try {
      await appendTransition(input);
    } catch (error) {
      if (!isConditionalCheckFailed(error)) throw error;
      const raced = await readVerifiedRun(input.runId);
      if (!raced) {
        await assertCurrentCoordinatorAuthority();
        throw new ExecutionLedgerConflictError(input.runId);
      }
      const receipt = await getTransitionReceipt(
        input.runId,
        input.transitionId,
      );
      if (receipt) {
        assertMatchingReceipt(raced, receipt, input.requestDigest);
        return await existingTransitionResult(
          raced,
          receipt,
          input.resultEffectIds,
        );
      }
      await assertCurrentCoordinatorAuthority();
      throw new ExecutionLedgerConflictError(
        input.runId,
        raced.head.version > input.state.head.version
          ? 'stale run version'
          : undefined,
      );
    }

    const next = await readVerifiedRun(
      input.runId,
      undefined,
      COMMITTED_RUN_READ_MAX_ATTEMPTS,
    );
    if (!next) {
      throw new ExecutionLedgerProjectionError(
        input.runId,
        'accepted run disappeared',
      );
    }
    const receipt = await getTransitionReceipt(input.runId, input.transitionId);
    if (!receipt) {
      throw new ExecutionLedgerProjectionError(
        input.runId,
        'accepted transition receipt missing',
      );
    }
    const attempt =
      typeof receipt.invocation_id === 'string' &&
      typeof receipt.attempt_id === 'string'
        ? next.attempts.get(
            attemptMapKey(receipt.invocation_id, receipt.attempt_id),
          )
        : undefined;
    const effect =
      typeof receipt.invocation_id === 'string' &&
      typeof receipt.effect_id === 'string'
        ? next.effects.get(
            effectMapKey(receipt.invocation_id, receipt.effect_id),
          )
        : undefined;
    const effects = input.resultEffectIds
      ? input.resultEffectIds.map((effectId) => {
          const item = next.effects.get(
            effectMapKey(receipt.invocation_id, effectId),
          );
          if (!item) {
            throw new ExecutionLedgerProjectionError(
              input.runId,
              'compound transition effect is unavailable',
            );
          }
          return item;
        })
      : undefined;
    return transitionResult(
      next,
      attempt,
      /** @type {Record<string, any>} */ (receipt),
      true,
      effect,
      effects,
    );
  }

  const scheduleAdmissionContext = Object.freeze({
    db,
    tableName: resolvedTableName,
    ...(resolvedCoordinatorAuthority === undefined
      ? {}
      : { coordinatorAuthority: resolvedCoordinatorAuthority }),
  });

  /**
   * @param {string} appId - Application being admitted.
   * @param {string} revisionId - Immutable revision.
   * @returns {ReturnType<typeof getLocalApplicationRunCreationFence>} - Local activation fence for the same transaction.
   */
  function prepareLocalAdmissionFence(appId, revisionId) {
    return getLocalApplicationRunCreationFence({
      db,
      tableName: resolvedTableName,
      appId,
      revisionId,
    });
  }

  /**
   * @param {string} appId - Application scope.
   * @param {string} requestId - Operator request identity.
   * @returns {ReturnType<typeof readRunNowRequest>} - Retained decision, if present.
   */
  function readRunNow(appId, requestId) {
    return readRunNowRequest(
      { db, tableName: resolvedTableName },
      appId,
      requestId,
    );
  }

  /**
   * @param {unknown} prepared - Opaque schedule admission.
   * @param {unknown} expected - Expected workflow identity.
   * @returns {ReturnType<typeof resolvePreparedScheduleWorkflowAdmission>} - Same-store transaction material.
   */
  function resolveScheduleAdmission(prepared, expected) {
    return resolvePreparedScheduleWorkflowAdmission(
      prepared,
      expected,
      scheduleAdmissionContext,
    );
  }

  /**
   * @param {unknown} prepared - Opaque schedule admission.
   * @param {unknown} expected - Expected workflow identity.
   * @returns {ReturnType<typeof reconcilePreparedScheduleWorkflowAdmission>} - Durable schedule decision.
   */
  function reconcileScheduleAdmission(prepared, expected) {
    return reconcilePreparedScheduleWorkflowAdmission(
      prepared,
      expected,
      scheduleAdmissionContext,
    );
  }

  /**
   * Authorize the source slot, publish the target and reserve its identity
   * in one transaction. Neither side may survive independently.
   * @param {{
   *   state: Record<string, any>,
   *   sourceRunId: string,
   *   verifiedSourceInvocation: Record<string, any>,
   *   nextSourceRun: Record<string, any>,
   *   nextSourceInvocation: Record<string, any>,
   *   sourceEvent: Record<string, any>,
   *   sourceTransitionId: string,
   *   sourceRequestDigest: string,
   *   targetRun: Record<string, any>,
   *   targetInvocation: Record<string, any>,
   *   targetEvent: Record<string, any>,
   *   targetTransitionId: string,
   *   targetRequestDigest: string,
   *   authorization: Record<string, any>,
   *   admissionFence: import('../../storage/base.js').TransactionConditionCheck,
   *   coordinatorAdmissionFence: import('../../storage/base.js').TransactionConditionCheck,
   * }} input - Verified source and planned target.
   * @returns {Promise<void>} - Atomic handoff.
   */
  function commitSuccessorAuthorization({
    state,
    sourceRunId,
    verifiedSourceInvocation,
    nextSourceRun,
    nextSourceInvocation,
    sourceEvent,
    sourceTransitionId,
    sourceRequestDigest,
    targetRun,
    targetInvocation,
    targetEvent,
    targetTransitionId,
    targetRequestDigest,
    authorization,
    admissionFence,
    coordinatorAdmissionFence,
  }) {
    const sourceHead = createHeadRecord(
      sourceRunId,
      nextSourceRun.version,
      nextSourceRun.lastSequence,
      nextSourceRun.appId,
      nextSourceRun.revisionId,
    );
    const targetHead = createHeadRecord(
      targetRun.runId,
      targetRun.version,
      targetRun.lastSequence,
      targetRun.appId,
      targetRun.revisionId,
    );
    const putRequests = [
      {
        keyName: KEY_NAME,
        sortKeyName: SORT_KEY_NAME,
        record: sourceHead,
        conditions: [
          eq('version', state.head.version),
          eq('sequence', state.head.sequence),
          eq('revision_id', state.head.revision_id),
        ],
      },
      {
        keyName: KEY_NAME,
        sortKeyName: SORT_KEY_NAME,
        record: sourceEvent,
        conditions: [notExists(SORT_KEY_NAME)],
      },
      {
        keyName: KEY_NAME,
        sortKeyName: SORT_KEY_NAME,
        record: createTransitionRecord(
          sourceRunId,
          sourceTransitionId,
          sourceRequestDigest,
          sourceEvent,
        ),
        conditions: [notExists(SORT_KEY_NAME)],
      },
      {
        keyName: KEY_NAME,
        sortKeyName: SORT_KEY_NAME,
        record: createRunProjectionRecord(sourceRunId, nextSourceRun),
        conditions: replacementConditions(
          createRunProjectionRecord(sourceRunId, state.run),
        ),
      },
      {
        keyName: KEY_NAME,
        sortKeyName: SORT_KEY_NAME,
        record: createRunDirectoryRecord(sourceRunId, nextSourceRun),
        conditions: runDirectoryReplacementConditions(
          createRunDirectoryRecord(sourceRunId, state.run),
        ),
      },
      {
        keyName: KEY_NAME,
        sortKeyName: SORT_KEY_NAME,
        record: createInvocationProjectionRecord(
          sourceRunId,
          nextSourceInvocation,
        ),
        conditions: replacementConditions(
          createInvocationProjectionRecord(
            sourceRunId,
            verifiedSourceInvocation,
          ),
          [eq('generation', verifiedSourceInvocation.generation)],
        ),
      },
      ...[
        targetHead,
        targetEvent,
        createTransitionRecord(
          targetRun.runId,
          targetTransitionId,
          targetRequestDigest,
          targetEvent,
        ),
        createRunProjectionRecord(targetRun.runId, targetRun),
        createRunDirectoryRecord(targetRun.runId, targetRun),
        createInvocationProjectionRecord(targetRun.runId, targetInvocation),
        createSuccessorIdentityRecord(targetRun.appId, authorization),
      ].map((record) => ({
        keyName: KEY_NAME,
        sortKeyName: SORT_KEY_NAME,
        record,
        conditions: [notExists(SORT_KEY_NAME)],
      })),
    ];
    return transactionWrite(
      {
        tableName: resolvedTableName,
        conditionChecks: [admissionFence, coordinatorAdmissionFence],
        putRequests,
      },
      state.run.appId,
    );
  }

  /**
   * @param {{runId: string, appId: string, head: Record<string, any>, expected?: Record<string, any>, observed?: Record<string, any>}} input - Exact folded head and rows requiring repair.
   * @returns {Promise<void>} - Guarded locator repair.
   */
  function commitReadyWorkRepair({ runId, appId, head, expected, observed }) {
    /** @type {import('../../storage/base.js').TransactionConditionCheck[]} */
    const conditionChecks = [
      {
        keyName: KEY_NAME,
        keyValue: runId,
        sortKeyName: SORT_KEY_NAME,
        sortKeyValue: getRunHeadSortKey(),
        conditions: [
          eq('version', head.version),
          eq('sequence', head.sequence),
          eq('revision_id', head.revision_id),
        ],
      },
    ];
    /** @type {import('../../storage/base.js').TransactionPutRequest[]} */
    const putRequests = [];
    /** @type {import('../../storage/base.js').TransactionDeleteRequest[]} */
    const deleteRequests = [];
    // The event-folded head is the only repair CAS. Projection bytes are
    // deliberately not conditions: they may be malformed, and every normal
    // lifecycle mutation advances this head while maintaining the row in the
    // same transaction. Concurrent repairs against one unchanged head are
    // therefore safely convergent writes of the same canonical locator.
    if (expected) {
      putRequests.push({
        keyName: KEY_NAME,
        sortKeyName: SORT_KEY_NAME,
        record: expected,
      });
    }
    if (observed) {
      deleteRequests.push({
        keyName: KEY_NAME,
        keyValue: observed[KEY_NAME],
        sortKeyName: SORT_KEY_NAME,
        sortKeyValue: observed[SORT_KEY_NAME],
      });
    }
    return transactionWrite(
      {
        tableName: resolvedTableName,
        conditionChecks,
        ...(putRequests.length === 0 ? {} : { putRequests }),
        ...(deleteRequests.length === 0 ? {} : { deleteRequests }),
      },
      appId,
    );
  }

  /**
   * @param {{scope: ActivityAttemptLogScope, attempt: Record<string, any>, entry: Record<string, any>, currentHead: Record<string, any> | null, nextHead: Record<string, any>}} input - Verified live attempt and hash-chain append.
   * @returns {Promise<void>} - Atomic entry and head update.
   */
  function commitAttemptLog({ scope, attempt, entry, currentHead, nextHead }) {
    const { runId, attemptId } = scope;
    const attemptRecord = createAttemptProjectionRecord(runId, attempt);
    return transactionWrite(
      {
        tableName: resolvedTableName,
        conditionChecks: [
          {
            keyName: KEY_NAME,
            keyValue: runId,
            sortKeyName: SORT_KEY_NAME,
            sortKeyValue: getAttemptProjectionSortKey(attemptId),
            conditions: [
              eq('record_type', attemptRecord.record_type),
              eq('schema_version', attemptRecord.schema_version),
              eq('invocation_id', attemptRecord.invocation_id),
              eq('attempt_id', attemptRecord.attempt_id),
              eq('status', AttemptStatus.STARTED),
              eq('generation', attemptRecord.generation),
              eq('version', attemptRecord.version),
              eq('fencing_token', attemptRecord.fencing_token),
              eq('coordinator_epoch', attemptRecord.coordinator_epoch),
              eq('revision_id', attemptRecord.revision_id),
            ],
          },
        ],
        putRequests: [
          {
            keyName: KEY_NAME,
            sortKeyName: SORT_KEY_NAME,
            record: entry,
            conditions: [notExists(SORT_KEY_NAME)],
          },
          {
            keyName: KEY_NAME,
            sortKeyName: SORT_KEY_NAME,
            record: nextHead,
            conditions: currentHead
              ? activityAttemptLogHeadReplacementConditions(currentHead)
              : [notExists(SORT_KEY_NAME)],
          },
        ],
      },
      scope.appId,
    );
  }

  return {
    getTransitionReceipt,
    assertCurrentCoordinatorAuthority,
    prepareCoordinatorAdmissionFence,
    assertCurrentAssignmentEpoch,
    appendTransition,
    stateContainingTransitionReceipt,
    existingTransitionResult,
    appendOrReplay,
    prepareLocalAdmissionFence,
    readRunNow,
    resolveScheduleAdmission,
    reconcileScheduleAdmission,
    commitSuccessorAuthorization,
    commitReadyWorkRepair,
    commitAttemptLog,
  };
};

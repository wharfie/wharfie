import { cloneBoundedJsonObject } from '../contracts/json-value.js';
import {
  DB_ADAPTER_IDENTITY,
  readDBClientAdapterIdentity,
  validateTransactionWrite,
} from '../storage/base.js';
import {
  assertCoordinatorAuthorityToken,
  createCoordinatorAuthorityFence,
} from './coordinator-authority.js';
import { createCoordinatorQuiescenceBarrier } from './coordinator-quiescence-barrier.js';
import { bindAdmission } from './execution/admission.js';
import { bindAttemptLog } from './execution/attempt-log.js';
import { bindCommit } from './execution/commit.js';
import {
  normalizeWorkflowRetirement,
  projectWorkflowActivityUncertainty,
} from './execution/events.js';
import { bindHistory } from './execution/history.js';
import { bindManagedEffects } from './execution/managed-effects.js';
import { bindManualAttempts } from './execution/manual-attempts.js';
import { bindOutput } from './execution/output.js';
import { bindQueries } from './execution/queries.js';
import { bindReadyWork } from './execution/ready-work.js';
import {
  WorkflowSignalDeliveryStatus,
  WorkflowSignalWaitStatus,
  WorkflowTimerStatus,
} from './execution/snapshots.js';
import { bindSuccessors } from './execution/successors.js';
import { bindWaits } from './execution/waits.js';
import { bindWorkflowActivities } from './execution/workflow-activities.js';
import {
  AttemptStatus,
  EXECUTION_LEDGER_MAX_EVENT_PAYLOAD_BYTES,
  EXECUTION_LEDGER_MAX_EVIDENCE_FRAMES,
  EXECUTION_LEDGER_MAX_INLINE_PAYLOAD_BYTES,
  EXECUTION_LEDGER_MAX_OPAQUE_ID_BYTES,
  EXECUTION_LEDGER_MAX_REFERENCED_PAYLOAD_BYTES,
  EXECUTION_LEDGER_MAX_UNRESOLVED_MANAGED_EFFECTS,
  EXECUTION_LEDGER_SCHEMA_VERSION,
  EffectStatus,
  ExecutionLedgerConflictError,
  ExecutionLedgerNotFoundError,
  ExecutionLedgerProjectionError,
  ExecutionLedgerRunConflictError,
  ExecutionLedgerTransitionConflictError,
  InvocationStatus,
  RunStatus,
  createManagedEffectDestinationId,
  deepFreezeJson,
  normalizeEffectEvidenceVerifiers,
} from './records/execution-ledger-contract.js';

/**
 * The V10 ledger carries forward the proven single-activity and managed-effect
 * state machines while adding a transactionally maintained ready-work
 * projection. The projection is only a locator: the append-only event stream,
 * rebuilt projections, and ordinary fenced transitions remain execution
 * authority. Its table write authority is a trusted control-plane boundary:
 * content IDs and request digests detect inconsistent records, but are not
 * signatures against a writer that can replace an entire semantically valid
 * history.
 */
// V10 intentionally does not read v1-v9 records. Older durable records remain
// isolated under their original sort-key and run-directory namespaces.

/**
 * Unforgeable construction provenance for execution-ledger views. Keeping this
 * outside the returned object prevents a copied method surface or caller-owned
 * brand from claiming the DB client/table transaction domain certified for a
 * resident coordinator.
 * @typedef {Parameters<typeof createExecutionLedger>[0]} LedgerOptions
 * @typedef {object} LedgerScope
 * @property {DBClient} db - Exact transaction domain.
 * @property {string} tableName - Resolved ledger table.
 * @property {LedgerOptions['payloadStore']} payloadStore - Bound immutable payload store.
 * @property {boolean} coordinatorAuthorityBound - Whether this view already has an authority.
 * @property {import('./coordinator-authority.js').CoordinatorAuthorityToken | undefined} coordinatorAuthority - Exact epoch token for bound views.
 * @property {import('../storage/base.js').TransactionConditionCheck[]} additionalFences - Inherited write conditions.
 * @property {LedgerOptions['effectEvidenceVerifiers']} effectEvidenceVerifiers - Effect verifiers for this binding.
 * @property {() => number} now - Ledger clock shared across derived views.
 * @property {ExecutionLedgerStore['bindCoordinatorAuthority']} bindCoordinatorAuthority - One-way authority binding.
 */
/** @type {WeakMap<object, Readonly<LedgerScope>>} */
const EXECUTION_LEDGER_STORE_SCOPES = new WeakMap();

/**
 * @typedef {import('../storage/base.js').DBClient} DBClient
 */

/** @typedef {import('./execution/commit.js').ActivityAttemptLogScope} ActivityAttemptLogScope */

/** @typedef {import('./execution/manual-attempts.js').ManualCancellationResult} ManualCancellationResult */

/** @typedef {import('./execution/waits.js').WorkflowCancellationResult} WorkflowCancellationResult */

export {
  AttemptStatus,
  EffectStatus,
  EXECUTION_LEDGER_MAX_EVENT_PAYLOAD_BYTES,
  EXECUTION_LEDGER_MAX_EVIDENCE_FRAMES,
  EXECUTION_LEDGER_MAX_INLINE_PAYLOAD_BYTES,
  EXECUTION_LEDGER_MAX_OPAQUE_ID_BYTES,
  EXECUTION_LEDGER_MAX_REFERENCED_PAYLOAD_BYTES,
  EXECUTION_LEDGER_MAX_UNRESOLVED_MANAGED_EFFECTS,
  EXECUTION_LEDGER_SCHEMA_VERSION,
  ExecutionLedgerConflictError,
  ExecutionLedgerNotFoundError,
  ExecutionLedgerProjectionError,
  ExecutionLedgerRunConflictError,
  ExecutionLedgerTransitionConflictError,
  InvocationStatus,
  RunStatus,
  createManagedEffectDestinationId,
};

export {
  WorkflowTimerStatus,
  WorkflowSignalWaitStatus,
  WorkflowSignalDeliveryStatus,
  projectWorkflowActivityUncertainty,
  normalizeWorkflowRetirement,
};

/**
 * Create a provider-neutral append-only execution ledger over one transactional
 * DB table. It intentionally does not provide leases or a general workflow
 * interpreter; it atomically advances a finite activity/timer/signal plan.
 * @param {{db: DBClient, tableName: string, payloadStore: {putJson: (input: {value: unknown, payloadSchema: string}) => Promise<unknown>, readBytes: (reference: unknown) => Promise<unknown>}, coordinatorAuthority?: import('./coordinator-authority.js').CoordinatorAuthorityToken | import('./coordinator-authority.js').CoordinatorAuthoritySnapshot, transactionFences?: import('../storage/base.js').TransactionConditionCheck[], effectEvidenceVerifiers?: {kind: string, version: number, verify: (input: Record<string, any>) => boolean}[], now?: () => number}} options - Store dependencies.
 * @returns {ExecutionLedgerStore} - Durable ledger API.
 */
export function createExecutionLedger({
  db,
  tableName,
  payloadStore,
  coordinatorAuthority,
  transactionFences,
  effectEvidenceVerifiers,
  now = () => Date.now(),
}) {
  if (!db || typeof db.transactionWrite !== 'function') {
    throw new TypeError(
      'createExecutionLedger requires a transactional DB client (transactionWrite).',
    );
  }
  if (typeof tableName !== 'string' || !tableName.trim()) {
    throw new TypeError('createExecutionLedger requires a tableName.');
  }
  if (
    !payloadStore ||
    typeof payloadStore.putJson !== 'function' ||
    typeof payloadStore.readBytes !== 'function'
  ) {
    throw new TypeError(
      'createExecutionLedger requires an immutable payloadStore with putJson and readBytes.',
    );
  }
  if (typeof now !== 'function') {
    throw new TypeError('createExecutionLedger now must be a function.');
  }
  const resolvedTableName = tableName.trim();
  const resolvedCoordinatorAuthority =
    coordinatorAuthority === undefined
      ? undefined
      : assertCoordinatorAuthorityToken(
          coordinatorAuthority,
          'createExecutionLedger.coordinatorAuthority',
        );
  // A dispatch-scoped view may only add conditions, never replace the
  // coordinator or attempt comparisons. Keep recovery on the original view.
  if (transactionFences !== undefined) {
    if (!resolvedCoordinatorAuthority) {
      throw new TypeError('Additional ledger fences require bound authority.');
    }
    if (!Array.isArray(transactionFences)) {
      throw new TypeError(
        'createExecutionLedger transactionFences must be an array when provided.',
      );
    }
  }
  const additionalFences =
    /** @type {import('../storage/base.js').TransactionConditionCheck[]} */ (
      deepFreezeJson(
        (transactionFences ?? []).map((fence, index) =>
          cloneBoundedJsonObject(
            fence,
            EXECUTION_LEDGER_MAX_INLINE_PAYLOAD_BYTES,
            `createExecutionLedger.transactionFences[${index}]`,
          ),
        ),
      )
    );
  if (additionalFences.length > 0 && resolvedCoordinatorAuthority) {
    validateTransactionWrite({
      tableName: resolvedTableName,
      conditionChecks: [
        ...additionalFences,
        createCoordinatorAuthorityFence(resolvedCoordinatorAuthority),
      ],
    });
  }
  const coordinatorAdmissionBarrier = createCoordinatorQuiescenceBarrier({
    db,
    tableName: resolvedTableName,
  });
  const effectVerifierRegistry = normalizeEffectEvidenceVerifiers(
    effectEvidenceVerifiers,
  );
  // A derived view must use the same verified registrations even if the
  // caller subsequently edits its original array or registration objects.
  const boundVerifiers = Array.from(
    effectVerifierRegistry.values(),
    ({ descriptor, verify }) => ({ ...descriptor, verify }),
  );

  // Keep optional paging checks lazy and invoke adapter methods with their
  // original receiver. Only the commit binding gets the database writer.
  /** @type {DBClient['get']} */
  const get = (params) => db.get(params);
  /** @type {Pick<DBClient, 'get' | 'query'>} */
  const reads = { get, query: (params) => db.query(params) };
  const pages = {
    get,
    /** @returns {DBClient['queryPage']} - Adapter paging capability. */
    get queryPage() {
      const queryPage = db.queryPage;
      return typeof queryPage === 'function' ? queryPage.bind(db) : queryPage;
    },
  };
  /** @type {Pick<LedgerOptions['payloadStore'], 'readBytes'>} */
  const payloadReads = {
    readBytes: (reference) => payloadStore.readBytes(reference),
  };

  const {
    readSuccessorIdentityRecord,
    readSignalDeliveryIdentityRecord,
    hasRunProjectionAppScope,
    readVerifiedRun,
  } = bindHistory({
    db: reads,
    // Check the original client's own descriptor at read time. A copied
    // adapter brand would turn an invalid accessor into a trusted value.
    adapterIdentity: () =>
      Object.hasOwn(db, DB_ADAPTER_IDENTITY)
        ? readDBClientAdapterIdentity(db)
        : undefined,
    resolvedTableName,
    payloadStore: payloadReads,
    effectVerifierRegistry,
  });

  const {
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
  } = bindCommit({
    db,
    resolvedTableName,
    additionalFences,
    resolvedCoordinatorAuthority,
    coordinatorAdmissionBarrier,
    readVerifiedRun,
  });

  const { readActivityAttemptLogPage, appendActivityAttemptLog } =
    bindAttemptLog({
      db: reads,
      resolvedTableName,
      payloadStore,
      readVerifiedRun,
      now,
      commitAttemptLog,
      assertCurrentCoordinatorAuthority,
    });

  const { readRunOutput } = bindOutput({
    hasRunProjectionAppScope,
    readVerifiedRun,
    payloadStore: payloadReads,
  });

  const {
    listRuns,
    getRun,
    getInvocation,
    getWorkflowTimer,
    getWorkflowSignalWait,
    getWorkflowSignalDelivery,
    readManualRunRequest,
    getAttempt,
    getEffect,
    readManagedEffectDelivery,
    getEvents,
    rebuildRun,
  } = bindQueries({
    db: pages,
    resolvedTableName,
    payloadStore: payloadReads,
    readVerifiedRun,
    effectVerifierRegistry,
  });

  const { repairReadyWork, listReadyWork } = bindReadyWork({
    readVerifiedRun,
    db: pages,
    resolvedTableName,
    commitReadyWorkRepair,
    assertCurrentCoordinatorAuthority,
    now,
  });

  const {
    verifyWorkflowCursorActivity,
    claimWorkflowActivity,
    markWorkflowActivityStarted,
    abandonUnstartedWorkflowActivityAttempt,
    markWorkflowActivityAttemptUncertain,
    commitVerifiedWorkflowActivityTerminal,
    reconcileUncertainWorkflowActivityAttempt,
    retireUnknownWorkflowActivity,
  } = bindWorkflowActivities({
    payloadStore,
    now,
    assertCurrentAssignmentEpoch,
    readVerifiedRun,
    getTransitionReceipt,
    existingTransitionResult,
    appendOrReplay,
    stateContainingTransitionReceipt,
    effectVerifierRegistry,
    resolvedCoordinatorAuthority,
    assertCurrentCoordinatorAuthority,
  });

  const {
    fireWorkflowTimer,
    deliverWorkflowSignal,
    requestWorkflowRunCancellation,
  } = bindWaits({
    getTransitionReceipt,
    existingTransitionResult,
    readVerifiedRun,
    appendOrReplay,
    payloadStore,
    now,
    readSignalDeliveryIdentityRecord,
    verifyWorkflowCursorActivity,
  });

  const { createManualRun, createWorkflowRun } = bindAdmission({
    now,
    readVerifiedRun,
    payloadStore,
    getTransitionReceipt,
    resolvedCoordinatorAuthority,
    repairReadyWork,
    prepareCoordinatorAdmissionFence,
    prepareLocalAdmissionFence,
    appendTransition,
    assertCurrentCoordinatorAuthority,
    readRunNow,
    reconcileScheduleAdmission,
    resolveScheduleAdmission,
  });

  const {
    requestManualRunCancellation,
    claimInvocation,
    markAttemptStarted,
    commitVerifiedAttemptTerminal,
    markAttemptUncertain,
    reconcileUncertainManualAttempt,
    abandonUnstartedAttempt,
  } = bindManualAttempts({
    now,
    getTransitionReceipt,
    existingTransitionResult,
    readVerifiedRun,
    appendOrReplay,
    assertCurrentAssignmentEpoch,
    payloadStore,
    effectVerifierRegistry,
    stateContainingTransitionReceipt,
  });

  const {
    recordManagedEffectRequest,
    markManagedEffectStarted,
    commitManagedEffectOutcome,
    markManagedEffectUncertain,
    settleStoppedAttemptManagedEffects,
    reconcileUncertainManagedEffect,
  } = bindManagedEffects({
    now,
    effectVerifierRegistry,
    readVerifiedRun,
    getTransitionReceipt,
    payloadStore,
    stateContainingTransitionReceipt,
    existingTransitionResult,
    appendOrReplay,
  });

  const {
    authorizeManagedEffectSuccessorRetry,
    startManagedEffectSuccessor,
    commitManagedEffectSuccessorOutcome,
    interruptManagedEffectSuccessor,
    reconcileManagedEffectSuccessor,
  } = bindSuccessors({
    now,
    readVerifiedRun,
    payloadStore,
    readSuccessorIdentityRecord,
    prepareCoordinatorAdmissionFence,
    prepareLocalAdmissionFence,
    resolvedCoordinatorAuthority,
    commitSuccessorAuthorization,
    assertCurrentCoordinatorAuthority,
    assertCurrentAssignmentEpoch,
    effectVerifierRegistry,
    getTransitionReceipt,
    existingTransitionResult,
    appendOrReplay,
  });

  /**
   * Create one ledger view over the same durable stores whose every mutation
   * is transactionally fenced by the supplied coordinator authority. Binding
   * is one-way so a caller cannot silently replace the identity held by an
   * already-authoritative resident.
   * @param {import('./coordinator-authority.js').CoordinatorAuthorityToken | import('./coordinator-authority.js').CoordinatorAuthoritySnapshot} authority - Exact active authority.
   * @returns {ExecutionLedgerStore} - Authority-bound ledger over the same stores.
   */
  function bindCoordinatorAuthority(authority) {
    if (resolvedCoordinatorAuthority) {
      throw new TypeError(
        'Execution ledger coordinator authority cannot be rebound.',
      );
    }
    return createExecutionLedger({
      db,
      tableName: resolvedTableName,
      payloadStore,
      coordinatorAuthority: authority,
      effectEvidenceVerifiers: boundVerifiers,
      now,
    });
  }

  /**
   * Return the epoch that must stamp new physical assignments. Admissions
   * remain epoch zero; the transaction fence still protects their mutation.
   * @returns {number} - Bound positive epoch, or zero for an unbound ledger.
   */
  function getCoordinatorEpoch() {
    return resolvedCoordinatorAuthority?.epoch ?? 0;
  }

  /**
   * Share the exact immutable token with trusted mutation collaborators.
   * Same-table schedules compare this control authority transactionally;
   * separate application state must explicitly adopt its own local barrier.
   * Neither collaborator invents an epoch or process identity independently.
   * @returns {import('./coordinator-authority.js').CoordinatorAuthorityToken | undefined} - Bound token, or undefined for an unbound ledger.
   */
  function getCoordinatorAuthority() {
    return resolvedCoordinatorAuthority;
  }

  const ledger = {
    abandonUnstartedAttempt,
    abandonUnstartedWorkflowActivityAttempt,
    appendActivityAttemptLog,
    authorizeManagedEffectSuccessorRetry,
    assertCurrentCoordinatorAuthority,
    bindCoordinatorAuthority,
    claimInvocation,
    claimWorkflowActivity,
    commitManagedEffectSuccessorOutcome,
    commitVerifiedAttemptTerminal,
    commitVerifiedWorkflowActivityTerminal,
    commitManagedEffectOutcome,
    createManualRun,
    createWorkflowRun,
    deliverWorkflowSignal,
    fireWorkflowTimer,
    getAttempt,
    getEffect,
    getEvents,
    getCoordinatorAuthority,
    getCoordinatorEpoch,
    getInvocation,
    getRun,
    getWorkflowSignalDelivery,
    getWorkflowSignalWait,
    getWorkflowTimer,
    listReadyWork,
    listRuns,
    markAttemptStarted,
    markWorkflowActivityAttemptUncertain,
    markWorkflowActivityStarted,
    markAttemptUncertain,
    markManagedEffectStarted,
    markManagedEffectUncertain,
    interruptManagedEffectSuccessor,
    recordManagedEffectRequest,
    readActivityAttemptLogPage,
    readManualRunRequest,
    readManagedEffectDelivery,
    readRunOutput,
    reconcileUncertainManagedEffect,
    reconcileUncertainManualAttempt,
    reconcileUncertainWorkflowActivityAttempt,
    retireUnknownWorkflowActivity,
    reconcileManagedEffectSuccessor,
    repairReadyWork,
    rebuildRun,
    requestManualRunCancellation,
    requestWorkflowRunCancellation,
    settleStoppedAttemptManagedEffects,
    startManagedEffectSuccessor,
  };
  EXECUTION_LEDGER_STORE_SCOPES.set(
    ledger,
    Object.freeze({
      db,
      tableName: resolvedTableName,
      payloadStore,
      coordinatorAuthorityBound: resolvedCoordinatorAuthority !== undefined,
      coordinatorAuthority: resolvedCoordinatorAuthority,
      additionalFences,
      effectEvidenceVerifiers: boundVerifiers,
      now,
      bindCoordinatorAuthority,
    }),
  );
  return ledger;
}

/**
 * Derive a more narrowly fenced execution-ledger view over one exact bound
 * store scope, preserving its clock, effect verifiers, bound authority, and
 * any previously attached transaction fences.
 * @param {unknown} ledger - Exact authority-bound execution-ledger object.
 * @param {{db: DBClient, tableName: string, payloadStore: LedgerOptions['payloadStore'], transactionFences: import('../storage/base.js').TransactionConditionCheck[]}} options - Exact scope and additional fences.
 * @returns {ExecutionLedgerStore} - More narrowly fenced view over the same stores.
 */
export function extendExecutionLedgerTransactionFences(
  ledger,
  { db, tableName, payloadStore, transactionFences },
) {
  if (typeof tableName !== 'string' || !tableName.trim()) {
    throw new TypeError(
      'extendExecutionLedgerTransactionFences requires a tableName.',
    );
  }
  const resolvedTableName = tableName.trim();
  assertExecutionLedgerPayloadStoreScope(
    ledger,
    db,
    resolvedTableName,
    payloadStore,
  );
  const scope = EXECUTION_LEDGER_STORE_SCOPES.get(
    /** @type {object} */ (ledger),
  );
  if (
    !scope ||
    !scope.coordinatorAuthorityBound ||
    !scope.coordinatorAuthority
  ) {
    throw new TypeError(
      'Additional execution ledger fences require an authority-bound execution ledger.',
    );
  }
  if (!Array.isArray(transactionFences)) {
    throw new TypeError(
      'extendExecutionLedgerTransactionFences requires an array of transactionFences.',
    );
  }
  return createExecutionLedger({
    db: scope.db,
    tableName: scope.tableName,
    payloadStore: scope.payloadStore,
    coordinatorAuthority: scope.coordinatorAuthority,
    transactionFences: [...scope.additionalFences, ...transactionFences],
    effectEvidenceVerifiers: scope.effectEvidenceVerifiers,
    now: scope.now,
  });
}

/**
 * Require the exact execution-ledger object constructed over one DB client and
 * table. Both unbound and authority-bound views are registered at construction;
 * copied, wrapped, or caller-shaped method surfaces have no capability.
 * @param {unknown} ledger - Candidate exact execution-ledger object.
 * @param {unknown} db - Required exact DB client object.
 * @param {unknown} tableName - Required exact table name.
 * @returns {void}
 */
export function assertExecutionLedgerStoreScope(ledger, db, tableName) {
  const scope =
    ledger !== null &&
    (typeof ledger === 'object' || typeof ledger === 'function')
      ? EXECUTION_LEDGER_STORE_SCOPES.get(/** @type {object} */ (ledger))
      : undefined;
  if (!scope || scope.db !== db || scope.tableName !== tableName) {
    throw new TypeError(
      'Execution ledger must be the exact store created for this DB client and table.',
    );
  }
}

/**
 * Require the exact immutable payload-store capability captured when the
 * ledger was constructed. Replacement startup uses this alongside the DB and
 * table scope so a caller cannot validate one distributed store identity while
 * reconstruction reads from another closure-held store.
 * @param {unknown} ledger - Candidate exact execution-ledger object.
 * @param {unknown} db - Required exact DB client object.
 * @param {unknown} tableName - Required exact table name.
 * @param {unknown} payloadStore - Required exact payload-store capability.
 * @returns {void}
 */
export function assertExecutionLedgerPayloadStoreScope(
  ledger,
  db,
  tableName,
  payloadStore,
) {
  assertExecutionLedgerStoreScope(ledger, db, tableName);
  const scope = EXECUTION_LEDGER_STORE_SCOPES.get(
    /** @type {object} */ (ledger),
  );
  if (!scope || scope.payloadStore !== payloadStore) {
    throw new TypeError(
      'Execution ledger must use the exact replacement payload store.',
    );
  }
}

/**
 * Prepare one authority-binding capability for an exact unbound ledger scope.
 * The returned closure invokes the original binder retained at construction,
 * so replacing a public method on the same ledger object cannot redirect the
 * authority-bound view to another DB client or table.
 * @param {unknown} ledger - Candidate exact unbound execution-ledger object.
 * @param {unknown} db - Required exact DB client object.
 * @param {unknown} tableName - Required exact table name.
 * @returns {(authority: import('./coordinator-authority.js').CoordinatorAuthorityToken | import('./coordinator-authority.js').CoordinatorAuthoritySnapshot) => ExecutionLedgerStore} - One-use exact binding capability.
 */
export function prepareExecutionLedgerCoordinatorAuthorityBinding(
  ledger,
  db,
  tableName,
) {
  assertExecutionLedgerStoreScope(ledger, db, tableName);
  const scope = EXECUTION_LEDGER_STORE_SCOPES.get(
    /** @type {object} */ (ledger),
  );
  if (!scope || scope.coordinatorAuthorityBound) {
    throw new TypeError(
      'Resident coordinator authority requires an exact unbound execution ledger.',
    );
  }
  let used = false;
  return Object.freeze((authority) => {
    if (used) {
      throw new TypeError(
        'Execution ledger coordinator authority binding was already used.',
      );
    }
    const boundLedger = scope.bindCoordinatorAuthority(authority);
    used = true;
    return boundLedger;
  });
}

/**
 * @typedef ExecutionLedgerStore
 * @property {(authority: import('./coordinator-authority.js').CoordinatorAuthorityToken | import('./coordinator-authority.js').CoordinatorAuthoritySnapshot) => ExecutionLedgerStore} bindCoordinatorAuthority - Returns a ledger over the same stores with every mutation fenced by one exact coordinator authority.
 * @property {() => Promise<void>} assertCurrentCoordinatorAuthority - Strongly reasserts that the bound stable authority token remains active; an unbound ledger resolves without conferring authority.
 * @property {() => import('./coordinator-authority.js').CoordinatorAuthorityToken | undefined} getCoordinatorAuthority - Returns the exact immutable bound token for trusted collaborators, or undefined when unbound; separate destinations require their own local fence.
 * @property {() => number} getCoordinatorEpoch - Returns the bound coordinator epoch, or zero when unbound.
 * @property {(...args: any[]) => Promise<any>} createManualRun - Creates one idempotent manual run.
 * @property {(...args: any[]) => Promise<any>} createWorkflowRun - Creates one idempotent activity-, timer-, or signal-headed workflow run.
 * @property {(...args: any[]) => Promise<any>} fireWorkflowTimer - Fires one exact due durable workflow timer.
 * @property {(...args: any[]) => Promise<any>} deliverWorkflowSignal - Durably accepts or rejects one app-scoped signal delivery identity.
 * @property {(...args: any[]) => Promise<any>} claimWorkflowActivity - Claims one exact cursor-bound workflow activity generation.
 * @property {(...args: any[]) => Promise<any>} markWorkflowActivityStarted - Persists the dispatch boundary for one exact workflow activity attempt.
 * @property {(...args: any[]) => Promise<any>} commitVerifiedWorkflowActivityTerminal - Atomically commits one supported verified workflow activity terminal, with output and successor only for completion.
 * @property {(...args: any[]) => Promise<any>} abandonUnstartedWorkflowActivityAttempt - Safely releases one cursor-bound workflow claim that never started.
 * @property {(...args: any[]) => Promise<any>} markWorkflowActivityAttemptUncertain - Blocks one cursor-bound begun workflow attempt without retrying it.
 * @property {(...args: any[]) => Promise<any>} reconcileUncertainWorkflowActivityAttempt - Resolves one blocked workflow activity from exact supported terminal evidence while retaining its abandoned attempt.
 * @property {(options: {actor: {kind: string, id: string}, decision: Record<string, any>}) => Promise<ReturnType<typeof import('./execution/commit.js').transitionResult>>} retireUnknownWorkflowActivity - Ends scheduling under exclusive authority, retaining an abandoned attempt and its unknown outcome.
 * @property {(...args: any[]) => Promise<any>} authorizeManagedEffectSuccessorRetry - Atomically appends source authorization and creates one fresh effect-only retry run.
 * @property {(...args: any[]) => Promise<any>} startManagedEffectSuccessor - Atomically starts a successor's sole retained effect and authorizes one physical dispatch.
 * @property {(...args: any[]) => Promise<any>} commitManagedEffectSuccessorOutcome - Atomically closes a successor's sole started effect and aggregate terminal state.
 * @property {(...args: any[]) => Promise<any>} interruptManagedEffectSuccessor - Atomically blocks a successor after a potentially begun destination delivery.
 * @property {(...args: any[]) => Promise<any>} reconcileManagedEffectSuccessor - Resolves a blocked successor from destination evidence without rewriting its abandoned attempt.
 * @property {(...args: any[]) => Promise<any>} claimInvocation - Claims the next physical generation.
 * @property {(...args: any[]) => Promise<any>} markAttemptStarted - Persists the handler-start boundary.
 * @property {(options: {appId: string, revisionId: string, activityId: string, runId: string, invocationId: string, attemptId: string, fencingToken: string, generation: number, coordinatorEpoch: number, frame: Record<string, any>}) => Promise<{applied: boolean, attemptId: string, acknowledgedComponentSequence: number, entryId: string}>} appendActivityAttemptLog - Durably appends one fenced Activity Protocol log frame without advancing normal run history.
 * @property {(options: {appId: string, runId: string, attemptId: string, limit?: number, cursor?: string}) => Promise<Readonly<{disclosure: 'application-sensitive-unredacted', scope: Readonly<Record<string, any>>, snapshot: Readonly<Record<string, any>>, items: Readonly<Record<string, any>>[], nextCursor?: string}> | null>} readActivityAttemptLogPage - Rebuilds an exact app-scoped attempt and returns one fully verified frozen raw-log page.
 * @property {(...args: any[]) => Promise<any>} commitVerifiedAttemptTerminal - Commits validated terminal evidence.
 * @property {(...args: any[]) => Promise<any>} recordManagedEffectRequest - Persists a logical effect before adapter start.
 * @property {(...args: any[]) => Promise<any>} markManagedEffectStarted - Persists that an adapter may have begun.
 * @property {(...args: any[]) => Promise<any>} commitManagedEffectOutcome - Commits verifier-backed destination outcome evidence.
 * @property {(...args: any[]) => Promise<any>} markManagedEffectUncertain - Blocks an aggregate on an ambiguous begun effect.
 * @property {(...args: any[]) => Promise<any>} settleStoppedAttemptManagedEffects - Atomically closes every unresolved effect for a stopped attempt.
 * @property {(...args: any[]) => Promise<any>} markAttemptUncertain - Blocks a begun ambiguous attempt.
 * @property {(...args: any[]) => Promise<any>} reconcileUncertainManagedEffect - Resolves one uncertain managed effect from immutable destination evidence.
 * @property {(...args: any[]) => Promise<any>} reconcileUncertainManualAttempt - Resolves one retained uncertain attempt from exact durable evidence.
 * @property {(...args: any[]) => Promise<any>} abandonUnstartedAttempt - Safely releases an unstarted claim.
 * @property {(...args: any[]) => Promise<any>} requestManualRunCancellation - Persists the first cancellation request or returns authoritative terminal/uncertain state.
 * @property {(...args: any[]) => Promise<any>} requestWorkflowRunCancellation - Persists one cursor-aware first-wins workflow cancellation request.
 * @property {(runId: string) => Promise<Record<string, any> | null>} getRun - Reads a verified run projection.
 * @property {(runId: string, invocationId: string) => Promise<Record<string, any> | null>} getInvocation - Reads a verified invocation projection.
 * @property {(runId: string, timerId: string) => Promise<Record<string, any> | null>} getWorkflowTimer - Reads a verified workflow timer projection.
 * @property {(runId: string, signalWaitId: string) => Promise<Record<string, any> | null>} getWorkflowSignalWait - Reads a verified workflow signal-wait projection.
 * @property {(runId: string, deliveryId: string) => Promise<Record<string, any> | null>} getWorkflowSignalDelivery - Reads a verified workflow signal-delivery decision.
 * @property {(runId: string, invocationId: string, attemptId: string) => Promise<Record<string, any> | null>} getAttempt - Reads a verified attempt projection.
 * @property {(runId: string, invocationId: string, effectId: string) => Promise<Record<string, any> | null>} getEffect - Reads a verified effect projection.
 * @property {(runId: string, invocationId: string) => Promise<{run: Record<string, any>, invocation: Record<string, any>, request: {input: any, callerMetadata: Record<string, any>}, actor: {kind: string, id: string}} | null>} readManualRunRequest - Rehashes one manual request and returns its verified creation actor for identical durable replay.
 * @property {(runId: string, invocationId: string, effectId: string) => Promise<Record<string, any> | null>} readManagedEffectDelivery - Rehashes a logical request and re-verifies any terminal result for safe redelivery.
 * @property {(options: {appId: string, runId: string}) => Promise<Readonly<{scope: Readonly<{appId: string, revisionId: string, runId: string}>, snapshot: Readonly<{runKind: string, status: string, version: number, lastSequence: number}>, outputs: Readonly<Array<Readonly<{stepId: string, stepIndex: number, value: any}>>>, terminal: Readonly<{type: string, result?: any, error?: Record<string, any>}> | null}> | null>} readRunOutput - Rebuilds and rehashes one app-scoped run, then returns only bounded sensitive logical values and polling state.
 * @property {(runId: string) => Promise<Record<string, any>[]>} getEvents - Reads a verified event stream.
 * @property {(options: {appId: string, revisionId: string, limit?: number, observedAt?: number, cursor?: string}) => Promise<{items: Record<string, any>[], nextCursor?: string}>} listReadyWork - Reads an exact-revision page of current-work locators; each must be rebuilt before use.
 * @property {(options: {appId: string, revisionId: string, runId: string, observed?: Record<string, any>}) => Promise<{applied: boolean, runId: string, expected?: Record<string, any>}>} repairReadyWork - Rebuilds one known run's replaceable ready-work locator under an exact head condition.
 * @property {(options: {appId: string, limit?: number, cursor?: string}, workloads?: import('./records/workload-health.js').WorkloadScan) => Promise<{items: Record<string, any>[], nextCursor?: string}>} listRuns - Reads a verified bounded run-history page and optionally collects declared progress from it.
 * @property {(runId: string, workloads?: import('./records/workload-health.js').WorkloadScan) => Promise<Record<string, any> | null>} rebuildRun - Rebuilds and verifies a whole run and optionally collects declared progress from it.
 */

export default createExecutionLedger;

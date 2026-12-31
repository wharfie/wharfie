import { isTerminalRun } from '../../execution/stopped-effect-recovery.js';
import {
  InvocationStatus,
  RunStatus,
  WorkflowSignalWaitStatus,
  WorkflowTimerStatus,
} from '../../ledger/execution-ledger.js';
import {
  LedgerServiceOwnerKind,
  createLedgerServiceId,
  createLedgerServiceOwnership,
} from '../../ledger/ledger-service-lifecycle.js';
import { assertLedgerOpaqueId } from '../../ledger/records/record-key.js';
import { requestWorkflowLedgerRunCancellation } from '../../execution/workflow-ledger-run.js';
import {
  getLocalServiceSessionPrincipalId,
  getLocalServiceSessionScopeId,
} from '../../storage/local-service-session.js';
import {
  isMissingReadOnlyStore,
  resolveExecutionLedgerStoreConfiguration,
  withExecutionLedger,
} from '../../service/execution-ledger-store.js';
import {
  EXECUTION_LEDGER_CANCEL_OWNER_COMMAND,
  LocalOwnerCommandError,
  sendLocalOwnerCommand,
} from '../../service/local-owner-command.js';
import {
  assertExpectedApp,
  inspectExecutionLedgerRun,
  getManualInvocation,
} from './inspection.js';
import { withDirectOperatorMutationAuthority } from './mutation-authority.js';

export const OwnerCancellationOutcome = Object.freeze({
  CANCELLATION_REQUESTED: 'cancellation-requested',
  TERMINAL_AUTHORITATIVE: 'terminal-authoritative',
  OUTCOME_UNCERTAIN: 'outcome-uncertain',
  OWNER_NOT_READY: 'owner-not-ready',
  OWNER_MOVED: 'owner-moved',
  OWNER_UNREACHABLE: 'owner-unreachable',
  AUTH_FAILED: 'auth-failed',
  REQUEST_UNAVAILABLE: 'request-unavailable',
});

/** @typedef {'cancellation-requested'|'terminal-authoritative'|'outcome-uncertain'|'owner-not-ready'|'owner-moved'|'owner-unreachable'|'auth-failed'|'request-unavailable'} OwnerCancellationOutcomeValue */
/** @typedef {'started'|'not-delivered'|'not-required'} OwnerCancellationDelivery */
/** @typedef {OwnerCancellationDelivery|'unconfirmed'} OperatorCancellationDelivery */

const OWNER_CANCELLATION_OUTCOMES = new Set(
  Object.values(OwnerCancellationOutcome),
);

const OWNER_CANCELLATION_DELIVERIES = new Set([
  'started',
  'not-delivered',
  'not-required',
]);
/** @type {Set<string>} */
const OWNER_CANCELLATION_RUN_STATUSES = new Set(Object.values(RunStatus));
/** @type {Set<string>} */
const OWNER_CANCELLATION_INVOCATION_STATUSES = new Set(
  Object.values(InvocationStatus),
);
/** @type {Set<string>} */
const OWNER_CANCELLATION_TIMER_STATUSES = new Set(
  Object.values(WorkflowTimerStatus),
);
/** @type {Set<string>} */
const OWNER_CANCELLATION_SIGNAL_STATUSES = new Set(
  Object.values(WorkflowSignalWaitStatus),
);

/**
 * @param {unknown} kind - Candidate activation class.
 * @param {unknown} status - Candidate status scoped by activation class.
 * @returns {boolean} - Whether the pair belongs to one exact lifecycle enum.
 */
function isSupportedOwnerCancellationActivationStatus(kind, status) {
  if (typeof status !== 'string') return false;
  if (kind === 'activity') {
    return OWNER_CANCELLATION_INVOCATION_STATUSES.has(status);
  }
  if (kind === 'timer') {
    return OWNER_CANCELLATION_TIMER_STATUSES.has(status);
  }
  if (kind === 'signal') {
    return OWNER_CANCELLATION_SIGNAL_STATUSES.has(status);
  }
  return false;
}

/**
 * @param {unknown} value - Optional user-supplied retry identity.
 * @returns {string} - Stable caller-supplied cancellation request ID.
 */
function resolveCancellationRequestId(value) {
  if (value === undefined) {
    throw new Error(
      'cancel requires --request-id <requestId>; reuse the same value after a lost response.',
    );
  }
  return assertLedgerOpaqueId(value, 'cancel requestId');
}

/**
 * Resolve the invocation whose state belongs in a cancellation response.
 * Workflow invocation IDs are cursor identities rather than the historical
 * `manual` constant, so cancellation must never report an unrelated or empty
 * status for a valid workflow target.
 * @param {Record<string, any>} view - Verified exact ledger run.
 * @returns {Record<string, any> | undefined} - Current cancellable invocation.
 */
function getCancellationInvocation(view) {
  if (view.run.trigger?.kind !== 'workflow') return getManualInvocation(view);
  const invocationId = view.workflowCursor?.invocationId;
  return typeof invocationId === 'string'
    ? view.invocations.find(
        (/** @type {Record<string, any>} */ invocation) =>
          invocation.invocationId === invocationId,
      )
    : undefined;
}

/**
 * Resolve a compact current activation classification for cancellation output.
 * Payload references, timer deadlines, and signal payload state remain private.
 * @param {Record<string, any>} view - Verified exact ledger run.
 * @returns {{kind: 'activity'|'timer'|'signal', status: string} | undefined} - Current activation summary.
 */
function getCancellationActivation(view) {
  const invocation = getCancellationInvocation(view);
  if (invocation) return undefined;
  const cursor = view.workflowCursor;
  if (typeof cursor?.timerId === 'string') {
    const timer = (view.timers || []).find(
      (/** @type {Record<string, any>} */ candidate) =>
        candidate.timerId === cursor.timerId,
    );
    return timer ? { kind: 'timer', status: timer.status } : undefined;
  }
  if (typeof cursor?.signalWaitId === 'string') {
    const wait = (view.signalWaits || []).find(
      (/** @type {Record<string, any>} */ candidate) =>
        candidate.signalWaitId === cursor.signalWaitId,
    );
    return wait ? { kind: 'signal', status: wait.status } : undefined;
  }
  return undefined;
}

/**
 * @param {Record<string, any>} view - Verified exact ledger run.
 * @returns {{activationKind?: string, activationStatus?: string}} - Safe optional fields.
 */
function cancellationActivationResponseFields(view) {
  const activation = getCancellationActivation(view);
  return activation
    ? {
        activationKind: activation.kind,
        activationStatus: activation.status,
      }
    : {};
}

/**
 * @param {Record<string, any>} view - Verified exact ledger run.
 * Workflow cancellation is allowed to add a no-continuation fence to an
 * uncertain activity, so only an already-retained request is classified
 * locally in that state. Manual cancellation keeps its historical behavior.
 * @returns {'cancellation-requested'|'terminal-authoritative'|'outcome-uncertain'|undefined} - Local no-delivery classification.
 */
function classifyNonDeliverableCancellation(view) {
  if (
    isTerminalRun(view.run) ||
    view.run.status === RunStatus.RETIRED_UNKNOWN
  ) {
    if (view.run.trigger?.kind === 'workflow' && view.run.cancellationRequest) {
      return OwnerCancellationOutcome.CANCELLATION_REQUESTED;
    }
    return view.run.status === RunStatus.RETIRED_UNKNOWN
      ? OwnerCancellationOutcome.OUTCOME_UNCERTAIN
      : OwnerCancellationOutcome.TERMINAL_AUTHORITATIVE;
  }
  const invocation = getCancellationInvocation(view);
  if (view.run.status === 'BLOCKED' && invocation?.status === 'UNCERTAIN') {
    if (view.run.trigger?.kind === 'workflow') {
      return view.run.cancellationRequest
        ? OwnerCancellationOutcome.CANCELLATION_REQUESTED
        : undefined;
    }
    return OwnerCancellationOutcome.OUTCOME_UNCERTAIN;
  }
  return undefined;
}

/**
 * Return only the status information an external operator needs. Reasons,
 * transcripts, payload references, endpoint paths, session IDs, and fences
 * never leave the current owner or read-only control layer through this API.
 * @param {{runId: string, requestId: string, outcome: OwnerCancellationOutcomeValue, delivery: OperatorCancellationDelivery, runStatus?: unknown, invocationStatus?: unknown, activationKind?: unknown, activationStatus?: unknown}} input - Candidate public cancellation response.
 * @returns {Readonly<{schemaVersion: 1, kind: 'wharfie.execution-ledger.cancel', runId: string, requestId: string, outcome: string, delivery: string, runStatus?: string, invocationStatus?: string, activationKind?: string, activationStatus?: string}>} - Redacted response.
 */
function createCancellationOperatorResponse(input) {
  if (!OWNER_CANCELLATION_OUTCOMES.has(input.outcome)) {
    throw new TypeError(
      'Local owner returned an unsupported cancellation outcome.',
    );
  }
  if (
    input.delivery !== 'unconfirmed' &&
    !OWNER_CANCELLATION_DELIVERIES.has(input.delivery)
  ) {
    throw new TypeError(
      'Local owner returned an unsupported cancellation delivery state.',
    );
  }
  /** @type {{schemaVersion: 1, kind: 'wharfie.execution-ledger.cancel', runId: string, requestId: string, outcome: OwnerCancellationOutcomeValue, delivery: OperatorCancellationDelivery, runStatus?: string, invocationStatus?: string, activationKind?: string, activationStatus?: string}} */
  const response = {
    schemaVersion: /** @type {const} */ (1),
    kind: /** @type {const} */ ('wharfie.execution-ledger.cancel'),
    runId: input.runId,
    requestId: input.requestId,
    outcome: input.outcome,
    delivery: input.delivery,
  };
  if (input.runStatus !== undefined) {
    if (
      typeof input.runStatus !== 'string' ||
      !OWNER_CANCELLATION_RUN_STATUSES.has(input.runStatus)
    ) {
      throw new TypeError(
        'Local owner returned an unsupported cancellation run status.',
      );
    }
    response.runStatus = input.runStatus;
  }
  if (input.invocationStatus !== undefined) {
    if (
      typeof input.invocationStatus !== 'string' ||
      !OWNER_CANCELLATION_INVOCATION_STATUSES.has(input.invocationStatus)
    ) {
      throw new TypeError(
        'Local owner returned an unsupported cancellation invocation status.',
      );
    }
    response.invocationStatus = input.invocationStatus;
  }
  const hasActivationKind = input.activationKind !== undefined;
  const hasActivationStatus = input.activationStatus !== undefined;
  if (
    (hasActivationKind || hasActivationStatus) &&
    !isSupportedOwnerCancellationActivationStatus(
      input.activationKind,
      input.activationStatus,
    )
  ) {
    throw new TypeError(
      'Local owner returned an unsupported cancellation activation status.',
    );
  }
  if (
    response.invocationStatus !== undefined &&
    hasActivationKind &&
    (input.activationKind !== 'activity' ||
      input.activationStatus !== response.invocationStatus)
  ) {
    throw new TypeError(
      'Local owner returned conflicting cancellation activation statuses.',
    );
  }
  if (hasActivationKind && hasActivationStatus) {
    response.activationKind = /** @type {string} */ (input.activationKind);
    response.activationStatus = /** @type {string} */ (input.activationStatus);
  }
  return Object.freeze(response);
}

/**
 * @param {Record<string, any>} view - Verified exact ledger run.
 * @param {string} requestId - Stable cancellation request identity.
 * @param {'cancellation-requested'|'terminal-authoritative'|'outcome-uncertain'} outcome - Current authority.
 * @returns {ReturnType<typeof createCancellationOperatorResponse>} - Safe no-delivery result.
 */
function createNonDeliverableCancellationResponse(view, requestId, outcome) {
  return createCancellationOperatorResponse({
    runId: view.run.runId,
    requestId,
    outcome,
    delivery: 'not-required',
    runStatus: view.run.status,
    invocationStatus: getCancellationInvocation(view)?.status,
    ...cancellationActivationResponseFields(view),
  });
}

/**
 * The public owner-command protocol has deliberately narrow state/delivery
 * pairs. In particular, this external surface only reaches a live STARTED
 * attempt; it cannot claim a pre-start delivery path that the current owner
 * does not implement.
 * @param {OwnerCancellationOutcomeValue} outcome - Owner-reported durable result.
 * @param {OwnerCancellationDelivery} delivery - Owner-reported physical delivery result.
 * @returns {boolean} - Whether the pair is a supported protocol result.
 */
function isSupportedOwnerCancellationResult(outcome, delivery) {
  if (outcome === OwnerCancellationOutcome.CANCELLATION_REQUESTED) {
    return (
      delivery === 'started' ||
      delivery === 'not-delivered' ||
      delivery === 'not-required'
    );
  }
  if (
    outcome === OwnerCancellationOutcome.TERMINAL_AUTHORITATIVE ||
    outcome === OwnerCancellationOutcome.OUTCOME_UNCERTAIN
  ) {
    return delivery === 'not-required';
  }
  return delivery === 'not-delivered';
}

/**
 * Validate statuses that an owner is permitted to report after an accepted
 * command. Non-accepted outcomes (such as owner-not-ready or
 * request-unavailable) intentionally use the caller's preflight view instead,
 * so a command for a different active run cannot leak or relabel that owner's
 * state. Accepted cancellation-requested responses must still be validated
 * even when signal delivery was not started (for example after a deadline race
 * following a wait-to-activity transition).
 * @param {Record<string, unknown>} candidate - Authenticated owner response.
 * @param {OwnerCancellationOutcomeValue} outcome - Validated owner outcome.
 * @returns {{runStatus: string, invocationStatus?: string, activationKind?: string, activationStatus?: string} | undefined} - Safe accepted-owner statuses, if accepted.
 */
function getAcceptedOwnerStatuses(candidate, outcome) {
  if (
    outcome !== OwnerCancellationOutcome.CANCELLATION_REQUESTED &&
    outcome !== OwnerCancellationOutcome.TERMINAL_AUTHORITATIVE &&
    outcome !== OwnerCancellationOutcome.OUTCOME_UNCERTAIN
  ) {
    return undefined;
  }
  const hasInvocationStatus = Object.prototype.hasOwnProperty.call(
    candidate,
    'invocationStatus',
  );
  if (
    hasInvocationStatus &&
    (typeof candidate.invocationStatus !== 'string' ||
      !OWNER_CANCELLATION_INVOCATION_STATUSES.has(candidate.invocationStatus))
  ) {
    throw Object.assign(
      new Error('Local owner returned invalid cancellation statuses.'),
      { code: 'local-owner-command-response' },
    );
  }
  const invocationStatus = hasInvocationStatus
    ? /** @type {string} */ (candidate.invocationStatus)
    : undefined;
  const hasActivationKind = Object.prototype.hasOwnProperty.call(
    candidate,
    'activationKind',
  );
  const hasActivationStatus = Object.prototype.hasOwnProperty.call(
    candidate,
    'activationStatus',
  );
  if (
    hasActivationKind !== hasActivationStatus ||
    (hasActivationKind &&
      !isSupportedOwnerCancellationActivationStatus(
        candidate.activationKind,
        candidate.activationStatus,
      ))
  ) {
    throw Object.assign(
      new Error('Local owner returned invalid cancellation statuses.'),
      { code: 'local-owner-command-response' },
    );
  }
  const activationKind = hasActivationKind
    ? /** @type {string} */ (candidate.activationKind)
    : undefined;
  const activationStatus = hasActivationStatus
    ? /** @type {string} */ (candidate.activationStatus)
    : undefined;
  if (
    invocationStatus !== undefined &&
    activationKind !== undefined &&
    (activationKind !== 'activity' || activationStatus !== invocationStatus)
  ) {
    throw Object.assign(
      new Error('Local owner returned invalid cancellation statuses.'),
      { code: 'local-owner-command-response' },
    );
  }
  if (
    typeof candidate.runStatus !== 'string' ||
    !OWNER_CANCELLATION_RUN_STATUSES.has(candidate.runStatus) ||
    (!invocationStatus && !(activationKind && activationStatus))
  ) {
    throw Object.assign(
      new Error('Local owner returned invalid cancellation statuses.'),
      { code: 'local-owner-command-response' },
    );
  }
  return {
    runStatus: candidate.runStatus,
    ...(invocationStatus ? { invocationStatus } : {}),
    ...(activationKind && activationStatus
      ? { activationKind, activationStatus }
      : {}),
  };
}

/**
 * Read exactly the ownership record that names a possible current local
 * activity owner. Foreground manual runners and resident workers expose the
 * same authenticated cancellation command; this lookup is only routing, not
 * authority to write the ledger. The server rechecks its durable generation
 * before dispatching the command.
 * @param {{appId: string, configuration: ReturnType<typeof resolveExecutionLedgerStoreConfiguration>}} options - Current app and immutable storage routing.
 * @returns {Promise<{serviceId: string, ownership: Readonly<Record<string, any>>} | null>} - Current local activity owner or no eligible owner.
 */
async function readLocalActivityOwner(options) {
  const serviceId = createLedgerServiceId({ appId: options.appId });
  try {
    return await withExecutionLedger(
      async (_ledger, context) => {
        const ownership = await createLedgerServiceOwnership({
          db: context.db,
          tableName: context.tableName,
        }).getOwnership({ serviceId });
        if (
          !ownership ||
          ![
            LedgerServiceOwnerKind.MANUAL,
            LedgerServiceOwnerKind.RESIDENT,
          ].includes(ownership.ownerKind)
        ) {
          return null;
        }
        if (
          ownership.serviceId !== serviceId ||
          ownership.appId !== options.appId
        ) {
          throw new Error(
            'The durable local owner record does not match the requested application.',
          );
        }
        return { serviceId, ownership };
      },
      { readOnly: true, configuration: options.configuration },
    );
  } catch (error) {
    if (isMissingReadOnlyStore(error)) return null;
    throw error;
  }
}

/**
 * @param {Readonly<Record<string, any>>} ownership - Durable owner snapshot.
 * @param {ReturnType<typeof resolveExecutionLedgerStoreConfiguration>} configuration - Immutable local routing configuration.
 * @returns {boolean} - Whether the record is addressable from this exact local principal/scope.
 */
function isAddressableLocalOwner(ownership, configuration) {
  return (
    ownership.scopeId ===
      getLocalServiceSessionScopeId({
        sessionRoot: configuration.sessionPath,
      }) && ownership.principalId === getLocalServiceSessionPrincipalId()
  );
}

/**
 * @param {unknown} error - Local command transport error.
 * @returns {'owner-moved'|'owner-unreachable'|'auth-failed'|'request-unavailable'} - Safe caller-facing category.
 */
function classifyOwnerCommandError(error) {
  const candidate =
    error && typeof error === 'object'
      ? /** @type {{code?: unknown}} */ (error)
      : undefined;
  const code = typeof candidate?.code === 'string' ? candidate.code : '';
  if (code.includes('auth')) return OwnerCancellationOutcome.AUTH_FAILED;
  if (code.includes('stale') || code.includes('moved')) {
    return OwnerCancellationOutcome.OWNER_MOVED;
  }
  if (
    code.includes('malformed') ||
    code.includes('response') ||
    code.includes('rejected') ||
    code.includes('timeout')
  ) {
    return OwnerCancellationOutcome.REQUEST_UNAVAILABLE;
  }
  return OwnerCancellationOutcome.OWNER_UNREACHABLE;
}

/**
 * Convert the source-free workflow cancellation helper into the deliberately
 * smaller public owner-command result. A retained unstarted or uncertain
 * cancellation is durable without any physical delivery requirement.
 * @param {Record<string, any>} result - Trusted runtime cancellation result.
 * @param {string} requestId - Stable caller request identity.
 * @returns {ReturnType<typeof createCancellationOperatorResponse>} - Redacted public result.
 */
function createWorkflowCancellationOperatorResponse(result, requestId) {
  const delivery =
    result.outcome === OwnerCancellationOutcome.OWNER_NOT_READY
      ? 'not-delivered'
      : result.outcome === OwnerCancellationOutcome.CANCELLATION_REQUESTED
        ? result.signalDelivered === true
          ? 'started'
          : result.cancellationDeliveryRequired === true
            ? 'not-delivered'
            : 'not-required'
        : 'not-required';
  const activation = result.invocation
    ? undefined
    : result.timer
      ? { kind: 'timer', status: result.timer.status }
      : result.signalWait
        ? { kind: 'signal', status: result.signalWait.status }
        : undefined;
  return createCancellationOperatorResponse({
    runId: result.run.runId,
    requestId,
    outcome: result.outcome,
    delivery,
    runStatus: result.run.status,
    ...(result.invocation
      ? { invocationStatus: result.invocation.status }
      : {}),
    ...(activation
      ? {
          activationKind: activation.kind,
          activationStatus: activation.status,
        }
      : {}),
  });
}

/**
 * Persist workflow cancellation under a short-lived owner after a read-only
 * preflight observed no routable owner. Application scope and trigger kind
 * are checked again inside the mutation fence.
 * @param {{preflight: Record<string, any>, requestId: string, expectedAppId?: string, configuration: ReturnType<typeof resolveExecutionLedgerStoreConfiguration>}} options - Offline workflow request.
 * @returns {Promise<ReturnType<typeof createCancellationOperatorResponse> | null>} - Redacted direct result or null if the run disappeared.
 */
async function cancelWorkflowWithoutResident(options) {
  const result = await withExecutionLedger(
    async (ledger, context) => {
      const current = await ledger.rebuildRun(options.preflight.run.runId);
      if (!current) return null;
      assertExpectedApp(current, options.expectedAppId);
      if (
        current.run.appId !== options.preflight.run.appId ||
        current.run.trigger?.kind !== 'workflow'
      ) {
        throw new Error(
          'Workflow cancellation authority changed before local ownership was acquired.',
        );
      }
      return await withDirectOperatorMutationAuthority({
        appId: current.run.appId,
        ledger,
        context,
        handler: async (boundLedger) =>
          await requestWorkflowLedgerRunCancellation({
            ledger: boundLedger,
            runId: current.run.runId,
            requestId: options.requestId,
            actor: {
              kind: 'local-owner-command',
              id: current.run.appId,
            },
          }),
      });
    },
    { configuration: options.configuration },
  );
  return result
    ? createWorkflowCancellationOperatorResponse(result, options.requestId)
    : null;
}

/**
 * Reread the run once after a cancellation whose result was lost. Only the
 * exact retained request establishes acceptance; any other, missing, or
 * unreadable state proves nothing.
 * @param {Record<string, any>} preflight - Verified run read before the request.
 * @param {string} requestId - Stable cancellation request identity.
 * @param {ReturnType<typeof resolveExecutionLedgerStoreConfiguration>} configuration - Immutable storage routing.
 * @returns {Promise<ReturnType<typeof createCancellationOperatorResponse> | null>} - Durable acceptance, or null when unproven.
 */
async function readRetainedCancellationResponse(
  preflight,
  requestId,
  configuration,
) {
  const current = await inspectExecutionLedgerRun({
    runId: preflight.run.runId,
    expectedAppId: preflight.run.appId,
    configuration,
  }).catch(() => null);
  if (current?.run.cancellationRequest?.requestId !== requestId) return null;
  return createCancellationOperatorResponse({
    runId: current.run.runId,
    requestId,
    outcome: OwnerCancellationOutcome.CANCELLATION_REQUESTED,
    delivery: classifyNonDeliverableCancellation(current)
      ? 'not-required'
      : 'unconfirmed',
    runStatus: current.run.status,
    invocationStatus: getCancellationInvocation(current)?.status,
    ...cancellationActivationResponseFields(current),
  });
}

/**
 * Ask the current same-principal LMDB owner to persist and, when applicable,
 * deliver cancellation. Manual runs retain their active-owner-only contract.
 * Workflow runs may instead acquire a short-lived owner when no resident is
 * present, because run-level cancellation does not require active user code.
 * @param {{runId: string, requestId: string, expectedAppId?: string, timeoutMs?: number, configuration?: ReturnType<typeof resolveExecutionLedgerStoreConfiguration>}} options - Exact cancellation request.
 * @returns {Promise<ReturnType<typeof createCancellationOperatorResponse> | null>} - Safe owner response or null when the run does not exist.
 */
export async function cancelExecutionLedgerRun(options) {
  const configuration =
    options.configuration || resolveExecutionLedgerStoreConfiguration();
  const requestId = resolveCancellationRequestId(options.requestId);
  if (configuration.adapterName !== 'lmdb') {
    throw new Error(
      `External cancellation requires the LMDB local-owner protocol; '${configuration.adapterName}' has no current-owner command contract.`,
    );
  }

  const preflight = await inspectExecutionLedgerRun({
    runId: options.runId,
    expectedAppId: options.expectedAppId,
    configuration,
  });
  if (!preflight) return null;

  // A managed-effect successor has no manual host and its dedicated lifecycle
  // intentionally has no cancellation transition. Do not look up or contact a
  // manual owner for it: an unrelated active manual run must never influence
  // the response for this framework-owned target.
  if (preflight.run.trigger?.kind === 'effect-successor') {
    throw new Error(
      'Cancellation is not supported for a managed-effect successor; reconcile its destination instead.',
    );
  }
  const isWorkflow = preflight.run.trigger?.kind === 'workflow';

  const nonDeliverable = classifyNonDeliverableCancellation(preflight);
  if (nonDeliverable) {
    return createNonDeliverableCancellationResponse(
      preflight,
      requestId,
      nonDeliverable,
    );
  }

  let owner = await readLocalActivityOwner({
    appId: preflight.run.appId,
    configuration,
  });
  if (isWorkflow && !owner) {
    try {
      return await cancelWorkflowWithoutResident({
        preflight,
        requestId,
        expectedAppId: options.expectedAppId,
        configuration,
      });
    } catch (error) {
      // Cover the inverse routing race: a resident may acquire ownership after
      // the read-only lookup but before the short-lived owner claim. Re-read
      // once and route only to that newly current resident.
      owner = await readLocalActivityOwner({
        appId: preflight.run.appId,
        configuration,
      });
      if (owner?.ownership.ownerKind !== LedgerServiceOwnerKind.RESIDENT) {
        // The short-lived owner can commit the request and then fail to
        // release. Without a resident to ask, reread before denying delivery.
        const retained = await readRetainedCancellationResponse(
          preflight,
          requestId,
          configuration,
        );
        if (retained) return retained;
      }
      if (!owner) {
        return createCancellationOperatorResponse({
          runId: preflight.run.runId,
          requestId,
          outcome: classifyOwnerCommandError(error),
          delivery: 'not-delivered',
          runStatus: preflight.run.status,
          invocationStatus: getCancellationInvocation(preflight)?.status,
          ...cancellationActivationResponseFields(preflight),
        });
      }
    }
  }
  if (!owner) {
    return createCancellationOperatorResponse({
      runId: preflight.run.runId,
      requestId,
      outcome: OwnerCancellationOutcome.OWNER_UNREACHABLE,
      delivery: 'not-delivered',
      runStatus: preflight.run.status,
      invocationStatus: getCancellationInvocation(preflight)?.status,
      ...cancellationActivationResponseFields(preflight),
    });
  }
  if (
    isWorkflow &&
    owner.ownership.ownerKind !== LedgerServiceOwnerKind.RESIDENT
  ) {
    return createCancellationOperatorResponse({
      runId: preflight.run.runId,
      requestId,
      outcome: OwnerCancellationOutcome.OWNER_NOT_READY,
      delivery: 'not-delivered',
      runStatus: preflight.run.status,
      invocationStatus: getCancellationInvocation(preflight)?.status,
      ...cancellationActivationResponseFields(preflight),
    });
  }
  if (!isAddressableLocalOwner(owner.ownership, configuration)) {
    return createCancellationOperatorResponse({
      runId: preflight.run.runId,
      requestId,
      outcome: OwnerCancellationOutcome.OWNER_MOVED,
      delivery: 'not-delivered',
      runStatus: preflight.run.status,
      invocationStatus: getCancellationInvocation(preflight)?.status,
      ...cancellationActivationResponseFields(preflight),
    });
  }

  try {
    const response = await sendLocalOwnerCommand({
      serviceId: owner.serviceId,
      sessionId: owner.ownership.sessionId,
      sessionRoot: configuration.sessionPath,
      requestId,
      command: EXECUTION_LEDGER_CANCEL_OWNER_COMMAND,
      request: { runId: preflight.run.runId },
      ...(options.timeoutMs === undefined
        ? {}
        : { timeoutMs: options.timeoutMs }),
    });
    if (!response || typeof response !== 'object' || Array.isArray(response)) {
      throw Object.assign(
        new Error('Local owner returned no cancellation response.'),
        {
          code: 'local-owner-command-response',
        },
      );
    }
    const candidate = /** @type {Record<string, unknown>} */ (response);
    if (
      typeof candidate.outcome !== 'string' ||
      !OWNER_CANCELLATION_OUTCOMES.has(
        /** @type {OwnerCancellationOutcomeValue} */ (candidate.outcome),
      ) ||
      typeof candidate.delivery !== 'string' ||
      !OWNER_CANCELLATION_DELIVERIES.has(
        /** @type {OwnerCancellationDelivery} */ (candidate.delivery),
      )
    ) {
      throw Object.assign(
        new Error('Local owner returned an invalid cancellation response.'),
        { code: 'local-owner-command-response' },
      );
    }
    const outcome = /** @type {OwnerCancellationOutcomeValue} */ (
      candidate.outcome
    );
    const delivery = /** @type {OwnerCancellationDelivery} */ (
      candidate.delivery
    );
    if (!isSupportedOwnerCancellationResult(outcome, delivery)) {
      throw Object.assign(
        new Error('Local owner returned an unsupported cancellation result.'),
        { code: 'local-owner-command-response' },
      );
    }
    const ownerStatuses = getAcceptedOwnerStatuses(candidate, outcome);
    return createCancellationOperatorResponse({
      runId: preflight.run.runId,
      requestId,
      outcome,
      delivery,
      // A wait may have advanced to an activity (or vice versa) since
      // preflight. Never mix statuses from two different activations.
      ...(ownerStatuses ?? {
        runStatus: preflight.run.status,
        invocationStatus: getCancellationInvocation(preflight)?.status,
        ...cancellationActivationResponseFields(preflight),
      }),
    });
  } catch (error) {
    // The handler can outlive the socket, or fail after committing. Do not
    // send again, acquire authority, or infer a physical signal from intent.
    // Only the exact retained request can establish durable acceptance here.
    const ambiguous =
      error instanceof LocalOwnerCommandError
        ? error.deliveryUnconfirmed
        : error instanceof Error &&
          'code' in error &&
          error.code === 'local-owner-command-response';
    if (ambiguous) {
      const retained = await readRetainedCancellationResponse(
        preflight,
        requestId,
        configuration,
      );
      if (retained) return retained;
    }
    return createCancellationOperatorResponse({
      runId: preflight.run.runId,
      requestId,
      outcome: classifyOwnerCommandError(error),
      delivery: ambiguous ? 'unconfirmed' : 'not-delivered',
      runStatus: preflight.run.status,
      invocationStatus: getCancellationInvocation(preflight)?.status,
      ...cancellationActivationResponseFields(preflight),
    });
  }
}

/** @typedef {ReturnType<typeof createCancellationOperatorResponse>} CancellationResponse */

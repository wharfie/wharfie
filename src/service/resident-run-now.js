import { CoordinatorQuiescenceBarrierClosedError } from '../../lib/db/tables/coordinator-quiescence-barrier.js';
import { LocalApplicationAdmissionClosedError } from '../../lib/db/tables/local-application-activation.js';
import { readRunNowRequest } from '../../lib/db/tables/schedule-run-now.js';
import {
  RunStatus,
  hasSameCanonicalJson,
} from '../../lib/ledger/execution-ledger-contract.js';
import {
  assertRunNowId,
  createRunNowRunId,
  isRunNowId,
} from '../../lib/ledger/run-now.js';

/**
 * @typedef {Readonly<Record<string, any>>} Snapshot
 * @typedef {import('../../lib/db/tables/execution-ledger.js').ExecutionLedgerStore} Ledger
 * @typedef {{db: import('../../lib/db/base.js').DBClient, tableName: string}} Store
 * @typedef {ReturnType<typeof import('../../lib/db/tables/schedule-control.js').createScheduleControl>} ScheduleControl
 * @typedef {'created'|'joined'|'replayed'|'refused'} RunNowOutcome
 * @typedef {'requires-coalesce'|'key-conflict'|'active-run-blocked'|'active-run-cancelling'|'admission-closed'|'schedule-not-ready'|'foreground-worker'|'busy'} RunNowRefusalReason
 * @typedef {{appId: string, revisionId: string, scheduleId: string, definitionId: string, requestId: string}} RunNowRequest
 * @typedef {Readonly<RunNowRequest & {schemaVersion: 1, outcome: RunNowOutcome, reason: RunNowRefusalReason | null, runId: string | null, status: string | null, origin: 'manual'|'calendar'|'login'|null, scheduledAt: number | null}>} RunNowDecisionReport
 */

export const RUN_NOW_COMMAND = 'schedule-run-now';

// A running step advances its run's version. Re-read and decide again rather
// than reporting that ordinary progress as a failure, but never spin.
const MAX_ADMISSION_ATTEMPTS = 8;

/** A definite decision that recorded nothing. */
export class RunNowRefusedError extends Error {
  /**
   * @param {RunNowRefusalReason} reason - Stable public reason.
   * @param {Snapshot} [run] - The run that caused it.
   */
  constructor(reason, run) {
    super(`Run-now refused: ${reason}`);
    this.name = 'RunNowRefusedError';
    this.reason = reason;
    this.run = run;
  }
}

/**
 * @param {string} status - Verified run status.
 * @returns {boolean} - Whether scheduling may move past this run.
 */
export function isSettledRun(status) {
  return (
    status === RunStatus.COMPLETED ||
    status === RunStatus.FAILED ||
    status === RunStatus.CANCELLED ||
    status === RunStatus.RETIRED_UNKNOWN
  );
}

/**
 * Only the sealed binding and the opaque request identity cross the socket.
 * The definition identity covers the revision, workflow plan, calendar,
 * policies and static input, so no input can be supplied or changed here.
 * @param {Snapshot} binding - Exact manifest schedule binding.
 * @param {string} requestId - Request identity.
 * @returns {RunNowRequest} - Wire request.
 */
export function createRunNowRequest(binding, requestId) {
  assertRunNowId(requestId);
  const { appId, revisionId, scheduleId, definitionId } = binding;
  return { appId, revisionId, scheduleId, definitionId, requestId };
}

/**
 * @param {RunNowRequest} request - Exact request.
 * @param {RunNowRefusalReason} reason - Stable public reason.
 * @param {Snapshot} [run] - The run that caused it.
 * @returns {RunNowDecisionReport} - Refusal that recorded nothing.
 */
export function refuseRunNow(request, reason, run) {
  return Object.freeze({
    schemaVersion: 1,
    ...request,
    outcome: 'refused',
    reason,
    runId: run?.runId ?? null,
    status: run?.status ?? null,
    origin: null,
    scheduledAt: null,
  });
}

/**
 * Read a run started outside the calendar for this exact binding. A run whose
 * trigger names a schedule occurrence, another plan or revision is not it.
 * @param {{getRun: Ledger['getRun']}} ledger - Execution ledger.
 * @param {Snapshot} binding - Exact manifest schedule binding.
 * @param {string} requestId - Request that created the run.
 * @returns {Promise<Record<string, any>>} - Verified run at its observed version.
 */
export async function readRunNowRun(ledger, binding, requestId) {
  const runId = createRunNowRunId(binding.appId, requestId);
  const run = await ledger.getRun(runId);
  if (
    !run ||
    run.runId !== runId ||
    run.appId !== binding.appId ||
    run.revisionId !== binding.revisionId ||
    run.trigger?.workflowId !== binding.workflowId ||
    run.trigger.planId !== binding.planId ||
    run.trigger.cause !== undefined
  ) {
    throw new Error(`Cannot verify run-now work: ${binding.scheduleId}`);
  }
  return run;
}

/**
 * Answer a request that was already decided, without any authority to change
 * it. Works for settled runs, while admission is paused and with no worker.
 * @param {{context: Store, ledger: Ledger, control: ScheduleControl, binding: Snapshot, request: RunNowRequest, outcome?: 'created'|'joined'}} options - Read dependencies. `outcome` labels a decision made just now.
 * @returns {Promise<RunNowDecisionReport | null>} - Retained decision, a key conflict, or null when unknown.
 */
export async function readRunNowDecision({
  context,
  ledger,
  control,
  binding,
  request,
  outcome,
}) {
  const { appId } = binding;
  const retained = await readRunNowRequest(context, appId, request.requestId);
  if (!retained) return null;
  if (retained.definitionId !== binding.definitionId) {
    const named = await ledger.getRun(retained.runId);
    if (
      !named ||
      named.runId !== retained.runId ||
      named.appId !== appId ||
      named.revisionId !== retained.revisionId ||
      named.trigger?.kind !== 'workflow' ||
      named.trigger.workflowId !== retained.workflowId ||
      (isRunNowId(retained.originId)
        ? named.trigger.cause !== undefined
        : named.trigger.cause?.occurrenceId !== retained.originId ||
          named.trigger.cause?.scheduleId !== retained.scheduleId ||
          named.trigger.cause?.definitionId !== retained.definitionId)
    ) {
      throw new Error('Cannot verify the run this key names.');
    }
    return refuseRunNow(request, 'key-conflict', named);
  }
  if (
    retained.scheduleId !== binding.scheduleId ||
    retained.revisionId !== binding.revisionId ||
    retained.workflowId !== binding.workflowId
  ) {
    throw new Error(`Cannot verify run-now request: ${binding.scheduleId}`);
  }
  let run;
  let cause;
  if (isRunNowId(retained.originId)) {
    if (retained.decision === 'joined') {
      const origin = await readRunNowRequest(context, appId, retained.originId);
      if (
        !origin ||
        origin.decision !== 'created' ||
        origin.originId !== retained.originId ||
        origin.scheduleId !== binding.scheduleId ||
        origin.revisionId !== binding.revisionId ||
        origin.definitionId !== binding.definitionId ||
        origin.workflowId !== binding.workflowId
      ) {
        throw new Error(`Cannot verify joined work: ${binding.scheduleId}`);
      }
    }
    run = await readRunNowRun(ledger, binding, retained.originId);
  } else {
    const occurrence = await control.getOccurrence({
      occurrenceId: retained.originId,
    });
    run = occurrence && (await ledger.getRun(occurrence.runId));
    if (
      !occurrence ||
      !run ||
      occurrence.runNowId ||
      occurrence.definitionId !== binding.definitionId ||
      occurrence.runId !== retained.runId ||
      run.runId !== retained.runId ||
      run.appId !== binding.appId ||
      run.revisionId !== binding.revisionId ||
      run.trigger?.workflowId !== binding.workflowId ||
      run.trigger?.planId !== binding.planId ||
      !hasSameCanonicalJson(run.trigger?.cause ?? null, occurrence.cause)
    ) {
      throw new Error(`Cannot verify joined work: ${binding.scheduleId}`);
    }
    cause = occurrence.cause;
  }
  return Object.freeze({
    schemaVersion: 1,
    ...request,
    outcome: outcome ?? 'replayed',
    reason: null,
    runId: run.runId,
    status: run.status,
    origin: !cause ? 'manual' : cause.loginMode ? 'login' : 'calendar',
    scheduledAt: cause?.scheduledAt ?? null,
  });
}

/**
 * @param {unknown} error - Failed admission.
 * @returns {boolean} - Whether exact durable state moved underneath it.
 */
function isAdmissionRace(error) {
  return (
    error instanceof Error &&
    (error.name === 'ConditionalCheckFailedException' ||
      error.name === 'ExecutionLedgerConflictError')
  );
}

/**
 * Decide one request. The retained record is read before each attempt and
 * after any failure, because a transaction can commit even though its reply
 * is lost. An error that leaves no record is reported as unconfirmed by the
 * transport; the same key is then always safe to repeat.
 * @param {{context: Store, ledger: Ledger, control: ScheduleControl, binding: Snapshot, request: RunNowRequest, admit: () => Promise<void>}} options - Owner-scoped decision.
 * @returns {Promise<RunNowDecisionReport>} - Durable decision or definite refusal.
 */
export async function resolveRunNow(options) {
  const { admit, ...evidence } = options;
  const { request, binding } = evidence;
  // Independent admissions have no single active run that could be joined.
  if (binding.scheduleDefinition.overlap !== 'coalesce') {
    return refuseRunNow(request, 'requires-coalesce');
  }
  if (
    !hasSameCanonicalJson(
      request,
      createRunNowRequest(binding, request.requestId),
    )
  ) {
    throw new Error('Run-now request does not match the resident schedule.');
  }
  const replay = await readRunNowDecision(evidence);
  if (replay) return replay;
  for (let attempt = 0; attempt < MAX_ADMISSION_ATTEMPTS; attempt += 1) {
    /** @type {unknown} */
    let failure;
    try {
      // Each attempt decides from freshly verified state.
      // eslint-disable-next-line no-await-in-loop
      await admit();
    } catch (error) {
      failure = error;
    }
    // eslint-disable-next-line no-await-in-loop
    const retained = await readRunNowRequest(
      evidence.context,
      binding.appId,
      request.requestId,
    );
    if (retained) {
      // eslint-disable-next-line no-await-in-loop
      const decision = await readRunNowDecision({
        ...evidence,
        outcome: retained.decision,
      });
      if (decision) return decision;
    }
    if (failure instanceof RunNowRefusedError) {
      return refuseRunNow(request, failure.reason, failure.run);
    }
    if (
      failure instanceof CoordinatorQuiescenceBarrierClosedError ||
      failure instanceof LocalApplicationAdmissionClosedError
    ) {
      return refuseRunNow(request, 'admission-closed');
    }
    if (failure !== undefined && !isAdmissionRace(failure)) throw failure;
  }
  return refuseRunNow(request, 'busy');
}

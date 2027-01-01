import {
  AttemptStatus,
  EffectStatus,
  InvocationStatus,
  RunStatus,
} from '../ledger/execution-ledger.js';
import {
  ManualLedgerRecoveryAction,
  recoverManualLedgerActivity,
} from './manual-ledger-run.js';
import { recoverStoppedManagedEffects } from './managed-effect.js';

/**
 * @param {Record<string, any>} run - Current run projection.
 * @returns {boolean} - Whether this run has an immutable terminal outcome.
 */
export function isTerminalRun(run) {
  return ['COMPLETED', 'FAILED', 'CANCELLED'].includes(run.status);
}

const TERMINAL_INVOCATION_STATUSES = new Set([
  InvocationStatus.COMPLETED,
  InvocationStatus.FAILED,
  InvocationStatus.CANCELLED,
]);

const TERMINAL_ATTEMPT_STATUSES = new Set([
  AttemptStatus.COMPLETED,
  AttemptStatus.FAILED,
  AttemptStatus.CANCELLED,
  AttemptStatus.ABANDONED,
]);

/**
 * A different transition is authoritative only after a verified read proves
 * that this exact invocation and attempt can no longer own physical work.
 * Merely observing a new run version is insufficient: a still-RUNNING or
 * partially active set must surface the original recovery failure.
 * @param {Record<string, any>} view - Fresh verified run projection.
 * @param {{invocationId: string, attemptId: string, effects: Record<string, any>[]}} target - Original exact active set.
 * @returns {boolean} - Whether a different durable outcome is authoritative.
 */
function hasCompetingManagedEffectRecoveryAuthority(view, target) {
  const invocation = view.invocations.find(
    (/** @type {Record<string, any>} */ candidate) =>
      candidate.invocationId === target.invocationId,
  );
  const attempt = view.attempts.find(
    (/** @type {Record<string, any>} */ candidate) =>
      candidate.invocationId === target.invocationId &&
      candidate.attemptId === target.attemptId,
  );
  if (!invocation || !attempt) return false;

  const activeEffects = (view.effects || []).filter(
    (/** @type {Record<string, any>} */ effect) =>
      effect.invocationId === target.invocationId &&
      effect.requestedBy?.attemptId === target.attemptId &&
      [EffectStatus.PENDING, EffectStatus.STARTED].includes(effect.status),
  );
  if (activeEffects.length !== 0) return false;

  const blockedAuthority =
    view.run.status === RunStatus.BLOCKED &&
    invocation.status === InvocationStatus.UNCERTAIN &&
    attempt.status === AttemptStatus.ABANDONED &&
    invocation.generation === attempt.generation;
  const terminalAuthority =
    isTerminalRun(view.run) &&
    TERMINAL_INVOCATION_STATUSES.has(invocation.status) &&
    TERMINAL_ATTEMPT_STATUSES.has(attempt.status) &&
    invocation.generation === attempt.generation;
  return blockedAuthority || terminalAuthority;
}

/**
 * Keep competing authority handling at the operator boundary. The managed
 * effect helper may attribute a thrown write only to its own exact retained
 * transition; if a different transition won, this wrapper performs a fresh
 * verified read and returns the existing generic no-change result only for an
 * authoritative blocked or terminal state.
 *
 * This internal operator seam isolates the authority decision from store and
 * catalog plumbing; packaged command construction calls it only under held
 * local mutation ownership.
 * @param {{ledger: import('../ledger/execution-ledger.js').ExecutionLedgerStore, runId: string, target: {invocationId: string, attemptId: string, attempt: Record<string, any>, effects: Record<string, any>[]}, recoverOutcome?: (input: {destinationEffectId: string, destination: Record<string, any>, identity: {runId: string, invocationId: string, effectId: string}, request: Record<string, any>}) => Promise<unknown>|unknown, actor: {kind: string, id: string}}} options - Exact operator recovery inputs.
 * @returns {Promise<Record<string, any>>} - Plural recovery or retained generic authority.
 */
export async function recoverStoppedManagedEffectsAtOperatorBoundary(options) {
  try {
    const managedEffects = await recoverStoppedManagedEffects({
      ledger: options.ledger,
      runId: options.runId,
      invocationId: options.target.invocationId,
      ...(options.recoverOutcome
        ? { recoverOutcome: options.recoverOutcome }
        : {}),
      expectedAttempt: options.target.attempt,
      expectedEffects: options.target.effects,
      actor: options.actor,
    });
    return {
      found: true,
      mayExecute: false,
      ...managedEffects,
    };
  } catch (recoveryError) {
    let authority;
    try {
      authority = await options.ledger.rebuildRun(options.runId);
    } catch (readError) {
      throw new AggregateError(
        [recoveryError, readError],
        `Managed-effect recovery lost authority and the verified readback failed for run ${options.runId}.`,
      );
    }
    if (
      !authority ||
      !hasCompetingManagedEffectRecoveryAuthority(authority, options.target)
    ) {
      throw recoveryError;
    }

    let retained;
    try {
      retained = await recoverManualLedgerActivity({
        ledger: options.ledger,
        runId: options.runId,
        invocationId: options.target.invocationId,
        actor: options.actor,
      });
    } catch (readError) {
      throw new AggregateError(
        [recoveryError, readError],
        `Managed-effect recovery lost to authoritative state, but its generic readback failed for run ${options.runId}.`,
      );
    }
    if (
      retained.found !== true ||
      retained.mayExecute !== false ||
      retained.action !== ManualLedgerRecoveryAction.NONE ||
      retained.changed !== false
    ) {
      throw new AggregateError(
        [
          recoveryError,
          new Error(
            'Competing managed-effect authority did not remain a generic no-change outcome.',
          ),
        ],
        `Managed-effect recovery authority changed again for run ${options.runId}.`,
      );
    }
    return retained;
  }
}

import { validateActivityProtocolComponentFrame } from '../../contracts/activity-protocol.js';
import { cloneBoundedJsonObject } from '../../contracts/json-value.js';
import { assertLogicalId } from '../../contracts/logical-id.js';
import {
  EXECUTION_LEDGER_MAX_INLINE_PAYLOAD_BYTES,
  EffectStatus,
  ExecutionLedgerProjectionError,
  InvocationStatus,
  RunStatus,
  assertExactKeys,
  assertOpaqueId,
  deepFreezeJson,
  hasSameCanonicalJson,
} from '../records/execution-ledger-contract.js';
import { EXECUTION_LEDGER_RUN_OUTPUT_MAX_BYTES } from '../records/run-output.js';
import { WorkflowCursorDisposition } from '../records/workflow-execution-contract.js';
import {
  createLedgerPayloadReader,
  readWorkflowCursorOutputs,
} from './payloads.js';
import {
  TERMINAL_RUN_STATUSES,
  TERMINAL_TYPES,
  attemptMapKey,
  createTerminalSummary,
} from './snapshots.js';

const WORKFLOW_SUCCESSOR_ERRORS = new Map([
  [
    WorkflowCursorDisposition.ACTIVITY_SUCCESSOR_FAILED,
    {
      code: 'workflow-activity-successor-failed',
      name: 'WorkflowActivitySuccessorError',
    },
  ],
  [
    WorkflowCursorDisposition.TIMER_SUCCESSOR_FAILED,
    {
      code: 'workflow-timer-successor-failed',
      name: 'WorkflowTimerSuccessorError',
    },
  ],
  [
    WorkflowCursorDisposition.SIGNAL_SUCCESSOR_FAILED,
    {
      code: 'workflow-signal-successor-failed',
      name: 'WorkflowSignalSuccessorError',
    },
  ],
]);

const EFFECT_NOT_APPLIED_RUN_OUTPUT_ERROR = Object.freeze({
  code: 'managed-effect-not-applied',
  name: 'ManagedEffectNotAppliedError',
  message: 'The managed effect was verified as not applied.',
  details: {},
});

/**
 * Strip Activity Protocol transport correlation from one already-reverified
 * terminal. The durable output surface retains only the logical type and
 * application value.
 * @param {unknown} value - Candidate persisted terminal frame.
 * @param {Record<string, any>} summary - Exact retained terminal summary.
 * @param {string} runId - Run identity for safe projection diagnostics.
 * @returns {{type: string, result?: any, error?: Record<string, any>}} - Sensitive logical terminal.
 */
function projectRunOutputActivityTerminal(value, summary, runId) {
  let terminal;
  try {
    terminal = validateActivityProtocolComponentFrame(
      value,
      'execution-ledger run output terminal',
    );
  } catch {
    throw new ExecutionLedgerProjectionError(
      runId,
      'terminal evidence is unavailable or invalid',
    );
  }
  if (
    !TERMINAL_TYPES.has(terminal.type) ||
    !hasSameCanonicalJson(createTerminalSummary(terminal), summary)
  ) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'terminal evidence does not match its retained summary',
    );
  }
  return terminal.type === 'completed'
    ? { type: terminal.type, result: terminal.result }
    : { type: terminal.type, error: terminal.error };
}

/**
 * Resolve the immutable Activity Protocol evidence behind one terminal
 * invocation. Normally the terminal attempt owns the reference; an uncertain
 * attempt reconciliation retains it only in the exact terminal event.
 * @param {Record<string, any>} state - Fully verified folded run.
 * @param {Record<string, any>} invocation - Exact terminal invocation.
 * @param {ReturnType<typeof createLedgerPayloadReader>} payloadReader - Fresh immutable reader.
 * @returns {Promise<{type: string, result?: any, error?: Record<string, any>}>} - Sensitive logical terminal.
 */
export async function readRunOutputActivityTerminal(
  state,
  invocation,
  payloadReader,
) {
  const summary = invocation.terminal;
  if (!summary) {
    throw new ExecutionLedgerProjectionError(
      state.run.runId,
      'terminal invocation lacks a terminal summary',
    );
  }
  const attempt = state.attempts.get(
    attemptMapKey(invocation.invocationId, summary.attemptId),
  );
  if (!attempt) {
    throw new ExecutionLedgerProjectionError(
      state.run.runId,
      'terminal invocation attempt is unavailable',
    );
  }
  let evidenceRef = attempt.evidenceRef;
  if (!evidenceRef) {
    const matches = state.events.filter(
      (/** @type {Record<string, any>} */ event) => {
        if (
          event.type !== 'uncertain-attempt-reconciled' &&
          event.type !== 'workflow-activity-uncertainty-reconciled'
        ) {
          return false;
        }
        const reconciliation = event.payload?.reconciliation;
        return (
          reconciliation?.invocationId === invocation.invocationId &&
          reconciliation?.attemptId === summary.attemptId &&
          hasSameCanonicalJson(reconciliation.terminal, summary)
        );
      },
    );
    if (matches.length !== 1) {
      throw new ExecutionLedgerProjectionError(
        state.run.runId,
        'terminal reconciliation evidence is unavailable',
      );
    }
    evidenceRef = matches[0].payload.reconciliation.evidenceRef;
  }
  const evidence = await payloadReader.readEvidence(evidenceRef);
  return projectRunOutputActivityTerminal(
    evidence.terminal,
    summary,
    state.run.runId,
  );
}

/**
 * Resolve one effect-successor aggregate directly from the exact verified
 * destination outcome. Reconciled NOT_APPLIED is a framework failure without
 * an application result, so it receives one fixed structured error.
 * @param {Record<string, any>} state - Fully verified folded run.
 * @param {ReturnType<typeof createLedgerPayloadReader>} payloadReader - Fresh immutable reader.
 * @returns {Promise<{type: string, result?: any, error?: Record<string, any>}>} - Sensitive logical terminal.
 */
async function readRunOutputEffectTerminal(state, payloadReader) {
  const effects = [...state.effects.values()];
  if (effects.length !== 1) {
    throw new ExecutionLedgerProjectionError(
      state.run.runId,
      'effect-successor terminal does not retain one exact effect',
    );
  }
  const [effect] = effects;
  if (
    [EffectStatus.COMPLETED, EffectStatus.FAILED].includes(effect.status) &&
    effect.outcomeRef
  ) {
    const outcome = await payloadReader.readManagedEffectOutcome(
      effect.outcomeRef,
    );
    if (
      (state.run.status === RunStatus.COMPLETED &&
        (effect.status !== EffectStatus.COMPLETED || outcome.ok !== true)) ||
      (state.run.status === RunStatus.FAILED &&
        (effect.status !== EffectStatus.FAILED || outcome.ok !== false))
    ) {
      throw new ExecutionLedgerProjectionError(
        state.run.runId,
        'effect-successor outcome does not match aggregate status',
      );
    }
    return outcome.ok
      ? { type: 'completed', result: outcome.result }
      : { type: 'failed', error: outcome.error };
  }
  if (
    state.run.status === RunStatus.FAILED &&
    effect.status === EffectStatus.NOT_APPLIED &&
    !effect.outcomeRef
  ) {
    return {
      type: 'failed',
      error: EFFECT_NOT_APPLIED_RUN_OUTPUT_ERROR,
    };
  }
  throw new ExecutionLedgerProjectionError(
    state.run.runId,
    'effect-successor terminal outcome is unavailable',
  );
}

/**
 * Resolve one terminal aggregate without exposing evidence references or
 * internal reconciliation state.
 * @param {Record<string, any>} state - Fully verified folded run.
 * @param {Array<{binding: Record<string, any>, payload: Record<string, any>}>} outputs - Verified workflow output prefix.
 * @param {ReturnType<typeof createLedgerPayloadReader>} payloadReader - Fresh immutable reader.
 * @returns {Promise<{type: string, result?: any, error?: Record<string, any>} | null>} - Nullable aggregate terminal.
 */
async function readVerifiedRunOutputTerminal(state, outputs, payloadReader) {
  if (!TERMINAL_RUN_STATUSES.has(state.run.status)) return null;
  if (state.run.status === RunStatus.CANCELLED) {
    if (!state.run.cancellationRequest?.reason) {
      throw new ExecutionLedgerProjectionError(
        state.run.runId,
        'cancelled run lacks its structured cancellation reason',
      );
    }
    return {
      type: 'cancelled',
      error: state.run.cancellationRequest.reason,
    };
  }
  if (state.run.trigger.kind === 'workflow') {
    if (state.run.status === RunStatus.COMPLETED) {
      const finalOutput = outputs.at(-1);
      if (!finalOutput) {
        throw new ExecutionLedgerProjectionError(
          state.run.runId,
          'completed workflow lacks its final output',
        );
      }
      return { type: 'completed', result: finalOutput.payload.value };
    }
    const cursor = state.workflowCursor;
    const successorError = WORKFLOW_SUCCESSOR_ERRORS.get(cursor?.disposition);
    if (successorError) {
      // The fold re-derived this failure from the immutable plan and values.
      // The predecessor succeeded; no successor attempt ever existed.
      const plan = await payloadReader.readWorkflowPlan(cursor.planRef);
      const successor = plan.definition.steps[cursor.stepIndex + 1];
      return {
        type: 'failed',
        error: {
          ...successorError,
          message:
            successor.kind === 'activity'
              ? 'The activity input and caller metadata exceed the workflow request byte limit.'
              : 'The next timer due time exceeds the safe integer limit.',
          details: { stepId: successor.id },
        },
      };
    }
    const invocationId = state.workflowCursor?.invocationId;
    const invocation = invocationId
      ? state.invocations.get(invocationId)
      : undefined;
    if (
      !invocation ||
      invocation.status !== InvocationStatus.FAILED ||
      !invocation.terminal
    ) {
      throw new ExecutionLedgerProjectionError(
        state.run.runId,
        'failed workflow terminal invocation is unavailable',
      );
    }
    return await readRunOutputActivityTerminal(
      state,
      invocation,
      payloadReader,
    );
  }
  if (state.run.trigger.kind === 'effect-successor') {
    return await readRunOutputEffectTerminal(state, payloadReader);
  }
  const invocations = [...state.invocations.values()];
  if (invocations.length !== 1) {
    throw new ExecutionLedgerProjectionError(
      state.run.runId,
      'manual run does not retain one exact invocation',
    );
  }
  const [invocation] = invocations;
  const expectedStatus =
    state.run.status === RunStatus.COMPLETED
      ? InvocationStatus.COMPLETED
      : InvocationStatus.FAILED;
  if (invocation.status !== expectedStatus || !invocation.terminal) {
    throw new ExecutionLedgerProjectionError(
      state.run.runId,
      'manual terminal invocation does not match aggregate status',
    );
  }
  return await readRunOutputActivityTerminal(state, invocation, payloadReader);
}

/**
 * @typedef {{
 *   payloadStore: Parameters<typeof import('./payloads.js').createLedgerPayloadReader>[0],
 * } &
 * Pick<ReturnType<typeof import('./history.js').bindHistory>, 'hasRunProjectionAppScope' | 'readVerifiedRun'>} OutputCapabilities
 */

// Read bounded logical output from verified history.
export const bindOutput = (
  /** @type {OutputCapabilities} */ {
    hasRunProjectionAppScope,
    readVerifiedRun,
    payloadStore,
  },
) => {
  /**
   * Rebuild and rehash one exact app-scoped run, then return only its
   * sensitive logical values and polling state. No payload reference,
   * transcript, evidence, fence, actor, or storage identity crosses this
   * boundary.
   * @param {{appId: string, runId: string}} options - Exact app/run scope.
   * @returns {Promise<Readonly<{scope: Readonly<{appId: string, revisionId: string, runId: string}>, snapshot: Readonly<{runKind: string, status: string, version: number, lastSequence: number}>, outputs: Readonly<Array<Readonly<{stepId: string, stepIndex: number, value: any}>>>, terminal: Readonly<{type: string, result?: any, error?: Record<string, any>}> | null}> | null>} - Verified bounded value snapshot or missing scope.
   */
  async function readRunOutput(options) {
    const value = cloneBoundedJsonObject(
      options,
      EXECUTION_LEDGER_MAX_INLINE_PAYLOAD_BYTES,
      'readRunOutput',
    );
    assertExactKeys(value, ['appId', 'runId'], 'readRunOutput');
    assertLogicalId(value.appId, 'readRunOutput.appId');
    const runId = assertOpaqueId(value.runId, 'readRunOutput.runId');
    if (!(await hasRunProjectionAppScope(runId, value.appId))) return null;
    const state = await readVerifiedRun(runId);
    if (!state || state.run.appId !== value.appId) return null;

    const payloadReader = createLedgerPayloadReader(payloadStore, runId);
    const resolvedOutputs = state.workflowCursor
      ? await readWorkflowCursorOutputs(state.workflowCursor, payloadReader)
      : [];
    if (
      (state.run.trigger.kind === 'workflow') !==
      Boolean(state.workflowCursor)
    ) {
      throw new ExecutionLedgerProjectionError(
        runId,
        'run output workflow scope is inconsistent',
      );
    }
    const outputs = resolvedOutputs.map(({ binding, payload }) => ({
      stepId: binding.stepId,
      stepIndex: binding.stepIndex,
      value: payload.value,
    }));
    const terminal = await readVerifiedRunOutputTerminal(
      state,
      resolvedOutputs,
      payloadReader,
    );
    const snapshot = cloneBoundedJsonObject(
      {
        scope: {
          appId: state.run.appId,
          revisionId: state.run.revisionId,
          runId: state.run.runId,
        },
        snapshot: {
          runKind: state.run.trigger.kind,
          status: state.run.status,
          version: state.run.version,
          lastSequence: state.run.lastSequence,
        },
        outputs,
        terminal,
      },
      EXECUTION_LEDGER_RUN_OUTPUT_MAX_BYTES,
      'execution-ledger run output',
    );
    return deepFreezeJson(snapshot);
  }

  return { readRunOutput };
};

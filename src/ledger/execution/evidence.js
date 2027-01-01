import {
  ACTIVITY_PROTOCOL_NAME,
  ACTIVITY_PROTOCOL_VERSION,
  ActivityProtocolTranscriptValidator,
  validateActivityProtocolComponentFrame,
  validateActivityProtocolHostFrame,
} from '../../contracts/activity-protocol.js';
import { createCanonicalJsonSha256Id } from '../../contracts/content-id.js';
import {
  assertWellFormedJsonText,
  cloneBoundedJsonObject,
} from '../../contracts/json-value.js';
import {
  AttemptStatus,
  EXECUTION_LEDGER_MAX_EVIDENCE_FRAMES,
  EXECUTION_LEDGER_MAX_REFERENCED_PAYLOAD_BYTES,
  EffectStatus,
  ExecutionLedgerConflictError,
  ExecutionLedgerProjectionError,
  InvocationStatus,
  RunStatus,
  assertExactKeys,
  hasSameCanonicalJson,
  verifyManagedEffectOutcome,
} from '../records/execution-ledger-contract.js';
import {
  MANAGED_EFFECT_SUCCESSOR_ACTIVITY_ID,
  createManagedEffectSuccessorRequestDigest,
  normalizeManagedEffectSuccessorAuthorization,
} from '../records/managed-effect-successor-contract.js';
import {
  DEFAULT_PRE_START_EFFECT_CANCELLATION,
  SUPPORTED_MANUAL_TERMINAL_TYPES,
  SUPPORTED_WORKFLOW_ACTIVITY_TERMINAL_TYPES,
  TERMINAL_TYPES,
} from './snapshots.js';

/**
 * @param {Record<string, any>} attempt - Attempt whose fence is being validated.
 * @param {{coordinatorEpoch: number, fencingToken: string, generation: number}} input - Caller fence.
 * @param {string} runId - Run identity.
 * @returns {void}
 */
export function assertCurrentAttemptFence(attempt, input, runId) {
  if (
    attempt.coordinatorEpoch !== input.coordinatorEpoch ||
    attempt.fencingToken !== input.fencingToken ||
    attempt.generation !== input.generation
  ) {
    throw new ExecutionLedgerConflictError(runId, 'stale attempt fence');
  }
}

/**
 * @param {Record<string, any>} terminal - Validated terminal component frame.
 * @returns {{attempt: string, invocation: string, run: string}} - Ledger status mapping.
 */
export function statusesForTerminal(terminal) {
  if (terminal.type === 'completed') {
    return {
      attempt: AttemptStatus.COMPLETED,
      invocation: InvocationStatus.COMPLETED,
      run: RunStatus.COMPLETED,
    };
  }
  if (terminal.type === 'cancelled') {
    return {
      attempt: AttemptStatus.CANCELLED,
      invocation: InvocationStatus.CANCELLED,
      run: RunStatus.CANCELLED,
    };
  }
  return {
    attempt: AttemptStatus.FAILED,
    invocation: InvocationStatus.FAILED,
    run: RunStatus.FAILED,
  };
}

/**
 * @param {Record<string, any>} terminal - Validated Activity Protocol terminal.
 * @param {Record<string, any>} evidence - Fully verified attempt evidence.
 * @param {Record<string, any> | undefined} cancellationRequest - Prior durable cancellation authority.
 * @param {string} label - Human-readable boundary label.
 * @returns {void}
 */
export function assertSupportedManualTerminal(
  terminal,
  evidence,
  cancellationRequest,
  label,
) {
  if (!SUPPORTED_MANUAL_TERMINAL_TYPES.has(terminal.type)) {
    throw new TypeError(
      `${label}.type '${terminal.type}' requires a durable decision that this ledger slice does not implement.`,
    );
  }
  const cancelFrames = evidence.frames.filter(
    (/** @type {Record<string, any>} */ frame) => frame.type === 'cancel',
  );
  const hasAuthorizedCancelFrame =
    cancelFrames.length === 1 &&
    cancellationRequest &&
    cancelFrames[0].attemptId === terminal.attemptId &&
    hasSameCanonicalJson(cancelFrames[0].reason, cancellationRequest.reason);
  if (cancelFrames.length > 0 && !hasAuthorizedCancelFrame) {
    throw new TypeError(
      `${label} contains a host cancel frame without the exact prior durable cancellation request authority.`,
    );
  }
  if (
    terminal.type === 'protocol-failed' &&
    cancellationRequest &&
    cancelFrames.length > 0
  ) {
    throw new TypeError(
      `${label}.type 'protocol-failed' after cancellation does not prove that the begun handler stopped.`,
    );
  }
  if (terminal.type !== 'cancelled') return;
  if (!hasAuthorizedCancelFrame) {
    throw new TypeError(
      `${label}.type 'cancelled' requires a prior durable cancellation request with the exact accepted host cancel reason.`,
    );
  }
}

/**
 * Restrict workflow activity terminals to outcomes with implemented cursor
 * semantics and require an exact attempt-bound durable request for every host
 * cancel frame. A protocol failure after an authorized cancel remains
 * ambiguous and must enter the separate uncertainty transition.
 * @param {Record<string, any>} terminal - Verified Activity Protocol terminal.
 * @param {Record<string, any>} evidence - Fully verified attempt evidence.
 * @param {Record<string, any> | undefined} cancellationRequest - Exact request retained by the physical attempt before uncertainty.
 * @param {number} reportedBy - Original terminal or abandonment time, never a later replay or reconciliation observation.
 * @param {string} label - Human-readable boundary label.
 * @returns {void}
 */
export function assertSupportedWorkflowActivityTerminal(
  terminal,
  evidence,
  cancellationRequest,
  reportedBy,
  label,
) {
  if (!SUPPORTED_WORKFLOW_ACTIVITY_TERMINAL_TYPES.has(terminal.type)) {
    throw new TypeError(
      `${label}.terminal.type '${terminal.type}' requires a durable workflow decision that is not implemented.`,
    );
  }
  const cancelFrames = evidence.frames.filter(
    (/** @type {Record<string, any>} */ frame) => frame.type === 'cancel',
  );
  const hasAuthorizedCancelFrame =
    cancelFrames.length === 1 &&
    cancellationRequest &&
    cancelFrames[0].attemptId === terminal.attemptId &&
    hasSameCanonicalJson(cancelFrames[0].reason, cancellationRequest.reason);
  if (cancelFrames.length > 0 && !hasAuthorizedCancelFrame) {
    throw new TypeError(
      `${label} contains a host cancel frame, but workflow cancellation authority is not implemented.`,
    );
  }
  const deadline = evidence.start.deadlineUnixMs;
  if (terminal.type === 'deadline-exceeded') {
    if (deadline === undefined || reportedBy < deadline) {
      throw new TypeError(
        `${label} claims expiry before the durable deadline.`,
      );
    }
    if (cancelFrames.length > 0) {
      throw new TypeError(
        `${label} cannot replace host cancellation with expiry.`,
      );
    }
  }
  if (
    deadline !== undefined &&
    hasAuthorizedCancelFrame &&
    cancellationRequest.requestedAt >= deadline
  ) {
    throw new TypeError(
      `${label} cannot accept cancellation at or after the deadline.`,
    );
  }
  if (terminal.type === 'protocol-failed' && cancelFrames.length > 0) {
    throw new TypeError(
      `${label}.terminal.type 'protocol-failed' after cancellation does not prove that the begun handler stopped.`,
    );
  }
  if (terminal.type === 'cancelled' && !hasAuthorizedCancelFrame) {
    throw new TypeError(
      `${label}.terminal.type 'cancelled' requires the exact prior workflow cancellation request and accepted host cancel reason.`,
    );
  }
}

/**
 * @param {Record<string, any>} run - Current run projection.
 * @param {Record<string, any>} invocation - Current invocation projection.
 * @param {Record<string, any>} attempt - Current attempt projection.
 * @param {{readActivityRequest: (reference: unknown) => Promise<Record<string, any>>}} payloadReader - Verified immutable payload reader.
 * @returns {Promise<Readonly<Record<string, any>>>} - Exact host start frame bound by the ledger.
 */
export async function createLedgerAttemptStart(
  run,
  invocation,
  attempt,
  payloadReader,
) {
  const request = await payloadReader.readActivityRequest(
    invocation.requestRef,
  );
  return validateActivityProtocolHostFrame(
    {
      protocol: ACTIVITY_PROTOCOL_NAME,
      protocolVersion: ACTIVITY_PROTOCOL_VERSION,
      type: 'start',
      revisionId: run.revisionId,
      activityId: invocation.activityId,
      runId: run.runId,
      invocationId: invocation.invocationId,
      attemptId: attempt.attemptId,
      fencingToken: attempt.fencingToken,
      ...(attempt.deadlineUnixMs === undefined
        ? {}
        : { deadlineUnixMs: attempt.deadlineUnixMs }),
      input: request.input,
      caller: { metadata: request.callerMetadata },
    },
    'ledger activity attempt start',
  );
}

/**
 * Reject a known oversized frames array before deep-cloning evidence. This is
 * only a fast path: the strict bounded clone below remains the authority for
 * object shape, accessors, and byte accounting.
 * @param {unknown} value - Candidate evidence envelope.
 * @param {string} label - Human-readable boundary label.
 * @returns {void}
 */
function assertEvidenceFrameCountPreflight(value, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return;
  }
  const descriptor = Object.getOwnPropertyDescriptor(value, 'frames');
  if (
    descriptor &&
    'value' in descriptor &&
    Array.isArray(descriptor.value) &&
    descriptor.value.length > EXECUTION_LEDGER_MAX_EVIDENCE_FRAMES
  ) {
    throw new TypeError(
      `${label}.frames must contain no more than ${EXECUTION_LEDGER_MAX_EVIDENCE_FRAMES} frames.`,
    );
  }
}

/**
 * Validate the complete host-owned evidence before allowing any physical
 * attempt terminal to become a durable logical outcome. A bare terminal frame
 * is not sufficient: cancellation, deadline, component ordering, and managed
 * effect correlation all live in the transcript.
 * @param {unknown} value - Candidate host-collected attempt evidence.
 * @param {Readonly<Record<string, any>>} expectedStart - Exact ledger-bound start frame.
 * @param {string} label - Human-readable boundary label.
 * @returns {{terminal: Readonly<Record<string, any>>, evidence: Record<string, any>}} - Revalidated bounded evidence.
 */
export function validateLedgerAttemptEvidence(value, expectedStart, label) {
  assertEvidenceFrameCountPreflight(value, label);
  const evidence = cloneBoundedJsonObject(
    value,
    EXECUTION_LEDGER_MAX_REFERENCED_PAYLOAD_BYTES,
    label,
  );
  assertExactKeys(
    evidence,
    ['status', 'start', 'terminal', 'frames', 'transcript'],
    label,
  );
  if (
    !Array.isArray(evidence.frames) ||
    evidence.frames.length < 2 ||
    evidence.frames.length > EXECUTION_LEDGER_MAX_EVIDENCE_FRAMES
  ) {
    throw new TypeError(
      `${label}.frames must contain a start and terminal and no more than ${EXECUTION_LEDGER_MAX_EVIDENCE_FRAMES} frames.`,
    );
  }
  const declaredStart = validateActivityProtocolHostFrame(
    evidence.start,
    `${label}.start`,
  );
  if (
    declaredStart.type !== 'start' ||
    !hasSameCanonicalJson(declaredStart, expectedStart)
  ) {
    throw new TypeError(`${label}.start must match the persisted attempt.`);
  }

  const transcript = new ActivityProtocolTranscriptValidator();
  let terminal = /** @type {Readonly<Record<string, any>> | null} */ (null);
  for (const [index, frame] of evidence.frames.entries()) {
    if (index === 0) {
      const acceptedStart = transcript.acceptHostFrame(frame);
      if (
        acceptedStart.type !== 'start' ||
        !hasSameCanonicalJson(acceptedStart, expectedStart)
      ) {
        throw new TypeError(
          `${label}.frames[0] must match the persisted start.`,
        );
      }
      continue;
    }

    if (frame?.type === 'cancel' || frame?.type === 'effect-result') {
      transcript.acceptHostFrame(frame);
      continue;
    }
    const accepted = validateActivityProtocolComponentFrame(
      frame,
      `${label}.frames[${index}]`,
    );
    const isTerminal = TERMINAL_TYPES.has(accepted.type);
    if (isTerminal && index !== evidence.frames.length - 1) {
      throw new TypeError(`${label} terminal must be its final frame.`);
    }
    const acceptedByTranscript = transcript.acceptComponentFrame(accepted);
    if (isTerminal) terminal = acceptedByTranscript;
  }

  if (!terminal) {
    throw new TypeError(`${label} must contain one terminal component frame.`);
  }
  if (
    !hasSameCanonicalJson(evidence.terminal, terminal) ||
    evidence.status !== terminal.type
  ) {
    throw new TypeError(
      `${label}.status and ${label}.terminal must match its transcript terminal.`,
    );
  }
  if (!hasSameCanonicalJson(evidence.transcript, transcript.snapshot())) {
    throw new TypeError(`${label}.transcript must match its accepted frames.`);
  }
  return {
    terminal,
    evidence,
  };
}

/**
 * Check new writes only. Retained requests (including receipt replays) must
 * still be verifiable against the original bytes.
 * @param {Record<string, any>} request - Normalized logical request.
 * @returns {void}
 */
export function assertNewManagedEffectText(request) {
  if (
    request.capability === 'application-state' &&
    request.operation === 'put-if-absent'
  ) {
    assertWellFormedJsonText(
      request.input,
      'application-state effect request.input',
    );
  }
}

/**
 * A verified cancelled terminal closes the exact attempt's PENDING requests
 * in the same CAS. Derive the same projections on replay from the prior fold;
 * the transcript cannot invent a request, cancel a STARTED effect or supply
 * a destination result. A competing start must win the run head first.
 * @param {Map<string, Record<string, any>>} retained - Verified prior effects.
 * @param {Record<string, any>} attempt - Fenced physical attempt.
 * @param {Record<string, any>} terminal - Physical terminal.
 * @param {number} sequence - Terminal event sequence.
 * @param {number} observedAt - Terminal observation.
 * @returns {{effects: Map<string, Record<string, any>>, effectTransitions: Array<{currentEffect: Record<string, any>, nextEffect: Record<string, any>}>}} - Projections and conditional writes.
 */
export function pendingEffectCancellation(
  retained,
  attempt,
  terminal,
  sequence,
  observedAt,
) {
  if (terminal.type !== 'cancelled' || !attempt.cancellationRequest) {
    return { effects: retained, effectTransitions: [] };
  }
  const effects = new Map(retained);
  const effectTransitions = [];
  for (const [key, currentEffect] of retained) {
    if (
      currentEffect.invocationId !== attempt.invocationId ||
      currentEffect.requestedBy.attemptId !== attempt.attemptId ||
      currentEffect.status !== EffectStatus.PENDING
    ) {
      continue;
    }
    const nextEffect = {
      ...currentEffect,
      status: EffectStatus.CANCELLED,
      cancellation: DEFAULT_PRE_START_EFFECT_CANCELLATION,
      version: currentEffect.version + 1,
      lastSequence: sequence,
      updatedAt: observedAt,
    };
    effects.set(key, nextEffect);
    effectTransitions.push({ currentEffect, nextEffect });
  }
  return { effects, effectTransitions };
}

/**
 * Require every effect frame in a terminal attempt transcript to agree with
 * independently persisted logical effect state. The transcript is correlation
 * evidence only; it never creates or completes an effect by itself.
 * @param {Record<string, any>} evidence - Strict host-owned attempt evidence.
 * @param {Record<string, any>} attempt - Exact physical attempt.
 * @param {{effects: Map<string, Record<string, any>>}} state - Folded effect state.
 * @param {ReturnType<typeof import('./payloads.js').createLedgerPayloadReader>} payloadReader - Rehashed payload reader.
 * @param {Map<string, {descriptor: {kind: string, version: number}, verify: (input: Record<string, any>) => boolean}>} verifierRegistry - Versioned deterministic verifiers.
 * @param {string} runId - Durable run identity.
 * @returns {Promise<void>}
 */
export async function assertAttemptEvidenceMatchesManagedEffects(
  evidence,
  attempt,
  state,
  payloadReader,
  verifierRegistry,
  runId,
) {
  const effects = [...state.effects.values()].filter(
    (effect) =>
      effect.invocationId === attempt.invocationId &&
      effect.requestedBy.attemptId === attempt.attemptId,
  );
  const byId = new Map(effects.map((effect) => [effect.effectId, effect]));
  const seenRequests = new Set();
  const seenResults = new Set();
  const permitsCancelledWithoutResult = [
    'cancelled',
    'failed',
    'protocol-failed',
  ].includes(evidence.terminal?.type || evidence.status);
  for (const frame of evidence.frames) {
    if (frame.type === 'effect-request') {
      const effect = byId.get(frame.effectId);
      if (!effect || seenRequests.has(frame.effectId)) {
        throw new ExecutionLedgerProjectionError(
          runId,
          'attempt transcript has unpersisted managed-effect request',
        );
      }
      const logicalRequest = await payloadReader.readManagedEffectRequest(
        effect.requestRef,
      );
      if (
        effect.requestedBy.protocolSequence !== frame.sequence ||
        !hasSameCanonicalJson(logicalRequest, {
          capability: frame.capability,
          operation: frame.operation,
          input: frame.input,
          requestedReplayProperties: frame.requestedReplayProperties,
        })
      ) {
        throw new ExecutionLedgerProjectionError(
          runId,
          'attempt transcript managed-effect request mismatch',
        );
      }
      seenRequests.add(frame.effectId);
    } else if (frame.type === 'effect-result') {
      const effect = byId.get(frame.effectId);
      if (
        !effect ||
        !seenRequests.has(frame.effectId) ||
        seenResults.has(frame.effectId) ||
        ![EffectStatus.COMPLETED, EffectStatus.FAILED].includes(
          effect.status,
        ) ||
        !effect.outcomeRef
      ) {
        throw new ExecutionLedgerProjectionError(
          runId,
          'attempt transcript has unresolved managed-effect result',
        );
      }
      const request = await payloadReader.readManagedEffectRequest(
        effect.requestRef,
      );
      const outcome = await payloadReader.readManagedEffectOutcome(
        effect.outcomeRef,
      );
      try {
        verifyManagedEffectOutcome(
          verifierRegistry,
          effect,
          request,
          outcome,
          'attempt transcript managed-effect outcome',
        );
      } catch {
        throw new ExecutionLedgerProjectionError(
          runId,
          'attempt transcript managed-effect evidence is invalid',
        );
      }
      const expectedFrame = validateActivityProtocolHostFrame(
        {
          protocol: ACTIVITY_PROTOCOL_NAME,
          protocolVersion: ACTIVITY_PROTOCOL_VERSION,
          type: 'effect-result',
          attemptId: attempt.attemptId,
          effectId: effect.effectId,
          ok: outcome.ok,
          ...(outcome.ok
            ? { result: outcome.result }
            : { error: outcome.error }),
          substantiatedReplayProperties: outcome.substantiatedReplayProperties,
          evidence: outcome.evidence,
        },
        'persisted managed-effect result frame',
      );
      if (!hasSameCanonicalJson(frame, expectedFrame)) {
        throw new ExecutionLedgerProjectionError(
          runId,
          'attempt transcript managed-effect result mismatch',
        );
      }
      seenResults.add(frame.effectId);
    }
  }
  if (
    effects.some((effect) => {
      if (
        [EffectStatus.CANCELLED, EffectStatus.NOT_APPLIED].includes(
          effect.status,
        )
      ) {
        return (
          !permitsCancelledWithoutResult ||
          !seenRequests.has(effect.effectId) ||
          seenResults.has(effect.effectId)
        );
      }
      return (
        !seenRequests.has(effect.effectId) ||
        !seenResults.has(effect.effectId) ||
        ![EffectStatus.COMPLETED, EffectStatus.FAILED].includes(effect.status)
      );
    })
  ) {
    throw new ExecutionLedgerProjectionError(
      runId,
      'attempt terminal leaves managed effects unresolved',
    );
  }
}

/**
 * A successor authorization is authority for exactly one retained logical
 * effect. Prove that an effect-request transition is that plan before either
 * accepting a write or folding retained history.
 * @param {{run: Record<string, any>, invocation: Record<string, any>, effect: Record<string, any>, request: Record<string, any>, priorEffects: Record<string, any>[]}} input - Candidate successor request boundary.
 * @returns {void}
 */
export function assertManagedEffectSuccessorPlannedRequest(input) {
  if (input.run.trigger?.kind !== 'effect-successor') return;
  const authorization = normalizeManagedEffectSuccessorAuthorization(
    input.run.trigger,
  );
  if (
    input.invocation.invocationId !== authorization.target.invocationId ||
    input.invocation.activityId !== MANAGED_EFFECT_SUCCESSOR_ACTIVITY_ID ||
    input.priorEffects.some(
      (effect) => effect.invocationId === input.invocation.invocationId,
    ) ||
    input.effect.effectId !== authorization.target.effectId ||
    input.effect.destinationEffectId !==
      authorization.target.destinationEffectId ||
    createManagedEffectSuccessorRequestDigest(input.request) !==
      authorization.target.requestDigest ||
    !hasSameCanonicalJson(
      input.effect.adapter,
      authorization.contract.adapter,
    ) ||
    !hasSameCanonicalJson(
      input.effect.destination,
      authorization.contract.destination,
    ) ||
    !hasSameCanonicalJson(
      input.effect.verifier,
      authorization.contract.verifier,
    ) ||
    !hasSameCanonicalJson(
      input.effect.substantiatedReplayProperties,
      authorization.contract.substantiatedReplayProperties,
    )
  ) {
    throw new TypeError(
      'effect-successor request must match its sole authorized effect plan.',
    );
  }
}

/**
 * A normally completed or failed successor attempt must have executed the
 * exact sole effect authorized by its trigger. This prevents a low-level
 * caller from terminalizing an empty or alternate-effect successor run.
 * @param {{run: Record<string, any>, invocation: Record<string, any>, terminal: Record<string, any>, effects: Map<string, Record<string, any>>, payloadReader: ReturnType<typeof import('./payloads.js').createLedgerPayloadReader>}} input - Candidate terminal boundary.
 * @returns {Promise<void>}
 */
export async function assertManagedEffectSuccessorTerminal(input) {
  if (input.run.trigger?.kind !== 'effect-successor') return;
  const authorization = normalizeManagedEffectSuccessorAuthorization(
    input.run.trigger,
  );
  const effects = [...input.effects.values()].filter(
    (effect) => effect.invocationId === input.invocation.invocationId,
  );
  if (
    input.invocation.invocationId !== authorization.target.invocationId ||
    input.invocation.activityId !== MANAGED_EFFECT_SUCCESSOR_ACTIVITY_ID ||
    effects.length !== 1 ||
    effects[0].effectId !== authorization.target.effectId ||
    effects[0].destinationEffectId !== authorization.target.destinationEffectId
  ) {
    throw new TypeError(
      'effect-successor terminal requires its exact sole authorized effect.',
    );
  }
  const [effect] = effects;
  if (input.terminal.type === 'completed') {
    if (effect.status !== EffectStatus.COMPLETED || !effect.outcomeRef) {
      throw new TypeError(
        'completed effect-successor terminal requires a completed authorized effect.',
      );
    }
    const outcome = await input.payloadReader.readManagedEffectOutcome(
      effect.outcomeRef,
    );
    if (
      outcome.ok !== true ||
      !hasSameCanonicalJson(input.terminal.result, outcome.result)
    ) {
      throw new TypeError(
        'completed effect-successor terminal must return the authorized effect result.',
      );
    }
  } else if (
    input.terminal.type === 'failed' &&
    effect.status !== EffectStatus.FAILED
  ) {
    throw new TypeError(
      'failed effect-successor terminal requires a failed authorized effect.',
    );
  } else if (
    input.terminal.type === 'cancelled' &&
    effect.status !== EffectStatus.CANCELLED
  ) {
    throw new TypeError(
      'cancelled effect-successor terminal requires a cancelled authorized effect.',
    );
  }
}

/**
 * Construct the framework-owned transcript for the one-effect successor
 * activity. Unlike an authored activity, this executor has no application
 * frames to preserve: its complete protocol is the retained start, its one
 * authorized request, the verifier-backed outcome, and the matching terminal.
 * Building and revalidating it here keeps normal attempt evidence invariants
 * without reopening the generic activity runner.
 * @param {{start: Readonly<Record<string, any>>, attempt: Record<string, any>, effect: Record<string, any>, request: Record<string, any>, outcome: Record<string, any>}} input - Exact retained successor delivery and verified outcome.
 * @returns {{terminal: Readonly<Record<string, any>>, evidence: Record<string, any>}} - Strict canonical terminal transcript.
 */
export function createManagedEffectSuccessorTerminalEvidence(input) {
  const requestFrame = validateActivityProtocolComponentFrame(
    {
      protocol: ACTIVITY_PROTOCOL_NAME,
      protocolVersion: ACTIVITY_PROTOCOL_VERSION,
      type: 'effect-request',
      attemptId: input.attempt.attemptId,
      sequence: input.effect.requestedBy.protocolSequence,
      effectId: input.effect.effectId,
      capability: input.request.capability,
      operation: input.request.operation,
      input: input.request.input,
      requestedReplayProperties: input.request.requestedReplayProperties,
    },
    'effect successor terminal effect request',
  );
  const resultFrame = validateActivityProtocolHostFrame(
    {
      protocol: ACTIVITY_PROTOCOL_NAME,
      protocolVersion: ACTIVITY_PROTOCOL_VERSION,
      type: 'effect-result',
      attemptId: input.attempt.attemptId,
      effectId: input.effect.effectId,
      ok: input.outcome.ok,
      ...(input.outcome.ok
        ? { result: input.outcome.result }
        : { error: input.outcome.error }),
      substantiatedReplayProperties:
        input.outcome.substantiatedReplayProperties,
      evidence: input.outcome.evidence,
    },
    'effect successor terminal effect result',
  );
  const terminal = validateActivityProtocolComponentFrame(
    {
      protocol: ACTIVITY_PROTOCOL_NAME,
      protocolVersion: ACTIVITY_PROTOCOL_VERSION,
      type: input.outcome.ok ? 'completed' : 'failed',
      attemptId: input.attempt.attemptId,
      sequence: input.effect.requestedBy.protocolSequence + 1,
      ...(input.outcome.ok
        ? { result: input.outcome.result }
        : { error: input.outcome.error }),
    },
    'effect successor terminal frame',
  );
  const transcript = new ActivityProtocolTranscriptValidator();
  transcript.acceptHostFrame(input.start);
  transcript.acceptComponentFrame(requestFrame);
  transcript.acceptHostFrame(resultFrame);
  transcript.acceptComponentFrame(terminal);
  return validateLedgerAttemptEvidence(
    {
      status: terminal.type,
      start: input.start,
      terminal,
      frames: [input.start, requestFrame, resultFrame, terminal],
      transcript: transcript.snapshot(),
    },
    input.start,
    'effect successor terminal evidence',
  );
}

/**
 * @param {string} runId - Durable run identity.
 * @param {string} invocationId - Durable invocation identity.
 * @param {number} generation - Attempt generation scoped to the invocation.
 * @returns {string} - Globally scoped deterministic physical-attempt identity.
 */
export function createAttemptId(runId, invocationId, generation) {
  return createCanonicalJsonSha256Id({
    domain: 'wharfie:execution-ledger-attempt:v10',
    prefix: 'wla',
    value: { runId, invocationId, generation },
    valuePath: 'execution ledger attempt identity',
  });
}

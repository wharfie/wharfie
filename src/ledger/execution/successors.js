import {
  cloneBoundedJsonObject,
  cloneJsonObject,
} from '../../contracts/json-value.js';
import {
  AttemptStatus,
  EXECUTION_LEDGER_MAX_EVENT_PAYLOAD_BYTES,
  EXECUTION_LEDGER_MAX_REFERENCED_PAYLOAD_BYTES,
  EXECUTION_LEDGER_SCHEMA_VERSION,
  EffectStatus,
  ExecutionLedgerConflictError,
  ExecutionLedgerNotFoundError,
  ExecutionLedgerProjectionError,
  ExecutionLedgerTransitionConflictError,
  InvocationStatus,
  MANAGED_EFFECT_OUTCOME_PAYLOAD_SCHEMA,
  MANAGED_EFFECT_RECONCILIATION_EVIDENCE_PAYLOAD_SCHEMA,
  MANAGED_EFFECT_REQUEST_PAYLOAD_SCHEMA,
  RunStatus,
  assertExactKeys,
  assertOpaqueId,
  assertPositiveSafeInteger,
  cloneInlinePayload,
  cloneReferencedPayloadObject,
  effectVerifierKey,
  hasSameCanonicalJson,
  normalizeEffectVerifierDescriptor,
  normalizeManagedEffectOutcome,
  verifyManagedEffectOutcome,
  verifyManagedEffectReconciliationEvidence,
} from '../records/execution-ledger-contract.js';
import {
  MANAGED_EFFECT_SUCCESSOR_ACTIVITY_ID,
  assertInitialManagedEffectSuccessorRetryEligible,
  assertManagedEffectSuccessorAuthorizationDerived,
  createManagedEffectSuccessorAuthorization,
  normalizeManagedEffectSuccessorAuthorization,
} from '../records/managed-effect-successor-contract.js';
import { WORKFLOW_ACTIVITY_REQUEST_PAYLOAD_SCHEMA as ACTIVITY_REQUEST_PAYLOAD_SCHEMA } from '../records/workflow-execution-contract.js';
import {
  assertMatchingReceipt,
  isConditionalCheckFailed,
  normalizeTransitionOptions,
} from './commit.js';
import { createTransitionRequestDigest } from './digests.js';
import {
  classifyNotAppliedManagedEffectSuccessorSource,
  createEventRecord,
  eventSnapshots,
  hasExactEffectUncertaintyEventLink,
} from './events.js';
import {
  assertCurrentAttemptFence,
  assertManagedEffectSuccessorPlannedRequest,
  assertNewManagedEffectText,
  createAttemptId,
  createLedgerAttemptStart,
  createManagedEffectSuccessorTerminalEvidence,
  statusesForTerminal,
} from './evidence.js';
import { createLedgerPayloadReader, putVerifiedPayload } from './payloads.js';
import {
  ACTIVITY_EVIDENCE_PAYLOAD_SCHEMA,
  assertStoppedAttemptClosureFits,
  assertSupportedKeys,
  attemptMapKey,
  createSuccessorIdentityRecord,
  createTerminalSummary,
  effectMapKey,
  normalizeActor,
  normalizeManagedEffectSuccessorRunInput,
  normalizeObservedAt,
} from './snapshots.js';

/**
 * @typedef {{
 *   now: () => number,
 *   payloadStore: Parameters<typeof import('./payloads.js').putVerifiedPayload>[0],
 *   resolvedCoordinatorAuthority: import('../coordinator-authority.js').CoordinatorAuthorityToken | undefined,
 *   effectVerifierRegistry: ReturnType<typeof import('../records/execution-ledger-contract.js').normalizeEffectEvidenceVerifiers>,
 * } &
 * Pick<ReturnType<typeof import('./history.js').bindHistory>, 'readVerifiedRun' | 'readSuccessorIdentityRecord'> &
 * Pick<ReturnType<typeof import('./commit.js').bindCommit>, 'prepareCoordinatorAdmissionFence' | 'prepareLocalAdmissionFence' | 'commitSuccessorAuthorization' | 'assertCurrentCoordinatorAuthority' | 'assertCurrentAssignmentEpoch' | 'getTransitionReceipt' | 'existingTransitionResult' | 'appendOrReplay'>} SuccessorsCapabilities
 */

// Authorize and settle dedicated successor runs.
export const bindSuccessors = (
  /** @type {SuccessorsCapabilities} */ {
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
  },
) => {
  /**
   * Resolve the only invocation a framework-owned successor may contain.
   * @param {Record<string, any>} state - Fresh verified durable state.
   * @returns {{authorization: Record<string, any>, invocation: Record<string, any>}} - Exact target authority and invocation.
   */
  function getManagedEffectSuccessorInvocation(state) {
    if (state.run.trigger?.kind !== 'effect-successor') {
      throw new ExecutionLedgerConflictError(
        state.run.runId,
        'run is not a managed-effect successor',
      );
    }
    const authorization = normalizeManagedEffectSuccessorAuthorization(
      state.run.trigger,
    );
    const invocation = state.invocations.get(authorization.target.invocationId);
    if (
      !invocation ||
      invocation.activityId !== MANAGED_EFFECT_SUCCESSOR_ACTIVITY_ID ||
      invocation.runId !== authorization.target.runId
    ) {
      throw new ExecutionLedgerProjectionError(
        state.run.runId,
        'managed-effect successor target invocation is unavailable',
      );
    }
    return { authorization, invocation };
  }

  /**
   * Atomically authorize one exact destination-finalized managed-effect retry
   * on its blocked source run and create the fresh effect-only target run. The
   * source effect and abandoned attempt are never rewritten. One app-scoped
   * public successor ID and one source reconciliation policy slot are both
   * first-wins identities.
   * @param {{sourceRunId: string, sourceEffectId: string, successorId: string, reason: Record<string, any>, actor?: {kind: string, id: string}, observedAt?: number}} options - Stable successor request.
   * @returns {Promise<{applied: boolean, authorization: Record<string, any>, coordinatorAuthority?: import('../coordinator-authority.js').CoordinatorAuthorityToken, sourceRun: Record<string, any>, sourceInvocation: Record<string, any>, targetRun: Record<string, any>, targetInvocation: Record<string, any>, request: Record<string, any>}>} - Atomic authorization and target state.
   */
  async function authorizeManagedEffectSuccessorRetry(options) {
    const value = cloneBoundedJsonObject(
      options,
      EXECUTION_LEDGER_MAX_REFERENCED_PAYLOAD_BYTES,
      'authorizeManagedEffectSuccessorRetry',
    );
    assertSupportedKeys(
      value,
      [
        'sourceRunId',
        'sourceEffectId',
        'successorId',
        'reason',
        'actor',
        'observedAt',
      ],
      'authorizeManagedEffectSuccessorRetry',
    );
    const sourceRunId = assertOpaqueId(
      value.sourceRunId,
      'authorizeManagedEffectSuccessorRetry.sourceRunId',
    );
    const sourceEffectId = assertOpaqueId(
      value.sourceEffectId,
      'authorizeManagedEffectSuccessorRetry.sourceEffectId',
    );
    const successorId = assertOpaqueId(
      value.successorId,
      'authorizeManagedEffectSuccessorRetry.successorId',
    );
    const reason = cloneInlinePayload(
      value.reason,
      'authorizeManagedEffectSuccessorRetry.reason',
    );
    const actor = normalizeActor(value.actor);
    const observedAt = normalizeObservedAt(
      Object.prototype.hasOwnProperty.call(value, 'observedAt')
        ? value.observedAt
        : now(),
      'authorizeManagedEffectSuccessorRetry.observedAt',
    );
    const state = await readVerifiedRun(sourceRunId);
    if (!state) throw new ExecutionLedgerNotFoundError(sourceRunId);
    const sourceEffects = [...state.effects.values()].filter(
      (candidate) => candidate.effectId === sourceEffectId,
    );
    if (sourceEffects.length !== 1) {
      throw new ExecutionLedgerConflictError(
        sourceRunId,
        'reconciled source effect is unavailable or ambiguous',
      );
    }
    const sourceEffect = sourceEffects[0];
    const sourceInvocation = state.invocations.get(sourceEffect.invocationId);
    const sourceAttempt = state.attempts.get(
      attemptMapKey(
        sourceEffect.invocationId,
        sourceEffect.requestedBy.attemptId,
      ),
    );
    const reconciliation = sourceEffect.reconciliation;
    const reconciliationEvent = state.events.find((event) => {
      if (
        ![
          'uncertain-effect-reconciled',
          'effect-successor-reconciled',
        ].includes(event.type)
      ) {
        return false;
      }
      const snapshots = eventSnapshots(event, sourceRunId);
      return (
        snapshots.effect?.effectId === sourceEffect.effectId &&
        snapshots.reconciliation?.reconciliationId ===
          reconciliation?.reconciliationId
      );
    });
    const uncertaintyEvent = reconciliation
      ? state.events[reconciliation.uncertaintySequence - 1]
      : undefined;
    const sourceFamily = classifyNotAppliedManagedEffectSuccessorSource({
      run: state.run,
      invocation: sourceInvocation,
      attempt: sourceAttempt,
      effect: sourceEffect,
      uncertaintyEvent,
      reconciliationEvent,
      runId: sourceRunId,
    });
    if (
      !sourceFamily ||
      !reconciliation ||
      !reconciliationEvent ||
      !uncertaintyEvent ||
      reconciliationEvent.event_id === uncertaintyEvent.event_id ||
      uncertaintyEvent.event_id !== reconciliation.uncertaintyEventId ||
      reconciliationEvent.sequence <= reconciliation.uncertaintySequence
    ) {
      throw new ExecutionLedgerConflictError(
        sourceRunId,
        'effect lacks an exact retained not-applied reconciliation',
      );
    }
    const verifiedSourceInvocation = /** @type {Record<string, any>} */ (
      sourceInvocation
    );
    const verifiedSourceAttempt = /** @type {Record<string, any>} */ (
      sourceAttempt
    );
    const verifiedUncertaintyEvent = /** @type {Record<string, any>} */ (
      uncertaintyEvent
    );
    const payloadReader = createLedgerPayloadReader(payloadStore, sourceRunId);
    const request = await payloadReader.readManagedEffectRequest(
      sourceEffect.requestRef,
    );
    assertInitialManagedEffectSuccessorRetryEligible({
      effect: sourceEffect,
      request,
    });
    const authorization = createManagedEffectSuccessorAuthorization({
      appId: state.run.appId,
      revisionId: state.run.revisionId,
      successorId,
      reason,
      source: {
        runId: sourceRunId,
        invocationId: verifiedSourceInvocation.invocationId,
        attemptId: verifiedSourceAttempt.attemptId,
        effectId: sourceEffect.effectId,
        uncertaintyEventId: verifiedUncertaintyEvent.event_id,
        uncertaintySequence: verifiedUncertaintyEvent.sequence,
        reconciliationEventId: reconciliationEvent.event_id,
        reconciliationSequence: reconciliationEvent.sequence,
        reconciliationId: reconciliation.reconciliationId,
        disposition: EffectStatus.NOT_APPLIED,
      },
      contract: {
        adapter: sourceEffect.adapter,
        destination: sourceEffect.destination,
        verifier: sourceEffect.verifier,
        substantiatedReplayProperties:
          sourceEffect.substantiatedReplayProperties,
      },
      request,
    });
    const sourceTransitionId = `successor:${authorization.slotId}`;
    const targetTransitionId = 'create';
    assertOpaqueId(sourceTransitionId, 'successor source transitionId');

    /**
     * Return an exact existing atomic handoff, or fail when either the public
     * identity or causal slot already belongs to different work.
     * @param {Record<string, any>} current - Fresh verified source state.
     * @returns {Promise<null | {applied: false, authorization: Record<string, any>, coordinatorAuthority?: import('../coordinator-authority.js').CoordinatorAuthorityToken, sourceRun: Record<string, any>, sourceInvocation: Record<string, any>, targetRun: Record<string, any>, targetInvocation: Record<string, any>, request: Record<string, any>} >} - Existing handoff when exact.
     */
    const readExisting = async (current) => {
      const identity = await readSuccessorIdentityRecord(
        current.run.appId,
        successorId,
      );
      const slotEvent = current.events.find(
        (/** @type {Record<string, any>} */ event) =>
          event.type === 'effect-successor-authorized' &&
          normalizeManagedEffectSuccessorAuthorization(
            event.payload.authorization,
          ).slotId === authorization.slotId,
      );
      if (!slotEvent) {
        if (!identity) return null;
        if (
          identity.source_run_id !== sourceRunId ||
          identity.slot_id !== authorization.slotId
        ) {
          throw new ExecutionLedgerTransitionConflictError(
            sourceRunId,
            sourceTransitionId,
          );
        }
        throw new ExecutionLedgerProjectionError(
          sourceRunId,
          'successor identity is missing its atomic source authorization',
        );
      }
      const retained = normalizeManagedEffectSuccessorAuthorization(
        slotEvent.payload.authorization,
      );
      if (retained.successorId !== successorId) {
        throw new ExecutionLedgerTransitionConflictError(
          sourceRunId,
          sourceTransitionId,
        );
      }
      if (!identity) {
        throw new ExecutionLedgerProjectionError(
          sourceRunId,
          'source authorization is missing its atomic successor identity',
        );
      }
      const expectedIdentity = createSuccessorIdentityRecord(
        current.run.appId,
        retained,
      );
      if (
        !hasSameCanonicalJson(retained, authorization) ||
        !hasSameCanonicalJson(identity, expectedIdentity) ||
        !hasSameCanonicalJson(slotEvent.actor, actor)
      ) {
        throw new ExecutionLedgerTransitionConflictError(
          sourceRunId,
          sourceTransitionId,
        );
      }
      const target = await readVerifiedRun(retained.target.runId);
      const targetInvocation = target?.invocations.get(
        retained.target.invocationId,
      );
      if (
        !target ||
        !targetInvocation ||
        !hasSameCanonicalJson(target.run.trigger, retained)
      ) {
        throw new ExecutionLedgerProjectionError(
          retained.target.runId,
          'authorized successor target is unavailable',
        );
      }
      const durableSourceInvocation = current.invocations.get(
        retained.source.invocationId,
      );
      if (!durableSourceInvocation) {
        throw new ExecutionLedgerProjectionError(
          sourceRunId,
          'authorized successor source invocation is unavailable',
        );
      }
      const coordinatorAuthority = eventSnapshots(
        slotEvent,
        sourceRunId,
      ).coordinatorAuthority;
      return {
        applied: false,
        authorization: retained,
        ...(coordinatorAuthority
          ? {
              coordinatorAuthority,
            }
          : {}),
        sourceRun: cloneJsonObject(current.run, 'successor source run'),
        sourceInvocation: cloneJsonObject(
          durableSourceInvocation,
          'successor source invocation',
        ),
        targetRun: cloneJsonObject(target.run, 'successor target run'),
        targetInvocation: cloneJsonObject(
          targetInvocation,
          'successor target invocation',
        ),
        request: cloneJsonObject(request, 'successor request'),
      };
    };

    const existing = await readExisting(state);
    if (existing) return existing;
    assertNewManagedEffectText(request);
    const publicIdentity = await readSuccessorIdentityRecord(
      state.run.appId,
      successorId,
    );
    if (publicIdentity) {
      throw new ExecutionLedgerTransitionConflictError(
        sourceRunId,
        sourceTransitionId,
      );
    }
    const coordinatorAdmissionFence = await prepareCoordinatorAdmissionFence(
      state.run.appId,
      state.run.revisionId,
    );
    const admissionFence = await prepareLocalAdmissionFence(
      state.run.appId,
      state.run.revisionId,
    );

    const targetRequestRef = await putVerifiedPayload(payloadStore, {
      value: {
        input: {
          effectRequest: {
            effectId: authorization.target.effectId,
            ...cloneJsonObject(request, 'successor logical request'),
          },
        },
        callerMetadata: {},
      },
      payloadSchema: ACTIVITY_REQUEST_PAYLOAD_SCHEMA,
      label: 'authorizeManagedEffectSuccessorRetry.targetRequestRef',
    });
    const sourceSequence = state.head.sequence + 1;
    const nextSourceRun = /** @type {Record<string, any>} */ ({
      ...cloneJsonObject(state.run, 'current successor source run'),
      version: state.run.version + 1,
      lastSequence: sourceSequence,
      updatedAt: observedAt,
    });
    const nextSourceInvocation = {
      ...cloneJsonObject(
        verifiedSourceInvocation,
        'current successor source invocation',
      ),
      version: verifiedSourceInvocation.version + 1,
      lastSequence: sourceSequence,
      updatedAt: observedAt,
    };
    const sourceRequestDigest = createTransitionRequestDigest(
      'effect-successor-authorized',
      {
        runId: sourceRunId,
        invocationId: verifiedSourceInvocation.invocationId,
        expectedVersion: state.run.version,
        transitionId: sourceTransitionId,
        authorization,
        actor,
        coordinatorEpoch: 0,
      },
    );
    const sourceEvent = createEventRecord(
      sourceRunId,
      sourceSequence,
      sourceTransitionId,
      sourceRequestDigest,
      'effect-successor-authorized',
      observedAt,
      actor,
      {
        coordinatorEpoch: 0,
        invocationGeneration: verifiedSourceInvocation.generation,
      },
      {
        run: nextSourceRun,
        invocation: nextSourceInvocation,
        authorization,
        ...(resolvedCoordinatorAuthority === undefined
          ? {}
          : { coordinatorAuthority: resolvedCoordinatorAuthority }),
      },
    );
    const targetRun = {
      schemaVersion: EXECUTION_LEDGER_SCHEMA_VERSION,
      runId: authorization.target.runId,
      appId: state.run.appId,
      revisionId: state.run.revisionId,
      trigger: authorization,
      requestRef: targetRequestRef,
      status: RunStatus.RUNNING,
      version: 1,
      lastSequence: 1,
      createdAt: observedAt,
      updatedAt: observedAt,
    };
    const targetInvocation = {
      schemaVersion: EXECUTION_LEDGER_SCHEMA_VERSION,
      runId: authorization.target.runId,
      invocationId: authorization.target.invocationId,
      appId: state.run.appId,
      revisionId: state.run.revisionId,
      activityId: MANAGED_EFFECT_SUCCESSOR_ACTIVITY_ID,
      requestRef: targetRequestRef,
      status: InvocationStatus.RUNNABLE,
      generation: 0,
      version: 1,
      lastSequence: 1,
      createdAt: observedAt,
      updatedAt: observedAt,
    };
    const targetRequestDigest = createTransitionRequestDigest(
      'effect-successor-run-created',
      {
        runId: targetRun.runId,
        invocationId: targetInvocation.invocationId,
        transitionId: targetTransitionId,
        actor,
        coordinatorEpoch: 0,
        appId: targetRun.appId,
        revisionId: targetRun.revisionId,
        activityId: targetInvocation.activityId,
        requestRef: targetRequestRef,
        trigger: authorization,
        authorization,
      },
    );
    const targetEvent = createEventRecord(
      targetRun.runId,
      1,
      targetTransitionId,
      targetRequestDigest,
      'effect-successor-run-created',
      observedAt,
      actor,
      { coordinatorEpoch: 0, invocationGeneration: 0 },
      {
        run: targetRun,
        invocation: targetInvocation,
        authorization,
        ...(resolvedCoordinatorAuthority === undefined
          ? {}
          : { coordinatorAuthority: resolvedCoordinatorAuthority }),
      },
    );
    try {
      await commitSuccessorAuthorization({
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
      });
    } catch (error) {
      if (!isConditionalCheckFailed(error)) throw error;
      const raced = await readVerifiedRun(sourceRunId);
      if (raced) {
        const winner = await readExisting(raced);
        if (winner) return winner;
      }
      await assertCurrentCoordinatorAuthority();
      await prepareCoordinatorAdmissionFence(
        state.run.appId,
        state.run.revisionId,
      );
      await prepareLocalAdmissionFence(state.run.appId, state.run.revisionId);
      if (!raced) throw new ExecutionLedgerConflictError(sourceRunId);
      throw new ExecutionLedgerConflictError(
        sourceRunId,
        'successor authorization lost its atomic first-wins race',
      );
    }

    const [acceptedSource, acceptedTarget] = await Promise.all([
      readVerifiedRun(sourceRunId),
      readVerifiedRun(targetRun.runId),
    ]);
    const acceptedSourceInvocation = acceptedSource?.invocations.get(
      verifiedSourceInvocation.invocationId,
    );
    const acceptedTargetInvocation = acceptedTarget?.invocations.get(
      targetInvocation.invocationId,
    );
    if (
      !acceptedSource ||
      !acceptedTarget ||
      !acceptedSourceInvocation ||
      !acceptedTargetInvocation
    ) {
      throw new ExecutionLedgerProjectionError(
        targetRun.runId,
        'accepted atomic successor handoff is unavailable',
      );
    }
    const acceptedSourceEvent = acceptedSource.events.find(
      (candidate) => candidate.event_id === sourceEvent.event_id,
    );
    if (!acceptedSourceEvent) {
      throw new ExecutionLedgerProjectionError(
        sourceRunId,
        'accepted successor admission event is unavailable',
      );
    }
    const coordinatorAuthority = eventSnapshots(
      acceptedSourceEvent,
      sourceRunId,
    ).coordinatorAuthority;
    return {
      applied: true,
      authorization,
      ...(coordinatorAuthority
        ? {
            coordinatorAuthority,
          }
        : {}),
      sourceRun: cloneJsonObject(
        acceptedSource.run,
        'accepted successor source run',
      ),
      sourceInvocation: cloneJsonObject(
        acceptedSourceInvocation,
        'accepted successor source invocation',
      ),
      targetRun: cloneJsonObject(
        acceptedTarget.run,
        'accepted successor target run',
      ),
      targetInvocation: cloneJsonObject(
        acceptedTargetInvocation,
        'accepted successor target invocation',
      ),
      request: cloneJsonObject(request, 'accepted successor request'),
    };
  }

  /**
   * Atomically cross the sole successor dispatch boundary. The new physical
   * attempt and its one exact effect are born STARTED in one ledger event, so
   * no crash can leave an apparently begun successor without durable effect
   * authority. Only the writer of that event may enter the destination.
   * @param {{runId: string, fencingToken: string, expectedVersion: number, transitionId: string, actor?: {kind: string, id: string}, coordinatorEpoch?: number, observedAt?: number}} options - Exact successor start request.
   * @returns {Promise<{applied: boolean, dispatchAuthorized: boolean, receipt: Record<string, any>, run: Record<string, any>, invocation: Record<string, any>, attempt?: Record<string, any>, effect?: Record<string, any>}>} - Durable atomic start result.
   */
  async function startManagedEffectSuccessor(options) {
    const value = cloneBoundedJsonObject(
      options,
      EXECUTION_LEDGER_MAX_REFERENCED_PAYLOAD_BYTES,
      'startManagedEffectSuccessor',
    );
    const common = normalizeTransitionOptions(
      value,
      [
        'runId',
        'fencingToken',
        'expectedVersion',
        'transitionId',
        'actor',
        'coordinatorEpoch',
        'observedAt',
      ],
      'startManagedEffectSuccessor',
      now,
    );
    assertCurrentAssignmentEpoch(
      common.coordinatorEpoch,
      'startManagedEffectSuccessor',
    );
    const fencingToken = assertOpaqueId(
      value.fencingToken,
      'startManagedEffectSuccessor.fencingToken',
    );
    const state = await readVerifiedRun(common.runId);
    if (!state) throw new ExecutionLedgerNotFoundError(common.runId);
    const { authorization, invocation } =
      getManagedEffectSuccessorInvocation(state);
    const payloadReader = createLedgerPayloadReader(payloadStore, common.runId);
    const requestEnvelope = await payloadReader.readActivityRequest(
      invocation.requestRef,
    );
    const targetInput = normalizeManagedEffectSuccessorRunInput(
      requestEnvelope.input,
      'startManagedEffectSuccessor target input',
    );
    let derivedAuthorization;
    try {
      derivedAuthorization = assertManagedEffectSuccessorAuthorizationDerived({
        appId: state.run.appId,
        revisionId: state.run.revisionId,
        request: targetInput.request,
        authorization,
      });
    } catch {
      throw new ExecutionLedgerProjectionError(
        common.runId,
        'managed-effect successor authorization derivation mismatch',
      );
    }
    if (
      targetInput.effectId !== authorization.target.effectId ||
      !hasSameCanonicalJson(derivedAuthorization, authorization) ||
      Object.keys(requestEnvelope.callerMetadata).length !== 0
    ) {
      throw new ExecutionLedgerProjectionError(
        common.runId,
        'managed-effect successor target request is unavailable',
      );
    }
    if (
      !effectVerifierRegistry.has(
        effectVerifierKey(authorization.contract.verifier),
      )
    ) {
      throw new ExecutionLedgerProjectionError(
        common.runId,
        'managed-effect successor verifier is unavailable',
      );
    }
    if (invocation.status === InvocationStatus.RUNNABLE) {
      assertNewManagedEffectText(targetInput.request);
    }
    const requestRef = await putVerifiedPayload(payloadStore, {
      value: targetInput.request,
      payloadSchema: MANAGED_EFFECT_REQUEST_PAYLOAD_SCHEMA,
      label: 'startManagedEffectSuccessor.requestRef',
    });
    const generation = 1;
    const attemptId = createAttemptId(
      common.runId,
      invocation.invocationId,
      generation,
    );
    const requestDigest = createTransitionRequestDigest(
      'effect-successor-started',
      {
        runId: common.runId,
        invocationId: invocation.invocationId,
        attemptId,
        fencingToken,
        generation,
        expectedVersion: common.expectedVersion,
        transitionId: common.transitionId,
        effectId: authorization.target.effectId,
        destinationEffectId: authorization.target.destinationEffectId,
        requestRef,
        adapter: authorization.contract.adapter,
        destination: authorization.contract.destination,
        verifier: authorization.contract.verifier,
        requestedReplayProperties:
          targetInput.request.requestedReplayProperties,
        substantiatedReplayProperties:
          authorization.contract.substantiatedReplayProperties,
        actor: common.actor,
        coordinatorEpoch: common.coordinatorEpoch,
      },
    );
    const existing = assertMatchingReceipt(
      state,
      await getTransitionReceipt(common.runId, common.transitionId),
      requestDigest,
    );
    if (existing) {
      if (
        existing.type !== 'effect-successor-started' ||
        existing.invocation_id !== invocation.invocationId ||
        existing.attempt_id !== attemptId ||
        existing.effect_id !== authorization.target.effectId
      ) {
        throw new ExecutionLedgerTransitionConflictError(
          common.runId,
          common.transitionId,
        );
      }
      return {
        ...(await existingTransitionResult(state, existing)),
        dispatchAuthorized: false,
      };
    }
    if (state.head.version !== common.expectedVersion) {
      throw new ExecutionLedgerConflictError(common.runId, 'stale run version');
    }
    if (
      state.run.status !== RunStatus.RUNNING ||
      invocation.status !== InvocationStatus.RUNNABLE ||
      invocation.generation !== 0 ||
      [...state.attempts.values()].some(
        (attempt) => attempt.invocationId === invocation.invocationId,
      ) ||
      [...state.effects.values()].some(
        (effect) => effect.invocationId === invocation.invocationId,
      )
    ) {
      throw new ExecutionLedgerConflictError(
        common.runId,
        'managed-effect successor is not runnable for atomic start',
      );
    }
    const sequence = state.head.sequence + 1;
    const nextRun = {
      ...cloneJsonObject(state.run, 'current successor run'),
      version: state.run.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
    };
    const nextInvocation = /** @type {Record<string, any>} */ ({
      ...cloneJsonObject(invocation, 'current successor invocation'),
      status: InvocationStatus.RUNNING,
      generation,
      version: invocation.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
    });
    const nextAttempt = {
      schemaVersion: EXECUTION_LEDGER_SCHEMA_VERSION,
      runId: common.runId,
      invocationId: invocation.invocationId,
      attemptId,
      appId: state.run.appId,
      revisionId: state.run.revisionId,
      activityId: invocation.activityId,
      status: AttemptStatus.STARTED,
      generation,
      version: 1,
      coordinatorEpoch: common.coordinatorEpoch,
      fencingToken,
      claimedAt: common.observedAt,
      startedAt: common.observedAt,
      updatedAt: common.observedAt,
      lastSequence: sequence,
    };
    const nextEffect = {
      schemaVersion: EXECUTION_LEDGER_SCHEMA_VERSION,
      runId: common.runId,
      invocationId: invocation.invocationId,
      effectId: authorization.target.effectId,
      appId: state.run.appId,
      revisionId: state.run.revisionId,
      activityId: invocation.activityId,
      destinationEffectId: authorization.target.destinationEffectId,
      adapter: authorization.contract.adapter,
      destination: authorization.contract.destination,
      verifier: authorization.contract.verifier,
      requestRef,
      requestedReplayProperties: targetInput.request.requestedReplayProperties,
      substantiatedReplayProperties:
        authorization.contract.substantiatedReplayProperties,
      requestedBy: {
        attemptId,
        generation,
        coordinatorEpoch: common.coordinatorEpoch,
        fencingToken,
        protocolSequence: 1,
      },
      status: EffectStatus.STARTED,
      version: 1,
      lastSequence: sequence,
      createdAt: common.observedAt,
      updatedAt: common.observedAt,
      startedBy: {
        attemptId,
        generation,
        coordinatorEpoch: common.coordinatorEpoch,
        fencingToken,
      },
    };
    try {
      assertManagedEffectSuccessorPlannedRequest({
        run: state.run,
        invocation,
        effect: nextEffect,
        request: targetInput.request,
        priorEffects: [...state.effects.values()],
      });
      assertStoppedAttemptClosureFits({
        run: nextRun,
        invocation: nextInvocation,
        attempt: nextAttempt,
        effects: [nextEffect],
        label: 'startManagedEffectSuccessor',
      });
    } catch {
      throw new ExecutionLedgerConflictError(
        common.runId,
        'managed-effect successor start violates its finite effect plan',
      );
    }
    const event = createEventRecord(
      common.runId,
      sequence,
      common.transitionId,
      requestDigest,
      'effect-successor-started',
      common.observedAt,
      common.actor,
      {
        coordinatorEpoch: common.coordinatorEpoch,
        invocationGeneration: generation,
      },
      {
        run: nextRun,
        invocation: nextInvocation,
        attempt: nextAttempt,
        effect: nextEffect,
      },
    );
    const result = await appendOrReplay({
      state,
      runId: common.runId,
      transitionId: common.transitionId,
      requestDigest,
      event,
      nextRun,
      nextInvocation,
      nextAttempt,
      nextEffect,
    });
    return {
      ...result,
      dispatchAuthorized:
        result.applied === true &&
        result.run.status === RunStatus.RUNNING &&
        result.invocation.status === InvocationStatus.RUNNING &&
        result.attempt?.status === AttemptStatus.STARTED &&
        result.effect?.status === EffectStatus.STARTED &&
        result.attempt.attemptId === attemptId &&
        result.effect.effectId === authorization.target.effectId,
    };
  }

  /**
   * Atomically close a started successor effect and its enclosing effect-only
   * attempt. The destination outcome, framework transcript, effect terminal,
   * attempt terminal, invocation terminal, and run terminal become visible in
   * one transaction; no post-effect gap remains for a crash to strand.
   * @param {{runId: string, fencingToken: string, generation: number, expectedVersion: number, expectedEffectVersion: number, transitionId: string, outcome: Record<string, any>, actor?: {kind: string, id: string}, coordinatorEpoch?: number, observedAt?: number}} options - Verified successor outcome request.
   * @returns {Promise<{applied: boolean, receipt: Record<string, any>, run: Record<string, any>, invocation: Record<string, any>, attempt?: Record<string, any>, effect?: Record<string, any>}>} - Durable aggregate terminal result.
   */
  async function commitManagedEffectSuccessorOutcome(options) {
    const value = cloneBoundedJsonObject(
      options,
      EXECUTION_LEDGER_MAX_REFERENCED_PAYLOAD_BYTES,
      'commitManagedEffectSuccessorOutcome',
    );
    const common = normalizeTransitionOptions(
      value,
      [
        'runId',
        'fencingToken',
        'generation',
        'expectedVersion',
        'expectedEffectVersion',
        'transitionId',
        'outcome',
        'actor',
        'coordinatorEpoch',
        'observedAt',
      ],
      'commitManagedEffectSuccessorOutcome',
      now,
    );
    const fencingToken = assertOpaqueId(
      value.fencingToken,
      'commitManagedEffectSuccessorOutcome.fencingToken',
    );
    const generation = assertPositiveSafeInteger(
      value.generation,
      'commitManagedEffectSuccessorOutcome.generation',
    );
    const expectedEffectVersion = assertPositiveSafeInteger(
      value.expectedEffectVersion,
      'commitManagedEffectSuccessorOutcome.expectedEffectVersion',
    );
    const rawOutcome = cloneBoundedJsonObject(
      value.outcome,
      EXECUTION_LEDGER_MAX_REFERENCED_PAYLOAD_BYTES,
      'commitManagedEffectSuccessorOutcome.outcome',
    );
    const state = await readVerifiedRun(common.runId);
    if (!state) throw new ExecutionLedgerNotFoundError(common.runId);
    const { authorization, invocation } =
      getManagedEffectSuccessorInvocation(state);
    const effect = state.effects.get(
      effectMapKey(invocation.invocationId, authorization.target.effectId),
    );
    const attempt = effect
      ? state.attempts.get(
          attemptMapKey(invocation.invocationId, effect.requestedBy.attemptId),
        )
      : undefined;
    if (!effect || !attempt) {
      throw new ExecutionLedgerConflictError(
        common.runId,
        'managed-effect successor has no started effect to close',
      );
    }
    const payloadReader = createLedgerPayloadReader(payloadStore, common.runId);
    const request = await payloadReader.readManagedEffectRequest(
      effect.requestRef,
    );
    const outcome = normalizeManagedEffectOutcome(
      {
        destinationEffectId: effect.destinationEffectId,
        adapter: effect.adapter,
        destination: effect.destination,
        verifier: effect.verifier,
        ok: rawOutcome.ok,
        ...(rawOutcome.ok === true
          ? { result: rawOutcome.result }
          : { error: rawOutcome.error }),
        substantiatedReplayProperties: effect.substantiatedReplayProperties,
        evidence: rawOutcome.evidence,
      },
      'commitManagedEffectSuccessorOutcome.outcome',
    );
    verifyManagedEffectOutcome(
      effectVerifierRegistry,
      effect,
      request,
      outcome,
      'commitManagedEffectSuccessorOutcome.outcome',
    );
    const outcomeRef = await putVerifiedPayload(payloadStore, {
      value: outcome,
      payloadSchema: MANAGED_EFFECT_OUTCOME_PAYLOAD_SCHEMA,
      label: 'commitManagedEffectSuccessorOutcome.outcomeRef',
    });
    const start = await createLedgerAttemptStart(
      state.run,
      invocation,
      attempt,
      payloadReader,
    );
    const terminalEvidence = createManagedEffectSuccessorTerminalEvidence({
      start,
      attempt,
      effect,
      request,
      outcome,
    });
    const evidenceRef = await putVerifiedPayload(payloadStore, {
      value: terminalEvidence.evidence,
      payloadSchema: ACTIVITY_EVIDENCE_PAYLOAD_SCHEMA,
      label: 'commitManagedEffectSuccessorOutcome.evidenceRef',
    });
    const successorTerminalRequestDigest = createTransitionRequestDigest(
      'effect-successor-terminal',
      {
        runId: common.runId,
        invocationId: invocation.invocationId,
        attemptId: attempt.attemptId,
        fencingToken,
        generation,
        expectedVersion: common.expectedVersion,
        expectedEffectVersion,
        transitionId: common.transitionId,
        effectId: effect.effectId,
        outcomeRef,
        evidenceRef,
        terminal: createTerminalSummary(terminalEvidence.terminal),
        actor: common.actor,
        coordinatorEpoch: common.coordinatorEpoch,
      },
    );
    const existing = assertMatchingReceipt(
      state,
      await getTransitionReceipt(common.runId, common.transitionId),
      successorTerminalRequestDigest,
    );
    if (existing) {
      if (
        existing.type !== 'effect-successor-terminal' ||
        existing.invocation_id !== invocation.invocationId ||
        existing.attempt_id !== attempt.attemptId ||
        existing.effect_id !== effect.effectId
      ) {
        throw new ExecutionLedgerTransitionConflictError(
          common.runId,
          common.transitionId,
        );
      }
      return await existingTransitionResult(state, existing);
    }
    if (state.head.version !== common.expectedVersion) {
      throw new ExecutionLedgerConflictError(common.runId, 'stale run version');
    }
    if (
      state.run.status !== RunStatus.RUNNING ||
      invocation.status !== InvocationStatus.RUNNING ||
      invocation.generation !== generation ||
      attempt.status !== AttemptStatus.STARTED ||
      effect.status !== EffectStatus.STARTED ||
      effect.version !== expectedEffectVersion ||
      effect.effectId !== authorization.target.effectId ||
      effect.destinationEffectId !== authorization.target.destinationEffectId
    ) {
      throw new ExecutionLedgerConflictError(
        common.runId,
        'managed-effect successor is not started for terminal closure',
      );
    }
    assertCurrentAttemptFence(
      attempt,
      { coordinatorEpoch: common.coordinatorEpoch, fencingToken, generation },
      common.runId,
    );
    const sequence = state.head.sequence + 1;
    const terminal = createTerminalSummary(terminalEvidence.terminal);
    const statuses = statusesForTerminal(terminalEvidence.terminal);
    const nextRun = {
      ...cloneJsonObject(state.run, 'current successor run'),
      status: statuses.run,
      version: state.run.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
    };
    const nextInvocation = {
      ...cloneJsonObject(invocation, 'current successor invocation'),
      status: statuses.invocation,
      terminal,
      version: invocation.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
    };
    const nextAttempt = {
      ...cloneJsonObject(attempt, 'current successor attempt'),
      status: statuses.attempt,
      terminal,
      evidenceRef,
      version: attempt.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
    };
    const nextEffect = /** @type {Record<string, any>} */ ({
      ...cloneJsonObject(effect, 'current successor effect'),
      status: outcome.ok ? EffectStatus.COMPLETED : EffectStatus.FAILED,
      terminal: { ok: outcome.ok },
      outcomeRef,
      version: effect.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
    });
    const event = createEventRecord(
      common.runId,
      sequence,
      common.transitionId,
      successorTerminalRequestDigest,
      'effect-successor-terminal',
      common.observedAt,
      common.actor,
      {
        coordinatorEpoch: common.coordinatorEpoch,
        invocationGeneration: generation,
      },
      {
        run: nextRun,
        invocation: nextInvocation,
        attempt: nextAttempt,
        effect: nextEffect,
      },
    );
    return await appendOrReplay({
      state,
      runId: common.runId,
      transitionId: common.transitionId,
      requestDigest: successorTerminalRequestDigest,
      event,
      nextRun,
      nextInvocation,
      nextAttempt,
      currentAttempt: attempt,
      nextEffect,
      currentEffect: effect,
    });
  }

  /**
   * Conservatively stop a successor after its atomic STARTED boundary. This
   * never retries or replays the adapter: it records the exact physical
   * attempt and its one effect as uncertain so destination truth can decide
   * the target's later terminal state.
   * @param {{runId: string, fencingToken: string, generation: number, expectedVersion: number, expectedEffectVersion: number, transitionId: string, reason: Record<string, any>, actor?: {kind: string, id: string}, coordinatorEpoch?: number, observedAt?: number}} options - Exact successor interruption request.
   * @returns {Promise<{applied: boolean, receipt: Record<string, any>, run: Record<string, any>, invocation: Record<string, any>, attempt?: Record<string, any>, effect?: Record<string, any>}>} - Durable blocked target state.
   */
  async function interruptManagedEffectSuccessor(options) {
    const value = cloneBoundedJsonObject(
      options,
      EXECUTION_LEDGER_MAX_EVENT_PAYLOAD_BYTES,
      'interruptManagedEffectSuccessor',
    );
    const common = normalizeTransitionOptions(
      value,
      [
        'runId',
        'fencingToken',
        'generation',
        'expectedVersion',
        'expectedEffectVersion',
        'transitionId',
        'reason',
        'actor',
        'coordinatorEpoch',
        'observedAt',
      ],
      'interruptManagedEffectSuccessor',
      now,
    );
    const fencingToken = assertOpaqueId(
      value.fencingToken,
      'interruptManagedEffectSuccessor.fencingToken',
    );
    const generation = assertPositiveSafeInteger(
      value.generation,
      'interruptManagedEffectSuccessor.generation',
    );
    const expectedEffectVersion = assertPositiveSafeInteger(
      value.expectedEffectVersion,
      'interruptManagedEffectSuccessor.expectedEffectVersion',
    );
    const reason = cloneInlinePayload(
      value.reason,
      'interruptManagedEffectSuccessor.reason',
    );
    const state = await readVerifiedRun(common.runId);
    if (!state) throw new ExecutionLedgerNotFoundError(common.runId);
    const { authorization, invocation } =
      getManagedEffectSuccessorInvocation(state);
    const effect = state.effects.get(
      effectMapKey(invocation.invocationId, authorization.target.effectId),
    );
    const attempt = effect
      ? state.attempts.get(
          attemptMapKey(invocation.invocationId, effect.requestedBy.attemptId),
        )
      : undefined;
    if (!effect || !attempt) {
      throw new ExecutionLedgerConflictError(
        common.runId,
        'managed-effect successor has no started effect to interrupt',
      );
    }
    const requestDigest = createTransitionRequestDigest(
      'effect-successor-interrupted',
      {
        runId: common.runId,
        invocationId: invocation.invocationId,
        attemptId: attempt.attemptId,
        fencingToken,
        generation,
        expectedVersion: common.expectedVersion,
        expectedEffectVersion,
        transitionId: common.transitionId,
        effectId: effect.effectId,
        reason,
        actor: common.actor,
        coordinatorEpoch: common.coordinatorEpoch,
      },
    );
    const existing = assertMatchingReceipt(
      state,
      await getTransitionReceipt(common.runId, common.transitionId),
      requestDigest,
    );
    if (existing) {
      if (
        existing.type !== 'effect-successor-interrupted' ||
        existing.invocation_id !== invocation.invocationId ||
        existing.attempt_id !== attempt.attemptId ||
        existing.effect_id !== effect.effectId
      ) {
        throw new ExecutionLedgerTransitionConflictError(
          common.runId,
          common.transitionId,
        );
      }
      return await existingTransitionResult(state, existing);
    }
    if (state.head.version !== common.expectedVersion) {
      throw new ExecutionLedgerConflictError(common.runId, 'stale run version');
    }
    if (
      state.run.status !== RunStatus.RUNNING ||
      invocation.status !== InvocationStatus.RUNNING ||
      invocation.generation !== generation ||
      attempt.status !== AttemptStatus.STARTED ||
      effect.status !== EffectStatus.STARTED ||
      effect.version !== expectedEffectVersion ||
      effect.effectId !== authorization.target.effectId ||
      effect.destinationEffectId !== authorization.target.destinationEffectId
    ) {
      throw new ExecutionLedgerConflictError(
        common.runId,
        'managed-effect successor is not started for interruption',
      );
    }
    assertCurrentAttemptFence(
      attempt,
      { coordinatorEpoch: common.coordinatorEpoch, fencingToken, generation },
      common.runId,
    );
    const sequence = state.head.sequence + 1;
    const nextRun = {
      ...cloneJsonObject(state.run, 'current successor run'),
      status: RunStatus.BLOCKED,
      version: state.run.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
    };
    const nextInvocation = {
      ...cloneJsonObject(invocation, 'current successor invocation'),
      status: InvocationStatus.UNCERTAIN,
      uncertainty: reason,
      version: invocation.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
    };
    const nextAttempt = {
      ...cloneJsonObject(attempt, 'current successor attempt'),
      status: AttemptStatus.ABANDONED,
      abandonment: reason,
      version: attempt.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
    };
    const nextEffect = {
      ...cloneJsonObject(effect, 'current successor effect'),
      status: EffectStatus.UNCERTAIN,
      uncertainty: reason,
      version: effect.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
    };
    const event = createEventRecord(
      common.runId,
      sequence,
      common.transitionId,
      requestDigest,
      'effect-successor-interrupted',
      common.observedAt,
      common.actor,
      {
        coordinatorEpoch: common.coordinatorEpoch,
        invocationGeneration: generation,
      },
      {
        run: nextRun,
        invocation: nextInvocation,
        attempt: nextAttempt,
        effect: nextEffect,
      },
    );
    return await appendOrReplay({
      state,
      runId: common.runId,
      transitionId: common.transitionId,
      requestDigest,
      event,
      nextRun,
      nextInvocation,
      nextAttempt,
      currentAttempt: attempt,
      nextEffect,
      currentEffect: effect,
    });
  }

  /**
   * Resolve one interrupted successor from immutable destination evidence.
   * Positive evidence closes the target successfully or failed; a permanent
   * negative proof closes it FAILED with NOT_APPLIED preserved on the effect.
   * The original abandoned physical attempt remains byte-identical.
   * @param {{runId: string, fencingToken: string, generation: number, expectedVersion: number, expectedEffectVersion: number, uncertaintyEventId: string, uncertaintySequence: number, transitionId: string, reconciliationId: string, reason: Record<string, any>, resolution: {kind: 'outcome', outcome: Record<string, any>} | {kind: 'not-applied', verifier: {kind: string, version: number}, evidence: Record<string, any>}, actor?: {kind: string, id: string}, coordinatorEpoch?: number, observedAt?: number}} options - Exact successor reconciliation request.
   * @returns {Promise<{applied: boolean, receipt: Record<string, any>, run: Record<string, any>, invocation: Record<string, any>, attempt?: Record<string, any>, effect?: Record<string, any>}>} - Durable target terminal state.
   */
  async function reconcileManagedEffectSuccessor(options) {
    const value = cloneBoundedJsonObject(
      options,
      EXECUTION_LEDGER_MAX_REFERENCED_PAYLOAD_BYTES,
      'reconcileManagedEffectSuccessor',
    );
    const common = normalizeTransitionOptions(
      value,
      [
        'runId',
        'fencingToken',
        'generation',
        'expectedVersion',
        'expectedEffectVersion',
        'uncertaintyEventId',
        'uncertaintySequence',
        'transitionId',
        'reconciliationId',
        'reason',
        'resolution',
        'actor',
        'coordinatorEpoch',
        'observedAt',
      ],
      'reconcileManagedEffectSuccessor',
      now,
    );
    const fencingToken = assertOpaqueId(
      value.fencingToken,
      'reconcileManagedEffectSuccessor.fencingToken',
    );
    const generation = assertPositiveSafeInteger(
      value.generation,
      'reconcileManagedEffectSuccessor.generation',
    );
    const expectedEffectVersion = assertPositiveSafeInteger(
      value.expectedEffectVersion,
      'reconcileManagedEffectSuccessor.expectedEffectVersion',
    );
    const uncertaintyEventId = assertOpaqueId(
      value.uncertaintyEventId,
      'reconcileManagedEffectSuccessor.uncertaintyEventId',
    );
    const uncertaintySequence = assertPositiveSafeInteger(
      value.uncertaintySequence,
      'reconcileManagedEffectSuccessor.uncertaintySequence',
    );
    const reconciliationId = assertOpaqueId(
      value.reconciliationId,
      'reconcileManagedEffectSuccessor.reconciliationId',
    );
    const reason = cloneInlinePayload(
      value.reason,
      'reconcileManagedEffectSuccessor.reason',
    );
    const resolution = cloneBoundedJsonObject(
      value.resolution,
      EXECUTION_LEDGER_MAX_REFERENCED_PAYLOAD_BYTES,
      'reconcileManagedEffectSuccessor.resolution',
    );
    if (resolution.kind === 'outcome') {
      assertExactKeys(
        resolution,
        ['kind', 'outcome'],
        'reconcileManagedEffectSuccessor.resolution',
      );
    } else if (resolution.kind === 'not-applied') {
      assertExactKeys(
        resolution,
        ['kind', 'verifier', 'evidence'],
        'reconcileManagedEffectSuccessor.resolution',
      );
    } else {
      throw new TypeError(
        'reconcileManagedEffectSuccessor.resolution.kind is not supported.',
      );
    }
    const state = await readVerifiedRun(common.runId);
    if (!state) throw new ExecutionLedgerNotFoundError(common.runId);
    const { authorization, invocation } =
      getManagedEffectSuccessorInvocation(state);
    const effect = state.effects.get(
      effectMapKey(invocation.invocationId, authorization.target.effectId),
    );
    const attempt = effect
      ? state.attempts.get(
          attemptMapKey(invocation.invocationId, effect.requestedBy.attemptId),
        )
      : undefined;
    if (!effect || !attempt) {
      throw new ExecutionLedgerConflictError(
        common.runId,
        'managed-effect successor has no interrupted effect to reconcile',
      );
    }
    const payloadReader = createLedgerPayloadReader(payloadStore, common.runId);
    const request = await payloadReader.readManagedEffectRequest(
      effect.requestRef,
    );
    /** @type {ReturnType<typeof normalizeManagedEffectOutcome> | undefined} */
    let outcome;
    /** @type {Record<string, any> | undefined} */
    let negativeEvidence;
    /** @type {{kind: string, version: number}} */
    let verifier;
    /** @type {string} */
    let resolutionStatus;
    if (resolution.kind === 'outcome') {
      if (resolution.outcome?.ok === true) {
        assertExactKeys(
          resolution.outcome,
          ['ok', 'result', 'evidence'],
          'reconcileManagedEffectSuccessor.resolution.outcome',
        );
      } else if (resolution.outcome?.ok === false) {
        assertExactKeys(
          resolution.outcome,
          ['ok', 'error', 'evidence'],
          'reconcileManagedEffectSuccessor.resolution.outcome',
        );
      } else {
        throw new TypeError(
          'reconcileManagedEffectSuccessor.resolution.outcome.ok must be a boolean.',
        );
      }
      outcome = normalizeManagedEffectOutcome(
        {
          destinationEffectId: effect.destinationEffectId,
          adapter: effect.adapter,
          destination: effect.destination,
          verifier: effect.verifier,
          ok: resolution.outcome.ok,
          ...(resolution.outcome.ok
            ? { result: resolution.outcome.result }
            : { error: resolution.outcome.error }),
          substantiatedReplayProperties: effect.substantiatedReplayProperties,
          evidence: resolution.outcome.evidence,
        },
        'reconcileManagedEffectSuccessor.resolution.outcome',
      );
      verifyManagedEffectOutcome(
        effectVerifierRegistry,
        effect,
        request,
        outcome,
        'reconcileManagedEffectSuccessor.resolution.outcome',
      );
      verifier = cloneInlinePayload(
        effect.verifier,
        'reconcileManagedEffectSuccessor outcome verifier',
      );
      resolutionStatus = outcome.ok
        ? EffectStatus.COMPLETED
        : EffectStatus.FAILED;
    } else {
      verifier = normalizeEffectVerifierDescriptor(
        resolution.verifier,
        'reconcileManagedEffectSuccessor.resolution.verifier',
      );
      negativeEvidence = cloneReferencedPayloadObject(
        resolution.evidence,
        'reconcileManagedEffectSuccessor.resolution.evidence',
      );
      verifyManagedEffectReconciliationEvidence(
        effectVerifierRegistry,
        effect,
        request,
        verifier,
        negativeEvidence,
        'reconcileManagedEffectSuccessor.resolution.evidence',
      );
      resolutionStatus = EffectStatus.NOT_APPLIED;
    }
    const evidenceRef = await putVerifiedPayload(payloadStore, {
      value: negativeEvidence || outcome,
      payloadSchema:
        resolutionStatus === EffectStatus.NOT_APPLIED
          ? MANAGED_EFFECT_RECONCILIATION_EVIDENCE_PAYLOAD_SCHEMA
          : MANAGED_EFFECT_OUTCOME_PAYLOAD_SCHEMA,
      label: 'reconcileManagedEffectSuccessor.evidenceRef',
    });
    const terminal = {
      type:
        resolutionStatus === EffectStatus.COMPLETED ? 'completed' : 'failed',
      attemptId: attempt.attemptId,
    };
    const requestDigest = createTransitionRequestDigest(
      'effect-successor-reconciled',
      {
        runId: common.runId,
        invocationId: invocation.invocationId,
        attemptId: attempt.attemptId,
        effectId: effect.effectId,
        fencingToken,
        generation,
        expectedVersion: common.expectedVersion,
        expectedEffectVersion,
        transitionId: common.transitionId,
        reconciliationId,
        uncertaintyEventId,
        uncertaintySequence,
        verifier,
        evidenceRef,
        resolutionStatus,
        terminal,
        reason,
        actor: common.actor,
        coordinatorEpoch: common.coordinatorEpoch,
      },
    );
    const existing = assertMatchingReceipt(
      state,
      await getTransitionReceipt(common.runId, common.transitionId),
      requestDigest,
    );
    if (existing) {
      if (
        existing.type !== 'effect-successor-reconciled' ||
        existing.invocation_id !== invocation.invocationId ||
        existing.attempt_id !== attempt.attemptId ||
        existing.effect_id !== effect.effectId
      ) {
        throw new ExecutionLedgerTransitionConflictError(
          common.runId,
          common.transitionId,
        );
      }
      return await existingTransitionResult(state, existing);
    }
    if (state.head.version !== common.expectedVersion) {
      throw new ExecutionLedgerConflictError(common.runId, 'stale run version');
    }
    const uncertaintyEvent = state.events[uncertaintySequence - 1];
    const reconciliationLink = {
      invocationId: invocation.invocationId,
      attemptId: attempt.attemptId,
      effectId: effect.effectId,
      generation,
      coordinatorEpoch: common.coordinatorEpoch,
      fencingToken,
      uncertaintyEventId,
      uncertaintySequence,
    };
    if (
      state.run.status !== RunStatus.BLOCKED ||
      invocation.status !== InvocationStatus.UNCERTAIN ||
      invocation.generation !== generation ||
      attempt.status !== AttemptStatus.ABANDONED ||
      effect.status !== EffectStatus.UNCERTAIN ||
      effect.version !== expectedEffectVersion ||
      effect.effectId !== authorization.target.effectId ||
      effect.destinationEffectId !== authorization.target.destinationEffectId ||
      !hasExactEffectUncertaintyEventLink({
        run: state.run,
        invocation,
        attempt,
        effect,
        reconciliation: reconciliationLink,
        uncertaintyEvent,
        runId: common.runId,
      })
    ) {
      throw new ExecutionLedgerConflictError(
        common.runId,
        'managed-effect successor is not the retained interrupted effect',
      );
    }
    assertCurrentAttemptFence(
      attempt,
      { coordinatorEpoch: common.coordinatorEpoch, fencingToken, generation },
      common.runId,
    );
    const reconciliation = {
      reconciliationId,
      ...reconciliationLink,
      verifier,
      evidenceRef,
      resolutionStatus,
      reason,
    };
    const sequence = state.head.sequence + 1;
    const nextRun = {
      ...cloneJsonObject(state.run, 'current successor run'),
      status:
        resolutionStatus === EffectStatus.COMPLETED
          ? RunStatus.COMPLETED
          : RunStatus.FAILED,
      version: state.run.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
    };
    const nextInvocation = /** @type {Record<string, any>} */ ({
      ...cloneJsonObject(invocation, 'current successor invocation'),
      status:
        resolutionStatus === EffectStatus.COMPLETED
          ? InvocationStatus.COMPLETED
          : InvocationStatus.FAILED,
      terminal,
      version: invocation.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
    });
    delete nextInvocation.uncertainty;
    const nextEffect = /** @type {Record<string, any>} */ ({
      ...cloneJsonObject(effect, 'current successor effect'),
      status: resolutionStatus,
      reconciliation,
      version: effect.version + 1,
      lastSequence: sequence,
      updatedAt: common.observedAt,
    });
    delete nextEffect.uncertainty;
    if (outcome) {
      nextEffect.terminal = { ok: outcome.ok };
      nextEffect.outcomeRef = evidenceRef;
    }
    const event = createEventRecord(
      common.runId,
      sequence,
      common.transitionId,
      requestDigest,
      'effect-successor-reconciled',
      common.observedAt,
      common.actor,
      {
        coordinatorEpoch: common.coordinatorEpoch,
        invocationGeneration: generation,
      },
      {
        run: nextRun,
        invocation: nextInvocation,
        effect: nextEffect,
        reconciliation,
      },
    );
    return await appendOrReplay({
      state,
      runId: common.runId,
      transitionId: common.transitionId,
      requestDigest,
      event,
      nextRun,
      nextInvocation,
      nextEffect,
      currentEffect: effect,
    });
  }

  return {
    authorizeManagedEffectSuccessorRetry,
    startManagedEffectSuccessor,
    commitManagedEffectSuccessorOutcome,
    interruptManagedEffectSuccessor,
    reconcileManagedEffectSuccessor,
  };
};

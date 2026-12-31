import { assertApplicationRevisionId } from '../../contracts/application-revision.js';
import {
  cloneBoundedJsonObject,
  cloneJsonObject,
} from '../../contracts/json-value.js';
import { assertLogicalId } from '../../contracts/logical-id.js';
import {
  EXECUTION_LEDGER_MAX_REFERENCED_PAYLOAD_BYTES,
  EXECUTION_LEDGER_SCHEMA_VERSION,
  ExecutionLedgerConflictError,
  ExecutionLedgerProjectionError,
  ExecutionLedgerRunConflictError,
  ExecutionLedgerTransitionConflictError,
  InvocationStatus,
  RunStatus,
  assertNonnegativeSafeInteger,
  assertOpaqueId,
  cloneReferencedPayload,
  cloneReferencedPayloadObject,
  hasSameCanonicalJson,
} from '../records/execution-ledger-contract.js';
import { MANAGED_EFFECT_SUCCESSOR_ACTIVITY_ID } from '../records/managed-effect-successor-contract.js';
import { normalizeScheduleRunCause } from '../records/schedule-occurrence.js';
import {
  WORKFLOW_ACTIVITY_REQUEST_MAX_BYTES as ACTIVITY_REQUEST_MAX_BYTES,
  WORKFLOW_ACTIVITY_REQUEST_PAYLOAD_SCHEMA as ACTIVITY_REQUEST_PAYLOAD_SCHEMA,
  WORKFLOW_EXECUTION_PAYLOAD_SCHEMA_VERSION,
  WORKFLOW_PLAN_PAYLOAD_KIND,
  WORKFLOW_PLAN_PAYLOAD_SCHEMA,
  WORKFLOW_START_PAYLOAD_KIND,
  WORKFLOW_START_PAYLOAD_SCHEMA,
  assertWorkflowRunId,
  materializeFirstWorkflowStep,
  normalizeWorkflowActivityRequest,
  normalizeWorkflowPlanPayload,
  normalizeWorkflowStartPayload,
} from '../records/workflow-execution-contract.js';
import { prepareRunNowStart } from '../schedule-run-now.js';
import { isConditionalCheckFailed, transitionResult } from './commit.js';
import { createTransitionRequestDigest } from './digests.js';
import { createEventRecord, eventSnapshots } from './events.js';
import { createLedgerPayloadReader, putVerifiedPayload } from './payloads.js';
import {
  assertSupportedKeys,
  createWaitingWorkflowSignalSnapshot,
  createWaitingWorkflowTimerSnapshot,
  normalizeActor,
  normalizeObservedAt,
  normalizeRunTrigger,
} from './snapshots.js';

/**
 * @typedef {{
 *   now: () => number,
 *   payloadStore: Parameters<typeof import('./payloads.js').putVerifiedPayload>[0],
 *   resolvedCoordinatorAuthority: import('../coordinator-authority.js').CoordinatorAuthorityToken | undefined,
 * } &
 * Pick<ReturnType<typeof import('./history.js').bindHistory>, 'readVerifiedRun'> &
 * Pick<ReturnType<typeof import('./commit.js').bindCommit>, 'getTransitionReceipt' | 'prepareCoordinatorAdmissionFence' | 'prepareLocalAdmissionFence' | 'appendTransition' | 'assertCurrentCoordinatorAuthority' | 'readRunNow' | 'reconcileScheduleAdmission' | 'resolveScheduleAdmission'> &
 * Pick<ReturnType<typeof import('./ready-work.js').bindReadyWork>, 'repairReadyWork'>} AdmissionCapabilities
 */

// Admit manual and workflow runs, including scheduled starts.
export const bindAdmission = (
  /** @type {AdmissionCapabilities} */ {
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
  },
) => {
  /**
   * @param {Record<string, any>} current - Existing run projection.
   * @param {Record<string, any>} invocation - Existing root invocation projection.
   * @param {{appId: string, revisionId: string, activityId: string, input: any, callerMetadata: Record<string, any>, trigger: {kind: 'manual'}}} requested - Caller-requested manual work.
   * @param {{readActivityRequest: (reference: unknown) => Promise<Record<string, any>>}} payloadReader - Verified immutable payload reader.
   * @returns {Promise<boolean>} - Whether the run is an exact idempotent duplicate.
   */
  async function isSameManualRun(
    current,
    invocation,
    requested,
    payloadReader,
  ) {
    if (
      current.appId === requested.appId &&
      current.revisionId === requested.revisionId &&
      invocation.appId === requested.appId &&
      invocation.revisionId === requested.revisionId &&
      invocation.activityId === requested.activityId &&
      hasSameCanonicalJson(current.trigger, requested.trigger) &&
      hasSameCanonicalJson(current.requestRef, invocation.requestRef)
    ) {
      const persisted = await payloadReader.readActivityRequest(
        current.requestRef,
      );
      return (
        hasSameCanonicalJson(persisted.input, requested.input) &&
        hasSameCanonicalJson(persisted.callerMetadata, requested.callerMetadata)
      );
    }
    return false;
  }

  /**
   * Create one manual run and its one initial runnable invocation. The run ID
   * is its idempotency identity: identical requests return the retained run;
   * different work fails visibly rather than being silently deduplicated.
   * For new runs, the encoded `{input, callerMetadata}` envelope must leave
   * 64 KiB of the 1 MiB Activity Protocol frame for IDs and framing.
   * @param {{runId: string, appId: string, revisionId: string, invocationId: string, activityId: string, input?: any, callerMetadata?: Record<string, any>, trigger?: {kind: 'manual'}, transitionId: string, actor?: {kind: string, id: string}, coordinatorEpoch?: number, observedAt?: number}} options - Immutable run definition.
   * @returns {Promise<{applied: boolean, receipt?: Record<string, any>, coordinatorAuthority?: Record<string, any>, run: Record<string, any>, invocation: Record<string, any>}>} - Created or deduplicated run.
   */
  async function createManualRun(options) {
    const value = cloneBoundedJsonObject(
      options,
      EXECUTION_LEDGER_MAX_REFERENCED_PAYLOAD_BYTES,
      'createManualRun',
    );
    assertSupportedKeys(
      value,
      [
        'runId',
        'appId',
        'revisionId',
        'invocationId',
        'timerId',
        'signalWaitId',
        'activityId',
        'input',
        'callerMetadata',
        'trigger',
        'transitionId',
        'actor',
        'coordinatorEpoch',
        'observedAt',
      ],
      'createManualRun',
    );
    const runId = assertOpaqueId(value.runId, 'createManualRun.runId');
    const appId = value.appId;
    assertLogicalId(appId, 'createManualRun.appId');
    const revisionId = value.revisionId;
    assertApplicationRevisionId(revisionId, 'createManualRun.revisionId');
    const invocationId = assertOpaqueId(
      value.invocationId,
      'createManualRun.invocationId',
    );
    const activityId = value.activityId;
    assertLogicalId(activityId, 'createManualRun.activityId');
    if (activityId === MANAGED_EFFECT_SUCCESSOR_ACTIVITY_ID) {
      throw new TypeError(
        'createManualRun cannot use the reserved managed-effect successor activity ID.',
      );
    }
    const input = cloneReferencedPayload(
      Object.prototype.hasOwnProperty.call(value, 'input') ? value.input : {},
      'createManualRun.input',
    );
    const callerMetadata = cloneReferencedPayloadObject(
      Object.prototype.hasOwnProperty.call(value, 'callerMetadata')
        ? value.callerMetadata
        : {},
      'createManualRun.callerMetadata',
    );
    const trigger = normalizeRunTrigger(value.trigger, appId);
    if (trigger.kind !== 'manual') {
      throw new TypeError(
        'createManualRun accepts only a manual trigger; effect successors require atomic authorization.',
      );
    }
    const transitionId = assertOpaqueId(
      value.transitionId,
      'createManualRun.transitionId',
    );
    const actor = normalizeActor(value.actor);
    const coordinatorEpoch = assertNonnegativeSafeInteger(
      Object.prototype.hasOwnProperty.call(value, 'coordinatorEpoch')
        ? value.coordinatorEpoch
        : 0,
      'createManualRun.coordinatorEpoch',
    );
    if (coordinatorEpoch !== 0) {
      throw new TypeError(
        'createManualRun.coordinatorEpoch must be 0 in the V10 admission event; bound coordinator authority is enforced by the transaction fence.',
      );
    }
    const observedAt = normalizeObservedAt(
      Object.prototype.hasOwnProperty.call(value, 'observedAt')
        ? value.observedAt
        : now(),
      'createManualRun.observedAt',
    );
    const manualTrigger = /** @type {{kind: 'manual'}} */ (trigger);
    const requested = {
      appId,
      revisionId,
      activityId,
      input,
      callerMetadata,
      trigger: manualTrigger,
    };

    const existing = await readVerifiedRun(runId);
    if (existing) {
      const persistedInvocation = existing.invocations.get(invocationId);
      if (
        !persistedInvocation ||
        !(await isSameManualRun(
          existing.run,
          persistedInvocation,
          requested,
          createLedgerPayloadReader(payloadStore, runId),
        ))
      ) {
        throw new ExecutionLedgerRunConflictError(runId);
      }
      const requestDigest = createTransitionRequestDigest(
        'manual-run-created',
        {
          runId,
          invocationId,
          transitionId,
          actor,
          coordinatorEpoch,
          appId,
          revisionId,
          activityId,
          requestRef: existing.run.requestRef,
          trigger,
        },
      );
      const receipt = await getTransitionReceipt(runId, transitionId);
      if (receipt && receipt.request_digest !== requestDigest) {
        throw new ExecutionLedgerTransitionConflictError(runId, transitionId);
      }
      if (!resolvedCoordinatorAuthority) {
        try {
          await repairReadyWork({ appId, revisionId, runId });
        } catch (error) {
          if (!(error instanceof ExecutionLedgerConflictError)) throw error;
        }
      }
      const retainedCoordinatorAuthority = eventSnapshots(
        existing.events[0],
        runId,
      ).coordinatorAuthority;
      return {
        applied: false,
        ...(receipt ? { receipt: cloneJsonObject(receipt, 'receipt') } : {}),
        run: cloneJsonObject(existing.run, 'run result'),
        invocation: cloneJsonObject(persistedInvocation, 'invocation result'),
        ...(retainedCoordinatorAuthority
          ? {
              coordinatorAuthority: cloneJsonObject(
                retainedCoordinatorAuthority,
                'manual admission coordinator authority result',
              ),
            }
          : {}),
      };
    }

    // New manual and workflow requests need the same start-frame headroom.
    // Retained requests above this budget can still replay and may fit their
    // exact frame, so keep the admission limit out of the history reader.
    const request = cloneBoundedJsonObject(
      { input, callerMetadata },
      ACTIVITY_REQUEST_MAX_BYTES,
      'createManualRun activity request (input and callerMetadata)',
    );
    const coordinatorAdmissionFence = await prepareCoordinatorAdmissionFence(
      appId,
      revisionId,
    );
    const admissionFence = await prepareLocalAdmissionFence(appId, revisionId);

    const requestRef = await putVerifiedPayload(payloadStore, {
      value: request,
      payloadSchema: ACTIVITY_REQUEST_PAYLOAD_SCHEMA,
      label: 'createManualRun.requestRef',
    });
    const requestDigest = createTransitionRequestDigest('manual-run-created', {
      runId,
      invocationId,
      transitionId,
      actor,
      coordinatorEpoch,
      appId,
      revisionId,
      activityId,
      requestRef,
      trigger,
    });

    const run = {
      schemaVersion: EXECUTION_LEDGER_SCHEMA_VERSION,
      runId,
      appId,
      revisionId,
      trigger,
      requestRef,
      status: RunStatus.RUNNING,
      version: 1,
      lastSequence: 1,
      createdAt: observedAt,
      updatedAt: observedAt,
    };
    const invocation = {
      schemaVersion: EXECUTION_LEDGER_SCHEMA_VERSION,
      runId,
      invocationId,
      appId,
      revisionId,
      activityId,
      requestRef,
      status: InvocationStatus.RUNNABLE,
      generation: 0,
      version: 1,
      lastSequence: 1,
      createdAt: observedAt,
      updatedAt: observedAt,
    };
    const event = createEventRecord(
      runId,
      1,
      transitionId,
      requestDigest,
      'manual-run-created',
      observedAt,
      actor,
      { coordinatorEpoch, invocationGeneration: 0 },
      {
        run,
        invocation,
        ...(resolvedCoordinatorAuthority === undefined
          ? {}
          : { coordinatorAuthority: resolvedCoordinatorAuthority }),
      },
    );

    try {
      await appendTransition({
        state: null,
        runId,
        transitionId,
        requestDigest,
        event,
        nextRun: run,
        nextInvocation: invocation,
        conditionChecks: [admissionFence, coordinatorAdmissionFence],
      });
    } catch (error) {
      if (!isConditionalCheckFailed(error)) throw error;
      const raced = await readVerifiedRun(runId);
      if (raced) {
        const persistedInvocation = raced.invocations.get(invocationId);
        if (
          persistedInvocation &&
          (await isSameManualRun(
            raced.run,
            persistedInvocation,
            requested,
            createLedgerPayloadReader(payloadStore, runId),
          ))
        ) {
          const racedRequestDigest = createTransitionRequestDigest(
            'manual-run-created',
            {
              runId,
              invocationId,
              transitionId,
              actor,
              coordinatorEpoch,
              appId,
              revisionId,
              activityId,
              requestRef: raced.run.requestRef,
              trigger,
            },
          );
          const receipt = await getTransitionReceipt(runId, transitionId);
          if (receipt && receipt.request_digest !== racedRequestDigest) {
            throw new ExecutionLedgerTransitionConflictError(
              runId,
              transitionId,
            );
          }
          if (!resolvedCoordinatorAuthority) {
            try {
              await repairReadyWork({ appId, revisionId, runId });
            } catch (repairError) {
              if (!(repairError instanceof ExecutionLedgerConflictError)) {
                throw repairError;
              }
            }
          }
          const retainedCoordinatorAuthority = eventSnapshots(
            raced.events[0],
            runId,
          ).coordinatorAuthority;
          return {
            applied: false,
            ...(receipt
              ? { receipt: cloneJsonObject(receipt, 'receipt') }
              : {}),
            run: cloneJsonObject(raced.run, 'run result'),
            invocation: cloneJsonObject(
              persistedInvocation,
              'invocation result',
            ),
            ...(retainedCoordinatorAuthority
              ? {
                  coordinatorAuthority: cloneJsonObject(
                    retainedCoordinatorAuthority,
                    'manual admission coordinator authority result',
                  ),
                }
              : {}),
          };
        }
      }
      await assertCurrentCoordinatorAuthority();
      if (raced) throw new ExecutionLedgerRunConflictError(runId);
      await prepareCoordinatorAdmissionFence(appId, revisionId);
      await prepareLocalAdmissionFence(appId, revisionId);
      throw new ExecutionLedgerConflictError(runId);
    }

    const next = await readVerifiedRun(runId);
    if (!next)
      throw new ExecutionLedgerProjectionError(runId, 'created run missing');
    const receipt = await getTransitionReceipt(runId, transitionId);
    if (!receipt) {
      throw new ExecutionLedgerProjectionError(
        runId,
        'created transition missing',
      );
    }
    return transitionResult(next, undefined, receipt, true, undefined);
  }

  /**
   * @param {Record<string, any>} state - Verified workflow state.
   * @param {{planPayload: Record<string, any>, startPayload: Record<string, any>, actor: {kind: string, id: string}, cause?: Record<string, any>}} requested - Exact requested immutable work.
   * @returns {Promise<Record<string, any> | undefined>} - Immutable creation snapshots, if the run is an exact duplicate.
   */
  async function getMatchingWorkflowCreation(state, requested) {
    const creationEvent = state.events[0];
    if (
      state.run.trigger?.kind !== 'workflow' ||
      creationEvent?.type !== 'workflow-run-created' ||
      !hasSameCanonicalJson(creationEvent.actor, requested.actor) ||
      (requested.cause === undefined
        ? Object.prototype.hasOwnProperty.call(state.run.trigger, 'cause')
        : !hasSameCanonicalJson(state.run.trigger.cause, requested.cause))
    ) {
      return undefined;
    }
    const creation = eventSnapshots(creationEvent, state.run.runId);
    if (!creation.workflowCursor) return undefined;
    const payloadReader = createLedgerPayloadReader(
      payloadStore,
      state.run.runId,
    );
    const persistedPlan = await payloadReader.readWorkflowPlan(
      creation.run.trigger.planRef,
    );
    const persistedStart = await payloadReader.readWorkflowStart(
      creation.run.requestRef,
    );
    return hasSameCanonicalJson(persistedPlan, requested.planPayload) &&
      hasSameCanonicalJson(persistedStart, requested.startPayload)
      ? {
          run: creation.run,
          workflowCursor: creation.workflowCursor,
          ...(creation.invocation ? { invocation: creation.invocation } : {}),
          ...(creation.timer ? { timer: creation.timer } : {}),
          ...(creation.signalWait ? { signalWait: creation.signalWait } : {}),
          ...(creation.coordinatorAuthority
            ? { coordinatorAuthority: creation.coordinatorAuthority }
            : {}),
        }
      : undefined;
  }

  /**
   * A scheduled occurrence and its workflow creation share one transaction and
   * therefore one historical authority token. Legacy pairs omit both. A token
   * on only one side is corrupt rather than evidence to be synthesized.
   * @param {string} runId - Scheduled workflow run identity.
   * @param {Record<string, any>} creation - Verified creation snapshots.
   * @param {Record<string, any> | undefined} occurrence - Verified schedule occurrence.
   * @returns {void}
   */
  function assertScheduledAdmissionAuthority(runId, creation, occurrence) {
    if (
      !occurrence ||
      !hasSameCanonicalJson(
        creation.coordinatorAuthority ?? null,
        occurrence?.coordinatorAuthority ?? null,
      )
    ) {
      throw new ExecutionLedgerProjectionError(
        runId,
        'scheduled workflow admission coordinator authority mismatch',
      );
    }
  }

  /**
   * @param {{invocation?: Record<string, any>, timer?: Record<string, any>, signalWait?: Record<string, any>}} creation - One exact initial activation.
   * @returns {Record<string, any>} - Canonical workflow-creation digest view.
   */
  function workflowCreationActivationDigest(creation) {
    if (creation.invocation) {
      return {
        kind: 'activity',
        invocationId: creation.invocation.invocationId,
        activityRequestRef: creation.invocation.requestRef,
      };
    }
    if (creation.timer) {
      return {
        kind: 'timer',
        timerId: creation.timer.timerId,
        scheduledAt: creation.timer.scheduledAt,
        dueAt: creation.timer.dueAt,
      };
    }
    if (creation.signalWait) {
      return {
        kind: 'signal',
        signalWaitId: creation.signalWait.signalWaitId,
        signalId: creation.signalWait.signalId,
      };
    }
    throw new TypeError('workflow creation activation is unavailable.');
  }

  /**
   * @param {{runId: string, activation: Record<string, any>, transitionId: string, actor: {kind: string, id: string}, appId: string, revisionId: string, workflowId: string, planId: string, planRef: Record<string, any>, startRef: Record<string, any>, trigger: Record<string, any>}} input - Exact workflow creation authority.
   * @returns {string} - Canonical transition request digest.
   */
  function createWorkflowRunRequestDigest(input) {
    return createTransitionRequestDigest('workflow-run-created', {
      runId: input.runId,
      activation: input.activation,
      transitionId: input.transitionId,
      actor: input.actor,
      coordinatorEpoch: 0,
      appId: input.appId,
      revisionId: input.revisionId,
      workflowId: input.workflowId,
      planId: input.planId,
      planRef: input.planRef,
      startRef: input.startRef,
      trigger: input.trigger,
    });
  }

  /**
   * @param {Record<string, any>} state - Verified workflow state.
   * @param {Record<string, any> | null} receipt - Optional creation receipt.
   * @param {boolean} applied - Whether this call won creation.
   * @returns {Record<string, any>} - Public workflow creation result.
   */
  function workflowCreationResult(state, receipt, applied) {
    const cursor = state.workflowCursor;
    const invocation = cursor?.invocationId
      ? state.invocations.get(cursor.invocationId)
      : undefined;
    const timer = cursor?.timerId
      ? state.timers.get(cursor.timerId)
      : undefined;
    const signalWait = cursor?.signalWaitId
      ? state.signalWaits.get(cursor.signalWaitId)
      : undefined;
    if (
      !cursor ||
      [invocation, timer, signalWait].filter(Boolean).length !== 1
    ) {
      throw new ExecutionLedgerProjectionError(
        state.run.runId,
        'workflow creation state is incomplete',
      );
    }
    const coordinatorAuthority = eventSnapshots(
      state.events[0],
      state.run.runId,
    ).coordinatorAuthority;
    return {
      applied,
      ...(receipt
        ? { receipt: cloneJsonObject(receipt, 'workflow creation receipt') }
        : {}),
      run: cloneJsonObject(state.run, 'workflow run result'),
      workflowCursor: cloneJsonObject(cursor, 'workflow cursor result'),
      ...(coordinatorAuthority
        ? {
            coordinatorAuthority: cloneJsonObject(
              coordinatorAuthority,
              'workflow admission coordinator authority result',
            ),
          }
        : {}),
      ...(invocation
        ? {
            invocation: cloneJsonObject(
              invocation,
              'workflow invocation result',
            ),
          }
        : {}),
      ...(timer
        ? { timer: cloneJsonObject(timer, 'workflow timer result') }
        : {}),
      ...(signalWait
        ? {
            signalWait: cloneJsonObject(
              signalWait,
              'workflow signal-wait result',
            ),
          }
        : {}),
    };
  }

  /**
   * Create the first persisted continuation of one static workflow, headed by
   * an activity, timer, or signal wait.
   * @param {{runId: string, appId: string, revisionId: string, workflowId: string, definition: Record<string, any>, input?: any, callerMetadata?: Record<string, any>, cause?: Record<string, any>, scheduleAdmission?: unknown, runNow?: Record<string, any>, transitionId: string, actor?: {kind: string, id: string}, observedAt?: number}} options - Immutable workflow start.
   * @returns {Promise<Record<string, any>>} - Created or exactly deduplicated workflow.
   */
  async function createWorkflowRun(options) {
    const hasScheduleAdmission =
      options !== null &&
      typeof options === 'object' &&
      Object.prototype.hasOwnProperty.call(options, 'scheduleAdmission');
    const scheduleAdmission = hasScheduleAdmission
      ? options.scheduleAdmission
      : undefined;
    const serializableOptions = hasScheduleAdmission ? { ...options } : options;
    if (hasScheduleAdmission) delete serializableOptions.scheduleAdmission;
    const value = cloneBoundedJsonObject(
      serializableOptions,
      EXECUTION_LEDGER_MAX_REFERENCED_PAYLOAD_BYTES,
      'createWorkflowRun',
    );
    assertSupportedKeys(
      value,
      [
        'runId',
        'appId',
        'revisionId',
        'workflowId',
        'definition',
        'input',
        'callerMetadata',
        'cause',
        'runNow',
        'transitionId',
        'actor',
        'observedAt',
      ],
      'createWorkflowRun',
    );
    const runId = value.runId;
    assertWorkflowRunId(runId, 'createWorkflowRun.runId');
    const appId = value.appId;
    assertLogicalId(appId, 'createWorkflowRun.appId');
    const revisionId = value.revisionId;
    assertApplicationRevisionId(revisionId, 'createWorkflowRun.revisionId');
    const workflowId = value.workflowId;
    assertLogicalId(workflowId, 'createWorkflowRun.workflowId');
    const planPayload = normalizeWorkflowPlanPayload(
      {
        schemaVersion: WORKFLOW_EXECUTION_PAYLOAD_SCHEMA_VERSION,
        kind: WORKFLOW_PLAN_PAYLOAD_KIND,
        appId,
        revisionId,
        workflowId,
        definition: value.definition,
      },
      'createWorkflowRun.plan',
    );
    const startPayload = normalizeWorkflowStartPayload(
      {
        schemaVersion: WORKFLOW_EXECUTION_PAYLOAD_SCHEMA_VERSION,
        kind: WORKFLOW_START_PAYLOAD_KIND,
        input: Object.prototype.hasOwnProperty.call(value, 'input')
          ? value.input
          : {},
        callerMetadata: Object.prototype.hasOwnProperty.call(
          value,
          'callerMetadata',
        )
          ? value.callerMetadata
          : {},
      },
      'createWorkflowRun.start',
    );
    const firstStep = planPayload.definition.steps[0];
    if (
      firstStep.kind === 'activity' &&
      firstStep.activity === MANAGED_EFFECT_SUCCESSOR_ACTIVITY_ID
    ) {
      throw new TypeError(
        'createWorkflowRun cannot use the reserved managed-effect successor activity ID.',
      );
    }
    let preflightActivityRequest;
    if (firstStep.kind === 'activity') {
      let preflightInput;
      if (firstStep.input.kind === 'workflow-input') {
        preflightInput = startPayload.input;
      } else if (firstStep.input.kind === 'literal') {
        preflightInput = firstStep.input.value;
      } else {
        throw new TypeError(
          'createWorkflowRun first activity cannot select a prior step output.',
        );
      }
      preflightActivityRequest = normalizeWorkflowActivityRequest(
        {
          input: preflightInput,
          callerMetadata: startPayload.callerMetadata,
        },
        'createWorkflowRun.activityRequest',
      );
    }
    const transitionId = assertOpaqueId(
      value.transitionId,
      'createWorkflowRun.transitionId',
    );
    const actor = normalizeActor(value.actor);
    const cause = Object.prototype.hasOwnProperty.call(value, 'cause')
      ? normalizeScheduleRunCause(value.cause, {
          appId,
          label: 'createWorkflowRun.cause',
        })
      : undefined;
    if ((cause !== undefined) !== hasScheduleAdmission) {
      throw new TypeError(
        'createWorkflowRun cause and scheduleAdmission must be provided together.',
      );
    }
    // This creation actor identifies off-calendar work in verified history.
    // Ordinary workflow starts must never be able to claim schedule credit.
    if (
      actor.kind === 'resident-run-now' &&
      (cause || !Object.hasOwn(value, 'runNow'))
    ) {
      throw new TypeError(
        'The resident-run-now actor requires a manual schedule admission.',
      );
    }
    const observedAt = normalizeObservedAt(
      Object.prototype.hasOwnProperty.call(value, 'observedAt')
        ? value.observedAt
        : now(),
      'createWorkflowRun.observedAt',
    );
    const requested = {
      planPayload,
      startPayload,
      actor,
      ...(cause === undefined ? {} : { cause }),
    };
    const verifyManualRunNowRequest = async () => {
      if (!Object.hasOwn(value, 'runNow') || cause) return;
      const requestId = value.runNow?.requestId;
      const scheduleId = value.runNow?.cursor?.scheduleId;
      const retained =
        typeof requestId === 'string'
          ? await readRunNow(appId, requestId)
          : null;
      if (
        !retained ||
        retained.decision !== 'created' ||
        retained.originId !== requestId ||
        retained.runId !== runId ||
        retained.scheduleId !== scheduleId ||
        retained.revisionId !== revisionId ||
        retained.definitionId !== actor.id ||
        retained.workflowId !== workflowId
      ) {
        throw new ExecutionLedgerProjectionError(
          runId,
          'run-now workflow run exists without its request record',
        );
      }
    };

    const existing = await readVerifiedRun(runId);
    if (existing) {
      const creation = await getMatchingWorkflowCreation(existing, requested);
      if (!creation || !existing.workflowCursor) {
        throw new ExecutionLedgerRunConflictError(runId);
      }
      await verifyManualRunNowRequest();
      if (cause) {
        const scheduleReconciliation = await reconcileScheduleAdmission(
          scheduleAdmission,
          {
            appId,
            revisionId,
            scheduleId: cause.scheduleId,
            definitionId: cause.definitionId,
            workflowId,
            planId: existing.workflowCursor.planId,
            runId,
            cause,
          },
        );
        if (scheduleReconciliation.status === 'absent') {
          throw new ExecutionLedgerProjectionError(
            runId,
            'scheduled workflow run exists without its occurrence projection',
          );
        }
        if (scheduleReconciliation.status !== 'exact') {
          throw new ExecutionLedgerRunConflictError(runId);
        }
        assertScheduledAdmissionAuthority(
          runId,
          creation,
          scheduleReconciliation.occurrence,
        );
      }
      const requestDigest = createWorkflowRunRequestDigest({
        runId,
        activation: workflowCreationActivationDigest(creation),
        transitionId,
        actor,
        appId,
        revisionId,
        workflowId,
        planId: creation.workflowCursor.planId,
        planRef: creation.workflowCursor.planRef,
        startRef: creation.workflowCursor.startRef,
        trigger: creation.run.trigger,
      });
      const receipt = await getTransitionReceipt(runId, transitionId);
      if (receipt && receipt.request_digest !== requestDigest) {
        throw new ExecutionLedgerTransitionConflictError(runId, transitionId);
      }
      if (!resolvedCoordinatorAuthority) {
        try {
          await repairReadyWork({ appId, revisionId, runId });
        } catch (error) {
          if (!(error instanceof ExecutionLedgerConflictError)) throw error;
        }
      }
      return workflowCreationResult(existing, receipt, false);
    }

    const coordinatorAdmissionFence =
      cause === undefined
        ? await prepareCoordinatorAdmissionFence(appId, revisionId)
        : undefined;
    const admissionFence = await prepareLocalAdmissionFence(appId, revisionId);

    const planRef = await putVerifiedPayload(payloadStore, {
      value: planPayload,
      payloadSchema: WORKFLOW_PLAN_PAYLOAD_SCHEMA,
      label: 'createWorkflowRun.planRef',
    });
    const startRef = await putVerifiedPayload(payloadStore, {
      value: startPayload,
      payloadSchema: WORKFLOW_START_PAYLOAD_SCHEMA,
      label: 'createWorkflowRun.startRef',
    });
    const materialized = materializeFirstWorkflowStep({
      runId,
      planPayload,
      planRef,
      startPayload,
      startRef,
      observedAt,
    });
    let activityRequestRef;
    if (materialized.nextActivity) {
      if (
        !hasSameCanonicalJson(
          materialized.nextActivity.activityRequest,
          preflightActivityRequest,
        )
      ) {
        throw new TypeError(
          'createWorkflowRun activity materialization changed its preflight request.',
        );
      }
      activityRequestRef = await putVerifiedPayload(payloadStore, {
        value: materialized.nextActivity.activityRequest,
        payloadSchema: ACTIVITY_REQUEST_PAYLOAD_SCHEMA,
        label: 'createWorkflowRun.activityRequestRef',
      });
    }
    const trigger = normalizeRunTrigger(
      {
        kind: 'workflow',
        workflowId,
        planId: materialized.planId,
        planRef,
        ...(cause === undefined ? {} : { cause }),
      },
      appId,
    );
    const run = {
      schemaVersion: EXECUTION_LEDGER_SCHEMA_VERSION,
      runId,
      appId,
      revisionId,
      trigger,
      requestRef: startRef,
      status: RunStatus.RUNNING,
      version: 1,
      lastSequence: 1,
      createdAt: observedAt,
      updatedAt: observedAt,
    };
    const workflowCursor = materialized.cursor;
    const invocation = materialized.nextActivity
      ? {
          schemaVersion: EXECUTION_LEDGER_SCHEMA_VERSION,
          runId,
          invocationId: materialized.nextActivity.invocationId,
          appId,
          revisionId,
          activityId: materialized.nextActivity.activityId,
          requestRef: activityRequestRef,
          status: InvocationStatus.RUNNABLE,
          generation: 0,
          version: 1,
          lastSequence: 1,
          createdAt: observedAt,
          updatedAt: observedAt,
          workflow: {
            workflowId,
            planId: materialized.planId,
            continuationId: materialized.nextActivity.continuationId,
            stepId: workflowCursor.stepId,
            stepIndex: workflowCursor.stepIndex,
          },
        }
      : undefined;
    const timer = materialized.nextTimer
      ? createWaitingWorkflowTimerSnapshot(
          run,
          workflowCursor,
          materialized.nextTimer,
          1,
          observedAt,
        )
      : undefined;
    const signalWait = materialized.nextSignalWait
      ? createWaitingWorkflowSignalSnapshot(
          run,
          workflowCursor,
          materialized.nextSignalWait,
          1,
          observedAt,
        )
      : undefined;
    const activation = workflowCreationActivationDigest({
      ...(invocation ? { invocation } : {}),
      ...(timer ? { timer } : {}),
      ...(signalWait ? { signalWait } : {}),
    });
    const requestDigest = createWorkflowRunRequestDigest({
      runId,
      activation,
      transitionId,
      actor,
      appId,
      revisionId,
      workflowId,
      planId: materialized.planId,
      planRef,
      startRef,
      trigger,
    });
    const scheduleExpected = cause
      ? {
          appId,
          revisionId,
          scheduleId: cause.scheduleId,
          definitionId: cause.definitionId,
          workflowId,
          planId: materialized.planId,
          runId,
          cause,
        }
      : undefined;
    const resolvedScheduleMutation = cause
      ? resolveScheduleAdmission(scheduleAdmission, scheduleExpected)
      : undefined;
    if (resolvedScheduleMutation?.mode === 'replay') {
      throw new ExecutionLedgerProjectionError(
        runId,
        'scheduled workflow occurrence exists without its workflow run',
      );
    }
    // The request that asked for this run commits with it or not at all.
    const runNowStart = Object.hasOwn(value, 'runNow')
      ? prepareRunNowStart(value.runNow, {
          appId,
          revisionId,
          workflowId,
          planId: materialized.planId,
          runId,
          actor,
          cause,
          startPayload,
          observedAt,
          coordinatorAuthority: resolvedCoordinatorAuthority,
        })
      : undefined;
    const scheduleMutation =
      resolvedScheduleMutation?.mode === 'create' || runNowStart
        ? {
            conditionChecks: [
              ...(resolvedScheduleMutation?.conditionChecks ?? []),
              ...(runNowStart?.conditionChecks ?? []),
            ],
            putRequests: [
              ...(resolvedScheduleMutation?.putRequests ?? []),
              ...(runNowStart?.putRequests ?? []),
            ],
          }
        : undefined;
    const admissionCoordinatorAuthority = cause
      ? resolvedScheduleMutation?.coordinatorAuthority
      : resolvedCoordinatorAuthority;
    const event = createEventRecord(
      runId,
      1,
      transitionId,
      requestDigest,
      'workflow-run-created',
      observedAt,
      actor,
      { coordinatorEpoch: 0, invocationGeneration: 0 },
      {
        run,
        workflowCursor,
        ...(invocation ? { invocation } : {}),
        ...(timer ? { timer } : {}),
        ...(signalWait ? { signalWait } : {}),
        ...(admissionCoordinatorAuthority === undefined
          ? {}
          : { coordinatorAuthority: admissionCoordinatorAuthority }),
      },
    );

    try {
      await appendTransition({
        state: null,
        runId,
        transitionId,
        requestDigest,
        event,
        nextRun: run,
        ...(invocation ? { nextInvocation: invocation } : {}),
        ...(timer ? { nextTimer: timer } : {}),
        ...(signalWait ? { nextSignalWait: signalWait } : {}),
        nextWorkflowCursor: workflowCursor,
        conditionChecks: [
          admissionFence,
          ...(coordinatorAdmissionFence ? [coordinatorAdmissionFence] : []),
        ],
        ...(scheduleMutation ? { scheduleMutation } : {}),
      });
    } catch (error) {
      if (!scheduleExpected && !isConditionalCheckFailed(error)) throw error;
      let raced = await readVerifiedRun(runId);
      let scheduleReconciliation = scheduleExpected
        ? await reconcileScheduleAdmission(scheduleAdmission, scheduleExpected)
        : undefined;
      if (!raced && scheduleReconciliation?.status === 'exact') {
        raced = await readVerifiedRun(runId);
      } else if (
        raced &&
        scheduleExpected &&
        scheduleReconciliation?.status === 'absent'
      ) {
        scheduleReconciliation = await reconcileScheduleAdmission(
          scheduleAdmission,
          scheduleExpected,
        );
      }
      if (raced) {
        const racedCreation = await getMatchingWorkflowCreation(
          raced,
          requested,
        );
        if (
          racedCreation &&
          raced.workflowCursor &&
          (!scheduleReconciliation || scheduleReconciliation.status === 'exact')
        ) {
          if (scheduleReconciliation) {
            assertScheduledAdmissionAuthority(
              runId,
              racedCreation,
              scheduleReconciliation.occurrence,
            );
          }
          await verifyManualRunNowRequest();
          const racedRequestDigest = createWorkflowRunRequestDigest({
            runId,
            activation: workflowCreationActivationDigest(racedCreation),
            transitionId,
            actor,
            appId,
            revisionId,
            workflowId,
            planId: racedCreation.workflowCursor.planId,
            planRef: racedCreation.workflowCursor.planRef,
            startRef: racedCreation.workflowCursor.startRef,
            trigger: racedCreation.run.trigger,
          });
          const receipt = await getTransitionReceipt(runId, transitionId);
          if (receipt && receipt.request_digest !== racedRequestDigest) {
            throw new ExecutionLedgerTransitionConflictError(
              runId,
              transitionId,
            );
          }
          if (!resolvedCoordinatorAuthority) {
            try {
              await repairReadyWork({ appId, revisionId, runId });
            } catch (repairError) {
              if (!(repairError instanceof ExecutionLedgerConflictError)) {
                throw repairError;
              }
            }
          }
          return workflowCreationResult(raced, receipt, false);
        }
        if (
          racedCreation &&
          raced.workflowCursor &&
          scheduleReconciliation?.status === 'absent'
        ) {
          throw new ExecutionLedgerProjectionError(
            runId,
            'scheduled workflow run exists without its occurrence projection',
          );
        }
      }
      if (!raced && scheduleReconciliation?.status === 'exact') {
        throw new ExecutionLedgerProjectionError(
          runId,
          'scheduled workflow occurrence exists without its workflow run',
        );
      }
      if (isConditionalCheckFailed(error)) {
        await assertCurrentCoordinatorAuthority();
      }
      if (raced) throw new ExecutionLedgerRunConflictError(runId);
      if (scheduleReconciliation?.status === 'conflict') {
        throw new ExecutionLedgerRunConflictError(runId);
      }
      if (!isConditionalCheckFailed(error)) throw error;
      await prepareCoordinatorAdmissionFence(appId, revisionId);
      await prepareLocalAdmissionFence(appId, revisionId);
      throw new ExecutionLedgerConflictError(runId);
    }

    const next = await readVerifiedRun(runId);
    if (!next) {
      throw new ExecutionLedgerProjectionError(
        runId,
        'created workflow run missing',
      );
    }
    const receipt = await getTransitionReceipt(runId, transitionId);
    if (!receipt) {
      throw new ExecutionLedgerProjectionError(
        runId,
        'created workflow transition missing',
      );
    }
    if (scheduleExpected) {
      const scheduleReconciliation = await reconcileScheduleAdmission(
        scheduleAdmission,
        scheduleExpected,
      );
      if (scheduleReconciliation.status === 'absent') {
        throw new ExecutionLedgerProjectionError(
          runId,
          'created scheduled workflow occurrence missing',
        );
      }
      if (scheduleReconciliation.status !== 'exact') {
        throw new ExecutionLedgerRunConflictError(runId);
      }
      const creation = await getMatchingWorkflowCreation(next, requested);
      if (!creation) {
        throw new ExecutionLedgerProjectionError(
          runId,
          'created scheduled workflow admission is unavailable',
        );
      }
      assertScheduledAdmissionAuthority(
        runId,
        creation,
        scheduleReconciliation.occurrence,
      );
    }
    return workflowCreationResult(next, receipt, true);
  }

  return { createManualRun, createWorkflowRun };
};

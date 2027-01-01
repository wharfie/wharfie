import {
  ACTIVITY_PROTOCOL_NAME,
  ACTIVITY_PROTOCOL_VERSION,
  validateActivityProtocolHostFrame,
} from '../../contracts/activity-protocol.js';
import { cloneJsonObject } from '../../contracts/json-value.js';
import { CONDITION_TYPE, KEY_TYPE } from '../../storage/base.js';
import { comparePortablePageKeys } from '../../storage/utils.js';
import {
  EffectStatus,
  ExecutionLedgerConflictError,
  ExecutionLedgerProjectionError,
  assertOpaqueId,
  cloneReferencedPayload,
  hasSameCanonicalJson,
  verifyManagedEffectOutcome,
} from '../records/execution-ledger-contract.js';
import {
  EXECUTION_LEDGER_RUN_DIRECTORY_SORT_KEY_PREFIX,
  createExecutionLedgerRunDirectoryScope,
} from '../records/run-directory.js';
import {
  assertWorkflowSignalWaitId,
  assertWorkflowTimerId,
} from '../records/workflow-execution-contract.js';
import { observeWorkloadRun } from '../records/workload-health.js';
import {
  createRunDirectoryCursor,
  createRunDirectoryPageItem,
  normalizeRunDirectoryPageOptions,
  parseRunDirectoryCursor,
} from './cursors.js';
import { eventSnapshots } from './events.js';
import { pkEq } from './history.js';
import { readRunOutputActivityTerminal } from './output.js';
import { createLedgerPayloadReader } from './payloads.js';
import {
  KEY_NAME,
  SORT_KEY_NAME,
  assertRunDirectoryMatchesRun,
  attemptMapKey,
  effectMapKey,
  normalizeRunDirectoryRecord,
} from './snapshots.js';

const RUN_DIRECTORY_MAX_ROW_RETRIES = 10;

/**
 * @typedef {{
 *   db: Pick<import('../../storage/base.js').DBClient, 'get' | 'queryPage'>,
 *   resolvedTableName: string,
 *   payloadStore: Parameters<typeof import('./payloads.js').createLedgerPayloadReader>[0],
 *   effectVerifierRegistry: ReturnType<typeof import('../records/execution-ledger-contract.js').normalizeEffectEvidenceVerifiers>,
 * } &
 * Pick<ReturnType<typeof import('./history.js').bindHistory>, 'readVerifiedRun'>} QueriesCapabilities
 */

// Expose scoped queries over verified runs and directory rows.
export const bindQueries = (
  /** @type {QueriesCapabilities} */ {
    db,
    resolvedTableName,
    payloadStore,
    readVerifiedRun,
    effectVerifierRegistry,
  },
) => {
  /**
   * Collect declared workload progress from one already-verified fold using
   * that fold's own payload reader so verified evidence costs no extra read.
   * @param {import('../records/workload-health.js').WorkloadScan | undefined} workloads - Optional workload collector.
   * @param {{run: Record<string, any>, events: Record<string, any>[], invocations: Map<string, Record<string, any>>}} state - Verified run fold.
   * @param {ReturnType<typeof createLedgerPayloadReader>} payloadReader - Verified reader created for this fold alone.
   * @returns {Promise<void>}
   */
  async function observeWorkloadState(workloads, state, payloadReader) {
    if (!workloads) return;
    await observeWorkloadRun(workloads, state, async (invocation) => {
      const terminal = await readRunOutputActivityTerminal(
        state,
        invocation,
        payloadReader,
      );
      return terminal.result;
    });
  }

  /**
   * A live run can commit after its page was read. Its directory row changes
   * in the same transaction, while the row's key never does. Refresh only that
   * row: verifying the rest of the page again takes longer than the next
   * transition of a busy run, so a page-wide retry need never succeed.
   * @param {Record<string, any>} listed - Normalized row from the page.
   * @param {import('../records/workload-health.js').WorkloadScan} [workloads] - Collects declared progress from this fold.
   * @returns {Promise<Record<string, any>>} - Row that matches its verified run.
   */
  async function readVerifiedRunDirectoryRow(listed, workloads) {
    const runId = listed.ledger_run_id;
    let directory = listed;
    for (let retry = 1; ; retry += 1) {
      if (retry > 1) {
        const row = await db.get({
          tableName: resolvedTableName,
          keyName: KEY_NAME,
          keyValue: listed[KEY_NAME],
          sortKeyName: SORT_KEY_NAME,
          sortKeyValue: listed[SORT_KEY_NAME],
          consistentRead: true,
        });
        if (!row) {
          throw new ExecutionLedgerProjectionError(
            runId,
            'run directory row missing',
          );
        }
        directory = normalizeRunDirectoryRecord(row, listed.app_id);
      }
      const payloadReader = createLedgerPayloadReader(payloadStore, runId);
      let state;
      try {
        // A commit during the paged query also invalidates the directory row.
        // Refresh both within the same retry budget, without nested retries.
        state = await readVerifiedRun(runId, payloadReader, 1);
      } catch (error) {
        if (
          !(error instanceof ExecutionLedgerConflictError) ||
          error.runId !== runId ||
          retry >= RUN_DIRECTORY_MAX_ROW_RETRIES
        ) {
          throw error;
        }
        continue;
      }
      if (!state) {
        throw new ExecutionLedgerProjectionError(
          runId,
          'directory run missing',
        );
      }
      try {
        assertRunDirectoryMatchesRun(directory, state.run);
      } catch (error) {
        if (retry >= RUN_DIRECTORY_MAX_ROW_RETRIES) throw error;
        continue;
      }
      await observeWorkloadState(workloads, state, payloadReader);
      return directory;
    }
  }

  /**
   * Read a bounded, redacted page of one application's durable run history.
   * The directory is only a locator: every row is matched to a fully rebuilt
   * run projection before it is returned. This is deliberately not a ready
   * queue and has no scheduling or cancellation authority.
   * @param {{appId: string, limit?: number, cursor?: string}} options - Scoped page request.
   * @param {import('../records/workload-health.js').WorkloadScan} [workloads] - Collects declared progress. The page itself never contains it.
   * @returns {Promise<{items: ReturnType<typeof createRunDirectoryPageItem>[], nextCursor?: string}>} - Verified history page.
   */
  async function listRuns(options, workloads) {
    if (typeof db.queryPage !== 'function') {
      throw new Error(
        'createExecutionLedger requires a DB client with queryPage for run history.',
      );
    }
    const request = normalizeRunDirectoryPageOptions(options);
    const scope = createExecutionLedgerRunDirectoryScope({
      appId: request.appId,
    });
    const startAfter = parseRunDirectoryCursor(request.cursor, scope);
    if (startAfter !== undefined) {
      const cursorRow = await db.get({
        tableName: resolvedTableName,
        keyName: KEY_NAME,
        keyValue: scope.directoryId,
        sortKeyName: SORT_KEY_NAME,
        sortKeyValue: startAfter,
        consistentRead: true,
      });
      if (!cursorRow) {
        throw new TypeError(
          'listRuns.cursor no longer identifies a durable run-history boundary.',
        );
      }
      normalizeRunDirectoryRecord(cursorRow, request.appId);
    }

    const page = await db.queryPage({
      tableName: resolvedTableName,
      consistentRead: true,
      keyConditions: [
        pkEq(KEY_NAME, scope.directoryId),
        {
          keyType: KEY_TYPE.SORT,
          conditionType: CONDITION_TYPE.BEGINS_WITH,
          propertyName: SORT_KEY_NAME,
          propertyValue: EXECUTION_LEDGER_RUN_DIRECTORY_SORT_KEY_PREFIX,
        },
      ],
      limit: request.limit,
      ...(startAfter === undefined ? {} : { startAfter }),
    });
    if (
      !page ||
      typeof page !== 'object' ||
      !Array.isArray(page.items) ||
      page.items.length > request.limit
    ) {
      throw new Error('DB queryPage returned an invalid run-history page.');
    }

    /** @type {Record<string, any>[]} */
    const directories = [];
    let previousSortKey = startAfter;
    const seenRunIds = new Set();
    for (const raw of page.items) {
      const directory = normalizeRunDirectoryRecord(raw, request.appId);
      const sortKey = directory[SORT_KEY_NAME];
      if (
        (previousSortKey !== undefined &&
          comparePortablePageKeys(sortKey, previousSortKey) <= 0) ||
        seenRunIds.has(directory.ledger_run_id)
      ) {
        throw new ExecutionLedgerProjectionError(
          directory.ledger_run_id,
          'run directory page order',
        );
      }
      previousSortKey = sortKey;
      seenRunIds.add(directory.ledger_run_id);
      directories.push(directory);
    }
    const nextStartAfter = page.nextStartAfter;
    if (
      nextStartAfter !== undefined &&
      (typeof nextStartAfter !== 'string' ||
        directories.length === 0 ||
        nextStartAfter !== directories[directories.length - 1][SORT_KEY_NAME])
    ) {
      throw new Error('DB queryPage returned an invalid run-history cursor.');
    }

    const verified = [];
    for (const directory of directories) {
      verified.push(await readVerifiedRunDirectoryRow(directory, workloads));
    }
    return {
      items: verified.map(createRunDirectoryPageItem),
      ...(nextStartAfter === undefined
        ? {}
        : { nextCursor: createRunDirectoryCursor(scope, nextStartAfter) }),
    };
  }

  /**
   * @param {string} runId - Run identity.
   * @returns {Promise<Record<string, any> | null>} - Current run projection after an event/projection verification.
   */
  async function getRun(runId) {
    const normalizedRunId = assertOpaqueId(runId, 'runId');
    const state = await readVerifiedRun(normalizedRunId);
    return state ? cloneJsonObject(state.run, 'run') : null;
  }

  /**
   * @param {string} runId - Run identity.
   * @param {string} invocationId - Invocation identity.
   * @returns {Promise<Record<string, any> | null>} - Current invocation projection after verification.
   */
  async function getInvocation(runId, invocationId) {
    const normalizedRunId = assertOpaqueId(runId, 'runId');
    const normalizedInvocationId = assertOpaqueId(invocationId, 'invocationId');
    const state = await readVerifiedRun(normalizedRunId);
    const invocation = state?.invocations.get(normalizedInvocationId);
    return invocation ? cloneJsonObject(invocation, 'invocation') : null;
  }

  /**
   * @param {string} runId - Run identity.
   * @param {string} timerId - Timer identity.
   * @returns {Promise<Record<string, any> | null>} - Verified timer snapshot.
   */
  async function getWorkflowTimer(runId, timerId) {
    const normalizedRunId = assertOpaqueId(runId, 'runId');
    assertWorkflowTimerId(timerId, 'timerId');
    const normalizedTimerId = timerId;
    const timer = (await readVerifiedRun(normalizedRunId))?.timers.get(
      normalizedTimerId,
    );
    return timer ? cloneJsonObject(timer, 'workflow timer') : null;
  }

  /**
   * @param {string} runId - Run identity.
   * @param {string} signalWaitId - Signal-wait identity.
   * @returns {Promise<Record<string, any> | null>} - Verified signal-wait snapshot.
   */
  async function getWorkflowSignalWait(runId, signalWaitId) {
    const normalizedRunId = assertOpaqueId(runId, 'runId');
    assertWorkflowSignalWaitId(signalWaitId, 'signalWaitId');
    const normalizedWaitId = signalWaitId;
    const wait = (await readVerifiedRun(normalizedRunId))?.signalWaits.get(
      normalizedWaitId,
    );
    return wait ? cloneJsonObject(wait, 'workflow signal wait') : null;
  }

  /**
   * @param {string} runId - Run identity.
   * @param {string} deliveryId - Signal-delivery identity.
   * @returns {Promise<Record<string, any> | null>} - Verified signal-delivery snapshot.
   */
  async function getWorkflowSignalDelivery(runId, deliveryId) {
    const normalizedRunId = assertOpaqueId(runId, 'runId');
    const normalizedDeliveryId = assertOpaqueId(deliveryId, 'deliveryId');
    const delivery = (
      await readVerifiedRun(normalizedRunId)
    )?.signalDeliveries.get(normalizedDeliveryId);
    return delivery
      ? cloneJsonObject(delivery, 'workflow signal delivery')
      : null;
  }

  /**
   * Read one manual invocation's immutable request and its exact creation
   * actor after verifying the complete event stream, every projection, and
   * the referenced request bytes. The creation actor is required when a
   * resident owner replays `createManualRun`: changing it would change the
   * immutable creation receipt instead of reaching the retained request.
   * @param {string} runId - Run identity.
   * @param {string} invocationId - Invocation identity.
   * @returns {Promise<{run: Record<string, any>, invocation: Record<string, any>, request: {input: any, callerMetadata: Record<string, any>}, actor: {kind: string, id: string}} | null>} - Verified manual request authority, or null when the run or invocation does not exist.
   */
  async function readManualRunRequest(runId, invocationId) {
    const normalizedRunId = assertOpaqueId(runId, 'runId');
    const normalizedInvocationId = assertOpaqueId(invocationId, 'invocationId');
    const state = await readVerifiedRun(normalizedRunId);
    const invocation = state?.invocations.get(normalizedInvocationId);
    if (!state || !invocation) return null;

    const creationEvent = state.events[0];
    if (
      state.run.trigger?.kind !== 'manual' ||
      creationEvent?.sequence !== 1 ||
      creationEvent?.type !== 'manual-run-created'
    ) {
      throw new ExecutionLedgerProjectionError(
        normalizedRunId,
        'manual run creation authority is unavailable',
      );
    }
    const creation = eventSnapshots(creationEvent, normalizedRunId);
    if (
      creation.run.runId !== state.run.runId ||
      creation.invocation.invocationId !== normalizedInvocationId ||
      !hasSameCanonicalJson(
        creation.invocation.requestRef,
        invocation.requestRef,
      )
    ) {
      throw new ExecutionLedgerProjectionError(
        normalizedRunId,
        'manual run creation authority disagrees with invocation',
      );
    }
    const request = await createLedgerPayloadReader(
      payloadStore,
      normalizedRunId,
    ).readActivityRequest(invocation.requestRef);
    return {
      run: cloneJsonObject(state.run, 'manual request run'),
      invocation: cloneJsonObject(invocation, 'manual request invocation'),
      request: {
        input: cloneReferencedPayload(request.input, 'manual request input'),
        callerMetadata: cloneJsonObject(
          request.callerMetadata,
          'manual request caller metadata',
        ),
      },
      actor: {
        kind: creationEvent.actor.kind,
        id: creationEvent.actor.id,
      },
    };
  }

  /**
   * @param {string} runId - Run identity.
   * @param {string} invocationId - Invocation identity.
   * @param {string} attemptId - Attempt identity.
   * @returns {Promise<Record<string, any> | null>} - Current retained attempt projection after verification.
   */
  async function getAttempt(runId, invocationId, attemptId) {
    const normalizedRunId = assertOpaqueId(runId, 'runId');
    const normalizedInvocationId = assertOpaqueId(invocationId, 'invocationId');
    const normalizedAttemptId = assertOpaqueId(attemptId, 'attemptId');
    const state = await readVerifiedRun(normalizedRunId);
    const attempt = state?.attempts.get(
      attemptMapKey(normalizedInvocationId, normalizedAttemptId),
    );
    return attempt ? cloneJsonObject(attempt, 'attempt') : null;
  }

  /**
   * @param {string} runId - Run identity.
   * @param {string} invocationId - Invocation identity.
   * @param {string} effectId - Logical effect identity.
   * @returns {Promise<Record<string, any> | null>} - Current retained effect projection after verification.
   */
  async function getEffect(runId, invocationId, effectId) {
    const normalizedRunId = assertOpaqueId(runId, 'runId');
    const normalizedInvocationId = assertOpaqueId(invocationId, 'invocationId');
    const normalizedEffectId = assertOpaqueId(effectId, 'effectId');
    const state = await readVerifiedRun(normalizedRunId);
    const effect = state?.effects.get(
      effectMapKey(normalizedInvocationId, normalizedEffectId),
    );
    return effect ? cloneJsonObject(effect, 'effect') : null;
  }

  /**
   * Read the immutable logical request and, when terminal, reverify and expose
   * the exact Activity Protocol result that may be redelivered after response
   * loss. A terminal projection alone is never sufficient authority: this
   * method rehashes both payload references and reruns the versioned verifier.
   * @param {string} runId - Run identity.
   * @param {string} invocationId - Invocation identity.
   * @param {string} effectId - Logical effect identity.
   * @returns {Promise<{run: Record<string, any>, invocation: Record<string, any>, attempt: Record<string, any>, effect: Record<string, any>, request: Record<string, any>, outcome?: Record<string, any>, resultFrame?: Readonly<Record<string, any>>}|null>} - Verified resumable delivery state.
   */
  async function readManagedEffectDelivery(runId, invocationId, effectId) {
    const normalizedRunId = assertOpaqueId(runId, 'runId');
    const normalizedInvocationId = assertOpaqueId(invocationId, 'invocationId');
    const normalizedEffectId = assertOpaqueId(effectId, 'effectId');
    const state = await readVerifiedRun(normalizedRunId);
    const invocation = state?.invocations.get(normalizedInvocationId);
    const effect = state?.effects.get(
      effectMapKey(normalizedInvocationId, normalizedEffectId),
    );
    if (!state || !invocation || !effect) return null;
    const attempt = state.attempts.get(
      attemptMapKey(normalizedInvocationId, effect.requestedBy.attemptId),
    );
    if (!attempt) {
      throw new ExecutionLedgerProjectionError(
        normalizedRunId,
        'managed effect attempt is unavailable',
      );
    }
    const payloadReader = createLedgerPayloadReader(
      payloadStore,
      normalizedRunId,
    );
    const request = await payloadReader.readManagedEffectRequest(
      effect.requestRef,
    );
    const result = {
      run: cloneJsonObject(state.run, 'managed effect run'),
      invocation: cloneJsonObject(invocation, 'managed effect invocation'),
      attempt: cloneJsonObject(attempt, 'managed effect attempt'),
      effect: cloneJsonObject(effect, 'managed effect'),
      request: cloneJsonObject(request, 'managed effect request'),
    };
    if (
      ![EffectStatus.COMPLETED, EffectStatus.FAILED].includes(effect.status)
    ) {
      return result;
    }
    if (!effect.outcomeRef || !effect.startedBy) {
      throw new ExecutionLedgerProjectionError(
        normalizedRunId,
        'terminal managed effect lacks outcome authority',
      );
    }
    const outcome = await payloadReader.readManagedEffectOutcome(
      effect.outcomeRef,
    );
    try {
      verifyManagedEffectOutcome(
        effectVerifierRegistry,
        effect,
        request,
        outcome,
        'managed effect redelivery outcome',
      );
    } catch {
      throw new ExecutionLedgerProjectionError(
        normalizedRunId,
        'managed effect redelivery evidence is invalid',
      );
    }
    const resultFrame = validateActivityProtocolHostFrame(
      {
        protocol: ACTIVITY_PROTOCOL_NAME,
        protocolVersion: ACTIVITY_PROTOCOL_VERSION,
        type: 'effect-result',
        attemptId: effect.startedBy.attemptId,
        effectId: effect.effectId,
        ok: outcome.ok,
        ...(outcome.ok ? { result: outcome.result } : { error: outcome.error }),
        substantiatedReplayProperties: outcome.substantiatedReplayProperties,
        evidence: outcome.evidence,
      },
      'managed effect redelivery result',
    );
    return {
      ...result,
      outcome: cloneJsonObject(outcome, 'managed effect outcome'),
      resultFrame,
    };
  }

  /**
   * @param {string} runId - Run identity.
   * @returns {Promise<Record<string, any>[]>} - Immutable event stream after verification.
   */
  async function getEvents(runId) {
    const normalizedRunId = assertOpaqueId(runId, 'runId');
    const state = await readVerifiedRun(normalizedRunId);
    return state
      ? state.events.map((event) => cloneJsonObject(event, 'event'))
      : [];
  }

  /**
   * Verify and expose a fully rebuilt run view for recovery/inspection. A
   * projection mismatch rejects rather than authorizing any later mutation.
   * @param {string} runId - Run identity.
   * @param {import('../records/workload-health.js').WorkloadScan} [workloads] - Collects declared progress when this fold sees a terminal run. The returned view never contains it.
   * @returns {Promise<{head: Record<string, any>, run: Record<string, any>, workflowCursor?: Record<string, any>, invocations: Record<string, any>[], timers: Record<string, any>[], signalWaits: Record<string, any>[], signalDeliveries: Record<string, any>[], attempts: Record<string, any>[], effects: Record<string, any>[], events: Record<string, any>[]}|null>} - Rebuilt run view.
   */
  async function rebuildRun(runId, workloads) {
    const normalizedRunId = assertOpaqueId(runId, 'runId');
    const payloadReader = createLedgerPayloadReader(
      payloadStore,
      normalizedRunId,
    );
    const state = await readVerifiedRun(normalizedRunId, payloadReader);
    if (!state) return null;
    await observeWorkloadState(workloads, state, payloadReader);
    return {
      head: cloneJsonObject(state.head, 'run head'),
      run: cloneJsonObject(state.run, 'run'),
      ...(state.workflowCursor
        ? {
            workflowCursor: cloneJsonObject(
              state.workflowCursor,
              'workflow cursor',
            ),
          }
        : {}),
      invocations: [...state.invocations.values()]
        .sort((left, right) =>
          left.invocationId < right.invocationId
            ? -1
            : left.invocationId > right.invocationId
              ? 1
              : 0,
        )
        .map((invocation) => cloneJsonObject(invocation, 'invocation')),
      timers: [...state.timers.values()]
        .sort((left, right) => left.timerId.localeCompare(right.timerId))
        .map((timer) => cloneJsonObject(timer, 'workflow timer')),
      signalWaits: [...state.signalWaits.values()]
        .sort((left, right) =>
          left.signalWaitId.localeCompare(right.signalWaitId),
        )
        .map((wait) => cloneJsonObject(wait, 'workflow signal wait')),
      signalDeliveries: [...state.signalDeliveries.values()]
        .sort((left, right) => left.deliveryId.localeCompare(right.deliveryId))
        .map((delivery) =>
          cloneJsonObject(delivery, 'workflow signal delivery'),
        ),
      attempts: [...state.attempts.values()]
        .sort((left, right) =>
          left.attemptId < right.attemptId
            ? -1
            : left.attemptId > right.attemptId
              ? 1
              : 0,
        )
        .map((attempt) => cloneJsonObject(attempt, 'attempt')),
      effects: [...state.effects.values()]
        .sort((left, right) => {
          const leftKey = effectMapKey(left.invocationId, left.effectId);
          const rightKey = effectMapKey(right.invocationId, right.effectId);
          return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
        })
        .map((effect) => cloneJsonObject(effect, 'effect')),
      events: state.events.map((event) => cloneJsonObject(event, 'event')),
    };
  }

  return {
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
  };
};

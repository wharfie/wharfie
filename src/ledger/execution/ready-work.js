import { assertApplicationRevisionId } from '../../contracts/application-revision.js';
import { cloneBoundedJsonObject } from '../../contracts/json-value.js';
import { assertLogicalId } from '../../contracts/logical-id.js';
import { comparePortablePageKeys } from '../../storage/utils.js';
import {
  EXECUTION_LEDGER_MAX_INLINE_PAYLOAD_BYTES,
  ExecutionLedgerConflictError,
  ExecutionLedgerNotFoundError,
  ExecutionLedgerProjectionError,
  assertOpaqueId,
  hasSameCanonicalJson,
} from '../records/execution-ledger-contract.js';
import {
  EXECUTION_LEDGER_READY_WORK_SORT_KEY_PREFIX,
  createExecutionLedgerReadyWorkRecord,
  createExecutionLedgerReadyWorkScope,
  normalizeExecutionLedgerReadyWorkRecord,
  parseExecutionLedgerReadyWorkSortKey,
} from '../records/ready-work.js';
import { isConditionalCheckFailed } from './commit.js';
import {
  createReadyWorkCursor,
  createReadyWorkPageItem,
  normalizeReadyWorkPageOptions,
  parseReadyWorkCursor,
} from './cursors.js';
import { pkEq, skBegins } from './history.js';
import {
  createLifecycleReadyWorkRecord,
  createWorkflowReadyWorkRecord,
  getReadyWorkAttempt,
} from './ready-projection.js';
import { KEY_NAME, SORT_KEY_NAME, assertSupportedKeys } from './snapshots.js';

/**
 * @typedef {{
 *   db: Pick<import('../../storage/base.js').DBClient, 'get' | 'queryPage'>,
 *   resolvedTableName: string,
 *   now: () => number,
 * } &
 * Pick<ReturnType<typeof import('./history.js').bindHistory>, 'readVerifiedRun'> &
 * Pick<ReturnType<typeof import('./commit.js').bindCommit>, 'commitReadyWorkRepair' | 'assertCurrentCoordinatorAuthority'>} ReadyWorkCapabilities
 */

// List and repair locators against a verified head.
export const bindReadyWork = (
  /** @type {ReadyWorkCapabilities} */ {
    readVerifiedRun,
    db,
    resolvedTableName,
    commitReadyWorkRepair,
    assertCurrentCoordinatorAuthority,
    now,
  },
) => {
  /**
   * Reconcile one known run's replaceable ready-work locator from its
   * authoritative event fold. This is a liveness repair only: the run head is
   * condition-checked and the repaired row still grants no execution
   * authority. Supplying an observed stale row also removes that exact extra
   * locator in the same transaction.
   * @param {{appId: string, revisionId: string, runId: string, observed?: Record<string, any>}} options - Exact run and optional stale locator.
   * @returns {Promise<{applied: boolean, runId: string, expected?: Record<string, any>}>} - Repair result.
   */
  async function repairReadyWork(options) {
    const value = cloneBoundedJsonObject(
      options,
      EXECUTION_LEDGER_MAX_INLINE_PAYLOAD_BYTES,
      'repairReadyWork',
    );
    assertSupportedKeys(
      value,
      ['appId', 'revisionId', 'runId', 'observed'],
      'repairReadyWork',
    );
    assertLogicalId(value.appId, 'repairReadyWork.appId');
    assertApplicationRevisionId(value.revisionId, 'repairReadyWork.revisionId');
    const runId = assertOpaqueId(value.runId, 'repairReadyWork.runId');
    const state = await readVerifiedRun(runId);
    if (!state) throw new ExecutionLedgerNotFoundError(runId);
    if (
      state.run.appId !== value.appId ||
      state.run.revisionId !== value.revisionId
    ) {
      throw new ExecutionLedgerConflictError(
        runId,
        'ready-work repair scope mismatch',
      );
    }
    const invocations = [...state.invocations.values()];
    const cursor = state.workflowCursor;
    const invocation = cursor?.invocationId
      ? state.invocations.get(cursor.invocationId)
      : state.run.trigger.kind !== 'workflow' && invocations.length === 1
        ? invocations[0]
        : undefined;
    if (state.run.trigger.kind !== 'workflow' && !invocation) {
      throw new ExecutionLedgerProjectionError(
        runId,
        'ready-work repair cannot identify the current invocation',
      );
    }
    const expected = cursor
      ? createWorkflowReadyWorkRecord(
          state.run,
          cursor,
          invocation,
          invocation ? getReadyWorkAttempt(state, invocation) : undefined,
          cursor.timerId ? state.timers.get(cursor.timerId) : undefined,
        )
      : invocation
        ? createLifecycleReadyWorkRecord(
            state.run,
            invocation,
            getReadyWorkAttempt(state, invocation),
          )
        : undefined;
    const observed = Object.prototype.hasOwnProperty.call(value, 'observed')
      ? createExecutionLedgerReadyWorkRecord(value.observed)
      : undefined;
    if (
      observed &&
      (observed.app_id !== value.appId ||
        observed.revision_id !== value.revisionId ||
        observed.ledger_run_id !== runId)
    ) {
      throw new TypeError(
        'repairReadyWork.observed must name the exact requested run scope.',
      );
    }
    const expectedStored = expected
      ? await db.get({
          tableName: resolvedTableName,
          keyName: KEY_NAME,
          keyValue: expected[KEY_NAME],
          sortKeyName: SORT_KEY_NAME,
          sortKeyValue: expected[SORT_KEY_NAME],
          consistentRead: true,
        })
      : undefined;
    const expectedIsExact = Boolean(
      expectedStored && hasSameCanonicalJson(expectedStored, expected),
    );
    const observedNamesExpected = Boolean(
      observed &&
      expected &&
      observed[KEY_NAME] === expected[KEY_NAME] &&
      observed[SORT_KEY_NAME] === expected[SORT_KEY_NAME],
    );
    if (expected && expectedIsExact && (!observed || observedNamesExpected)) {
      return {
        applied: false,
        runId,
        expected: createReadyWorkPageItem(expected),
      };
    }
    if (!expected && !observed) return { applied: false, runId };

    try {
      await commitReadyWorkRepair({
        runId,
        appId: value.appId,
        head: state.head,
        expected: expectedIsExact ? undefined : expected,
        observed: observedNamesExpected ? undefined : observed,
      });
    } catch (error) {
      if (isConditionalCheckFailed(error)) {
        await assertCurrentCoordinatorAuthority();
        throw new ExecutionLedgerConflictError(
          runId,
          'ready-work repair raced another transition',
        );
      }
      throw error;
    }
    return {
      applied: true,
      runId,
      ...(expected === undefined
        ? {}
        : { expected: createReadyWorkPageItem(expected) }),
    };
  }

  /**
   * Read the earliest bounded set of currently eligible work for one exact
   * embedded application revision. Rows are strict locators only: callers
   * must rebuild the named run and win its ordinary fenced transition before
   * dispatch, recovery, timer firing, or continuation work.
   * @param {{appId: string, revisionId: string, limit?: number, observedAt?: number, cursor?: string}} options - Exact revision-scoped query.
   * @returns {Promise<{items: Record<string, any>[], nextCursor?: string}>} - Eligible locators in canonical order.
   */
  async function listReadyWork(options) {
    if (typeof db.queryPage !== 'function') {
      throw new Error(
        'createExecutionLedger requires a DB client with queryPage for ready work.',
      );
    }
    const request = normalizeReadyWorkPageOptions(options, now());
    const scope = createExecutionLedgerReadyWorkScope({
      appId: request.appId,
      revisionId: request.revisionId,
    });
    const startAfter = parseReadyWorkCursor(request.cursor, scope);
    const page = await db.queryPage({
      tableName: resolvedTableName,
      consistentRead: true,
      keyConditions: [
        pkEq(KEY_NAME, scope.readyWorkId),
        skBegins(SORT_KEY_NAME, EXECUTION_LEDGER_READY_WORK_SORT_KEY_PREFIX),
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
      throw new Error('DB queryPage returned an invalid ready-work page.');
    }

    /** @type {Record<string, any>[]} */
    const records = [];
    let previousSortKey = startAfter;
    let sawFutureBoundary = false;
    for (const raw of page.items) {
      if (
        !raw ||
        typeof raw !== 'object' ||
        Array.isArray(raw) ||
        typeof raw[SORT_KEY_NAME] !== 'string' ||
        !raw[SORT_KEY_NAME].startsWith(
          EXECUTION_LEDGER_READY_WORK_SORT_KEY_PREFIX,
        )
      ) {
        throw new Error('DB queryPage returned an invalid ready-work key.');
      }
      const sortKey = raw[SORT_KEY_NAME];
      if (
        previousSortKey !== undefined &&
        comparePortablePageKeys(sortKey, previousSortKey) <= 0
      ) {
        throw new Error('DB queryPage returned invalid ready-work order.');
      }
      previousSortKey = sortKey;
      try {
        if (
          parseExecutionLedgerReadyWorkSortKey(sortKey).availableAt >
          request.observedAt
        ) {
          sawFutureBoundary = true;
        }
      } catch {
        // A malformed locator is never returned as authority. Keeping its raw
        // key as the page boundary still lets the next page and healthy work
        // progress; a known run can be repaired from its event stream.
      }
      try {
        records.push(
          normalizeExecutionLedgerReadyWorkRecord(raw, {
            appId: request.appId,
            revisionId: request.revisionId,
          }),
        );
      } catch {
        // The index is a replaceable liveness projection. Corrupt rows are
        // skipped, never dispatched, and do not prevent cursor progress.
      }
    }
    const nextStartAfter = page.nextStartAfter;
    if (
      nextStartAfter !== undefined &&
      (typeof nextStartAfter !== 'string' ||
        page.items.length === 0 ||
        nextStartAfter !== page.items[page.items.length - 1][SORT_KEY_NAME])
    ) {
      throw new Error('DB queryPage returned an invalid ready-work cursor.');
    }
    return {
      items: records
        .filter((record) => record.available_at <= request.observedAt)
        .map(createReadyWorkPageItem),
      ...(nextStartAfter === undefined || sawFutureBoundary
        ? {}
        : { nextCursor: createReadyWorkCursor(scope, nextStartAfter) }),
    };
  }

  return { repairReadyWork, listReadyWork };
};

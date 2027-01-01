import { validateActivityProtocolComponentFrame } from '../../contracts/activity-protocol.js';
import { assertApplicationRevisionId } from '../../contracts/application-revision.js';
import { encodeCanonicalJsonPayload } from '../../contracts/execution-payload.js';
import { cloneBoundedJsonObject } from '../../contracts/json-value.js';
import { assertLogicalId } from '../../contracts/logical-id.js';
import {
  createExecutionLedgerAttemptLogPage,
  createExecutionLedgerAttemptLogPageCursor,
  normalizeExecutionLedgerAttemptLogPageOptions,
  normalizeExecutionLedgerAttemptLogPageScope,
  parseExecutionLedgerAttemptLogPageCursor,
} from '../records/attempt-log-page.js';
import {
  EXECUTION_LEDGER_ATTEMPT_LOG_DISCLOSURE,
  EXECUTION_LEDGER_ATTEMPT_LOG_ENTRY_SORT_KEY_PREFIX,
  EXECUTION_LEDGER_ATTEMPT_LOG_MAX_CUMULATIVE_PAYLOAD_BYTES,
  EXECUTION_LEDGER_ATTEMPT_LOG_MAX_ENTRIES,
  EXECUTION_LEDGER_ATTEMPT_LOG_PAYLOAD_SCHEMA,
  advanceExecutionLedgerAttemptLogHeadRecord,
  createExecutionLedgerAttemptLogEntryRecord,
  createExecutionLedgerAttemptLogScope,
  createInitialExecutionLedgerAttemptLogHeadRecord,
  getExecutionLedgerAttemptLogEntrySortKey,
  getExecutionLedgerAttemptLogHeadSortKey,
  normalizeExecutionLedgerAttemptLogEntryRecord,
  normalizeExecutionLedgerAttemptLogHeadRecord,
} from '../records/attempt-log.js';
import {
  AttemptStatus,
  EXECUTION_LEDGER_MAX_REFERENCED_PAYLOAD_BYTES,
  ExecutionLedgerConflictError,
  ExecutionLedgerProjectionError,
  InvocationStatus,
  RunStatus,
  assertExactKeys,
  assertNonnegativeSafeInteger,
  assertOpaqueId,
  assertPositiveSafeInteger,
  hasSameCanonicalJson,
  verifyPayloadBytes,
} from '../records/execution-ledger-contract.js';
import { isConditionalCheckFailed } from './commit.js';
import { assertCurrentAttemptFence } from './evidence.js';
import { pkEq, skBegins } from './history.js';
import { putVerifiedPayload } from './payloads.js';
import { KEY_NAME, SORT_KEY_NAME, attemptMapKey } from './snapshots.js';

/** @typedef {import('./commit.js').ActivityAttemptLogScope} ActivityAttemptLogScope */

/**
 * @typedef {{
 *   db: Pick<import('../../storage/base.js').DBClient, 'get' | 'query'>,
 *   resolvedTableName: string,
 *   payloadStore: Parameters<typeof import('./payloads.js').putVerifiedPayload>[0],
 *   now: () => number,
 * } &
 * Pick<ReturnType<typeof import('./history.js').bindHistory>, 'readVerifiedRun'> &
 * Pick<ReturnType<typeof import('./commit.js').bindCommit>, 'commitAttemptLog' | 'assertCurrentCoordinatorAuthority'>} AttemptLogCapabilities
 */

// Verify and append bounded, assignment-fenced attempt logs.
export const bindAttemptLog = (
  /** @type {AttemptLogCapabilities} */ {
    db,
    resolvedTableName,
    payloadStore,
    readVerifiedRun,
    now,
    commitAttemptLog,
    assertCurrentCoordinatorAuthority,
  },
) => {
  /**
   * Read and strictly normalize one auxiliary attempt-log entry. The ordinary
   * run fold deliberately cannot see this separate partition.
   * @param {ActivityAttemptLogScope} scope - Complete private attempt-log scope.
   * @param {number} sequence - Activity Protocol component sequence.
   * @returns {Promise<Readonly<Record<string, any>> | null>} - Canonical retained entry.
   */
  async function readActivityAttemptLogEntry(scope, sequence) {
    const partition = createExecutionLedgerAttemptLogScope(scope);
    const raw = await db.get({
      tableName: resolvedTableName,
      keyName: KEY_NAME,
      keyValue: partition.attemptLogId,
      sortKeyName: SORT_KEY_NAME,
      sortKeyValue: getExecutionLedgerAttemptLogEntrySortKey(sequence),
      consistentRead: true,
    });
    if (!raw) return null;
    try {
      return normalizeExecutionLedgerAttemptLogEntryRecord(raw, scope);
    } catch {
      throw new ExecutionLedgerProjectionError(
        scope.runId,
        'retained activity attempt-log entry is invalid',
      );
    }
  }

  /**
   * Read and strictly normalize one auxiliary attempt-log head.
   * @param {ActivityAttemptLogScope} scope - Complete private attempt-log scope.
   * @returns {Promise<Readonly<Record<string, any>> | null>} - Canonical retained head.
   */
  async function readActivityAttemptLogHead(scope) {
    const partition = createExecutionLedgerAttemptLogScope(scope);
    const raw = await db.get({
      tableName: resolvedTableName,
      keyName: KEY_NAME,
      keyValue: partition.attemptLogId,
      sortKeyName: SORT_KEY_NAME,
      sortKeyValue: getExecutionLedgerAttemptLogHeadSortKey(),
      consistentRead: true,
    });
    if (!raw) return null;
    try {
      return normalizeExecutionLedgerAttemptLogHeadRecord(raw, scope);
    } catch {
      throw new ExecutionLedgerProjectionError(
        scope.runId,
        'retained activity attempt-log head is invalid',
      );
    }
  }

  /**
   * Re-read, re-hash, and validate one retained log-frame payload.
   * @param {ActivityAttemptLogScope} scope - Complete private attempt-log scope.
   * @param {Readonly<Record<string, any>>} entry - Canonical retained entry.
   * @returns {Promise<Readonly<Record<string, any>>>} - Exact validated log frame.
   */
  async function verifyActivityAttemptLogEntryPayload(scope, entry) {
    try {
      const verified = verifyPayloadBytes(
        await payloadStore.readBytes(entry.payload_ref),
        entry.payload_ref,
        EXECUTION_LEDGER_ATTEMPT_LOG_PAYLOAD_SCHEMA,
        'activity attempt-log payload verification',
      );
      const frame = validateActivityProtocolComponentFrame(
        verified.value,
        'retained activity attempt-log frame',
      );
      if (
        frame.type !== 'log' ||
        frame.attemptId !== scope.attemptId ||
        frame.sequence !== entry.protocol_sequence ||
        frame.level !== entry.level ||
        encodeCanonicalJsonPayload(frame).byteLength !==
          entry.canonical_payload_bytes
      ) {
        throw new TypeError(
          'retained activity attempt-log frame does not match its entry.',
        );
      }
      return frame;
    } catch {
      throw new ExecutionLedgerProjectionError(
        scope.runId,
        'retained activity attempt-log payload is invalid',
      );
    }
  }

  /**
   * Read a stable bounded snapshot of the entire auxiliary hash chain and
   * re-hash every retained payload. The head is only a compact mutation
   * guard; it is not accepted as evidence for missing intermediate entries.
   * @param {ActivityAttemptLogScope} scope - Complete private attempt-log scope.
   * @returns {Promise<{head: Readonly<Record<string, any>>, entries: Readonly<Record<string, any>>[], frames: Readonly<Record<string, any>>[]} | null>} - Fully verified retained chain.
   */
  async function readVerifiedActivityAttemptLogChain(scope) {
    const partition = createExecutionLedgerAttemptLogScope(scope);
    for (let snapshotAttempt = 0; snapshotAttempt < 3; snapshotAttempt += 1) {
      const firstHead = await readActivityAttemptLogHead(scope);
      const rawEntries = await db.query({
        tableName: resolvedTableName,
        consistentRead: true,
        keyConditions: [
          pkEq(KEY_NAME, partition.attemptLogId),
          skBegins(
            SORT_KEY_NAME,
            EXECUTION_LEDGER_ATTEMPT_LOG_ENTRY_SORT_KEY_PREFIX,
          ),
        ],
      });
      const secondHead = await readActivityAttemptLogHead(scope);
      const stableHead =
        firstHead === null
          ? secondHead === null
          : secondHead !== null && hasSameCanonicalJson(firstHead, secondHead);
      if (!stableHead) continue;
      if (rawEntries.length > EXECUTION_LEDGER_ATTEMPT_LOG_MAX_ENTRIES) {
        throw new ExecutionLedgerProjectionError(
          scope.runId,
          'retained activity attempt-log contains too many entries',
        );
      }
      /** @type {Readonly<Record<string, any>>[]} */
      let entries;
      try {
        entries = rawEntries
          .map((entry) =>
            normalizeExecutionLedgerAttemptLogEntryRecord(entry, scope),
          )
          .sort((left, right) =>
            left.protocol_sequence < right.protocol_sequence
              ? -1
              : left.protocol_sequence > right.protocol_sequence
                ? 1
                : 0,
          );
      } catch {
        throw new ExecutionLedgerProjectionError(
          scope.runId,
          'retained activity attempt-log chain is invalid',
        );
      }
      if (!firstHead) {
        if (entries.length !== 0) {
          throw new ExecutionLedgerProjectionError(
            scope.runId,
            'retained activity attempt-log entries lack a head',
          );
        }
        return null;
      }
      if (entries.length !== firstHead.entry_count) {
        throw new ExecutionLedgerProjectionError(
          scope.runId,
          'retained activity attempt-log entry count does not match its head',
        );
      }
      /** @type {Readonly<Record<string, any>>[]} */
      const frames = [];
      let cumulativePayloadBytes = 0;
      /** @type {Readonly<Record<string, any>> | null} */
      let previous = null;
      for (const entry of entries) {
        if (
          entry.previous_entry_id !== (previous?.entry_id || null) ||
          (previous && entry.protocol_sequence <= previous.protocol_sequence)
        ) {
          throw new ExecutionLedgerProjectionError(
            scope.runId,
            'retained activity attempt-log hash chain is discontinuous',
          );
        }
        cumulativePayloadBytes += entry.canonical_payload_bytes;
        frames.push(await verifyActivityAttemptLogEntryPayload(scope, entry));
        previous = entry;
      }
      if (
        !previous ||
        previous.protocol_sequence !== firstHead.last_protocol_sequence ||
        previous.entry_id !== firstHead.last_entry_id ||
        cumulativePayloadBytes !== firstHead.cumulative_payload_bytes
      ) {
        throw new ExecutionLedgerProjectionError(
          scope.runId,
          'retained activity attempt-log head does not match its hash chain',
        );
      }
      return { head: firstHead, entries, frames };
    }
    throw new ExecutionLedgerConflictError(
      scope.runId,
      'activity attempt-log changed during bounded verification',
    );
  }

  /**
   * Rebuild the exact requested run and attempt, then expose one ascending
   * page from a fully verified raw-log prefix. A continuation freezes the
   * original prefix while still requiring every currently retained entry and
   * payload to verify; valid later appends are deliberately outside its view.
   * @param {{appId: string, runId: string, attemptId: string, limit?: number, cursor?: string}} options - Exact app-scoped page request.
   * @returns {Promise<Readonly<{disclosure: 'application-sensitive-unredacted', scope: Readonly<Record<string, any>>, snapshot: Readonly<Record<string, any>>, items: Readonly<Record<string, any>>[], nextCursor?: string}> | null>} - Safe raw-log page, or null when the run/app/attempt does not match.
   */
  async function readActivityAttemptLogPage(options) {
    const value = normalizeExecutionLedgerAttemptLogPageOptions(options);
    const state = await readVerifiedRun(value.runId);
    if (!state || state.run.appId !== value.appId) return null;

    const matchingAttempts = [...state.attempts.values()].filter(
      (candidate) => candidate.attemptId === value.attemptId,
    );
    if (matchingAttempts.length === 0) return null;
    if (matchingAttempts.length !== 1) {
      throw new ExecutionLedgerProjectionError(
        value.runId,
        'attempt identity is not unique within its run',
      );
    }
    const attempt = matchingAttempts[0];
    const invocation = state.invocations.get(attempt.invocationId);
    if (
      attempt.runId !== state.run.runId ||
      attempt.appId !== state.run.appId ||
      attempt.revisionId !== state.run.revisionId ||
      !invocation ||
      invocation.appId !== attempt.appId ||
      invocation.revisionId !== attempt.revisionId ||
      invocation.activityId !== attempt.activityId
    ) {
      throw new ExecutionLedgerProjectionError(
        value.runId,
        'activity attempt-log reader scope is inconsistent',
      );
    }

    const scope = {
      appId: attempt.appId,
      revisionId: attempt.revisionId,
      activityId: attempt.activityId,
      runId: attempt.runId,
      invocationId: attempt.invocationId,
      attemptId: attempt.attemptId,
      fencingToken: attempt.fencingToken,
      generation: attempt.generation,
      coordinatorEpoch: attempt.coordinatorEpoch,
    };
    const safeScope = normalizeExecutionLedgerAttemptLogPageScope({
      appId: scope.appId,
      revisionId: scope.revisionId,
      activityId: scope.activityId,
      runId: scope.runId,
      invocationId: scope.invocationId,
      attemptId: scope.attemptId,
      generation: scope.generation,
      coordinatorEpoch: scope.coordinatorEpoch,
    });
    const continuation = value.cursor
      ? parseExecutionLedgerAttemptLogPageCursor(value.cursor, safeScope)
      : null;
    const chain = await readVerifiedActivityAttemptLogChain(scope);
    if (chain && !Object.prototype.hasOwnProperty.call(attempt, 'startedAt')) {
      throw new ExecutionLedgerProjectionError(
        value.runId,
        'never-started activity attempt retains logs',
      );
    }

    const currentSnapshot = chain
      ? {
          entryCount: chain.head.entry_count,
          cumulativePayloadBytes: chain.head.cumulative_payload_bytes,
          lastSequence: chain.head.last_protocol_sequence,
        }
      : {
          entryCount: 0,
          cumulativePayloadBytes: 0,
          lastSequence: null,
        };
    const snapshot = continuation?.snapshot || currentSnapshot;
    const startIndex = continuation?.nextIndex || 0;
    if (continuation) {
      if (!chain || chain.entries.length < snapshot.entryCount) {
        throw new TypeError(
          'readActivityAttemptLogPage.cursor snapshot is unavailable.',
        );
      }
      const prefix = chain.entries.slice(0, snapshot.entryCount);
      const prefixLast = prefix.at(-1);
      const cumulativePayloadBytes = prefix.reduce(
        (total, entry) => total + entry.canonical_payload_bytes,
        0,
      );
      if (
        !prefixLast ||
        prefixLast.protocol_sequence !== snapshot.lastSequence ||
        cumulativePayloadBytes !== snapshot.cumulativePayloadBytes ||
        chain.entries[startIndex - 1]?.protocol_sequence !==
          continuation.previousSequence
      ) {
        throw new TypeError(
          'readActivityAttemptLogPage.cursor does not match its retained prefix boundary.',
        );
      }
    }

    const endIndex = Math.min(startIndex + value.limit, snapshot.entryCount);
    const items = chain
      ? chain.entries.slice(startIndex, endIndex).map((entry, offset) => {
          const frame = chain.frames[startIndex + offset];
          return {
            sequence: entry.protocol_sequence,
            acceptedAt: entry.accepted_at,
            level: frame.level,
            message: frame.message,
            fields: frame.fields,
          };
        })
      : [];
    const nextCursor =
      chain && endIndex < snapshot.entryCount
        ? createExecutionLedgerAttemptLogPageCursor({
            scope: safeScope,
            snapshot,
            nextIndex: endIndex,
            previousSequence: chain.entries[endIndex - 1].protocol_sequence,
          })
        : undefined;
    return createExecutionLedgerAttemptLogPage({
      disclosure: EXECUTION_LEDGER_ATTEMPT_LOG_DISCLOSURE,
      scope: safeScope,
      snapshot,
      items,
      ...(nextCursor ? { nextCursor } : {}),
    });
  }

  /**
   * Resolve an exact retained append before consulting current attempt state.
   * This ordering lets a response-loss retry succeed after the attempt has
   * since terminalized without allowing a new terminal-attempt append.
   * @param {ActivityAttemptLogScope} scope - Complete private attempt-log scope.
   * @param {Readonly<Record<string, any>>} requestedFrame - Caller-validated frame.
   * @returns {Promise<{entry: Readonly<Record<string, any>>, head: Readonly<Record<string, any>>} | null>} - Exact replay, if retained.
   */
  async function readExactActivityAttemptLogReplay(scope, requestedFrame) {
    const entry = await readActivityAttemptLogEntry(
      scope,
      requestedFrame.sequence,
    );
    if (!entry) return null;
    const chain = await readVerifiedActivityAttemptLogChain(scope);
    const entryIndex = chain?.entries.findIndex(
      (candidate) => candidate.protocol_sequence === entry.protocol_sequence,
    );
    if (
      !chain ||
      entryIndex === undefined ||
      entryIndex < 0 ||
      !hasSameCanonicalJson(chain.entries[entryIndex], entry)
    ) {
      throw new ExecutionLedgerProjectionError(
        scope.runId,
        'retained activity attempt-log entry is not represented by its chain',
      );
    }
    const retainedFrame = chain.frames[entryIndex];
    if (!hasSameCanonicalJson(retainedFrame, requestedFrame)) {
      throw new ExecutionLedgerConflictError(
        scope.runId,
        'activity attempt-log sequence was reused with different content',
      );
    }
    return { entry, head: chain.head };
  }

  /**
   * Append one raw Activity Protocol log frame to a fenced physical attempt's
   * auxiliary partition. Positive component acknowledgement is authorized
   * only after this method returns.
   * @param {{appId: string, revisionId: string, activityId: string, runId: string, invocationId: string, attemptId: string, fencingToken: string, generation: number, coordinatorEpoch: number, frame: Record<string, any>}} options - Exact durable append request.
   * @returns {Promise<{applied: boolean, attemptId: string, acknowledgedComponentSequence: number, entryId: string}>} - Durable append or exact replay result.
   */
  async function appendActivityAttemptLog(options) {
    const value = cloneBoundedJsonObject(
      options,
      EXECUTION_LEDGER_MAX_REFERENCED_PAYLOAD_BYTES,
      'appendActivityAttemptLog',
    );
    assertExactKeys(
      value,
      [
        'appId',
        'revisionId',
        'activityId',
        'runId',
        'invocationId',
        'attemptId',
        'fencingToken',
        'generation',
        'coordinatorEpoch',
        'frame',
      ],
      'appendActivityAttemptLog',
    );
    assertLogicalId(value.appId, 'appendActivityAttemptLog.appId');
    assertApplicationRevisionId(
      value.revisionId,
      'appendActivityAttemptLog.revisionId',
    );
    assertLogicalId(value.activityId, 'appendActivityAttemptLog.activityId');
    const runId = assertOpaqueId(value.runId, 'appendActivityAttemptLog.runId');
    const invocationId = assertOpaqueId(
      value.invocationId,
      'appendActivityAttemptLog.invocationId',
    );
    const attemptId = assertOpaqueId(
      value.attemptId,
      'appendActivityAttemptLog.attemptId',
    );
    const fencingToken = assertOpaqueId(
      value.fencingToken,
      'appendActivityAttemptLog.fencingToken',
    );
    const generation = assertPositiveSafeInteger(
      value.generation,
      'appendActivityAttemptLog.generation',
    );
    const coordinatorEpoch = assertNonnegativeSafeInteger(
      value.coordinatorEpoch,
      'appendActivityAttemptLog.coordinatorEpoch',
    );
    const frame = validateActivityProtocolComponentFrame(
      value.frame,
      'appendActivityAttemptLog.frame',
    );
    if (frame.type !== 'log' || frame.attemptId !== attemptId) {
      throw new TypeError(
        'appendActivityAttemptLog.frame must be a log frame for the exact attempt.',
      );
    }
    const scope = {
      appId: value.appId,
      revisionId: value.revisionId,
      activityId: value.activityId,
      runId,
      invocationId,
      attemptId,
      fencingToken,
      generation,
      coordinatorEpoch,
    };
    const replay = await readExactActivityAttemptLogReplay(scope, frame);
    if (replay) {
      return {
        applied: false,
        attemptId,
        acknowledgedComponentSequence: frame.sequence,
        entryId: replay.entry.entry_id,
      };
    }

    const state = await readVerifiedRun(runId);
    if (!state) {
      throw new ExecutionLedgerConflictError(
        runId,
        'activity attempt is not current and STARTED for log append',
      );
    }
    const invocation = state.invocations.get(invocationId);
    const attempt = state.attempts.get(attemptMapKey(invocationId, attemptId));
    if (
      state.run.appId !== scope.appId ||
      state.run.revisionId !== scope.revisionId ||
      state.run.status !== RunStatus.RUNNING ||
      !invocation ||
      invocation.appId !== scope.appId ||
      invocation.revisionId !== scope.revisionId ||
      invocation.activityId !== scope.activityId ||
      invocation.status !== InvocationStatus.RUNNING ||
      !attempt ||
      attempt.appId !== scope.appId ||
      attempt.revisionId !== scope.revisionId ||
      attempt.activityId !== scope.activityId ||
      attempt.status !== AttemptStatus.STARTED
    ) {
      throw new ExecutionLedgerConflictError(
        runId,
        'activity attempt is not current and STARTED for log append',
      );
    }
    assertCurrentAttemptFence(
      attempt,
      { fencingToken, generation, coordinatorEpoch },
      runId,
    );

    const verifiedChain = await readVerifiedActivityAttemptLogChain(scope);
    const currentHead = verifiedChain?.head || null;
    if (currentHead && frame.sequence <= currentHead.last_protocol_sequence) {
      // An identical racing append may have committed after the first replay
      // read but before this head read.
      const racedReplay = await readExactActivityAttemptLogReplay(scope, frame);
      if (racedReplay) {
        return {
          applied: false,
          attemptId,
          acknowledgedComponentSequence: frame.sequence,
          entryId: racedReplay.entry.entry_id,
        };
      }
      throw new ExecutionLedgerConflictError(
        runId,
        'activity attempt-log sequence did not increase',
      );
    }
    const canonicalPayloadBytes = encodeCanonicalJsonPayload(frame).byteLength;
    if (
      currentHead &&
      (currentHead.entry_count >= EXECUTION_LEDGER_ATTEMPT_LOG_MAX_ENTRIES ||
        currentHead.cumulative_payload_bytes + canonicalPayloadBytes >
          EXECUTION_LEDGER_ATTEMPT_LOG_MAX_CUMULATIVE_PAYLOAD_BYTES)
    ) {
      throw new RangeError(
        'activity attempt-log append exceeds its retained attempt budget.',
      );
    }
    const payloadRef = await putVerifiedPayload(payloadStore, {
      value: frame,
      payloadSchema: EXECUTION_LEDGER_ATTEMPT_LOG_PAYLOAD_SCHEMA,
      label: 'activity attempt-log frame',
    });
    if (payloadRef.size !== canonicalPayloadBytes) {
      throw new ExecutionLedgerProjectionError(
        runId,
        'activity attempt-log payload size changed during publication',
      );
    }
    const acceptedAt = assertNonnegativeSafeInteger(
      now(),
      'appendActivityAttemptLog acceptedAt',
    );
    const entry = createExecutionLedgerAttemptLogEntryRecord({
      scope,
      sequence: frame.sequence,
      level: frame.level,
      payloadRef,
      canonicalPayloadBytes,
      acceptedAt,
      previousEntryId: currentHead?.last_entry_id || null,
    });
    const nextHead = currentHead
      ? advanceExecutionLedgerAttemptLogHeadRecord({
          scope,
          previousHead: currentHead,
          entry,
        })
      : createInitialExecutionLedgerAttemptLogHeadRecord({ scope, entry });
    try {
      await commitAttemptLog({ scope, attempt, entry, currentHead, nextHead });
    } catch (error) {
      if (!isConditionalCheckFailed(error)) throw error;
      const racedReplay = await readExactActivityAttemptLogReplay(scope, frame);
      if (racedReplay) {
        return {
          applied: false,
          attemptId,
          acknowledgedComponentSequence: frame.sequence,
          entryId: racedReplay.entry.entry_id,
        };
      }
      await assertCurrentCoordinatorAuthority();
      throw new ExecutionLedgerConflictError(
        runId,
        'activity attempt-log append lost its fence or ordering race',
      );
    }

    const retained = await readExactActivityAttemptLogReplay(scope, frame);
    if (!retained || !hasSameCanonicalJson(retained.entry, entry)) {
      throw new ExecutionLedgerProjectionError(
        runId,
        'accepted activity attempt-log entry is unavailable',
      );
    }
    return {
      applied: true,
      attemptId,
      acknowledgedComponentSequence: frame.sequence,
      entryId: retained.entry.entry_id,
    };
  }

  return { readActivityAttemptLogPage, appendActivityAttemptLog };
};

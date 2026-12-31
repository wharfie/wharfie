import { compareCanonicalStrings } from '../contracts/canonical-order.js';
import { createCanonicalJsonSha256Id } from '../contracts/content-id.js';
import { CONDITION_TYPE } from '../storage/base.js';
import { getCoordinatorQuiescenceBarrierPartitionKey } from './coordinator-quiescence-barrier.js';
import { getLocalApplicationRunCreationFence } from './local-application-activation.js';
import {
  createScheduleControl,
  prepareScheduleCursorHandoff,
  scheduleCursorFence,
  scheduleOwnerFence,
} from './schedule-control.js';

/**
 * @typedef {import('../execution/manifest-schedule-binding.js').ManifestScheduleBinding} Binding
 * @typedef {{db: import('../storage/base.js').DBClient, tableName: string}} Context
 * @typedef {{appId: string, revisionId: string, version: number, schedules: {scheduleId: string, policyId: string, cursor: Readonly<Record<string, any>>}[]}} Watermark
 * @typedef {{conditionChecks: import('../storage/base.js').TransactionConditionCheck[], putRequests: import('../storage/base.js').TransactionPutRequest[]}} Changes
 * @typedef {{appId: string, revisionId: string, owner: Readonly<Record<string, any>>, context: Context, bindings: Readonly<Binding[]>, activationChange?: import('../storage/base.js').TransactionPutRequest}} Selection
 * @typedef {{resetSchedules: string[], previous: Map<string, Readonly<Record<string, any>>>, fence: import('../storage/base.js').TransactionConditionCheck}} HandoffReview
 */

// The portable transaction limit is 100 distinct records. Reserve the
// coordinator, owner, activation, barrier, receipt and watermark slots.
export const LOCAL_SCHEDULE_HANDOFF_MAX_TRANSFER = 94;
const MAX_TRANSFER = LOCAL_SCHEDULE_HANDOFF_MAX_TRANSFER;

/**
 * Preserve the logical schedule across implementations of the same named
 * workflow. Static inputs participate in the digest, never the public report.
 * @param {Binding} binding - Sealed workflow schedule.
 * @returns {string} - Revision-independent schedule policy.
 */
function policyId(binding) {
  return createCanonicalJsonSha256Id({
    domain: 'wharfie:local-schedule-policy:v1',
    prefix: 'wap1',
    value: binding.scheduleDefinition,
  });
}

/**
 * @param {Watermark} value - Immutable schedule inventory.
 * @returns {string} - Reference bound by the retained pause receipt.
 */
function watermarkId(value) {
  return createCanonicalJsonSha256Id({
    domain: 'wharfie:local-schedule-watermark:v1',
    prefix: 'waw1',
    value,
  });
}

/**
 * @param {string} appId - Local application scope.
 * @param {string} id - Exact retained watermark.
 * @returns {{run_id: string, sort_key: string}} - Reserved table key.
 */
function watermarkKey(appId, id) {
  return {
    run_id: getCoordinatorQuiescenceBarrierPartitionKey(appId),
    sort_key: `local-admission/v1/${id}`,
  };
}

/**
 * @param {Selection} selection - Resident's sealed identity and held session.
 * @returns {Promise<Changes>} - Common authority checks for local transitions.
 */
export async function localTransitionChecks(selection) {
  const { context, appId, revisionId, owner } = selection;
  if (selection.activationChange) {
    return {
      conditionChecks: [scheduleOwnerFence(owner, appId)],
      putRequests: [selection.activationChange],
    };
  }
  return {
    conditionChecks: [
      scheduleOwnerFence(owner, appId),
      await getLocalApplicationRunCreationFence({
        db: context.db,
        tableName: context.tableName,
        appId,
        revisionId,
      }),
    ],
    putRequests: [],
  };
}

/**
 * Capture every cursor while closing, never after the previous revision has
 * been removed. A concurrent schedule commit invalidates the entire pause.
 * @param {Selection} selection - Current resident.
 * @param {number} version - Closing generation.
 * @returns {Promise<{id: string, changes: Changes}>} - Immutable pause evidence.
 */
export async function prepareLocalSchedulePause(selection, version) {
  const { appId, revisionId, context, bindings } = selection;
  if (bindings.length > MAX_TRANSFER)
    throw new Error(`Local pause supports at most ${MAX_TRANSFER} schedules.`);
  const changes = await localTransitionChecks(selection);
  const store = createScheduleControl(context);
  const schedules = [];
  for (const binding of bindings) {
    const { scheduleId } = binding;
    const cursor = await store.getCursor({ appId, scheduleId });
    if (
      !cursor ||
      cursor.revisionId !== revisionId ||
      cursor.definitionId !== binding.definitionId
    ) {
      throw new Error(`Cannot pause an unverified schedule: ${scheduleId}`);
    }
    await store.getRunNowHold(cursor);
    changes.conditionChecks.push(scheduleCursorFence(cursor));
    schedules.push({ scheduleId, policyId: policyId(binding), cursor });
  }
  const value = { appId, revisionId, version, schedules };
  const id = watermarkId(value);
  changes.putRequests.push({
    keyName: 'run_id',
    sortKeyName: 'sort_key',
    record: { ...watermarkKey(appId, id), watermark: JSON.stringify(value) },
    conditions: [
      { conditionType: CONDITION_TYPE.NOT_EXISTS, propertyName: 'sort_key' },
    ],
  });
  return { id, changes };
}

/**
 * @param {Context} context - Read-only or held control database.
 * @param {string} appId - Application scope.
 * @param {{revisionId: string, watermarkId: string}} pause - Exact closed barrier.
 * @param {Readonly<Binding[]>} bindings - Proposed revision's schedules.
 * @returns {Promise<HandoffReview>} - Reviewed boundaries and exact proof.
 */
export async function inspectScheduleHandoff(context, appId, pause, bindings) {
  const key = watermarkKey(appId, pause.watermarkId);
  const target = {
    keyName: 'run_id',
    keyValue: key.run_id,
    sortKeyName: 'sort_key',
    sortKeyValue: key.sort_key,
  };
  const record = await context.db.get({
    ...target,
    tableName: context.tableName,
    consistentRead: true,
  });
  if (
    !record ||
    record.run_id !== key.run_id ||
    record.sort_key !== key.sort_key ||
    typeof record.watermark !== 'string' ||
    Buffer.byteLength(record.watermark) > 256 * 1024
  ) {
    throw new Error('Missing local admission watermark.');
  }
  const watermark = /** @type {Watermark} */ (JSON.parse(record.watermark));
  if (
    watermarkId(watermark) !== pause.watermarkId ||
    watermark.appId !== appId ||
    watermark.revisionId !== pause.revisionId ||
    watermark.schedules.length > MAX_TRANSFER
  ) {
    throw new Error('Invalid local admission watermark.');
  }
  const previous = new Map(
    watermark.schedules.map((item) => [item.scheduleId, item.cursor]),
  );
  // Check even a removed or reset calendar before adopting the pause. A
  // missing session index or tampered hold is not evidence of a clean pause.
  const store = createScheduleControl(context);
  for (const cursor of previous.values()) {
    await store.getCursorLogin(cursor);
    await store.getRunNowHold(cursor);
  }
  const policies = new Map(
    watermark.schedules.map((item) => [item.scheduleId, item.policyId]),
  );
  const proposed = new Map(
    bindings.map((binding) => [binding.scheduleId, policyId(binding)]),
  );
  const names = new Set([...policies.keys(), ...proposed.keys()]);
  const resetSchedules = [...names]
    .filter((id) => policies.get(id) !== proposed.get(id))
    .sort(compareCanonicalStrings);
  return {
    resetSchedules,
    previous,
    fence: {
      ...target,
      conditions: [
        {
          conditionType: CONDITION_TYPE.EQUALS,
          propertyName: 'watermark',
          propertyValue: record.watermark,
        },
      ],
    },
  };
}

/**
 * Prepare an all-or-nothing switch. Removed schedules retain their old cursor
 * as history; re-adding one always needs a new, explicit boundary.
 * @param {Selection} selection - New resident and verified manifest.
 * @param {HandoffReview} review - Exact paused generation.
 * @param {number} observedAt - Handoff time, clamped by each predecessor.
 * @returns {Promise<Changes>} - Cursor replacements for atomic reopen.
 */
export async function prepareLocalScheduleHandoff(
  selection,
  review,
  observedAt,
) {
  const { appId, context, bindings } = selection;
  const names = new Set([
    ...review.previous.keys(),
    ...bindings.map((binding) => binding.scheduleId),
  ]);
  if (names.size > MAX_TRANSFER)
    throw new Error(
      `Local handoff supports at most ${MAX_TRANSFER} distinct schedules.`,
    );
  const changes = await localTransitionChecks(selection);
  changes.conditionChecks.push(review.fence);
  const store = createScheduleControl(context);
  for (const binding of bindings) {
    const { scheduleId } = binding;
    const current =
      review.previous.get(scheduleId) ??
      (await store.getCursor({ appId, scheduleId }));
    if (current && !review.previous.has(scheduleId))
      await store.getCursorLogin(current);
    changes.putRequests.push(
      prepareScheduleCursorHandoff({
        current,
        binding,
        reset: review.resetSchedules.includes(scheduleId),
        observedAt,
      }),
    );
    names.delete(scheduleId);
  }
  for (const id of names) {
    const previous = review.previous.get(id);
    if (!previous) throw new Error('Missing schedule predecessor.');
    changes.conditionChecks.push(scheduleCursorFence(previous));
  }
  return changes;
}

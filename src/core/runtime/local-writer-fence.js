import {
  AttemptStatus,
  InvocationStatus,
  RunStatus,
} from '../lib/ledger/execution-ledger-contract.js';

/** @typedef {{allows: (activityId: string) => boolean, refresh: (runId: string) => Promise<void>}} LocalWriterFence */

/**
 * A local owner is the sole physical dispatcher. Inventory once before
 * admission, then refresh each touched run before selecting another. A
 * STARTED locator may sort *after* an already queued conflicting writer.
 * Never depend on ready order, or infer safety from an empty ready queue.
 * @param {import('../lib/db/tables/execution-ledger.js').ExecutionLedgerStore} ledger - Exclusively owned ledger.
 * @param {Readonly<{appId: string, revisionId: string, manifest: Record<string, any>}>} identity - Sealed application.
 * @returns {Promise<LocalWriterFence | undefined>} - Session-local dispatch gate for opted-in manifests.
 */
export async function createLocalWriterFence(ledger, identity) {
  const { appId, revisionId, manifest } = identity;
  const policies = new Map(
    Object.entries(manifest.activities || {}).map(([id, definition]) => [
      id,
      definition.uncertainty,
    ]),
  );
  if (![...policies.values()].some(Boolean)) return undefined;
  if (ledger.getCoordinatorAuthority()?.appId !== appId) {
    throw new Error('Writer exclusion requires local coordinator authority.');
  }
  /** @type {Map<string, string | null>} */
  const held = new Map();

  /**
   * Unknown revision or activity means we cannot establish the affected
   * group. Hold every writer rather than interpreting it under a new plan.
   * @param {string} runId - A verified directory row or attempted run.
   */
  async function refresh(runId) {
    const view = await ledger.rebuildRun(runId);
    if (!view || view.run.runId !== runId || view.run.appId !== appId) {
      throw new Error('Could not verify local writer exclusion.');
    }
    const blocked = view.run.status === RunStatus.BLOCKED;
    // Authorization already reserves a destination write before the successor
    // has a STARTED attempt. Its group cannot be inferred from the source.
    const successor = view.run.trigger.kind === 'effect-successor';
    const started = view.attempts.find(
      (/** @type {Record<string, any>} */ attempt) =>
        attempt.status === AttemptStatus.STARTED,
    );
    if (
      !blocked &&
      !started &&
      !(successor && view.run.status === RunStatus.RUNNING)
    ) {
      held.delete(runId);
      return;
    }
    const invocation = view.invocations.find(
      (/** @type {Record<string, any>} */ item) =>
        started
          ? item.invocationId === started.invocationId
          : item.status === InvocationStatus.UNCERTAIN,
    );
    const policy =
      view.run.revisionId === revisionId && !successor
        ? policies.get(invocation?.activityId)
        : undefined;
    if (policy === 'read-only') held.delete(runId);
    else held.set(runId, policy?.writerGroup ?? null);
  }

  let cursor;
  const seen = new Set();
  do {
    const page = await ledger.listRuns({
      appId,
      limit: 100,
      ...(cursor === undefined ? {} : { cursor }),
    });
    for (const row of page.items) {
      if (
        row.status === RunStatus.BLOCKED ||
        row.status === RunStatus.RUNNING
      ) {
        await refresh(row.runId);
      }
    }
    cursor = page.nextCursor;
    if (seen.has(cursor)) throw new Error('Repeated writer inventory cursor.');
    seen.add(cursor);
  } while (cursor !== undefined);

  return {
    refresh,
    allows(activityId) {
      const policy = policies.get(activityId);
      if (policy === 'read-only') return true;
      if (!policy?.writerGroup) return false;
      for (const group of held.values()) {
        if (group === null || group === policy.writerGroup) return false;
      }
      return true;
    },
  };
}

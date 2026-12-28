import { lstatSync, readdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import {
  APPLICATION_STATE_TABLE_NAME,
  createApplicationStateDBClient,
  createControlDBClient,
} from '../lib/config/db.js';
import { localPayloadStoreId } from '../lib/config/local-payload-identity.js';
import { createApplicationStateTable } from '../lib/db/tables/application-state.js';
import { createCoordinatorAuthority } from '../lib/db/tables/coordinator-authority.js';
import { createCoordinatorQuiescenceBarrier } from '../lib/db/tables/coordinator-quiescence-barrier.js';
import {
  AttemptStatus,
  RunStatus,
  createExecutionLedger,
} from '../lib/db/tables/execution-ledger.js';
import {
  createLedgerServiceId,
  createLedgerServiceLifecycle,
  createLedgerServiceOwnership,
} from '../lib/db/tables/ledger-service-lifecycle.js';
import { createLocalApplicationActivation } from '../lib/db/tables/local-application-activation.js';
import { inspectScheduleHandoff } from '../lib/db/tables/local-schedule-handoff.js';
import { readManualRequestId } from '../lib/db/tables/run-now-index.js';
import { createScheduleControl } from '../lib/db/tables/schedule-control.js';
import {
  RUN_NOW_ACTOR_KIND,
  readRunNowRequest,
} from '../lib/db/tables/schedule-run-now.js';
import { hasSameCanonicalJson } from '../lib/ledger/execution-ledger-contract.js';
import {
  localPause,
  selectedLocalRevision,
} from '../lib/ledger/local-admission.js';
import { createRunNowRunId } from '../lib/ledger/run-now.js';
import { createScheduleOccurrenceId } from '../lib/ledger/schedule-occurrence.js';
import { createLocalExecutionPayloadStore } from '../lib/payload-store/local.js';
import {
  assertSettledApplicationStateHistory,
  inventoryApplicationStateHistory,
} from './application-state-history-checkpoint.js';
import { resolveApplicationStateWriteBinding } from './application-state-readiness.js';
import {
  APPLICATION_STATE_EFFECT_EVIDENCE_VERIFIERS,
  normalizeApplicationStateDestination,
} from './effects/application-state.js';
import { validateExecutionPayloadReference } from './execution-payload.js';

/**
 * @typedef {{appId: string, revisionId: string, artifactId: string}} CheckpointIdentity
 * @typedef {Readonly<Record<string, string>>} Layout
 * @typedef {{db: import('../lib/db/base.js').DBClient, tableName: string}} Control
 * @typedef {import('../lib/db/tables/coordinator-authority.js').CoordinatorAuthoritySnapshot} Authority
 */

export const MAX_CHECKPOINT_PAYLOADS = 50000;

// The local payload store publishes `.<payloadId>.<pid>.<uuid>.tmp` by link.
const PAYLOAD_TEMPORARY = /^\.[^/]+\.\d+\.[0-9a-f-]{36}\.tmp$/;

/** Only fixed messages from this boundary are safe to show on refusal. */
export class CheckpointRefusal extends Error {}

/**
 * A worker killed between linking a payload and removing its temporary name
 * leaves one harmless extra link forever. Accept it only when every extra link
 * is such a name in the same directory; any other alias is still refused.
 * @param {string} file - Content-addressed payload path.
 * @param {import('node:fs').Stats} stats - Observation of that path.
 * @returns {void} - Refuses anything except an owned, unaliased payload.
 */
export function checkPayloadFile(file, stats) {
  let links = stats.nlink;
  if (stats.isFile() && links > 1) {
    const directory = dirname(file);
    for (const name of readdirSync(directory)) {
      if (name === basename(file) || !PAYLOAD_TEMPORARY.test(name)) continue;
      const leftover = lstatSync(join(directory, name), {
        throwIfNoEntry: false,
      });
      if (leftover?.dev === stats.dev && leftover.ino === stats.ino) links -= 1;
    }
  }
  if (!stats.isFile() || links !== 1 || stats.uid !== process.geteuid?.()) {
    throw new CheckpointRefusal(
      'Expected owned regular payload files without links.',
    );
  }
}

/**
 * Holders alone cannot distinguish a clean stop from a killed coordinator.
 * Never release, adopt, repair a transition or reopen admissions here.
 * @param {Control} context - Cold control database.
 * @param {CheckpointIdentity} identity - Invoking executable.
 * @returns {Promise<{authority: Authority, rollbackArtifactId: string | null, pausedSchedules: Map<string, Readonly<Record<string, any>>>}>} - Last released authority, rollback executable and verified paused cursors.
 */
async function stoppedAuthority(context, identity) {
  const { appId, revisionId, artifactId } = identity;
  const serviceId = createLedgerServiceId({ appId });
  const authority = await createCoordinatorAuthority(context).get({ appId });
  const owner = await createLedgerServiceOwnership(context).getOwnership({
    serviceId,
  });
  const lifecycle = await createLedgerServiceLifecycle(context).get({
    serviceId,
  });
  if (
    authority?.status !== 'RELEASED' ||
    owner ||
    (lifecycle && lifecycle.status !== 'STOPPED')
  ) {
    throw new CheckpointRefusal(
      'Require a clean stop, no service owner and RELEASED coordinator authority.',
    );
  }
  const activation = await createLocalApplicationActivation(context).get({
    appId,
  });
  const barrier = await createCoordinatorQuiescenceBarrier(context).get({
    appId,
  });
  const pause = localPause(barrier);
  // A failed switch can restore the original ACTIVE release before its
  // managed pause is cleared. The checkpoint does not include service wiring
  // to finish that handoff on a replacement host.
  if (pause && Object.hasOwn(pause, 'drain')) {
    throw new CheckpointRefusal('Finish the service drain before backup.');
  }
  /** @type {Map<string, Readonly<Record<string, any>>>} */
  const pausedSchedules = new Map();
  if (pause) {
    // The previous inventory, including its login receipts, must survive
    // intact. No candidate calendar or reset is being approved here.
    const { previous } = await inspectScheduleHandoff(
      context,
      appId,
      pause,
      [],
    );
    const schedules = createScheduleControl(context);
    for (const [scheduleId, expected] of previous) {
      const current = await schedules.getCursor({ appId, scheduleId });
      if (!current || !hasSameCanonicalJson(current, expected)) {
        throw new CheckpointRefusal('Cannot verify the paused schedule.');
      }
      pausedSchedules.set(scheduleId, current);
    }
  }
  const selected = pause?.revisionId ?? selectedLocalRevision(barrier);
  if (
    (selected && selected !== revisionId) ||
    (activation &&
      (activation.phase !== 'ACTIVE' ||
        activation.selected.revisionId !== revisionId ||
        activation.selected.artifactId !== artifactId)) ||
    (!activation &&
      lifecycle &&
      ((!selected && lifecycle.revisionId !== revisionId) ||
        (lifecycle.revisionId === revisionId &&
          lifecycle.artifactId &&
          lifecycle.artifactId !== artifactId)))
  ) {
    throw new CheckpointRefusal(
      'Finish activation and use the selected executable.',
    );
  }
  return {
    authority,
    rollbackArtifactId: activation?.rollbackCandidate?.artifactId ?? null,
    pausedSchedules,
  };
}

/**
 * Check the destination-local high water mark against both the retained
 * readiness floor and released control authority. No writable startup probe.
 * @param {Control} controlContext - Cold ledger.
 * @param {Layout} layout - Dedicated app roots.
 * @param {Authority} authority - Released coordinator.
 * @param {boolean} hasState - Whether the store exists.
 * @returns {Promise<string | undefined>} - Verified physical store ID.
 */
async function checkState(controlContext, layout, authority, hasState) {
  const { appId } = layout;
  const tableName = APPLICATION_STATE_TABLE_NAME;
  const binding = await resolveApplicationStateWriteBinding({
    appId,
    controlContext,
    applicationStateContext: { adapterName: 'lmdb', tableName },
  });
  if (!hasState) {
    if (binding)
      throw new CheckpointRefusal('Required application state is missing.');
    return;
  }
  const db = await createApplicationStateDBClient('lmdb', {
    path: layout.applicationStatePath,
    readOnly: true,
  });
  try {
    const table = createApplicationStateTable({ db, tableName });
    const storeId = (await table.readStoreIdentity())?.store_id;
    const scope = { storeId, namespace: appId };
    const current = await table.readCoordinatorAuthority(scope);
    const floor = binding?.destinationAuthorityFloor;
    if (
      !current ||
      current.epoch > authority.epoch ||
      (current.epoch === authority.epoch &&
        (current.coordinator_id !== authority.coordinatorId ||
          current.authority_id !== authority.authorityId)) ||
      (binding && binding.expectedStoreId !== storeId) ||
      (floor &&
        current.record_digest !== floor.record_digest &&
        current.epoch <= floor.epoch) ||
      (await table.readStoreRetirement(scope))
    ) {
      throw new CheckpointRefusal(
        'Application state does not match the stopped ledger.',
      );
    }
    return storeId;
  } finally {
    await db.close();
  }
}

/**
 * Open only private copies using the normal locked, read-only database path.
 * Collect reachability through the ledger's actual verified reads (including
 * the separate log chains), not a walk of arbitrary files in the data root.
 * @param {Layout} layout - Dedicated packaged storage.
 * @param {CheckpointIdentity} identity - Invoking executable.
 * @param {boolean} hasState - Whether application state has been initialized.
 * @returns {Promise<{payloadStoreId: string, payloads: string[], runs: number, rollbackArtifactId: string | null}>} - Exact verified inventory.
 */
export async function verifyColdHistory(layout, identity, hasState) {
  const { appId, revisionId } = identity;
  const payloadStoreId = localPayloadStoreId(layout.payloadPath);
  const store = createLocalExecutionPayloadStore({
    path: layout.payloadPath,
    storeId: payloadStoreId,
  });
  const payloads = new Set();
  /**
   * The ledger redacts every payload read failure. Retain our own refusal.
   * @type {unknown}
   */
  let refusal;
  const db = await createControlDBClient('lmdb', {
    path: layout.controlPath,
    readOnly: true,
  });
  try {
    const context = { db, tableName: layout.executionLedgerTable };
    const { authority, rollbackArtifactId, pausedSchedules } =
      await stoppedAuthority(context, identity);
    const storeId = await checkState(context, layout, authority, hasState);
    const ledger = createExecutionLedger({
      ...context,
      effectEvidenceVerifiers: [...APPLICATION_STATE_EFFECT_EVIDENCE_VERIFIERS],
      payloadStore: {
        async putJson() {
          throw new Error('Read-only checkpoint.');
        },
        async readBytes(value) {
          const reference = validateExecutionPayloadReference(value);
          const file = store.getPath(reference);
          try {
            checkPayloadFile(file, lstatSync(file));
            payloads.add(reference.digest.value);
            if (payloads.size > MAX_CHECKPOINT_PAYLOADS) {
              throw new CheckpointRefusal('Checkpoint payload limit exceeded.');
            }
          } catch (error) {
            if (error instanceof CheckpointRefusal) refusal ??= error;
            throw error;
          }
          return await store.readBytes(reference);
        },
      },
    });
    /** @param {unknown} value - Retained managed destination. */
    function checkDestination(value) {
      const { configuration } = normalizeApplicationStateDestination(value);
      if (
        configuration.namespace !== appId ||
        configuration.provider !== 'lmdb' ||
        configuration.storeId !== storeId
      ) {
        throw new CheckpointRefusal(
          'History requires a different application store.',
        );
      }
    }
    /** @type {Set<string>} */
    const discoveredSchedules = new Set();
    const manualSchedules = new Set();
    const history = await inventoryApplicationStateHistory({
      appId,
      ledger: {
        listRuns: ledger.listRuns,
        async rebuildRun(runId) {
          const view = await ledger.rebuildRun(runId);
          if (!view) return null;
          if (typeof view.run.trigger?.cause?.scheduleId === 'string') {
            discoveredSchedules.add(view.run.trigger.cause.scheduleId);
          } else if (view.events[0]?.actor?.kind === RUN_NOW_ACTOR_KIND) {
            // A manual run has no calendar cause, even after a minute joins.
            // Its immutable creation event and request must agree offline.
            try {
              const id = await readManualRequestId(context, appId, runId);
              const origin = await readRunNowRequest(context, appId, id);
              if (
                !origin ||
                origin.decision !== 'created' ||
                origin.originId !== id ||
                origin.runId !== runId ||
                origin.definitionId !== view.events[0].actor.id ||
                origin.revisionId !== view.run.revisionId ||
                origin.workflowId !== view.run.trigger.workflowId ||
                origin.createdAt !== view.run.createdAt
              ) {
                throw new Error('Inconsistent manual schedule origin.');
              }
              manualSchedules.add(origin.scheduleId);
            } catch {
              refusal = new CheckpointRefusal(
                'Cannot verify run-now request record.',
              );
              throw refusal;
            }
          }
          if (
            [RunStatus.RUNNING, RunStatus.BLOCKED].includes(view.run.status) &&
            view.run.revisionId !== revisionId
          ) {
            throw new CheckpointRefusal(
              'Unfinished work requires a different revision.',
            );
          }
          for (const effect of view.effects)
            checkDestination(effect.destination);
          if (view.run.trigger.kind === 'effect-successor') {
            checkDestination(view.run.trigger.contract.destination);
          }
          for (const attempt of view.attempts) {
            if (
              [AttemptStatus.CLAIMED, AttemptStatus.STARTED].includes(
                attempt.status,
              )
            ) {
              throw new CheckpointRefusal(
                'Settle in-flight attempts before backup.',
              );
            }
            // The first page verifies the entire retained prefix.
            if (
              !(await ledger.readActivityAttemptLogPage({
                appId,
                runId,
                attemptId: attempt.attemptId,
                limit: 1,
              }))
            ) {
              throw new CheckpointRefusal(
                'Cannot verify retained attempt logs.',
              );
            }
          }
          return view;
        },
      },
    });
    if (history.unsettledEffects) {
      throw new CheckpointRefusal(
        'Reconcile unsettled application-state effects before backup.',
      );
    }
    assertSettledApplicationStateHistory(history);
    const scheduleIds = new Set([
      ...pausedSchedules.keys(),
      ...discoveredSchedules,
      ...manualSchedules,
    ]);
    if (scheduleIds.size > 0) {
      const schedules = createScheduleControl(context);
      for (const scheduleId of scheduleIds) {
        const pausedCursor = pausedSchedules.get(scheduleId);
        try {
          const current =
            pausedCursor ?? (await schedules.getCursor({ appId, scheduleId }));
          if (!current) {
            if (manualSchedules.has(scheduleId))
              throw new Error('Missing run-now cursor.');
            continue;
          }
          const hold = await schedules.getRunNowHold(current);
          if (hold) {
            const origin = await readRunNowRequest(
              context,
              appId,
              hold.requestId,
            );
            const run = await ledger.getRun(
              createRunNowRunId(appId, hold.requestId),
            );
            if (
              !origin ||
              !run ||
              run.appId !== appId ||
              run.revisionId !== current.revisionId ||
              run.trigger?.kind !== 'workflow' ||
              run.trigger.workflowId !== origin.workflowId ||
              run.trigger.cause !== undefined
            ) {
              throw new Error('Cannot verify held run-now run.');
            }
          } else if (current.horizon > current.activationBoundary) {
            const atBoundary = await schedules.getOccurrence({
              occurrenceId: createScheduleOccurrenceId({
                appId,
                scheduleId,
                scheduledAt: current.activationBoundary,
              }),
            });
            if (
              atBoundary?.runNowId &&
              atBoundary.definitionId === current.definitionId
            ) {
              const run = await ledger.getRun(atBoundary.runId);
              if (
                !run ||
                run.appId !== appId ||
                run.revisionId !== current.revisionId ||
                run.trigger?.kind !== 'workflow' ||
                run.trigger.workflowId !== atBoundary.workflowId ||
                run.trigger.planId !== atBoundary.planId ||
                run.trigger.cause !== undefined
              ) {
                throw new Error('Cannot verify joined schedule run.');
              }
            }
          }
        } catch {
          throw new CheckpointRefusal(
            pausedCursor
              ? 'Cannot verify the paused schedule.'
              : 'Cannot verify retained schedule state.',
          );
        }
      }
    }
    return {
      rollbackArtifactId,
      payloadStoreId,
      payloads: [...payloads].sort(),
      runs: history.visitedRuns,
    };
  } catch (error) {
    throw refusal ?? error;
  } finally {
    await db.close();
  }
}

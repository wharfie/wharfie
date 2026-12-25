import { randomUUID } from 'node:crypto';
import { lstat, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { yieldToLocalStoreHost } from '../../lib/config/db.js';
import { createCoordinatorAuthority } from '../../lib/db/tables/coordinator-authority.js';
import { createCoordinatorQuiescenceBarrier } from '../../lib/db/tables/coordinator-quiescence-barrier.js';
import {
  createLedgerServiceId,
  createLedgerServiceLifecycle,
  createLedgerServiceOwnership,
} from '../../lib/db/tables/ledger-service-lifecycle.js';
import { createLocalApplicationActivation } from '../../lib/db/tables/local-application-activation.js';
import { inspectScheduleHandoff } from '../../lib/db/tables/local-schedule-handoff.js';
import { createScheduleControl } from '../../lib/db/tables/schedule-control.js';
import { hasSameCanonicalJson } from '../../lib/ledger/execution-ledger-contract.js';
import {
  isLocalAdmission,
  localPause,
  selectedLocalRevision,
} from '../../lib/ledger/local-admission.js';
import { assertLedgerOpaqueId } from '../../lib/ledger/record-key.js';
import { assertWorkflowRunId } from '../../lib/ledger/workflow-execution-contract.js';
import {
  createWorkloadScan,
  summarizeWorkloads,
} from '../../lib/ledger/workload-health.js';
import { resolveManifestActivityExecutionIdentity } from '../app-runs.js';
import {
  getLocalServiceSessionPrincipalId,
  getLocalServiceSessionScopeId,
  localSessionEndpointsAbsent,
} from '../local-service-session.js';
import { isLocalStoreHostClient } from '../local-store-host.js';
import { resolveManifestScheduleBindings } from '../manifest-schedule-binding.js';
import { SCHEDULE_MINUTE_MS } from '../schedule-definition.js';
import { RESIDENT_STATUS_COMMAND } from '../services/resident-activity-worker.js';
import {
  resolveExecutionLedgerStoreConfiguration,
  withExecutionLedger,
} from './execution-ledger-store.js';
import { inspectScheduleWindow } from './local-admission-command.js';
import {
  LocalOwnerCommandError,
  sendLocalOwnerCommand,
} from './local-owner-command.js';
import { summarizeOperatorWork } from './operator-status-work.js';

/**
 * @typedef {import('../../lib/db/tables/execution-ledger.js').ExecutionLedgerStore} Ledger
 * @typedef {{db: import('../../lib/db/base.js').DBClient, tableName: string, controlPath: string, sessionPath: string}} Context
 * @typedef {{revisionId: string, foregroundRunId: string | null, activeWork: {kind: string, runId: string} | null, supervision: 'attached'|'unmanaged'|'lost'|'unknown'}} Serving
 * @typedef {'responding'|'endpoints-absent'|'unknown'|'none'} OwnerProbe
 * @typedef {{revisionId: string, status: string, updatedAt: number}} Lifecycle
 * @typedef {{scheduleId: string, timeZone: string, runAtLogin: boolean, binding: string, cursorRevisionId: string | null, coalescing: boolean, due: number | null, earlierDueCount: number, overLimit: boolean, next: number | null}} Calendar
 * @typedef OperatorStatus
 * @property {1} schemaVersion - Public report version.
 * @property {'wharfie.operator-status'} kind - Report family.
 * @property {'none'} authority - Observation only.
 * @property {string} appId - Inspected application.
 * @property {string} revisionId - Inspecting build.
 * @property {number} observedAt - Calendar observation time.
 * @property {'present'|'absent'} controlStore - Control volume existence.
 * @property {'UNKNOWN'|'READY'|'FOREGROUND_ONLY'} readiness - Live probe result.
 * @property {Serving | null} serving - Confirmed session only.
 * @property {OwnerProbe} ownerProbe - Evidence about the recorded local owner, never a replacement proof.
 * @property {{lifecycle: Lifecycle | null, coordinatorStatus: string | null, activation: {phase: string, selectedRevisionId: string | null} | null}} recorded - Durable observations.
 * @property {{state: string, version: number, selectedRevisionId: string | null, pausedRevisionId: string | null} | null} admission - Local coordinator barrier.
 * @property {import('./operator-status-work.js').WorkSummary} work - All revisions of this app.
 * @property {Calendar[]} schedules - Calendar projections for the inspecting build.
 * @property {import('../../lib/ledger/workload-health.js').WorkloadHealth[]} [workloads] - Opt-in progress for this revision.
 */

/**
 * @param {unknown} value - Candidate JSON object.
 * @returns {value is Record<string, any>} - Whether value is a plain object.
 */
function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * @param {Record<string, any>} value - Candidate object.
 * @param {string[]} keys - Exact supported keys.
 * @returns {boolean} - Whether the object has exactly those keys.
 */
function hasExactKeys(value, keys) {
  const actual = Object.keys(value);
  return (
    actual.length === keys.length &&
    keys.every((key) => Object.prototype.hasOwnProperty.call(value, key))
  );
}

/**
 * @param {(candidate: unknown) => unknown} validator - Identity assertion.
 * @param {unknown} value - Candidate identity.
 * @returns {value is string} - Whether the identity is valid.
 */
function isValidId(validator, value) {
  try {
    validator(value);
    return true;
  } catch {
    return false;
  }
}

/**
 * Confirm that the local control volume itself is absent rather than damaged,
 * inaccessible, missing its table, or pointing through a broken symbolic link.
 * @param {string} controlPath - Resolved LMDB control root.
 * @returns {Promise<boolean>} - Whether the volume is cleanly absent.
 */
async function isControlVolumeAbsent(controlPath) {
  let root;
  try {
    root = await lstat(controlPath);
  } catch (cause) {
    return /** @type {NodeJS.ErrnoException} */ (cause).code === 'ENOENT';
  }
  if (root.isSymbolicLink()) {
    try {
      const target = await stat(controlPath);
      if (!target.isDirectory()) return false;
    } catch {
      return false;
    }
  } else if (!root.isDirectory()) {
    return false;
  }
  try {
    await lstat(join(controlPath, 'lmdb'));
    return false;
  } catch (cause) {
    return /** @type {NodeJS.ErrnoException} */ (cause).code === 'ENOENT';
  }
}

/**
 * A successful read through the store host alone is not an application
 * readiness proof. Challenge the exact accepting session, then check the
 * durable owner, lifecycle and still-active coordinator after the response.
 * @param {Ledger} ledger - Read-only verified run lookup.
 * @param {Context} context - Existing control store.
 * @param {string} appId - Inspected application.
 * @returns {Promise<{serving: Serving | null, ownerProbe: OwnerProbe, lifecycle: Lifecycle | null, coordinatorStatus: string | null}>} - Live and retained evidence, separately.
 */
async function observeResident(ledger, context, appId) {
  const serviceId = createLedgerServiceId({ appId });
  const sessionRoot = context.sessionPath;
  const owners = createLedgerServiceOwnership(context);
  const owner = await owners.getOwnership({ serviceId });
  let reply;
  let absent = false;
  if (
    owner?.ownerKind === 'resident' &&
    owner.scopeId === getLocalServiceSessionScopeId({ sessionRoot }) &&
    owner.principalId === getLocalServiceSessionPrincipalId()
  ) {
    const session = { serviceId, sessionId: owner.sessionId, sessionRoot };
    const probe = (/** @type {boolean} */ includeSupervision) =>
      sendLocalOwnerCommand({
        ...session,
        requestId: randomUUID(),
        command: RESIDENT_STATUS_COMMAND,
        request: includeSupervision ? { appId, includeSupervision } : { appId },
      });
    // Earlier residents accept exactly {appId}. Only an authenticated
    // rejection warrants trying that read, never a timeout or a bad reply.
    reply = await probe(true).catch((error) =>
      error instanceof LocalOwnerCommandError && error.kind === 'rejected'
        ? probe(false).catch(() => null)
        : null,
    );
    // An unanswered challenge alone is ambiguous, including for old builds.
    // Check both listeners without unlinking either or acting on a saved PID.
    // A live store host is a process at work on this store, such as a
    // replacement still inspecting this owner. Never call that stranded.
    if (
      !reply &&
      process.platform !== 'win32' &&
      !isLocalStoreHostClient(context.db)
    )
      absent = await localSessionEndpointsAbsent(session).catch(() => false);
  }
  const service = await createLedgerServiceLifecycle(context).get({
    serviceId,
  });
  const coordinator = await createCoordinatorAuthority(context).get({ appId });
  const recorded = {
    lifecycle: service
      ? {
          revisionId: service.revisionId,
          status: service.status,
          updatedAt: service.updatedAt,
        }
      : null,
    coordinatorStatus: coordinator?.status ?? null,
  };
  const unknown = {
    serving: null,
    ownerProbe: /** @type {OwnerProbe} */ (owner ? 'unknown' : 'none'),
    ...recorded,
  };
  if (
    !owner ||
    service?.status !== 'READY' ||
    service.sessionId !== owner.sessionId ||
    coordinator?.status !== 'ACTIVE' ||
    coordinator.coordinatorId !== owner.sessionId
  )
    return unknown;

  if (!reply) {
    if (absent) {
      const retained = await owners.getOwnership({ serviceId });
      if (
        retained &&
        retained.sessionId === owner.sessionId &&
        retained.generation === owner.generation
      )
        return { ...unknown, ownerProbe: 'endpoints-absent' };
    }
    return unknown;
  }
  const fields = ['appId', 'revisionId', 'foregroundRunId', 'activeWork'];
  if (!isPlainObject(reply)) return unknown;
  if (Object.hasOwn(reply, 'supervision')) {
    if (!['attached', 'unmanaged', 'lost'].includes(reply.supervision))
      return unknown;
    fields.push('supervision');
  }
  if (
    !hasExactKeys(reply, fields) ||
    reply.appId !== appId ||
    service.revisionId !== reply.revisionId
  )
    return unknown;
  const { foregroundRunId, activeWork } = reply;
  if (
    (foregroundRunId !== null &&
      !isValidId(assertWorkflowRunId, foregroundRunId)) ||
    (activeWork !== null &&
      (!isPlainObject(activeWork) ||
        !hasExactKeys(activeWork, ['kind', 'runId']) ||
        !['manual', 'workflow', 'timer'].includes(activeWork.kind) ||
        !isValidId(assertLedgerOpaqueId, activeWork.runId) ||
        (foregroundRunId !== null && activeWork.runId !== foregroundRunId)))
  )
    return unknown;
  const runId = foregroundRunId ?? activeWork?.runId;
  if (runId !== undefined) {
    const run = await ledger.getRun(runId);
    const expectedKind = activeWork?.kind === 'manual' ? 'manual' : 'workflow';
    if (
      !run ||
      run.appId !== appId ||
      run.revisionId !== service.revisionId ||
      run.trigger.kind !== expectedKind ||
      (foregroundRunId !== null && expectedKind !== 'workflow')
    )
      return unknown;
  }
  const current = await owners.getOwnership({ serviceId });
  if (
    !current ||
    current.sessionId !== owner.sessionId ||
    current.generation !== owner.generation
  )
    return unknown;
  return {
    ...recorded,
    ownerProbe: 'responding',
    serving: {
      revisionId: service.revisionId,
      supervision: reply.supervision ?? 'unknown',
      foregroundRunId,
      activeWork: activeWork && {
        kind: activeWork.kind,
        runId: activeWork.runId,
      },
    },
  };
}

/**
 * Use the same verified schedule windows as admission status. A different
 * inspecting build can forecast its own calendar, not the serving build's.
 * @param {import('../durable-activity-host.js').ManifestActivityExecution} execution - Sealed build.
 * @param {Ledger | null} ledger - Verified history or absent volume.
 * @param {Context | null} context - Existing store or absent volume.
 * @returns {Promise<OperatorStatus>} - Status V1, without command-specific next steps.
 */
async function observe(execution, ledger, context) {
  const identity = resolveManifestActivityExecutionIdentity(execution);
  const { appId, revisionId } = identity;
  const bindings = resolveManifestScheduleBindings(execution);
  const workloads = createWorkloadScan(identity, bindings);
  const barrier = context && createCoordinatorQuiescenceBarrier(context);
  const current = barrier && (await barrier.get({ appId }));
  const pause = isLocalAdmission(current) ? localPause(current) : undefined;
  const review =
    context && pause
      ? await inspectScheduleHandoff(context, appId, pause, bindings)
      : undefined;
  // The scan grows with retained history. Give way to a starting worker.
  const giveWay = async () => {
    if (context)
      await yieldToLocalStoreHost({ storePath: context.controlPath });
  };
  const work = await summarizeOperatorWork(ledger, appId, giveWay, workloads);
  const activation =
    context && (await createLocalApplicationActivation(context).get({ appId }));
  // A starting resident activates its schedules before it can answer READY.
  // Read its cursors after the probe, never from before that activation.
  const { serving, ownerProbe, lifecycle, coordinatorStatus } =
    context && ledger
      ? await observeResident(ledger, context, appId)
      : {
          serving: null,
          ownerProbe: /** @type {const} */ ('none'),
          lifecycle: null,
          coordinatorStatus: null,
        };
  const store = context && createScheduleControl(context);
  if (store && review) {
    for (const [scheduleId, expectedCursor] of review.previous.entries()) {
      const currentCursor = await store.getCursor({ appId, scheduleId });
      if (
        !currentCursor ||
        !hasSameCanonicalJson(currentCursor, expectedCursor)
      ) {
        throw new Error('Paused schedule cursor changed or disappeared.');
      }
    }
  }
  const observedAt = Date.now();
  const minute =
    Math.floor(observedAt / SCHEDULE_MINUTE_MS) * SCHEDULE_MINUTE_MS;
  const schedules = [];
  for (const binding of bindings) {
    const carry =
      review?.previous.has(binding.scheduleId) &&
      !review.resetSchedules.includes(binding.scheduleId);
    const window = await inspectScheduleWindow(
      store,
      binding,
      minute,
      carry,
      ledger,
    );
    schedules.push({
      scheduleId: binding.scheduleId,
      timeZone: window.timeZone,
      runAtLogin: window.runAtLogin,
      binding: window.binding,
      cursorRevisionId: window.revisionId,
      coalescing: window.coalescing,
      due: window.due,
      earlierDueCount: window.earlierDueCount,
      overLimit: window.overLimit,
      next: window.next,
    });
  }
  if (barrier && (await barrier.get({ appId }))?.version !== current?.version)
    throw new Error('Admission changed during inspection.');
  // Even one page can overlap a replacement. Check after the final read
  // rather than report its predecessor as stranded while a new host waits.
  await giveWay();
  return {
    schemaVersion: 1,
    kind: 'wharfie.operator-status',
    authority: 'none',
    appId,
    revisionId,
    observedAt,
    controlStore: context ? 'present' : 'absent',
    readiness: !serving
      ? 'UNKNOWN'
      : serving.foregroundRunId
        ? 'FOREGROUND_ONLY'
        : 'READY',
    serving,
    ownerProbe,
    recorded: {
      lifecycle,
      coordinatorStatus,
      activation: activation
        ? {
            phase: activation.phase,
            selectedRevisionId: activation.selected?.revisionId ?? null,
          }
        : null,
    },
    admission: context
      ? {
          state: current?.state ?? 'OPEN',
          version: current?.version ?? 0,
          selectedRevisionId: selectedLocalRevision(current),
          pausedRevisionId: pause?.revisionId ?? null,
        }
      : null,
    work,
    schedules,
    ...(workloads
      ? { workloads: summarizeWorkloads(workloads, observedAt) }
      : {}),
  };
}

/**
 * One read-only handle for every table. The normal adapter routes these
 * reads to a live host and arbitrates races with the native holder lock.
 * @param {import('../durable-activity-host.js').ManifestActivityExecution} execution - Inspected source or SEA.
 * @returns {Promise<OperatorStatus>} - Non-authoritative observation.
 */
export async function readOperatorStatus(execution) {
  const configuration = resolveExecutionLedgerStoreConfiguration();
  if (configuration.adapterName !== 'lmdb')
    throw new Error('Operator status requires local LMDB.');
  try {
    return await withExecutionLedger(
      async (ledger, context) => await observe(execution, ledger, context),
      { configuration, readOnly: true },
    );
  } catch (error) {
    if (
      /** @type {NodeJS.ErrnoException} */ (error).code !==
      'WHARFIE_READ_ONLY_STORE_NOT_FOUND'
    )
      throw error;
    // The adapter also uses this code for malformed data files, inaccessible
    // paths and missing tables. Only a missing volume is an empty history.
    if (await isControlVolumeAbsent(configuration.controlPath))
      return await observe(execution, null, null);
    throw error;
  }
}

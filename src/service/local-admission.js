import { createCoordinatorQuiescenceBarrier } from '../../lib/db/tables/coordinator-quiescence-barrier.js';
import {
  createLocalApplicationActivation,
  prepareLocalDrainActivation,
} from '../../lib/db/tables/local-application-activation.js';
import {
  createScheduleControl,
  scheduleCursorFence,
} from '../../lib/db/tables/schedule-control.js';
import {
  LOCAL_SCHEDULE_HANDOFF_MAX_TRANSFER,
  inspectScheduleHandoff,
  localTransitionChecks,
  prepareLocalScheduleHandoff,
  prepareLocalSchedulePause,
} from '../../lib/db/tables/local-schedule-handoff.js';
import {
  admissionRequestId,
  assertLocalAdmissionRevision,
  drainSuffix,
  isLocalAdmission,
  localPause,
} from '../../lib/ledger/local-admission.js';
import { resolveManifestActivityExecutionIdentity } from '../app-runs.js';
import { resolveManifestScheduleBindings } from '../manifest-schedule-binding.js';
import {
  assertLocalApplicationQuiescent,
  inspectLocalApplicationQuiescence,
} from './local-application-quiescence.js';

export const LOCAL_ADMISSION_COMMAND = 'local-admission';

/**
 * @typedef {import('../../lib/db/tables/coordinator-quiescence-barrier.js').CoordinatorQuiescenceBarrierSnapshot} Barrier
 * @typedef {import('../../lib/db/tables/execution-ledger.js').ExecutionLedgerStore} Ledger
 * @typedef {{db: import('../../lib/db/base.js').DBClient, tableName: string}} Context
 */

/**
 * Check before changing the durable service, readiness or coordinator.
 * Only an explicitly paused and drained application can stage a different
 * worker revision. A current revision can still drain its own accepted work.
 * @param {Ledger} ledger - Exclusively held local ledger.
 * @param {Context} context - Same control store.
 * @param {{appId: string, revisionId: string}} identity - Proposed worker.
 */
export async function checkLocalWorkerSelection(ledger, context, identity) {
  const { appId, revisionId } = identity;
  const current = await createCoordinatorQuiescenceBarrier(context).get({
    appId,
  });
  assertLocalAdmissionRevision(current, revisionId);
  if (!isLocalAdmission(current)) return;
  const pause = localPause(current);
  if (pause && pause.revisionId !== revisionId) {
    assertLocalApplicationQuiescent(
      await inspectLocalApplicationQuiescence({ ledger, appId }),
    );
  }
}

/**
 * Only an authenticated command from the holder can change a local pause.
 * The retained generation fences all fresh admissions, including offline
 * starts. The draining worker keeps its regular dispatch and recovery path.
 * @param {{ledger: Ledger, controlContext: Context, execution: import('../durable-activity-host.js').ManifestActivityExecution, artifactId?: string, ownership: Readonly<Record<string, any>>, requestId: string, request: import('../../lib/ledger/local-admission.js').AdmissionChange, now?: () => number}} options - Held worker and operator intent.
 * @returns {Promise<{appId: string, revisionId: string, state: string, version: number}>} - Accepted generation.
 */
export async function changeLocalAdmission(options) {
  const {
    ledger,
    execution,
    request,
    requestId,
    controlContext: context,
    ownership: owner,
  } = options;
  const { appId, revisionId } =
    resolveManifestActivityExecutionIdentity(execution);
  const authority = ledger.getCoordinatorAuthority();
  if (
    !authority ||
    authority.appId !== appId ||
    authority.coordinatorId !== owner.sessionId ||
    requestId !== admissionRequestId(request) ||
    request.appId !== appId ||
    request.revisionId !== revisionId
  ) {
    throw new Error('Admission request does not match the resident revision.');
  }
  const selection = {
    context,
    appId,
    revisionId,
    owner,
    bindings: resolveManifestScheduleBindings(execution),
  };
  const current = await createCoordinatorQuiescenceBarrier(context).get({
    appId,
  });
  const paused = localPause(current);
  assertLocalAdmissionRevision(current, revisionId);
  const result = (/** @type {Barrier} */ barrier) => ({
    appId,
    revisionId,
    state: barrier.state,
    version: barrier.version,
  });
  if (
    current &&
    current.lastRequestId ===
      (request.action === 'pause'
        ? `${requestId}:${paused?.watermarkId}`
        : requestId)
  ) {
    await ledger.assertCurrentCoordinatorAuthority();
    return result(current);
  }
  if ((current?.version ?? 0) !== request.expectedVersion) {
    throw new Error('Admission changed. Inspect the current version.');
  }
  const observedAt = Math.max(
    current?.updatedAt ?? 0,
    (options.now ?? Date.now)(),
  );
  const transition = (
    /** @type {string} */ id,
    /** @type {import('../../lib/db/tables/local-schedule-handoff.js').Changes} */ changes,
  ) =>
    createCoordinatorQuiescenceBarrier({
      db: context.db,
      tableName: context.tableName,
      localAdmission: { requestId: id, ...changes },
    });
  if (request.action === 'pause') {
    if (paused) throw new Error('Admission is already paused.');
    const activationChange = request.drain
      ? await prepareLocalDrainActivation({
          ...context,
          appId,
          revisionId,
          artifactId: options.artifactId ?? '',
          ...request.drain,
          observedAt,
        })
      : undefined;
    // A newly installed or non-drain-updated resident publishes READY while
    // activation is still ACTIVATING, deferring schedule cursor creation until
    // its next poll. Before local admission pins a revision, activate any
    // uninitialized cursor for this exact revision before capturing the pause
    // watermark; once local admission is active, missing cursors stay fatal.
    if (
      !isLocalAdmission(current) &&
      selection.bindings.length > 0 &&
      selection.bindings.length <= LOCAL_SCHEDULE_HANDOFF_MAX_TRANSFER
    ) {
      const scheduleControl = createScheduleControl({
        ...context,
        coordinatorAuthority: authority,
      });
      for (const binding of selection.bindings) {
        const cursor = await scheduleControl.getCursor({
          appId,
          scheduleId: binding.scheduleId,
        });
        if (
          !cursor ||
          cursor.revisionId !== revisionId ||
          cursor.definitionId !== binding.definitionId
        ) {
          await scheduleControl.activate({
            appId,
            scheduleId: binding.scheduleId,
            revisionId,
            definitionId: binding.definitionId,
            owner,
            observedAt,
          });
        }
      }
    }
    const snapshot = await prepareLocalSchedulePause(
      { ...selection, activationChange },
      request.expectedVersion + 1,
    );
    const id = `${requestId}:${snapshot.id}`;
    return result(
      (
        await transition(id, snapshot.changes).close({
          authority,
          requestId: id,
          predecessor: current,
          observedAt,
        })
      ).barrier,
    );
  }
  if (drainSuffix(paused?.drain) !== drainSuffix(request.drain)) {
    throw new Error('Service drain requires the exact managed update.');
  }
  if (request.drain) {
    const activation = await createLocalApplicationActivation(context).get({
      appId,
    });
    if (
      activation?.phase !== 'ACTIVE' ||
      activation.lastTransition?.transitionId !== request.drain.transitionId ||
      activation.selected?.artifactId !== options.artifactId ||
      activation.selected?.revisionId !== revisionId ||
      (request.action === 'handoff' && request.resetSchedules.length !== 0)
    ) {
      throw new Error('Cannot reopen outside the verified service drain.');
    }
  }
  if (
    !current ||
    !paused ||
    paused.revisionId !==
      (request.action === 'handoff' ? request.fromRevisionId : revisionId)
  ) {
    throw new Error(
      'Expected the exact paused revision. Inspect admission status.',
    );
  }
  const review = await inspectScheduleHandoff(
    context,
    appId,
    paused,
    selection.bindings,
  );
  let changes;
  if (request.action === 'handoff') {
    if (
      JSON.stringify(request.resetSchedules) !==
      JSON.stringify(review.resetSchedules)
    ) {
      throw new Error(
        'Explicit new boundaries are required for exactly the changed schedules.',
      );
    }
    assertLocalApplicationQuiescent(
      await inspectLocalApplicationQuiescence({ ledger, appId }),
    );
    changes = await prepareLocalScheduleHandoff(selection, review, observedAt);
  } else {
    if (review.resetSchedules.length !== 0) {
      throw new Error('Paused schedules do not match the selected revision.');
    }
    changes = await localTransitionChecks(selection);
    changes.conditionChecks.push(review.fence);
    for (const cursor of review.previous.values()) {
      changes.conditionChecks.push(scheduleCursorFence(cursor));
    }
  }
  // Death after adoption leaves the source watermark intact and CLOSED.
  // A subsequent operator can still resume the old worker or finish the swap.
  let predecessor = current;
  if (current.authority.epoch !== authority.epoch) {
    const id = `local-admission:adopt:${paused.revisionId}:${current.version}${drainSuffix(paused.drain)}:${paused.watermarkId}`;
    predecessor = (
      await transition(id, await localTransitionChecks(selection)).adopt({
        authority,
        predecessor: current,
        requestId: id,
        observedAt,
      })
    ).barrier;
  }
  return result(
    (
      await transition(requestId, changes).reopen({
        authority,
        requestId,
        predecessor,
        observedAt,
      })
    ).barrier,
  );
}

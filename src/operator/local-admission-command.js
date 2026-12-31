import { sendResidentAdmissionChange } from '../service/local-admission-client.js';
import { Command } from 'commander';
import { createCoordinatorQuiescenceBarrier } from '../ledger/coordinator-quiescence-barrier.js';
import {
  createLedgerServiceId,
  createLedgerServiceLifecycle,
} from '../ledger/ledger-service-lifecycle.js';
import { createScheduleControl } from '../ledger/schedule-control.js';
import { inspectScheduleHandoff } from '../ledger/local-schedule-handoff.js';
import { RunStatus } from '../ledger/records/execution-ledger-contract.js';
import {
  localPause,
  selectedLocalRevision,
} from '../ledger/records/local-admission.js';
import { createScheduleOccurrenceId } from '../ledger/records/schedule-occurrence.js';
import { resolveManifestActivityExecutionIdentity } from '../execution/app-runs.js';
import { compareCanonicalStrings } from '../contracts/canonical-order.js';
import { resolveManifestScheduleBindings } from '../execution/manifest-schedule-binding.js';
import {
  SCHEDULE_MINUTE_MS,
  SCHEDULE_OCCURRENCE_MAX_SCAN_MINUTES,
  findDueScheduleOccurrences,
  nearbyScheduleMinute,
} from '../contracts/schedule-definition.js';
import { inspectLocalApplicationQuiescence } from '../service/local-application-quiescence.js';
import { readRunNowRun } from '../service/resident-run-now.js';
import { verifyCoalescedRunStatus } from '../service/resident-schedule-observer.js';
import { withOperatorStdoutReserved } from './durable-workflow-start-command.js';
import { describeWorkerStartup } from './execution-timing.js';
import {
  resolveExecutionLedgerStoreConfiguration,
  withExecutionLedger,
} from '../service/execution-ledger-store.js';

/**
 * Never expose a sealed input or infer an admission from the cron expression.
 * The last matching slot is shown only with its retained occurrence record.
 * @param {ReturnType<typeof createScheduleControl> | null} store - Read-only schedule store, or confirmed absent.
 * @param {import('../contracts/schedule-definition.js').ManifestScheduleBinding} binding - Sealed schedule.
 * @param {number} minute - Observed UTC minute.
 * @param {boolean} [carry] - The reviewed handoff preserves this calendar.
 * @param {import('../ledger/execution-ledger.js').ExecutionLedgerStore | null} [ledger] - For operator status, verify the run holding this cursor.
 * @returns {Promise<Record<string, any>>} - Redacted scheduling evidence.
 */
export async function inspectScheduleWindow(
  store,
  binding,
  minute,
  carry = false,
  ledger,
) {
  const { appId, scheduleId, scheduleDefinition, definitionId } = binding;
  const cursor = await store?.getCursor({ appId, scheduleId });
  const matches =
    cursor?.definitionId === definitionId &&
    cursor.revisionId === binding.revisionId;
  const horizon = cursor && (matches || carry) ? cursor.horizon : minute;
  const next = nearbyScheduleMinute(
    scheduleDefinition,
    Math.max(minute, horizon) + SCHEDULE_MINUTE_MS,
    1,
  );
  const calendarMinute =
    cursor && (matches || carry) && horizon > cursor.activationBoundary
      ? nearbyScheduleMinute(scheduleDefinition, horizon, -1)
      : null;
  const previous =
    cursor &&
    calendarMinute !== null &&
    calendarMinute > cursor.activationBoundary
      ? calendarMinute
      : null;
  const lastWasLogin =
    cursor?.loginOccurrenceId !== undefined &&
    (previous === null || cursor.loginScheduledAt >= previous);
  let last = null;
  let coalescing = false;
  if (
    store &&
    cursor &&
    (matches || carry) &&
    (lastWasLogin || previous !== null)
  ) {
    const occurrenceId = lastWasLogin
      ? cursor.loginOccurrenceId
      : createScheduleOccurrenceId({
          appId,
          scheduleId,
          scheduledAt: /** @type {number} */ (previous),
        });
    const occurrence = await store.getOccurrence({ occurrenceId });
    if (
      !occurrence ||
      occurrence.occurrenceId !== occurrenceId ||
      occurrence.scheduleId !== scheduleId ||
      occurrence.appId !== appId ||
      occurrence.scheduledAt !==
        (lastWasLogin ? cursor.loginScheduledAt : previous) ||
      !!occurrence.cause.loginMode !== lastWasLogin ||
      occurrence.definitionId !== cursor.definitionId
    ) {
      throw new Error('Cannot verify the last admitted schedule occurrence.');
    }
    // Use the same cursor and receipt as the forecast. A second read could
    // pair an old due window with a new run admitted during the inspection.
    if (
      ledger &&
      matches &&
      scheduleDefinition.overlap === 'coalesce' &&
      occurrence.scheduledAt === horizon
    ) {
      if (
        (cursor.loginOccurrenceId && !scheduleDefinition.runAtLogin) ||
        (occurrence.cause.loginMode === 'catch-up' && previous !== horizon)
      )
        throw new Error('Cannot verify the schedule login occurrence.');
      const status = await verifyCoalescedRunStatus({
        ledger,
        binding,
        cursor,
        occurrenceId,
        receipt: occurrence,
      });
      coalescing = status === RunStatus.RUNNING;
    }
    last = {
      scheduledAt: occurrence.scheduledAt,
      runId: occurrence.runId,
      skipped: occurrence.skipped,
      ...(occurrence.cause.loginMode
        ? { loginMode: occurrence.cause.loginMode }
        : {}),
    };
  } else if (store && cursor && (matches || carry)) {
    // Only a slot that joined run-now work is recorded at its own boundary.
    const joined = await store.getOccurrence({
      occurrenceId: createScheduleOccurrenceId({
        appId,
        scheduleId,
        scheduledAt: cursor.activationBoundary,
      }),
    });
    if (joined?.runNowId && joined.definitionId === cursor.definitionId) {
      const { scheduledAt, runId, skipped } = joined;
      last = { scheduledAt, runId, skipped };
    }
  }
  // Active run-now work also holds a coalescing calendar. Always verify the
  // hold when inspecting a matching or carried coalescing cursor.
  const hold =
    store &&
    cursor &&
    (matches || carry) &&
    scheduleDefinition.overlap === 'coalesce'
      ? await store.getRunNowHold(cursor)
      : null;
  if (ledger && matches && hold) {
    const run = await readRunNowRun(ledger, binding, hold.requestId);
    coalescing = run.status === RunStatus.RUNNING;
  }
  const overLimit =
    minute - horizon >
    SCHEDULE_MINUTE_MS * SCHEDULE_OCCURRENCE_MAX_SCAN_MINUTES;
  const due =
    !overLimit && minute > horizon
      ? findDueScheduleOccurrences(scheduleDefinition, {
          afterExclusiveMs: horizon,
          throughInclusiveMs: minute,
          minuteScanLimit: SCHEDULE_OCCURRENCE_MAX_SCAN_MINUTES,
        })
      : null;
  return {
    scheduleId,
    timeZone: scheduleDefinition.timeZone ?? 'UTC',
    runAtLogin: !!scheduleDefinition.runAtLogin,
    revisionId: cursor?.revisionId ?? null,
    horizon: cursor?.horizon ?? null,
    binding: !cursor
      ? 'inactive'
      : matches
        ? 'current'
        : carry
          ? 'transferable'
          : 'different',
    last,
    ...(ledger === undefined ? {} : { coalescing }),
    due: due?.occurrences[0] ?? null,
    earlierDueCount: due?.skipped?.count ?? 0,
    overLimit,
    next,
  };
}

/**
 * Inspect a retained pause even with the worker stopped. Mutations always
 * require the live, exact resident. A lost reply never authorizes fallback to
 * a direct store write or an unreviewed generation.
 * @param {import('../execution/app-runs.js').ManifestActivityExecution} execution - Selected sealed app.
 * @param {'pause'|'resume'|'status'|'handoff'} action - Operation.
 * @param {{ifVersion?: string, fromRevision?: string, resetSchedule?: string[], timing?: boolean}} flags - Reviewed generation and handoff policy.
 * @returns {Promise<Record<string, any>>} - Redacted report or receipt.
 */
async function operate(execution, action, flags) {
  const { ifVersion: version, fromRevision, resetSchedule } = flags;
  if (
    action !== 'handoff' &&
    (fromRevision !== undefined || resetSchedule !== undefined)
  ) {
    throw new TypeError(
      'Only handoff accepts --from-revision and --reset-schedule.',
    );
  }
  if (flags.timing && action !== 'status')
    throw new TypeError('Only status accepts --timing.');
  const { appId, revisionId } =
    resolveManifestActivityExecutionIdentity(execution);
  const configuration = resolveExecutionLedgerStoreConfiguration();
  if (configuration.adapterName !== 'lmdb') {
    throw new Error('Local admission requires LMDB.');
  }
  const serviceId = createLedgerServiceId({ appId });
  if (action === 'status') {
    if (version !== undefined) throw new TypeError('Status takes no version.');
    const bindings = resolveManifestScheduleBindings(execution);
    return await withExecutionLedger(
      async (ledger, context) => {
        const barrier = createCoordinatorQuiescenceBarrier(context);
        const current = await barrier.get({ appId });
        const paused = localPause(current);
        const review = paused
          ? await inspectScheduleHandoff(context, appId, paused, bindings)
          : undefined;
        const service = await createLedgerServiceLifecycle(context).get({
          serviceId,
        });
        const quiescence = await inspectLocalApplicationQuiescence({
          ledger,
          appId,
        });
        const schedules = [];
        const store = createScheduleControl(context);
        const minute =
          Math.floor(Date.now() / SCHEDULE_MINUTE_MS) * SCHEDULE_MINUTE_MS;
        for (const binding of bindings) {
          const carry =
            review?.previous.has(binding.scheduleId) &&
            !review.resetSchedules.includes(binding.scheduleId);
          schedules.push(
            await inspectScheduleWindow(store, binding, minute, carry),
          );
        }
        if ((await barrier.get({ appId }))?.version !== current?.version) {
          throw new Error('Admission changed during inspection. Retry status.');
        }
        return {
          appId,
          revisionId,
          state: current?.state ?? 'OPEN',
          version: current?.version ?? 0,
          pausedRevisionId: paused?.revisionId ?? null,
          ...(paused?.drain ? { serviceDrain: paused.drain } : {}),
          selectedRevisionId: selectedLocalRevision(current),
          resetSchedules: review?.resetSchedules ?? [],
          lifecycle: service
            ? { revisionId: service.revisionId, status: service.status }
            : null,
          ...(flags.timing ? { timing: describeWorkerStartup(service) } : {}),
          quiescence,
          schedules,
        };
      },
      { configuration, readOnly: true },
    );
  }
  if (
    (action !== 'pause' && action !== 'resume' && action !== 'handoff') ||
    version === undefined ||
    !/^(0|[1-9]\d*)$/.test(version)
  ) {
    throw new TypeError(
      'Use status, or pause/resume/handoff with --if-version <version>.',
    );
  }
  const identity = { appId, revisionId, expectedVersion: Number(version) };
  const request =
    action === 'handoff'
      ? {
          ...identity,
          action,
          fromRevisionId: fromRevision ?? '',
          resetSchedules: [...(resetSchedule ?? [])].sort(
            compareCanonicalStrings,
          ),
        }
      : { ...identity, action };
  return await withExecutionLedger(
    async (_ledger, context) =>
      await sendResidentAdmissionChange(
        context,
        configuration.sessionPath,
        request,
      ),
    { configuration, readOnly: true },
  );
}

/**
 * @param {{loadExecution: (options: Record<string, any>) => Promise<import('./durable-worker-command.js').DurableWorkerExecutionHandle>, includeDirOption?: boolean, processRef?: {exitCode: number | undefined}}} options - Source or embedded loader.
 * @returns {Command} - Fresh operator command.
 */
export function createLocalAdmissionCommand(options) {
  const command = new Command('admission')
    .description('Inspect, pause, resume or hand off local workflow admission')
    .argument('<action>', 'status, pause, resume or handoff')
    .option('--if-version <version>', 'Exact version from admission status')
    .option('--from-revision <id>', 'Paused source revision for handoff')
    .option(
      '--reset-schedule <ids...>',
      'Accept new boundaries for exactly these changed schedules',
    )
    .option('--timing', 'Include recorded worker startup times in status')
    .option('--json', 'Print one compact JSON report');
  if (options.includeDirOption)
    command.option(
      '--dir <dir>',
      'Directory containing wharfie.app.js or wharfie.app.json',
    );
  return command.action(async (action, flags) => {
    try {
      const result = await withOperatorStdoutReserved(async () => {
        const loaded = await options.loadExecution(flags);
        try {
          return await operate(loaded.execution, action, flags);
        } finally {
          await loaded.cleanup?.();
        }
      });
      console.log(JSON.stringify(result, null, flags.json ? 0 : 2));
    } catch (error) {
      console.error(
        error instanceof Error
          ? error.message
          : 'Local admission operation failed.',
      );
      (options.processRef || process).exitCode = 1;
    }
  });
}

export { sendResidentAdmissionChange } from '../service/local-admission-client.js';

import { Command, InvalidArgumentError } from 'commander';
import { LOCAL_STORE_HOST_PROTOCOL_ERROR_CODE } from '../local-store-host.js';
import { withOperatorStdoutReserved } from './durable-workflow-start-command.js';
import { readOperatorStatus } from './operator-status.js';
import { renderTerminalSafeJson } from './terminal-safe-json.js';

const DIRECTORY_MAX_BYTES = 4096;

/** @typedef {{code: string, message: string, argv: string[] | null}} NextStep */

/**
 * @param {string} value - Current CLI value.
 * @param {string | undefined} previous - Previous value.
 * @returns {string} - App directory.
 */
function parseDirectory(value, previous) {
  if (
    previous !== undefined ||
    value.length === 0 ||
    value.includes('\0') ||
    Buffer.byteLength(value, 'utf8') > DIRECTORY_MAX_BYTES
  ) {
    throw new InvalidArgumentError(
      `--dir must be specified once as a nonempty path of at most ${DIRECTORY_MAX_BYTES} bytes.`,
    );
  }
  return value;
}

/**
 * Only suggest reads. In particular an unanswered probe cannot distinguish
 * a stopped process from an unreachable, draining or older owner.
 * @param {import('./operator-status.js').OperatorStatus} status - Verified observation.
 * @param {boolean} source - Source command syntax.
 * @returns {NextStep[]} - Operator-relative arguments, never a shell command.
 */
function nextSteps(status, source) {
  const { serving, work, admission, recorded, revisionId } = status;
  const { activation } = recorded;
  /** @type {NextStep[]} */
  const steps = [];
  const first = work.blockers[0];
  if (first) {
    steps.push({
      code: 'inspect-run',
      message:
        first.state === 'blocked'
          ? 'Inspect the uncertain outcome and verify external effects before intervention.'
          : first.state === 'signal'
            ? 'Inspect the current signal wait before sending a signal.'
            : 'Inspect outstanding work and its pinned revision.',
      argv: ['inspect', '--run-id', first.runId, '--json'],
    });
  }
  if (work.blockersTruncated)
    steps.push({
      code: 'list-runs',
      message: 'Page through all runs.',
      argv: ['list', '--json'],
    });
  if (status.controlStore === 'absent') {
    steps.push({
      code: 'check-store',
      message: 'Verify the app and data root; no local ledger was found.',
      argv: null,
    });
  } else if (!serving) {
    steps.push({
      code: 'check-owner',
      message:
        'Check the worker or supervisor and inspect authority privately. Unknown readiness does not prove exit.',
      argv: [
        'coordinator',
        'inspect',
        ...(source ? ['--app-id', status.appId] : []),
        '--json',
      ],
    });
  } else if (serving.foregroundRunId) {
    steps.push({
      code: 'inspect-foreground',
      message:
        'Only the named workflow is hosted; schedules are not being driven.',
      argv: ['inspect', '--run-id', serving.foregroundRunId, '--json'],
    });
  }
  if (
    [
      serving?.revisionId,
      recorded.lifecycle?.revisionId,
      activation?.selectedRevisionId,
      admission?.selectedRevisionId,
      admission?.pausedRevisionId,
      ...status.schedules.map((row) => row.cursorRevisionId),
    ].some((id) => id && id !== revisionId)
  )
    steps.push({
      code: 'check-revision',
      message:
        'Repeat status with the serving, selected, or paused revision to check its calendars.',
      // Only another build can answer. The same argv here repeats this report.
      argv: null,
    });
  if (
    activation &&
    (activation.phase !== 'ACTIVE' ||
      status.readiness !== 'READY' ||
      activation.selectedRevisionId !== serving?.revisionId)
  )
    steps.push({
      code: 'check-service',
      message:
        'Check activation and systemd wiring with the packaged application.',
      argv: source ? null : ['service', 'status', '--json'],
    });
  if (admission?.state === 'CLOSED' && !admission.pausedRevisionId) {
    steps.push({
      code: 'check-recovery',
      message:
        'Check the coordinator recovery procedure; this is not a local pause.',
      argv: null,
    });
  } else if (
    admission?.pausedRevisionId ||
    status.schedules.some((row) => row.overLimit || row.due !== null)
  ) {
    steps.push({
      code: 'check-admission',
      message: 'Review admission, outstanding runs and schedule horizons.',
      argv: ['admission', 'status', '--json'],
    });
  }
  return steps;
}

/**
 * @param {number | null} time - UTC calendar match.
 * @returns {string} - Calendar label.
 */
function calendarTime(time) {
  return time === null ? 'none' : new Date(time).toISOString();
}

/**
 * @param {string} value - Public identity or operator argument.
 * @returns {string} - Terminal-inert label.
 */
function label(value) {
  return /^[a-zA-Z0-9_-]+$/.test(value) ? value : renderTerminalSafeJson(value);
}

/**
 * @param {import('./operator-status.js').OperatorStatus} status - Redacted observation.
 * @param {NextStep[]} steps - Suggested reads.
 * @param {boolean} source - Source syntax.
 * @returns {string} - Line-oriented human report.
 */
function formatStatus(status, steps, source) {
  const { appId, revisionId, serving, readiness, recorded, admission, work } =
    status;
  const { lifecycle, activation, coordinatorStatus } = recorded;
  const active = serving?.activeWork;
  const lines = [
    `${appId} · inspecting ${revisionId}`,
    `Readiness: ${readiness} · serving revision: ${serving?.revisionId ?? 'unknown'}`,
    `Active dispatch: ${active ? `${active.kind} ${label(active.runId)}` : serving ? 'none' : 'unknown'}`,
    `Recorded lifecycle: ${lifecycle ? `${lifecycle.status} ${lifecycle.revisionId}` : 'none'} · coordinator: ${coordinatorStatus ?? 'none'}`,
    `Recorded service selection: ${activation ? `${activation.phase} ${activation.selectedRevisionId ?? 'none'}` : 'none'}`,
    admission
      ? `Admission barrier: ${admission.state} v${admission.version} · selected: ${admission.selectedRevisionId ?? 'none'} · paused: ${admission.pausedRevisionId ?? 'none'}`
      : 'Admission: no control store',
    `Durable work: ${work.nonterminal} outstanding · ${work.runnable} runnable · ${work.inProgress} in progress · waiting: ${work.waiting.timer} timer, ${work.waiting.signal} signal · ${work.blocked} blocked`,
  ];
  for (const row of work.blockers) {
    lines.push(
      `  ${row.state} ${row.kind} ${label(row.runId)}${row.stepId ? ` step ${row.stepId}` : ''} · ${row.revisionId}`,
    );
  }
  if (work.blockersTruncated) lines.push('  … blocker sample truncated');
  lines.push(`Calendars (inspecting revision): ${status.schedules.length}`);
  for (const row of status.schedules) {
    const due = row.overLimit ? 'unknown (scan limit)' : calendarTime(row.due);
    lines.push(
      `  ${row.scheduleId} (${row.binding}) · due ${due}${row.earlierDueCount ? ` + ${row.earlierDueCount} earlier` : ''} · next ${calendarTime(row.next)}`,
    );
  }
  const prefix = source ? 'wharfie ops' : '<app> wharfie';
  for (const step of steps) {
    lines.push(`Next: ${step.message}`);
    if (step.argv) lines.push(`  ${prefix} ${step.argv.map(label).join(' ')}`);
  }
  return lines.join('\n');
}

/**
 * Name the failed check without repeating an adapter or loader message, which
 * can contain local paths. A paused or stuck holder must not be reported as a
 * bad data root: that invites a second worker or an unsafe recovery.
 * @param {unknown} error - Failed observation.
 * @param {boolean} loaded - Whether the application itself was verified.
 * @param {boolean} source - Source command syntax.
 * @returns {string} - Fixed operator guidance.
 */
function failureMessage(error, loaded, source) {
  if (!loaded)
    return source
      ? 'Unable to load the application for status. Check --dir, wharfie.app.js and its dependencies, then retry.'
      : 'Unable to load the embedded application for status. Verify this executable, then retry.';
  switch (/** @type {{code?: unknown} | undefined} */ (error)?.code) {
    case 'local-store-host-read':
    case 'local-store-hosted':
    case 'local-store-busy':
      return 'Unable to read operator status: another process holds the local control store and did not serve this read. It may be starting, stopping, paused or stuck. Check the worker or supervisor, then retry. This does not prove that it exited.';
    case LOCAL_STORE_HOST_PROTOCOL_ERROR_CODE:
      return 'Unable to read operator status: the process holding the local control store uses an incompatible Wharfie version. Retry with the build that runs the worker.';
    default:
      return 'Unable to verify operator status. Check the application and local LMDB data root, then retry.';
  }
}

/**
 * @param {{loadExecution: (flags: Record<string, any>) => Promise<import('./durable-worker-command.js').DurableWorkerExecutionHandle>, includeDirOption?: boolean, processRef?: {exitCode: number | undefined}}} options - Source or embedded loader.
 * @returns {Command} - Fresh operator leaf.
 */
export function createOperatorStatusCommand(options) {
  const source = options.includeDirOption === true;
  const command = new Command('status')
    .description('Inspect worker readiness, durable work and schedules')
    .allowExcessArguments(false)
    .option('--json', 'Print one compact JSON report');
  if (source)
    command.option(
      '--dir <dir>',
      'Directory containing wharfie.app.js',
      parseDirectory,
    );
  return command.action(async (flags) => {
    let appLoaded = false;
    try {
      const status = await withOperatorStdoutReserved(async () => {
        const loaded = await options.loadExecution(flags);
        appLoaded = true;
        try {
          return await readOperatorStatus(loaded.execution);
        } finally {
          await loaded.cleanup?.();
        }
      });
      const steps = nextSteps(status, source);
      console.log(
        flags.json
          ? renderTerminalSafeJson({ ...status, nextSteps: steps })
          : formatStatus(status, steps, source),
      );
    } catch (error) {
      console.error(failureMessage(error, appLoaded, source));
      (options.processRef ?? process).exitCode = 1;
    }
  });
}

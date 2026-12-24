import { Command } from 'commander';
import { withOperatorStdoutReserved } from './durable-workflow-start-command.js';
import { readOperatorStatus } from './operator-status.js';
import { renderTerminalSafeJson } from './terminal-safe-json.js';

/** @typedef {{code: string, message: string, argv: string[] | null}} NextStep */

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
        status.ownerProbe === 'endpoints-absent'
          ? 'Both owner listeners are absent despite recorded READY and ACTIVE. Check the supervisor, exclude other writers and verify the prior worker, helpers and effects before inspected recovery.'
          : 'Check the worker or supervisor and inspect authority privately. Unknown readiness does not prove exit.',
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
      activation?.selectedRevisionId,
      admission?.selectedRevisionId,
    ].some((id) => id && id !== revisionId)
  )
    steps.push({
      code: 'check-revision',
      message:
        'Repeat status with the serving or selected revision to check its calendars.',
      argv: ['status', '--json'],
    });
  if (
    activation &&
    (activation.phase !== 'ACTIVE' ||
      !serving ||
      activation.selectedRevisionId !== serving.revisionId)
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
 * Judge an expected, continuously serving resident. A heartbeat, an open
 * admission barrier or a recent successful job cannot substitute for one.
 * @param {import('./operator-status.js').OperatorStatus} status - Verified observation.
 * @param {boolean} requireSupervisor - Expect the bound local supervisor.
 * @returns {string[]} - Stable, independent reasons for attention.
 */
export function residentIssues(status, requireSupervisor) {
  const { serving, admission, work, recorded, revisionId } = status;
  const { activation } = recorded;
  if (status.controlStore === 'absent') return ['missing-store'];
  const issues = [];
  if (!serving) {
    if (status.ownerProbe === 'endpoints-absent') issues.push('stranded-owner');
    else if (
      status.ownerProbe === 'none' &&
      recorded.lifecycle?.status === 'STOPPED' &&
      recorded.coordinatorStatus === 'RELEASED'
    )
      issues.push('recorded-stopped');
    else issues.push('unconfirmed-owner');
  } else {
    if (serving.foregroundRunId) issues.push('foreground-only');
    if (serving.supervision === 'lost') issues.push('supervisor-lost');
    else if (requireSupervisor && serving.supervision !== 'attached')
      issues.push('supervisor-unconfirmed');
  }
  if (
    [
      serving?.revisionId,
      admission?.selectedRevisionId,
      activation?.selectedRevisionId,
    ].some((id) => id && id !== revisionId)
  )
    issues.push('revision-mismatch');
  if (
    activation &&
    (activation.phase !== 'ACTIVE' || !activation.selectedRevisionId)
  )
    issues.push('activation-incomplete');
  if (admission?.state !== 'OPEN') issues.push('admission-closed');
  if (work.blocked) issues.push('blocked-work');
  // Allow the observer its current matching minute. Do not judge another
  // build's calendar, or turn deliberate pauses into missed-slot alerts.
  if (
    status.readiness === 'READY' &&
    serving?.revisionId === revisionId &&
    admission?.state === 'OPEN'
  ) {
    if (status.schedules.some((row) => row.binding !== 'current'))
      issues.push('calendar-unbound');
    if (
      status.schedules.some(
        (row) =>
          row.overLimit ||
          row.earlierDueCount ||
          (row.due !== null && status.observedAt - row.due >= 60_000),
      )
    )
      issues.push('calendar-behind');
  }
  return issues;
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
 * @param {{loadExecution: (flags: Record<string, any>) => Promise<import('./durable-worker-command.js').DurableWorkerExecutionHandle>, includeDirOption?: boolean, processRef?: {exitCode: number | undefined}}} options - Source or embedded loader.
 * @param {'status'|'doctor'} [mode] - Descriptive status or resident health check.
 * @returns {Command} - Fresh operator leaf.
 */
export function createOperatorStatusCommand(options, mode = 'status') {
  const source = options.includeDirOption === true;
  const doctor = mode === 'doctor';
  const command = new Command(mode)
    .description(
      doctor
        ? 'Check a continuously serving local worker; exit 2 if attention is needed'
        : 'Inspect worker readiness, durable work and schedules',
    )
    .allowExcessArguments(false)
    .option('--json', 'Print one compact JSON report');
  if (doctor)
    command.option(
      '--require-supervisor',
      'Require an attached local supervisor',
    );
  if (source)
    command.option('--dir <dir>', 'Directory containing wharfie.app.js');
  return command.action(async (flags) => {
    try {
      const status = await withOperatorStdoutReserved(async () => {
        const loaded = await options.loadExecution(flags);
        try {
          return await readOperatorStatus(loaded.execution);
        } finally {
          await loaded.cleanup?.();
        }
      });
      const steps = nextSteps(status, source);
      if (doctor) {
        const issues = residentIssues(status, flags.requireSupervisor === true);
        if (issues.some((issue) => issue.startsWith('supervisor-')))
          steps.push({
            code: 'check-supervisor',
            message:
              'Inspect the supervising parent. Drain the current worker and confirm release before fresh enrollment.',
            argv: null,
          });
        if (
          issues.includes('calendar-unbound') &&
          !steps.some((step) => step.code === 'check-admission')
        )
          steps.push({
            code: 'check-admission',
            message: 'Check the schedule bindings for the serving revision.',
            argv: ['admission', 'status', '--json'],
          });
        const healthy = issues.length === 0;
        console.log(
          flags.json
            ? renderTerminalSafeJson({
                ...status,
                kind: 'wharfie.resident-health',
                healthy,
                issues,
                nextSteps: steps,
              })
            : [
                `Resident: ${healthy ? 'healthy' : issues.join(', ')}`,
                `Owner: ${status.ownerProbe} · local supervision: ${status.serving?.supervision ?? 'unknown'}`,
                formatStatus(status, steps, source),
              ].join('\n'),
        );
        if (!healthy) (options.processRef ?? process).exitCode = 2;
        return;
      }
      console.log(
        flags.json
          ? renderTerminalSafeJson({ ...status, nextSteps: steps })
          : formatStatus(status, steps, source),
      );
    } catch {
      console.error(
        'Unable to verify operator status. Check the application and local LMDB data root, then retry.',
      );
      (options.processRef ?? process).exitCode = 1;
    }
  });
}

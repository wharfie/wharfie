import { Command } from 'commander';

import {
  LedgerServiceOwnerKind,
  createLedgerServiceId,
  createLedgerServiceLifecycle,
  createLedgerServiceOwnership,
} from '../ledger/ledger-service-lifecycle.js';
import { createScheduleControl } from '../ledger/schedule-control.js';
import { RunStatus } from '../ledger/records/execution-ledger-contract.js';
import { assertLedgerOpaqueId } from '../ledger/records/record-key.js';
import { createRunNowId } from '../ledger/records/run-now.js';
import { assertWorkflowRunId } from '../ledger/records/workflow-execution-contract.js';
import { resolveManifestActivityExecutionIdentity } from '../execution/app-runs.js';
import { LOCAL_STORE_HOST_PROTOCOL_ERROR_CODE } from '../storage/local-store-host.js';
import {
  getLocalServiceSessionPrincipalId,
  getLocalServiceSessionScopeId,
} from '../storage/local-service-session.js';
import { assertLogicalId } from '../contracts/logical-id.js';
import { resolveManifestScheduleBindings } from '../execution/manifest-schedule-binding.js';
import {
  RUN_NOW_COMMAND,
  createRunNowRequest,
  readRunNowDecision,
} from '../service/resident-run-now.js';
import { withOperatorStdoutReserved } from './durable-workflow-start-command.js';
import {
  isMissingReadOnlyStore,
  resolveExecutionLedgerStoreConfiguration,
  withExecutionLedger,
} from '../service/execution-ledger-store.js';
import {
  LOCAL_OWNER_COMMAND_MAX_TIMEOUT_MS,
  LocalOwnerCommandError,
  sendLocalOwnerCommand,
} from '../service/local-owner-command.js';
import { renderTerminalSafeJson } from '../host/json/terminal-safe-json.js';

/**
 * @typedef {'created'|'joined'|'replayed'|'refused'|'unavailable'|'unconfirmed'} RunNowCommandOutcome
 * @typedef {{decision: Readonly<Record<string, any>> | null, owner: Readonly<Record<string, any>> | null, lifecycle: Readonly<Record<string, any>> | null}} RunNowEvidence
 * @typedef {Readonly<{schemaVersion: 1, kind: 'wharfie.run-now', appId: string, revisionId: string, scheduleId: string, workflowId: string | null, requestId: string, outcome: RunNowCommandOutcome, reason: string | null, runId: string | null, status: string | null, origin: string | null, scheduledAt: number | null}>} RunNowReport
 */

const ACCEPTED = Object.freeze(['created', 'joined', 'replayed']);

/** Nothing was sent, or an authenticated worker declined before dispatch. */
class RunNowUnavailableError extends Error {
  /** @param {string} reason - Stable public reason. */
  constructor(reason) {
    super(`Run-now unavailable: ${reason}`);
    this.reason = reason;
  }
}

/** @type {Readonly<Record<string, string>>} */
const EXPLANATIONS = Object.freeze({
  'unknown-schedule': 'This application revision declares no such schedule.',
  'requires-coalesce': "Run-now needs a schedule with overlap: 'coalesce'.",
  'key-conflict':
    'This key already names work for another schedule or revision. Use a new key for a new action.',
  'active-run-blocked':
    'The active run is blocked. Reconcile or retire it, then repeat this key.',
  'active-run-cancelling':
    'The active run is being cancelled. Repeat this key once it settles.',
  'admission-closed': 'Workflow admission is paused or a release is changing.',
  'schedule-not-ready': 'The worker has not bound its schedules yet. Repeat.',
  'foreground-worker':
    'Only a foreground run is hosted. Start the application worker.',
  busy: 'The active run kept changing. Repeat this key.',
  'no-worker': 'No application worker is running. Start it, then repeat.',
  'worker-not-ready': 'The application worker is starting or stopping. Repeat.',
  'worker-unreachable':
    'A worker is recorded but nothing answered. Check it with doctor.',
  'worker-not-accepting':
    'The local worker did not accept this command. It may be stopping, busy or an older build.',
  'worker-revision-mismatch':
    'The running worker serves another application revision.',
  'worker-error': 'The worker could not confirm this request.',
  'no-reply': 'The worker did not reply in time.',
});

// Another process holds the store without serving this read. These are raised
// before a request is sent.
const HELD_STORE_CODES = Object.freeze([
  'local-store-host-read',
  'local-store-hosted',
  'local-store-busy',
]);

/**
 * Read-only and complete before anything is sent. A retained decision answers
 * a repeated key even when the worker is stopped or admission is paused.
 * @param {ReturnType<typeof resolveExecutionLedgerStoreConfiguration>} configuration - Local control store.
 * @param {import('../execution/manifest-schedule-binding.js').ManifestScheduleBinding} binding - Sealed schedule.
 * @param {import('../service/resident-run-now.js').RunNowRequest} request - Exact request.
 * @returns {Promise<RunNowEvidence>} - Durable evidence.
 */
async function readEvidence(configuration, binding, request) {
  try {
    return await withExecutionLedger(
      async (ledger, context) => {
        const serviceId = createLedgerServiceId({ appId: binding.appId });
        const owner = await createLedgerServiceOwnership(context).getOwnership({
          serviceId,
        });
        const lifecycle = await createLedgerServiceLifecycle(context).get({
          serviceId,
        });
        return {
          owner: owner ?? null,
          lifecycle: lifecycle ?? null,
          decision: await readRunNowDecision({
            context,
            ledger,
            control: createScheduleControl(context),
            binding,
            request,
          }),
        };
      },
      { configuration, readOnly: true },
    );
  } catch (error) {
    if (isMissingReadOnlyStore(error)) {
      return { decision: null, owner: null, lifecycle: null };
    }
    throw error;
  }
}

/**
 * Only the ready application worker for this exact revision may decide. There
 * is deliberately no direct write: without the calendar's owner, a manual
 * start could not be ordered against a due minute.
 * @param {RunNowEvidence} evidence - Current owner.
 * @param {string} revisionId - Invoking revision.
 * @param {string} sessionRoot - Local session root.
 * @returns {string} - Exact owning session.
 */
function selectWorkerSession({ owner, lifecycle }, revisionId, sessionRoot) {
  if (owner?.ownerKind !== LedgerServiceOwnerKind.RESIDENT) {
    throw new RunNowUnavailableError('no-worker');
  }
  if (
    owner.scopeId !== getLocalServiceSessionScopeId({ sessionRoot }) ||
    owner.principalId !== getLocalServiceSessionPrincipalId()
  ) {
    throw new RunNowUnavailableError('worker-not-accepting');
  }
  if (
    lifecycle?.sessionId !== owner.sessionId ||
    lifecycle?.status !== 'READY'
  ) {
    throw new RunNowUnavailableError('worker-not-ready');
  }
  if (lifecycle.revisionId !== revisionId) {
    throw new RunNowUnavailableError('worker-revision-mismatch');
  }
  return owner.sessionId;
}

/**
 * @param {Readonly<Record<string, any>>} reply - Authenticated worker reply.
 * @param {import('../service/resident-run-now.js').RunNowRequest} request - Sent request.
 * @returns {Readonly<Record<string, any>>} - Verified decision.
 */
function verifyReply(reply, request) {
  const accepted = ACCEPTED.includes(reply.outcome);
  if (
    reply.schemaVersion !== 1 ||
    Object.entries(request).some(([key, value]) => reply[key] !== value) ||
    (accepted
      ? reply.reason !== null ||
        !reply.runId ||
        !['manual', 'calendar', 'login'].includes(reply.origin) ||
        (reply.origin === 'manual'
          ? reply.scheduledAt !== null
          : !Number.isSafeInteger(reply.scheduledAt) || reply.scheduledAt < 0)
      : reply.outcome !== 'refused' ||
        typeof reply.reason !== 'string' ||
        !Object.hasOwn(EXPLANATIONS, reply.reason) ||
        reply.origin !== null ||
        reply.scheduledAt !== null) ||
    (reply.runId === null
      ? reply.status !== null
      : !Object.values(RunStatus).includes(reply.status))
  ) {
    throw new Error('Unverified run-now reply.');
  }
  if (reply.runId !== null) assertWorkflowRunId(reply.runId);
  return reply;
}

/**
 * @param {string} sessionId - Exact owner session.
 * @param {string} sessionRoot - Local session root.
 * @param {import('../service/resident-run-now.js').RunNowRequest} request - Exact request.
 * @returns {Promise<Readonly<Record<string, any>>>} - Verified decision.
 */
async function askWorker(sessionId, sessionRoot, request) {
  let reply;
  try {
    reply = await sendLocalOwnerCommand({
      serviceId: createLedgerServiceId({ appId: request.appId }),
      sessionId,
      sessionRoot,
      requestId: request.requestId,
      command: RUN_NOW_COMMAND,
      request,
      timeoutMs: LOCAL_OWNER_COMMAND_MAX_TIMEOUT_MS,
    });
  } catch (error) {
    if (error instanceof LocalOwnerCommandError && !error.deliveryUnconfirmed) {
      if (error.kind === 'unreachable')
        throw new RunNowUnavailableError('worker-unreachable');
      if (error.kind === 'stale')
        throw new RunNowUnavailableError('worker-not-accepting');
    }
    throw error;
  }
  // A worker that predates this command, or is stopping, answers without
  // dispatching it.
  if (
    reply.outcome === 'request-unavailable' &&
    reply.delivery === 'not-delivered'
  ) {
    throw new RunNowUnavailableError('worker-not-accepting');
  }
  return verifyReply(reply, request);
}

/**
 * @param {import('../service/durable-activity-host.js').ManifestActivityExecution} execution - Exact source or packaged application.
 * @param {{schedule: string, idempotencyKey: string}} flags - Operator selection.
 * @returns {Promise<RunNowReport>} - Public fields only.
 */
async function requestRunNow(execution, flags) {
  const scheduleId = flags.schedule;
  const { appId, revisionId } =
    resolveManifestActivityExecutionIdentity(execution);
  const requestId = createRunNowId(appId, flags.idempotencyKey);
  const binding = resolveManifestScheduleBindings(execution).find(
    (item) => item.scheduleId === scheduleId,
  );
  /**
   * @param {RunNowCommandOutcome} outcome - Public outcome.
   * @param {string | null} reason - Stable reason, unless accepted.
   * @param {Readonly<Record<string, any>>} [run] - Verified run fields.
   * @returns {RunNowReport} - Stable field set.
   */
  const report = (outcome, reason, run) => ({
    schemaVersion: 1,
    kind: 'wharfie.run-now',
    appId,
    revisionId,
    scheduleId,
    workflowId: binding?.workflowId ?? null,
    requestId,
    outcome,
    reason,
    runId: run?.runId ?? null,
    status: run?.status ?? null,
    origin: run?.origin ?? null,
    scheduledAt: run?.scheduledAt ?? null,
  });
  if (!binding) return report('refused', 'unknown-schedule');
  if (binding.scheduleDefinition.overlap !== 'coalesce') {
    return report('refused', 'requires-coalesce');
  }
  const configuration = resolveExecutionLedgerStoreConfiguration();
  if (configuration.adapterName !== 'lmdb') {
    throw new Error('Run-now requires the local LMDB control store.');
  }
  const { sessionPath } = configuration;
  const request = createRunNowRequest(binding, requestId);
  let sent = false;
  try {
    const evidence = await readEvidence(configuration, binding, request);
    if (evidence.decision) {
      const { outcome, reason } = evidence.decision;
      return report(outcome, reason, evidence.decision);
    }
    const sessionId = selectWorkerSession(evidence, revisionId, sessionPath);
    sent = true;
    const reply = await askWorker(sessionId, sessionPath, request);
    return report(reply.outcome, reply.reason, reply);
  } catch (error) {
    if (error instanceof RunNowUnavailableError) {
      return report('unavailable', error.reason);
    }
    if (!sent) throw error;
    // The decision may have committed before the reply was lost.
    const retained = await readEvidence(configuration, binding, request).then(
      (evidence) => evidence.decision,
      () => null,
    );
    if (retained) return report(retained.outcome, retained.reason, retained);
    return report(
      'unconfirmed',
      error instanceof LocalOwnerCommandError && error.kind !== 'rejected'
        ? 'no-reply'
        : 'worker-error',
    );
  }
}

/**
 * @param {RunNowReport} report - Public report.
 * @returns {string} - One bounded line.
 */
function describe(report) {
  const { outcome, reason, runId, status, scheduleId } = report;
  const run = `${runId} (${status})`;
  switch (outcome) {
    case 'created':
      return `Started ${run} for schedule ${scheduleId}.`;
    case 'joined':
      return `Joined active ${run} for schedule ${scheduleId}.`;
    case 'replayed':
      return `This key already names ${run} for schedule ${scheduleId}.`;
    case 'unconfirmed':
      return `Unconfirmed: ${EXPLANATIONS[String(reason)]} Repeat with the same key; it cannot start the work twice.`;
    default:
      return `Not started: ${EXPLANATIONS[String(reason)]}${runId ? ` Run: ${run}.` : ''}`;
  }
}

/**
 * Start the work of one coalescing schedule now, or join the run that is
 * already doing it. Workflow and input always come from the sealed schedule.
 * @param {{loadExecution: (options: Record<string, any>) => Promise<import('./durable-worker-command.js').DurableWorkerExecutionHandle>, includeDirOption?: boolean, processRef?: {exitCode: number | undefined}}} options - Source or embedded loader.
 * @returns {Command} - Fresh operator command.
 */
export function createRunNowCommand(options) {
  const command = new Command('run-now')
    .description(
      'Run a coalescing schedule now, or join its active run; exit 2 if nothing was requested',
    )
    .allowExcessArguments(false)
    .requiredOption('--schedule <scheduleName>', 'Schedule declared by the app')
    .requiredOption(
      '--idempotency-key <idempotencyKey>',
      'Stable identity of this action; repeat it to retry',
    )
    .option('--json', 'Write one stable redacted run-now report');
  if (options.includeDirOption)
    command.option(
      '--dir <dir>',
      'Directory containing wharfie.app.js or wharfie.app.json',
    );
  return command.action(async (flags) => {
    const processRef = options.processRef || process;
    try {
      assertLogicalId(flags.schedule, '--schedule');
      assertLedgerOpaqueId(flags.idempotencyKey, 'run-now key');
    } catch (error) {
      console.error(
        error instanceof Error ? error.message : 'Invalid options.',
      );
      processRef.exitCode = 1;
      return;
    }
    let loadedApp = false;
    let cleanupFailed = false;
    /** @type {RunNowReport} */
    let report;
    try {
      report = await withOperatorStdoutReserved(async () => {
        const loaded = await options.loadExecution(flags);
        loadedApp = true;
        try {
          return await requestRunNow(loaded.execution, flags);
        } finally {
          // Never lose an accepted run because temporary files remain.
          try {
            await loaded.cleanup?.();
          } catch {
            cleanupFailed = true;
          }
        }
      });
    } catch (error) {
      const code = /** @type {{code?: unknown} | null} */ (error)?.code;
      console.error(
        !loadedApp
          ? 'Unable to load the application for run-now. Check the application and its dependencies.'
          : code === LOCAL_STORE_HOST_PROTOCOL_ERROR_CODE
            ? 'Incompatible local store host. Retry with the build that runs the worker.'
            : typeof code === 'string' && HELD_STORE_CODES.includes(code)
              ? 'Another process holds the local control store. Unable to verify an earlier request. Check the worker, then repeat the same key.'
              : 'Unable to verify run-now. Check the application and local LMDB data root, then repeat the same key.',
      );
      processRef.exitCode = 1;
      return;
    }
    const accepted = ACCEPTED.includes(report.outcome);
    if (flags.json) console.log(renderTerminalSafeJson(report));
    else if (accepted) console.log(describe(report));
    else console.error(describe(report));
    if (!accepted) {
      processRef.exitCode = report.outcome === 'unconfirmed' ? 1 : 2;
    }
    if (cleanupFailed) {
      console.error('Run-now could not clean up temporary application files.');
      processRef.exitCode = 1;
    }
  });
}

import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import createLMDB from '../../src/core/lib/db/adapters/lmdb.js';
import { createCoordinatorAuthority } from '../../src/core/lib/db/tables/coordinator-authority.js';
import { createExecutionLedger } from '../../src/core/lib/db/tables/execution-ledger.js';
import {
  LedgerServiceOwnerKind,
  createLedgerServiceId,
  createLedgerServiceOwnership,
  createLedgerServiceSessionId,
} from '../../src/core/lib/db/tables/ledger-service-lifecycle.js';
import {
  createScheduleControl,
  scheduleCursorFence,
} from '../../src/core/lib/db/tables/schedule-control.js';
import { admissionRequestId } from '../../src/core/lib/ledger/local-admission.js';
import { createRunNowId } from '../../src/core/lib/ledger/run-now.js';
import { createScheduleOccurrenceId } from '../../src/core/lib/ledger/schedule-occurrence.js';
import { createLocalExecutionPayloadStore } from '../../src/core/lib/payload-store/local.js';
import {
  ARTIFACT_RUNTIME_KIND,
  ARTIFACT_RUNTIME_SCHEMA_VERSION,
} from '../../src/core/resources/builds/lib/revision-runtime-assets.js';
import { ActivityProtocolTranscriptValidator } from '../../src/core/runtime/activity-protocol.js';
import {
  DEPENDENCY_LOCK_INPUT_FORMAT,
  RUNTIME_INPUT_FORMAT,
  SOURCE_TREE_INPUT_FORMAT,
  createApplicationRevision,
} from '../../src/core/runtime/application-revision.js';
import { resolveManifestScheduleBindings } from '../../src/core/runtime/manifest-schedule-binding.js';
import { changeLocalAdmission } from '../../src/core/runtime/services/local-admission.js';
import { createRunNowRequest } from '../../src/core/runtime/services/resident-run-now.js';
import { createResidentScheduleObserver } from '../../src/core/runtime/services/resident-schedule-observer.js';
import { runWorkflowLedgerActivity } from '../../src/core/runtime/workflow-ledger-run.js';

/** @typedef {import('../../src/core/lib/db/base.js').TransactionWriteParams} Transaction */
/** @typedef {Extract<import('../../src/core/runtime/durable-activity-host.js').ManifestActivityExecution, {kind: 'embedded'}>} EmbeddedExecution */
/** @typedef {import('../../src/core/runtime/manifest-schedule-binding.js').ManifestScheduleBinding} Binding */

export const APP_ID = 'run-now-app';
export const SCHEDULE_ID = 'refresh';
export const WORKFLOW_ID = 'refresh-work';
export const MINUTE = 60_000;
const TABLE_NAME = 'run-now-test';
const TARGET = Object.freeze({
  nodeVersion: '24.13.1',
  platform: 'linux',
  architecture: 'x64',
  libc: 'glibc',
});
const WORK_STEP = Object.freeze({
  id: 'work',
  kind: 'activity',
  activity: 'work',
  input: Object.freeze({ kind: 'workflow-input' }),
});

/** @param {string} value */
export function digest(value) {
  return {
    algorithm: /** @type {const} */ ('sha256'),
    value: createHash('sha256').update(value).digest('base64url'),
  };
}

/**
 * Seal one synthetic application. Every named schedule uses the same workflow.
 * @param {{schedules?: Record<string, Record<string, any>>, source?: string, waitMs?: number}} [options]
 * @returns {{execution: EmbeddedExecution, bindings: Record<string, Binding>, revisionId: string}}
 */
export function createRunNowApp(options = {}) {
  const schedules = options.schedules ?? { [SCHEDULE_ID]: {} };
  const contract = {
    schemaVersion: 4,
    app: { id: APP_ID },
    cli: { entrypoint: { kind: 'node', path: 'cli.js', export: 'main' } },
    activities: {
      work: {
        entrypoint: { kind: 'node', path: 'work.js', export: 'work' },
      },
    },
    workflows: {
      [WORKFLOW_ID]: {
        steps: options.waitMs
          ? [{ id: 'wait', kind: 'timer', delayMs: options.waitMs }, WORK_STEP]
          : [WORK_STEP],
      },
    },
    schedules: Object.fromEntries(
      Object.entries(schedules).map(([id, changes]) => [
        id,
        {
          cron: '* * * * *',
          workflow: WORKFLOW_ID,
          input: { requestedBy: 'schedule' },
          missed: 'latest',
          overlap: 'coalesce',
          ...changes,
        },
      ]),
    ),
  };
  const revision = createApplicationRevision({
    contract,
    inputs: {
      source: {
        format: SOURCE_TREE_INPUT_FORMAT,
        digest: digest(options.source ?? 'source'),
      },
      dependencies: {
        format: DEPENDENCY_LOCK_INPUT_FORMAT,
        digest: digest('dependencies'),
      },
      runtime: { format: RUNTIME_INPUT_FORMAT, digest: digest('runtime') },
    },
  });
  const execution = /** @type {EmbeddedExecution} */ ({
    kind: 'embedded',
    manifest: { ...contract, targets: [{ ...TARGET }] },
    embeddedRevision: {
      revision,
      runtime: {
        schemaVersion: ARTIFACT_RUNTIME_SCHEMA_VERSION,
        kind: ARTIFACT_RUNTIME_KIND,
        appId: APP_ID,
        revisionId: revision.revisionId,
        target: { ...TARGET },
      },
    },
  });
  return {
    execution,
    revisionId: revision.revisionId,
    bindings: Object.fromEntries(
      resolveManifestScheduleBindings(execution).map((binding) => [
        binding.scheduleId,
        binding,
      ]),
    ),
  };
}

/** @param {Transaction} params @param {string} kind */
function writes(params, kind) {
  return (params.putRequests ?? []).some(
    (put) => put.record.record_kind === kind,
  );
}

/** @param {Transaction} params */
export const isRunNowWrite = (params) =>
  writes(params, 'schedule-run-now-request');

/** @param {Transaction} params */
export const isCalendarWrite = (params) =>
  writes(params, 'schedule-occurrence') && !isRunNowWrite(params);

/** One real LMDB store with transaction-level fault injection. */
export function createRunNowHarness() {
  const root = mkdtempSync(join(tmpdir(), 'wharfie-run-now-'));
  const native = createLMDB({ path: join(root, 'control') });
  /** @type {{before?: (params: Transaction) => unknown, after?: (params: Transaction) => unknown}} */
  const hooks = {};
  let transactions = 0;
  const db = {
    ...native,
    async transactionWrite(/** @type {Transaction} */ params) {
      await hooks.before?.(params);
      await native.transactionWrite(params);
      transactions += 1;
      await hooks.after?.(params);
    },
  };
  const context = { db, tableName: TABLE_NAME };
  const unbound = createExecutionLedger({
    ...context,
    payloadStore: createLocalExecutionPayloadStore({
      path: join(root, 'payloads'),
      storeId: 'run-now-test',
    }),
  });
  const control = createScheduleControl(context);
  const ownership = createLedgerServiceOwnership(context);
  const authority = createCoordinatorAuthority(context);

  /**
   * Run `action` once, immediately before or after the first matching commit.
   * @param {'before'|'after'} point
   * @param {(params: Transaction) => boolean} matches
   * @param {() => unknown} action
   */
  function once(point, matches, action) {
    let fired = false;
    hooks[point] = async (params) => {
      if (fired || !matches(params)) return;
      fired = true;
      await action();
    };
    return () => fired;
  }

  /**
   * Start one application worker, optionally replacing a stopped one.
   * @param {ReturnType<typeof createRunNowApp>} app
   * @param {{predecessor?: any, loginSession?: string}} [options]
   */
  async function startWorker(app, { predecessor, loginSession } = {}) {
    const owner = (
      await ownership.claimOwnership({
        serviceId: createLedgerServiceId({ appId: APP_ID }),
        appId: APP_ID,
        scopeId: 'local-root',
        principalId: 'developer',
        sessionId: createLedgerServiceSessionId(),
        ownerKind: LedgerServiceOwnerKind.RESIDENT,
        expected: null,
        claimedAt: 10,
      })
    ).ownership;
    const claim = {
      appId: APP_ID,
      coordinatorId: owner.sessionId,
      requestId: `acquire:${owner.sessionId}`,
    };
    const acquired = predecessor
      ? await authority.takeover({
          ...claim,
          observedAuthority: predecessor,
          confirmAuthorityReplacement: true,
        })
      : await authority.acquire(claim);
    const ledger = unbound.bindCoordinatorAuthority(acquired.authority);
    const options = {
      ledger,
      ownership: owner,
      execution: app.execution,
      controlContext: context,
      ...(loginSession ? { readLoginSession: () => loginSession } : {}),
    };
    /** A second in-process view shares durable authority but no cached state. */
    const observer = () => createResidentScheduleObserver(options);
    return {
      ledger,
      owner,
      observer,
      main: observer(),
      /**
       * @param {'pause'|'resume'|'handoff'} action
       * @param {number} expectedVersion
       * @param {number} minute
       * @param {{fromRevisionId?: string, resetSchedules?: string[]}} [handoff]
       */
      async change(action, expectedVersion, minute, handoff = {}) {
        const identity = {
          appId: APP_ID,
          revisionId: app.revisionId,
          expectedVersion,
        };
        const request =
          action === 'handoff'
            ? {
                ...identity,
                action,
                fromRevisionId: handoff.fromRevisionId ?? '',
                resetSchedules: handoff.resetSchedules ?? [],
              }
            : { ...identity, action };
        return await changeLocalAdmission({
          ...options,
          request,
          requestId: admissionRequestId(request),
          now: () => minute * MINUTE,
        });
      },
      async stop() {
        await ownership.releaseOwnership({
          serviceId: owner.serviceId,
          scopeId: owner.scopeId,
          principalId: owner.principalId,
          sessionId: owner.sessionId,
          generation: owner.generation,
        });
        return acquired.authority;
      },
    };
  }

  /**
   * Execute the current activity of a run with one physical outcome.
   * @param {any} ledger
   * @param {string} runId
   * @param {'completed'|'failed'|'lost'} outcome
   * @param {(port: any) => Promise<unknown>} [during] - While the attempt is STARTED, with its cancellation port.
   */
  async function settle(ledger, runId, outcome, during) {
    const view = await ledger.rebuildRun(runId);
    const cursor = view.workflowCursor;
    const invocation = view.invocations.find(
      (/** @type {Record<string, any>} */ item) =>
        item.invocationId === cursor.invocationId,
    );
    /** @type {any} */
    let port;
    return await runWorkflowLedgerActivity({
      ledger,
      appId: APP_ID,
      revisionId: view.run.revisionId,
      runId,
      workflowId: view.run.trigger.workflowId,
      planId: view.run.trigger.planId,
      invocationId: invocation.invocationId,
      generation: invocation.generation,
      activityId: invocation.activityId,
      cursor: {
        continuationId: cursor.continuationId,
        version: cursor.version,
        stepId: cursor.stepId,
        stepIndex: cursor.stepIndex,
      },
      registerActiveWorkflowCancellationPort(active) {
        port = active;
      },
      async executeAttempt(/** @type {any} */ startFrame) {
        await during?.(port);
        if (outcome === 'lost') throw new Error('lost activity response');
        const transcript = new ActivityProtocolTranscriptValidator();
        const start = transcript.acceptHostFrame(startFrame);
        const terminal = transcript.acceptComponentFrame({
          protocol: 'wharfie.activity',
          protocolVersion: 1,
          type: outcome,
          attemptId: start.attemptId,
          sequence: 1,
          ...(outcome === 'completed'
            ? { result: { ok: true } }
            : {
                error: {
                  code: 'refresh-failed',
                  name: 'RefreshError',
                  message: 'The refresh failed.',
                  details: {},
                },
              }),
        });
        return {
          status: terminal.type,
          start,
          terminal,
          frames: [start, terminal],
          transcript: transcript.snapshot(),
        };
      },
    });
  }

  /** @param {string} [scheduleId] */
  async function cursor(scheduleId = SCHEDULE_ID) {
    const value = await control.getCursor({ appId: APP_ID, scheduleId });
    if (!value) throw new Error('Missing schedule cursor.');
    return value;
  }

  return {
    context,
    control,
    ledger: unbound,
    once,
    startWorker,
    settle,
    cursor,
    transactions: () => transactions,
    /** @param {string} [scheduleId] */
    async rawCursor(scheduleId) {
      return await db.get({
        ...scheduleCursorFence(await cursor(scheduleId)),
        tableName: TABLE_NAME,
        consistentRead: true,
      });
    },
    async runs() {
      return (await unbound.listRuns({ appId: APP_ID })).items;
    },
    /** @param {number} minute @param {string} [scheduleId] */
    async slot(minute, scheduleId = SCHEDULE_ID) {
      return await control.getOccurrence({
        occurrenceId: createScheduleOccurrenceId({
          appId: APP_ID,
          scheduleId,
          scheduledAt: minute * MINUTE,
        }),
      });
    },
    async close() {
      await native.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

/**
 * Submit one key the way the worker does, at an injected instant.
 * @param {ReturnType<typeof createResidentScheduleObserver>} observer
 * @param {Binding} binding
 * @param {string} key
 * @param {number} observedAt
 */
export async function runNow(observer, binding, key, observedAt) {
  return await observer.runNow({
    request: createRunNowRequest(binding, createRunNowId(APP_ID, key)),
    observedAt,
  });
}

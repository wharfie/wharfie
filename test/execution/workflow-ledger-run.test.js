/* eslint-env jest */
/* eslint-disable jsdoc/require-jsdoc */

import { describe, expect, jest, test } from '@jest/globals';
import { createHash } from 'node:crypto';
import { mkdtempSync, promises as fsp, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';

import createVanillaDB from '../../src/core/lib/db/adapters/vanilla.js';
import {
  CoordinatorAuthorityConflictError,
  CoordinatorAuthorityStaleError,
  createCoordinatorAuthority,
} from '../../src/core/lib/db/tables/coordinator-authority.js';
import {
  AttemptStatus,
  InvocationStatus,
  RunStatus,
  createExecutionLedger,
} from '../../src/core/lib/db/tables/execution-ledger.js';
import { createLocalExecutionPayloadStore } from '../../src/core/lib/payload-store/local.js';
import WharfieFunction from '../../src/core/resources/builds/function.js';
import {
  getActivityAttemptProtocolSymbol,
  runNodeActivityAttempt,
  serializeActivityAttemptError,
} from '../../src/core/runtime/activity-attempt.js';
import { ResidentWorkerDrainExpired } from '../../src/core/runtime/activity-transport-diagnostic.js';
import { createExecutionLedgerOperatorView } from '../../src/core/runtime/operator/execution-ledger-view.js';
import { describeRunTiming } from '../../src/core/runtime/operator/execution-timing.js';
import { withExecutionLedgerCoordinatorAuthority } from '../../src/core/runtime/operator/execution-ledger-store.js';
import { ExecutionLedgerReadyWorkKind } from '../../src/core/lib/ledger/ready-work.js';
import {
  WorkflowCursorDisposition,
  createWorkflowRunId,
} from '../../src/core/lib/ledger/workflow-execution-contract.js';
import {
  ACTIVITY_PROTOCOL_NAME,
  ACTIVITY_PROTOCOL_VERSION,
  ActivityProtocolTranscriptValidator,
} from '../../src/core/runtime/activity-protocol.js';
import {
  WORKFLOW_LEDGER_ACTIVE_CANCELLATION_PORT_VERSION,
  WorkflowLedgerRecoveryAction,
  recoverWorkflowLedgerActivity,
  requestWorkflowLedgerRunCancellation,
  runWorkflowLedgerActivity,
} from '../../src/core/runtime/workflow-ledger-run.js';

/**
 * @typedef {import('../../src/core/lib/db/tables/execution-ledger.js').ExecutionLedgerStore} ExecutionLedgerStore
 * @typedef {import('../../src/core/runtime/workflow-definition.js').WorkflowDefinition} WorkflowDefinition
 * @typedef {Parameters<typeof runWorkflowLedgerActivity>[0]} WorkflowRunOptions
 * @typedef {Readonly<Record<string, any>>} ActivityStartFrame
 * @typedef {(...args: any[]) => any} AnyLedgerMethod
 * @typedef {{ledger: ExecutionLedgerStore, runId: string, created: Record<string, any>, context: {db: import('../../src/core/lib/db/base.js').DBClient, tableName: string, readOnly: false}}} LedgerContext
 */

const APP_ID = 'workflow-ledger-run-app';
const REVISION_ID = `wrv1_${createHash('sha256')
  .update('workflow-ledger-run-revision')
  .digest('base64url')}`;
const WORKFLOW_ID = 'durable-service';
const ACTIVITY_ID = 'perform-work';
const COMPLETING_WORKER = `globalThis[Symbol.for(${JSON.stringify(getActivityAttemptProtocolSymbol(ACTIVITY_ID))})] =
  async ({ startFrame, transport }) => {
    await transport.onComponentFrame({
      protocol: 'wharfie.activity', protocolVersion: 1, type: 'completed',
      attemptId: startFrame.attemptId, sequence: 1, result: { count: 2 },
    });
  };`;
const ACTOR = Object.freeze({
  kind: 'resident-workflow',
  id: 'workflow-ledger-run-test',
});
const OWNER_CANCELLATION = Object.freeze({
  actor: Object.freeze({
    kind: 'local-owner-command',
    id: 'workflow-ledger-run-test',
  }),
  reason: Object.freeze({
    code: 'operator-cancel-requested',
    name: 'CancellationRequested',
    message: 'The workflow runner test requested cancellation.',
    details: Object.freeze({ source: 'workflow-ledger-run-test' }),
  }),
});
const DEFINITION = /** @type {WorkflowDefinition} */ (
  Object.freeze({
    steps: [
      {
        id: 'work',
        kind: 'activity',
        activity: ACTIVITY_ID,
        input: { kind: 'workflow-input' },
      },
    ],
  })
);
const TWO_STEP_DEFINITION = /** @type {WorkflowDefinition} */ (
  Object.freeze({
    steps: [
      ...DEFINITION.steps,
      {
        id: 'finish',
        kind: 'activity',
        activity: ACTIVITY_ID,
        input: { kind: 'step-output', step: 'work' },
      },
    ],
  })
);

function createClock() {
  let time = 1_710_000_000_000;
  return () => {
    time += 1;
    return time;
  };
}

/** @param {Record<string, any>} cursor - Current workflow cursor. */
function cursorGuard(cursor) {
  return {
    version: cursor.version,
    continuationId: cursor.continuationId,
    stepId: cursor.stepId,
    stepIndex: cursor.stepIndex,
  };
}

/** @param {ActivityStartFrame} start - Durable start frame. @param {'completed'|'failed'|'protocol-failed'} type - Terminal type. @param {any} [result] - Completed result. */
function terminalEvidence(start, type, result = { accepted: true }) {
  const transcript = new ActivityProtocolTranscriptValidator();
  const acceptedStart = transcript.acceptHostFrame(start);
  const terminal = transcript.acceptComponentFrame(
    type === 'completed'
      ? {
          protocol: ACTIVITY_PROTOCOL_NAME,
          protocolVersion: ACTIVITY_PROTOCOL_VERSION,
          type,
          attemptId: acceptedStart.attemptId,
          sequence: 1,
          result,
        }
      : {
          protocol: ACTIVITY_PROTOCOL_NAME,
          protocolVersion: ACTIVITY_PROTOCOL_VERSION,
          type,
          attemptId: acceptedStart.attemptId,
          sequence: 1,
          error: {
            code:
              type === 'failed'
                ? 'application-failed'
                : 'activity-protocol-failed',
            name:
              type === 'failed'
                ? 'ApplicationFailure'
                : 'ActivityAttemptProtocolError',
            message: `Expected ${type} workflow activity terminal.`,
            details: { source: 'workflow-ledger-run-test' },
          },
        },
  );
  return {
    status: terminal.type,
    start: acceptedStart,
    terminal,
    frames: [acceptedStart, terminal],
    transcript: transcript.snapshot(),
  };
}

/** @param {ActivityStartFrame} start - Durable start frame. @param {Record<string, any>} reason - Retained cancellation reason. */
function cancelledEvidence(start, reason) {
  const transcript = new ActivityProtocolTranscriptValidator();
  const acceptedStart = transcript.acceptHostFrame(start);
  const cancel = transcript.acceptHostFrame({
    protocol: ACTIVITY_PROTOCOL_NAME,
    protocolVersion: ACTIVITY_PROTOCOL_VERSION,
    type: 'cancel',
    attemptId: acceptedStart.attemptId,
    reason,
  });
  const terminal = transcript.acceptComponentFrame({
    protocol: ACTIVITY_PROTOCOL_NAME,
    protocolVersion: ACTIVITY_PROTOCOL_VERSION,
    type: 'cancelled',
    attemptId: acceptedStart.attemptId,
    sequence: 1,
    error: reason,
  });
  return {
    status: terminal.type,
    start: acceptedStart,
    terminal,
    frames: [acceptedStart, cancel, terminal],
    transcript: transcript.snapshot(),
  };
}

/** @param {ActivityStartFrame} start - Durable start frame. @param {Record<string, any>} reason - Retained cancellation reason. */
function ambiguousCancellationEvidence(start, reason) {
  const transcript = new ActivityProtocolTranscriptValidator();
  const acceptedStart = transcript.acceptHostFrame(start);
  const cancel = transcript.acceptHostFrame({
    protocol: ACTIVITY_PROTOCOL_NAME,
    protocolVersion: ACTIVITY_PROTOCOL_VERSION,
    type: 'cancel',
    attemptId: acceptedStart.attemptId,
    reason,
  });
  const terminal = transcript.acceptComponentFrame({
    protocol: ACTIVITY_PROTOCOL_NAME,
    protocolVersion: ACTIVITY_PROTOCOL_VERSION,
    type: 'protocol-failed',
    attemptId: acceptedStart.attemptId,
    sequence: 1,
    error: {
      code: 'termination-unconfirmed',
      name: 'ActivityAttemptProtocolError',
      message: 'The test adapter could not confirm worker termination.',
      details: {},
    },
  });
  return {
    status: terminal.type,
    start: acceptedStart,
    terminal,
    frames: [acceptedStart, cancel, terminal],
    transcript: transcript.snapshot(),
  };
}

/** @param {AbortSignal} signal - Physical attempt signal. */
async function waitForAbort(signal) {
  if (signal.aborted) return;
  await new Promise((resolve) => {
    signal.addEventListener('abort', () => resolve(undefined), { once: true });
  });
}

/** @param {string} label - Isolated scenario name. @param {(context: LedgerContext) => Promise<void>} body - Test body. @param {WorkflowDefinition} [definition] - Workflow definition. @param {() => number} [now] - Ledger clock. */
async function withLedger(
  label,
  body,
  definition = DEFINITION,
  now = createClock(),
) {
  const directory = mkdtempSync(join(tmpdir(), 'wharfie-workflow-run-'));
  const db = createVanillaDB({ path: join(directory, 'control') });
  const payloadStore = createLocalExecutionPayloadStore({
    path: join(directory, 'payloads'),
    storeId: `workflow-run-${createHash('sha256')
      .update(label)
      .digest('hex')
      .slice(0, 20)}`,
  });
  const context = {
    db,
    tableName: 'workflow-ledger-run-test',
    readOnly: /** @type {const} */ (false),
  };
  const ledger = createExecutionLedger({
    db,
    tableName: context.tableName,
    payloadStore,
    now,
  });
  const runId = createWorkflowRunId({
    appId: APP_ID,
    idempotencyKey: label,
  });
  try {
    const created = await ledger.createWorkflowRun({
      runId,
      appId: APP_ID,
      revisionId: REVISION_ID,
      workflowId: WORKFLOW_ID,
      definition,
      input: { scenario: label },
      callerMetadata: { source: 'workflow-ledger-run-test' },
      transitionId: `${label}-create`,
      actor: ACTOR,
    });
    await body({ ledger, runId, created, context });
  } finally {
    await db.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

/** @param {ExecutionLedgerStore} ledger - Real ledger. @param {Record<string, any>} created - Initial transition. @param {string} runId - Run identity. @param {Partial<WorkflowRunOptions>} [overrides] - Per-test options. @returns {WorkflowRunOptions} Bound workflow runner options. */
function runOptions(ledger, created, runId, overrides = {}) {
  return /** @type {WorkflowRunOptions} */ ({
    ledger,
    runId,
    appId: APP_ID,
    revisionId: REVISION_ID,
    workflowId: WORKFLOW_ID,
    planId: created.workflowCursor.planId,
    invocationId: created.invocation.invocationId,
    activityId: created.invocation.activityId,
    generation: created.invocation.generation,
    cursor: cursorGuard(created.workflowCursor),
    actor: ACTOR,
    createFencingToken: () => `${runId}-fence`,
    executeAttempt: async (/** @type {ActivityStartFrame} */ start) =>
      terminalEvidence(start, 'completed'),
    ...overrides,
  });
}

/** @param {ExecutionLedgerStore} ledger - Real ledger. */
async function listReadyWork(ledger) {
  return await ledger.listReadyWork({
    appId: APP_ID,
    revisionId: REVISION_ID,
    observedAt: Number.MAX_SAFE_INTEGER,
    limit: 100,
  });
}

/** @param {ExecutionLedgerStore} ledger - Real ledger. @param {keyof ExecutionLedgerStore} method - Injected method. @param {(original: AnyLedgerMethod, ...args: any[]) => any} implementation - Method wrapper. @returns {ExecutionLedgerStore} Ledger with one injected method. */
function injectLedgerMethod(ledger, method, implementation) {
  return /** @type {ExecutionLedgerStore} */ (
    new Proxy(ledger, {
      get(target, property) {
        const value = Reflect.get(target, property, target);
        if (property === method) {
          return /** @type {AnyLedgerMethod} */ (
            (...args) => implementation(value.bind(target), ...args)
          );
        }
        return typeof value === 'function' ? value.bind(target) : value;
      },
    })
  );
}

/** @param {ExecutionLedgerStore} ledger - Real ledger. @param {string} runId - Run identity. @param {Record<string, any>} created - Initial transition. @param {string} fencingToken - Attempt fence. @returns {Promise<Record<string, any>>} Claimed transition. */
async function claimWorkflow(ledger, runId, created, fencingToken) {
  return await ledger.claimWorkflowActivity({
    runId,
    invocationId: created.invocation.invocationId,
    cursor: cursorGuard(created.workflowCursor),
    fencingToken,
    expectedGeneration: created.invocation.generation,
    expectedVersion: created.run.version,
    transitionId: `test-claim:${created.invocation.invocationId}:${fencingToken}`,
    actor: ACTOR,
    coordinatorEpoch: 0,
  });
}

/** @returns {WorkflowRunOptions['executeAttempt']} Executor that must remain uncalled. */
function unexpectedDispatch() {
  return jest.fn(async () => {
    throw new Error('This scenario must not physically dispatch an activity.');
  });
}

/** @type {ReadonlyArray<{terminal: 'completed'|'failed'|'protocol-failed', runStatus: string, invocationStatus: string, attemptStatus: string, cursorDisposition: string}>} */
const TERMINAL_CASES = Object.freeze([
  {
    terminal: 'completed',
    runStatus: RunStatus.COMPLETED,
    invocationStatus: InvocationStatus.COMPLETED,
    attemptStatus: AttemptStatus.COMPLETED,
    cursorDisposition: WorkflowCursorDisposition.COMPLETED,
  },
  {
    terminal: 'failed',
    runStatus: RunStatus.FAILED,
    invocationStatus: InvocationStatus.FAILED,
    attemptStatus: AttemptStatus.FAILED,
    cursorDisposition: WorkflowCursorDisposition.FAILED,
  },
  {
    terminal: 'protocol-failed',
    runStatus: RunStatus.FAILED,
    invocationStatus: InvocationStatus.FAILED,
    attemptStatus: AttemptStatus.FAILED,
    cursorDisposition: WorkflowCursorDisposition.PROTOCOL_FAILED,
  },
]);

describe('workflow ledger activity runner', () => {
  test.each(TERMINAL_CASES)(
    'durably starts before dispatch and terminalizes $terminal evidence',
    async ({
      terminal,
      runStatus,
      invocationStatus,
      attemptStatus,
      cursorDisposition,
    }) => {
      await withLedger(
        `terminal-${terminal}`,
        async ({ ledger, runId, created }) => {
          const executeAttempt = jest.fn(
            async (/** @type {ActivityStartFrame} */ start) => {
              const dispatched = await ledger.rebuildRun(runId);
              expect(dispatched).toMatchObject({
                run: { version: 3, status: RunStatus.RUNNING },
                workflowCursor: {
                  version: 3,
                  disposition: WorkflowCursorDisposition.ACTIVITY_RUNNING,
                },
                invocations: [
                  { status: InvocationStatus.RUNNING, generation: 1 },
                ],
                attempts: [
                  {
                    attemptId: start.attemptId,
                    status: AttemptStatus.STARTED,
                    generation: 1,
                  },
                ],
              });
              expect((await listReadyWork(ledger)).items).toEqual([
                expect.objectContaining({
                  runId,
                  kind: ExecutionLedgerReadyWorkKind.RECOVERY,
                  runVersion: 3,
                  cursorVersion: 3,
                  attemptId: start.attemptId,
                  generation: 1,
                }),
              ]);
              return terminalEvidence(start, terminal);
            },
          );

          const outcome = await runWorkflowLedgerActivity(
            runOptions(ledger, created, runId, { executeAttempt }),
          );

          expect(executeAttempt).toHaveBeenCalledTimes(1);
          expect(outcome).toMatchObject({
            disposition: terminal === 'completed' ? 'completed' : 'failed',
            reused: false,
            dispatched: true,
            run: { status: runStatus, version: 4 },
            workflowCursor: { disposition: cursorDisposition, version: 4 },
            invocation: {
              status: invocationStatus,
              terminal: { type: terminal },
            },
            attempt: {
              status: attemptStatus,
              terminal: { type: terminal },
            },
          });
          expect((await listReadyWork(ledger)).items).toEqual([]);
        },
      );
    },
  );

  test('forwards one log under the exact started workflow attempt scope without duplicating its terminal', async () => {
    await withLedger(
      'workflow-attempt-log-sink',
      async ({ ledger, runId, created }) => {
        /** @type {Record<string, any>[]} */
        const appendRequests = [];
        const observingLedger = injectLedgerMethod(
          ledger,
          'appendActivityAttemptLog',
          async (append, request) => {
            appendRequests.push(structuredClone(request));
            return await append(request);
          },
        );
        const fencingToken = `${runId}-log-fence`;
        /** @type {Readonly<Record<string, any>> | undefined} */
        let deliveredLog;
        /** @type {Readonly<Record<string, any>> | undefined} */
        let deliveredTerminal;

        const outcome = await runWorkflowLedgerActivity(
          runOptions(observingLedger, created, runId, {
            createFencingToken: () => fencingToken,
            executeAttempt: async (
              /** @type {ActivityStartFrame} */ startFrame,
              { onComponentFrame },
            ) => {
              const transcript = new ActivityProtocolTranscriptValidator();
              const acceptedStart = transcript.acceptHostFrame(startFrame);
              deliveredLog = transcript.acceptComponentFrame({
                protocol: ACTIVITY_PROTOCOL_NAME,
                protocolVersion: ACTIVITY_PROTOCOL_VERSION,
                type: 'log',
                attemptId: acceptedStart.attemptId,
                sequence: 1,
                level: 'info',
                message: 'workflow runner durable log',
                fields: { runner: 'workflow' },
              });
              await onComponentFrame(deliveredLog);
              deliveredTerminal = transcript.acceptComponentFrame({
                protocol: ACTIVITY_PROTOCOL_NAME,
                protocolVersion: ACTIVITY_PROTOCOL_VERSION,
                type: 'completed',
                attemptId: acceptedStart.attemptId,
                sequence: 2,
                result: { logged: true },
              });
              await onComponentFrame(deliveredTerminal);
              return {
                status: deliveredTerminal.type,
                start: acceptedStart,
                terminal: deliveredTerminal,
                frames: [acceptedStart, deliveredLog, deliveredTerminal],
                transcript: transcript.snapshot(),
              };
            },
          }),
        );

        expect(outcome).toMatchObject({
          disposition: 'completed',
          invocation: { terminal: { type: 'completed' } },
          attempt: { terminal: { type: 'completed' } },
        });
        expect(appendRequests).toEqual([
          {
            appId: APP_ID,
            revisionId: REVISION_ID,
            activityId: ACTIVITY_ID,
            runId,
            invocationId: created.invocation.invocationId,
            attemptId: deliveredLog?.attemptId,
            fencingToken,
            generation: 1,
            coordinatorEpoch: 0,
            frame: deliveredLog,
          },
        ]);
        expect(appendRequests[0].frame).not.toEqual(deliveredTerminal);
      },
    );
  });

  test('runs a two-activity continuation from the exact persisted successor input', async () => {
    await withLedger(
      'two-activity-continuation',
      async ({ ledger, runId, created }) => {
        const firstResult = { accepted: true, sequence: 1 };
        const first = await runWorkflowLedgerActivity(
          runOptions(ledger, created, runId, {
            createFencingToken: () => `${runId}-first-fence`,
            executeAttempt: async (/** @type {ActivityStartFrame} */ start) =>
              terminalEvidence(start, 'completed', firstResult),
          }),
        );

        expect(first).toMatchObject({
          disposition: 'runnable',
          dispatched: true,
          workflowCursor: {
            disposition: WorkflowCursorDisposition.ACTIVITY_RUNNABLE,
            stepId: 'finish',
            stepIndex: 1,
          },
          invocation: {
            activityId: ACTIVITY_ID,
            status: InvocationStatus.RUNNABLE,
            generation: 0,
          },
        });

        const secondExecute = jest.fn(
          async (/** @type {ActivityStartFrame} */ start) => {
            expect(start.input).toEqual(firstResult);
            return terminalEvidence(start, 'completed');
          },
        );
        const second = await runWorkflowLedgerActivity(
          runOptions(ledger, first, runId, {
            createFencingToken: () => `${runId}-second-fence`,
            executeAttempt: secondExecute,
          }),
        );

        expect(secondExecute).toHaveBeenCalledTimes(1);
        expect(second).toMatchObject({
          disposition: 'completed',
          dispatched: true,
          run: { status: RunStatus.COMPLETED },
          workflowCursor: {
            disposition: WorkflowCursorDisposition.COMPLETED,
            stepId: 'finish',
            stepIndex: 1,
          },
        });
        expect((await listReadyWork(ledger)).items).toEqual([]);
      },
      TWO_STEP_DEFINITION,
    );
  });

  test('claims past a large unselected result, then fails without redispatch when it is selected', async () => {
    await withLedger(
      'large-prior-output',
      async ({ ledger, runId, created }) => {
        const large = '\u0000'.repeat(162 * 1024);
        const first = await runWorkflowLedgerActivity(
          runOptions(ledger, created, runId, {
            executeAttempt: async (/** @type {ActivityStartFrame} */ start) =>
              terminalEvidence(start, 'completed', large),
          }),
        );
        expect(first).toMatchObject({
          disposition: 'runnable',
          workflowCursor: { stepId: 'record' },
        });
        const executeAttempt = jest.fn(
          async (/** @type {ActivityStartFrame} */ start) => {
            expect(start.input).toBe('small');
            return terminalEvidence(start, 'completed', 'saved');
          },
        );
        const options = runOptions(ledger, first, runId, { executeAttempt });
        const failed = await runWorkflowLedgerActivity(options);
        expect(failed).toMatchObject({
          disposition: 'failed',
          dispatched: true,
          run: { status: RunStatus.FAILED, version: 7 },
          workflowCursor: {
            stepId: 'record',
            disposition: 'ACTIVITY_SUCCESSOR_FAILED',
          },
          invocation: { status: InvocationStatus.COMPLETED },
          attempt: { status: AttemptStatus.COMPLETED },
        });
        await expect(runWorkflowLedgerActivity(options)).resolves.toMatchObject(
          {
            disposition: 'failed',
            reused: true,
            dispatched: false,
            run: failed.run,
          },
        );
        expect(executeAttempt).toHaveBeenCalledTimes(1);
        await expect(
          requestWorkflowLedgerRunCancellation({
            ledger,
            runId,
            requestId: 'late-successor-cancellation',
          }),
        ).resolves.toMatchObject({
          applied: false,
          outcome: 'terminal-authoritative',
          run: failed.run,
        });
        expect((await listReadyWork(ledger)).items).toEqual([]);
        await expect(
          ledger.readRunOutput({ appId: APP_ID, runId }),
        ).resolves.toMatchObject({
          outputs: [
            { stepId: 'work', value: large },
            { stepId: 'record', value: 'saved' },
          ],
          terminal: {
            type: 'failed',
            error: { details: { stepId: 'finish' } },
          },
        });
      },
      {
        steps: [
          DEFINITION.steps[0],
          {
            id: 'record',
            kind: 'activity',
            activity: ACTIVITY_ID,
            input: { kind: 'literal', value: 'small' },
          },
          TWO_STEP_DEFINITION.steps[1],
        ],
      },
    );
  }, 30_000);

  test('retains an ambiguous claimed attempt for recovery without dispatch', async () => {
    await withLedger(
      'claim-response-loss',
      async ({ ledger, runId, created }) => {
        let claimCalls = 0;
        const responseLostLedger = injectLedgerMethod(
          ledger,
          'claimWorkflowActivity',
          async (claim, request) => {
            claimCalls += 1;
            await claim(request);
            throw new Error('claim response was lost');
          },
        );
        const executeAttempt = unexpectedDispatch();

        const outcome = await runWorkflowLedgerActivity(
          runOptions(responseLostLedger, created, runId, { executeAttempt }),
        );

        expect(claimCalls).toBe(1);
        expect(executeAttempt).not.toHaveBeenCalled();
        expect(outcome).toMatchObject({
          disposition: 'in-progress',
          reused: true,
          dispatched: false,
          run: { status: RunStatus.RUNNING, version: 2 },
          workflowCursor: {
            disposition: WorkflowCursorDisposition.ACTIVITY_RUNNING,
            version: 2,
          },
          invocation: { status: InvocationStatus.RUNNING, generation: 1 },
          attempt: { status: AttemptStatus.CLAIMED, generation: 1 },
        });
        expect((await listReadyWork(ledger)).items).toEqual([
          expect.objectContaining({
            runId,
            kind: ExecutionLedgerReadyWorkKind.RECOVERY,
            runVersion: 2,
            cursorVersion: 2,
            attemptId: outcome.attempt.attemptId,
            generation: 1,
          }),
        ]);
      },
    );
  });

  test('rebases an initial claim after a rejected signal advances only the run head', async () => {
    await withLedger(
      'claim-rejected-signal-head-churn',
      async ({ ledger, runId, created }) => {
        /** @type {Record<string, any>[]} */
        const claimRequests = [];
        let rejectionAppended = false;
        const churnLedger = injectLedgerMethod(
          ledger,
          'claimWorkflowActivity',
          async (claim, request) => {
            claimRequests.push(structuredClone(request));
            if (!rejectionAppended) {
              rejectionAppended = true;
              await expect(
                ledger.deliverWorkflowSignal({
                  appId: APP_ID,
                  runId,
                  signalId: 'approval',
                  deliveryId: 'claim-head-churn-delivery',
                  payload: { ignored: true },
                  actor: ACTOR,
                }),
              ).resolves.toMatchObject({
                applied: true,
                outcome: 'rejected',
                rejectionReason: 'unexpected-signal',
                run: { version: 2 },
                workflowCursor: { version: 1 },
              });
            }
            return await claim(request);
          },
        );
        const executeAttempt = jest.fn(
          async (/** @type {ActivityStartFrame} */ start) =>
            terminalEvidence(start, 'completed'),
        );

        const outcome = await runWorkflowLedgerActivity(
          runOptions(churnLedger, created, runId, { executeAttempt }),
        );

        expect(claimRequests).toHaveLength(2);
        expect(claimRequests.map((request) => request.expectedVersion)).toEqual(
          [1, 2],
        );
        expect(claimRequests.map((request) => request.cursor)).toEqual([
          cursorGuard(created.workflowCursor),
          cursorGuard(created.workflowCursor),
        ]);
        expect(claimRequests[1]).toMatchObject({
          invocationId: created.invocation.invocationId,
          expectedGeneration: created.invocation.generation,
          fencingToken: `${runId}-fence`,
          transitionId: `workflow-claim:${created.invocation.invocationId}:1`,
        });
        expect(executeAttempt).toHaveBeenCalledTimes(1);
        expect(outcome).toMatchObject({
          disposition: 'completed',
          reused: false,
          dispatched: true,
          run: { status: RunStatus.COMPLETED, version: 5 },
          workflowCursor: { disposition: WorkflowCursorDisposition.COMPLETED },
          invocation: { status: InvocationStatus.COMPLETED },
          attempt: { status: AttemptStatus.COMPLETED },
        });
        expect(
          (await ledger.getEvents(runId)).map(
            (/** @type {Record<string, any>} */ event) => event.type,
          ),
        ).toEqual([
          'workflow-run-created',
          'workflow-signal-rejected',
          'workflow-activity-claimed',
          'workflow-activity-started',
          'workflow-activity-succeeded',
        ]);
      },
    );
  });

  test('returns a nonfatal reload outcome after two rejection-only claim races', async () => {
    await withLedger(
      'claim-two-rejected-signal-races',
      async ({ ledger, runId, created }) => {
        /** @type {Record<string, any>[]} */
        const claimRequests = [];
        const churnLedger = injectLedgerMethod(
          ledger,
          'claimWorkflowActivity',
          async (claim, request) => {
            claimRequests.push(structuredClone(request));
            const sequence = claimRequests.length;
            await expect(
              ledger.deliverWorkflowSignal({
                appId: APP_ID,
                runId,
                signalId: 'approval',
                deliveryId: `claim-head-churn-delivery-${sequence}`,
                payload: { ignored: sequence },
                actor: ACTOR,
              }),
            ).resolves.toMatchObject({
              applied: true,
              outcome: 'rejected',
              rejectionReason: 'unexpected-signal',
              run: { version: sequence + 1 },
              workflowCursor: { version: 1 },
            });
            return await claim(request);
          },
        );
        const executeAttempt = unexpectedDispatch();

        const outcome = await runWorkflowLedgerActivity(
          runOptions(churnLedger, created, runId, { executeAttempt }),
        );

        expect(claimRequests).toHaveLength(2);
        expect(claimRequests.map((request) => request.expectedVersion)).toEqual(
          [1, 2],
        );
        expect(claimRequests.map((request) => request.cursor)).toEqual([
          cursorGuard(created.workflowCursor),
          cursorGuard(created.workflowCursor),
        ]);
        expect(executeAttempt).not.toHaveBeenCalled();
        expect(outcome).toMatchObject({
          disposition: 'runnable',
          reused: true,
          dispatched: false,
          run: { status: RunStatus.RUNNING, version: 3 },
          workflowCursor: {
            disposition: WorkflowCursorDisposition.ACTIVITY_RUNNABLE,
            version: 1,
          },
          invocation: {
            status: InvocationStatus.RUNNABLE,
            generation: 0,
          },
        });
        expect((await listReadyWork(ledger)).items).toEqual([
          expect.objectContaining({
            runId,
            kind: ExecutionLedgerReadyWorkKind.ACTIVITY,
            runVersion: 3,
            cursorVersion: 1,
            generation: 0,
          }),
        ]);
      },
    );
  });

  test('keeps repeated same-head claim storage failures fatal', async () => {
    await withLedger(
      'claim-same-head-storage-failure',
      async ({ ledger, runId, created }) => {
        const failure = new Error('claim storage unavailable');
        let claimCalls = 0;
        const failingLedger = injectLedgerMethod(
          ledger,
          'claimWorkflowActivity',
          async () => {
            claimCalls += 1;
            throw failure;
          },
        );
        const executeAttempt = unexpectedDispatch();

        await expect(
          runWorkflowLedgerActivity(
            runOptions(failingLedger, created, runId, { executeAttempt }),
          ),
        ).rejects.toMatchObject({
          message: `Could not claim workflow activity ${runId}#${created.invocation.invocationId}.`,
          errors: [failure, failure],
        });

        expect(claimCalls).toBe(2);
        expect(executeAttempt).not.toHaveBeenCalled();
      },
    );
  });

  test('rebases durable start after a rejected signal advances only the run head', async () => {
    await withLedger(
      'start-rejected-signal-head-churn',
      async ({ ledger, runId, created }) => {
        /** @type {Record<string, any>[]} */
        const startRequests = [];
        let rejectionAppended = false;
        const churnLedger = injectLedgerMethod(
          ledger,
          'markWorkflowActivityStarted',
          async (start, request) => {
            startRequests.push(structuredClone(request));
            if (!rejectionAppended) {
              rejectionAppended = true;
              await expect(
                ledger.deliverWorkflowSignal({
                  appId: APP_ID,
                  runId,
                  signalId: 'approval',
                  deliveryId: 'start-head-churn-delivery',
                  payload: { ignored: true },
                  actor: ACTOR,
                }),
              ).resolves.toMatchObject({
                applied: true,
                outcome: 'rejected',
                rejectionReason: 'unexpected-signal',
                run: { version: 3 },
                workflowCursor: { version: 2 },
              });
            }
            return await start(request);
          },
        );
        const executeAttempt = jest.fn(
          async (/** @type {ActivityStartFrame} */ start) =>
            terminalEvidence(start, 'completed'),
        );

        const outcome = await runWorkflowLedgerActivity(
          runOptions(churnLedger, created, runId, { executeAttempt }),
        );

        expect(startRequests).toHaveLength(2);
        expect(startRequests.map((request) => request.expectedVersion)).toEqual(
          [2, 3],
        );
        expect(startRequests[1]).toMatchObject({
          invocationId: created.invocation.invocationId,
          cursor: startRequests[0].cursor,
          attemptId: startRequests[0].attemptId,
          fencingToken: `${runId}-fence`,
          generation: 1,
          transitionId: startRequests[0].transitionId,
        });
        expect(executeAttempt).toHaveBeenCalledTimes(1);
        expect(outcome).toMatchObject({
          disposition: 'completed',
          reused: false,
          dispatched: true,
          run: { status: RunStatus.COMPLETED, version: 5 },
          workflowCursor: { disposition: WorkflowCursorDisposition.COMPLETED },
          invocation: { status: InvocationStatus.COMPLETED },
          attempt: { status: AttemptStatus.COMPLETED },
        });
        expect(
          (await ledger.getEvents(runId)).map(
            (/** @type {Record<string, any>} */ event) => event.type,
          ),
        ).toEqual([
          'workflow-run-created',
          'workflow-activity-claimed',
          'workflow-signal-rejected',
          'workflow-activity-started',
          'workflow-activity-succeeded',
        ]);
      },
    );
  });

  test.each(['response-loss', 'replay', 'shutdown'])(
    'never dispatches after a durable start %s and marks the outcome uncertain',
    async (scenario) => {
      await withLedger(
        `start-${scenario}`,
        async ({ ledger, runId, created }) => {
          let startCalls = 0;
          const admission = new AbortController();
          const injectedLedger = injectLedgerMethod(
            ledger,
            'markWorkflowActivityStarted',
            async (start, request) => {
              startCalls += 1;
              const first = await start(request);
              if (scenario === 'shutdown') {
                admission.abort(new Error('private-shutdown-sentinel'));
                return first;
              }
              if (scenario === 'response-loss') {
                throw new Error('start response was lost');
              }
              return await start(request).then(
                (/** @type {Record<string, any>} */ replay) => ({
                  ...replay,
                  startFrame: first.startFrame,
                }),
              );
            },
          );
          const executeAttempt = unexpectedDispatch();

          const outcome = await runWorkflowLedgerActivity(
            runOptions(injectedLedger, created, runId, {
              executeAttempt,
              admissionSignal: admission.signal,
            }),
          );

          expect(startCalls).toBe(1);
          expect(executeAttempt).not.toHaveBeenCalled();
          expect(outcome).toMatchObject({
            disposition: 'blocked',
            dispatched: false,
            run: { status: RunStatus.BLOCKED, version: 4 },
            workflowCursor: {
              disposition: WorkflowCursorDisposition.ACTIVITY_UNCERTAIN,
              version: 4,
            },
            invocation: { status: InvocationStatus.UNCERTAIN, generation: 1 },
            attempt: { status: AttemptStatus.ABANDONED, generation: 1 },
          });
          const rebuilt = await ledger.rebuildRun(runId);
          if (!rebuilt) throw new Error('Expected the retained start.');
          const view = createExecutionLedgerOperatorView(rebuilt);
          expect(view.run.cancellationRequest).toBeUndefined();
          expect(view.attempts[0].diagnostic).toEqual(
            scenario === 'shutdown'
              ? {
                  schemaVersion: 1,
                  category: 'shutdown-before-dispatch',
                  startFrame: 'not-sent',
                  terminalFrame: 'none',
                }
              : undefined,
          );
          if (scenario === 'shutdown')
            expect(describeRunTiming(view).attempts[0]).toMatchObject({
              lastPhase: 'started',
              startFrame: 'not-sent',
              runnerMs: null,
              outcome: 'uncertain',
            });
          expect(JSON.stringify(view)).not.toContain(
            'private-shutdown-sentinel',
          );
          expect((await listReadyWork(ledger)).items).toEqual([]);
        },
      );
    },
  );

  test.each(['completed', 'deadline-exceeded'])(
    'settles %s evidence once when the ledger clock stays behind STARTED',
    async (terminal) => {
      const step = DEFINITION.steps[0];
      if (step.kind !== 'activity')
        throw new Error('Expected an activity step.');
      const startedAt = 1_710_000_000_000;
      let clock = startedAt - 2000;
      const expiry = terminal === 'deadline-exceeded';
      await withLedger(
        `rollback-${terminal}`,
        async ({ ledger, runId, created }) => {
          clock = startedAt;
          const executeAttempt = jest.fn(
            async (/** @type {ActivityStartFrame} */ start) => {
              if (expiry) {
                // A rejected signal advances only the run head. Its time must
                // order settlement but cannot validate a reporter's expiry.
                clock = start.deadlineUnixMs;
                await ledger.deliverWorkflowSignal({
                  appId: APP_ID,
                  runId,
                  signalId: 'approval',
                  deliveryId: 'rollback-audit',
                  payload: {},
                  actor: ACTOR,
                });
              }
              clock = startedAt - 1000;
              if (!expiry) return terminalEvidence(start, 'completed');
              return await runNodeActivityAttempt({
                startFrame: start,
                now: () => start.deadlineUnixMs,
                handler: () => 'unexpected',
              });
            },
          );
          const options = runOptions(ledger, created, runId, {
            executeAttempt,
          });
          const outcome = await runWorkflowLedgerActivity(options);
          const replay = await runWorkflowLedgerActivity(options);
          const settledAt = expiry ? startedAt + 500 : startedAt;
          expect(executeAttempt).toHaveBeenCalledTimes(1);
          expect(outcome.dispatched).toBe(true);
          expect(replay).toMatchObject({ reused: true, dispatched: false });
          const view = await ledger.rebuildRun(runId);
          expect(view).toMatchObject({
            run: {
              status: expiry ? RunStatus.BLOCKED : RunStatus.COMPLETED,
              version: expiry ? 5 : 4,
              updatedAt: settledAt,
            },
            workflowCursor: { updatedAt: settledAt },
            invocations: [{ updatedAt: settledAt }],
            attempts: [
              {
                startedAt,
                updatedAt: settledAt,
                ...(expiry
                  ? {
                      status: AttemptStatus.ABANDONED,
                      abandonment: { phase: 'terminal-commit' },
                    }
                  : {
                      status: AttemptStatus.COMPLETED,
                      terminal: { type: 'completed' },
                    }),
              },
            ],
          });
          expect(view?.events.at(-1)?.observed_at).toBe(settledAt);
          expect((await listReadyWork(ledger)).items).toEqual([]);
        },
        { steps: [{ ...step, timeoutMs: 500 }] },
        () => clock,
      );
    },
  );

  test('accepts authoritative terminal state after losing its commit response', async () => {
    await withLedger(
      'terminal-response-loss',
      async ({ ledger, runId, created }) => {
        let terminalCalls = 0;
        const responseLostLedger = injectLedgerMethod(
          ledger,
          'commitVerifiedWorkflowActivityTerminal',
          async (commit, request) => {
            terminalCalls += 1;
            await commit(request);
            throw new Error('terminal response was lost');
          },
        );
        const executeAttempt = jest.fn(
          async (/** @type {ActivityStartFrame} */ start) =>
            terminalEvidence(start, 'completed'),
        );

        const outcome = await runWorkflowLedgerActivity(
          runOptions(responseLostLedger, created, runId, { executeAttempt }),
        );

        expect(executeAttempt).toHaveBeenCalledTimes(1);
        expect(terminalCalls).toBe(1);
        expect(outcome).toMatchObject({
          disposition: 'completed',
          reused: true,
          dispatched: true,
          run: { status: RunStatus.COMPLETED, version: 4 },
          workflowCursor: {
            disposition: WorkflowCursorDisposition.COMPLETED,
            version: 4,
          },
          invocation: { status: InvocationStatus.COMPLETED },
          attempt: { status: AttemptStatus.COMPLETED },
        });
        expect(
          (await ledger.getEvents(runId)).map(
            (/** @type {Record<string, any>} */ event) => event.type,
          ),
        ).toEqual([
          'workflow-run-created',
          'workflow-activity-claimed',
          'workflow-activity-started',
          'workflow-activity-succeeded',
        ]);
        expect((await listReadyWork(ledger)).items).toEqual([]);
      },
    );
  });

  test('a closed worker result survives both scratch failure and a lost ledger reply', async () => {
    await withLedger(
      'scratch-response-loss',
      async ({ ledger, runId, created }) => {
        const commitOnce = jest.fn(
          async (/** @type {AnyLedgerMethod} */ commit, request) => {
            await commit(request);
            throw new Error('terminal response was lost');
          },
        );
        const unreliable = injectLedgerMethod(
          ledger,
          'commitVerifiedWorkflowActivityTerminal',
          commitOnce,
        );
        const logged = jest
          .spyOn(console, 'error')
          .mockImplementation(() => {});
        jest.unstable_mockModule('node:fs/promises', () => ({
          ...fsp,
          default: fsp,
          rm: async (/** @type {string} */ root) => {
            await fsp.rm(root, { recursive: true, force: true });
            throw new Error(`private-removal-sentinel: ${root}`);
          },
        }));
        try {
          await jest.isolateModulesAsync(async () => {
            const { default: PhysicalWorker } =
              await import('../../src/core/resources/builds/function.js');
            const executeAttempt = jest.fn(
              (/** @type {ActivityStartFrame} */ start) =>
                PhysicalWorker.runPreparedActivityAttempt(
                  ACTIVITY_ID,
                  { codeString: COMPLETING_WORKER },
                  start,
                ),
            );
            const options = runOptions(unreliable, created, runId, {
              executeAttempt,
            });
            const result = await runWorkflowLedgerActivity(options);
            expect(result).toMatchObject({
              disposition: 'completed',
              reused: true,
            });
            await runWorkflowLedgerActivity(options);
            expect(executeAttempt).toHaveBeenCalledTimes(1);
          });
          expect(commitOnce).toHaveBeenCalledTimes(1);
          expect(logged).toHaveBeenCalledTimes(1);
          const rebuilt = await ledger.rebuildRun(runId);
          if (!rebuilt) throw new Error('Expected a retained workflow.');
          expect(rebuilt.attempts).toMatchObject([{ status: 'COMPLETED' }]);
          expect(
            rebuilt.events.map(
              (/** @type {Record<string, any>} */ event) => event.type,
            ),
          ).toEqual([
            'workflow-run-created',
            'workflow-activity-claimed',
            'workflow-activity-started',
            'workflow-activity-succeeded',
          ]);
          expect(JSON.stringify([rebuilt, logged.mock.calls])).not.toContain(
            'private-removal-sentinel',
          );
          expect((await listReadyWork(ledger)).items).toEqual([]);
        } finally {
          jest.unstable_unmockModule('node:fs/promises');
          logged.mockRestore();
        }
      },
    );
  });

  test('unconfirmed worker exit blocks the run and prevents a graceful coordinator handoff', async () => {
    await withLedger(
      'unconfirmed-exit',
      async ({ ledger, runId, created, context }) => {
        const terminate = Worker.prototype.terminate;
        /** @type {Worker[]} */
        const workers = [];
        const failure = jest
          .spyOn(Worker.prototype, 'terminate')
          .mockImplementationOnce(
            /** @this {Worker} */
            async function () {
              workers.push(this);
              throw new Error('private-termination-sentinel');
            },
          );
        try {
          const operation = withExecutionLedgerCoordinatorAuthority({
            appId: APP_ID,
            coordinatorId: 'first-owner',
            ledger,
            context,
            handler: async (bound) =>
              runWorkflowLedgerActivity(
                runOptions(bound, created, runId, {
                  executeAttempt: async (start) =>
                    WharfieFunction.runPreparedActivityAttempt(
                      ACTIVITY_ID,
                      { codeString: COMPLETING_WORKER },
                      start,
                    ),
                }),
              ),
          });
          await expect(operation).rejects.toMatchObject({
            code: 'worker-termination-unconfirmed',
          });
          const rebuilt = await ledger.rebuildRun(runId);
          if (!rebuilt) throw new Error('Expected a retained workflow.');
          const view = createExecutionLedgerOperatorView(rebuilt);
          expect(view.run.status).toBe('BLOCKED');
          expect(view.attempts[0]).toMatchObject({
            status: 'ABANDONED',
            diagnostic: {
              category: 'worker-termination-failed',
              terminalFrame: 'accepted',
            },
          });
          expect(JSON.stringify(rebuilt)).not.toContain(
            'private-termination-sentinel',
          );
          const store = createCoordinatorAuthority({
            db: context.db,
            tableName: context.tableName,
          });
          await expect(store.get({ appId: APP_ID })).resolves.toMatchObject({
            status: 'ACTIVE',
            coordinatorId: 'first-owner',
          });
          await expect(
            store.acquire({
              appId: APP_ID,
              coordinatorId: 'replacement',
              requestId: 'automatic-restart',
            }),
          ).rejects.toBeInstanceOf(CoordinatorAuthorityConflictError);
        } finally {
          failure.mockRestore();
          for (const worker of workers) await terminate.call(worker);
        }
      },
    );
  });

  test.each([
    {
      category: 'ready-timeout',
      startFrame: 'not-sent',
      codeString:
        'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000)',
      readyTimeoutMs: 50,
    },
    {
      category: 'runner-failed',
      startFrame: 'sent',
      codeString: `globalThis[Symbol.for(${JSON.stringify(getActivityAttemptProtocolSymbol(ACTIVITY_ID))})] =
        async () => { throw new Error('private-runner-sentinel'); };`,
      readyTimeoutMs: 5000,
    },
    {
      category: 'protocol-invalid',
      startFrame: 'sent',
      codeString: `globalThis[Symbol.for(${JSON.stringify(getActivityAttemptProtocolSymbol(ACTIVITY_ID))})] =
        async () => ({ ignored: 'private-runner-sentinel' });`,
      readyTimeoutMs: 5000,
    },
  ])(
    'retains a redacted $category diagnostic without redispatch',
    async ({ category, startFrame, codeString, readyTimeoutMs }) => {
      await withLedger(category, async ({ ledger, runId, created }) => {
        const executeAttempt = jest.fn(
          (/** @type {ActivityStartFrame} */ start) =>
            WharfieFunction.runPreparedActivityAttempt(
              ACTIVITY_ID,
              { codeString },
              start,
              { readyTimeoutMs },
            ),
        );
        const options = runOptions(ledger, created, runId, { executeAttempt });
        await runWorkflowLedgerActivity(options);
        await runWorkflowLedgerActivity(options);
        expect(executeAttempt).toHaveBeenCalledTimes(1);
        const rebuilt = await ledger.rebuildRun(runId);
        if (!rebuilt) throw new Error('Expected a retained workflow.');
        expect(JSON.stringify(rebuilt)).not.toContain(
          'private-runner-sentinel',
        );
        const view = createExecutionLedgerOperatorView(rebuilt);
        expect(view.run.status).toBe('BLOCKED');
        expect(view.attempts[0]).toMatchObject({
          status: 'ABANDONED',
          diagnostic: {
            schemaVersion: 1,
            category,
            startFrame,
            terminalFrame: 'none',
            elapsedMs: expect.any(Number),
          },
        });
        expect((await listReadyWork(ledger)).items).toEqual([]);
      });
    },
  );

  test('a shutdown drain cannot authorize a cancelled terminal or redispatch', async () => {
    await withLedger('drain-terminal', async ({ ledger, runId, created }) => {
      const controller = new AbortController();
      const options = runOptions(ledger, created, runId, {
        signal: controller.signal,
        executeAttempt: async (start, { signal }) => {
          controller.abort(new ResidentWorkerDrainExpired(runId, 30_000));
          return cancelledEvidence(
            start,
            serializeActivityAttemptError(signal.reason),
          );
        },
      });
      const outcome = await runWorkflowLedgerActivity(options);
      expect(outcome.disposition).toBe('blocked');
      const rebuilt = await ledger.rebuildRun(runId);
      if (!rebuilt) throw new Error('Expected a retained workflow.');
      const view = createExecutionLedgerOperatorView(rebuilt);
      expect(view.run.cancellationRequest).toBeUndefined();
      expect(view.attempts[0].diagnostic).toEqual({
        schemaVersion: 1,
        category: 'terminal-commit-failed',
        interruption: 'resident-drain',
        startFrame: 'unknown',
        terminalFrame: 'unknown',
      });
      expect((await listReadyWork(ledger)).items).toEqual([]);
    });
  });

  test('an executor cannot forge host observations by decorating its exception', async () => {
    await withLedger('untrusted-error', async ({ ledger, runId, created }) => {
      await runWorkflowLedgerActivity(
        runOptions(ledger, created, runId, {
          executeAttempt: async () => {
            throw Object.assign(new Error('executor failed'), {
              code: 'activity-attempt-transport-failed',
              diagnostic: {
                schemaVersion: 1,
                category: 'ready-timeout',
                stage: 'startup',
                startFrame: 'not-sent',
                terminalFrame: 'none',
                elapsedMs: 10,
                stack: 'private-stack-sentinel',
              },
            });
          },
        }),
      );
      const rebuilt = await ledger.rebuildRun(runId);
      if (!rebuilt) throw new Error('Expected a retained workflow.');
      expect(rebuilt.attempts[0].abandonment.diagnostic).toBeUndefined();
      expect(
        createExecutionLedgerOperatorView(rebuilt).attempts[0].diagnostic
          .category,
      ).toBe('transport-unknown');
    });
  });

  test('turns an executor throw into durable uncertainty and never redispatches it', async () => {
    await withLedger('executor-throw', async ({ ledger, runId, created }) => {
      const executeAttempt = jest.fn(async () => {
        throw new Error('physical outcome is unknown');
      });
      const options = runOptions(ledger, created, runId, { executeAttempt });

      const first = await runWorkflowLedgerActivity(options);
      const second = await runWorkflowLedgerActivity(options);

      expect(executeAttempt).toHaveBeenCalledTimes(1);
      expect(first).toMatchObject({
        disposition: 'blocked',
        reused: false,
        dispatched: true,
        run: { status: RunStatus.BLOCKED, version: 4 },
        workflowCursor: {
          disposition: WorkflowCursorDisposition.ACTIVITY_UNCERTAIN,
        },
        invocation: { status: InvocationStatus.UNCERTAIN },
        attempt: { status: AttemptStatus.ABANDONED },
      });
      expect(second).toMatchObject({
        disposition: 'blocked',
        reused: true,
        dispatched: false,
        run: { status: RunStatus.BLOCKED, version: 4 },
        invocation: { status: InvocationStatus.UNCERTAIN },
        attempt: { status: AttemptStatus.ABANDONED },
      });
      expect((await listReadyWork(ledger)).items).toEqual([]);
    });
  });

  test('releases a claim when admission closes and the clock rolls back before start', async () => {
    const claimedAt = 1_710_000_000_000;
    let clock = claimedAt;
    await withLedger(
      'admission-after-claim',
      async ({ ledger, runId, created }) => {
        const controller = new AbortController();
        const admissionLedger = injectLedgerMethod(
          ledger,
          'claimWorkflowActivity',
          async (claim, request) => {
            const claimed = await claim(request);
            clock = claimedAt - 1;
            controller.abort(new Error('resident is stopping'));
            return claimed;
          },
        );
        const executeAttempt = unexpectedDispatch();

        const outcome = await runWorkflowLedgerActivity(
          runOptions(admissionLedger, created, runId, {
            admissionSignal: controller.signal,
            executeAttempt,
          }),
        );

        expect(executeAttempt).not.toHaveBeenCalled();
        expect(outcome).toMatchObject({
          disposition: 'runnable',
          reused: false,
          dispatched: false,
          run: { status: RunStatus.RUNNING, version: 3 },
          workflowCursor: {
            disposition: WorkflowCursorDisposition.ACTIVITY_RUNNABLE,
            version: 3,
          },
          invocation: { status: InvocationStatus.RUNNABLE, generation: 1 },
          attempt: {
            status: AttemptStatus.ABANDONED,
            generation: 1,
            updatedAt: claimedAt,
          },
        });
        expect((await listReadyWork(ledger)).items).toEqual([
          expect.objectContaining({
            runId,
            kind: ExecutionLedgerReadyWorkKind.ACTIVITY,
            runVersion: 3,
            cursorVersion: 3,
            generation: 1,
          }),
        ]);
      },
      DEFINITION,
      () => clock,
    );
  });

  test('recovery releases a CLAIMED attempt for a successor generation', async () => {
    await withLedger('recover-claimed', async ({ ledger, runId, created }) => {
      const claimed = await claimWorkflow(
        ledger,
        runId,
        created,
        'recover-claimed-fence',
      );

      const recovery = await recoverWorkflowLedgerActivity({
        ledger,
        runId,
        invocationId: created.invocation.invocationId,
        actor: ACTOR,
      });

      expect(recovery).toMatchObject({
        found: true,
        mayExecute: true,
        action: WorkflowLedgerRecoveryAction.RELEASED_UNSTARTED_CLAIM,
        changed: true,
        outcome: {
          disposition: 'runnable',
          run: { status: RunStatus.RUNNING, version: 3 },
          workflowCursor: {
            disposition: WorkflowCursorDisposition.ACTIVITY_RUNNABLE,
            version: 3,
          },
          invocation: { status: InvocationStatus.RUNNABLE, generation: 1 },
          attempt: {
            attemptId: claimed.attempt.attemptId,
            status: AttemptStatus.ABANDONED,
            generation: 1,
          },
        },
      });
      expect((await listReadyWork(ledger)).items).toEqual([
        expect.objectContaining({
          runId,
          kind: ExecutionLedgerReadyWorkKind.ACTIVITY,
          generation: 1,
        }),
      ]);
    });
  });

  test('recovery makes a STARTED attempt uncertain without redispatch', async () => {
    await withLedger('recover-started', async ({ ledger, runId, created }) => {
      const claimed = await claimWorkflow(
        ledger,
        runId,
        created,
        'recover-started-fence',
      );
      await ledger.markWorkflowActivityStarted({
        runId,
        invocationId: created.invocation.invocationId,
        cursor: cursorGuard(claimed.workflowCursor),
        attemptId: claimed.attempt.attemptId,
        fencingToken: claimed.attempt.fencingToken,
        generation: claimed.attempt.generation,
        expectedVersion: claimed.run.version,
        transitionId: `test-start:${claimed.attempt.attemptId}`,
        actor: ACTOR,
        coordinatorEpoch: claimed.attempt.coordinatorEpoch,
      });

      const recovery = await recoverWorkflowLedgerActivity({
        ledger,
        runId,
        invocationId: created.invocation.invocationId,
        actor: ACTOR,
      });

      expect(recovery).toMatchObject({
        found: true,
        mayExecute: false,
        action: WorkflowLedgerRecoveryAction.MARKED_STARTED_UNCERTAIN,
        changed: true,
        outcome: {
          disposition: 'blocked',
          run: { status: RunStatus.BLOCKED, version: 4 },
          workflowCursor: {
            disposition: WorkflowCursorDisposition.ACTIVITY_UNCERTAIN,
            version: 4,
          },
          invocation: { status: InvocationStatus.UNCERTAIN, generation: 1 },
          attempt: {
            attemptId: claimed.attempt.attemptId,
            status: AttemptStatus.ABANDONED,
            generation: 1,
          },
        },
      });
      const rebuilt = await ledger.rebuildRun(runId);
      if (!rebuilt) throw new Error('Expected the recovered workflow.');
      const view = createExecutionLedgerOperatorView(rebuilt);
      expect(view.attempts[0].diagnostic).toEqual({
        schemaVersion: 1,
        category: 'resident-restart-after-start',
        startFrame: 'unknown',
        terminalFrame: 'unknown',
      });
      expect((await listReadyWork(ledger)).items).toEqual([]);
      expect(
        (await ledger.getEvents(runId)).map(
          (/** @type {Record<string, any>} */ event) => event.type,
        ),
      ).toEqual([
        'workflow-run-created',
        'workflow-activity-claimed',
        'workflow-activity-started',
        'workflow-activity-became-uncertain',
      ]);
    });
  });

  test('cancels runnable work without requiring a live physical owner', async () => {
    await withLedger('cancel-runnable', async ({ ledger, runId, created }) => {
      const cancellation = await requestWorkflowLedgerRunCancellation({
        ledger,
        runId,
        requestId: 'cancel-runnable-request',
        actor: OWNER_CANCELLATION.actor,
        reason: OWNER_CANCELLATION.reason,
      });

      expect(cancellation).toMatchObject({
        applied: true,
        outcome: 'cancellation-requested',
        cancellationDeliveryRequired: false,
        signalDelivered: false,
        run: {
          status: RunStatus.CANCELLED,
          cancellationRequest: {
            requestId: 'cancel-runnable-request',
            actor: OWNER_CANCELLATION.actor,
            reason: OWNER_CANCELLATION.reason,
          },
        },
        workflowCursor: {
          disposition: WorkflowCursorDisposition.CANCELLED,
          outputs: [],
        },
        invocation: { status: InvocationStatus.CANCELLED },
      });
      expect(cancellation).not.toHaveProperty('attempt');
      expect(created.invocation.generation).toBe(0);
      expect((await listReadyWork(ledger)).items).toEqual([]);
      expect(
        (await ledger.getEvents(runId)).map(
          (/** @type {Record<string, any>} */ event) => event.type,
        ),
      ).toEqual(['workflow-run-created', 'workflow-cancellation-requested']);
    });
  });

  test.each(['timer', 'signal'])(
    'only the current coordinator can cancel a %s wait and replay needs no delivery',
    async (kind) => {
      await withLedger(
        `cancel-${kind}`,
        async ({ ledger, context, runId, created }) => {
          const owners = createCoordinatorAuthority(context);
          const first = await owners.acquire({
            appId: APP_ID,
            coordinatorId: 'first',
            requestId: 'acquire',
          });
          const current = await owners.takeover({
            appId: APP_ID,
            coordinatorId: 'second',
            requestId: 'takeover',
            observedAuthority: first.authority,
            confirmAuthorityReplacement: true,
          });
          const request = { runId, requestId: `cancel-${kind}-request` };
          await expect(
            requestWorkflowLedgerRunCancellation({
              ...request,
              ledger: ledger.bindCoordinatorAuthority(first.authority),
            }),
          ).rejects.toThrow(CoordinatorAuthorityStaleError);
          expect((await ledger.rebuildRun(runId))?.run).toEqual(created.run);

          const bound = ledger.bindCoordinatorAuthority(current.authority);
          const cancel = () =>
            requestWorkflowLedgerRunCancellation({ ...request, ledger: bound });
          const activation = kind === 'timer' ? 'timer' : 'signalWait';
          const result = await cancel();
          expect(result).toMatchObject({
            applied: true,
            outcome: 'cancellation-requested',
            cancellationDeliveryRequired: false,
            signalDelivered: false,
            run: {
              status: RunStatus.CANCELLED,
              cancellationRequest: { requestId: request.requestId },
            },
            workflowCursor: {
              disposition: WorkflowCursorDisposition.CANCELLED,
            },
            [activation]: {
              [`${activation}Id`]: created[activation][`${activation}Id`],
              status: 'CANCELLED',
            },
          });
          expect(result).not.toHaveProperty('invocation');
          expect(result).not.toHaveProperty('attempt');
          await expect(cancel()).resolves.toMatchObject({
            applied: false,
            signalDelivered: false,
            cancellationDeliveryRequired: false,
            run: result.run,
            [activation]: result[activation],
          });
          expect((await listReadyWork(ledger)).items).toEqual([]);
          expect(await ledger.getEvents(runId)).toMatchObject([
            { type: 'workflow-run-created' },
            {
              type: 'workflow-cancellation-requested',
              fence: { coordinatorEpoch: 0, invocationGeneration: 0 },
            },
          ]);
        },
        {
          steps: [
            kind === 'timer'
              ? { id: 'hold', kind: 'timer', delayMs: 60_000 }
              : { id: 'hold', kind: 'signal' },
          ],
        },
      );
    },
  );

  test('fails closed with CoordinatorAuthorityStaleError even when the new coordinator advances a waiting run', async () => {
    await withLedger(
      'cancel-wait-stale-after-advance',
      async ({ ledger, context, runId }) => {
        const owners = createCoordinatorAuthority(context);
        const first = await owners.acquire({
          appId: APP_ID,
          coordinatorId: 'first',
          requestId: 'acquire',
        });
        const current = await owners.takeover({
          appId: APP_ID,
          coordinatorId: 'second',
          requestId: 'takeover',
          observedAuthority: first.authority,
          confirmAuthorityReplacement: true,
        });
        const staleBound = ledger.bindCoordinatorAuthority(first.authority);
        const currentBound = ledger.bindCoordinatorAuthority(current.authority);
        let advanced = false;
        const racingStaleLedger = injectLedgerMethod(
          staleBound,
          'requestWorkflowRunCancellation',
          async (requestCancellation, request) => {
            if (!advanced) {
              advanced = true;
              await currentBound.deliverWorkflowSignal({
                appId: APP_ID,
                runId,
                signalId: 'hold',
                deliveryId: 'successor-signal',
                payload: { ok: true },
                actor: ACTOR,
              });
            }
            return await requestCancellation(request);
          },
        );

        await expect(
          requestWorkflowLedgerRunCancellation({
            ledger: racingStaleLedger,
            runId,
            requestId: 'stale-cancel-after-advance',
          }),
        ).rejects.toThrow(CoordinatorAuthorityStaleError);

        const view = await ledger.rebuildRun(runId);
        expect(view).toMatchObject({
          run: { status: RunStatus.RUNNING },
          workflowCursor: {
            disposition: WorkflowCursorDisposition.ACTIVITY_RUNNABLE,
          },
        });
        expect(view?.run).not.toHaveProperty('cancellationRequest');
      },
      {
        steps: [
          { id: 'hold', kind: 'signal' },
          {
            id: 'work',
            kind: 'activity',
            activity: ACTIVITY_ID,
            input: { kind: 'workflow-input' },
          },
        ],
      },
    );
  });

  test.each([false, true])(
    'rebases wait cancellation onto a successor activity (same request already won: %s)',
    async (alreadyCancelled) => {
      await withLedger(
        'cancel-rebase-wait-to-activity',
        async ({ ledger, runId }) => {
          const requestId = 'rebase-wait-to-activity-req';
          let delivered = false;
          const racingLedger = injectLedgerMethod(
            ledger,
            'requestWorkflowRunCancellation',
            async (requestCancellation, request) => {
              if (!delivered) {
                delivered = true;
                await ledger.deliverWorkflowSignal({
                  appId: APP_ID,
                  runId,
                  signalId: 'hold',
                  deliveryId: 'rebase-signal',
                  payload: { go: true },
                  actor: ACTOR,
                });
                if (alreadyCancelled) {
                  await requestWorkflowLedgerRunCancellation({
                    ledger,
                    runId,
                    requestId,
                  });
                }
              }
              return await requestCancellation(request);
            },
          );
          const result = await requestWorkflowLedgerRunCancellation({
            ledger: racingLedger,
            runId,
            requestId,
          });
          expect(result).toMatchObject({
            applied: !alreadyCancelled,
            outcome: 'cancellation-requested',
            cancellationDeliveryRequired: false,
            signalDelivered: false,
            run: { status: RunStatus.CANCELLED },
            workflowCursor: {
              disposition: WorkflowCursorDisposition.CANCELLED,
              stepId: 'work',
            },
            invocation: { status: InvocationStatus.CANCELLED },
          });
          expect(result).not.toHaveProperty('signalWait');
          const view = await ledger.rebuildRun(runId);
          expect(
            view?.events.filter(
              (/** @type {Record<string, any>} */ event) =>
                event.type === 'workflow-cancellation-requested',
            ),
          ).toHaveLength(1);
          await expect(
            requestWorkflowLedgerRunCancellation({
              ledger,
              runId,
              requestId,
              actor: { kind: 'local', id: 'another-operator' },
            }),
          ).rejects.toMatchObject({
            name: 'ExecutionLedgerTransitionConflictError',
          });
        },
        {
          steps: [
            { id: 'hold', kind: 'signal' },
            {
              id: 'work',
              kind: 'activity',
              activity: ACTIVITY_ID,
              input: { kind: 'workflow-input' },
            },
          ],
        },
      );
    },
  );

  test('rebases cancellation from a completed activity onto a waiting timer', async () => {
    await withLedger(
      'cancel-rebase-activity-to-wait',
      async ({ ledger, runId, created }) => {
        /** @type {import('../../src/core/runtime/workflow-ledger-run.js').WorkflowLedgerActiveCancellationPort | undefined} */
        let port;
        let cancellation;
        const racingLedger = injectLedgerMethod(
          ledger,
          'commitVerifiedWorkflowActivityTerminal',
          async (commit, request) => {
            const terminal = await commit(request);
            cancellation = await requestWorkflowLedgerRunCancellation({
              ledger,
              runId,
              requestId: 'rebase-activity-to-wait-req',
              activeCancellationPort: port,
              actor: OWNER_CANCELLATION.actor,
              reason: OWNER_CANCELLATION.reason,
            });
            return terminal;
          },
        );

        const outcome = await runWorkflowLedgerActivity(
          runOptions(racingLedger, created, runId, {
            registerActiveWorkflowCancellationPort: (candidate) => {
              port = candidate;
            },
            executeAttempt: async (/** @type {ActivityStartFrame} */ start) =>
              terminalEvidence(start, 'completed', { movedToWait: true }),
          }),
        );

        expect(cancellation).toMatchObject({
          applied: true,
          outcome: 'cancellation-requested',
          cancellationDeliveryRequired: false,
          signalDelivered: false,
          run: { status: RunStatus.CANCELLED },
          workflowCursor: {
            disposition: WorkflowCursorDisposition.CANCELLED,
            stepId: 'hold',
          },
          timer: { status: 'CANCELLED' },
        });
        expect(cancellation).not.toHaveProperty('invocation');
        expect(cancellation).not.toHaveProperty('attempt');
        expect(outcome).toMatchObject({
          disposition: 'cancelled',
          run: { status: RunStatus.CANCELLED },
          timer: { status: 'CANCELLED' },
        });
      },
      {
        steps: [
          DEFINITION.steps[0],
          { id: 'hold', kind: 'timer', delayMs: 60_000 },
        ],
      },
    );
  });

  test.each([
    {
      race: 'a rejected signal moves only the run head',
      steps: [{ id: 'first', kind: 'timer', delayMs: 60_000 }],
      advance: 'reject',
      expected: { timer: { stepId: 'first', status: 'CANCELLED' } },
    },
    {
      race: 'a timer fires into a signal wait',
      steps: [
        { id: 'first', kind: 'timer', delayMs: 1 },
        { id: 'next', kind: 'signal' },
      ],
      advance: 'fire',
      expected: { signalWait: { stepId: 'next', status: 'CANCELLED' } },
    },
    {
      race: 'a signal is consumed into a timer wait',
      steps: [
        { id: 'first', kind: 'signal' },
        { id: 'next', kind: 'timer', delayMs: 60_000 },
      ],
      advance: 'accept',
      expected: { timer: { stepId: 'next', status: 'CANCELLED' } },
    },
    {
      race: 'the final timer completes the run',
      steps: [{ id: 'first', kind: 'timer', delayMs: 1 }],
      advance: 'fire',
      expected: { timer: { stepId: 'first', status: 'FIRED' } },
      completed: true,
    },
    {
      race: 'the final signal completes the run',
      steps: [{ id: 'first', kind: 'signal' }],
      advance: 'accept',
      expected: { signalWait: { stepId: 'first', status: 'CONSUMED' } },
      completed: true,
    },
  ])(
    'cancellation rereads its guard when $race',
    async ({ race, steps, advance, expected, completed = false }) => {
      await withLedger(
        `cancel-race-${race}`,
        async ({ ledger, runId, created }) => {
          let writes = 0;
          const racingLedger = injectLedgerMethod(
            ledger,
            'requestWorkflowRunCancellation',
            async (requestCancellation, request) => {
              writes += 1;
              if (writes === 1) {
                // Win after cancellation read its wait but before it wrote.
                const { outcome } =
                  advance === 'fire'
                    ? await ledger.fireWorkflowTimer({
                        runId,
                        timerId: created.timer.timerId,
                        actor: ACTOR,
                      })
                    : await ledger.deliverWorkflowSignal({
                        appId: APP_ID,
                        runId,
                        signalId: advance === 'accept' ? 'first' : 'unexpected',
                        deliveryId: 'racing-delivery',
                        payload: {},
                        actor: ACTOR,
                      });
                expect(outcome).toBe(
                  { fire: 'fired', accept: 'accepted', reject: 'rejected' }[
                    advance
                  ],
                );
              }
              return await requestCancellation(request);
            },
          );
          const result = await requestWorkflowLedgerRunCancellation({
            ledger: racingLedger,
            runId,
            requestId: 'cancel-raced-wait',
          });

          expect(result).toMatchObject({
            applied: !completed,
            outcome: completed
              ? 'terminal-authoritative'
              : 'cancellation-requested',
            cancellationDeliveryRequired: false,
            signalDelivered: false,
            run: {
              status: completed ? RunStatus.COMPLETED : RunStatus.CANCELLED,
            },
            ...expected,
          });
          expect(
            ['timer', 'signalWait', 'invocation'].filter(
              (activation) => activation in result,
            ),
          ).toEqual(Object.keys(expected));
          expect(writes).toBe(completed ? 1 : 2);
          expect((await listReadyWork(ledger)).items).toEqual([]);
          expect(
            (await ledger.getEvents(runId)).filter(
              (/** @type {Record<string, any>} */ event) =>
                event.type === 'workflow-cancellation-requested',
            ),
          ).toHaveLength(completed ? 0 : 1);
        },
        /** @type {WorkflowDefinition} */ ({ steps }),
      );
    },
  );

  test('refuses to persist fresh STARTED cancellation without its exact live port', async () => {
    await withLedger(
      'cancel-started-without-port',
      async ({ ledger, runId, created }) => {
        const claimed = await claimWorkflow(
          ledger,
          runId,
          created,
          'cancel-started-without-port-fence',
        );
        await ledger.markWorkflowActivityStarted({
          runId,
          invocationId: created.invocation.invocationId,
          cursor: cursorGuard(claimed.workflowCursor),
          attemptId: claimed.attempt.attemptId,
          fencingToken: claimed.attempt.fencingToken,
          generation: claimed.attempt.generation,
          expectedVersion: claimed.run.version,
          transitionId: `test-start:${claimed.attempt.attemptId}`,
          actor: ACTOR,
          coordinatorEpoch: claimed.attempt.coordinatorEpoch,
        });

        const cancellation = await requestWorkflowLedgerRunCancellation({
          ledger,
          runId,
          requestId: 'cancel-started-without-port-request',
        });

        expect(cancellation).toMatchObject({
          applied: false,
          outcome: 'owner-not-ready',
          cancellationDeliveryRequired: false,
          signalDelivered: false,
          run: { status: RunStatus.RUNNING },
          workflowCursor: {
            disposition: WorkflowCursorDisposition.ACTIVITY_RUNNING,
          },
          invocation: { status: InvocationStatus.RUNNING },
          attempt: { status: AttemptStatus.STARTED },
        });
        expect(cancellation.run).not.toHaveProperty('cancellationRequest');
        expect(
          (await ledger.getEvents(runId)).map(
            (/** @type {Record<string, any>} */ event) => event.type,
          ),
        ).toEqual([
          'workflow-run-created',
          'workflow-activity-claimed',
          'workflow-activity-started',
        ]);
      },
    );
  });

  test('persists through the exact live port before delivering cancelled evidence', async () => {
    await withLedger(
      'cancel-started-through-port',
      async ({ ledger, runId, created }) => {
        /** @type {import('../../src/core/runtime/workflow-ledger-run.js').WorkflowLedgerActiveCancellationPort | undefined} */
        let port;
        const executeAttempt = jest.fn(
          async (
            /** @type {ActivityStartFrame} */ start,
            /** @type {{signal: AbortSignal}} */ { signal },
          ) => {
            expect(port).toMatchObject({
              version: WORKFLOW_LEDGER_ACTIVE_CANCELLATION_PORT_VERSION,
              runId,
              invocationId: created.invocation.invocationId,
              attemptId: start.attemptId,
            });
            const cancellation = await requestWorkflowLedgerRunCancellation({
              ledger,
              runId,
              requestId: 'cancel-started-through-port-request',
              activeCancellationPort: port,
            });
            expect(cancellation).toMatchObject({
              applied: true,
              outcome: 'cancellation-requested',
              cancellationDeliveryRequired: true,
              signalDelivered: true,
              run: {
                status: RunStatus.RUNNING,
                cancellationRequest: {
                  requestId: 'cancel-started-through-port-request',
                  actor: OWNER_CANCELLATION.actor,
                  reason: OWNER_CANCELLATION.reason,
                },
              },
              attempt: { status: AttemptStatus.STARTED },
            });
            expect(signal.aborted).toBe(true);
            const durableBeforeEvidence = await ledger.rebuildRun(runId);
            expect(
              durableBeforeEvidence?.run.cancellationRequest?.reason,
            ).toEqual(signal.reason);
            return cancelledEvidence(start, signal.reason);
          },
        );

        const outcome = await runWorkflowLedgerActivity(
          runOptions(ledger, created, runId, {
            ownerCancellation: OWNER_CANCELLATION,
            registerActiveWorkflowCancellationPort: (candidate) => {
              port = candidate;
              return () => {
                if (port === candidate) port = undefined;
              };
            },
            executeAttempt,
          }),
        );

        expect(executeAttempt).toHaveBeenCalledTimes(1);
        expect(port).toBeUndefined();
        expect(outcome).toMatchObject({
          disposition: 'cancelled',
          dispatched: true,
          run: { status: RunStatus.CANCELLED },
          workflowCursor: {
            disposition: WorkflowCursorDisposition.CANCELLED,
          },
          invocation: {
            status: InvocationStatus.CANCELLED,
            terminal: { type: 'cancelled' },
          },
          attempt: {
            status: AttemptStatus.CANCELLED,
            terminal: { type: 'cancelled' },
          },
        });
        expect(
          (await ledger.getEvents(runId)).map(
            (/** @type {Record<string, any>} */ event) => event.type,
          ),
        ).toEqual([
          'workflow-run-created',
          'workflow-activity-claimed',
          'workflow-activity-started',
          'workflow-cancellation-requested',
          'workflow-activity-cancelled',
        ]);
      },
    );
  });

  test('rebases a non-final completed terminal after cancellation without creating a successor', async () => {
    await withLedger(
      'cancel-nonfinal-completion',
      async ({ ledger, runId, created }) => {
        /** @type {import('../../src/core/runtime/workflow-ledger-run.js').WorkflowLedgerActiveCancellationPort | undefined} */
        let port;
        const outcome = await runWorkflowLedgerActivity(
          runOptions(ledger, created, runId, {
            ownerCancellation: OWNER_CANCELLATION,
            registerActiveWorkflowCancellationPort: (candidate) => {
              port = candidate;
            },
            executeAttempt: async (
              /** @type {ActivityStartFrame} */ start,
              /** @type {{signal: AbortSignal}} */ { signal },
            ) => {
              const cancellation = await requestWorkflowLedgerRunCancellation({
                ledger,
                runId,
                requestId: 'cancel-nonfinal-completion-request',
                activeCancellationPort: port,
              });
              expect(cancellation.signalDelivered).toBe(true);
              expect(signal.aborted).toBe(true);
              return terminalEvidence(start, 'completed', {
                completedAfterCancellation: true,
              });
            },
          }),
        );

        expect(outcome).toMatchObject({
          disposition: 'cancelled',
          run: { status: RunStatus.CANCELLED },
          workflowCursor: {
            disposition: WorkflowCursorDisposition.CANCELLED,
            stepId: 'work',
            stepIndex: 0,
            outputs: [],
          },
          invocation: {
            status: InvocationStatus.COMPLETED,
            terminal: { type: 'completed' },
          },
          attempt: {
            status: AttemptStatus.COMPLETED,
            terminal: { type: 'completed' },
          },
        });
        expect((await listReadyWork(ledger)).items).toEqual([]);
        const view = await ledger.rebuildRun(runId);
        expect(view?.invocations).toHaveLength(1);
      },
      TWO_STEP_DEFINITION,
    );
  });

  test('allows final completion to remain authoritative after retained cancellation', async () => {
    await withLedger(
      'cancel-final-completion',
      async ({ ledger, runId, created }) => {
        /** @type {import('../../src/core/runtime/workflow-ledger-run.js').WorkflowLedgerActiveCancellationPort | undefined} */
        let port;
        const outcome = await runWorkflowLedgerActivity(
          runOptions(ledger, created, runId, {
            ownerCancellation: OWNER_CANCELLATION,
            registerActiveWorkflowCancellationPort: (candidate) => {
              port = candidate;
            },
            executeAttempt: async (/** @type {ActivityStartFrame} */ start) => {
              await requestWorkflowLedgerRunCancellation({
                ledger,
                runId,
                requestId: 'cancel-final-completion-request',
                activeCancellationPort: port,
              });
              return terminalEvidence(start, 'completed', {
                finalCompletionWon: true,
              });
            },
          }),
        );

        expect(outcome).toMatchObject({
          disposition: 'completed',
          run: { status: RunStatus.COMPLETED },
          workflowCursor: {
            disposition: WorkflowCursorDisposition.COMPLETED,
            outputs: [expect.objectContaining({ stepId: 'work' })],
          },
          invocation: { status: InvocationStatus.COMPLETED },
          attempt: { status: AttemptStatus.COMPLETED },
        });
      },
    );
  });

  test('a terminal success that wins first is preserved while cancellation consumes its successor', async () => {
    await withLedger(
      'success-before-run-cancellation',
      async ({ ledger, runId, created }) => {
        /** @type {import('../../src/core/runtime/workflow-ledger-run.js').WorkflowLedgerActiveCancellationPort | undefined} */
        let port;
        let cancellation;
        const racingLedger = injectLedgerMethod(
          ledger,
          'commitVerifiedWorkflowActivityTerminal',
          async (commit, request) => {
            const terminal = await commit(request);
            cancellation = await requestWorkflowLedgerRunCancellation({
              ledger,
              runId,
              requestId: 'success-before-run-cancellation-request',
              activeCancellationPort: port,
              actor: OWNER_CANCELLATION.actor,
              reason: OWNER_CANCELLATION.reason,
            });
            return terminal;
          },
        );

        const outcome = await runWorkflowLedgerActivity(
          runOptions(racingLedger, created, runId, {
            registerActiveWorkflowCancellationPort: (candidate) => {
              port = candidate;
            },
            executeAttempt: async (/** @type {ActivityStartFrame} */ start) =>
              terminalEvidence(start, 'completed', { preserved: true }),
          }),
        );

        expect(cancellation).toMatchObject({
          applied: true,
          outcome: 'cancellation-requested',
          cancellationDeliveryRequired: false,
          signalDelivered: false,
          run: { status: RunStatus.CANCELLED },
          workflowCursor: {
            disposition: WorkflowCursorDisposition.CANCELLED,
            stepId: 'finish',
            stepIndex: 1,
            outputs: [expect.objectContaining({ stepId: 'work' })],
          },
        });
        expect(outcome).toMatchObject({
          disposition: 'cancelled',
          run: { status: RunStatus.CANCELLED },
          workflowCursor: {
            disposition: WorkflowCursorDisposition.CANCELLED,
            stepId: 'finish',
            outputs: [expect.objectContaining({ stepId: 'work' })],
          },
          invocation: {
            status: InvocationStatus.CANCELLED,
          },
        });
        const view = await ledger.rebuildRun(runId);
        expect(view?.invocations).toHaveLength(2);
        expect(view?.invocations).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              status: InvocationStatus.COMPLETED,
              terminal: { type: 'completed', attemptId: expect.any(String) },
            }),
            expect.objectContaining({ status: InvocationStatus.CANCELLED }),
          ]),
        );
      },
      TWO_STEP_DEFINITION,
    );
  });

  test.each([
    { id: 'delay', kind: 'timer', delayMs: 60_000 },
    { id: 'approval', kind: 'signal' },
  ])(
    'a live port cancels the $kind wait its finished attempt opened without signalling the attempt',
    async (wait) => {
      await withLedger(
        `port-cancels-next-${wait.kind}`,
        async ({ ledger, runId, created }) => {
          /** @type {import('../../src/core/runtime/workflow-ledger-run.js').WorkflowLedgerActiveCancellationPort | undefined} */
          let port;
          /** @type {AbortSignal | undefined} */
          let attemptSignal;
          let cancellation;
          const racingLedger = injectLedgerMethod(
            ledger,
            'commitVerifiedWorkflowActivityTerminal',
            async (commit, request) => {
              const terminal = await commit(request);
              cancellation = await port?.requestCancellation({
                requestId: 'cancel-next-wait',
              });
              return terminal;
            },
          );
          const outcome = await runWorkflowLedgerActivity(
            runOptions(racingLedger, created, runId, {
              ownerCancellation: OWNER_CANCELLATION,
              registerActiveWorkflowCancellationPort: (candidate) => {
                port = candidate;
              },
              executeAttempt: async (
                /** @type {ActivityStartFrame} */ start,
                /** @type {{signal: AbortSignal}} */ { signal },
              ) => {
                attemptSignal = signal;
                return terminalEvidence(start, 'completed');
              },
            }),
          );

          const activation = {
            [wait.kind === 'timer' ? 'timer' : 'signalWait']: {
              stepId: wait.id,
              status: 'CANCELLED',
            },
          };
          expect(cancellation).toMatchObject({
            applied: true,
            outcome: 'cancellation-requested',
            cancellationDeliveryRequired: false,
            signalDelivered: false,
            run: { status: RunStatus.CANCELLED },
            ...activation,
          });
          // The earlier activity stays completed and is not reported here.
          expect(cancellation).not.toHaveProperty('invocation');
          expect(cancellation).not.toHaveProperty('attempt');
          expect(attemptSignal?.aborted).toBe(false);
          expect(outcome).toMatchObject({
            disposition: 'cancelled',
            ...activation,
          });
          expect(await ledger.rebuildRun(runId)).toMatchObject({
            invocations: [{ status: InvocationStatus.COMPLETED }],
            attempts: [{ status: AttemptStatus.COMPLETED }],
          });
        },
        /** @type {WorkflowDefinition} */ ({
          steps: [...DEFINITION.steps, wait],
        }),
      );
    },
  );

  test('a lost cancellation response never sends the physical signal on replay', async () => {
    await withLedger(
      'cancel-response-loss-no-resignal',
      async ({ ledger, runId, created }) => {
        let cancellationCalls = 0;
        const responseLostLedger = injectLedgerMethod(
          ledger,
          'requestWorkflowRunCancellation',
          async (requestCancellation, request) => {
            cancellationCalls += 1;
            const result = await requestCancellation(request);
            if (cancellationCalls === 1) {
              throw new Error('workflow cancellation response was lost');
            }
            return result;
          },
        );
        /** @type {import('../../src/core/runtime/workflow-ledger-run.js').WorkflowLedgerActiveCancellationPort | undefined} */
        let port;
        let aborts = 0;
        const outcome = await runWorkflowLedgerActivity(
          runOptions(responseLostLedger, created, runId, {
            ownerCancellation: OWNER_CANCELLATION,
            registerActiveWorkflowCancellationPort: (candidate) => {
              port = candidate;
            },
            executeAttempt: async (
              /** @type {ActivityStartFrame} */ start,
              /** @type {{signal: AbortSignal}} */ { signal },
            ) => {
              signal.addEventListener('abort', () => {
                aborts += 1;
              });
              const first = await requestWorkflowLedgerRunCancellation({
                ledger: responseLostLedger,
                runId,
                requestId: 'cancel-response-loss-request',
                activeCancellationPort: port,
              });
              const replay = await requestWorkflowLedgerRunCancellation({
                ledger: responseLostLedger,
                runId,
                requestId: 'cancel-response-loss-request',
                activeCancellationPort: port,
              });
              expect(first.signalDelivered).toBe(false);
              expect(replay.signalDelivered).toBe(false);
              expect(signal.aborted).toBe(false);
              return terminalEvidence(start, 'completed');
            },
          }),
        );

        expect(cancellationCalls).toBe(1);
        expect(aborts).toBe(0);
        expect(outcome).toMatchObject({
          disposition: 'completed',
          run: { status: RunStatus.COMPLETED },
        });
      },
    );
  });

  test('treats protocol failure after an authorized cancel frame as uncertainty', async () => {
    await withLedger(
      'cancel-protocol-failed-uncertain',
      async ({ ledger, runId, created }) => {
        /** @type {import('../../src/core/runtime/workflow-ledger-run.js').WorkflowLedgerActiveCancellationPort | undefined} */
        let port;
        const outcome = await runWorkflowLedgerActivity(
          runOptions(ledger, created, runId, {
            ownerCancellation: OWNER_CANCELLATION,
            registerActiveWorkflowCancellationPort: (candidate) => {
              port = candidate;
            },
            executeAttempt: async (
              /** @type {ActivityStartFrame} */ start,
              /** @type {{signal: AbortSignal}} */ { signal },
            ) => {
              await requestWorkflowLedgerRunCancellation({
                ledger,
                runId,
                requestId: 'cancel-protocol-failed-request',
                activeCancellationPort: port,
              });
              await waitForAbort(signal);
              return ambiguousCancellationEvidence(start, signal.reason);
            },
          }),
        );

        expect(outcome).toMatchObject({
          disposition: 'blocked',
          run: {
            status: RunStatus.BLOCKED,
            cancellationRequest: {
              requestId: 'cancel-protocol-failed-request',
            },
          },
          workflowCursor: {
            disposition: WorkflowCursorDisposition.ACTIVITY_UNCERTAIN,
          },
          invocation: { status: InvocationStatus.UNCERTAIN },
          attempt: { status: AttemptStatus.ABANDONED },
        });
      },
    );
  });

  test('records cancellation intent after uncertainty without signaling or rewriting the attempt', async () => {
    await withLedger(
      'cancel-after-uncertainty',
      async ({ ledger, runId, created }) => {
        const uncertain = await runWorkflowLedgerActivity(
          runOptions(ledger, created, runId, {
            executeAttempt: async () => {
              throw new Error('physical outcome is unavailable');
            },
          }),
        );
        const retainedAttempt = structuredClone(uncertain.attempt);

        const cancellation = await requestWorkflowLedgerRunCancellation({
          ledger,
          runId,
          requestId: 'cancel-after-uncertainty-request',
          actor: OWNER_CANCELLATION.actor,
          reason: OWNER_CANCELLATION.reason,
        });

        expect(cancellation).toMatchObject({
          applied: true,
          outcome: 'cancellation-requested',
          cancellationDeliveryRequired: false,
          signalDelivered: false,
          run: { status: RunStatus.BLOCKED },
          workflowCursor: {
            disposition: WorkflowCursorDisposition.ACTIVITY_UNCERTAIN,
          },
          invocation: { status: InvocationStatus.UNCERTAIN },
          attempt: { status: AttemptStatus.ABANDONED },
        });
        expect(cancellation.attempt).toEqual(retainedAttempt);
        expect((await listReadyWork(ledger)).items).toEqual([]);
      },
    );
  });

  test('passes the persisted deadline to the adapter and fails once on verified expiry', async () => {
    const step = DEFINITION.steps[0];
    if (step.kind !== 'activity') throw new Error('Expected an activity step.');
    await withLedger(
      'workflow-deadline',
      async ({ ledger, runId, created }) => {
        const handler = jest.fn(() => 'unexpected');
        const outcome = await runWorkflowLedgerActivity(
          runOptions(ledger, created, runId, {
            executeAttempt: async (startFrame) => {
              const rebuilt = await ledger.rebuildRun(runId);
              if (!rebuilt) throw new Error('Expected the started workflow.');
              const [attempt] = rebuilt.attempts;
              expect(attempt.deadlineUnixMs).toBe(attempt.startedAt + 1);
              expect(startFrame.deadlineUnixMs).toBe(attempt.deadlineUnixMs);
              return runNodeActivityAttempt({
                startFrame,
                now: () => attempt.deadlineUnixMs,
                handler,
              });
            },
          }),
        );
        expect(outcome).toMatchObject({
          disposition: 'failed',
          attempt: {
            status: AttemptStatus.FAILED,
            terminal: { type: 'deadline-exceeded' },
          },
        });
        expect(handler).not.toHaveBeenCalled();
        expect((await listReadyWork(ledger)).items).toEqual([]);
      },
      { steps: [{ ...step, timeoutMs: 1 }, TWO_STEP_DEFINITION.steps[1]] },
    );
  });

  test.each([
    { persisted: -2, delivery: -1, required: true, delivered: true },
    { persisted: -1, delivery: 0, required: true, delivered: false },
    { persisted: 0, delivery: -1, required: false, delivered: false },
    { persisted: 1, delivery: 2, required: false, delivered: false },
  ])(
    'checks cancellation at both boundaries (persistence $persisted ms, delivery $delivery ms relative to deadline)',
    async ({ persisted, delivery, required, delivered }) => {
      const step = DEFINITION.steps[0];
      if (step.kind !== 'activity')
        throw new Error('Expected an activity step.');
      let ledgerNow = 1_710_000_000_000;
      const requestId = 'timed-cancellation';
      await withLedger(
        `timed-cancel-${persisted}-${delivery}`,
        async ({ ledger, runId, created }) => {
          /** @type {import('../../src/core/runtime/workflow-ledger-run.js').WorkflowLedgerActiveCancellationPort | undefined} */
          let port;
          const outcome = await runWorkflowLedgerActivity(
            runOptions(ledger, created, runId, {
              ownerCancellation: OWNER_CANCELLATION,
              registerActiveWorkflowCancellationPort: (candidate) => {
                port = candidate;
              },
              executeAttempt: async (
                /** @type {ActivityStartFrame} */ start,
                /** @type {{signal: AbortSignal}} */ { signal },
              ) => {
                const deadline = start.deadlineUnixMs;
                ledgerNow = deadline + persisted;
                const clock = jest
                  .spyOn(Date, 'now')
                  .mockReturnValue(deadline + delivery);
                try {
                  const result = await requestWorkflowLedgerRunCancellation({
                    ledger,
                    runId,
                    requestId,
                    activeCancellationPort: port,
                  });
                  expect(result).toMatchObject({
                    applied: true,
                    outcome: 'cancellation-requested',
                    cancellationDeliveryRequired: required,
                    signalDelivered: delivered,
                    run: {
                      cancellationRequest: {
                        requestId,
                        requestedAt: ledgerNow,
                      },
                    },
                  });
                  expect(signal.aborted).toBe(delivered);
                } finally {
                  clock.mockRestore();
                }
                if (signal.aborted)
                  return cancelledEvidence(start, signal.reason);
                ledgerNow = Math.max(ledgerNow, deadline);
                return runNodeActivityAttempt({
                  startFrame: start,
                  now: () => ledgerNow,
                  handler: () => 'unexpected',
                });
              },
            }),
          );
          expect(outcome).toMatchObject({
            disposition: delivered ? 'cancelled' : 'failed',
            run: {
              status: delivered ? RunStatus.CANCELLED : RunStatus.FAILED,
              cancellationRequest: { requestId },
            },
            attempt: {
              terminal: { type: delivered ? 'cancelled' : 'deadline-exceeded' },
            },
          });
          await expect(
            requestWorkflowLedgerRunCancellation({
              ledger,
              runId,
              requestId,
              ...OWNER_CANCELLATION,
            }),
          ).resolves.toMatchObject({
            applied: false,
            outcome: 'cancellation-requested',
            cancellationDeliveryRequired: false,
            signalDelivered: false,
          });
        },
        { steps: [{ ...step, timeoutMs: 500 }] },
        () => ledgerNow,
      );
    },
  );

  test('blocks an unsupported deadline claim without a budget or transcript', async () => {
    await withLedger(
      'deadline-exceeded-unsupported',
      async ({ ledger, runId, created }) => {
        const outcome = await runWorkflowLedgerActivity(
          runOptions(ledger, created, runId, {
            executeAttempt: async () =>
              /** @type {any} */ ({ status: 'deadline-exceeded' }),
          }),
        );

        expect(outcome).toMatchObject({
          disposition: 'blocked',
          run: { status: RunStatus.BLOCKED },
          workflowCursor: {
            disposition: WorkflowCursorDisposition.ACTIVITY_UNCERTAIN,
          },
          invocation: { status: InvocationStatus.UNCERTAIN },
          attempt: { status: AttemptStatus.ABANDONED },
        });
      },
    );
  });
});

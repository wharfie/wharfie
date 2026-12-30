/* eslint-env jest */
/* eslint-disable jsdoc/require-jsdoc */

import { describe, expect, test } from '@jest/globals';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getAdapterMatrix } from '../helpers/db-adapters.js';
import {
  AttemptStatus,
  ExecutionLedgerConflictError,
  ExecutionLedgerTransitionConflictError,
  InvocationStatus,
  RunStatus,
  WorkflowSignalWaitStatus,
  WorkflowTimerStatus,
  createExecutionLedger,
} from '../../src/core/lib/db/tables/execution-ledger.js';
import { createLocalExecutionPayloadStore } from '../../src/core/lib/payload-store/local.js';
import { createWorkflowRunId } from '../../src/core/lib/ledger/workflow-execution-contract.js';
import { runNodeActivityAttempt } from '../../src/core/runtime/activity-attempt.js';
import { ActivityProtocolTranscriptValidator } from '../../src/core/runtime/activity-protocol.js';

const APP_ID = 'workflow-cancellation-app';
const REVISION_ID = `wrv1_${createHash('sha256')
  .update('workflow-cancellation-revision')
  .digest('base64url')}`;
const WORKFLOW_ID = 'cancellable-pipeline';
const BASE_TIME = 1_701_000_000_000;
const ACTOR = Object.freeze({ kind: 'operator', id: 'cancellation-test' });
const CANCELLATION_REASON = Object.freeze({
  code: 'operator-requested-cancellation',
  name: 'WorkflowCancellationError',
  message: 'The operator cancelled this workflow.',
  details: { source: 'workflow-cancellation-test' },
});
const FIRST_STEP = Object.freeze({
  id: 'produce',
  kind: 'activity',
  activity: 'produce',
  input: { kind: 'workflow-input' },
});
const SECOND_STEP = Object.freeze({
  id: 'consume',
  kind: 'activity',
  activity: 'consume',
  input: { kind: 'step-output', step: 'produce' },
});

/** @typedef {ReturnType<typeof createExecutionLedger>} Ledger */

/** @param {Record<string, any>} cursor */
function cursorGuard(cursor) {
  return {
    version: cursor.version,
    continuationId: cursor.continuationId,
    stepId: cursor.stepId,
    stepIndex: cursor.stepIndex,
  };
}

/**
 * @param {Record<string, any>} start
 * @param {any} result
 * @param {Record<string, any>} [cancellationReason]
 */
function completedEvidence(start, result, cancellationReason = undefined) {
  const transcript = new ActivityProtocolTranscriptValidator();
  const acceptedStart = transcript.acceptHostFrame(start);
  const frames = [acceptedStart];
  if (cancellationReason) {
    frames.push(
      transcript.acceptHostFrame({
        protocol: 'wharfie.activity',
        protocolVersion: 1,
        type: 'cancel',
        attemptId: acceptedStart.attemptId,
        reason: cancellationReason,
      }),
    );
  }
  const terminal = transcript.acceptComponentFrame({
    protocol: 'wharfie.activity',
    protocolVersion: 1,
    type: 'completed',
    attemptId: acceptedStart.attemptId,
    sequence: 1,
    result,
  });
  frames.push(terminal);
  return {
    status: terminal.type,
    start: acceptedStart,
    terminal,
    frames,
    transcript: transcript.snapshot(),
  };
}

/** @param {Record<string, any>} start @param {Record<string, any>} reason */
function cancelledEvidence(start, reason) {
  const transcript = new ActivityProtocolTranscriptValidator();
  const acceptedStart = transcript.acceptHostFrame(start);
  const cancel = transcript.acceptHostFrame({
    protocol: 'wharfie.activity',
    protocolVersion: 1,
    type: 'cancel',
    attemptId: acceptedStart.attemptId,
    reason,
  });
  const terminal = transcript.acceptComponentFrame({
    protocol: 'wharfie.activity',
    protocolVersion: 1,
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

/** @param {Record<string, any>} start @param {Record<string, any>} reason */
function protocolFailedAfterCancelEvidence(start, reason) {
  const transcript = new ActivityProtocolTranscriptValidator();
  const acceptedStart = transcript.acceptHostFrame(start);
  const cancel = transcript.acceptHostFrame({
    protocol: 'wharfie.activity',
    protocolVersion: 1,
    type: 'cancel',
    attemptId: acceptedStart.attemptId,
    reason,
  });
  const terminal = transcript.acceptComponentFrame({
    protocol: 'wharfie.activity',
    protocolVersion: 1,
    type: 'protocol-failed',
    attemptId: acceptedStart.attemptId,
    sequence: 1,
    error: {
      code: 'protocol-failed-after-cancel',
      name: 'ProtocolFailure',
      message: 'The component outcome is ambiguous after cancellation.',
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

/**
 * @param {ReturnType<typeof getAdapterMatrix>[number]} adapter
 * @param {string} label
 */
async function createHarness(adapter, label) {
  const { db, cleanup: cleanupDb } = await adapter.create();
  const payloadRoot = mkdtempSync(
    join(tmpdir(), `wharfie-workflow-cancellation-${adapter.name}-`),
  );
  const payloadStore = createLocalExecutionPayloadStore({
    path: payloadRoot,
    storeId: `workflow-cancel-${createHash('sha256')
      .update(`${adapter.name}:${label}`)
      .digest('hex')
      .slice(0, 16)}`,
  });
  return {
    ledger: createExecutionLedger({
      db,
      tableName: `workflow-cancellation-${label}`,
      payloadStore,
    }),
    async cleanup() {
      try {
        await cleanupDb();
      } finally {
        rmSync(payloadRoot, { recursive: true, force: true });
      }
    },
  };
}

/**
 * @param {Ledger} ledger
 * @param {string} label
 * @param {Record<string, any>[]} [steps]
 */
async function createWorkflow(
  ledger,
  label,
  steps = [FIRST_STEP, SECOND_STEP],
) {
  const runId = createWorkflowRunId({
    appId: APP_ID,
    idempotencyKey: label,
  });
  const created = await ledger.createWorkflowRun({
    runId,
    appId: APP_ID,
    revisionId: REVISION_ID,
    workflowId: WORKFLOW_ID,
    definition: { steps },
    input: { scenario: label },
    callerMetadata: { source: 'workflow-cancellation-test' },
    transitionId: `${label}-create`,
    actor: ACTOR,
    observedAt: BASE_TIME,
  });
  return { runId, created };
}

/**
 * @param {Ledger} ledger
 * @param {string} runId
 * @param {Record<string, any>} current
 * @param {string} label
 * @param {number} observedAt
 */
async function claimWorkflow(ledger, runId, current, label, observedAt) {
  return await ledger.claimWorkflowActivity({
    runId,
    invocationId: current.invocation.invocationId,
    cursor: cursorGuard(current.workflowCursor),
    fencingToken: `${label}-fence`,
    expectedGeneration: current.invocation.generation,
    expectedVersion: current.run.version,
    transitionId: `${label}-claim`,
    actor: ACTOR,
    observedAt,
  });
}

/**
 * @param {Ledger} ledger
 * @param {string} runId
 * @param {Record<string, any>} claimed
 * @param {string} label
 * @param {number} observedAt
 */
async function startWorkflow(ledger, runId, claimed, label, observedAt) {
  return await ledger.markWorkflowActivityStarted({
    runId,
    invocationId: claimed.invocation.invocationId,
    cursor: cursorGuard(claimed.workflowCursor),
    attemptId: claimed.attempt.attemptId,
    fencingToken: claimed.attempt.fencingToken,
    generation: claimed.attempt.generation,
    coordinatorEpoch: claimed.attempt.coordinatorEpoch,
    expectedVersion: claimed.run.version,
    transitionId: `${label}-start`,
    actor: ACTOR,
    observedAt,
  });
}

/**
 * @param {string} runId
 * @param {Record<string, any>} current
 * @param {string} transitionId
 * @param {number} observedAt
 */
function cancellationRequest(runId, current, transitionId, observedAt) {
  return {
    runId,
    invocationId: current.invocation.invocationId,
    cursor: cursorGuard(current.workflowCursor),
    expectedVersion: current.run.version,
    expectedGeneration: current.invocation.generation,
    transitionId,
    requestId: `${transitionId}-request`,
    reason: CANCELLATION_REASON,
    actor: ACTOR,
    observedAt,
    ...(current.attempt
      ? {
          attemptId: current.attempt.attemptId,
          fencingToken: current.attempt.fencingToken,
          coordinatorEpoch: current.attempt.coordinatorEpoch,
        }
      : {}),
  };
}

/**
 * @param {string} runId
 * @param {Record<string, any>} current
 * @param {string} transitionId
 * @param {Record<string, any>} evidence
 * @param {number} observedAt
 */
function terminalRequest(runId, current, transitionId, evidence, observedAt) {
  return {
    runId,
    invocationId: current.invocation.invocationId,
    cursor: cursorGuard(current.workflowCursor),
    attemptId: current.attempt.attemptId,
    fencingToken: current.attempt.fencingToken,
    generation: current.attempt.generation,
    coordinatorEpoch: current.attempt.coordinatorEpoch,
    expectedVersion: current.run.version,
    transitionId,
    evidence,
    actor: ACTOR,
    observedAt,
  };
}

/**
 * @param {Ledger} ledger
 * @param {string} runId
 * @param {Record<string, any>} current
 * @param {string} label
 * @param {number} observedAt
 */
async function markUncertain(ledger, runId, current, label, observedAt) {
  return await ledger.markWorkflowActivityAttemptUncertain({
    runId,
    invocationId: current.invocation.invocationId,
    cursor: cursorGuard(current.workflowCursor),
    attemptId: current.attempt.attemptId,
    fencingToken: current.attempt.fencingToken,
    generation: current.attempt.generation,
    coordinatorEpoch: current.attempt.coordinatorEpoch,
    expectedVersion: current.run.version,
    transitionId: `${label}-uncertain`,
    reason: { code: 'runner-outcome-lost', label },
    actor: ACTOR,
    observedAt,
  });
}

/**
 * @param {Ledger} ledger
 * @param {string} runId
 * @param {Record<string, any>} started
 * @param {Record<string, any>} uncertain
 * @param {string} label
 * @param {Record<string, any>} evidence
 * @param {number} observedAt
 */
async function reconciliationRequest(
  ledger,
  runId,
  started,
  uncertain,
  label,
  evidence,
  observedAt,
) {
  const uncertaintyEvent = (await ledger.getEvents(runId)).find(
    (/** @type {Record<string, any>} */ { type }) =>
      type === 'workflow-activity-became-uncertain',
  );
  if (!uncertaintyEvent)
    throw new Error('Expected workflow uncertainty event.');
  return {
    runId,
    invocationId: uncertain.invocation.invocationId,
    cursor: cursorGuard(uncertain.workflowCursor),
    attemptId: started.attempt.attemptId,
    fencingToken: started.attempt.fencingToken,
    generation: started.attempt.generation,
    coordinatorEpoch: started.attempt.coordinatorEpoch,
    expectedVersion: uncertain.run.version,
    uncertaintyEventId: uncertaintyEvent.event_id,
    uncertaintySequence: uncertaintyEvent.sequence,
    transitionId: `${label}-reconcile`,
    reconciliationId: `${label}-decision`,
    reason: { code: 'verified-transcript-recovered', label },
    evidence,
    actor: ACTOR,
    observedAt,
  };
}

for (const adapter of getAdapterMatrix()) {
  describe(`${adapter.name} workflow cancellation`, () => {
    test.each(['runnable', 'claimed'])(
      'terminalizes %s work atomically and replays the first request',
      async (phase) => {
        const label = `${adapter.name}-${phase}`;
        const harness = await createHarness(adapter, label);
        try {
          const { ledger } = harness;
          const { runId, created } = await createWorkflow(ledger, label);
          const current =
            phase === 'claimed'
              ? await claimWorkflow(
                  ledger,
                  runId,
                  created,
                  label,
                  BASE_TIME + 1,
                )
              : created;
          const request = cancellationRequest(
            runId,
            current,
            `${label}-cancel`,
            BASE_TIME + 2,
          );
          const cancelled =
            await ledger.requestWorkflowRunCancellation(request);
          const replayed = await ledger.requestWorkflowRunCancellation(request);

          expect(cancelled).toMatchObject({
            applied: true,
            outcome: 'cancellation-requested',
            cancellationDeliveryRequired: false,
            run: { status: RunStatus.CANCELLED },
            workflowCursor: { disposition: 'CANCELLED' },
            invocation: { status: InvocationStatus.CANCELLED },
          });
          if (phase === 'claimed') {
            expect(cancelled.attempt).toMatchObject({
              status: AttemptStatus.CANCELLED,
              cancellationRequest: { requestId: request.requestId },
            });
          }
          expect(replayed).toMatchObject({
            applied: false,
            receipt: cancelled.receipt,
            cancellationDeliveryRequired: false,
            workflowCursor: cancelled.workflowCursor,
          });
          expect(
            (
              await ledger.listReadyWork({
                appId: APP_ID,
                revisionId: REVISION_ID,
                observedAt: Number.MAX_SAFE_INTEGER,
              })
            ).items,
          ).toEqual([]);

          await expect(
            ledger.requestWorkflowRunCancellation({
              ...request,
              reason: { ...CANCELLATION_REASON, message: 'changed' },
            }),
          ).rejects.toBeInstanceOf(ExecutionLedgerTransitionConflictError);
          await expect(ledger.rebuildRun(runId)).resolves.toMatchObject({
            events: expect.arrayContaining([
              expect.objectContaining({
                type: 'workflow-cancellation-requested',
              }),
            ]),
          });
        } finally {
          await harness.cleanup();
        }
      },
    );

    test('records started intent once, rejects stale start, and commits an exact cancelled terminal', async () => {
      const label = `${adapter.name}-started-cancelled`;
      const harness = await createHarness(adapter, label);
      try {
        const { ledger } = harness;
        const { runId, created } = await createWorkflow(ledger, label);
        const claimed = await claimWorkflow(
          ledger,
          runId,
          created,
          label,
          BASE_TIME + 1,
        );
        const started = await startWorkflow(
          ledger,
          runId,
          claimed,
          label,
          BASE_TIME + 2,
        );
        const request = cancellationRequest(
          runId,
          started,
          `${label}-cancel`,
          BASE_TIME + 3,
        );
        const intent = await ledger.requestWorkflowRunCancellation(request);
        const replay = await ledger.requestWorkflowRunCancellation(request);

        expect(intent).toMatchObject({
          applied: true,
          cancellationDeliveryRequired: true,
          run: {
            status: RunStatus.RUNNING,
            cancellationRequest: { requestId: request.requestId },
          },
          workflowCursor: { disposition: 'ACTIVITY_RUNNING' },
          invocation: {
            status: InvocationStatus.RUNNING,
            cancellationRequest: { requestId: request.requestId },
          },
          attempt: {
            status: AttemptStatus.STARTED,
            cancellationRequest: { requestId: request.requestId },
          },
        });
        expect(replay).toMatchObject({
          applied: false,
          cancellationDeliveryRequired: false,
          receipt: intent.receipt,
        });
        await expect(
          ledger.markWorkflowActivityStarted({
            runId,
            invocationId: claimed.invocation.invocationId,
            cursor: cursorGuard(claimed.workflowCursor),
            attemptId: claimed.attempt.attemptId,
            fencingToken: claimed.attempt.fencingToken,
            generation: claimed.attempt.generation,
            coordinatorEpoch: claimed.attempt.coordinatorEpoch,
            expectedVersion: claimed.run.version,
            transitionId: `${label}-stale-start`,
            actor: ACTOR,
            observedAt: BASE_TIME + 4,
          }),
        ).rejects.toBeInstanceOf(ExecutionLedgerConflictError);
        await expect(
          ledger.commitVerifiedWorkflowActivityTerminal(
            terminalRequest(
              runId,
              intent,
              `${label}-ambiguous-terminal`,
              protocolFailedAfterCancelEvidence(
                started.startFrame,
                CANCELLATION_REASON,
              ),
              BASE_TIME + 4,
            ),
          ),
        ).rejects.toThrow(/does not prove that the begun handler stopped/i);

        const terminalRequestValue = terminalRequest(
          runId,
          intent,
          `${label}-terminal`,
          cancelledEvidence(started.startFrame, CANCELLATION_REASON),
          BASE_TIME + 4,
        );
        const terminal =
          await ledger.commitVerifiedWorkflowActivityTerminal(
            terminalRequestValue,
          );
        const terminalReplay =
          await ledger.commitVerifiedWorkflowActivityTerminal(
            terminalRequestValue,
          );
        expect(terminal).toMatchObject({
          applied: true,
          run: { status: RunStatus.CANCELLED },
          workflowCursor: { disposition: 'CANCELLED' },
          invocation: { status: InvocationStatus.CANCELLED },
          attempt: { status: AttemptStatus.CANCELLED },
        });
        expect(terminalReplay).toMatchObject({
          applied: false,
          receipt: terminal.receipt,
        });
        expect((await ledger.getEvents(runId)).at(-1)).toMatchObject({
          type: 'workflow-activity-cancelled',
        });
      } finally {
        await harness.cleanup();
      }
    });

    test.each(['before', 'at'])(
      'enforces cancellation precedence for a request %s the deadline',
      async (when) => {
        const label = `${adapter.name}-cancel-${when}-deadline`;
        const harness = await createHarness(adapter, label);
        try {
          const { ledger } = harness;
          const { runId, created } = await createWorkflow(ledger, label, [
            { ...FIRST_STEP, timeoutMs: 50 },
            SECOND_STEP,
          ]);
          const claimed = await claimWorkflow(
            ledger,
            runId,
            created,
            label,
            BASE_TIME + 1,
          );
          const started = await startWorkflow(
            ledger,
            runId,
            claimed,
            label,
            BASE_TIME + 2,
          );
          const deadline = started.startFrame.deadlineUnixMs;
          const cancelInput = cancellationRequest(
            runId,
            started,
            `${label}-cancel`,
            when === 'before' ? deadline - 1 : deadline,
          );
          const intent =
            await ledger.requestWorkflowRunCancellation(cancelInput);
          expect(intent).toMatchObject({
            applied: true,
            outcome: 'cancellation-requested',
            cancellationDeliveryRequired: when === 'before',
          });
          await expect(
            ledger.requestWorkflowRunCancellation(cancelInput),
          ).resolves.toMatchObject({
            applied: false,
            outcome: 'cancellation-requested',
            cancellationDeliveryRequired: false,
          });
          const cancel = cancelledEvidence(
            started.startFrame,
            CANCELLATION_REASON,
          );
          const expired = await runNodeActivityAttempt({
            startFrame: started.startFrame,
            now: () => deadline,
            handler: () => null,
          });
          const commit = (/** @type {Record<string, any>} */ evidence) =>
            ledger.commitVerifiedWorkflowActivityTerminal(
              terminalRequest(
                runId,
                intent,
                `${label}-end`,
                evidence,
                deadline + 10,
              ),
            );
          if (when === 'before') {
            await expect(
              commit({
                ...expired,
                frames: [expired.start, cancel.frames[1], expired.terminal],
                transcript: { ...expired.transcript, cancelRequested: true },
              }),
            ).rejects.toThrow(/cannot replace host cancellation/i);
            await expect(commit(cancel)).resolves.toMatchObject({
              run: { status: RunStatus.CANCELLED },
            });
          } else {
            await expect(commit(cancel)).rejects.toThrow(
              /at or after the deadline/i,
            );
            await expect(commit(expired)).resolves.toMatchObject({
              run: { status: RunStatus.FAILED },
              invocation: { terminal: { type: 'deadline-exceeded' } },
            });
          }
          expect((await ledger.rebuildRun(runId))?.invocations).toHaveLength(1);
        } finally {
          await harness.cleanup();
        }
      },
    );

    test('refuses an overflowing deadline before the durable start', async () => {
      const label = `${adapter.name}-deadline-overflow`;
      const harness = await createHarness(adapter, label);
      try {
        const { ledger } = harness;
        const { runId, created } = await createWorkflow(ledger, label, [
          { ...FIRST_STEP, timeoutMs: 10 },
        ]);
        const claimed = await claimWorkflow(
          ledger,
          runId,
          created,
          label,
          BASE_TIME + 1,
        );
        await expect(
          startWorkflow(ledger, runId, claimed, label, Number.MAX_SAFE_INTEGER),
        ).rejects.toThrow(/deadline exceeds a safe integer/i);
        expect((await ledger.rebuildRun(runId))?.attempts).toEqual([
          claimed.attempt,
        ]);
      } finally {
        await harness.cleanup();
      }
    });

    test('reserves bounded uncertainty closure before accepting started cancellation', async () => {
      const label = `${adapter.name}-started-closure-reserve`;
      const harness = await createHarness(adapter, label);
      try {
        const { ledger } = harness;
        const { runId, created } = await createWorkflow(ledger, label);
        const claimed = await claimWorkflow(
          ledger,
          runId,
          created,
          label,
          BASE_TIME + 1,
        );
        const started = await startWorkflow(
          ledger,
          runId,
          claimed,
          label,
          BASE_TIME + 2,
        );
        const before = await ledger.rebuildRun(runId);
        const oversizedCancellation = /** @type {Record<string, any>} */ (
          cancellationRequest(runId, started, `${label}-cancel`, BASE_TIME + 3)
        );
        oversizedCancellation.reason = {
          ...CANCELLATION_REASON,
          message: 'x'.repeat(48 * 1024),
        };

        await expect(
          ledger.requestWorkflowRunCancellation(oversizedCancellation),
        ).rejects.toThrow(/closure reserve|maximum encoded size/i);
        await expect(ledger.rebuildRun(runId)).resolves.toEqual(before);

        await expect(
          ledger.markWorkflowActivityAttemptUncertain({
            runId,
            invocationId: started.invocation.invocationId,
            cursor: cursorGuard(started.workflowCursor),
            attemptId: started.attempt.attemptId,
            fencingToken: started.attempt.fencingToken,
            generation: started.attempt.generation,
            coordinatorEpoch: started.attempt.coordinatorEpoch,
            expectedVersion: started.run.version,
            transitionId: `${label}-uncertain`,
            reason: { message: 'x'.repeat(33 * 1024) },
            actor: ACTOR,
            observedAt: BASE_TIME + 3,
          }),
        ).rejects.toThrow(/must not exceed 32768 bytes/i);
        await expect(ledger.rebuildRun(runId)).resolves.toEqual(before);
      } finally {
        await harness.cleanup();
      }
    });

    test.each([
      { label: 'nonfinal', steps: [FIRST_STEP, SECOND_STEP] },
      {
        label: 'overflow',
        steps: [
          FIRST_STEP,
          { id: 'later', kind: 'timer', delayMs: Number.MAX_SAFE_INTEGER },
        ],
      },
      { label: 'final', steps: [FIRST_STEP] },
    ])(
      'lets a completed $label activity win physically without continuing a cancelled run',
      async ({ label: path, steps }) => {
        const label = `${adapter.name}-completed-${path}`;
        const harness = await createHarness(adapter, label);
        try {
          const { ledger } = harness;
          const { runId, created } = await createWorkflow(ledger, label, steps);
          const claimed = await claimWorkflow(
            ledger,
            runId,
            created,
            label,
            BASE_TIME + 1,
          );
          const started = await startWorkflow(
            ledger,
            runId,
            claimed,
            label,
            BASE_TIME + 2,
          );
          const intent = await ledger.requestWorkflowRunCancellation(
            cancellationRequest(
              runId,
              started,
              `${label}-cancel`,
              BASE_TIME + 3,
            ),
          );
          const completed = await ledger.commitVerifiedWorkflowActivityTerminal(
            terminalRequest(
              runId,
              intent,
              `${label}-terminal`,
              completedEvidence(
                started.startFrame,
                { completed: path },
                CANCELLATION_REASON,
              ),
              BASE_TIME + 4,
            ),
          );

          expect(completed.invocation.status).toBe(InvocationStatus.COMPLETED);
          expect(completed.attempt.status).toBe(AttemptStatus.COMPLETED);
          if (path !== 'final') {
            expect(completed).toMatchObject({
              run: { status: RunStatus.CANCELLED },
              workflowCursor: { disposition: 'CANCELLED', outputs: [] },
            });
            expect(completed).not.toHaveProperty('outputRef');
            expect(completed).not.toHaveProperty('nextInvocation');
            expect(completed).not.toHaveProperty('nextTimer');
            const rebuilt = await ledger.rebuildRun(runId);
            expect(rebuilt?.invocations).toHaveLength(1);
            expect(rebuilt?.timers).toEqual([]);
          } else {
            expect(completed).toMatchObject({
              run: { status: RunStatus.COMPLETED },
              workflowCursor: { disposition: 'COMPLETED' },
              outputRef: expect.any(Object),
            });
          }
        } finally {
          await harness.cleanup();
        }
      },
    );

    test('retains cancellation intent across uncertainty without retroactively authorizing the abandoned attempt', async () => {
      const label = `${adapter.name}-uncertain-then-cancel`;
      const harness = await createHarness(adapter, label);
      try {
        const { ledger } = harness;
        const { runId, created } = await createWorkflow(ledger, label);
        const claimed = await claimWorkflow(
          ledger,
          runId,
          created,
          label,
          BASE_TIME + 1,
        );
        const started = await startWorkflow(
          ledger,
          runId,
          claimed,
          label,
          BASE_TIME + 2,
        );
        const uncertain = await markUncertain(
          ledger,
          runId,
          started,
          label,
          BASE_TIME + 3,
        );
        const intent = await ledger.requestWorkflowRunCancellation(
          cancellationRequest(
            runId,
            uncertain,
            `${label}-cancel`,
            BASE_TIME + 4,
          ),
        );
        expect(intent).toMatchObject({
          cancellationDeliveryRequired: false,
          run: { status: RunStatus.BLOCKED },
          workflowCursor: { disposition: 'ACTIVITY_UNCERTAIN' },
          invocation: { status: InvocationStatus.UNCERTAIN },
          attempt: { status: AttemptStatus.ABANDONED },
        });
        expect(intent.attempt).not.toHaveProperty('cancellationRequest');

        const cancelledRequest = await reconciliationRequest(
          ledger,
          runId,
          started,
          intent,
          `${label}-cancelled`,
          cancelledEvidence(started.startFrame, CANCELLATION_REASON),
          BASE_TIME + 5,
        );
        await expect(
          ledger.reconcileUncertainWorkflowActivityAttempt(cancelledRequest),
        ).rejects.toThrow(
          /workflow cancellation authority is not implemented/i,
        );

        const completedRequest = await reconciliationRequest(
          ledger,
          runId,
          started,
          intent,
          `${label}-completed`,
          // Even an output too large for the next request is suppressed.
          completedEvidence(started.startFrame, '\u0000'.repeat(162 * 1024)),
          BASE_TIME + 5,
        );
        const reconciled =
          await ledger.reconcileUncertainWorkflowActivityAttempt(
            completedRequest,
          );
        expect(reconciled).toMatchObject({
          run: { status: RunStatus.CANCELLED },
          workflowCursor: { disposition: 'CANCELLED', outputs: [] },
          invocation: { status: InvocationStatus.COMPLETED },
          attempt: { status: AttemptStatus.ABANDONED },
        });
        expect(reconciled).not.toHaveProperty('outputRef');
        expect(reconciled).not.toHaveProperty('nextInvocation');
        await expect(
          ledger.reconcileUncertainWorkflowActivityAttempt(completedRequest),
        ).resolves.toEqual({ ...reconciled, applied: false });
      } finally {
        await harness.cleanup();
      }
    }, 30_000);

    test('authorizes cancelled reconciliation only when intent preceded uncertainty', async () => {
      const label = `${adapter.name}-cancel-then-uncertain`;
      const harness = await createHarness(adapter, label);
      try {
        const { ledger } = harness;
        const { runId, created } = await createWorkflow(ledger, label);
        const claimed = await claimWorkflow(
          ledger,
          runId,
          created,
          label,
          BASE_TIME + 1,
        );
        const started = await startWorkflow(
          ledger,
          runId,
          claimed,
          label,
          BASE_TIME + 2,
        );
        const intent = await ledger.requestWorkflowRunCancellation(
          cancellationRequest(runId, started, `${label}-cancel`, BASE_TIME + 3),
        );
        const uncertain = await markUncertain(
          ledger,
          runId,
          intent,
          label,
          BASE_TIME + 4,
        );
        expect(uncertain.attempt).toMatchObject({
          status: AttemptStatus.ABANDONED,
          cancellationRequest: { requestId: `${label}-cancel-request` },
        });
        const request = await reconciliationRequest(
          ledger,
          runId,
          started,
          uncertain,
          label,
          cancelledEvidence(started.startFrame, CANCELLATION_REASON),
          BASE_TIME + 5,
        );
        const reconciled =
          await ledger.reconcileUncertainWorkflowActivityAttempt(request);
        expect(reconciled).toMatchObject({
          run: { status: RunStatus.CANCELLED },
          workflowCursor: { disposition: 'CANCELLED' },
          invocation: { status: InvocationStatus.CANCELLED },
          attempt: {
            status: AttemptStatus.ABANDONED,
            cancellationRequest: { requestId: `${label}-cancel-request` },
          },
        });
      } finally {
        await harness.cleanup();
      }
    });

    test('cancels the successor when success wins the prior activity race', async () => {
      const label = `${adapter.name}-success-first`;
      const harness = await createHarness(adapter, label);
      try {
        const { ledger } = harness;
        const { runId, created } = await createWorkflow(ledger, label);
        const claimed = await claimWorkflow(
          ledger,
          runId,
          created,
          label,
          BASE_TIME + 1,
        );
        const started = await startWorkflow(
          ledger,
          runId,
          claimed,
          label,
          BASE_TIME + 2,
        );
        const succeeded = await ledger.commitVerifiedWorkflowActivityTerminal(
          terminalRequest(
            runId,
            started,
            `${label}-success`,
            completedEvidence(started.startFrame, { produced: true }),
            BASE_TIME + 3,
          ),
        );
        expect(succeeded).toMatchObject({
          run: { status: RunStatus.RUNNING },
          workflowCursor: {
            disposition: 'ACTIVITY_RUNNABLE',
            stepId: SECOND_STEP.id,
          },
        });
        const cancelled = await ledger.requestWorkflowRunCancellation(
          cancellationRequest(
            runId,
            {
              run: succeeded.run,
              workflowCursor: succeeded.workflowCursor,
              invocation: succeeded.nextInvocation,
            },
            `${label}-cancel-successor`,
            BASE_TIME + 4,
          ),
        );
        expect(cancelled).toMatchObject({
          run: { status: RunStatus.CANCELLED },
          workflowCursor: {
            disposition: 'CANCELLED',
            stepId: SECOND_STEP.id,
            outputs: [expect.objectContaining({ stepId: FIRST_STEP.id })],
          },
          invocation: { status: InvocationStatus.CANCELLED },
        });
      } finally {
        await harness.cleanup();
      }
    });

    test.each(['timer', 'signal'])(
      'cancels a %s wait with exact version guards, rejects mismatched fields, and classifies transaction races',
      async (kind) => {
        const label = `${adapter.name}-wait-${kind}`;
        const harness = await createHarness(adapter, label);
        try {
          const { ledger } = harness;
          const waitStep =
            kind === 'timer'
              ? { id: 'hold', kind: 'timer', delayMs: 60_000 }
              : { id: 'hold', kind: 'signal' };
          const { runId, created } = await createWorkflow(ledger, label, [
            waitStep,
            FIRST_STEP,
          ]);
          const activationKey = kind === 'timer' ? 'timer' : 'signalWait';
          const idKey = kind === 'timer' ? 'timerId' : 'signalWaitId';
          const versionKey =
            kind === 'timer'
              ? 'expectedTimerVersion'
              : 'expectedSignalWaitVersion';
          const wrongVersionKey =
            kind === 'timer'
              ? 'expectedSignalWaitVersion'
              : 'expectedTimerVersion';
          const activation = created[activationKey];
          const request = {
            runId,
            [idKey]: activation[idKey],
            [versionKey]: activation.version,
            cursor: cursorGuard(created.workflowCursor),
            expectedVersion: created.run.version,
            transitionId: `${label}-cancel`,
            requestId: `${label}-cancel-request`,
            reason: CANCELLATION_REASON,
            actor: ACTOR,
            observedAt: BASE_TIME + 2,
          };

          await expect(
            ledger.requestWorkflowRunCancellation({
              ...request,
              [wrongVersionKey]: 1,
            }),
          ).rejects.toThrow(TypeError);
          await expect(
            ledger.requestWorkflowRunCancellation({
              ...request,
              coordinatorEpoch: 1,
            }),
          ).rejects.toThrow(TypeError);
          await expect(
            ledger.requestWorkflowRunCancellation({
              ...request,
              [versionKey]: activation.version + 1,
            }),
          ).rejects.toBeInstanceOf(ExecutionLedgerConflictError);

          const cancelled =
            await ledger.requestWorkflowRunCancellation(request);
          const replayed = await ledger.requestWorkflowRunCancellation(request);
          const competing = await ledger.requestWorkflowRunCancellation({
            ...request,
            transitionId: `${label}-cancel-competing`,
            requestId: `${label}-cancel-competing-request`,
          });
          expect(cancelled).toMatchObject({
            applied: true,
            outcome: 'cancellation-requested',
            cancellationDeliveryRequired: false,
            run: {
              status: RunStatus.CANCELLED,
              cancellationRequest: { requestId: request.requestId },
            },
            workflowCursor: { disposition: 'CANCELLED' },
            [activationKey]: {
              [idKey]: activation[idKey],
              status:
                kind === 'timer'
                  ? WorkflowTimerStatus.CANCELLED
                  : WorkflowSignalWaitStatus.CANCELLED,
            },
          });
          expect(cancelled).not.toHaveProperty('invocation');
          expect(cancelled).not.toHaveProperty('attempt');
          expect(replayed).toMatchObject({
            applied: false,
            receipt: cancelled.receipt,
            outcome: 'cancellation-requested',
            cancellationDeliveryRequired: false,
            [activationKey]: cancelled[activationKey],
          });
          expect(competing).toMatchObject({
            applied: false,
            receipt: cancelled.receipt,
            outcome: 'cancellation-requested',
            cancellationDeliveryRequired: false,
          });
          await expect(
            ledger.requestWorkflowRunCancellation({
              ...request,
              reason: { ...CANCELLATION_REASON, message: 'mutated' },
            }),
          ).rejects.toBeInstanceOf(ExecutionLedgerTransitionConflictError);
          await expect(
            ledger.requestWorkflowRunCancellation({
              ...request,
              transitionId: `${label}-cancel-same-request-mutated`,
              reason: { ...CANCELLATION_REASON, message: 'mutated' },
            }),
          ).rejects.toBeInstanceOf(ExecutionLedgerTransitionConflictError);
          expect(
            (
              await ledger.listReadyWork({
                appId: APP_ID,
                revisionId: REVISION_ID,
                observedAt: Number.MAX_SAFE_INTEGER,
              })
            ).items,
          ).toEqual([]);
        } finally {
          await harness.cleanup();
        }
      },
    );

    test.each(['timer', 'signal'])(
      'projects the current cursor activation across %s wait/activity terminal and cancellation races',
      async (kind) => {
        const label = `${adapter.name}-transitions-${kind}`;
        const harness = await createHarness(adapter, label);
        try {
          const { ledger } = harness;
          const waitStep =
            kind === 'timer'
              ? { id: 'hold', kind: 'timer', delayMs: 10 }
              : { id: 'hold', kind: 'signal' };
          const idKey = kind === 'timer' ? 'timerId' : 'signalWaitId';
          const activationKey = kind === 'timer' ? 'timer' : 'signalWait';
          const versionKey =
            kind === 'timer'
              ? 'expectedTimerVersion'
              : 'expectedSignalWaitVersion';

          // Wait -> Activity -> Completed: stale wait cancellation returns step 1 invocation.
          const waitFirst = await createWorkflow(
            ledger,
            `${label}-wait-first`,
            [
              waitStep,
              {
                id: 'work',
                kind: 'activity',
                activity: 'produce',
                input: { kind: 'workflow-input' },
              },
            ],
          );
          const advanced =
            kind === 'timer'
              ? await ledger.fireWorkflowTimer({
                  runId: waitFirst.runId,
                  timerId: waitFirst.created.timer.timerId,
                  actor: ACTOR,
                  observedAt: BASE_TIME + 20,
                })
              : await ledger.deliverWorkflowSignal({
                  appId: APP_ID,
                  runId: waitFirst.runId,
                  signalId: 'hold',
                  deliveryId: `${label}-signal-1`,
                  payload: { ok: true },
                  actor: ACTOR,
                  observedAt: BASE_TIME + 20,
                });
          const claimed1 = await claimWorkflow(
            ledger,
            waitFirst.runId,
            {
              run: advanced.run,
              workflowCursor: advanced.workflowCursor,
              invocation: advanced.nextInvocation,
            },
            `${label}-wait-first`,
            BASE_TIME + 21,
          );
          const started1 = await startWorkflow(
            ledger,
            waitFirst.runId,
            claimed1,
            `${label}-wait-first`,
            BASE_TIME + 22,
          );
          await ledger.commitVerifiedWorkflowActivityTerminal(
            terminalRequest(
              waitFirst.runId,
              started1,
              `${label}-wait-first-complete`,
              completedEvidence(started1.startFrame, { done: true }),
              BASE_TIME + 23,
            ),
          );
          const staleWaitOnTerminal =
            await ledger.requestWorkflowRunCancellation({
              runId: waitFirst.runId,
              [idKey]: waitFirst.created[activationKey][idKey],
              [versionKey]: waitFirst.created[activationKey].version,
              cursor: cursorGuard(waitFirst.created.workflowCursor),
              expectedVersion: waitFirst.created.run.version,
              transitionId: `${label}-stale-wait-terminal`,
              requestId: `${label}-stale-wait-terminal-req`,
              reason: CANCELLATION_REASON,
              actor: ACTOR,
              observedAt: BASE_TIME + 24,
            });
          expect(staleWaitOnTerminal).toMatchObject({
            applied: false,
            outcome: 'terminal-authoritative',
            cancellationDeliveryRequired: false,
            run: { status: RunStatus.COMPLETED },
            invocation: {
              invocationId: advanced.nextInvocation.invocationId,
              status: InvocationStatus.COMPLETED,
            },
          });
          expect(staleWaitOnTerminal).not.toHaveProperty('timer');
          expect(staleWaitOnTerminal).not.toHaveProperty('signalWait');

          // Activity -> Wait -> Completed: stale activity cancellation returns step 1 wait.
          const actFirstDone = await createWorkflow(
            ledger,
            `${label}-act-first-done`,
            [FIRST_STEP, waitStep],
          );
          const c2 = await claimWorkflow(
            ledger,
            actFirstDone.runId,
            actFirstDone.created,
            `${label}-act-first-done`,
            BASE_TIME + 1,
          );
          const s2 = await startWorkflow(
            ledger,
            actFirstDone.runId,
            c2,
            `${label}-act-first-done`,
            BASE_TIME + 2,
          );
          const toWaitDone =
            await ledger.commitVerifiedWorkflowActivityTerminal(
              terminalRequest(
                actFirstDone.runId,
                s2,
                `${label}-act-first-done-step0`,
                completedEvidence(s2.startFrame, { step0: true }),
                BASE_TIME + 3,
              ),
            );
          if (kind === 'timer') {
            await ledger.fireWorkflowTimer({
              runId: actFirstDone.runId,
              timerId: toWaitDone.nextTimer.timerId,
              actor: ACTOR,
              observedAt: BASE_TIME + 20,
            });
          } else {
            await ledger.deliverWorkflowSignal({
              appId: APP_ID,
              runId: actFirstDone.runId,
              signalId: 'hold',
              deliveryId: `${label}-signal-2`,
              payload: { done: true },
              actor: ACTOR,
              observedAt: BASE_TIME + 20,
            });
          }
          const staleActivityOnWaitTerminal =
            await ledger.requestWorkflowRunCancellation(
              cancellationRequest(
                actFirstDone.runId,
                actFirstDone.created,
                `${label}-stale-act-terminal`,
                BASE_TIME + 21,
              ),
            );
          expect(staleActivityOnWaitTerminal).toMatchObject({
            applied: false,
            outcome: 'terminal-authoritative',
            cancellationDeliveryRequired: false,
            run: { status: RunStatus.COMPLETED },
            [activationKey]: {
              status:
                kind === 'timer'
                  ? WorkflowTimerStatus.FIRED
                  : WorkflowSignalWaitStatus.CONSUMED,
            },
          });
          expect(staleActivityOnWaitTerminal).not.toHaveProperty('invocation');
          expect(staleActivityOnWaitTerminal).not.toHaveProperty('attempt');

          // Activity -> Wait -> Cancelled: stale activity cancellation returns retained wait cancellation without projection error or step 0 attempt.
          const actFirstCancel = await createWorkflow(
            ledger,
            `${label}-act-first-cancel`,
            [FIRST_STEP, waitStep],
          );
          const c3 = await claimWorkflow(
            ledger,
            actFirstCancel.runId,
            actFirstCancel.created,
            `${label}-act-first-cancel`,
            BASE_TIME + 1,
          );
          const s3 = await startWorkflow(
            ledger,
            actFirstCancel.runId,
            c3,
            `${label}-act-first-cancel`,
            BASE_TIME + 2,
          );
          const toWaitCancel =
            await ledger.commitVerifiedWorkflowActivityTerminal(
              terminalRequest(
                actFirstCancel.runId,
                s3,
                `${label}-act-first-cancel-step0`,
                completedEvidence(s3.startFrame, { step0: true }),
                BASE_TIME + 3,
              ),
            );
          const nextWait =
            kind === 'timer'
              ? toWaitCancel.nextTimer
              : toWaitCancel.nextSignalWait;
          const waitCancelled = await ledger.requestWorkflowRunCancellation({
            runId: actFirstCancel.runId,
            [idKey]: nextWait[idKey],
            [versionKey]: nextWait.version,
            cursor: cursorGuard(toWaitCancel.workflowCursor),
            expectedVersion: toWaitCancel.run.version,
            transitionId: `${label}-step1-wait-cancel`,
            requestId: `${label}-step1-wait-cancel-req`,
            reason: CANCELLATION_REASON,
            actor: ACTOR,
            observedAt: BASE_TIME + 4,
          });
          const staleActivityOnWaitCancel =
            await ledger.requestWorkflowRunCancellation(
              cancellationRequest(
                actFirstCancel.runId,
                s3,
                `${label}-stale-act-cancel`,
                BASE_TIME + 5,
              ),
            );
          expect(staleActivityOnWaitCancel).toMatchObject({
            applied: false,
            outcome: 'cancellation-requested',
            cancellationDeliveryRequired: false,
            receipt: waitCancelled.receipt,
            run: {
              status: RunStatus.CANCELLED,
              cancellationRequest: {
                requestId: `${label}-step1-wait-cancel-req`,
              },
            },
            [activationKey]: waitCancelled[activationKey],
          });
          expect(staleActivityOnWaitCancel).not.toHaveProperty('invocation');
          expect(staleActivityOnWaitCancel).not.toHaveProperty('attempt');

          // Activity cancellation rejects wait version fields.
          await expect(
            ledger.requestWorkflowRunCancellation({
              ...cancellationRequest(
                actFirstCancel.runId,
                actFirstCancel.created,
                `${label}-mixed-wait-version`,
                BASE_TIME + 6,
              ),
              [versionKey]: 1,
            }),
          ).rejects.toThrow(TypeError);
        } finally {
          await harness.cleanup();
        }
      },
      20_000,
    );

    test('reclassifies a wait cancellation transaction race when a terminal timer fire wins first', async () => {
      const label = `${adapter.name}-wait-append-race`;
      const { db, cleanup: cleanupDb } = await adapter.create();
      const payloadRoot = mkdtempSync(
        join(tmpdir(), `wharfie-workflow-cancellation-race-${adapter.name}-`),
      );
      const payloadStore = createLocalExecutionPayloadStore({
        path: payloadRoot,
        storeId: `workflow-cancel-race-${createHash('sha256')
          .update(`${adapter.name}:${label}`)
          .digest('hex')
          .slice(0, 12)}`,
      });
      const tableName = `workflow-cancellation-${label}`;
      try {
        const directLedger = createExecutionLedger({
          db,
          tableName,
          payloadStore,
        });
        const { runId, created } = await createWorkflow(directLedger, label, [
          { id: 'hold', kind: 'timer', delayMs: 10 },
        ]);
        let injectWinner = true;
        const racingLedger = createExecutionLedger({
          db: {
            ...db,
            async transactionWrite(params) {
              if (injectWinner) {
                injectWinner = false;
                await directLedger.fireWorkflowTimer({
                  runId,
                  timerId: created.timer.timerId,
                  actor: ACTOR,
                  observedAt: BASE_TIME + 20,
                });
              }
              return await db.transactionWrite(params);
            },
          },
          tableName,
          payloadStore,
        });
        const result = await racingLedger.requestWorkflowRunCancellation({
          runId,
          timerId: created.timer.timerId,
          expectedTimerVersion: created.timer.version,
          cursor: cursorGuard(created.workflowCursor),
          expectedVersion: created.run.version,
          transitionId: `${label}-losing-cancel`,
          requestId: `${label}-losing-cancel-req`,
          reason: CANCELLATION_REASON,
          actor: ACTOR,
          observedAt: BASE_TIME + 21,
        });
        expect(result).toMatchObject({
          applied: false,
          outcome: 'terminal-authoritative',
          cancellationDeliveryRequired: false,
          run: { status: RunStatus.COMPLETED },
          timer: {
            timerId: created.timer.timerId,
            status: WorkflowTimerStatus.FIRED,
          },
        });
      } finally {
        try {
          await cleanupDb();
        } finally {
          rmSync(payloadRoot, { recursive: true, force: true });
        }
      }
    });
  });
}

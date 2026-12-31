/* eslint-env jest */
/* eslint-disable jsdoc/require-jsdoc */

import { describe, expect, test } from '@jest/globals';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { mkdtempSync, promises as fsp, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getAdapterMatrix } from '../helpers/db-adapters.js';
import { createCoordinatorAuthority } from '../../src/core/lib/db/tables/coordinator-authority.js';
import { inspectLocalApplicationQuiescence } from '../../src/core/runtime/services/local-application-quiescence.js';
import {
  AttemptStatus,
  ExecutionLedgerConflictError,
  ExecutionLedgerProjectionError,
  ExecutionLedgerTransitionConflictError,
  InvocationStatus,
  RunStatus,
  createExecutionLedger,
} from '../../src/core/lib/db/tables/execution-ledger.js';
import { createLocalExecutionPayloadStore } from '../../src/core/lib/payload-store/local.js';
import {
  ExecutionLedgerReadyWorkKind,
  createExecutionLedgerReadyWorkScope,
  getExecutionLedgerReadyWorkSortKey,
} from '../../src/core/lib/ledger/ready-work.js';
import {
  WORKFLOW_ACTIVITY_REQUEST_PAYLOAD_SCHEMA,
  WORKFLOW_OUTPUT_PAYLOAD_SCHEMA,
  createWorkflowRunId,
} from '../../src/core/lib/ledger/workflow-execution-contract.js';
import { runNodeActivityAttempt } from '../../src/core/runtime/activity-attempt.js';
import { requestWorkflowLedgerRunCancellation } from '../../src/core/runtime/workflow-ledger-run.js';
import { deliverWorkflowLedgerSignal } from '../../src/core/runtime/workflow-ledger-continuation.js';
import {
  ACTIVITY_PROTOCOL_MAX_ENCODED_FRAME_BYTES,
  ActivityProtocolTranscriptValidator,
} from '../../src/core/runtime/activity-protocol.js';
import { createExecutionLedgerOperatorView } from '../../src/core/runtime/operator/execution-ledger-view.js';
import { projectExecutionLedgerRunOutput } from '../../src/core/runtime/operator/execution-ledger-run-output-command.js';
import { createCanonicalJsonSha256Id } from '../../src/core/runtime/content-id.js';
import { EXECUTION_LEDGER_SCHEMA_VERSION } from '../../src/core/lib/ledger/execution-ledger-contract.js';
import {
  getAttemptProjectionSortKey,
  getEventSortKey,
  getTransitionSortKey,
} from '../../src/core/lib/ledger/record-key.js';

const APP_ID = 'workflow-resilience-app';
const REVISION_ID = `wrv1_${createHash('sha256')
  .update('workflow-resilience-revision')
  .digest('base64url')}`;
const WORKFLOW_ID = 'resilient-workflow';
const FIRST_STEP_ID = 'first';
const SECOND_STEP_ID = 'second';
const FIRST_ACTIVITY_ID = 'first-activity';
const SECOND_ACTIVITY_ID = 'second-activity';
const BASE_OBSERVED_AT = 1_700_100_000_000;
const ACTOR = Object.freeze({ kind: 'worker', id: 'workflow-resilience-test' });

const TWO_ACTIVITY_DEFINITION = Object.freeze({
  steps: [
    {
      id: FIRST_STEP_ID,
      kind: 'activity',
      activity: FIRST_ACTIVITY_ID,
      input: { kind: 'workflow-input' },
    },
    {
      id: SECOND_STEP_ID,
      kind: 'activity',
      activity: SECOND_ACTIVITY_ID,
      input: { kind: 'step-output', step: FIRST_STEP_ID },
    },
  ],
});

const ONE_ACTIVITY_DEFINITION = Object.freeze({
  steps: [TWO_ACTIVITY_DEFINITION.steps[0]],
});

/**
 * @param {Record<string, any>} cursor - Persisted workflow cursor.
 * @returns {{version: number, continuationId: string, stepId: string, stepIndex: number}} Exact public CAS guard.
 */
function cursorGuard(cursor) {
  return {
    version: cursor.version,
    continuationId: cursor.continuationId,
    stepId: cursor.stepId,
    stepIndex: cursor.stepIndex,
  };
}

/**
 * @param {Readonly<Record<string, any>>} start - Exact durable start frame.
 * @param {any} result - JSON workflow output.
 * @returns {Record<string, any>} Complete verified Activity Protocol evidence.
 */
function completedEvidence(start, result) {
  const transcript = new ActivityProtocolTranscriptValidator();
  const acceptedStart = transcript.acceptHostFrame(start);
  const terminal = transcript.acceptComponentFrame({
    protocol: 'wharfie.activity',
    protocolVersion: 1,
    type: 'completed',
    attemptId: start.attemptId,
    sequence: 1,
    result,
  });
  return {
    status: terminal.type,
    start: acceptedStart,
    terminal,
    frames: [acceptedStart, terminal],
    transcript: transcript.snapshot(),
  };
}

/**
 * @param {Readonly<Record<string, any>>} start - Exact durable start frame.
 * @param {any} result - JSON workflow output.
 * @returns {Record<string, any>} Structurally valid evidence with an unauthorized host cancel frame.
 */
function completedEvidenceAfterCancel(start, result) {
  const transcript = new ActivityProtocolTranscriptValidator();
  const acceptedStart = transcript.acceptHostFrame(start);
  const cancel = transcript.acceptHostFrame({
    protocol: 'wharfie.activity',
    protocolVersion: 1,
    type: 'cancel',
    attemptId: start.attemptId,
    reason: {
      code: 'workflow-cancel-without-durable-authority',
      name: 'WorkflowCancellationAuthorityError',
      message: 'No durable workflow cancellation decision exists.',
      details: {},
    },
  });
  const terminal = transcript.acceptComponentFrame({
    protocol: 'wharfie.activity',
    protocolVersion: 1,
    type: 'completed',
    attemptId: start.attemptId,
    sequence: 1,
    result,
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
 * @param {string} label - Scenario identity.
 * @returns {string} Stable app-scoped workflow run ID.
 */
function workflowRunId(label) {
  return createWorkflowRunId({ appId: APP_ID, idempotencyKey: label });
}

/**
 * @param {string} type - Durable transition type.
 * @param {Record<string, any>} value - Exact semantic request.
 * @returns {string} Production-compatible transition digest.
 */
function transitionDigest(type, value) {
  return createCanonicalJsonSha256Id({
    domain: 'wharfie:execution-ledger-transition:v10',
    prefix: 'wlt',
    value: {
      schemaVersion: EXECUTION_LEDGER_SCHEMA_VERSION,
      type,
      ...value,
    },
    valuePath: 'execution ledger transition',
  });
}

/**
 * @param {Record<string, any>} event - Raw immutable event record.
 * @returns {string} Production-compatible event ID.
 */
function eventIdFor(event) {
  return createCanonicalJsonSha256Id({
    domain: 'wharfie:execution-ledger-event:v10',
    prefix: 'wle',
    value: {
      schemaVersion: event.schema_version,
      runId: event.run_id,
      sequence: event.sequence,
      transitionId: event.transition_id,
      requestDigest: event.request_digest,
      type: event.type,
      observedAt: event.observed_at,
      actor: event.actor,
      fence: event.fence,
      payload: event.payload,
    },
    valuePath: 'ledger event identity',
  });
}

/**
 * @param {import('../../src/core/lib/db/base.js').DBClient} db - Adapter under test.
 * @param {string} tableName - Isolated ledger table.
 * @param {{putJson: (input: {value: unknown, payloadSchema: string}) => Promise<unknown>, readBytes: (reference: unknown) => Promise<unknown>}} payloadStore - Immutable payload store.
 * @returns {ReturnType<typeof createExecutionLedger>} Ledger instance.
 */
function createLedger(db, tableName, payloadStore) {
  return createExecutionLedger({ db, tableName, payloadStore });
}

/**
 * @param {ReturnType<typeof getAdapterMatrix>[number]} adapter - DB adapter factory.
 * @param {string} label - Scenario identity.
 * @returns {Promise<{db: import('../../src/core/lib/db/base.js').DBClient, payloadStore: ReturnType<typeof createLocalExecutionPayloadStore>, cleanup: () => Promise<void>}>} Isolated durable harness.
 */
async function createHarness(adapter, label) {
  const { db, cleanup: cleanupDb } = await adapter.create();
  const payloadRoot = mkdtempSync(
    join(tmpdir(), `wharfie-workflow-resilience-${adapter.name}-`),
  );
  const payloadStore = createLocalExecutionPayloadStore({
    path: payloadRoot,
    storeId: `workflow-${adapter.name}-${createHash('sha256')
      .update(label)
      .digest('hex')
      .slice(0, 16)}`,
  });
  return {
    db,
    payloadStore,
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
 * @param {ReturnType<typeof createExecutionLedger>} ledger - Workflow ledger.
 * @param {string} runId - Workflow run ID.
 * @param {string} label - Transition identity prefix.
 * @param {Record<string, any>} [definition] - Static workflow definition.
 * @param {Record<string, any>} [callerMetadata] - Metadata carried into activity requests.
 * @returns {Promise<{created: Record<string, any>, claimed: Record<string, any>}>} CLAIMED workflow authority.
 */
async function createClaimedWorkflow(
  ledger,
  runId,
  label,
  definition = TWO_ACTIVITY_DEFINITION,
  callerMetadata = { source: 'workflow-resilience-test' },
) {
  const created = await ledger.createWorkflowRun({
    runId,
    appId: APP_ID,
    revisionId: REVISION_ID,
    workflowId: WORKFLOW_ID,
    definition,
    input: { scenario: label },
    callerMetadata,
    transitionId: `${label}-create`,
    actor: ACTOR,
    observedAt: BASE_OBSERVED_AT,
  });
  const claimed = await ledger.claimWorkflowActivity({
    runId,
    invocationId: created.invocation.invocationId,
    cursor: cursorGuard(created.workflowCursor),
    fencingToken: `${label}-fence`,
    expectedGeneration: 0,
    expectedVersion: created.run.version,
    transitionId: `${label}-claim`,
    actor: ACTOR,
    observedAt: BASE_OBSERVED_AT + 1,
  });
  return { created, claimed };
}

/**
 * @param {ReturnType<typeof createExecutionLedger>} ledger - Workflow ledger.
 * @param {string} runId - Workflow run ID.
 * @param {string} label - Transition identity prefix.
 * @param {Record<string, any>} [definition] - Static workflow definition.
 * @param {Record<string, any>} [callerMetadata] - Metadata carried into activity requests.
 * @returns {Promise<{created: Record<string, any>, claimed: Record<string, any>, started: Record<string, any>, startRequest: Record<string, any>}>} STARTED workflow authority.
 */
async function createStartedWorkflow(
  ledger,
  runId,
  label,
  definition = TWO_ACTIVITY_DEFINITION,
  callerMetadata,
) {
  const { created, claimed } = await createClaimedWorkflow(
    ledger,
    runId,
    label,
    definition,
    callerMetadata,
  );
  const startRequest = {
    runId,
    invocationId: claimed.invocation.invocationId,
    cursor: cursorGuard(claimed.workflowCursor),
    attemptId: claimed.attempt.attemptId,
    fencingToken: claimed.attempt.fencingToken,
    generation: claimed.attempt.generation,
    expectedVersion: claimed.run.version,
    transitionId: `${label}-start`,
    actor: ACTOR,
    observedAt: BASE_OBSERVED_AT + 2,
  };
  const started = await ledger.markWorkflowActivityStarted(startRequest);
  expect(started.dispatchAuthorized).toBe(true);
  return { created, claimed, started, startRequest };
}

/**
 * @param {string} runId - Workflow run ID.
 * @param {Record<string, any>} claimed - CLAIMED transition result.
 * @param {string} transitionId - Stable claim-release identity.
 * @param {Record<string, any>} [reason] - Durable recovery reason.
 * @returns {Record<string, any>} Exact claim-release request.
 */
function workflowClaimReleaseRequest(
  runId,
  claimed,
  transitionId,
  reason = { code: 'coordinator-restarted' },
) {
  return {
    runId,
    invocationId: claimed.invocation.invocationId,
    cursor: cursorGuard(claimed.workflowCursor),
    attemptId: claimed.attempt.attemptId,
    fencingToken: claimed.attempt.fencingToken,
    generation: claimed.attempt.generation,
    expectedVersion: claimed.run.version,
    transitionId,
    reason,
    actor: ACTOR,
    observedAt: BASE_OBSERVED_AT + 2,
  };
}

/**
 * @param {string} runId - Workflow run ID.
 * @param {Record<string, any>} started - STARTED transition result.
 * @param {string} transitionId - Stable uncertainty identity.
 * @param {Record<string, any>} [reason] - Durable uncertainty reason.
 * @returns {Record<string, any>} Exact uncertainty request.
 */
function workflowUncertaintyRequest(
  runId,
  started,
  transitionId,
  reason = { code: 'runner-outcome-lost' },
) {
  return {
    runId,
    invocationId: started.invocation.invocationId,
    cursor: cursorGuard(started.workflowCursor),
    attemptId: started.attempt.attemptId,
    fencingToken: started.attempt.fencingToken,
    generation: started.attempt.generation,
    expectedVersion: started.run.version,
    transitionId,
    reason,
    actor: ACTOR,
    observedAt: BASE_OBSERVED_AT + 3,
  };
}

/**
 * @param {ReturnType<typeof createExecutionLedger>} ledger - Workflow ledger.
 * @param {string} runId - Workflow run ID.
 * @param {Record<string, any>} started - STARTED transition result.
 * @param {Record<string, any>} uncertain - Uncertainty transition result.
 * @param {string} transitionId - Stable reconciliation identity.
 * @param {any} result - Recovered logical workflow output.
 * @param {Record<string, any>} [reason] - Durable resolution reason.
 * @returns {Promise<Record<string, any>>} Exact evidence-backed resolution request.
 */
async function workflowReconciliationRequest(
  ledger,
  runId,
  started,
  uncertain,
  transitionId,
  result,
  reason = { code: 'stopped-runner-transcript-recovered' },
) {
  const uncertaintyEvent = (await ledger.getEvents(runId)).find(
    ({ type }) => type === 'workflow-activity-became-uncertain',
  );
  if (!uncertaintyEvent) {
    throw new Error('Expected the workflow uncertainty event.');
  }
  return {
    runId,
    invocationId: started.invocation.invocationId,
    cursor: cursorGuard(uncertain.workflowCursor),
    attemptId: started.attempt.attemptId,
    fencingToken: started.attempt.fencingToken,
    generation: started.attempt.generation,
    coordinatorEpoch: started.attempt.coordinatorEpoch,
    expectedVersion: uncertain.run.version,
    uncertaintyEventId: uncertaintyEvent.event_id,
    uncertaintySequence: uncertaintyEvent.sequence,
    transitionId,
    reconciliationId: `${transitionId}-decision`,
    reason,
    evidence: completedEvidence(started.startFrame, result),
    actor: ACTOR,
    observedAt: BASE_OBSERVED_AT + 4,
  };
}

/**
 * @param {ReturnType<typeof createExecutionLedger>} ledger - Workflow ledger.
 * @param {string} runId - Workflow run ID.
 * @param {string} label - Transition identity prefix.
 * @param {Record<string, any>} [definition] - Static workflow definition.
 * @returns {Promise<{created: Record<string, any>, claimed: Record<string, any>, started: Record<string, any>, uncertain: Record<string, any>}>} BLOCKED uncertain workflow authority.
 */
async function createUncertainWorkflow(
  ledger,
  runId,
  label,
  definition = TWO_ACTIVITY_DEFINITION,
) {
  const { created, claimed, started } = await createStartedWorkflow(
    ledger,
    runId,
    label,
    definition,
  );
  const uncertain = await ledger.markWorkflowActivityAttemptUncertain(
    workflowUncertaintyRequest(runId, started, `${label}-uncertain`),
  );
  return { created, claimed, started, uncertain };
}

/**
 * @param {string} runId - Workflow run ID.
 * @param {Record<string, any>} started - STARTED transition result.
 * @param {string} transitionId - Stable success transition identity.
 * @param {any} result - Logical workflow output.
 * @returns {Record<string, any>} Exact success request.
 */
function workflowSuccessRequest(runId, started, transitionId, result) {
  return {
    runId,
    invocationId: started.invocation.invocationId,
    cursor: cursorGuard(started.workflowCursor),
    attemptId: started.attempt.attemptId,
    fencingToken: started.attempt.fencingToken,
    generation: started.attempt.generation,
    expectedVersion: started.run.version,
    transitionId,
    evidence: completedEvidence(started.startFrame, result),
    actor: ACTOR,
    observedAt: BASE_OBSERVED_AT + 3,
  };
}

/**
 * @param {ReturnType<typeof createExecutionLedger>} ledger - Workflow ledger.
 * @returns {Promise<Record<string, any>>} Exact-revision ready-work page.
 */
async function listReadyWork(ledger) {
  return await ledger.listReadyWork({
    appId: APP_ID,
    revisionId: REVISION_ID,
    observedAt: Number.MAX_SAFE_INTEGER,
    limit: 100,
  });
}

/**
 * @param {ReturnType<typeof createExecutionLedger>} ledger - Workflow ledger.
 * @param {string} runId - Workflow run ID.
 * @param {Record<string, any>} started - Expected STARTED authority.
 * @returns {Promise<void>} Resolves after exact state assertions.
 */
async function expectStartedAuthority(ledger, runId, started) {
  await expect(ledger.getEvents(runId)).resolves.toHaveLength(3);
  await expect(ledger.rebuildRun(runId)).resolves.toMatchObject({
    head: { version: 3, sequence: 3 },
    run: {
      status: RunStatus.RUNNING,
      version: 3,
      lastSequence: 3,
    },
    workflowCursor: {
      invocationId: started.invocation.invocationId,
      disposition: 'ACTIVITY_RUNNING',
      version: 3,
      lastSequence: 3,
    },
    invocations: [
      expect.objectContaining({
        invocationId: started.invocation.invocationId,
        status: InvocationStatus.RUNNING,
      }),
    ],
    attempts: [
      expect.objectContaining({
        attemptId: started.attempt.attemptId,
        status: AttemptStatus.STARTED,
      }),
    ],
  });
  await expect(listReadyWork(ledger)).resolves.toMatchObject({
    items: [
      expect.objectContaining({
        runId,
        kind: ExecutionLedgerReadyWorkKind.RECOVERY,
        invocationId: started.invocation.invocationId,
        attemptId: started.attempt.attemptId,
        cursorVersion: 3,
      }),
    ],
  });
}

/**
 * @param {import('../../src/core/lib/db/base.js').DBClient} db - Adapter under test.
 * @param {string} tableName - Ledger table.
 * @param {Record<string, any>} ready - Public ready-work item.
 * @returns {Promise<void>} Resolves after corrupting its exact current row.
 */
async function corruptReadyWorkVersion(db, tableName, ready) {
  const scope = createExecutionLedgerReadyWorkScope({
    appId: APP_ID,
    revisionId: REVISION_ID,
  });
  await db.update({
    tableName,
    keyName: 'run_id',
    keyValue: scope.readyWorkId,
    sortKeyName: 'sort_key',
    sortKeyValue: getExecutionLedgerReadyWorkSortKey({
      availableAt: ready.availableAt,
      runId: ready.runId,
    }),
    updates: [
      {
        property: ['run_version'],
        propertyValue: ready.runVersion + 100,
      },
    ],
  });
}

for (const adapter of getAdapterMatrix()) {
  describe(`${adapter.name} workflow activity resilience`, () => {
    test.each([
      { path: 'direct', successor: 'none' },
      { path: 'recovered', successor: 'none' },
      { path: 'direct', successor: 'activity' },
      { path: 'recovered', successor: 'activity' },
      { path: 'direct', successor: 'timer' },
      { path: 'recovered', successor: 'timer' },
    ])(
      'retains a $path completion exactly once at the $successor successor boundary',
      async ({ path, successor }) => {
        const label = `${adapter.name}-${path}-${successor}-boundary`;
        const harness = await createHarness(adapter, label);
        const runId = workflowRunId(label);
        try {
          const ledger = createLedger(harness.db, label, harness.payloadStore);
          const final = successor === 'none';
          const definition = final
            ? ONE_ACTIVITY_DEFINITION
            : successor === 'activity'
              ? TWO_ACTIVITY_DEFINITION
              : {
                  steps: [
                    ...ONE_ACTIVITY_DEFINITION.steps,
                    {
                      id: SECOND_STEP_ID,
                      kind: 'timer',
                      delayMs: Number.MAX_SAFE_INTEGER,
                    },
                  ],
                };
          const combined = successor === 'activity' && path === 'direct';
          const { started, startRequest } = await createStartedWorkflow(
            ledger,
            runId,
            label,
            definition,
            combined ? { note: 'm'.repeat(100 * 1024) } : undefined,
          );
          let value = 'verified';
          if (final) {
            const empty = completedEvidence(started.startFrame, '').terminal;
            const room =
              ACTIVITY_PROTOCOL_MAX_ENCODED_FRAME_BYTES -
              Buffer.byteLength(JSON.stringify(empty));
            value =
              '\u0000'.repeat(Math.floor(room / 6)) + 'x'.repeat(room % 6);
          } else if (successor === 'activity') {
            // 900 KiB plus 100 KiB of metadata, or a 970 KiB result alone.
            value = combined
              ? '\u0000'.repeat(150 * 1024)
              : 'x'.repeat(970 * 1024);
          }
          const recovered = path === 'recovered';
          const uncertain = recovered
            ? await ledger.markWorkflowActivityAttemptUncertain(
                workflowUncertaintyRequest(runId, started, `${label}-lost`),
              )
            : undefined;
          const request = recovered
            ? await workflowReconciliationRequest(
                ledger,
                runId,
                started,
                uncertain,
                `${label}-resolve`,
                value,
              )
            : workflowSuccessRequest(runId, started, `${label}-end`, value);
          const settle = recovered
            ? ledger.reconcileUncertainWorkflowActivityAttempt
            : ledger.commitVerifiedWorkflowActivityTerminal;
          if (final) {
            const { start, terminal } = request.evidence;
            expect(Buffer.byteLength(JSON.stringify(terminal))).toBe(
              ACTIVITY_PROTOCOL_MAX_ENCODED_FRAME_BYTES,
            );
            const invalid = { ...terminal, result: `${value}x` };
            await expect(
              settle({
                ...request,
                evidence: {
                  ...request.evidence,
                  frames: [start, invalid],
                  terminal: invalid,
                },
              }),
            ).rejects.toThrow(/encoded JSON size must not exceed/i);
          }
          const result = await settle(request);
          const status = final ? RunStatus.COMPLETED : RunStatus.FAILED;
          expect(result).toMatchObject({
            applied: true,
            run: { status, version: recovered ? 5 : 4 },
            invocation: {
              status: InvocationStatus.COMPLETED,
              terminal: { type: 'completed' },
            },
            attempt: {
              status: recovered
                ? AttemptStatus.ABANDONED
                : AttemptStatus.COMPLETED,
            },
            workflowCursor: {
              disposition: final ? 'COMPLETED' : 'ACTIVITY_SUCCESSOR_FAILED',
              invocationId: started.invocation.invocationId,
              outputs: [{ stepId: FIRST_STEP_ID, outputRef: result.outputRef }],
            },
            outputRef: { payloadSchema: WORKFLOW_OUTPUT_PAYLOAD_SCHEMA },
          });
          if (recovered) expect(result.attempt).toEqual(uncertain.attempt);
          expect(result.nextInvocation).toBeUndefined();
          expect(result.nextTimer).toBeUndefined();
          expect(result.nextSignalWait).toBeUndefined();
          await expect(
            settle({ ...request, observedAt: BASE_OBSERVED_AT + 10 }),
          ).resolves.toEqual({ ...result, applied: false });

          const reopened = createLedger(
            harness.db,
            label,
            harness.payloadStore,
          );
          await expect(
            reopened.markWorkflowActivityStarted(startRequest),
          ).resolves.toMatchObject({
            applied: false,
            dispatchAuthorized: false,
          });
          await expect(
            reopened.claimWorkflowActivity({
              runId,
              invocationId: result.invocation.invocationId,
              cursor: cursorGuard(result.workflowCursor),
              fencingToken: `${label}-new-fence`,
              expectedGeneration: result.invocation.generation,
              expectedVersion: result.run.version,
              transitionId: `${label}-new-claim`,
              actor: ACTOR,
              observedAt: BASE_OBSERVED_AT + 11,
            }),
          ).rejects.toBeInstanceOf(ExecutionLedgerConflictError);
          const rebuilt = await reopened.rebuildRun(runId);
          expect(rebuilt).toMatchObject({
            run: result.run,
            workflowCursor: result.workflowCursor,
            invocations: [result.invocation],
            attempts: [result.attempt],
          });
          expect(rebuilt?.events).toHaveLength(recovered ? 5 : 4);
          expect((await listReadyWork(reopened)).items).toEqual([]);
          const scope = { appId: APP_ID, runId };
          expect(
            projectExecutionLedgerRunOutput(
              await reopened.readRunOutput(scope),
              scope,
            ),
          ).toMatchObject({
            snapshot: { status },
            outputs: [{ stepId: FIRST_STEP_ID, stepIndex: 0, value }],
            terminal: final
              ? { type: 'completed', result: value }
              : {
                  type: 'failed',
                  error: {
                    code: 'workflow-activity-successor-failed',
                    details: { stepId: SECOND_STEP_ID },
                    message: expect.stringContaining(
                      successor === 'timer' ? 'due time' : 'byte limit',
                    ),
                  },
                },
          });
        } finally {
          await harness.cleanup();
        }
      },
      30_000,
    );

    test('retires only an exact uncertainty under authority and replays a lost reply without creating an outcome', async () => {
      const tableName = `retirement-${adapter.name}`;
      const harness = await createHarness(adapter, tableName);
      const runId = workflowRunId(tableName);
      const { db, payloadStore } = harness;
      try {
        const ledger = createLedger(db, tableName, payloadStore);
        const { started, uncertain } = await createUncertainWorkflow(
          ledger,
          runId,
          tableName,
        );
        const before = await ledger.rebuildRun(runId);
        if (!before) throw new Error('Missing uncertain workflow.');
        const inspect = () =>
          inspectLocalApplicationQuiescence({ ledger, appId: APP_ID });
        expect(await inspect()).toMatchObject({
          quiescent: false,
          blockers: [{ runId, status: 'BLOCKED' }],
        });
        const actor = { kind: 'local', id: 'operator' };
        const decision = {
          runId,
          requestId: 'handoff-1',
          expectedVersion: uncertain.run.version,
          attemptId: started.attempt.attemptId,
          uncertaintyEventId: uncertain.receipt.event_id,
          reason: 'private-operator-note',
          effectCheckRef: 'private-destination-check',
          runnerStopped: true,
          helpersStopped: true,
          noTranscript: true,
        };
        const request = { actor, decision };
        const view = createExecutionLedgerOperatorView(before);
        expect(view.history.at(-1).uncertaintyEventId).toBe(
          decision.uncertaintyEventId,
        );
        await expect(
          ledger.retireUnknownWorkflowActivity(request),
        ).rejects.toThrow(/authority/);
        const owners = createCoordinatorAuthority({ db, tableName });
        const { authority } = await owners.acquire({
          appId: APP_ID,
          coordinatorId: 'local-operator',
          requestId: 'first-owner',
        });
        const bound = ledger.bindCoordinatorAuthority(authority);
        for (const invalid of [
          { runnerStopped: false },
          { helpersStopped: false },
          { noTranscript: false },
          { effectCheckRef: '' },
          { reason: '  ' },
          { expectedVersion: decision.expectedVersion - 1 },
          { attemptId: 'another-attempt' },
          { uncertaintyEventId: 'another-event' },
          { terminal: { type: 'completed' } },
        ]) {
          await expect(
            bound.retireUnknownWorkflowActivity({
              actor,
              decision: { ...decision, ...invalid },
            }),
          ).rejects.toThrow();
        }
        expect(await ledger.rebuildRun(runId)).toEqual(before);
        const losingReply = createLedger(
          {
            ...db,
            async transactionWrite(params) {
              await db.transactionWrite(params);
              throw new Error('lost retirement reply');
            },
          },
          tableName,
          payloadStore,
        ).bindCoordinatorAuthority(authority);
        await expect(
          losingReply.retireUnknownWorkflowActivity(request),
        ).rejects.toThrow('lost retirement reply');
        await owners.release({ authority, requestId: 'release-first' });
        const replacement = await owners.acquire({
          appId: APP_ID,
          coordinatorId: 'replacement',
          requestId: 'second-owner',
        });
        const reopened = createLedger(
          db,
          tableName,
          payloadStore,
        ).bindCoordinatorAuthority(replacement.authority);
        const replay = await reopened.retireUnknownWorkflowActivity(request);
        expect(replay).toMatchObject({
          applied: false,
          run: { status: 'RETIRED_UNKNOWN' },
          attempt: uncertain.attempt,
        });
        for (const conflict of [
          { requestId: 'another-request' },
          { effectCheckRef: 'different' },
          { reason: 'different' },
        ]) {
          await expect(
            reopened.retireUnknownWorkflowActivity({
              actor,
              decision: { ...decision, ...conflict },
            }),
          ).rejects.toThrow();
        }
        await expect(
          reopened.reconcileUncertainWorkflowActivityAttempt({
            ...(await workflowReconciliationRequest(
              ledger,
              runId,
              started,
              uncertain,
              'late',
              { ok: true },
            )),
            expectedVersion: replay.run.version,
          }),
        ).rejects.toThrow();
        const after = await reopened.rebuildRun(runId);
        if (!after) throw new Error('Missing retired workflow.');
        expect(after.attempts).toEqual(before.attempts);
        expect(after.invocations).toEqual(before.invocations);
        expect(after.workflowCursor).toEqual(before.workflowCursor);
        expect(after.events.slice(0, -1)).toEqual(before.events);
        expect(after.events.at(-1)).toMatchObject({
          type: 'workflow-activity-uncertainty-retired',
          actor,
          payload: { retirement: decision },
        });
        const redacted = createExecutionLedgerOperatorView(after);
        expect(redacted.run.retirement).toMatchObject({
          requestId: decision.requestId,
          attemptId: decision.attemptId,
          uncertaintyEventId: decision.uncertaintyEventId,
        });
        expect(JSON.stringify(redacted)).not.toContain('private-');
        expect(await inspect()).toMatchObject({
          quiescent: true,
          nonterminalRunCount: 0,
        });
        expect((await listReadyWork(reopened)).items).toEqual([]);
        const scope = { appId: APP_ID, runId };
        expect(
          projectExecutionLedgerRunOutput(
            await reopened.readRunOutput(scope),
            scope,
          ),
        ).toMatchObject({
          snapshot: { status: 'RETIRED_UNKNOWN' },
          outputs: [],
          terminal: null,
        });
        await expect(
          requestWorkflowLedgerRunCancellation({
            ledger: reopened,
            runId,
            requestId: 'too-late',
          }),
        ).resolves.toMatchObject({
          applied: false,
          outcome: 'outcome-uncertain',
          cancellationDeliveryRequired: false,
          signalDelivered: false,
          run: { status: RunStatus.RETIRED_UNKNOWN },
        });
        await expect(
          reopened.requestWorkflowRunCancellation({
            runId,
            invocationId: after.workflowCursor.invocationId,
            cursor: cursorGuard(after.workflowCursor),
            expectedVersion: after.run.version,
            expectedGeneration: before.invocations[0].generation,
            transitionId: 'workflow-cancel:direct-too-late',
            requestId: 'direct-too-late',
            reason: {
              code: 'operator-cancel-requested',
              name: 'CancellationRequested',
              message: 'too late',
              details: {},
            },
            actor: { kind: 'local', id: 'operator' },
          }),
        ).resolves.toMatchObject({
          applied: false,
          outcome: 'outcome-uncertain',
          cancellationDeliveryRequired: false,
          run: { status: RunStatus.RETIRED_UNKNOWN },
        });
        await expect(
          reopened.requestWorkflowRunCancellation({
            runId,
            timerId: 'stale-timer',
            cursor: cursorGuard(after.workflowCursor),
            expectedVersion: after.run.version,
            expectedTimerVersion: 1,
            transitionId: 'workflow-cancel:stale-wait-too-late',
            requestId: 'stale-wait-too-late',
            reason: {
              code: 'operator-cancel-requested',
              name: 'CancellationRequested',
              message: 'too late',
              details: {},
            },
            actor: { kind: 'local', id: 'operator' },
          }),
        ).resolves.toMatchObject({
          applied: false,
          outcome: 'outcome-uncertain',
          cancellationDeliveryRequired: false,
          run: { status: RunStatus.RETIRED_UNKNOWN },
        });
        expect(await reopened.rebuildRun(runId)).toEqual(after);
        const signal = await deliverWorkflowLedgerSignal({
          ...scope,
          ledger: reopened,
          signalId: 'resume',
          deliveryId: 'late',
          payload: {},
        });
        expect(signal.outcome).toBe('rejected');
        const retained = await reopened.rebuildRun(runId);
        expect(retained).toMatchObject({
          run: { status: 'RETIRED_UNKNOWN' },
          attempts: before.attempts,
          workflowCursor: before.workflowCursor,
        });
        expect(retained?.events.at(-1).type).toBe('workflow-signal-rejected');
        expect((await listReadyWork(reopened)).items).toEqual([]);
      } finally {
        await harness.cleanup();
      }
    });

    test('fences takeover during retirement and rejects a rehashed decision for the wrong uncertainty', async () => {
      const tableName = `retirement-race-${adapter.name}`;
      const harness = await createHarness(adapter, tableName);
      const runId = workflowRunId(tableName);
      const { db, payloadStore } = harness;
      try {
        const ledger = createLedger(db, tableName, payloadStore);
        const { started, uncertain } = await createUncertainWorkflow(
          ledger,
          runId,
          tableName,
        );
        await requestWorkflowLedgerRunCancellation({
          ledger,
          runId,
          requestId: 'stop-after-loss',
        });
        const before = await ledger.rebuildRun(runId);
        if (!before) throw new Error('Missing blocked run.');
        expect(before.run.version).toBeGreaterThan(uncertain.run.version);
        const actor = { kind: 'local', id: 'operator' };
        const decision = {
          runId,
          requestId: 'retire-after-stop',
          expectedVersion: before.run.version,
          attemptId: started.attempt.attemptId,
          uncertaintyEventId: uncertain.receipt.event_id,
          reason: 'stopped',
          effectCheckRef: 'domain-check',
          runnerStopped: true,
          helpersStopped: true,
          noTranscript: true,
        };
        const owners = createCoordinatorAuthority({ db, tableName });
        const { authority } = await owners.acquire({
          appId: APP_ID,
          coordinatorId: 'first',
          requestId: 'acquire-first',
        });
        const stale = createLedger(
          {
            ...db,
            async transactionWrite(params) {
              await owners.takeover({
                appId: APP_ID,
                coordinatorId: 'second',
                requestId: 'takeover',
                observedAuthority: authority,
                confirmAuthorityReplacement: true,
              });
              return await db.transactionWrite(params);
            },
          },
          tableName,
          payloadStore,
        ).bindCoordinatorAuthority(authority);
        await expect(
          stale.retireUnknownWorkflowActivity({ actor, decision }),
        ).rejects.toThrow();
        expect(await ledger.rebuildRun(runId)).toEqual(before);
        const next = await owners.get({ appId: APP_ID });
        if (next?.coordinatorId !== 'second') throw new Error('No takeover.');
        const bound = ledger.bindCoordinatorAuthority(next);
        await bound.retireUnknownWorkflowActivity({ actor, decision });
        const retired = await ledger.rebuildRun(runId);
        expect(retired?.run.cancellationRequest).toEqual(
          before.run.cancellationRequest,
        );
        // Preserving retained cancellation intent across retirement must keep
        // exact replay and conflict detection intact.
        await expect(
          requestWorkflowLedgerRunCancellation({
            ledger: bound,
            runId,
            requestId: 'stop-after-loss',
          }),
        ).resolves.toMatchObject({
          applied: false,
          outcome: 'cancellation-requested',
          cancellationDeliveryRequired: false,
          signalDelivered: false,
          run: {
            status: RunStatus.RETIRED_UNKNOWN,
            cancellationRequest: { requestId: 'stop-after-loss' },
          },
        });
        await expect(
          requestWorkflowLedgerRunCancellation({
            ledger: bound,
            runId,
            requestId: 'stop-after-loss',
            actor: { kind: 'different', id: 'actor' },
          }),
        ).rejects.toBeInstanceOf(ExecutionLedgerTransitionConflictError);
        if (!retired?.workflowCursor) {
          throw new Error('Missing retired workflow cursor.');
        }
        await expect(
          bound.requestWorkflowRunCancellation({
            runId,
            invocationId: retired.workflowCursor.invocationId,
            cursor: cursorGuard(retired.workflowCursor),
            expectedVersion: retired.run.version,
            expectedGeneration: retired.invocations[0].generation,
            transitionId: 'workflow-cancel:other-after-retire',
            requestId: 'other-after-retire',
            reason: {
              code: 'operator-cancel-requested',
              name: 'CancellationRequested',
              message: 'other',
              details: {},
            },
            actor: { kind: 'local', id: 'operator' },
          }),
        ).resolves.toMatchObject({
          applied: false,
          outcome: 'cancellation-requested',
          cancellationDeliveryRequired: false,
          run: {
            cancellationRequest: { requestId: 'stop-after-loss' },
          },
        });
        expect((await ledger.rebuildRun(runId))?.run.status).toBe(
          RunStatus.RETIRED_UNKNOWN,
        );
        const event = retired?.events.at(-1);
        if (!event) throw new Error('Missing retirement.');
        const retirement = { ...decision, uncertaintyEventId: 'wrong' };
        const forged = {
          ...event,
          payload: { ...event.payload, retirement },
          request_digest: transitionDigest(event.type, { actor, retirement }),
        };
        const updates = [
          { property: ['event_id'], propertyValue: eventIdFor(forged) },
          {
            property: ['request_digest'],
            propertyValue: forged.request_digest,
          },
        ];
        const key = {
          tableName,
          keyName: 'run_id',
          keyValue: runId,
          sortKeyName: 'sort_key',
        };
        await db.update({
          ...key,
          sortKeyValue: getEventSortKey(event.sequence),
          updates: [
            ...updates,
            { property: ['payload'], propertyValue: forged.payload },
          ],
        });
        await db.update({
          ...key,
          sortKeyValue: getTransitionSortKey(event.transition_id),
          updates,
        });
        await expect(ledger.rebuildRun(runId)).rejects.toThrow(
          /invalid workflow retirement/,
        );
        await expect(
          bound.retireUnknownWorkflowActivity({ actor, decision }),
        ).rejects.toBeInstanceOf(ExecutionLedgerProjectionError);
      } finally {
        await harness.cleanup();
      }
    });

    test.each(['direct', 'recovered'])(
      'binds a %s deadline to STARTED and never dispatches a successor',
      async (path) => {
        const label = `deadline-${path}-${adapter.name}`;
        const harness = await createHarness(adapter, label);
        const runId = workflowRunId(label);
        try {
          const ledger = createLedger(harness.db, label, harness.payloadStore);
          const { claimed, started, startRequest } =
            await createStartedWorkflow(ledger, runId, label, {
              steps: [
                { ...TWO_ACTIVITY_DEFINITION.steps[0], timeoutMs: 500 },
                TWO_ACTIVITY_DEFINITION.steps[1],
              ],
            });
          const deadlineUnixMs = BASE_OBSERVED_AT + 502;
          expect(claimed.attempt).not.toHaveProperty('deadlineUnixMs');
          expect(started.attempt.deadlineUnixMs).toBe(deadlineUnixMs);
          expect(started.startFrame.deadlineUnixMs).toBe(deadlineUnixMs);
          const evidence = await runNodeActivityAttempt({
            startFrame: started.startFrame,
            now: () => deadlineUnixMs,
            handler: () => 'should never start',
          });
          expect(evidence.status).toBe('deadline-exceeded');
          const direct = {
            ...workflowSuccessRequest(runId, started, `${label}-end`, null),
            evidence,
            observedAt: deadlineUnixMs,
          };
          await expect(
            ledger.commitVerifiedWorkflowActivityTerminal({
              ...direct,
              observedAt: deadlineUnixMs - 1,
            }),
          ).rejects.toThrow(/before.*deadline/i);
          await expectStartedAuthority(ledger, runId, started);
          let result;
          if (path === 'recovered') {
            const uncertain = await ledger.markWorkflowActivityAttemptUncertain(
              {
                ...workflowUncertaintyRequest(runId, started, `${label}-lost`),
                observedAt: deadlineUnixMs + 1,
              },
            );
            expect(uncertain.run.status).toBe(RunStatus.BLOCKED);
            const request = {
              ...(await workflowReconciliationRequest(
                ledger,
                runId,
                started,
                uncertain,
                `${label}-recover`,
                null,
              )),
              evidence,
              observedAt: deadlineUnixMs + 1000,
            };
            await expect(
              ledger.reconcileUncertainWorkflowActivityAttempt({
                ...request,
                evidence: completedEvidence(
                  { ...started.startFrame, deadlineUnixMs: deadlineUnixMs + 1 },
                  null,
                ),
              }),
            ).rejects.toThrow(/start must match/i);
            result =
              await ledger.reconcileUncertainWorkflowActivityAttempt(request);
            expect(result.attempt).toEqual(uncertain.attempt);
            await expect(
              ledger.reconcileUncertainWorkflowActivityAttempt(request),
            ).resolves.toMatchObject({
              applied: false,
              receipt: result.receipt,
            });
          } else {
            result =
              await ledger.commitVerifiedWorkflowActivityTerminal(direct);
            await expect(
              ledger.commitVerifiedWorkflowActivityTerminal({
                ...direct,
                observedAt: deadlineUnixMs + 1000,
              }),
            ).resolves.toMatchObject({
              applied: false,
              receipt: result.receipt,
            });
          }
          expect(result).toMatchObject({
            applied: true,
            run: { status: RunStatus.FAILED },
            workflowCursor: { disposition: 'FAILED', outputs: [] },
            invocation: { terminal: { type: 'deadline-exceeded' } },
          });
          const reopened = createLedger(
            harness.db,
            label,
            harness.payloadStore,
          );
          const rebuilt = await reopened.rebuildRun(runId);
          if (!rebuilt) throw new Error('Expected a retained workflow.');
          const view = createExecutionLedgerOperatorView(rebuilt);
          expect(view.invocations).toMatchObject([
            { terminalType: 'deadline-exceeded' },
          ]);
          expect(view.attempts).toMatchObject([
            {
              status:
                path === 'direct'
                  ? AttemptStatus.FAILED
                  : AttemptStatus.ABANDONED,
              deadlineUnixMs,
            },
          ]);
          expect(JSON.stringify(view)).not.toContain('ActivityDeadlineError');
          const scope = { appId: APP_ID, runId };
          expect(
            projectExecutionLedgerRunOutput(
              await reopened.readRunOutput(scope),
              scope,
            ),
          ).toMatchObject({
            outputs: [],
            terminal: {
              type: 'deadline-exceeded',
              error: { details: { deadlineUnixMs } },
            },
          });
          expect((await listReadyWork(reopened)).items).toEqual([]);
          await expect(
            reopened.markWorkflowActivityStarted({
              ...startRequest,
              observedAt: deadlineUnixMs + 2000,
            }),
          ).resolves.toMatchObject({
            applied: false,
            dispatchAuthorized: false,
            startFrame: started.startFrame,
          });
        } finally {
          await harness.cleanup();
        }
      },
    );

    test('cannot turn a pre-deadline loss into expiry by waiting to reconcile', async () => {
      const label = `early-loss-${adapter.name}`;
      const harness = await createHarness(adapter, label);
      const runId = workflowRunId(label);
      try {
        const ledger = createLedger(harness.db, label, harness.payloadStore);
        const { started, uncertain } = await createUncertainWorkflow(
          ledger,
          runId,
          label,
          { steps: [{ ...TWO_ACTIVITY_DEFINITION.steps[0], timeoutMs: 500 }] },
        );
        const request = await workflowReconciliationRequest(
          ledger,
          runId,
          started,
          uncertain,
          `${label}-resolve`,
          { accepted: true },
        );
        const observedAt = started.startFrame.deadlineUnixMs + 10_000;
        const evidence = await runNodeActivityAttempt({
          startFrame: started.startFrame,
          handler: () => null,
          now: () => observedAt,
        });
        await expect(
          ledger.reconcileUncertainWorkflowActivityAttempt({
            ...request,
            evidence,
            observedAt,
          }),
        ).rejects.toThrow(/before.*deadline/i);
        expect((await ledger.rebuildRun(runId))?.run.status).toBe('BLOCKED');
        // A valid earlier completion can still be recovered after the clock
        // passes the deadline. Only the reporter observed frame arrival.
        await expect(
          ledger.reconcileUncertainWorkflowActivityAttempt({
            ...request,
            observedAt,
          }),
        ).resolves.toMatchObject({ run: { status: RunStatus.COMPLETED } });
      } finally {
        await harness.cleanup();
      }
    });

    test.each(['ordinary-success', 'uncertain-reconciliation'])(
      'rejects unauthorized workflow cancel evidence before and after %s authority is retained',
      async (path) => {
        const harness = await createHarness(adapter, `cancel-evidence-${path}`);
        const tableName = `workflow-resilience-cancel-evidence-${path}`;
        const runId = workflowRunId(`${adapter.name}-cancel-evidence-${path}`);
        try {
          const ledger = createLedger(
            harness.db,
            tableName,
            harness.payloadStore,
          );
          let validRequest;
          let mutation;
          if (path === 'ordinary-success') {
            const { started } = await createStartedWorkflow(
              ledger,
              runId,
              `cancel-evidence-${path}-${adapter.name}`,
            );
            validRequest = workflowSuccessRequest(
              runId,
              started,
              `cancel-evidence-${path}-${adapter.name}-transition`,
              { accepted: true },
            );
            mutation = (/** @type {Record<string, any>} */ request) =>
              ledger.commitVerifiedWorkflowActivityTerminal(request);
          } else {
            const { started, uncertain } = await createUncertainWorkflow(
              ledger,
              runId,
              `cancel-evidence-${path}-${adapter.name}`,
            );
            validRequest = await workflowReconciliationRequest(
              ledger,
              runId,
              started,
              uncertain,
              `cancel-evidence-${path}-${adapter.name}-transition`,
              { accepted: true },
            );
            mutation = (/** @type {Record<string, any>} */ request) =>
              ledger.reconcileUncertainWorkflowActivityAttempt(request);
          }
          const unauthorizedRequest = {
            ...validRequest,
            evidence: completedEvidenceAfterCancel(
              validRequest.evidence.start,
              {
                accepted: true,
              },
            ),
          };
          const before = await ledger.rebuildRun(runId);

          await expect(mutation(unauthorizedRequest)).rejects.toThrow(
            /workflow cancellation authority is not implemented/i,
          );
          await expect(ledger.rebuildRun(runId)).resolves.toEqual(before);

          const accepted = await mutation(validRequest);
          expect(accepted).toMatchObject({ applied: true });
          await expect(mutation(unauthorizedRequest)).rejects.toThrow(
            /workflow cancellation authority is not implemented/i,
          );
        } finally {
          await harness.cleanup();
        }
      },
    );

    test('releases an exact unstarted claim, replays it, and permits only the next generation to reclaim', async () => {
      const harness = await createHarness(adapter, 'claim-release');
      const tableName = 'workflow-resilience-claim-release';
      const runId = workflowRunId(`${adapter.name}-claim-release`);
      try {
        const ledger = createLedger(
          harness.db,
          tableName,
          harness.payloadStore,
        );
        const { claimed } = await createClaimedWorkflow(
          ledger,
          runId,
          `claim-release-${adapter.name}`,
        );
        const request = workflowClaimReleaseRequest(
          runId,
          claimed,
          `claim-release-${adapter.name}-release`,
        );
        await expect(
          ledger.abandonUnstartedWorkflowActivityAttempt({
            ...request,
            observedAt: claimed.attempt.claimedAt - 1,
          }),
        ).rejects.toThrow(/claim release observation precedes durable state/);
        const released =
          await ledger.abandonUnstartedWorkflowActivityAttempt(request);
        const replayed =
          await ledger.abandonUnstartedWorkflowActivityAttempt(request);

        expect(released).toMatchObject({
          applied: true,
          receipt: { type: 'workflow-activity-abandoned-before-start' },
          run: { status: RunStatus.RUNNING, version: 3, lastSequence: 3 },
          invocation: {
            invocationId: claimed.invocation.invocationId,
            status: InvocationStatus.RUNNABLE,
            generation: 1,
          },
          attempt: {
            attemptId: claimed.attempt.attemptId,
            status: AttemptStatus.ABANDONED,
            abandonment: { code: 'coordinator-restarted' },
          },
          workflowCursor: {
            invocationId: claimed.invocation.invocationId,
            continuationId: claimed.workflowCursor.continuationId,
            stepId: FIRST_STEP_ID,
            stepIndex: 0,
            disposition: 'ACTIVITY_RUNNABLE',
            outputs: [],
            version: 3,
            lastSequence: 3,
          },
        });
        expect(replayed).toEqual({ ...released, applied: false });
        await expect(
          ledger.abandonUnstartedWorkflowActivityAttempt({
            ...request,
            reason: { code: 'different-release-reason' },
          }),
        ).rejects.toBeInstanceOf(ExecutionLedgerTransitionConflictError);
        await expect(listReadyWork(ledger)).resolves.toEqual({
          items: [
            expect.objectContaining({
              runId,
              kind: ExecutionLedgerReadyWorkKind.ACTIVITY,
              runVersion: 3,
              cursorVersion: 3,
              invocationId: claimed.invocation.invocationId,
              generation: 1,
              stepId: FIRST_STEP_ID,
              stepIndex: 0,
            }),
          ],
        });

        const reclaimed = await ledger.claimWorkflowActivity({
          runId,
          invocationId: released.invocation.invocationId,
          cursor: cursorGuard(released.workflowCursor),
          fencingToken: `claim-release-${adapter.name}-next-fence`,
          expectedGeneration: released.invocation.generation,
          expectedVersion: released.run.version,
          transitionId: `claim-release-${adapter.name}-reclaim`,
          actor: ACTOR,
          observedAt: BASE_OBSERVED_AT + 3,
        });
        expect(reclaimed).toMatchObject({
          run: { version: 4 },
          invocation: {
            status: InvocationStatus.RUNNING,
            generation: 2,
          },
          attempt: { status: AttemptStatus.CLAIMED, generation: 2 },
          workflowCursor: {
            disposition: 'ACTIVITY_RUNNING',
            version: 4,
          },
        });
        expect(reclaimed.attempt.attemptId).not.toBe(
          released.attempt.attemptId,
        );
        const lateReleaseReplay =
          await ledger.abandonUnstartedWorkflowActivityAttempt(request);
        expect(lateReleaseReplay).toEqual({ ...released, applied: false });
        await expect(ledger.getEvents(runId)).resolves.toHaveLength(4);
      } finally {
        await harness.cleanup();
      }
    });

    test('rejects a rehashed workflow recovery event that rewrites the retained attempt epoch', async () => {
      const harness = await createHarness(adapter, 'recovery-fence-forgery');
      const tableName = 'workflow-resilience-recovery-fence-forgery';
      const runId = workflowRunId(`${adapter.name}-recovery-fence-forgery`);
      try {
        const ledger = createLedger(
          harness.db,
          tableName,
          harness.payloadStore,
        );
        const { claimed } = await createClaimedWorkflow(
          ledger,
          runId,
          `recovery-fence-forgery-${adapter.name}`,
        );
        const request = workflowClaimReleaseRequest(
          runId,
          claimed,
          `recovery-fence-forgery-${adapter.name}-release`,
        );
        const released =
          await ledger.abandonUnstartedWorkflowActivityAttempt(request);
        const event = await harness.db.get({
          tableName,
          keyName: 'run_id',
          keyValue: runId,
          sortKeyName: 'sort_key',
          sortKeyValue: getEventSortKey(3),
          consistentRead: true,
        });
        expect(event).toBeDefined();
        if (!event) throw new Error('Expected the workflow release event.');
        const forgedEpoch = released.attempt.coordinatorEpoch + 1;
        const forgedPayload = JSON.parse(JSON.stringify(event.payload));
        forgedPayload.attempt.coordinatorEpoch = forgedEpoch;
        const forgedFence = {
          ...event.fence,
          coordinatorEpoch: forgedEpoch,
        };
        const forgedRequestDigest = transitionDigest(event.type, {
          runId,
          invocationId: released.invocation.invocationId,
          cursor: request.cursor,
          attemptId: released.attempt.attemptId,
          fencingToken: released.attempt.fencingToken,
          generation: released.attempt.generation,
          expectedVersion: claimed.run.version,
          transitionId: request.transitionId,
          reason: released.attempt.abandonment,
          actor: event.actor,
          coordinatorEpoch: forgedEpoch,
        });
        const forgedEvent = {
          ...event,
          request_digest: forgedRequestDigest,
          fence: forgedFence,
          payload: forgedPayload,
        };
        const forgedEventId = eventIdFor(forgedEvent);
        /** @param {string} sortKeyValue - Ledger sort key. @param {any[]} updates - Field updates. */
        const update = async (sortKeyValue, updates) =>
          await harness.db.update({
            tableName,
            keyName: 'run_id',
            keyValue: runId,
            sortKeyName: 'sort_key',
            sortKeyValue,
            updates,
          });
        await update(getEventSortKey(3), [
          { property: ['request_digest'], propertyValue: forgedRequestDigest },
          { property: ['fence'], propertyValue: forgedFence },
          { property: ['payload'], propertyValue: forgedPayload },
          { property: ['event_id'], propertyValue: forgedEventId },
        ]);
        await update(getTransitionSortKey(request.transitionId), [
          { property: ['request_digest'], propertyValue: forgedRequestDigest },
          { property: ['event_id'], propertyValue: forgedEventId },
        ]);
        await update(getAttemptProjectionSortKey(released.attempt.attemptId), [
          {
            property: ['coordinator_epoch'],
            propertyValue: forgedEpoch,
          },
          {
            property: ['data', 'coordinatorEpoch'],
            propertyValue: forgedEpoch,
          },
        ]);

        await expect(ledger.rebuildRun(runId)).rejects.toBeInstanceOf(
          ExecutionLedgerProjectionError,
        );
      } finally {
        await harness.cleanup();
      }
    });

    test.each(['start', 'release'])(
      '%s wins the conditional start-versus-release race without mixed authority',
      async (winnerKind) => {
        const harness = await createHarness(
          adapter,
          `claim-release-race-${winnerKind}`,
        );
        const tableName = `workflow-resilience-claim-release-race-${winnerKind}`;
        const runId = workflowRunId(
          `${adapter.name}-claim-release-race-${winnerKind}`,
        );
        try {
          const directLedger = createLedger(
            harness.db,
            tableName,
            harness.payloadStore,
          );
          const { claimed } = await createClaimedWorkflow(
            directLedger,
            runId,
            `claim-release-race-${winnerKind}-${adapter.name}`,
          );
          const startRequest = {
            runId,
            invocationId: claimed.invocation.invocationId,
            cursor: cursorGuard(claimed.workflowCursor),
            attemptId: claimed.attempt.attemptId,
            fencingToken: claimed.attempt.fencingToken,
            generation: claimed.attempt.generation,
            expectedVersion: claimed.run.version,
            transitionId: `claim-release-race-${winnerKind}-${adapter.name}-start`,
            actor: ACTOR,
            observedAt: BASE_OBSERVED_AT + 2,
          };
          const releaseRequest = workflowClaimReleaseRequest(
            runId,
            claimed,
            `claim-release-race-${winnerKind}-${adapter.name}-release`,
          );
          let injectWinner = true;
          /** @type {Record<string, any> | undefined} */
          let winner;
          const guardedDb = {
            ...harness.db,
            /** @param {import('../../src/core/lib/db/base.js').TransactionWriteParams} params - Losing transition. */
            async transactionWrite(params) {
              if (injectWinner) {
                injectWinner = false;
                winner =
                  winnerKind === 'start'
                    ? await directLedger.markWorkflowActivityStarted(
                        startRequest,
                      )
                    : await directLedger.abandonUnstartedWorkflowActivityAttempt(
                        releaseRequest,
                      );
              }
              return await harness.db.transactionWrite(params);
            },
          };
          const racingLedger = createLedger(
            guardedDb,
            tableName,
            harness.payloadStore,
          );

          await expect(
            winnerKind === 'start'
              ? racingLedger.abandonUnstartedWorkflowActivityAttempt(
                  releaseRequest,
                )
              : racingLedger.markWorkflowActivityStarted(startRequest),
          ).rejects.toBeInstanceOf(ExecutionLedgerConflictError);
          expect(winner).toBeDefined();
          await expect(directLedger.getEvents(runId)).resolves.toHaveLength(3);
          if (winnerKind === 'start') {
            await expect(directLedger.rebuildRun(runId)).resolves.toMatchObject(
              {
                run: { status: RunStatus.RUNNING, version: 3 },
                workflowCursor: {
                  disposition: 'ACTIVITY_RUNNING',
                  version: 3,
                },
                invocations: [
                  expect.objectContaining({
                    status: InvocationStatus.RUNNING,
                  }),
                ],
                attempts: [
                  expect.objectContaining({ status: AttemptStatus.STARTED }),
                ],
              },
            );
            await expect(listReadyWork(directLedger)).resolves.toMatchObject({
              items: [
                expect.objectContaining({
                  kind: ExecutionLedgerReadyWorkKind.RECOVERY,
                  runVersion: 3,
                  cursorVersion: 3,
                  attemptId: claimed.attempt.attemptId,
                }),
              ],
            });
          } else {
            await expect(directLedger.rebuildRun(runId)).resolves.toMatchObject(
              {
                run: { status: RunStatus.RUNNING, version: 3 },
                workflowCursor: {
                  disposition: 'ACTIVITY_RUNNABLE',
                  version: 3,
                },
                invocations: [
                  expect.objectContaining({
                    status: InvocationStatus.RUNNABLE,
                  }),
                ],
                attempts: [
                  expect.objectContaining({
                    status: AttemptStatus.ABANDONED,
                  }),
                ],
              },
            );
            await expect(listReadyWork(directLedger)).resolves.toMatchObject({
              items: [
                expect.objectContaining({
                  kind: ExecutionLedgerReadyWorkKind.ACTIVITY,
                  runVersion: 3,
                  cursorVersion: 3,
                }),
              ],
            });
          }
        } finally {
          await harness.cleanup();
        }
      },
    );

    test.each(['release', 'uncertain'])(
      '%s transaction failure preserves the exact prior workflow authority and permits retry',
      async (stage) => {
        const harness = await createHarness(
          adapter,
          `recovery-transaction-${stage}`,
        );
        const tableName = `workflow-resilience-recovery-transaction-${stage}`;
        const runId = workflowRunId(
          `${adapter.name}-recovery-transaction-${stage}`,
        );
        try {
          const directLedger = createLedger(
            harness.db,
            tableName,
            harness.payloadStore,
          );
          let request;
          if (stage === 'release') {
            const { claimed } = await createClaimedWorkflow(
              directLedger,
              runId,
              `recovery-transaction-${stage}-${adapter.name}`,
            );
            request = workflowClaimReleaseRequest(
              runId,
              claimed,
              `recovery-transaction-${stage}-${adapter.name}-transition`,
            );
          } else {
            const { started } = await createStartedWorkflow(
              directLedger,
              runId,
              `recovery-transaction-${stage}-${adapter.name}`,
            );
            request = workflowUncertaintyRequest(
              runId,
              started,
              `recovery-transaction-${stage}-${adapter.name}-transition`,
            );
          }
          const before = await directLedger.rebuildRun(runId);
          const readyBefore = await listReadyWork(directLedger);
          let failureObserved = false;
          const failingDb = {
            ...harness.db,
            /** @param {import('../../src/core/lib/db/base.js').TransactionWriteParams} _params - Rejected recovery transaction. */
            async transactionWrite(_params) {
              failureObserved = true;
              throw new Error('injected workflow recovery transaction failure');
            },
          };
          const failingLedger = createLedger(
            failingDb,
            tableName,
            harness.payloadStore,
          );

          await expect(
            stage === 'release'
              ? failingLedger.abandonUnstartedWorkflowActivityAttempt(request)
              : failingLedger.markWorkflowActivityAttemptUncertain(request),
          ).rejects.toThrow('injected workflow recovery transaction failure');
          expect(failureObserved).toBe(true);
          await expect(directLedger.rebuildRun(runId)).resolves.toEqual(before);
          await expect(listReadyWork(directLedger)).resolves.toEqual(
            readyBefore,
          );

          const retried =
            stage === 'release'
              ? await directLedger.abandonUnstartedWorkflowActivityAttempt(
                  request,
                )
              : await directLedger.markWorkflowActivityAttemptUncertain(
                  request,
                );
          expect(retried).toMatchObject({
            applied: true,
            workflowCursor: {
              disposition:
                stage === 'release'
                  ? 'ACTIVITY_RUNNABLE'
                  : 'ACTIVITY_UNCERTAIN',
            },
          });
        } finally {
          await harness.cleanup();
        }
      },
    );

    test.each(['release', 'uncertain'])(
      'corrupt RECOVERY work makes the %s transition fail atomically',
      async (stage) => {
        const harness = await createHarness(
          adapter,
          `recovery-ready-corruption-${stage}`,
        );
        const tableName = `workflow-resilience-recovery-ready-corruption-${stage}`;
        const runId = workflowRunId(
          `${adapter.name}-recovery-ready-corruption-${stage}`,
        );
        try {
          const ledger = createLedger(
            harness.db,
            tableName,
            harness.payloadStore,
          );
          let request;
          if (stage === 'release') {
            const { claimed } = await createClaimedWorkflow(
              ledger,
              runId,
              `recovery-ready-corruption-${stage}-${adapter.name}`,
            );
            request = workflowClaimReleaseRequest(
              runId,
              claimed,
              `recovery-ready-corruption-${stage}-${adapter.name}-transition`,
            );
          } else {
            const { started } = await createStartedWorkflow(
              ledger,
              runId,
              `recovery-ready-corruption-${stage}-${adapter.name}`,
            );
            request = workflowUncertaintyRequest(
              runId,
              started,
              `recovery-ready-corruption-${stage}-${adapter.name}-transition`,
            );
          }
          const before = await ledger.rebuildRun(runId);
          const ready = await listReadyWork(ledger);
          expect(ready.items).toHaveLength(1);
          await corruptReadyWorkVersion(harness.db, tableName, ready.items[0]);

          await expect(
            stage === 'release'
              ? ledger.abandonUnstartedWorkflowActivityAttempt(request)
              : ledger.markWorkflowActivityAttemptUncertain(request),
          ).rejects.toBeInstanceOf(ExecutionLedgerConflictError);
          await expect(ledger.rebuildRun(runId)).resolves.toEqual(before);
          await expect(ledger.getEvents(runId)).resolves.toHaveLength(
            stage === 'release' ? 2 : 3,
          );
        } finally {
          await harness.cleanup();
        }
      },
    );

    test('blocks a lost started attempt, replays the decision, and refuses dispatch or ordinary success', async () => {
      const harness = await createHarness(adapter, 'started-uncertainty');
      const tableName = 'workflow-resilience-started-uncertainty';
      const runId = workflowRunId(`${adapter.name}-started-uncertainty`);
      try {
        const ledger = createLedger(
          harness.db,
          tableName,
          harness.payloadStore,
        );
        const { started } = await createStartedWorkflow(
          ledger,
          runId,
          `started-uncertainty-${adapter.name}`,
        );
        const request = workflowUncertaintyRequest(
          runId,
          started,
          `started-uncertainty-${adapter.name}-uncertain`,
        );
        const observedAt = started.attempt.startedAt - 1;
        await expect(
          ledger.commitVerifiedWorkflowActivityTerminal({
            ...workflowSuccessRequest(runId, started, 'backdated', null),
            observedAt,
          }),
        ).rejects.toThrow(/terminal observation precedes durable state/);
        await expect(
          ledger.markWorkflowActivityAttemptUncertain({
            ...request,
            observedAt,
          }),
        ).rejects.toThrow(/uncertainty observation precedes durable state/);
        const uncertain =
          await ledger.markWorkflowActivityAttemptUncertain(request);
        const replayed =
          await ledger.markWorkflowActivityAttemptUncertain(request);

        expect(uncertain).toMatchObject({
          applied: true,
          receipt: { type: 'workflow-activity-became-uncertain' },
          run: { status: RunStatus.BLOCKED, version: 4, lastSequence: 4 },
          invocation: {
            status: InvocationStatus.UNCERTAIN,
            uncertainty: { code: 'runner-outcome-lost' },
          },
          attempt: {
            attemptId: started.attempt.attemptId,
            status: AttemptStatus.ABANDONED,
            abandonment: { code: 'runner-outcome-lost' },
          },
          workflowCursor: {
            invocationId: started.invocation.invocationId,
            continuationId: started.workflowCursor.continuationId,
            stepId: FIRST_STEP_ID,
            stepIndex: 0,
            disposition: 'ACTIVITY_UNCERTAIN',
            outputs: [],
            version: 4,
            lastSequence: 4,
          },
        });
        expect(replayed).toEqual({ ...uncertain, applied: false });
        await expect(
          ledger.markWorkflowActivityAttemptUncertain({
            ...request,
            reason: { code: 'different-uncertainty-reason' },
          }),
        ).rejects.toBeInstanceOf(ExecutionLedgerTransitionConflictError);
        await expect(listReadyWork(ledger)).resolves.toEqual({ items: [] });
        await expect(
          ledger.commitVerifiedWorkflowActivityTerminal(
            workflowSuccessRequest(
              runId,
              started,
              `started-uncertainty-${adapter.name}-ordinary-success`,
              { marker: 'must-not-advance' },
            ),
          ),
        ).rejects.toBeInstanceOf(ExecutionLedgerConflictError);
        await expect(
          ledger.claimWorkflowActivity({
            runId,
            invocationId: uncertain.invocation.invocationId,
            cursor: cursorGuard(uncertain.workflowCursor),
            fencingToken: `started-uncertainty-${adapter.name}-new-fence`,
            expectedGeneration: uncertain.invocation.generation,
            expectedVersion: uncertain.run.version,
            transitionId: `started-uncertainty-${adapter.name}-unsafe-claim`,
            actor: ACTOR,
            observedAt: BASE_OBSERVED_AT + 4,
          }),
        ).rejects.toBeInstanceOf(ExecutionLedgerConflictError);
        expect((await ledger.getEvents(runId)).map(({ type }) => type)).toEqual(
          [
            'workflow-run-created',
            'workflow-activity-claimed',
            'workflow-activity-started',
            'workflow-activity-became-uncertain',
          ],
        );
      } finally {
        await harness.cleanup();
      }
    });

    test.each(['success', 'uncertain'])(
      '%s wins the conditional success-versus-uncertainty race',
      async (winnerKind) => {
        const harness = await createHarness(
          adapter,
          `uncertainty-race-${winnerKind}`,
        );
        const tableName = `workflow-resilience-uncertainty-race-${winnerKind}`;
        const runId = workflowRunId(
          `${adapter.name}-uncertainty-race-${winnerKind}`,
        );
        try {
          const directLedger = createLedger(
            harness.db,
            tableName,
            harness.payloadStore,
          );
          const { started } = await createStartedWorkflow(
            directLedger,
            runId,
            `uncertainty-race-${winnerKind}-${adapter.name}`,
          );
          const successRequest = workflowSuccessRequest(
            runId,
            started,
            `uncertainty-race-${winnerKind}-${adapter.name}-success`,
            { marker: 'success-winner' },
          );
          const uncertaintyRequest = workflowUncertaintyRequest(
            runId,
            started,
            `uncertainty-race-${winnerKind}-${adapter.name}-uncertain`,
          );
          let injectWinner = true;
          /** @type {Record<string, any> | undefined} */
          let winner;
          const guardedDb = {
            ...harness.db,
            /** @param {import('../../src/core/lib/db/base.js').TransactionWriteParams} params - Losing transition. */
            async transactionWrite(params) {
              if (injectWinner) {
                injectWinner = false;
                winner =
                  winnerKind === 'success'
                    ? await directLedger.commitVerifiedWorkflowActivityTerminal(
                        successRequest,
                      )
                    : await directLedger.markWorkflowActivityAttemptUncertain(
                        uncertaintyRequest,
                      );
              }
              return await harness.db.transactionWrite(params);
            },
          };
          const racingLedger = createLedger(
            guardedDb,
            tableName,
            harness.payloadStore,
          );

          await expect(
            winnerKind === 'success'
              ? racingLedger.markWorkflowActivityAttemptUncertain(
                  uncertaintyRequest,
                )
              : racingLedger.commitVerifiedWorkflowActivityTerminal(
                  successRequest,
                ),
          ).rejects.toBeInstanceOf(ExecutionLedgerConflictError);
          expect(winner).toBeDefined();
          await expect(directLedger.getEvents(runId)).resolves.toHaveLength(4);
          if (winnerKind === 'success') {
            expect(winner).toMatchObject({
              run: { status: RunStatus.RUNNING },
              workflowCursor: { disposition: 'ACTIVITY_RUNNABLE' },
              nextInvocation: { status: InvocationStatus.RUNNABLE },
            });
            await expect(listReadyWork(directLedger)).resolves.toMatchObject({
              items: [
                expect.objectContaining({
                  kind: ExecutionLedgerReadyWorkKind.ACTIVITY,
                  stepId: SECOND_STEP_ID,
                }),
              ],
            });
          } else {
            expect(winner).toMatchObject({
              run: { status: RunStatus.BLOCKED },
              invocation: { status: InvocationStatus.UNCERTAIN },
              workflowCursor: { disposition: 'ACTIVITY_UNCERTAIN' },
            });
            await expect(listReadyWork(directLedger)).resolves.toEqual({
              items: [],
            });
          }
        } finally {
          await harness.cleanup();
        }
      },
    );

    test.each([
      {
        label: 'successor',
        definition: TWO_ACTIVITY_DEFINITION,
        expectedRunStatus: RunStatus.RUNNING,
        expectedDisposition: 'ACTIVITY_RUNNABLE',
      },
      {
        label: 'terminal',
        definition: ONE_ACTIVITY_DEFINITION,
        expectedRunStatus: RunStatus.COMPLETED,
        expectedDisposition: 'COMPLETED',
      },
    ])(
      'resolves uncertain completed evidence into one atomic $label decision and stable replay',
      async ({ label, definition, expectedRunStatus, expectedDisposition }) => {
        const harness = await createHarness(
          adapter,
          `uncertainty-resolution-${label}`,
        );
        const tableName = `workflow-resilience-uncertainty-resolution-${label}`;
        const runId = workflowRunId(
          `${adapter.name}-uncertainty-resolution-${label}`,
        );
        try {
          const ledger = createLedger(
            harness.db,
            tableName,
            harness.payloadStore,
          );
          const { started, uncertain } = await createUncertainWorkflow(
            ledger,
            runId,
            `uncertainty-resolution-${label}-${adapter.name}`,
            definition,
          );
          const result = { marker: `recovered-${label}` };
          const request = await workflowReconciliationRequest(
            ledger,
            runId,
            started,
            uncertain,
            `uncertainty-resolution-${label}-${adapter.name}-resolve`,
            result,
          );
          const retainedAttempt = await ledger.getAttempt(
            runId,
            started.invocation.invocationId,
            started.attempt.attemptId,
          );
          expect(retainedAttempt).toEqual(uncertain.attempt);

          await expect(
            ledger.reconcileUncertainWorkflowActivityAttempt({
              ...request,
              uncertaintyEventId: 'different-uncertainty-event',
              transitionId: `${request.transitionId}-wrong-link`,
              reconciliationId: `${request.reconciliationId}-wrong-link`,
            }),
          ).rejects.toBeInstanceOf(ExecutionLedgerConflictError);
          await expect(
            ledger.reconcileUncertainWorkflowActivityAttempt({
              ...request,
              cursor: {
                ...request.cursor,
                version: request.cursor.version + 1,
              },
              transitionId: `${request.transitionId}-wrong-cursor`,
              reconciliationId: `${request.reconciliationId}-wrong-cursor`,
            }),
          ).rejects.toBeInstanceOf(ExecutionLedgerConflictError);

          const reconciled =
            await ledger.reconcileUncertainWorkflowActivityAttempt(request);
          const replayed =
            await ledger.reconcileUncertainWorkflowActivityAttempt(request);
          const lateUncertaintyReplay =
            await ledger.markWorkflowActivityAttemptUncertain(
              workflowUncertaintyRequest(
                runId,
                started,
                `uncertainty-resolution-${label}-${adapter.name}-uncertain`,
              ),
            );
          expect(reconciled).toMatchObject({
            applied: true,
            receipt: { type: 'workflow-activity-uncertainty-reconciled' },
            run: { status: expectedRunStatus, version: 5, lastSequence: 5 },
            invocation: {
              invocationId: started.invocation.invocationId,
              status: InvocationStatus.COMPLETED,
              terminal: {
                type: 'completed',
                attemptId: started.attempt.attemptId,
              },
            },
            attempt: retainedAttempt,
            workflowCursor: {
              disposition: expectedDisposition,
              version: 5,
              lastSequence: 5,
              outputs: [
                {
                  stepId: FIRST_STEP_ID,
                  stepIndex: 0,
                  outputRef: reconciled.outputRef,
                },
              ],
            },
            outputRef: expect.objectContaining({
              payloadSchema: WORKFLOW_OUTPUT_PAYLOAD_SCHEMA,
            }),
          });
          expect(reconciled.invocation).not.toHaveProperty('uncertainty');
          expect(reconciled.attempt).toEqual(retainedAttempt);
          expect(reconciled.attempt).not.toHaveProperty('terminal');
          expect(reconciled.attempt).not.toHaveProperty('evidenceRef');
          expect(replayed).toMatchObject({
            applied: false,
            receipt: reconciled.receipt,
            workflowCursor: reconciled.workflowCursor,
            outputRef: reconciled.outputRef,
          });
          expect(lateUncertaintyReplay).toEqual({
            ...uncertain,
            applied: false,
          });
          await expect(
            ledger.reconcileUncertainWorkflowActivityAttempt({
              ...request,
              reason: { code: 'different-resolution-reason' },
            }),
          ).rejects.toBeInstanceOf(ExecutionLedgerTransitionConflictError);
          await expect(
            harness.payloadStore.readJson(reconciled.outputRef),
          ).resolves.toEqual({
            schemaVersion: 1,
            kind: 'workflowOutput',
            value: result,
          });
          await expect(
            ledger.getAttempt(
              runId,
              started.invocation.invocationId,
              started.attempt.attemptId,
            ),
          ).resolves.toEqual(retainedAttempt);
          const events = await ledger.getEvents(runId);
          expect(events).toHaveLength(5);
          expect(events[4]).toMatchObject({
            type: 'workflow-activity-uncertainty-reconciled',
            payload: {
              reconciliation: {
                reconciliationId: request.reconciliationId,
                uncertaintyEventId: request.uncertaintyEventId,
                uncertaintySequence: request.uncertaintySequence,
                evidenceRef: expect.objectContaining({
                  payloadSchema: 'wharfie.execution.activity-evidence.v1',
                }),
              },
            },
          });

          if (label === 'successor') {
            expect(reconciled).toMatchObject({
              nextInvocation: {
                activityId: SECOND_ACTIVITY_ID,
                status: InvocationStatus.RUNNABLE,
                generation: 0,
              },
            });
            await expect(listReadyWork(ledger)).resolves.toMatchObject({
              items: [
                expect.objectContaining({
                  runId,
                  kind: ExecutionLedgerReadyWorkKind.ACTIVITY,
                  runVersion: 5,
                  cursorVersion: 5,
                  invocationId: reconciled.nextInvocation.invocationId,
                  generation: 0,
                  stepId: SECOND_STEP_ID,
                  stepIndex: 1,
                }),
              ],
            });
            await ledger.claimWorkflowActivity({
              runId,
              invocationId: reconciled.nextInvocation.invocationId,
              cursor: cursorGuard(reconciled.workflowCursor),
              fencingToken: `uncertainty-resolution-${adapter.name}-successor-fence`,
              expectedGeneration: 0,
              expectedVersion: reconciled.run.version,
              transitionId: `uncertainty-resolution-${adapter.name}-successor-claim`,
              actor: ACTOR,
              observedAt: BASE_OBSERVED_AT + 5,
            });
            const lateReplay =
              await ledger.reconcileUncertainWorkflowActivityAttempt(request);
            expect(lateReplay).toEqual({ ...reconciled, applied: false });
          } else {
            expect(reconciled).not.toHaveProperty('nextInvocation');
            await expect(listReadyWork(ledger)).resolves.toEqual({
              items: [],
            });
          }
        } finally {
          await harness.cleanup();
        }
      },
    );

    test.each(['exact', 'conflicting'])(
      '%s same-transition uncertainty-resolution race preserves one durable winner',
      async (raceKind) => {
        const harness = await createHarness(
          adapter,
          `uncertainty-resolution-race-${raceKind}`,
        );
        const tableName = `workflow-resilience-uncertainty-resolution-race-${raceKind}`;
        const runId = workflowRunId(
          `${adapter.name}-uncertainty-resolution-race-${raceKind}`,
        );
        try {
          const directLedger = createLedger(
            harness.db,
            tableName,
            harness.payloadStore,
          );
          const { started, uncertain } = await createUncertainWorkflow(
            directLedger,
            runId,
            `uncertainty-resolution-race-${raceKind}-${adapter.name}`,
          );
          const transitionId = `uncertainty-resolution-race-${raceKind}-${adapter.name}-resolve`;
          const winnerRequest = await workflowReconciliationRequest(
            directLedger,
            runId,
            started,
            uncertain,
            transitionId,
            { marker: 'winner' },
          );
          const loserRequest =
            raceKind === 'exact'
              ? winnerRequest
              : {
                  ...winnerRequest,
                  evidence: completedEvidence(started.startFrame, {
                    marker: 'losing',
                  }),
                };
          const retainedAttempt = uncertain.attempt;
          let injectWinner = true;
          /** @type {Record<string, any> | undefined} */
          let winner;
          const guardedDb = {
            ...harness.db,
            /** @param {import('../../src/core/lib/db/base.js').TransactionWriteParams} params - Losing resolution. */
            async transactionWrite(params) {
              if (injectWinner) {
                injectWinner = false;
                winner =
                  await directLedger.reconcileUncertainWorkflowActivityAttempt(
                    winnerRequest,
                  );
              }
              return await harness.db.transactionWrite(params);
            },
          };
          const racingLedger = createLedger(
            guardedDb,
            tableName,
            harness.payloadStore,
          );

          if (raceKind === 'exact') {
            const loser =
              await racingLedger.reconcileUncertainWorkflowActivityAttempt(
                loserRequest,
              );
            expect(loser).toMatchObject({
              applied: false,
              workflowCursor: {
                disposition: 'ACTIVITY_RUNNABLE',
                stepId: SECOND_STEP_ID,
              },
              nextInvocation: winner?.nextInvocation,
              outputRef: winner?.outputRef,
            });
          } else {
            await expect(
              racingLedger.reconcileUncertainWorkflowActivityAttempt(
                loserRequest,
              ),
            ).rejects.toBeInstanceOf(ExecutionLedgerTransitionConflictError);
          }
          expect(winner).toMatchObject({
            applied: true,
            run: { status: RunStatus.RUNNING, version: 5 },
            workflowCursor: {
              disposition: 'ACTIVITY_RUNNABLE',
              stepId: SECOND_STEP_ID,
            },
            nextInvocation: { status: InvocationStatus.RUNNABLE },
            attempt: retainedAttempt,
          });
          await expect(directLedger.getEvents(runId)).resolves.toHaveLength(5);
          await expect(directLedger.rebuildRun(runId)).resolves.toMatchObject({
            head: { version: 5, sequence: 5 },
            workflowCursor: winner?.workflowCursor,
            attempts: [retainedAttempt],
          });
        } finally {
          await harness.cleanup();
        }
      },
    );

    test.each([
      'evidence-publication',
      'output-publication',
      'next-request-publication',
      'transaction',
    ])(
      '%s failure preserves blocked uncertainty and permits exact reconciliation retry',
      async (failureKind) => {
        const harness = await createHarness(
          adapter,
          `uncertainty-resolution-failure-${failureKind}`,
        );
        const tableName = `workflow-resilience-uncertainty-resolution-failure-${failureKind}`;
        const runId = workflowRunId(
          `${adapter.name}-uncertainty-resolution-failure-${failureKind}`,
        );
        try {
          const directLedger = createLedger(
            harness.db,
            tableName,
            harness.payloadStore,
          );
          const { started, uncertain } = await createUncertainWorkflow(
            directLedger,
            runId,
            `uncertainty-resolution-failure-${failureKind}-${adapter.name}`,
          );
          const request = await workflowReconciliationRequest(
            directLedger,
            runId,
            started,
            uncertain,
            `uncertainty-resolution-failure-${failureKind}-${adapter.name}-resolve`,
            { marker: 'retry-winner' },
          );
          const before = await directLedger.rebuildRun(runId);
          const readyBefore = await listReadyWork(directLedger);
          let failureObserved = false;
          let failingLedger;
          if (failureKind === 'transaction') {
            const failingDb = {
              ...harness.db,
              /** @param {import('../../src/core/lib/db/base.js').TransactionWriteParams} _params - Rejected resolution transaction. */
              async transactionWrite(_params) {
                failureObserved = true;
                throw new Error(
                  'injected workflow reconciliation transaction failure',
                );
              },
            };
            failingLedger = createLedger(
              failingDb,
              tableName,
              harness.payloadStore,
            );
          } else {
            const failedSchema =
              failureKind === 'evidence-publication'
                ? 'wharfie.execution.activity-evidence.v1'
                : failureKind === 'output-publication'
                  ? WORKFLOW_OUTPUT_PAYLOAD_SCHEMA
                  : WORKFLOW_ACTIVITY_REQUEST_PAYLOAD_SCHEMA;
            const failingPayloadStore = {
              /** @param {{value: unknown, payloadSchema: string}} input - Payload publication. */
              async putJson(input) {
                if (!failureObserved && input.payloadSchema === failedSchema) {
                  failureObserved = true;
                  throw new Error(
                    `injected workflow reconciliation ${failureKind} failure`,
                  );
                }
                return await harness.payloadStore.putJson(input);
              },
              /** @param {unknown} reference - Payload reference. */
              async readBytes(reference) {
                return await harness.payloadStore.readBytes(reference);
              },
            };
            failingLedger = createLedger(
              harness.db,
              tableName,
              failingPayloadStore,
            );
          }

          await expect(
            failingLedger.reconcileUncertainWorkflowActivityAttempt(request),
          ).rejects.toThrow('injected workflow reconciliation');
          expect(failureObserved).toBe(true);
          await expect(directLedger.rebuildRun(runId)).resolves.toEqual(before);
          await expect(listReadyWork(directLedger)).resolves.toEqual(
            readyBefore,
          );
          await expect(directLedger.getEvents(runId)).resolves.toHaveLength(4);

          const retried =
            await directLedger.reconcileUncertainWorkflowActivityAttempt(
              request,
            );
          expect(retried).toMatchObject({
            applied: true,
            run: { status: RunStatus.RUNNING, version: 5 },
            workflowCursor: {
              disposition: 'ACTIVITY_RUNNABLE',
              stepId: SECOND_STEP_ID,
            },
            nextInvocation: { status: InvocationStatus.RUNNABLE },
            attempt: uncertain.attempt,
          });
        } finally {
          await harness.cleanup();
        }
      },
    );

    test('tampered reconciliation evidence makes rebuild, replay, and successor claim fail closed', async () => {
      const harness = await createHarness(
        adapter,
        'uncertainty-resolution-evidence-tamper',
      );
      const tableName =
        'workflow-resilience-uncertainty-resolution-evidence-tamper';
      const runId = workflowRunId(
        `${adapter.name}-uncertainty-resolution-evidence-tamper`,
      );
      try {
        const ledger = createLedger(
          harness.db,
          tableName,
          harness.payloadStore,
        );
        const { started, uncertain } = await createUncertainWorkflow(
          ledger,
          runId,
          `uncertainty-resolution-evidence-tamper-${adapter.name}`,
        );
        const request = await workflowReconciliationRequest(
          ledger,
          runId,
          started,
          uncertain,
          `uncertainty-resolution-evidence-tamper-${adapter.name}-resolve`,
          { marker: 'winner' },
        );
        const reconciled =
          await ledger.reconcileUncertainWorkflowActivityAttempt(request);
        const event = (await ledger.getEvents(runId))[4];
        const evidenceRef = event?.payload?.reconciliation?.evidenceRef;
        expect(evidenceRef).toBeDefined();
        if (!evidenceRef) {
          throw new Error(
            'Expected retained workflow reconciliation evidence.',
          );
        }
        const evidencePath = harness.payloadStore.getPath(evidenceRef);
        const original = await fsp.readFile(evidencePath, 'utf8');
        const tampered = original.replace('"winner"', '"tamper"');
        expect(tampered).not.toBe(original);
        expect(Buffer.byteLength(tampered)).toBe(Buffer.byteLength(original));
        await fsp.writeFile(evidencePath, tampered, 'utf8');

        await expect(ledger.rebuildRun(runId)).rejects.toBeInstanceOf(
          ExecutionLedgerProjectionError,
        );
        await expect(
          ledger.reconcileUncertainWorkflowActivityAttempt(request),
        ).rejects.toBeInstanceOf(ExecutionLedgerProjectionError);
        await expect(
          ledger.claimWorkflowActivity({
            runId,
            invocationId: reconciled.nextInvocation.invocationId,
            cursor: cursorGuard(reconciled.workflowCursor),
            fencingToken: `uncertainty-resolution-evidence-tamper-${adapter.name}-fence`,
            expectedGeneration: 0,
            expectedVersion: reconciled.run.version,
            transitionId: `uncertainty-resolution-evidence-tamper-${adapter.name}-claim`,
            actor: ACTOR,
            observedAt: BASE_OBSERVED_AT + 5,
          }),
        ).rejects.toBeInstanceOf(ExecutionLedgerProjectionError);
      } finally {
        await harness.cleanup();
      }
    });

    test.each(['payload-publication', 'transaction'])(
      '%s failure preserves STARTED authority and permits exact retry',
      async (failureKind) => {
        const harness = await createHarness(adapter, failureKind);
        const tableName = `workflow-resilience-${failureKind}`;
        const runId = workflowRunId(`${adapter.name}-${failureKind}`);
        try {
          const directLedger = createLedger(
            harness.db,
            tableName,
            harness.payloadStore,
          );
          const { started } = await createStartedWorkflow(
            directLedger,
            runId,
            `${failureKind}-${adapter.name}`,
          );
          const request = workflowSuccessRequest(
            runId,
            started,
            `${failureKind}-${adapter.name}-success`,
            { marker: 'retry-winner' },
          );

          let failureObserved = false;
          let failingLedger;
          if (failureKind === 'payload-publication') {
            const failingPayloadStore = {
              /** @param {{value: unknown, payloadSchema: string}} input - Payload publication. */
              async putJson(input) {
                if (
                  !failureObserved &&
                  input.payloadSchema === WORKFLOW_OUTPUT_PAYLOAD_SCHEMA
                ) {
                  failureObserved = true;
                  throw new Error(
                    'injected workflow output publication failure',
                  );
                }
                return await harness.payloadStore.putJson(input);
              },
              /** @param {unknown} reference - Payload reference. */
              async readBytes(reference) {
                return await harness.payloadStore.readBytes(reference);
              },
            };
            failingLedger = createLedger(
              harness.db,
              tableName,
              failingPayloadStore,
            );
            await expect(
              failingLedger.commitVerifiedWorkflowActivityTerminal(request),
            ).rejects.toThrow('injected workflow output publication failure');
          } else {
            const failingDb = {
              ...harness.db,
              /** @param {import('../../src/core/lib/db/base.js').TransactionWriteParams} params - Rejected success transaction. */
              async transactionWrite(params) {
                if (!failureObserved) {
                  failureObserved = true;
                  throw new Error(
                    'injected workflow success transaction failure',
                  );
                }
                return await harness.db.transactionWrite(params);
              },
            };
            failingLedger = createLedger(
              failingDb,
              tableName,
              harness.payloadStore,
            );
            await expect(
              failingLedger.commitVerifiedWorkflowActivityTerminal(request),
            ).rejects.toThrow('injected workflow success transaction failure');
          }

          expect(failureObserved).toBe(true);
          await expectStartedAuthority(directLedger, runId, started);
          const retried =
            await directLedger.commitVerifiedWorkflowActivityTerminal(request);
          expect(retried).toMatchObject({
            applied: true,
            run: { status: RunStatus.RUNNING, version: 4 },
            workflowCursor: {
              disposition: 'ACTIVITY_RUNNABLE',
              stepId: SECOND_STEP_ID,
              version: 4,
            },
            nextInvocation: {
              invocationId: retried.workflowCursor.invocationId,
              status: InvocationStatus.RUNNABLE,
            },
            outputRef: expect.objectContaining({
              payloadSchema: WORKFLOW_OUTPUT_PAYLOAD_SCHEMA,
            }),
          });
          await expect(directLedger.getEvents(runId)).resolves.toHaveLength(4);
        } finally {
          await harness.cleanup();
        }
      },
    );

    test.each(['claim', 'success'])(
      'corrupt current ready work makes the %s replacement fail atomically',
      async (stage) => {
        const harness = await createHarness(adapter, `ready-${stage}`);
        const tableName = `workflow-resilience-ready-${stage}`;
        const runId = workflowRunId(`${adapter.name}-ready-${stage}`);
        try {
          const ledger = createLedger(
            harness.db,
            tableName,
            harness.payloadStore,
          );
          let mutation;
          let expectedState;
          if (stage === 'claim') {
            const created = await ledger.createWorkflowRun({
              runId,
              appId: APP_ID,
              revisionId: REVISION_ID,
              workflowId: WORKFLOW_ID,
              definition: TWO_ACTIVITY_DEFINITION,
              input: { scenario: `ready-${stage}` },
              transitionId: `ready-${stage}-${adapter.name}-create`,
              actor: ACTOR,
              observedAt: BASE_OBSERVED_AT,
            });
            expectedState = await ledger.rebuildRun(runId);
            mutation = () =>
              ledger.claimWorkflowActivity({
                runId,
                invocationId: created.invocation.invocationId,
                cursor: cursorGuard(created.workflowCursor),
                fencingToken: `ready-${stage}-${adapter.name}-fence`,
                expectedGeneration: 0,
                expectedVersion: created.run.version,
                transitionId: `ready-${stage}-${adapter.name}-claim`,
                actor: ACTOR,
                observedAt: BASE_OBSERVED_AT + 1,
              });
          } else {
            const { started } = await createStartedWorkflow(
              ledger,
              runId,
              `ready-${stage}-${adapter.name}`,
            );
            expectedState = await ledger.rebuildRun(runId);
            const request = workflowSuccessRequest(
              runId,
              started,
              `ready-${stage}-${adapter.name}-success`,
              { marker: 'ready-corruption' },
            );
            mutation = () =>
              ledger.commitVerifiedWorkflowActivityTerminal(request);
          }

          const ready = await listReadyWork(ledger);
          expect(ready.items).toHaveLength(1);
          await corruptReadyWorkVersion(harness.db, tableName, ready.items[0]);

          await expect(mutation()).rejects.toBeInstanceOf(
            ExecutionLedgerConflictError,
          );
          await expect(ledger.rebuildRun(runId)).resolves.toEqual(
            expectedState,
          );
          await expect(ledger.getEvents(runId)).resolves.toHaveLength(
            stage === 'claim' ? 1 : 3,
          );
        } finally {
          await harness.cleanup();
        }
      },
    );

    test.each(['exact', 'conflicting'])(
      '%s same-transition success race preserves the durable winner',
      async (raceKind) => {
        const harness = await createHarness(adapter, `race-${raceKind}`);
        const tableName = `workflow-resilience-race-${raceKind}`;
        const runId = workflowRunId(`${adapter.name}-race-${raceKind}`);
        try {
          const directLedger = createLedger(
            harness.db,
            tableName,
            harness.payloadStore,
          );
          const { started } = await createStartedWorkflow(
            directLedger,
            runId,
            `race-${raceKind}-${adapter.name}`,
          );
          const transitionId = `race-${raceKind}-${adapter.name}-success`;
          const winnerRequest = workflowSuccessRequest(
            runId,
            started,
            transitionId,
            { marker: 'winner' },
          );
          const loserRequest =
            raceKind === 'exact'
              ? winnerRequest
              : workflowSuccessRequest(runId, started, transitionId, {
                  marker: 'losing',
                });
          let injectWinner = true;
          /** @type {Record<string, any> | undefined} */
          let winner;
          const guardedDb = {
            ...harness.db,
            /** @param {import('../../src/core/lib/db/base.js').TransactionWriteParams} params - Losing transaction. */
            async transactionWrite(params) {
              if (injectWinner) {
                injectWinner = false;
                winner =
                  await directLedger.commitVerifiedWorkflowActivityTerminal(
                    winnerRequest,
                  );
              }
              return await harness.db.transactionWrite(params);
            },
          };
          const racingLedger = createLedger(
            guardedDb,
            tableName,
            harness.payloadStore,
          );

          if (raceKind === 'exact') {
            const loser =
              await racingLedger.commitVerifiedWorkflowActivityTerminal(
                loserRequest,
              );
            expect(loser).toMatchObject({
              applied: false,
              workflowCursor: {
                disposition: 'ACTIVITY_RUNNABLE',
                stepId: SECOND_STEP_ID,
                version: 4,
              },
              outputRef: winner?.outputRef,
              nextInvocation: winner?.nextInvocation,
            });
          } else {
            await expect(
              racingLedger.commitVerifiedWorkflowActivityTerminal(loserRequest),
            ).rejects.toBeInstanceOf(ExecutionLedgerTransitionConflictError);
          }

          expect(winner).toMatchObject({
            applied: true,
            workflowCursor: {
              disposition: 'ACTIVITY_RUNNABLE',
              stepId: SECOND_STEP_ID,
            },
          });
          if (!winner) throw new Error('Expected the injected durable winner.');
          await expect(
            harness.payloadStore.readJson(winner.outputRef),
          ).resolves.toEqual({
            schemaVersion: 1,
            kind: 'workflowOutput',
            value: { marker: 'winner' },
          });
          await expect(directLedger.getEvents(runId)).resolves.toHaveLength(4);
          await expect(directLedger.rebuildRun(runId)).resolves.toMatchObject({
            head: { version: 4, sequence: 4 },
            workflowCursor: winner.workflowCursor,
          });
        } finally {
          await harness.cleanup();
        }
      },
    );

    test('tampered workflow output makes rebuild, replay, and successor claim fail closed', async () => {
      const harness = await createHarness(adapter, 'output-tamper');
      const tableName = 'workflow-resilience-output-tamper';
      const runId = workflowRunId(`${adapter.name}-output-tamper`);
      try {
        const ledger = createLedger(
          harness.db,
          tableName,
          harness.payloadStore,
        );
        const { started } = await createStartedWorkflow(
          ledger,
          runId,
          `output-tamper-${adapter.name}`,
        );
        const request = workflowSuccessRequest(
          runId,
          started,
          `output-tamper-${adapter.name}-success`,
          { marker: 'winner' },
        );
        const succeeded =
          await ledger.commitVerifiedWorkflowActivityTerminal(request);
        expect(succeeded.nextInvocation).toBeDefined();

        const outputPath = harness.payloadStore.getPath(succeeded.outputRef);
        const original = await fsp.readFile(outputPath, 'utf8');
        const tampered = original.replace('"winner"', '"tamper"');
        expect(tampered).not.toBe(original);
        expect(Buffer.byteLength(tampered)).toBe(Buffer.byteLength(original));
        await fsp.writeFile(outputPath, tampered, 'utf8');

        await expect(ledger.rebuildRun(runId)).rejects.toBeInstanceOf(
          ExecutionLedgerProjectionError,
        );
        await expect(
          ledger.commitVerifiedWorkflowActivityTerminal(request),
        ).rejects.toBeInstanceOf(ExecutionLedgerProjectionError);
        await expect(
          ledger.claimWorkflowActivity({
            runId,
            invocationId: succeeded.nextInvocation.invocationId,
            cursor: cursorGuard(succeeded.workflowCursor),
            fencingToken: `output-tamper-${adapter.name}-next-fence`,
            expectedGeneration: 0,
            expectedVersion: succeeded.run.version,
            transitionId: `output-tamper-${adapter.name}-next-claim`,
            actor: ACTOR,
            observedAt: BASE_OBSERVED_AT + 4,
          }),
        ).rejects.toBeInstanceOf(ExecutionLedgerProjectionError);
      } finally {
        await harness.cleanup();
      }
    });
  });
}

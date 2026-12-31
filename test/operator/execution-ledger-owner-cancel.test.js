/* eslint-env jest */
/* eslint-disable jsdoc/require-jsdoc */

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { describe, expect, it } from '@jest/globals';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  AttemptStatus,
  InvocationStatus,
  RunStatus,
  WorkflowSignalWaitStatus,
  WorkflowTimerStatus,
  createExecutionLedger,
} from '../../src/core/lib/db/tables/execution-ledger.js';
import { createCoordinatorAuthority } from '../../src/core/lib/db/tables/coordinator-authority.js';
import {
  LedgerServiceOwnerKind,
  createLedgerServiceOwnership,
} from '../../src/core/lib/db/tables/ledger-service-lifecycle.js';
import { createWorkflowRunId } from '../../src/core/lib/ledger/workflow-execution-contract.js';
import { resolveExecutionPayloadStoreId } from '../../src/core/lib/config/db.js';
import { createLocalExecutionPayloadStore } from '../../src/core/lib/payload-store/local.js';
import { ActivityProtocolTranscriptValidator } from '../../src/core/runtime/activity-protocol.js';
import { openHostedControlDb } from '../helpers/hosted-control-store.js';
import {
  MANUAL_LEDGER_INVOCATION_ID,
  createManualLedgerRunId,
  runManualLedgerActivity,
} from '../../src/core/runtime/manual-ledger-run.js';
import { EXECUTION_LEDGER_CANCEL_OWNER_COMMAND } from '../../src/core/runtime/operator/execution-ledger-operator.js';
import { withExecutionLedger } from '../../src/core/runtime/operator/execution-ledger-store.js';
import { createLocalOwnerCommandServer } from '../../src/core/runtime/operator/local-owner-command.js';
import { acquireLocalLedgerServiceSession } from '../../src/core/runtime/services/ledger-service.js';
import { deliverWorkflowLedgerSignal } from '../../src/core/runtime/workflow-ledger-continuation.js';
import {
  requestWorkflowLedgerRunCancellation,
  runWorkflowLedgerActivity,
} from '../../src/core/runtime/workflow-ledger-run.js';

const REVISION_ID = `wrv1_${'A'.repeat(43)}`;
// Most cases assert routing and durable outcomes, not the 1.5 s default bound,
// which a loaded host can exceed and so turn a real answer into 'unconfirmed'.
const OWNER_COMMAND_TIMEOUT_MS = 10_000;
const EXECUTION_LEDGER_OPERATOR_MODULE_URL = new URL(
  '../../src/core/runtime/operator/execution-ledger-operator.js',
  import.meta.url,
).href;

const EXTERNAL_CANCELLATION_CLIENT = `
  const { cancelExecutionLedgerRun } = await import(process.argv[1]);
  try {
    const result = await cancelExecutionLedgerRun(JSON.parse(process.argv[2]));
    process.stdout.write(JSON.stringify({ ok: true, result }));
  } catch (error) {
    const candidate = error && typeof error === 'object' ? error : {};
    process.stdout.write(JSON.stringify({
      ok: false,
      error: {
        name: error instanceof Error ? error.name : 'Error',
        message: error instanceof Error ? error.message : String(error),
        ...(typeof candidate.runId === 'string' ? { runId: candidate.runId } : {}),
        ...(typeof candidate.expectedAppId === 'string'
          ? { expectedAppId: candidate.expectedAppId }
          : {}),
      },
    }));
  }
`;

/**
 * Invoke the public cancellation client in a distinct process. Its preflight
 * reads go through the store host before it contacts the command endpoint.
 * @param {Record<string, any>} options
 * @returns {Promise<{ok: true, result: Record<string, any>} | {ok: false, error: {name: string, message: string, runId?: string, expectedAppId?: string}}>}
 */
async function cancelFromExternalProcess(options) {
  const timeoutMs = options.timeoutMs ?? OWNER_COMMAND_TIMEOUT_MS;
  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      EXTERNAL_CANCELLATION_CLIENT,
      EXECUTION_LEDGER_OPERATOR_MODULE_URL,
      JSON.stringify({ ...options, timeoutMs }),
    ],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      // Allow for CLI startup and the store preflight before the command.
      timeout: Math.max(15_000, timeoutMs + 10_000),
      killSignal: 'SIGKILL',
    },
  );
  const stdout = child.stdout;
  const stderr = child.stderr;
  if (!stdout || !stderr) {
    child.kill('SIGKILL');
    throw new Error('External cancellation helper did not expose pipes.');
  }
  let output = '';
  let errors = '';
  stdout.on('data', (chunk) => {
    output += String(chunk);
  });
  stderr.on('data', (chunk) => {
    errors += String(chunk);
  });
  const [code, signal] = await once(child, 'close');
  if (code !== 0 || signal !== null) {
    throw new Error(
      `External cancellation helper failed (code ${code}, signal ${signal}): ${errors} ${output}`,
    );
  }
  try {
    return JSON.parse(output);
  } catch {
    throw new Error(
      `External cancellation helper returned invalid JSON: ${errors}`,
    );
  }
}

/**
 * @param {Record<string, any>} options
 * @returns {Promise<Record<string, any>>}
 */
async function externalCancellationResult(options) {
  const response = await cancelFromExternalProcess(options);
  if (response.ok) return response.result;
  throw new Error(
    `External cancellation helper rejected the request: ${response.error.name}: ${response.error.message}`,
  );
}

/**
 * @param {string} root
 * @param {string} tableName
 * @returns {{adapterName: 'lmdb', controlPath: string, tableName: string, payloadPath: string, payloadStoreId: string, sessionPath: string}}
 */
function createConfiguration(root, tableName) {
  const controlPath = path.join(root, 'control');
  const payloadPath = path.join(controlPath, 'execution-payloads');
  return {
    adapterName: 'lmdb',
    controlPath,
    tableName,
    payloadPath,
    payloadStoreId: resolveExecutionPayloadStoreId(payloadPath),
    sessionPath: path.join(root, 'ledger-service-sessions'),
  };
}

/**
 * @param {ReturnType<typeof createConfiguration>} configuration
 */
async function createLedger(configuration) {
  const { db, close } = await openHostedControlDb(configuration.controlPath);
  try {
    const ledger = createExecutionLedger({
      db,
      tableName: configuration.tableName,
      payloadStore: createLocalExecutionPayloadStore({
        path: configuration.payloadPath,
        storeId: configuration.payloadStoreId,
      }),
    });
    return { db, ledger, close };
  } catch (error) {
    await close();
    throw error;
  }
}

/**
 * @param {Readonly<Record<string, any>>} start
 * @param {Record<string, any>} reason
 * @returns {Record<string, any>}
 */
function cancelledEvidence(start, reason) {
  const transcript = new ActivityProtocolTranscriptValidator();
  const acceptedStart = transcript.acceptHostFrame(start);
  const cancel = transcript.acceptHostFrame({
    protocol: 'wharfie.activity',
    protocolVersion: 1,
    type: 'cancel',
    attemptId: start.attemptId,
    reason,
  });
  const terminal = transcript.acceptComponentFrame({
    protocol: 'wharfie.activity',
    protocolVersion: 1,
    type: 'cancelled',
    attemptId: start.attemptId,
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

/**
 * @param {Readonly<Record<string, any>>} start
 * @returns {Record<string, any>}
 */
function completedEvidence(start) {
  const transcript = new ActivityProtocolTranscriptValidator();
  const acceptedStart = transcript.acceptHostFrame(start);
  const terminal = transcript.acceptComponentFrame({
    protocol: 'wharfie.activity',
    protocolVersion: 1,
    type: 'completed',
    attemptId: start.attemptId,
    sequence: 1,
    result: { ok: true, secret: 'terminal-secret' },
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
 * @param {import('../../src/core/lib/db/tables/execution-ledger.js').ExecutionLedgerStore} ledger
 * @param {{appId: string, idempotencyKey: string}} options
 * @returns {Promise<string>}
 */
async function seedRunnableManualRun(ledger, options) {
  const runId = createManualLedgerRunId(options);
  await ledger.createManualRun({
    runId,
    appId: options.appId,
    revisionId: REVISION_ID,
    invocationId: MANUAL_LEDGER_INVOCATION_ID,
    activityId: 'work',
    input: { credential: 'input-secret' },
    callerMetadata: { credential: 'caller-secret' },
    transitionId: `create:${options.idempotencyKey}`,
    actor: { kind: 'local', id: 'test' },
  });
  return runId;
}

/**
 * @param {import('../../src/core/lib/db/tables/execution-ledger.js').ExecutionLedgerStore} ledger
 * @param {{appId: string, idempotencyKey: string}} options
 * @param {{id: string, kind: 'signal'} | {id: string, kind: 'timer', delayMs: number}} [wait]
 * @returns {Promise<string>}
 */
async function seedWorkflowRun(ledger, options, wait) {
  const runId = createWorkflowRunId(options);
  await ledger.createWorkflowRun({
    runId,
    appId: options.appId,
    revisionId: REVISION_ID,
    workflowId: 'main',
    definition: {
      steps: [
        ...(wait ? [wait] : []),
        {
          id: 'work',
          kind: 'activity',
          activity: 'work',
          input: { kind: 'workflow-input' },
        },
      ],
    },
    input: { credential: 'workflow-input-secret' },
    callerMetadata: { credential: 'workflow-caller-secret' },
    transitionId: `create:${options.idempotencyKey}`,
    actor: { kind: 'local', id: 'test' },
  });
  return runId;
}

/**
 * @param {import('../../src/core/lib/db/tables/execution-ledger.js').ExecutionLedgerStore} ledger
 * @param {{appId: string, idempotencyKey: string}} options
 * @returns {Promise<string>}
 */
async function seedCompletedManualRun(ledger, options) {
  const runId = await seedRunnableManualRun(ledger, options);
  const created = await ledger.rebuildRun(runId);
  if (!created) throw new Error('Expected seeded manual run.');
  const claim = await ledger.claimInvocation({
    runId,
    invocationId: MANUAL_LEDGER_INVOCATION_ID,
    fencingToken: 'seed-fence',
    expectedGeneration: 0,
    expectedVersion: created.run.version,
    transitionId: `claim:${options.idempotencyKey}`,
    actor: { kind: 'local', id: 'test' },
  });
  if (!claim.attempt) throw new Error('Expected seeded manual attempt.');
  const started = await ledger.markAttemptStarted({
    runId,
    invocationId: MANUAL_LEDGER_INVOCATION_ID,
    attemptId: claim.attempt.attemptId,
    fencingToken: claim.attempt.fencingToken,
    generation: claim.attempt.generation,
    expectedVersion: claim.run.version,
    transitionId: `start:${options.idempotencyKey}`,
    actor: { kind: 'local', id: 'test' },
  });
  await ledger.commitVerifiedAttemptTerminal({
    runId,
    invocationId: MANUAL_LEDGER_INVOCATION_ID,
    attemptId: claim.attempt.attemptId,
    fencingToken: claim.attempt.fencingToken,
    generation: claim.attempt.generation,
    expectedVersion: started.run.version,
    transitionId: `terminal:${options.idempotencyKey}`,
    actor: { kind: 'local', id: 'test' },
    evidence: completedEvidence(started.startFrame),
  });
  return runId;
}

/**
 * @param {ReturnType<typeof createConfiguration>} configuration
 * @param {{db: import('../../src/core/lib/db/base.js').DBClient, ledger: import('../../src/core/lib/db/tables/execution-ledger.js').ExecutionLedgerStore, appId: string, runId: string}} options
 * @returns {Promise<{runner: Promise<Record<string, any>>, stop: () => Promise<void>, getAbortView: () => Record<string, any> | undefined, receivedRunIds: string[], ownerSessionId: string, ownerCommandEndpoint: string}>}
 */
async function startActiveManualOwner(configuration, options) {
  const ownership = createLedgerServiceOwnership({
    db: options.db,
    tableName: configuration.tableName,
  });
  const owner = await acquireLocalLedgerServiceSession({
    appId: options.appId,
    ownership,
    sessionRoot: configuration.sessionPath,
  });
  /** @type {import('../../src/core/runtime/manual-ledger-run.js').ManualLedgerActiveAttemptCancellationPort | undefined} */
  let activePort;
  /** @type {Record<string, any> | undefined} */
  let abortView;
  /** @type {string[]} */
  const receivedRunIds = [];
  /** @type {(value: void | PromiseLike<void>) => void} */
  let resolveExecutionStarted;
  /** @type {Promise<void>} */
  const executionStarted = new Promise((resolve) => {
    resolveExecutionStarted = resolve;
  });

  const server = await createLocalOwnerCommandServer({
    timeoutMs: OWNER_COMMAND_TIMEOUT_MS,
    session: owner.commandSession,
    isCurrentOwner: async () => {
      const current = await ownership.getOwnership({
        serviceId: owner.ownership.serviceId,
      });
      return (
        current?.serviceId === owner.ownership.serviceId &&
        current?.sessionId === owner.ownership.sessionId &&
        current?.generation === owner.ownership.generation &&
        current?.scopeId === owner.ownership.scopeId &&
        current?.principalId === owner.ownership.principalId
      );
    },
    handleCommand: async (command) => {
      receivedRunIds.push(command.request.runId);
      const port = activePort;
      if (
        command.command !== EXECUTION_LEDGER_CANCEL_OWNER_COMMAND ||
        !port ||
        command.request.runId !== port.runId
      ) {
        return {
          outcome: 'owner-not-ready',
          delivery: 'not-delivered',
          runStatus: 'RUNNING',
          invocationStatus: 'RUNNING',
          reason: 'must-not-leave-owner',
          sessionId: owner.sessionId,
          endpoint: owner.ownerCommandEndpoint,
        };
      }
      const cancellation = await port.requestCancellation({
        requestId: command.requestId,
      });
      return {
        outcome: cancellation.outcome,
        delivery: cancellation.signalDelivered ? 'started' : 'not-delivered',
        runStatus: cancellation.run.status,
        invocationStatus: cancellation.invocation.status,
        reason: 'must-not-leave-owner',
        sessionId: owner.sessionId,
        endpoint: owner.ownerCommandEndpoint,
        fencingToken: port.fencingToken,
      };
    },
  }).catch(async (error) => {
    await owner.release();
    throw error;
  });

  const runner = runManualLedgerActivity({
    ledger: options.ledger,
    runId: options.runId,
    appId: options.appId,
    revisionId: REVISION_ID,
    activityId: 'work',
    input: { credential: 'input-secret' },
    callerMetadata: { credential: 'caller-secret' },
    actor: { kind: 'local', id: 'manual-owner' },
    ownerCancellation: {
      actor: { kind: 'local', id: 'owner-command' },
      reason: {
        code: 'owner-cancel-requested',
        name: 'OwnerCancellationRequested',
        message: 'owner-command-reason-secret',
        details: { credential: 'owner-command-details-secret' },
      },
    },
    registerActiveAttemptCancellationPort: (port) => {
      activePort = port;
      return () => {
        if (activePort === port) activePort = undefined;
      };
    },
    executeAttempt: async (start, { signal }) => {
      if (!activePort) throw new Error('Missing active cancellation port.');
      signal.throwIfAborted();
      await new Promise((resolve, reject) => {
        const observeAbort = () => {
          Promise.resolve(options.ledger.rebuildRun(options.runId))
            .then((view) => {
              abortView = view || undefined;
              resolve(undefined);
            })
            .catch(reject);
        };
        signal.addEventListener('abort', observeAbort, { once: true });
        resolveExecutionStarted();
      });
      if (!abortView?.run.cancellationRequest) {
        throw new Error(
          'The active attempt observed AbortSignal before cancellation persisted.',
        );
      }
      return cancelledEvidence(start, abortView.run.cancellationRequest.reason);
    },
  }).then((outcome) => {
    // The durable runner records an execution error instead of rejecting.
    if (outcome.invocation.uncertainty) {
      throw new Error(
        `Manual run ${options.runId} became uncertain: ${JSON.stringify(outcome.invocation.uncertainty)}`,
      );
    }
    return outcome;
  });
  // Keep async runner rejections observed after dispatch readiness resolves.
  runner.catch(() => undefined);
  // A failed setup can settle the runner without ever registering a port.
  try {
    const early = await Promise.race([executionStarted, runner]);
    if (early) {
      throw new Error(
        `Manual run ${options.runId} ended before dispatch: ${early.run.status}.`,
      );
    }
  } catch (error) {
    try {
      await server.close();
    } finally {
      await owner.release();
    }
    throw error;
  }

  return {
    runner,
    getAbortView: () => abortView,
    receivedRunIds,
    ownerSessionId: owner.sessionId,
    ownerCommandEndpoint: owner.ownerCommandEndpoint,
    stop: async () => {
      if (activePort) {
        try {
          await activePort.requestCancellation({
            requestId: 'cleanup-owner-cancellation',
          });
        } catch {
          // The runner may have reached a terminal while test cleanup began.
        }
      }
      try {
        await runner;
      } catch {
        // The assertion path reports runner failures; cleanup only releases
        // the private server/session resources.
      }
      try {
        await server.close();
      } finally {
        await owner.release();
      }
    },
  };
}

describe('execution-ledger local owner cancellation operator', () => {
  it('routes only the exact active run, persists before abort, and redacts owner-only data', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'wharfie-owner-cancel-'));
    const configuration = createConfiguration(root, 'owner-cancel-test');
    const appId = 'owner-cancel-demo';
    const { db, ledger, close } = await createLedger(configuration);
    /** @type {Awaited<ReturnType<typeof startActiveManualOwner>> | undefined} */
    let host;
    try {
      const activeRunId = createManualLedgerRunId({
        appId,
        idempotencyKey: 'active-run',
      });
      const inactiveRunId = await seedRunnableManualRun(ledger, {
        appId,
        idempotencyKey: 'inactive-run',
      });
      const inactiveBefore = await ledger.rebuildRun(inactiveRunId);
      host = await startActiveManualOwner(configuration, {
        db,
        ledger,
        appId,
        runId: activeRunId,
      });
      await expect(
        externalCancellationResult({
          runId: inactiveRunId,
          requestId: 'cancel-inactive-run',
          configuration,
        }),
      ).resolves.toEqual({
        schemaVersion: 1,
        kind: 'wharfie.execution-ledger.cancel',
        runId: inactiveRunId,
        requestId: 'cancel-inactive-run',
        outcome: 'owner-not-ready',
        delivery: 'not-delivered',
        runStatus: RunStatus.RUNNING,
        invocationStatus: InvocationStatus.RUNNABLE,
      });
      expect(host.getAbortView()).toBeUndefined();
      await expect(ledger.rebuildRun(inactiveRunId)).resolves.toEqual(
        inactiveBefore,
      );

      const response = await externalCancellationResult({
        runId: activeRunId,
        requestId: 'cancel-active-run',
        configuration,
      });
      expect(response).toEqual({
        schemaVersion: 1,
        kind: 'wharfie.execution-ledger.cancel',
        runId: activeRunId,
        requestId: 'cancel-active-run',
        outcome: 'cancellation-requested',
        delivery: 'started',
        runStatus: RunStatus.RUNNING,
        invocationStatus: InvocationStatus.RUNNING,
      });
      expect(host.receivedRunIds).toEqual([inactiveRunId, activeRunId]);

      // The owner response acknowledges signal delivery. The abort listener's
      // asynchronous ledger read completes before the runner settles, so wait
      // for that boundary before inspecting its captured pre-terminal view.
      await expect(host.runner).resolves.toMatchObject({
        run: { status: RunStatus.CANCELLED },
        invocation: { status: InvocationStatus.CANCELLED },
        attempt: { status: AttemptStatus.CANCELLED },
      });
      const abortView = host.getAbortView();
      expect(abortView).toMatchObject({
        run: {
          status: RunStatus.RUNNING,
          cancellationRequest: {
            requestId: 'cancel-active-run',
            reason: {
              message: 'owner-command-reason-secret',
              details: { credential: 'owner-command-details-secret' },
            },
          },
        },
        invocations: [
          expect.objectContaining({ status: InvocationStatus.RUNNING }),
        ],
        attempts: [expect.objectContaining({ status: AttemptStatus.STARTED })],
        events: expect.arrayContaining([
          expect.objectContaining({
            type: 'manual-cancellation-requested',
          }),
        ]),
      });
      const cancellationEvent = abortView?.events.find(
        (/** @type {Record<string, any>} */ event) =>
          event.type === 'manual-cancellation-requested',
      );
      expect(cancellationEvent?.transition_id).toMatch(
        /^wlc_[A-Za-z0-9_-]{43}$/,
      );
      expect(cancellationEvent?.transition_id).not.toBe('cancel-active-run');
      const serialized = JSON.stringify(response);
      expect(serialized).not.toContain('owner-command-reason-secret');
      expect(serialized).not.toContain('owner-command-details-secret');
      expect(serialized).not.toContain('input-secret');
      expect(serialized).not.toContain('caller-secret');
      expect(serialized).not.toContain('must-not-leave-owner');
      expect(serialized).not.toContain(host.ownerSessionId);
      expect(serialized).not.toContain(host.ownerCommandEndpoint);
    } finally {
      await host?.stop();
      await close();
      rmSync(root, { recursive: true, force: true });
    }
  }, 40_000);

  it('routes runnable workflow cancellation through a live resident and replays locally', async () => {
    const root = mkdtempSync(
      path.join(os.tmpdir(), 'wharfie-owner-workflow-cancel-'),
    );
    const configuration = createConfiguration(
      root,
      'owner-workflow-cancel-test',
    );
    const appId = 'owner-workflow-cancel-demo';
    const { db, ledger, close } = await createLedger(configuration);
    const ownership = createLedgerServiceOwnership({
      db,
      tableName: configuration.tableName,
    });
    const authorityStore = createCoordinatorAuthority({
      db,
      tableName: configuration.tableName,
    });
    /** @type {Awaited<ReturnType<typeof acquireLocalLedgerServiceSession>> | undefined} */
    let owner;
    /** @type {Awaited<ReturnType<typeof createLocalOwnerCommandServer>> | undefined} */
    let server;
    /** @type {import('../../src/core/lib/db/tables/coordinator-authority.js').CoordinatorAuthoritySnapshot | undefined} */
    let heldAuthority;
    try {
      const runId = await seedWorkflowRun(ledger, {
        appId,
        idempotencyKey: 'resident-routed-workflow',
      });
      const waiting = await seedWorkflowRun(
        ledger,
        { appId, idempotencyKey: 'signal-before-cancel' },
        { id: 'approval', kind: 'signal' },
      );
      const residentOwner = await acquireLocalLedgerServiceSession({
        appId,
        ownership,
        ownerKind: LedgerServiceOwnerKind.RESIDENT,
        sessionRoot: configuration.sessionPath,
      });
      owner = residentOwner;
      const acquisition = await authorityStore.acquire({
        appId,
        coordinatorId: residentOwner.sessionId,
        requestId: 'resident-workflow-cancellation-acquire',
      });
      heldAuthority = acquisition.authority;
      const residentLedger = ledger.bindCoordinatorAuthority(heldAuthority);
      /** @type {string[]} */
      const receivedRequestIds = [];
      server = await createLocalOwnerCommandServer({
        timeoutMs: OWNER_COMMAND_TIMEOUT_MS,
        session: residentOwner.commandSession,
        isCurrentOwner: async () => {
          const current = await ownership.getOwnership({
            serviceId: residentOwner.ownership.serviceId,
          });
          return (
            current?.sessionId === residentOwner.ownership.sessionId &&
            current?.generation === residentOwner.ownership.generation
          );
        },
        handleCommand: async (command) => {
          receivedRequestIds.push(command.requestId);
          if (command.request.runId === waiting) {
            // Advance from the preflight wait to the runnable activity.
            await deliverWorkflowLedgerSignal({
              ledger: residentLedger,
              appId,
              runId: waiting,
              signalId: 'approval',
              deliveryId: 'approved',
              payload: {},
            });
          }
          const result = await requestWorkflowLedgerRunCancellation({
            ledger: residentLedger,
            runId: command.request.runId,
            requestId: command.requestId,
            actor: { kind: 'local-owner-command', id: appId },
          });
          if (!result.invocation) {
            throw new Error(
              'activity cancellation result omitted its invocation projection',
            );
          }
          return {
            outcome: result.outcome,
            delivery:
              result.outcome === 'cancellation-requested'
                ? result.signalDelivered
                  ? 'started'
                  : result.cancellationDeliveryRequired
                    ? 'not-delivered'
                    : 'not-required'
                : result.outcome === 'owner-not-ready'
                  ? 'not-delivered'
                  : 'not-required',
            runStatus: result.run.status,
            invocationStatus: result.invocation.status,
            reason: 'resident-private-workflow-reason',
            endpoint: residentOwner.ownerCommandEndpoint,
          };
        },
      });

      const request = {
        runId,
        requestId: 'resident-workflow-cancel-request',
        configuration,
      };
      const first = await externalCancellationResult(request);
      expect(first).toEqual({
        schemaVersion: 1,
        kind: 'wharfie.execution-ledger.cancel',
        runId,
        requestId: request.requestId,
        outcome: 'cancellation-requested',
        delivery: 'not-required',
        runStatus: RunStatus.CANCELLED,
        invocationStatus: InvocationStatus.CANCELLED,
      });
      await expect(externalCancellationResult(request)).resolves.toEqual(first);
      const raced = { ...request, runId: waiting, requestId: 'race-cancel' };
      const accepted = await externalCancellationResult(raced);
      expect(accepted).toEqual({
        ...first,
        runId: waiting,
        requestId: raced.requestId,
      });
      await expect(externalCancellationResult(raced)).resolves.toEqual(
        accepted,
      );
      expect(receivedRequestIds).toEqual([request.requestId, raced.requestId]);
      await expect(authorityStore.get({ appId })).resolves.toEqual(
        heldAuthority,
      );

      const view = await ledger.rebuildRun(runId);
      expect(view).toMatchObject({
        run: {
          status: RunStatus.CANCELLED,
          cancellationRequest: { requestId: request.requestId },
        },
        invocations: [
          expect.objectContaining({ status: InvocationStatus.CANCELLED }),
        ],
      });
      expect(
        view?.events.filter(
          (/** @type {Record<string, any>} */ event) =>
            event.type === 'workflow-cancellation-requested',
        ),
      ).toHaveLength(1);
      const serialized = JSON.stringify(first);
      expect(serialized).not.toContain('resident-private-workflow-reason');
      expect(serialized).not.toContain(residentOwner.ownerCommandEndpoint);
      expect(serialized).not.toContain('workflow-input-secret');
      expect(serialized).not.toContain('workflow-caller-secret');
    } finally {
      await server?.close();
      if (heldAuthority) {
        await authorityStore.release({
          authority: heldAuthority,
          requestId: 'resident-workflow-cancellation-release',
        });
      }
      await owner?.release();
      await close();
      rmSync(root, { recursive: true, force: true });
    }
  }, 40_000);

  it('distinguishes a lost cancellation reply before and after durable acceptance', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'wharfie-owner-ack-'));
    const configuration = createConfiguration(root, 'owner-ack-test');
    const appId = 'owner-ack-demo';
    const { db, ledger, close } = await createLedger(configuration);
    const ownership = createLedgerServiceOwnership({
      db,
      tableName: configuration.tableName,
    });
    const authority = createCoordinatorAuthority({
      db,
      tableName: configuration.tableName,
    });
    let owner, server, held;
    /** @type {() => void} */
    let release = () => {};
    /** @type {() => void} */
    let accepted = () => {};
    const gate = new Promise((resolve) => {
      release = () => resolve(undefined);
    });
    const committed = new Promise((resolve) => {
      accepted = () => resolve(undefined);
    });
    try {
      const runId = await seedWorkflowRun(ledger, {
        appId,
        idempotencyKey: 'lost-reply',
      });
      const other = await seedWorkflowRun(
        ledger,
        { appId, idempotencyKey: 'after-commit' },
        { id: 'delay', kind: 'timer', delayMs: 60_000 },
      );
      const competing = await seedWorkflowRun(
        ledger,
        { appId, idempotencyKey: 'different-request' },
        { id: 'approval', kind: 'signal' },
      );
      owner = await acquireLocalLedgerServiceSession({
        appId,
        ownership,
        ownerKind: LedgerServiceOwnerKind.RESIDENT,
        sessionRoot: configuration.sessionPath,
      });
      held = (
        await authority.acquire({
          appId,
          coordinatorId: owner.sessionId,
          requestId: 'acquire',
        })
      ).authority;
      const residentLedger = ledger.bindCoordinatorAuthority(held);
      let calls = 0;
      server = await createLocalOwnerCommandServer({
        timeoutMs: OWNER_COMMAND_TIMEOUT_MS,
        session: owner.commandSession,
        isCurrentOwner: async () => true,
        handleCommand: async (command) => {
          calls++;
          if (command.request.runId === runId) await gate;
          await requestWorkflowLedgerRunCancellation({
            ledger: residentLedger,
            runId: command.request.runId,
            requestId:
              command.request.runId === competing
                ? 'other-request'
                : command.requestId,
            actor: { kind: 'local-owner-command', id: appId },
          });
          if (command.request.runId === runId) accepted();
          throw new Error('private failure after committing the request');
        },
      });
      const request = { runId, configuration, requestId: 'slow-cancel' };
      const before = await externalCancellationResult({
        ...request,
        timeoutMs: 250,
      });
      release();
      await committed;
      const replay = await externalCancellationResult(request);
      const lost = {
        runId: other,
        configuration,
        requestId: 'lost-cancel',
      };
      const after = await externalCancellationResult(lost);
      await expect(externalCancellationResult(lost)).resolves.toEqual(after);
      const different = await externalCancellationResult({
        runId: competing,
        configuration,
        requestId: 'not-retained',
      });
      expect(calls).toBe(3);
      expect(replay).toMatchObject({
        outcome: 'cancellation-requested',
        delivery: 'not-required',
        runStatus: 'CANCELLED',
      });
      expect(before).toMatchObject({
        outcome: 'request-unavailable',
        delivery: 'unconfirmed',
      });
      expect(after).toEqual({
        schemaVersion: 1,
        kind: 'wharfie.execution-ledger.cancel',
        runId: other,
        requestId: 'lost-cancel',
        outcome: 'cancellation-requested',
        delivery: 'not-required',
        runStatus: RunStatus.CANCELLED,
        activationKind: 'timer',
        activationStatus: WorkflowTimerStatus.CANCELLED,
      });
      expect(different).toMatchObject({
        outcome: 'request-unavailable',
        delivery: 'unconfirmed',
        requestId: 'not-retained',
        runStatus: RunStatus.RUNNING,
        activationKind: 'signal',
        activationStatus: WorkflowSignalWaitStatus.WAITING,
      });
      expect(
        (await ledger.rebuildRun(competing))?.run.cancellationRequest,
      ).toMatchObject({ requestId: 'other-request' });
    } finally {
      release();
      await server?.close();
      if (held)
        await authority.release({ authority: held, requestId: 'release' });
      await owner?.release();
      await close();
      rmSync(root, { recursive: true, force: true });
    }
  }, 40_000);

  it('rejects owner activation statuses from a different lifecycle enum', async () => {
    const root = mkdtempSync(
      path.join(os.tmpdir(), 'wharfie-owner-cancel-status-'),
    );
    const configuration = createConfiguration(root, 'owner-cancel-status-test');
    const appId = 'owner-cancel-status-demo';
    const { db, ledger, close } = await createLedger(configuration);
    const ownership = createLedgerServiceOwnership({
      db,
      tableName: configuration.tableName,
    });
    /** @type {Awaited<ReturnType<typeof acquireLocalLedgerServiceSession>> | undefined} */
    let owner;
    /** @type {Awaited<ReturnType<typeof createLocalOwnerCommandServer>> | undefined} */
    let server;
    try {
      const runId = await seedWorkflowRun(ledger, {
        appId,
        idempotencyKey: 'malformed-activation-status',
      });
      const before = await ledger.rebuildRun(runId);
      owner = await acquireLocalLedgerServiceSession({
        appId,
        ownership,
        ownerKind: LedgerServiceOwnerKind.RESIDENT,
        sessionRoot: configuration.sessionPath,
      });
      const pairs = new Map([
        [
          'invalid-timer-status',
          {
            invocationStatus: InvocationStatus.RUNNABLE,
            activationKind: 'timer',
            activationStatus: WorkflowSignalWaitStatus.CONSUMED,
          },
        ],
        [
          'invalid-signal-status',
          {
            invocationStatus: InvocationStatus.RUNNABLE,
            activationKind: 'signal',
            activationStatus: WorkflowTimerStatus.FIRED,
          },
        ],
        [
          'mixed-activity-and-timer',
          {
            invocationStatus: InvocationStatus.CANCELLED,
            activationKind: 'timer',
            activationStatus: WorkflowTimerStatus.CANCELLED,
          },
        ],
        [
          'malformed-invocation-beside-timer',
          {
            invocationStatus: 'NOT_A_STATUS',
            activationKind: 'timer',
            activationStatus: WorkflowTimerStatus.CANCELLED,
          },
        ],
        [
          'malformed-accepted-not-delivered',
          {
            delivery: 'not-delivered',
            invocationStatus: 'NOT_A_STATUS',
          },
        ],
      ]);
      server = await createLocalOwnerCommandServer({
        timeoutMs: OWNER_COMMAND_TIMEOUT_MS,
        session: owner.commandSession,
        isCurrentOwner: async () => true,
        handleCommand: async (command) => {
          const pair = pairs.get(command.requestId);
          if (!pair) throw new Error('Unexpected cancellation request ID.');
          return {
            outcome: 'cancellation-requested',
            delivery: pair.delivery ?? 'not-required',
            runStatus: RunStatus.RUNNING,
            ...pair,
          };
        },
      });

      for (const requestId of pairs.keys()) {
        await expect(
          externalCancellationResult({ runId, requestId, configuration }),
        ).resolves.toEqual({
          schemaVersion: 1,
          kind: 'wharfie.execution-ledger.cancel',
          runId,
          requestId,
          outcome: 'request-unavailable',
          delivery: 'unconfirmed',
          runStatus: RunStatus.RUNNING,
          invocationStatus: InvocationStatus.RUNNABLE,
        });
      }
      await expect(ledger.rebuildRun(runId)).resolves.toEqual(before);
    } finally {
      await server?.close();
      await owner?.release();
      await close();
      rmSync(root, { recursive: true, force: true });
    }
  }, 40_000);

  it('keeps terminal and scope outcomes local and reports a missing current owner without a fallback write', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'wharfie-owner-cancel-'));
    const configuration = createConfiguration(root, 'owner-cancel-outcomes');
    const appId = 'owner-cancel-demo';
    const { ledger, close } = await createLedger(configuration);
    try {
      const completedRunId = await seedCompletedManualRun(ledger, {
        appId,
        idempotencyKey: 'completed-run',
      });
      const completedBefore = await ledger.rebuildRun(completedRunId);

      await expect(
        externalCancellationResult({
          runId: completedRunId,
          requestId: 'cancel-completed-run',
          configuration,
        }),
      ).resolves.toEqual({
        schemaVersion: 1,
        kind: 'wharfie.execution-ledger.cancel',
        runId: completedRunId,
        requestId: 'cancel-completed-run',
        outcome: 'terminal-authoritative',
        delivery: 'not-required',
        runStatus: RunStatus.COMPLETED,
        invocationStatus: InvocationStatus.COMPLETED,
      });
      await expect(
        cancelFromExternalProcess({
          runId: completedRunId,
          requestId: 'cancel-cross-app',
          expectedAppId: 'another-application',
          configuration,
        }),
      ).resolves.toEqual({
        ok: false,
        error: expect.objectContaining({
          name: 'ExecutionLedgerOperatorScopeError',
          runId: completedRunId,
          expectedAppId: 'another-application',
        }),
      });
      await expect(ledger.rebuildRun(completedRunId)).resolves.toEqual(
        completedBefore,
      );

      const unownedRunId = await seedRunnableManualRun(ledger, {
        appId,
        idempotencyKey: 'unowned-run',
      });
      const unownedBefore = await ledger.rebuildRun(unownedRunId);
      await expect(
        externalCancellationResult({
          runId: unownedRunId,
          requestId: 'cancel-unowned-run',
          configuration,
        }),
      ).resolves.toEqual({
        schemaVersion: 1,
        kind: 'wharfie.execution-ledger.cancel',
        runId: unownedRunId,
        requestId: 'cancel-unowned-run',
        outcome: 'owner-unreachable',
        delivery: 'not-delivered',
        runStatus: RunStatus.RUNNING,
        invocationStatus: InvocationStatus.RUNNABLE,
      });
      await expect(ledger.rebuildRun(unownedRunId)).resolves.toEqual(
        unownedBefore,
      );
    } finally {
      await close();
      rmSync(root, { recursive: true, force: true });
    }
  }, 40_000);

  it.each([
    { retained: false, outcome: 'outcome-uncertain' },
    { retained: true, outcome: 'cancellation-requested' },
  ])(
    'agrees on $outcome at the resident and on local replay after retirement',
    async ({ retained, outcome }) => {
      const root = mkdtempSync(path.join(os.tmpdir(), 'wharfie-owner-cancel-'));
      const configuration = createConfiguration(
        root,
        'owner-workflow-cancel-retired',
      );
      const appId = 'owner-workflow-cancel-retired-demo';
      const { db, ledger, close } = await createLedger(configuration);
      const ownership = createLedgerServiceOwnership({
        db,
        tableName: configuration.tableName,
      });
      const authorityStore = createCoordinatorAuthority({
        db,
        tableName: configuration.tableName,
      });
      /** @type {Awaited<ReturnType<typeof acquireLocalLedgerServiceSession>> | undefined} */
      let owner;
      /** @type {Awaited<ReturnType<typeof createLocalOwnerCommandServer>> | undefined} */
      let server;
      try {
        const residentOwner = await acquireLocalLedgerServiceSession({
          appId,
          ownership,
          ownerKind: LedgerServiceOwnerKind.RESIDENT,
          sessionRoot: configuration.sessionPath,
        });
        owner = residentOwner;
        const acquisition = await authorityStore.acquire({
          appId,
          coordinatorId: residentOwner.sessionId,
          requestId: 'resident-workflow-retired-cancel-acquire',
        });
        const residentLedger = ledger.bindCoordinatorAuthority(
          acquisition.authority,
        );
        const runId = await seedWorkflowRun(residentLedger, {
          appId,
          idempotencyKey: 'retired-race-workflow',
        });
        const created = await residentLedger.rebuildRun(runId);
        if (!created?.workflowCursor || !created.invocations[0]) {
          throw new Error('Expected seeded workflow run.');
        }
        await runWorkflowLedgerActivity({
          ledger: residentLedger,
          runId,
          appId,
          revisionId: REVISION_ID,
          workflowId: created.workflowCursor.workflowId,
          planId: created.workflowCursor.planId,
          invocationId: created.invocations[0].invocationId,
          activityId: 'work',
          generation: 0,
          cursor: {
            version: created.workflowCursor.version,
            continuationId: created.workflowCursor.continuationId,
            stepId: created.workflowCursor.stepId,
            stepIndex: created.workflowCursor.stepIndex,
          },
          actor: { kind: 'local', id: 'test' },
          executeAttempt: async () => {
            throw new Error('lost physical transport');
          },
        });
        const blocked = await residentLedger.rebuildRun(runId);
        const uncertainty = blocked?.events.find(
          (/** @type {Record<string, any>} */ event) =>
            event.type === 'workflow-activity-became-uncertain',
        );
        if (!blocked || !uncertainty || !blocked.attempts[0]) {
          throw new Error('Expected blocked uncertain workflow.');
        }
        let commands = 0;
        server = await createLocalOwnerCommandServer({
          timeoutMs: OWNER_COMMAND_TIMEOUT_MS,
          session: residentOwner.commandSession,
          isCurrentOwner: async () => {
            const current = await ownership.getOwnership({
              serviceId: residentOwner.ownership.serviceId,
            });
            return (
              current?.sessionId === residentOwner.ownership.sessionId &&
              current?.generation === residentOwner.ownership.generation
            );
          },
          handleCommand: async (command) => {
            // Retire between preflight and owner handling, with or without a
            // concurrent copy of this request already in the ledger.
            commands++;
            const request = {
              ledger: residentLedger,
              runId: command.request.runId,
              requestId: command.requestId,
              actor: { kind: 'local-owner-command', id: appId },
            };
            const before = retained
              ? await requestWorkflowLedgerRunCancellation(request)
              : blocked;
            await residentLedger.retireUnknownWorkflowActivity({
              actor: { kind: 'local', id: 'operator' },
              decision: {
                runId,
                requestId: 'retire-before-owner-cancel',
                expectedVersion: before.run.version,
                attemptId: blocked.attempts[0].attemptId,
                uncertaintyEventId: uncertainty.event_id,
                effectCheckRef: 'checked-domain',
                reason: 'verified stopped',
                runnerStopped: true,
                helpersStopped: true,
                noTranscript: true,
              },
            });
            const result = await requestWorkflowLedgerRunCancellation(request);
            if (!result.invocation) {
              throw new Error('Expected workflow invocation projection.');
            }
            return {
              outcome: result.outcome,
              delivery: result.signalDelivered
                ? 'started'
                : result.cancellationDeliveryRequired
                  ? 'not-delivered'
                  : 'not-required',
              runStatus: result.run.status,
              invocationStatus: result.invocation.status,
            };
          },
        });

        const requestId = 'cancel-racing-retirement';
        const cancel = () =>
          externalCancellationResult({ runId, requestId, configuration });
        const response = await cancel();
        expect(response).toEqual({
          schemaVersion: 1,
          kind: 'wharfie.execution-ledger.cancel',
          runId,
          requestId,
          outcome,
          delivery: 'not-required',
          runStatus: RunStatus.RETIRED_UNKNOWN,
          invocationStatus: InvocationStatus.UNCERTAIN,
        });
        await expect(cancel()).resolves.toEqual(response);
        expect(commands).toBe(1);
      } finally {
        await server?.close();
        await owner?.release();
        await close();
        rmSync(root, { recursive: true, force: true });
      }
    },
    40_000,
  );

  it.each(['timer', 'signal'])(
    'cancels and replays a %s wait without a live owner',
    async (kind) => {
      const root = mkdtempSync(path.join(os.tmpdir(), 'wharfie-offline-wait-'));
      const configuration = createConfiguration(root, 'offline-wait-test');
      try {
        // Close the seed store before the external operator becomes the writer.
        const runId = await withExecutionLedger(
          (ledger) =>
            seedWorkflowRun(
              ledger,
              {
                appId: 'offline-waits',
                idempotencyKey: `offline-${kind}-wait`,
              },
              kind === 'timer'
                ? { id: 'delay', kind: 'timer', delayMs: 60_000 }
                : { id: 'approval', kind: 'signal' },
            ),
          { configuration },
        );
        const request = { runId, requestId: `offline-${kind}`, configuration };
        const first = await externalCancellationResult(request);
        expect(first).toEqual({
          schemaVersion: 1,
          kind: 'wharfie.execution-ledger.cancel',
          runId,
          requestId: request.requestId,
          outcome: 'cancellation-requested',
          delivery: 'not-required',
          runStatus: RunStatus.CANCELLED,
          activationKind: kind,
          activationStatus:
            kind === 'timer'
              ? WorkflowTimerStatus.CANCELLED
              : WorkflowSignalWaitStatus.CANCELLED,
        });
        await expect(externalCancellationResult(request)).resolves.toEqual(
          first,
        );
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
    30_000,
  );

  it('uses owner statuses across activity and wait transitions and reconciles a lost blocked reply', async () => {
    const root = mkdtempSync(
      path.join(os.tmpdir(), 'wharfie-owner-wait-transitions-'),
    );
    const configuration = createConfiguration(
      root,
      'owner-wait-transitions-test',
    );
    const appId = 'owner-wait-transitions-demo';
    try {
      await withExecutionLedger(
        async (ledger, { db }) => {
          const ownership = createLedgerServiceOwnership({
            db,
            tableName: configuration.tableName,
          });
          const authority = createCoordinatorAuthority({
            db,
            tableName: configuration.tableName,
          });
          /** @type {Awaited<ReturnType<typeof acquireLocalLedgerServiceSession>> | undefined} */
          let owner;
          /** @type {Awaited<ReturnType<typeof createLocalOwnerCommandServer>> | undefined} */
          let server;
          /** @type {import('../../src/core/lib/db/tables/coordinator-authority.js').CoordinatorAuthoritySnapshot | undefined} */
          let held;
          try {
            // Activity -> Timer wait transition between preflight and owner handling.
            const activityToWait = createWorkflowRunId({
              appId,
              idempotencyKey: 'activity-to-timer-wait',
            });
            await ledger.createWorkflowRun({
              runId: activityToWait,
              appId,
              revisionId: REVISION_ID,
              workflowId: 'main',
              definition: {
                steps: [
                  {
                    id: 'work',
                    kind: 'activity',
                    activity: 'work',
                    input: { kind: 'workflow-input' },
                  },
                  { id: 'delay', kind: 'timer', delayMs: 60_000 },
                ],
              },
              input: { secret: 'activity-to-wait-input' },
              callerMetadata: { secret: 'activity-to-wait-caller' },
              transitionId: 'create:activity-to-timer-wait',
              actor: { kind: 'local', id: 'test' },
            });

            // Wait -> Started activity accepted with delivery=not-delivered.
            const waitToStartedNotDelivered = await seedWorkflowRun(
              ledger,
              { appId, idempotencyKey: 'wait-to-started-not-delivered' },
              { id: 'approval', kind: 'signal' },
            );

            // Blocked/uncertain workflow whose reply is lost after durable acceptance.
            const blockedLostReply = await seedWorkflowRun(ledger, {
              appId,
              idempotencyKey: 'blocked-lost-reply',
            });
            const createdBlocked = await ledger.rebuildRun(blockedLostReply);
            if (
              !createdBlocked?.workflowCursor ||
              !createdBlocked.invocations[0]
            ) {
              throw new Error('Expected blocked workflow fixture.');
            }
            await runWorkflowLedgerActivity({
              ledger,
              runId: blockedLostReply,
              appId,
              revisionId: REVISION_ID,
              workflowId: createdBlocked.workflowCursor.workflowId,
              planId: createdBlocked.workflowCursor.planId,
              invocationId: createdBlocked.invocations[0].invocationId,
              activityId: 'work',
              generation: 0,
              cursor: {
                version: createdBlocked.workflowCursor.version,
                continuationId: createdBlocked.workflowCursor.continuationId,
                stepId: createdBlocked.workflowCursor.stepId,
                stepIndex: createdBlocked.workflowCursor.stepIndex,
              },
              actor: { kind: 'local', id: 'test' },
              executeAttempt: async () => {
                throw new Error('physical outcome lost');
              },
            });

            owner = await acquireLocalLedgerServiceSession({
              appId,
              ownership,
              ownerKind: LedgerServiceOwnerKind.RESIDENT,
              sessionRoot: configuration.sessionPath,
            });
            held = (
              await authority.acquire({
                appId,
                coordinatorId: owner.sessionId,
                requestId: 'acquire-transitions',
              })
            ).authority;
            const residentLedger = ledger.bindCoordinatorAuthority(held);
            // This synthetic owner executes an entire activity inside the
            // command to force a cursor change after the client's preflight.
            // Give both ends time for those extra commits under instrumentation.
            const timeoutMs = 10_000;
            server = await createLocalOwnerCommandServer({
              session: owner.commandSession,
              timeoutMs,
              isCurrentOwner: async () => true,
              handleCommand: async (command) => {
                if (command.request.runId === activityToWait) {
                  const view = await residentLedger.rebuildRun(activityToWait);
                  if (!view?.workflowCursor || !view.invocations[0]) {
                    throw new Error('Expected activity-to-wait view.');
                  }
                  await runWorkflowLedgerActivity({
                    ledger: residentLedger,
                    runId: activityToWait,
                    appId,
                    revisionId: REVISION_ID,
                    workflowId: view.workflowCursor.workflowId,
                    planId: view.workflowCursor.planId,
                    invocationId: view.invocations[0].invocationId,
                    activityId: 'work',
                    generation: 0,
                    cursor: {
                      version: view.workflowCursor.version,
                      continuationId: view.workflowCursor.continuationId,
                      stepId: view.workflowCursor.stepId,
                      stepIndex: view.workflowCursor.stepIndex,
                    },
                    actor: { kind: 'local', id: 'test' },
                    executeAttempt: async (start) => completedEvidence(start),
                  });
                  const result = await requestWorkflowLedgerRunCancellation({
                    ledger: residentLedger,
                    runId: activityToWait,
                    requestId: command.requestId,
                    actor: { kind: 'local-owner-command', id: appId },
                  });
                  return {
                    outcome: result.outcome,
                    delivery: 'not-required',
                    runStatus: result.run.status,
                    activationKind: 'timer',
                    activationStatus: result.timer?.status,
                  };
                }
                if (command.request.runId === waitToStartedNotDelivered) {
                  return {
                    outcome: 'cancellation-requested',
                    delivery: 'not-delivered',
                    runStatus: RunStatus.RUNNING,
                    invocationStatus: InvocationStatus.RUNNING,
                  };
                }
                if (command.request.runId === blockedLostReply) {
                  await requestWorkflowLedgerRunCancellation({
                    ledger: residentLedger,
                    runId: blockedLostReply,
                    requestId: command.requestId,
                    actor: { kind: 'local-owner-command', id: appId },
                  });
                  throw new Error('lost reply after blocked cancellation');
                }
                throw new Error('Unexpected runId.');
              },
            });

            const fromActivityToWait = await externalCancellationResult({
              runId: activityToWait,
              requestId: 'cancel-activity-to-wait',
              timeoutMs,
              configuration,
            });
            expect(fromActivityToWait).toEqual({
              schemaVersion: 1,
              kind: 'wharfie.execution-ledger.cancel',
              runId: activityToWait,
              requestId: 'cancel-activity-to-wait',
              outcome: 'cancellation-requested',
              delivery: 'not-required',
              runStatus: RunStatus.CANCELLED,
              activationKind: 'timer',
              activationStatus: WorkflowTimerStatus.CANCELLED,
            });

            const acceptedNotDelivered = await externalCancellationResult({
              runId: waitToStartedNotDelivered,
              requestId: 'cancel-wait-to-started-not-delivered',
              configuration,
            });
            expect(acceptedNotDelivered).toEqual({
              schemaVersion: 1,
              kind: 'wharfie.execution-ledger.cancel',
              runId: waitToStartedNotDelivered,
              requestId: 'cancel-wait-to-started-not-delivered',
              outcome: 'cancellation-requested',
              delivery: 'not-delivered',
              runStatus: RunStatus.RUNNING,
              invocationStatus: InvocationStatus.RUNNING,
            });

            const blockedRequest = {
              runId: blockedLostReply,
              requestId: 'cancel-blocked-lost-reply',
              timeoutMs,
              configuration,
            };
            const blockedAfterLoss =
              await externalCancellationResult(blockedRequest);
            expect(blockedAfterLoss).toEqual({
              schemaVersion: 1,
              kind: 'wharfie.execution-ledger.cancel',
              runId: blockedLostReply,
              requestId: blockedRequest.requestId,
              outcome: 'cancellation-requested',
              delivery: 'not-required',
              runStatus: RunStatus.BLOCKED,
              invocationStatus: InvocationStatus.UNCERTAIN,
            });
            await expect(
              externalCancellationResult(blockedRequest),
            ).resolves.toEqual(blockedAfterLoss);
          } finally {
            await server?.close();
            if (held) {
              await authority.release({
                authority: held,
                requestId: 'release',
              });
            }
            await owner?.release();
          }
        },
        { configuration, hostReads: true },
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 40_000);
});

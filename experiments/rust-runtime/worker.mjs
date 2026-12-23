/* global WHARFIE_APP, WHARFIE_MODULES */
import { readFileSync, readSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { runNodeActivityAttempt } from '../../src/core/runtime/activity-attempt.js';
import { ActivityProtocolTranscriptValidator } from '../../src/core/runtime/activity-protocol.js';
import { normalizeApplicationStatePutIfAbsentRequest } from '../../src/core/runtime/effects/application-state.js';
import {
  createManualLedgerRunId,
  MANUAL_LEDGER_INVOCATION_ID,
} from '../../src/core/runtime/manual-ledger-run.js';
import { createManagedEffectDestinationId } from '../../src/core/lib/ledger/execution-ledger-contract.js';
import { createCanonicalJsonSha256Id } from '../../src/core/runtime/content-id.js';
import {
  createWorkflowContinuationId,
  createWorkflowInvocationId,
  createWorkflowRunId,
  createWorkflowSignalWaitId,
  createWorkflowTimerId,
  normalizeWorkflowStartPayload,
} from '../../src/core/lib/ledger/workflow-execution-contract.js';

const { appId, revisionId, cli, activities, plans } = WHARFIE_APP;

/**
 * @param {{path: string, export: string}} entrypoint - Declared Node binding.
 * @returns {Promise<Function>} - Function from the sealed module.
 */
async function binding(entrypoint) {
  const mod = await WHARFIE_MODULES[entrypoint.path]();
  const fn = mod[entrypoint.export];
  if (!Object.hasOwn(mod, entrypoint.export) || typeof fn !== 'function') {
    throw new TypeError(
      `Missing function ${entrypoint.path}:${entrypoint.export}`,
    );
  }
  return fn;
}

/**
 * Keep identity derivation and the author's argv mapping on the JS side.
 * This prototype never retries a started invocation, so generation is one.
 * @param {{name: string, args?: string[], workflowId?: string, activityId?: string, input?: unknown}} request - Run admission.
 * @returns {Promise<object>} - Bound steps and durable input for the Rust resident.
 */
async function prepare({ name, args, workflowId, activityId, input }) {
  if (args) {
    if (!cli.durable)
      throw new Error('This app requires --workflow and --input');
    workflowId = cli.durable.workflow;
    const map = await binding({
      path: cli.entrypoint.path,
      export: cli.durable.export,
    });
    input = await map(args);
  }
  const manual = activityId !== undefined;
  if (
    manual
      ? !Object.hasOwn(activities, activityId)
      : !Object.hasOwn(plans, workflowId)
  )
    throw new Error('Unknown or unsupported activity or workflow');
  const { planId, steps } = manual
    ? {
        planId: null,
        steps: [
          {
            kind: 'activity',
            id: activityId,
            activity: activityId,
            input: { kind: 'workflow-input' },
          },
        ],
      }
    : plans[workflowId];
  const start = normalizeWorkflowStartPayload({
    schemaVersion: 1,
    kind: 'workflowStart',
    input,
    callerMetadata: {},
  });
  const runId = (manual ? createManualLedgerRunId : createWorkflowRunId)({
    appId,
    idempotencyKey: name,
  });
  return {
    version: 4,
    appId,
    revisionId,
    workflowId: workflowId ?? null,
    planId,
    runId,
    input: start.input,
    steps: steps.map((step, stepIndex) => {
      const identity = { runId, planId, stepId: step.id, stepIndex };
      if (step.kind === 'timer') {
        return { ...step, timerId: createWorkflowTimerId(identity) };
      }
      if (step.kind === 'signal') {
        return { ...step, signalWaitId: createWorkflowSignalWaitId(identity) };
      }
      const invocationId = manual
        ? MANUAL_LEDGER_INVOCATION_ID
        : createWorkflowInvocationId({
            runId,
            continuationId: createWorkflowContinuationId(identity),
            stepId: step.id,
            stepIndex,
            activityId: step.activity,
          });
      const attemptId = createCanonicalJsonSha256Id({
        prefix: 'wla',
        domain: 'wharfie:execution-ledger-attempt:v10',
        value: { runId, invocationId, generation: 1 },
      });
      return { ...step, invocationId, attemptId };
    }),
  };
}

/** @returns {any} - One length-prefixed JSON host frame. */
function receive() {
  const read = (size) => {
    const bytes = Buffer.alloc(size);
    for (let offset = 0; offset < size; ) {
      const count = readSync(0, bytes, offset, size - offset);
      if (!count) throw new Error('Host disconnected');
      offset += count;
    }
    return bytes;
  };
  const size = read(4).readUInt32BE();
  if (size > 1024 * 1024) throw new Error('Oversized host frame');
  return JSON.parse(read(size).toString());
}

/** @param {unknown} frame - A manual attempt request or final transcript. */
function send(frame) {
  const bytes = Buffer.from(JSON.stringify(frame));
  if (bytes.length > 1024 * 1024)
    throw new Error('Oversized component message');
  const prefix = Buffer.alloc(4);
  prefix.writeUInt32BE(bytes.length);
  for (const buffer of [prefix, bytes]) {
    for (let offset = 0; offset < buffer.length; ) {
      offset += writeSync(1, buffer, offset, buffer.length - offset);
    }
  }
}

/** @param {any} evidence - Complete host evidence, never just a result. */
function verify(evidence) {
  const { frames } = evidence;
  if (!Array.isArray(frames) || frames.length < 2 || frames.length > 512)
    throw new Error('Invalid evidence frame count');
  const transcript = new ActivityProtocolTranscriptValidator();
  const start = transcript.acceptHostFrame(frames[0]);
  for (const frame of frames.slice(1)) {
    if (frame.type === 'effect-result') transcript.acceptHostFrame(frame);
    else transcript.acceptComponentFrame(frame);
  }
  const terminal = frames.at(-1);
  if (
    !['completed', 'failed', 'protocol-failed'].includes(terminal.type) ||
    !isDeepStrictEqual(evidence, {
      status: terminal.type,
      start,
      terminal,
      frames,
      transcript: transcript.snapshot(),
    })
  )
    throw new Error('Inconsistent terminal evidence');
}

/**
 * @returns {Promise<void>} - Dispatch one CLI, admission or activity request.
 */
async function run() {
  const [, , mode, ...args] = process.argv;
  if (mode === 'cli') {
    const main = await binding(cli.entrypoint);
    return main(['node', appId, ...args]);
  }
  const manual = mode === 'manual';
  const request = manual ? receive() : JSON.parse(readFileSync(0, 'utf8'));
  if (mode === 'verify') {
    verify(request);
    process.stdout.write('true');
    return;
  }
  if (mode === 'prepare') {
    process.stdout.write(JSON.stringify(await prepare(request)));
    return;
  }
  if (!manual && mode !== 'attempt') throw new Error('Unexpected worker mode');
  if (
    request.revisionId !== revisionId ||
    !Object.hasOwn(activities, request.activityId)
  ) {
    throw new Error('Unexpected revision or activity');
  }
  // Forward the intervening component frames with each request. The host
  // checks the sequence before allowing a write, even if no terminal arrives.
  const logs = [];
  let lastRequest = 0;
  const evidence = await runNodeActivityAttempt({
    startFrame: request,
    handler: await binding(activities[request.activityId].entrypoint),
    onComponentFrame: manual
      ? (frame) => {
          if (frame.type === 'log') logs.push(frame);
        }
      : undefined,
    handleEffect: manual
      ? (frame) => {
          normalizeApplicationStatePutIfAbsentRequest(frame);
          const destinationEffectId = createManagedEffectDestinationId({
            appId,
            runId: request.runId,
            invocationId: request.invocationId,
            effectId: frame.effectId,
          });
          send({
            logs: logs.splice(0, frame.sequence - lastRequest - 1),
            request: frame,
            destinationEffectId,
            fencingToken: request.fencingToken,
          });
          lastRequest = frame.sequence;
          return receive();
        }
      : undefined,
  });
  const frames = evidence.frames.slice(1);
  if (
    frames.length >= 512 ||
    Buffer.byteLength(JSON.stringify(frames)) > 1024 * 1024
  )
    throw new Error('Oversized activity transcript');
  if (args[0]) {
    try {
      writeFileSync(
        join(args[0], `${request.attemptId}.json`),
        JSON.stringify(evidence),
        {
          mode: 0o600,
          flag: 'wx',
          flush: true,
        },
      );
    } catch (error) {
      // A failed optional copy must not suppress an accepted terminal.
      console.error(
        `Could not archive evidence for ${request.attemptId} (${error.code ?? 'write failed'})`,
      );
    }
  }
  // The resident already has the start frame. Send every component frame,
  // including logs, so it can bind the terminal to the full sequence.
  if (manual) send(frames);
  else process.stdout.write(JSON.stringify(frames));
}

run().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});

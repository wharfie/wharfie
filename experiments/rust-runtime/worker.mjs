/* global WHARFIE_APP, WHARFIE_MODULES */
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  closeSync,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { isDeepStrictEqual } from 'node:util';
import { Worker } from 'node:worker_threads';
import { runDeveloperCli } from '../../src/core/resources/builds/packaged-app-entry.js';
import {
  ActivityEffectCancelledBeforeStartError,
  runNodeActivityAttempt,
} from '../../src/core/runtime/activity-attempt.js';
import {
  ActivityProtocolTranscriptValidator,
  validateActivityProtocolHostFrame,
} from '../../src/core/runtime/activity-protocol.js';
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
    input = await map(Object.freeze([...args]));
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

// The resident gives up on a silent worker after the same time.
const CHANNEL_WAIT_MS = 30_000;
const pause = new Int32Array(new SharedArrayBuffer(4));

/**
 * Opening process.stdin or process.stdout makes the channel nonblocking for
 * both directions, and authored code does that just by reading `isTTY`. Then
 * an empty or full channel is no failure, so sleep briefly and try again.
 * @param {() => number} operation - One synchronous read or write.
 * @returns {number} - Bytes transferred.
 */
function transfer(operation) {
  const deadline = performance.now() + CHANNEL_WAIT_MS;
  let delay = 1;
  let count;
  do {
    try {
      count = operation();
    } catch (error) {
      if (error.code !== 'EAGAIN' || performance.now() >= deadline) throw error;
      Atomics.wait(pause, 0, 0, delay);
      delay = Math.min(delay * 2, 16);
    }
  } while (count === undefined);
  return count;
}

/** @returns {any} - One length-prefixed JSON host frame. */
function receive() {
  const read = (size) => {
    const bytes = Buffer.alloc(size);
    for (let offset = 0; offset < size; ) {
      const count = transfer(() => readSync(0, bytes, offset, size - offset));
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
      const count = transfer(() =>
        writeSync(1, buffer, offset, buffer.length - offset),
      );
      if (!count) throw new Error('Host disconnected');
      offset += count;
    }
  }
}

/**
 * The adapter has already accepted this protocol frame. Check the narrower
 * destination contract before asking Rust to start a physical effect.
 * @param {any} frame - Protocol-valid effect request.
 * @param {number} prior - Number of previously dispatched requests.
 * @returns {boolean} - Whether the request is eligible for dispatch.
 */
function dispatchable(frame, prior) {
  if (prior >= 16) return false;
  try {
    normalizeApplicationStatePutIfAbsentRequest(frame);
    return true;
  } catch {
    return false;
  }
}

/**
 * The bridge only receives cancel in place of a managed effect result.
 * Keep that frame in both reports, including for the size and count limits.
 * @param {any[]} frames - Accepted component and host frames.
 */
function checkLastRequest(frames) {
  const cancel = frames.find((frame) => frame.type === 'cancel');
  const terminal = frames.at(-1);
  const request = frames.at(cancel ? -3 : -2);
  const eligible =
    request?.type === 'effect-request' &&
    dispatchable(
      request,
      frames.filter((f) => f.type === 'effect-result').length,
    );
  if (cancel) {
    if (
      !eligible ||
      cancel !== frames.at(-2) ||
      terminal.type !== 'cancelled' ||
      !isDeepStrictEqual(terminal.error, cancel.reason)
    )
      throw new Error('Invalid managed effect cancellation');
  } else if (eligible) throw new Error('Missing managed effect result');
}

/** @param {any} evidence - Complete host evidence, never just a result. */
function verify(evidence) {
  const { frames } = evidence;
  if (!Array.isArray(frames) || frames.length < 2 || frames.length > 512)
    throw new Error('Invalid evidence frame count');
  const transcript = new ActivityProtocolTranscriptValidator();
  const start = transcript.acceptHostFrame(frames[0]);
  for (const frame of frames.slice(1)) {
    if (frame.type === 'effect-result' || frame.type === 'cancel')
      transcript.acceptHostFrame(frame);
    else transcript.acceptComponentFrame(frame);
  }
  checkLastRequest(frames);
  const terminal = frames.at(-1);
  const types = ['completed', 'failed', 'cancelled', 'protocol-failed'];
  if (
    !types.includes(terminal.type) ||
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
 * Publish only complete transcripts, without replacing prior evidence.
 * @param {string} dir - Canonical directory checked by the resident.
 * @param {string} identity - Device and inode at startup.
 * @param {string} attemptId - Attempt being reported.
 * @param {object} evidence - Accepted protocol transcript.
 */
function archive(dir, identity, attemptId, evidence) {
  const stat = lstatSync(dir, { bigint: true });
  if (!stat.isDirectory() || `${stat.dev}:${stat.ino}` !== identity)
    throw new Error('Evidence directory changed');
  const staged = join(dir, `.wharfie-${randomUUID()}.tmp`);
  const fd = openSync(staged, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, JSON.stringify(evidence));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    linkSync(staged, join(dir, `${attemptId}.json`));
  } finally {
    unlinkSync(staged);
  }
}

/**
 * @returns {Promise<void>} - Dispatch one CLI, admission or activity request.
 */
async function run() {
  const [, , mode, ...args] = process.argv;
  // Never expose the internal mode or archive arguments to authored code.
  process.argv = ['node', appId, ...(mode === 'cli' ? args : [])];
  if (mode === 'cli') {
    const mod = await WHARFIE_MODULES[cli.entrypoint.path]();
    return runDeveloperCli(mod, { cliExportName: cli.entrypoint.export });
  }
  // Rust sets this only when making the attempt a private group leader.
  // Watch from a separate thread in case the handler blocks. Our live PID
  // pins the group ID; never target -1 (broadcast) or the parent's group.
  if (process.env.WHARFIE_WORKER_PID) {
    const parent = Number(process.env.WHARFIE_WORKER_PID);
    delete process.env.WHARFIE_WORKER_PID;
    const watcher = new Worker(
      `const { parentPort, workerData } = require('node:worker_threads');
       const pause = new Int32Array(new SharedArrayBuffer(4));
       if (process.ppid === workerData) parentPort.postMessage('ready');
       while (process.ppid === workerData) Atomics.wait(pause, 0, 0, 100);
       const pid = process.pid;
       try {
         if (pid > 1) process.kill(-pid, 'SIGKILL');
       } finally {
         process.kill(pid, 'SIGKILL');
       }`,
      // Auto-piping worker output makes the shared stdin/stdout socket
      // nonblocking, so that every managed-effect reply would be polled.
      { eval: true, workerData: parent, stdout: true, stderr: true },
    );
    await once(watcher, 'message');
    watcher.unref();
  }
  const manual = mode === 'manual';
  const request = manual ? receive() : JSON.parse(readFileSync(0, 'utf8'));
  if (mode === 'verify') {
    verify(request);
    process.stdout.write('true');
    return;
  }
  if (mode === 'prepare') {
    // This one-shot process owns one JSON reply. Reserve stdout before
    // importing the author's module, including for delayed diagnostics.
    const reply = process.stdout.write.bind(process.stdout);
    process.stdout.write = process.stderr.write.bind(process.stderr);
    reply(JSON.stringify(await prepare(request)));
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
  let dispatched = 0;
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
          if (!dispatchable(frame, dispatched))
            throw new Error('Managed effect rejected before dispatch');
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
          dispatched++;
          const reply = receive();
          if (reply.type !== 'cancel') return reply;
          // The ledger refused this write before recording or starting it.
          validateActivityProtocolHostFrame(reply);
          if (reply.attemptId !== request.attemptId)
            throw new Error('Cancellation for another attempt');
          throw new ActivityEffectCancelledBeforeStartError(reply.reason);
        }
      : undefined,
  });
  const frames = evidence.frames.slice(1);
  if (
    frames.length >= 512 ||
    Buffer.byteLength(JSON.stringify(frames)) > 1024 * 1024
  )
    throw new Error('Oversized activity transcript');
  checkLastRequest(frames);
  if (args[0]) {
    try {
      archive(args[0], args[1], request.attemptId, evidence);
    } catch (error) {
      // Do not queue an asynchronous console write: an undrained pipe
      // would keep Node alive until the host discards the terminal.
      try {
        writeSync(
          process.stderr.fd,
          `Could not archive evidence for ${request.attemptId} (${error.code ?? 'write failed'})\n`,
        );
      } catch {
        // A closed or full diagnostics pipe is also best effort.
      }
    }
  }
  // The resident already has the start frame. Send every component frame,
  // including logs, so it can bind the terminal to the full sequence.
  if (manual) send(frames);
  else process.stdout.write(JSON.stringify(frames));
}

run().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});

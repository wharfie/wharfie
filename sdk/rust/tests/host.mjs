import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';

import {
  ACTIVITY_PROTOCOL_MAX_ENCODED_FRAME_BYTES as MAX_FRAME_BYTES,
  ActivityProtocolTranscriptValidator,
} from '../../../src/core/runtime/activity-protocol.js';

const TARGET_DIR =
  process.env.CARGO_TARGET_DIR ?? path.join(import.meta.dirname, '../target');

/**
 * @param {string} name - Executable built by `cargo build --workspace`.
 * @returns {string} - Its absolute path.
 */
export function program(name) {
  return path.resolve(TARGET_DIR, 'debug', name);
}

/**
 * Parse as strictly as a host may: exactly one UTF-8 value whose keys are
 * unique and whose numbers survive JavaScript.
 * @param {Uint8Array} bytes - Encoded value.
 * @returns {any} - Decoded value.
 */
export function parseStrict(bytes) {
  const text = new TextDecoder('utf-8', {
    fatal: true,
    ignoreBOM: true,
  }).decode(bytes);
  let members = text.replace(/"(?:[^"\\]|\\.)*"/gsu, '').split(':').length - 1;
  const value = JSON.parse(text, (_, item, { source }) => {
    if (typeof item === 'number') {
      assert.ok(Number.isFinite(item) && !Object.is(item, -0), source);
      assert.ok(!Number.isInteger(item) || Number.isSafeInteger(item), source);
      const digits = (/** @type {string} */ number) =>
        number.replace(/e.*|[-.]/gu, '').replace(/^0+|0+$/gu, '');
      assert.equal(digits(source), digits(String(item)));
    }
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      members -= Object.keys(item).length;
    }
    return item;
  });
  assert.equal(members, 0, 'duplicate key');
  return value;
}

/**
 * @param {string | object} payload - Frame, or text that is not a valid frame.
 * @returns {Buffer} - Length-prefixed bytes.
 */
export function encode(payload) {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const bytes = Buffer.from(text);
  const header = Buffer.alloc(4);
  header.writeUInt32BE(bytes.length);
  return Buffer.concat([header, bytes]);
}

/**
 * @param {string} activityId - Registered activity.
 * @param {unknown} [input] - JSON input.
 * @param {object} [fields] - Replacement fields.
 * @returns {Record<string, any>} - Host frame.
 */
export function startFrame(activityId, input = null, fields = {}) {
  return {
    protocol: 'wharfie.activity',
    protocolVersion: 1,
    type: 'start',
    revisionId: `wrv1_${'A'.repeat(43)}`,
    activityId,
    runId: 'run-1',
    invocationId: 'invocation-1',
    attemptId: 'attempt-1',
    fencingToken: 'fence-1',
    input,
    caller: { metadata: {} },
    ...fields,
  };
}

/**
 * @param {object} [fields] - Replacement fields.
 * @returns {Record<string, any>} - Host frame.
 */
export function cancelFrame(fields = {}) {
  return {
    protocol: 'wharfie.activity',
    protocolVersion: 1,
    type: 'cancel',
    attemptId: 'attempt-1',
    reason: {
      code: 'cancel-requested',
      name: 'ActivityCancellationError',
      message: 'Activity cancelled.',
      details: {},
    },
    ...fields,
  };
}

/**
 * Start a program with only the environment that selects a role.
 * @param {string} name - Executable.
 * @param {string[]} [args] - Arguments.
 * @param {NodeJS.ProcessEnv} [env] - Whole environment.
 * @returns {{child: import('node:child_process').ChildProcessWithoutNullStreams, output: Buffer[], exited: Promise<{status: number | null, stdout: Buffer, stderr: string}>}} - Running program.
 */
export function launch(name, args = [], env = {}) {
  const child = spawn(program(name), args, { env, timeout: 30_000 });
  /** @type {Buffer[]} */
  const output = [];
  /** @type {Buffer[]} */
  const errors = [];
  child.stdout.on('data', (chunk) => output.push(chunk));
  child.stderr.on('data', (chunk) => errors.push(chunk));
  child.stdin.on('error', () => {}); // The program may exit without reading.
  const exited = once(child, 'close').then(([status]) => ({
    status,
    stdout: Buffer.concat(output),
    stderr: Buffer.concat(errors).toString(),
  }));
  return { child, output, exited };
}

/**
 * Decode complete frames and refuse a partial one or anything after a terminal.
 * @param {Buffer} bytes - Everything the program wrote to stdout.
 * @returns {Record<string, any>[]} - Component frames.
 */
export function decode(bytes) {
  const frames = [];
  for (let offset = 0; offset < bytes.length; ) {
    const size = bytes.readUInt32BE(offset);
    assert.ok(size >= 1 && size <= MAX_FRAME_BYTES, `frame length ${size}`);
    offset += 4;
    assert.ok(offset + size <= bytes.length, 'truncated frame');
    frames.push(parseStrict(bytes.subarray(offset, offset + size)));
    offset += size;
  }
  return frames;
}

/**
 * Run one attempt as a host does and check its transcript with Wharfie's own
 * validator. Stdin stays open, because the program must not wait for EOF.
 * @param {string} name - Executable.
 * @param {Record<string, any>} start - Start frame.
 * @param {{cancel?: 'with-start' | 'after-log', split?: number}} [options] - When to cancel, and how many bytes to write at a time.
 * @returns {Promise<{logs: Record<string, any>[], terminal: Record<string, any>, stderr: string, stdout: Buffer}>} - Accepted transcript.
 */
export async function attempt(name, start, { cancel, split } = {}) {
  const validator = new ActivityProtocolTranscriptValidator();
  const { child, output, exited } = launch(name, [], {
    WHARFIE_NATIVE_MODE: 'activity',
  });
  const send = async (/** @type {Buffer} */ bytes) => {
    const size = split ?? bytes.length;
    for (let offset = 0; offset < bytes.length; offset += size) {
      child.stdin.write(bytes.subarray(offset, offset + size));
      if (split) await new Promise((resolve) => setTimeout(resolve, 2));
    }
  };
  validator.acceptHostFrame(start);
  if (cancel === 'with-start') {
    await send(Buffer.concat([encode(start), encode(cancelFrame())]));
  } else {
    await send(encode(start));
  }
  if (cancel === 'after-log') {
    while (!output.length) await once(child.stdout, 'data');
    await send(encode(cancelFrame()));
  }
  if (cancel) validator.acceptHostFrame(cancelFrame());

  const { status, stdout, stderr } = await exited;
  const frames = decode(stdout).map((frame) =>
    validator.acceptComponentFrame(frame),
  );
  assert.equal(status, 0, stderr);
  const terminal = frames.pop();
  assert.ok(terminal && terminal.type === validator.snapshot().terminalType);
  assert.ok(frames.every((frame) => frame.type === 'log'));
  return { logs: frames, terminal, stderr, stdout };
}

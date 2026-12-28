import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  ACTIVITY_PROTOCOL_MAX_ENCODED_FRAME_BYTES as MAX_FRAME_BYTES,
  ActivityProtocolTranscriptValidator,
} from '../../../src/core/runtime/activity-protocol.js';

const TARGET_DIR =
  process.env.CARGO_TARGET_DIR ?? path.join(import.meta.dirname, '../target');

/**
 * @param {string} name - Executable built by Cargo.
 * @param {'debug'|'release'} [profile] - Build profile directory.
 * @returns {string} - Its absolute path.
 */
export function program(name, profile = 'debug') {
  return path.resolve(TARGET_DIR, profile, name);
}

/**
 * @param {import('node:test').TestContext} t - Owns the directory.
 * @returns {string} - Empty directory without symbolic links in its path.
 */
export function scratch(t) {
  const directory = realpathSync(mkdtempSync(path.join(tmpdir(), 'wharfie-')));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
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
 * @param {string} effectId - Effect ID being answered.
 * @param {boolean} inserted - Whether the put inserted a new key.
 * @param {object} [fields] - Replacement fields.
 * @returns {Record<string, any>} - Host effect-result frame.
 */
export function effectResultFrame(effectId, inserted, fields = {}) {
  return {
    protocol: 'wharfie.activity',
    protocolVersion: 1,
    type: 'effect-result',
    attemptId: 'attempt-1',
    effectId,
    ok: true,
    result: { inserted },
    substantiatedReplayProperties: ['idempotent', 'transactional'],
    evidence: {
      kind: 'rust-demo-put-if-absent',
      version: 1,
      destinationEffectId: `wfx_${effectId}`,
      receiptDigest: '0'.repeat(64),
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
 * Write to a program and wait until the system has the bytes, so that they are
 * there whenever the program looks next.
 * @param {import('node:child_process').ChildProcessWithoutNullStreams} child - Running program.
 * @param {Buffer} bytes - Bytes for its stdin.
 * @returns {Promise<void>}
 */
export function write(child, bytes) {
  return new Promise((resolve) => child.stdin.write(bytes, () => resolve()));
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
    const frame = parseStrict(bytes.subarray(offset, offset + size));
    // The host measures a frame by encoding it again.
    assert.equal(size, Buffer.byteLength(JSON.stringify(frame)));
    frames.push(frame);
    offset += size;
  }
  return frames;
}

/**
 * Run one attempt as a host does and check its transcript with Wharfie's own
 * validator. Stdin stays open, because the program must not wait for EOF.
 * @param {string} name - Executable.
 * @param {Record<string, any>} start - Start frame.
 * @param {{cancel?: 'with-start' | 'after-log', split?: number, release?: string}} [options] - When to cancel, how many bytes to write at a time, and a file to create after a late cancellation.
 * @returns {Promise<{logs: Record<string, any>[], terminal: Record<string, any>, stderr: string, stdout: Buffer}>} - Accepted transcript.
 */
export async function attempt(name, start, { cancel, split, release } = {}) {
  const validator = new ActivityProtocolTranscriptValidator();
  const { child, output, exited } = launch(name, [], {
    WHARFIE_NATIVE_MODE: 'activity',
  });
  const send = async (/** @type {Buffer} */ bytes) => {
    const size = split ?? bytes.length;
    for (let offset = 0; offset < bytes.length; offset += size) {
      await write(child, bytes.subarray(offset, offset + size));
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
    if (release) writeFileSync(release, '');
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

/**
 * Run one direct attempt with managed effects enabled and check every host and
 * component frame with Wharfie's own Activity Protocol v1 validator.
 * @param {string} name - Executable.
 * @param {Record<string, any>} start - Start frame.
 * @param {(request: Record<string, any>) => Record<string, any>} handleEffect - Replies with an effect-result frame.
 * @param {{env?: NodeJS.ProcessEnv}} [options] - Environment override.
 * @returns {Promise<{frames: Record<string, any>[], logs: Record<string, any>[], requests: Record<string, any>[], terminal: Record<string, any>, stderr: string, stdout: Buffer}>} - Accepted transcript.
 */
export async function attemptWithEffects(
  name,
  start,
  handleEffect,
  { env = { WHARFIE_NATIVE_MODE: 'activity-effects' } } = {},
) {
  const validator = new ActivityProtocolTranscriptValidator();
  const { child, exited } = launch(name, [], env);
  validator.acceptHostFrame(start);
  const all = [start];
  const logs = [];
  const requests = [];
  let pending = Buffer.alloc(0);
  let terminal = null;
  const rawChunks = [];

  const handleChunk = async (/** @type {Buffer} */ chunk) => {
    rawChunks.push(chunk);
    pending = Buffer.concat([pending, chunk]);
    while (pending.length >= 4) {
      const size = pending.readUInt32BE(0);
      assert.ok(size >= 1 && size <= MAX_FRAME_BYTES, `frame length ${size}`);
      if (pending.length < 4 + size) break;
      const body = pending.subarray(4, 4 + size);
      pending = pending.subarray(4 + size);
      const frame = parseStrict(body);
      assert.equal(size, Buffer.byteLength(JSON.stringify(frame)));
      validator.acceptComponentFrame(frame);
      all.push(frame);
      if (frame.type === 'log') {
        logs.push(frame);
      } else if (frame.type === 'effect-request') {
        requests.push(frame);
        const reply = handleEffect(frame);
        validator.acceptHostFrame(reply);
        all.push(reply);
        await write(child, encode(reply));
      } else {
        terminal = frame;
      }
    }
  };

  let chain = Promise.resolve();
  child.stdout.on('data', (chunk) => {
    chain = chain.then(() => handleChunk(chunk));
  });
  await write(child, encode(start));
  const { status, stderr } = await exited;
  await chain;
  assert.equal(pending.length, 0, 'truncated trailing bytes');
  assert.equal(status, 0, stderr);
  assert.ok(terminal && terminal.type === validator.snapshot().terminalType);
  return {
    frames: all,
    logs,
    requests,
    terminal,
    stderr,
    stdout: Buffer.concat(rawChunks),
  };
}

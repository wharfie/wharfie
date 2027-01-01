import { lstatSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { serializeActivityAttemptError } from '../../contracts/activity-attempt.js';
import {
  ACTIVITY_PROTOCOL_MAX_ENCODED_FRAME_BYTES as MAX_FRAME_BYTES,
  ACTIVITY_PROTOCOL_NAME,
  ACTIVITY_PROTOCOL_VERSION,
  ActivityProtocolTranscriptValidator,
} from '../../contracts/activity-protocol.js';
import { parseNativeJson } from './native-json.js';

// The same retention as the durable attempt log: 256 entries and 8 MiB, plus
// one terminal, allowing 4 framing header bytes per frame. This also bounds
// logs waiting for a slow ledger append.
const MAX_FRAMES = 257;
const MAX_OUTPUT_BYTES = 9 * MAX_FRAME_BYTES + 4 * MAX_FRAMES;

/**
 * @typedef {Readonly<Record<string, any>>} Frame
 * @typedef {{type: 'completed', result: any} | {type: 'failed'|'protocol-failed', error: Record<string, any>} | {type: 'interrupted'}} NativeOutcome
 */

/**
 * The adapter verified the program's bytes. Require that nobody else can
 * replace them, and pin the file while the host registers its supervisor.
 * @param {string} executable - Absolute path in a private directory.
 * @returns {string} - Identity of the materialized file.
 */
function programIdentity(executable) {
  if (
    typeof executable !== 'string' ||
    !isAbsolute(executable) ||
    // env(1) would read a path containing "=" as an assignment.
    /[\0=]|\p{Cs}/u.test(executable)
  ) {
    throw new Error('Invalid native activity program.');
  }
  const euid = process.geteuid?.() ?? process.getuid?.();
  const parentPath = dirname(executable);
  const parent = lstatSync(parentPath);
  const file = lstatSync(executable, { bigint: true });
  if (
    realpathSync(executable) !== executable ||
    !parent.isDirectory() ||
    (parent.mode & 0o077) !== 0 ||
    parent.uid !== euid ||
    !file.isFile() ||
    file.nlink !== 1n ||
    Number(file.uid) !== parent.uid ||
    // Executable by its owner, with no setuid, setgid or shared write bit.
    (Number(file.mode) & 0o6122) !== 0o100
  ) {
    throw new Error('Invalid native activity program.');
  }
  for (
    let current = dirname(parentPath), previous = parentPath;
    current !== previous;
    previous = current, current = dirname(current)
  ) {
    const ancestor = lstatSync(current);
    const othersCanWrite = (ancestor.mode & 0o022) !== 0;
    const sticky = (ancestor.mode & 0o1000) !== 0;
    if (
      !ancestor.isDirectory() ||
      (ancestor.uid !== 0 && ancestor.uid !== euid) ||
      (othersCanWrite && !sticky)
    ) {
      throw new Error('Invalid native activity program.');
    }
  }
  return `${file.dev}:${file.ino}:${file.ctimeNs}:${file.size}`;
}

/**
 * @param {Frame} frame - Host frame accepted by the transcript validator.
 * @returns {Buffer} - Length-prefixed UTF-8 JSON.
 */
function encode(frame) {
  const payload = Buffer.from(JSON.stringify(frame));
  // A guest applies the same strict parser. Never send it a lossy number.
  parseNativeJson(payload);
  const header = Buffer.alloc(4);
  header.writeUInt32BE(payload.length);
  return Buffer.concat([header, payload]);
}

/**
 * The host's transcript of one physical program. The worker republishes these
 * frames through the ordinary acknowledged adapter, and `matches` refuses
 * anything the program did not say. A lost program or pipe has no outcome.
 */
export class NativeActivityWire {
  /**
   * @param {string} executable - Verified private program.
   * @param {Frame} start - Exact host start frame.
   * @param {(frame: Frame) => void} onLog - Deliver an accepted log to the worker.
   */
  constructor(executable, start, onLog) {
    this.executable = executable;
    this.identity = programIdentity(executable);
    this.validator = new ActivityProtocolTranscriptValidator();
    this.start = encode(this.validator.acceptHostFrame(start));
    this.attemptId = start.attemptId;
    this.deadlineUnixMs = start.deadlineUnixMs;
    this.onLog = onLog;
    this.launched = false;
    this.bytes = 0;
    this.header = Buffer.alloc(4);
    this.buffer = this.header;
    this.offset = 0;
    /** @type {Frame[]} */
    this.logs = [];
    /** @type {Frame | null} */
    this.terminal = null;
    /** @type {NativeOutcome | null} */
    this.outcome = null;
  }

  /** @returns {Buffer} - The start frame, immediately before the launch lease. */
  launch() {
    if (programIdentity(this.executable) !== this.identity) {
      throw new Error('Native activity program changed.');
    }
    this.launched = true;
    return this.start;
  }

  /**
   * The operator's own reason stays in the host's evidence. The program only
   * learns that this attempt was cancelled.
   * @returns {Buffer | null} - One cancel frame, or null after the terminal.
   */
  cancel() {
    if (this.terminal) return null;
    return encode(
      this.validator.acceptHostFrame({
        protocol: ACTIVITY_PROTOCOL_NAME,
        protocolVersion: ACTIVITY_PROTOCOL_VERSION,
        type: 'cancel',
        attemptId: this.attemptId,
        reason: {
          code: 'cancel-requested',
          name: 'ActivityCancellationError',
          message: 'Activity cancelled.',
          details: {},
        },
      }),
    );
  }

  /**
   * Accept bytes across arbitrary pipe splits. Check a length before
   * allocating for it, and refuse the first byte after a terminal.
   * @param {Buffer} chunk - Raw program stdout.
   * @returns {void}
   */
  receive(chunk) {
    this.bytes += chunk.length;
    if (this.bytes > MAX_OUTPUT_BYTES) throw new Error('Native output limit.');
    let cursor = 0;
    while (cursor < chunk.length) {
      if (this.terminal) throw new Error('Output after a native terminal.');
      const copied = chunk.copy(this.buffer, this.offset, cursor);
      this.offset += copied;
      cursor += copied;
      if (this.offset < this.buffer.length) continue;
      this.offset = 0;
      if (this.buffer !== this.header) {
        const payload = this.buffer;
        this.buffer = this.header;
        this.accept(payload);
        continue;
      }
      const length = this.header.readUInt32BE();
      if (length < 1 || length > MAX_FRAME_BYTES) {
        throw new Error('Invalid native frame length.');
      }
      this.buffer = Buffer.alloc(length);
    }
  }

  /**
   * @param {Buffer} payload - One complete frame body.
   * @returns {void}
   */
  accept(payload) {
    const frame = this.validator.acceptComponentFrame(parseNativeJson(payload));
    if (frame.sequence > MAX_FRAMES) throw new Error('Native frame limit.');
    // There is no managed-effect adapter on this wire. Never let a program
    // wait for, or infer, evidence that the host did not produce.
    if (frame.type === 'effect-request') {
      throw new Error('Native activity effects are unsupported.');
    }
    if (frame.type === 'log') {
      this.logs.push(frame);
      this.onLog(frame);
      return;
    }
    if (
      frame.type === 'deadline-exceeded' &&
      Date.now() < this.deadlineUnixMs
    ) {
      throw new Error('Native deadline terminal preceded the deadline.');
    }
    this.terminal = frame;
  }

  /**
   * Decide the outcome once the whole process group is gone. A terminal can
   * cross a cancellation or the deadline in the pipe. As for a Node handler
   * that returns after its signal aborts, the first interruption owns the
   * outcome, and the program's own result is not reported.
   * @param {boolean} clean - Zero exit, end of output and confirmed group exit.
   * @param {boolean} interrupted - Whether the host cancelled or the deadline passed.
   * @returns {NativeOutcome | null} - Null when nothing can be said about the work.
   */
  settle(clean, interrupted) {
    if (!this.launched) {
      this.outcome = interrupted ? { type: 'interrupted' } : null;
    } else if (clean && this.terminal) {
      const { type, result, error } = this.terminal;
      if (type === 'protocol-failed' || (type === 'failed' && !interrupted)) {
        // The same bounds as an exception thrown by a Node handler.
        this.outcome = { type, error: serializeActivityAttemptError(error) };
      } else if (interrupted) this.outcome = { type: 'interrupted' };
      else if (type === 'completed') this.outcome = { type, result };
    }
    return this.outcome;
  }

  /**
   * The host separately checks that `cancelled` and `deadline-exceeded` had a
   * real interruption.
   * @param {Frame} frame - Valid component frame from the worker's adapter.
   * @returns {boolean} - Whether the program accounts for this frame.
   */
  matches(frame) {
    if (this.logs.length > 0) {
      return isDeepStrictEqual(this.logs.shift(), frame);
    }
    if (!this.outcome) return false;
    if (['cancelled', 'deadline-exceeded'].includes(frame.type)) return true;
    return isDeepStrictEqual(
      frame.type === 'completed'
        ? { type: frame.type, result: frame.result }
        : { type: frame.type, error: frame.error },
      this.outcome,
    );
  }
}

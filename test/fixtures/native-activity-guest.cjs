'use strict';

// A synthetic native activity. Tests install these bytes as a private
// executable with a Node shebang, so it runs as a separate supervised process.
// `input.mode` selects a well-behaved or broken program.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

/** @type {Record<string, any>} */
let start;
let sequence = 0;

/** @param {Buffer} bytes - Raw output, written before any exit. */
function write(bytes) {
  for (let sent = 0; sent < bytes.length; ) {
    sent += fs.writeSync(1, bytes, sent);
  }
}

/** @param {Record<string, any>} body - Frame fields after the envelope. */
function frame(body) {
  const payload = Buffer.from(
    JSON.stringify({
      protocol: 'wharfie.activity',
      protocolVersion: 1,
      attemptId: start.attemptId,
      sequence: ++sequence,
      ...body,
    }),
  );
  const header = Buffer.alloc(4);
  header.writeUInt32BE(payload.length);
  return Buffer.concat([header, payload]);
}

const send = (/** @type {Record<string, any>} */ body) => write(frame(body));
const log = (/** @type {string} */ message, fields = {}) =>
  send({ type: 'log', level: 'info', message, fields });
const terminal = (/** @type {string} */ type, message = type) =>
  send({ type, error: { code: 'guest', name: 'Guest', message, details: {} } });
const mark = (/** @type {string} */ name) =>
  fs.writeFileSync(path.join(start.input.dir, name), String(process.pid));

/** Start a descendant that ignores TERM and never exits by itself. */
function descend() {
  spawn(
    process.execPath,
    [
      '-e',
      `process.on('SIGTERM', () => {});
       require('node:fs').writeFileSync(process.argv[1], String(process.pid));
       setInterval(() => {}, 1000);`,
      path.join(start.input.dir, 'descendant'),
    ],
    { stdio: 'ignore' },
  );
}

/** Stay alive after a terminal, forever unless the test names a delay. */
function exitLater() {
  setTimeout(() => process.exit(0), start.input.exitAfterMs ?? 2 ** 31 - 1);
}

/** @type {Record<string, () => void>} */
const modes = {
  echo() {
    process.stderr.write('private-stderr'.repeat(100_000));
    log('first', { n: 1.5 });
    send({ type: 'log', level: 'warn', message: 'second', fields: {} });
    send({
      type: 'completed',
      result: {
        value: start.input.value,
        caller: start.caller,
        args: process.argv.length - 2,
        env: Object.keys(process.env),
        mode: process.env.WHARFIE_NATIVE_MODE,
        cwd: process.cwd(),
      },
    });
    process.exit(0);
  },
  fail() {
    process.stderr.write('private-stderr');
    send({ type: start.input.type ?? 'failed', error: start.input.error });
    process.exit(0);
  },
  // Answer a cancellation with the requested terminal.
  wait() {
    mark('guest');
    descend();
  },
  // Rely on the deadline in the start frame.
  deadline() {
    mark('guest');
    setTimeout(
      () => {
        terminal(start.input.answer ?? 'deadline-exceeded');
        process.exit(0);
      },
      Math.max(0, start.deadlineUnixMs - Date.now()) + 5,
    );
  },
  hang() {
    process.on('SIGTERM', () => {});
    mark('guest');
    descend();
    setInterval(() => {}, 1000);
  },
  // Finish normally and leave a descendant behind.
  orphan() {
    descend();
    const file = path.join(start.input.dir, 'descendant');
    setInterval(() => {
      if (!fs.existsSync(file) || !fs.readFileSync(file, 'utf8')) return;
      send({ type: 'completed', result: 'done' });
      process.exit(0);
    }, 5);
  },
  linger() {
    process.on('SIGTERM', () => {});
    send({ type: 'completed', result: 'done' });
    mark('guest');
    exitLater();
  },
  // Emit exact bytes: an array of frames, raw hex or { length } headers.
  raw() {
    for (const item of start.input.output) {
      if (item.hex !== undefined) write(Buffer.from(item.hex, 'hex'));
      else {
        const { trim = 0, ...body } = item;
        const bytes = frame(body);
        write(bytes.subarray(0, bytes.length - trim));
      }
    }
    if (start.input.signal) process.kill(process.pid, start.input.signal);
    else process.exit(start.input.status ?? 0);
  },
};

/** @param {Record<string, any>} received - Decoded host frame. */
function receive(received) {
  if (!start) {
    start = received;
    modes[start.input.mode]();
    return;
  }
  if (start.input.mode !== 'wait') return;
  if (received.type !== 'cancel' || received.attemptId !== start.attemptId) {
    process.exit(9);
  }
  log('cleanup', received.reason);
  if (start.input.answer === 'completed') {
    send({ type: 'completed', result: 'finished anyway' });
  } else terminal(start.input.answer);
  if (start.input.exitAfterMs) exitLater();
  else process.exit(0);
}

let pending = Buffer.alloc(0);
process.stdin.on('data', (chunk) => {
  pending = Buffer.concat([pending, chunk]);
  while (pending.length >= 4) {
    const end = 4 + pending.readUInt32BE();
    if (pending.length < end) return;
    const payload = pending.subarray(4, end);
    pending = pending.subarray(end);
    receive(JSON.parse(payload.toString('utf8')));
  }
});

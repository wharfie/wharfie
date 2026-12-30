import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmodSync, copyFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { startActivityHelper } from '../../../src/core/lib/code-execution/activity-helper.js';
import { NativeActivityWire } from '../../../src/core/lib/code-execution/native-activity-wire.js';
import {
  EXECUTION_LEDGER_ATTEMPT_LOG_MAX_CUMULATIVE_PAYLOAD_BYTES as MAX_LOG_BYTES,
  EXECUTION_LEDGER_ATTEMPT_LOG_MAX_ENTRIES as MAX_LOGS,
} from '../../../src/core/lib/ledger/attempt-log.js';
import { ACTIVITY_PROTOCOL_MAX_ENCODED_FRAME_BYTES as MAX_FRAME_BYTES } from '../../../src/core/runtime/activity-protocol.js';
import {
  attempt,
  attemptWithEffects,
  cancelFrame,
  decode,
  effectResultFrame,
  encode,
  launch,
  parseStrict,
  program,
  scratch,
  startFrame,
  write,
} from './host.mjs';

const GUEST = 'conformance-guest';
const ACTIVITY = { WHARFIE_NATIVE_MODE: 'activity' };
const ACTIVITY_EFFECTS = { WHARFIE_NATIVE_MODE: 'activity-effects' };
const MAP = { WHARFIE_NATIVE_MODE: 'map' };

test('typed values cross unchanged', async () => {
  const input = {
    text: 'é\n"\\\u2028😀',
    numbers: [
      0,
      -1,
      0.1,
      1e-6,
      9.999999999999997e-7,
      1e-7,
      2 ** -25,
      1000000000000000.25,
      5e-324,
      Number.MAX_SAFE_INTEGER,
      1.5e10,
    ],
    nested: { empty: {}, list: [[], null, true] },
    '': 'a:b',
  };
  for (const value of [input, null, false, 0, '', []]) {
    const { terminal, logs } = await attempt(GUEST, startFrame('echo', value));
    assert.equal(terminal.type, 'completed');
    assert.equal(terminal.sequence, 1);
    assert.deepEqual(terminal.result, value);
    assert.deepEqual(logs, []);
  }
  const { terminal } = await attempt(GUEST, startFrame('numbers'));
  assert.deepEqual(terminal.result, [
    1,
    1e-7,
    0.1,
    5e-324,
    Number.MIN_SAFE_INTEGER,
  ]);
});

test('the context carries every host identity and separate metadata', async () => {
  const deadlineUnixMs = Date.now() + 60_000;
  const metadata = { attemptId: 'not-the-attempt' };
  const start = startFrame('context', null, {
    attemptId: '\u{1F600}'.repeat(128), // Exactly 512 bytes.
    caller: { metadata },
    deadlineUnixMs,
  });
  const { terminal } = await attempt(GUEST, start);
  const { debug, ...result } = terminal.result;
  assert.ok(debug.includes('invocation-1') && !debug.includes('fence-1'));
  assert.deepEqual(result, {
    ids: [
      start.revisionId,
      'context',
      'run-1',
      'invocation-1',
      start.attemptId,
      'fence-1',
    ],
    deadline: deadlineUnixMs,
    metadata,
  });
  const without = await attempt(GUEST, startFrame('context'));
  assert.equal(without.terminal.result.deadline, null);
});

test('the documented external key follows an invocation, not an attempt', async () => {
  const key = async (/** @type {object} */ fields) => {
    const start = startFrame('external-key', 'production', fields);
    return (await attempt(GUEST, start)).terminal.result;
  };
  const direct = { runId: 'run-1', invocationId: 'manual' };
  const first = await key(direct);
  const retry = { attemptId: 'attempt-2', fencingToken: 'fence-2' };
  assert.equal(await key({ ...direct, ...retry }), first);

  const others = [
    { runId: 'run-2', invocationId: 'manual' }, // Another direct run.
    { runId: 'run-1', invocationId: 'wfi_first' }, // Two steps of one run.
    { runId: 'run-1', invocationId: 'wfi_second' },
    { ...direct, revisionId: `wrv1_${'B'.repeat(42)}A` },
    { ...direct, input: 'staging' },
    // IDs that would run together with a separator between them.
    { runId: 'a:b', invocationId: 'c' },
    { runId: 'a', invocationId: 'b:c' },
    { runId: 'a","b', invocationId: 'c' },
    { runId: 'a', invocationId: 'b","c' },
  ];
  const keys = await Promise.all(others.map(key));
  assert.equal(new Set([first, ...keys]).size, others.length + 1);
});

test('a failed handler reports a typed error and still exits 0', async () => {
  const { terminal } = await attempt(GUEST, startFrame('denied'));
  assert.equal(terminal.type, 'failed');
  assert.deepEqual(terminal.error, {
    code: 'quota-exceeded',
    name: 'QuotaError',
    message: 'Too many é.',
    details: { limit: 3 },
  });
});

test('input of another type fails before the handler', async () => {
  for (const input of [
    null,
    {},
    { count: -1 },
    { count: 'secret' },
    { count: 1, secret: 2 },
  ]) {
    const { terminal, stderr } = await attempt(
      GUEST,
      startFrame('typed', input),
    );
    assert.equal(terminal.type, 'failed');
    assert.equal(terminal.error.code, 'invalid-input');
    // Serde's own message would quote the input.
    assert.ok(!(JSON.stringify(terminal) + stderr).includes('secret'));
  }
  const { terminal } = await attempt(GUEST, startFrame('typed', { count: 1 }));
  assert.deepEqual(terminal.result, { count: 1 });
});

test('logs are ordered from 1 and share the sequence with the terminal', async () => {
  const { logs, terminal } = await attempt(GUEST, startFrame('logs'));
  assert.deepEqual(
    logs.map(({ sequence, level, message, fields }) => [
      sequence,
      level,
      message,
      fields,
    ]),
    [
      [1, 'trace', 'one', {}],
      [2, 'debug', 'two', { n: 0.1 }],
      [3, 'info', 'three\n\u2028"', { count: 3 }],
      [4, 'warn', '', {}],
      [5, 'error', 'five', {}],
    ],
  );
  assert.equal(terminal.sequence, 6);
});

test('a rejected log leaves no gap', async () => {
  const { logs, terminal } = await attempt(GUEST, startFrame('bad-logs'));
  assert.deepEqual(
    logs.map(({ sequence, message }) => [sequence, message]),
    [[1, 'good']],
  );
  assert.equal(terminal.sequence, 2);
  assert.deepEqual(terminal.result, Array(7).fill('invalid-log'));
});

test('logs stop at the durable limits and the handler can finish', async () => {
  const many = await attempt(GUEST, startFrame('many-logs', 1));
  assert.deepEqual(many.terminal.result, { sent: MAX_LOGS, code: 'log-limit' });
  assert.equal(many.terminal.sequence, MAX_LOGS + 1);

  const large = await attempt(GUEST, startFrame('many-logs', 500_000));
  assert.deepEqual(large.terminal.result, { sent: 16, code: 'log-limit' });
  const size = JSON.stringify(large.logs[0]).length;
  assert.ok(16 * size < MAX_LOG_BYTES && 17 * size > MAX_LOG_BYTES);
});

test('printing and child processes cannot reach the frames', async () => {
  const { logs, terminal, stdout, stderr } = await attempt(
    GUEST,
    startFrame('noisy'),
  );
  assert.equal(terminal.result, 3);
  assert.equal(logs.length, 1);
  assert.ok(!stdout.includes('secret'));
  for (const text of ['line', 'without newline', 'child', 'at exit']) {
    assert.ok(stderr.includes(`secret ${text}`), text);
  }
});

test('a child cannot consume a cancellation', async () => {
  // The child reads its stdin to the end before the handler looks.
  const { terminal, stderr } = await attempt(GUEST, startFrame('child-reads'), {
    cancel: 'after-log',
  });
  assert.equal(terminal.type, 'cancelled');
  assert.match(stderr, /^child read 0 bytes$/mu);
});

test('a process left behind does not hold stdout open', async (t) => {
  const { child, output } = launch(GUEST, [], ACTIVITY);
  child.stdin.write(encode(startFrame('orphan')));
  await once(child.stdout, 'end');
  const [terminal] = decode(Buffer.concat(output));
  t.after(() => {
    child.stderr.destroy();
    process.kill(terminal.result, 'SIGKILL');
  });
  // Throws if the process has already exited and closed the pipe by itself.
  process.kill(terminal.result, 0);
});

test('a panic is a protocol failure without its message', async () => {
  const { logs, terminal, stdout, stderr } = await attempt(
    GUEST,
    startFrame('panics'),
  );
  assert.equal(logs.length, 1);
  assert.equal(terminal.type, 'protocol-failed');
  assert.ok(!stdout.includes('secret'));
  assert.ok(!stderr.includes('secret'));
  assert.match(stderr, /panicked at .*main\.rs:\d+/u);
});

test('an unusable result or error is a protocol failure', async () => {
  for (const activity of [
    'nan',
    'negative-zero',
    'unsafe-integer',
    'large-float',
    'duplicate',
    'large',
    'large-frame',
    'tiny-numbers',
    'not-registered',
  ]) {
    const { terminal } = await attempt(GUEST, startFrame(activity));
    assert.equal(terminal.type, 'protocol-failed', activity);
    assert.equal(terminal.sequence, 1);
  }
  for (const input of ['code', 'name', 'details', 'message']) {
    const { terminal } = await attempt(GUEST, startFrame('bad-error', input));
    assert.equal(terminal.type, 'protocol-failed', input);
  }
});

test('asking whether a result fits predicts its outcome and sends nothing', async () => {
  const attemptId = '"\\é';
  // The tenth frame has a longer sequence number than the first.
  for (const [unit, logs] of [
    ['x', 0],
    ['"\n\u0001', 9],
    ['é😀', 0],
  ]) {
    const around = Buffer.byteLength(
      JSON.stringify({
        protocol: 'wharfie.activity',
        protocolVersion: 1,
        type: 'completed',
        attemptId,
        sequence: Number(logs) + 1,
        result: '',
      }),
    );
    const size = Buffer.byteLength(JSON.stringify(unit)) - 2;
    const count = Math.floor((MAX_FRAME_BYTES - around) / size);
    const padding = (MAX_FRAME_BYTES - around) % size;
    for (const [extra, fits] of [
      [0, true],
      [1, false],
    ]) {
      const result = [unit, count, padding + Number(extra)];
      const run = await attempt(
        GUEST,
        startFrame('preflight', { logs, result }, { attemptId }),
      );
      const { terminal, stdout, stderr } = run;
      assert.equal(stderr, `fits: ${fits}\n`);
      assert.equal(terminal.type, fits ? 'completed' : 'protocol-failed');
      assert.equal(run.logs.length, logs);
      assert.equal(terminal.sequence, Number(logs) + 1);
      const sent = decode(stdout).at(-1);
      const bytes = Buffer.byteLength(JSON.stringify(sent));
      if (fits) assert.equal(bytes, MAX_FRAME_BYTES);
    }
  }
});

test('a cancellation that arrives with the start prevents the handler', async () => {
  for (const activity of ['cooperative', 'oblivious', 'not-registered']) {
    const { logs, terminal, stderr } = await attempt(
      GUEST,
      startFrame(activity),
      { cancel: 'with-start' },
    );
    assert.deepEqual(logs, []);
    assert.equal(terminal.type, 'cancelled');
    assert.equal(stderr, ''); // A handler that ran would have printed.
  }
});

test('a cancellation during the handler decides its outcome', async (t) => {
  const directory = scratch(t);
  for (const activity of ['cooperative', 'stubborn', 'oblivious']) {
    const release = path.join(directory, activity);
    const { logs, terminal, stderr } = await attempt(
      GUEST,
      startFrame(activity, release),
      { cancel: 'after-log', release },
    );
    assert.equal(logs.length, 1);
    assert.equal(terminal.type, 'cancelled', activity);
    assert.equal(terminal.sequence, 2);
    if (activity !== 'oblivious') assert.match(stderr, /saw Cancelled/u);
  }
});

test('frames may arrive one byte at a time', async () => {
  const { terminal } = await attempt(GUEST, startFrame('cooperative'), {
    cancel: 'after-log',
    split: 1,
  });
  assert.equal(terminal.type, 'cancelled');
});

test('a deadline before, during or after the handler decides its outcome', async (t) => {
  const past = await attempt(
    GUEST,
    startFrame('oblivious', null, { deadlineUnixMs: 1 }),
  );
  assert.deepEqual(past.logs, []);
  assert.equal(past.stderr, '');
  assert.equal(past.terminal.type, 'deadline-exceeded');

  // Leave a busy machine time to start all three before the deadline.
  const release = path.join(scratch(t), 'release');
  const deadlineUnixMs = Date.now() + 5000;
  setTimeout(() => writeFileSync(release, ''), 5300);
  await Promise.all(
    ['cooperative', 'stubborn', 'oblivious'].map(async (activity) => {
      const { logs, terminal, stderr } = await attempt(
        GUEST,
        startFrame(activity, release, { deadlineUnixMs }),
      );
      assert.equal(logs.length, 1);
      assert.equal(terminal.type, 'deadline-exceeded', activity);
      assert.ok(Date.now() >= deadlineUnixMs);
      if (activity !== 'oblivious') {
        assert.match(stderr, /saw DeadlineExceeded/u);
      }
    }),
  );
  const { terminal } = await attempt(
    GUEST,
    startFrame('oblivious', null, { deadlineUnixMs: Date.now() + 60_000 }),
  );
  assert.equal(terminal.type, 'completed');
});

test('a cancellation that has arrived outranks a passed deadline', async () => {
  // The host accepted it first, and then accepts no deadline outcome.
  const { terminal } = await attempt(
    GUEST,
    startFrame('oblivious', null, { deadlineUnixMs: 1 }),
    { cancel: 'with-start' },
  );
  assert.equal(terminal.type, 'cancelled');
});

test('closing stdin is not a cancellation', async (t) => {
  const release = path.join(scratch(t), 'release');
  const { child, exited, output } = launch(GUEST, [], ACTIVITY);
  child.stdin.write(encode(startFrame('oblivious', release)));
  while (!output.length) await once(child.stdout, 'data');
  child.stdin.end(() => writeFileSync(release, ''));
  const { status, stdout } = await exited;
  assert.equal(status, 0);
  assert.equal(decode(stdout).at(-1)?.type, 'completed');
});

test('an invalid control frame is a protocol failure', async () => {
  const cancel = cancelFrame();
  const cases = {
    'another attempt': encode(cancelFrame({ attemptId: 'attempt-2' })),
    'an unknown field': encode(cancelFrame({ extra: 1 })),
    'an incomplete reason': encode(cancelFrame({ reason: { code: 'x' } })),
    'a second start': encode(startFrame('stubborn')),
    'an unsolicited effect result': encode({
      ...cancel,
      type: 'effect-result',
    }),
    'two cancellations': Buffer.concat([encode(cancel), encode(cancel)]),
    'a zero length': Buffer.alloc(4),
    'an excessive length': Buffer.from([0, 16, 0, 1]),
    'text lines': Buffer.from('cancel\n'),
  };
  for (const [name, bytes] of Object.entries(cases)) {
    const { child, exited, output } = launch(GUEST, [], ACTIVITY);
    child.stdin.write(encode(startFrame('stubborn')));
    while (!output.length) await once(child.stdout, 'data');
    child.stdin.write(bytes);
    const { status, stdout, stderr } = await exited;
    assert.equal(status, 0, name);
    assert.equal(decode(stdout).at(-1)?.type, 'protocol-failed', name);
    assert.match(stderr, /saw ProtocolFailed/u, name);
  }
});

test('an unfinished control frame never blocks or succeeds', async (t) => {
  const directory = scratch(t);
  const bytes = encode(cancelFrame());
  for (const end of [false, true]) {
    for (const length of [1, 4, bytes.length - 1]) {
      const release = path.join(directory, `${end}-${length}`);
      const { child, exited, output } = launch(GUEST, [], ACTIVITY);
      child.stdin.write(encode(startFrame('oblivious', release)));
      while (!output.length) await once(child.stdout, 'data');
      await write(child, bytes.subarray(0, length));
      if (end) await new Promise((resolve) => child.stdin.end(resolve));
      writeFileSync(release, '');
      const { status, stdout } = await exited;
      assert.equal(status, 0);
      assert.equal(decode(stdout).at(-1)?.type, 'protocol-failed');
    }
  }
  // An unfinished control frame must still fail closed after a deadline passes.
  for (const length of [1, 4, bytes.length - 1]) {
    const { child, exited } = launch(GUEST, [], ACTIVITY);
    await write(
      child,
      Buffer.concat([
        encode(startFrame('oblivious', null, { deadlineUnixMs: 1 })),
        bytes.subarray(0, length),
      ]),
    );
    const { status, stdout } = await exited;
    assert.equal(status, 0);
    assert.equal(decode(stdout).at(-1)?.type, 'protocol-failed');
  }
});

test('an invalid start produces no frame', async () => {
  const valid = startFrame('echo');
  const text = JSON.stringify(valid);
  const cases = {
    'no bytes': Buffer.alloc(0),
    'a partial header': Buffer.from([0, 0]),
    'a truncated frame': encode(valid).subarray(0, -1),
    'a zero length': Buffer.alloc(4),
    'an excessive length': Buffer.from([0, 16, 0, 1]),
    'text without a length': Buffer.from(text),
    'invalid UTF-8': Buffer.from([0, 0, 0, 3, 0x22, 0xff, 0x22]),
    'two values': encode(`${text} ${text}`),
    'a repeated key': encode(text.replace('{', '{"runId":"run-1",')),
    'an escaped repeated key': encode(
      text.replace('null', '{"a":1,"\\u0061":1}'),
    ),
    'negative zero': encode(text.replace('null', '-0')),
    'an unsafe integer': encode(text.replace('null', '9007199254740993')),
    'a cancellation first': encode(cancelFrame()),
    'an unknown field': encode({ ...valid, extra: 1 }),
    'another version': encode({ ...valid, protocolVersion: 2 }),
    'another protocol': encode({ ...valid, protocol: 'other' }),
    'a zero deadline': encode({ ...valid, deadlineUnixMs: 0 }),
    'a null deadline': encode({ ...valid, deadlineUnixMs: null }),
    'a fractional deadline': encode({ ...valid, deadlineUnixMs: 1.5 }),
    'an unsafe activity ID': encode({ ...valid, activityId: 'Echo' }),
    'a noncanonical revision': encode({
      ...valid,
      revisionId: `wrv1_${'A'.repeat(42)}B`,
    }),
    'an empty fence': encode({ ...valid, fencingToken: '' }),
    'an oversized run ID': encode({ ...valid, runId: 'é'.repeat(257) }),
    'an unknown caller field': encode({
      ...valid,
      caller: { metadata: {}, extra: 1 },
    }),
    ...Object.fromEntries(
      Object.keys(valid).map((key) => [
        `no ${key}`,
        encode({ ...valid, [key]: undefined }),
      ]),
    ),
  };
  for (const [name, bytes] of Object.entries(cases)) {
    const { child, exited } = launch(GUEST, [], ACTIVITY);
    child.stdin.end(bytes);
    const { status, stdout, stderr } = await exited;
    assert.equal(status, 1, name);
    assert.equal(stdout.length, 0, name);
    assert.match(stderr, /^wharfie-app: /u, name);
  }
});

test('exiting inside a handler leaves no terminal', async () => {
  const { child, exited } = launch(GUEST, [], ACTIVITY);
  child.stdin.write(encode(startFrame('exits')));
  const { status, stdout } = await exited;
  assert.equal(status, 0);
  assert.equal(stdout.length, 0);
});

test('a host that stops reading gets no success status', async () => {
  const { child, exited } = launch(GUEST, [], ACTIVITY);
  child.stdout.destroy();
  child.stdin.write(encode(startFrame('oblivious')));
  assert.equal((await exited).status, 1);
});

test('the mapper receives the exact arguments and prints one value', async () => {
  const args = ['--help', '', '--', 'a b', '$HOME', 'é'];
  const { status, stdout, stderr } = await launch(GUEST, args, MAP).exited;
  assert.equal(status, 0);
  assert.deepEqual(parseStrict(stdout), { args });
  assert.equal(stderr, 'secret line\n');
});

test('a failed mapping prints no input', async () => {
  for (const [flag, status, message] of [
    ['--fail', 1, /^secret line\nUsage: guest\n$/u],
    ['--unsafe', 1, /exact JSON/u],
    ['--large', 1, /at most 1 MiB/u],
    ['--panic', 101, /^wharfie-app: panicked at /mu],
  ]) {
    const mapped = await launch(GUEST, [String(flag)], MAP).exited;
    assert.equal(mapped.status, status);
    assert.equal(mapped.stdout.length, 0);
    assert.match(mapped.stderr, /** @type {RegExp} */ (message));
    assert.ok(!mapped.stderr.includes('secret panic'));
  }
});

test('only the mode variable selects a role', async () => {
  const cli = await launch(GUEST, ['activity', '--map', '']).exited;
  assert.equal(cli.status, 7);
  assert.equal(cli.stdout.toString(), '["activity", "--map", ""]\n');

  for (const mode of ['', 'cli', 'ACTIVITY']) {
    const { status, stdout } = await launch(GUEST, [], {
      WHARFIE_NATIVE_MODE: mode,
    }).exited;
    assert.equal(status, 1);
    assert.equal(stdout.length, 0);
  }
  const extra = launch(GUEST, ['argument'], ACTIVITY);
  extra.child.stdin.write(encode(startFrame('echo')));
  const { status, stdout } = await extra.exited;
  assert.equal(status, 1);
  assert.equal(stdout.length, 0);

  for (const env of [{}, MAP]) {
    const { status, stdout } = await launch('verify-digest', [], env).exited;
    assert.equal(status, 1);
    assert.equal(stdout.length, 0);
  }
});

test('managed effects fail closed without wire output when unavailable', async () => {
  const sample = { effectId: 'put-0', key: 'k', value: 'v' };

  // Plain WHARFIE_NATIVE_MODE=activity (as Node hosts use), even with manual invocationId.
  const nodeHosted = await attempt(
    GUEST,
    startFrame('effect-catch', sample, { invocationId: 'manual' }),
  );
  assert.equal(nodeHosted.terminal.type, 'completed');
  assert.equal(nodeHosted.terminal.sequence, 1);
  assert.deepEqual(nodeHosted.logs, []);
  assert.deepEqual(nodeHosted.terminal.result, {
    available: false,
    ok: false,
    code: 'effect-handler-unavailable',
    name: 'ActivityEffectUnavailableError',
    message: 'Managed effects are not available in this attempt.',
    details: {},
  });

  // Uncaught call fails cleanly as `failed` with zero effect-request frames.
  const uncaught = await attempt(
    GUEST,
    startFrame('effect-put', [sample], { invocationId: 'manual' }),
  );
  assert.equal(uncaught.terminal.type, 'failed');
  assert.equal(uncaught.terminal.sequence, 1);
  assert.equal(uncaught.terminal.error.code, 'effect-handler-unavailable');

  // Host advertises effects, but workflow invocationId is not manual.
  const workflowStep = await attemptWithEffects(
    GUEST,
    startFrame('effect-catch', sample, { invocationId: 'wfi_step' }),
    () => {
      throw new Error('effect handler must not be called');
    },
  );
  assert.deepEqual(workflowStep.requests, []);
  assert.equal(workflowStep.terminal.type, 'completed');
  assert.equal(workflowStep.terminal.sequence, 1);
  assert.equal(workflowStep.terminal.result.available, false);
  assert.equal(workflowStep.terminal.result.code, 'effect-handler-unavailable');

  // Host advertises effects and invocationId is manual, but activity did not opt in.
  const unopted = await attemptWithEffects(
    GUEST,
    startFrame('effect-unopted', null, { invocationId: 'manual' }),
    () => {
      throw new Error('effect handler must not be called');
    },
  );
  assert.deepEqual(unopted.requests, []);
  assert.equal(unopted.terminal.type, 'completed');
  assert.equal(unopted.terminal.sequence, 1);
  assert.deepEqual(unopted.terminal.result, {
    available: false,
    code: 'effect-handler-unavailable',
    name: 'ActivityEffectUnavailableError',
  });
});

test('opted-in direct activities exchange typed put-if-absent frames', async () => {
  const seen = new Map();
  const start = startFrame(
    'effect-put',
    [
      {
        effectId: 'put-0',
        key: 'order-1',
        value: { amount: 1.0, ratio: 0.1, tags: ['a'] },
        log: 'before-first',
      },
      {
        effectId: 'put-1',
        key: 'order-1',
        value: { amount: 2 },
        log: 'before-second',
      },
    ],
    { invocationId: 'manual' },
  );
  const { logs, requests, terminal } = await attemptWithEffects(
    GUEST,
    start,
    (request) => {
      assert.equal(request.capability, 'application-state');
      assert.equal(request.operation, 'put-if-absent');
      assert.deepEqual(request.requestedReplayProperties, [
        'idempotent',
        'transactional',
      ]);
      const inserted = !seen.has(request.input.key);
      if (inserted) seen.set(request.input.key, request.input.value);
      return effectResultFrame(request.effectId, inserted);
    },
  );
  assert.equal(logs.length, 2);
  assert.equal(requests.length, 2);
  assert.equal(logs[0].sequence, 1);
  assert.equal(requests[0].sequence, 2);
  assert.equal(logs[1].sequence, 3);
  assert.equal(requests[1].sequence, 4);
  assert.equal(terminal.sequence, 5);
  assert.equal(terminal.type, 'completed');
  assert.deepEqual(terminal.result, {
    available: true,
    results: [true, false],
  });
  assert.deepEqual(seen.get('order-1'), { amount: 1, ratio: 0.1, tags: ['a'] });
});

test('a managed write leaves room for a full reply and terminal before dispatch', async () => {
  const attemptId = '\u0001'.repeat(512);
  const id = '"\\\u0002é'.repeat(102) + 'é';
  assert.equal(Buffer.byteLength(id), 512);
  const size = (/** @type {object} */ frame) => encode(frame).length - 4;
  const reply = effectResultFrame(id, false, { attemptId });
  reply.evidence.padding = '';
  reply.evidence.padding = 'y'.repeat(MAX_FRAME_BYTES - size(reply));
  const fields = { attemptId, invocationId: 'manual' };
  const run = (/** @type {number[]} */ logs, result = 0, response = reply) => {
    const start = startFrame('effect-budget', { logs, id, result }, fields);
    return attemptWithEffects(GUEST, start, () => response);
  };

  // Measure the envelopes with the escaped IDs and single-digit sequences.
  const empty = await run([0]);
  const log = MAX_FRAME_BYTES - size(empty.logs[0]);
  const last = log - size(empty.requests[0]);
  const result = MAX_FRAME_BYTES - size(empty.terminal);
  const prefix = Array(6).fill(log);
  const full = await run([...prefix, last], result);
  assert.equal(full.logs.length, 7);
  assert.equal(full.requests.length, 1);
  assert.equal(full.terminal.type, 'completed');
  assert.equal(size(full.terminal), MAX_FRAME_BYTES);
  assert.equal(
    full.frames.slice(1, -1).reduce((sum, frame) => sum + size(frame), 0),
    MAX_LOG_BYTES,
  );

  const small = effectResultFrame(id, false, { attemptId });
  const spare = await run([...prefix, last], 0, small);
  assert.equal(spare.logs.at(-1)?.message, 'after');

  // One byte over, and the former boundary of 8 MiB through the request.
  for (const logs of [
    [...prefix, last + 1],
    [...prefix, log, last],
  ]) {
    const over = await run(logs, result);
    assert.deepEqual(over.requests, []);
    assert.equal(over.terminal.sequence, logs.length + 1);
    assert.equal(over.terminal.error.code, 'effect-limit');
  }
});

test('effect requests reject invalid inputs, duplicates and the 17th write locally', async () => {
  const bad = await attemptWithEffects(
    GUEST,
    startFrame('effect-bad-requests', null, { invocationId: 'manual' }),
    (request) => effectResultFrame(request.effectId, true),
  );
  assert.equal(bad.requests.length, 1);
  assert.equal(bad.requests[0].effectId, 'good');
  assert.equal(bad.requests[0].sequence, 1);
  assert.equal(bad.terminal.sequence, 2);
  assert.deepEqual(bad.terminal.result, {
    codes: Array(10).fill('invalid-effect-request'),
    inserted: true,
    dupCode: 'duplicate-effect-id',
  });

  const many = await attemptWithEffects(
    GUEST,
    startFrame('effect-many', null, { invocationId: 'manual' }),
    (request) => effectResultFrame(request.effectId, true),
  );
  assert.equal(many.requests.length, 16);
  assert.equal(many.terminal.sequence, 17);
  assert.deepEqual(many.terminal.result, { sent: 16, code: 'effect-limit' });
});

test('a host-rejected effect result surfaces as a catchable ActivityError', async () => {
  const { requests, terminal } = await attemptWithEffects(
    GUEST,
    startFrame(
      'effect-catch',
      { effectId: 'put-0', key: 'k', value: 'v' },
      { invocationId: 'manual' },
    ),
    (request) => ({
      protocol: 'wharfie.activity',
      protocolVersion: 1,
      type: 'effect-result',
      attemptId: 'attempt-1',
      effectId: request.effectId,
      ok: false,
      error: {
        code: 'quota-exceeded',
        name: 'QuotaError',
        message: 'Store full.',
        details: { limit: 16 },
      },
      substantiatedReplayProperties: ['idempotent', 'transactional'],
      evidence: { kind: 'test', version: 1 },
    }),
  );
  assert.equal(requests.length, 1);
  assert.equal(terminal.type, 'completed');
  assert.deepEqual(terminal.result, {
    available: true,
    ok: false,
    code: 'quota-exceeded',
    name: 'QuotaError',
    message: 'Store full.',
    details: { limit: 16 },
  });
});

test('cancellation, deadline, disconnect and invalid effect results fail closed', async () => {
  const start = (fields = {}) =>
    startFrame('effect-stubborn', null, { invocationId: 'manual', ...fields });

  // EOF while waiting for effect-result must withhold any terminal frame.
  {
    const { child, output, exited } = launch(GUEST, [], ACTIVITY_EFFECTS);
    await write(child, encode(start()));
    while (!output.length) await once(child.stdout, 'data');
    child.stdin.end();
    const { status, stdout } = await exited;
    assert.equal(status, 1);
    const frames = decode(stdout);
    assert.equal(frames.length, 1);
    assert.equal(frames[0].type, 'effect-request');
  }

  // Cancel arriving while waiting for effect-result produces cancelled terminal.
  {
    const { child, output, exited } = launch(GUEST, [], ACTIVITY_EFFECTS);
    await write(child, encode(start()));
    while (!output.length) await once(child.stdout, 'data');
    await write(child, encode(cancelFrame()));
    const { status, stdout } = await exited;
    assert.equal(status, 0);
    const frames = decode(stdout);
    assert.equal(frames.at(-1)?.type, 'cancelled');
  }

  // Pipelined effect-result followed by cancel still reports cancelled terminal.
  {
    const { child, output, exited } = launch(GUEST, [], ACTIVITY_EFFECTS);
    await write(child, encode(start()));
    while (!output.length) await once(child.stdout, 'data');
    await write(
      child,
      Buffer.concat([
        encode(effectResultFrame('put-0', true)),
        encode(cancelFrame()),
      ]),
    );
    const { status, stdout } = await exited;
    assert.equal(status, 0);
    assert.equal(decode(stdout).at(-1)?.type, 'cancelled');
  }

  // A byte-split cancel already in flight prevents emitting a subsequent effect-request.
  {
    const cancelBytes = encode(cancelFrame());
    const { child, output, exited } = launch(GUEST, [], ACTIVITY_EFFECTS);
    await write(
      child,
      encode(
        startFrame(
          'effect-put',
          [
            { effectId: 'put-0', key: 'k0', value: 1 },
            { effectId: 'put-1', key: 'k1', value: 2 },
          ],
          { invocationId: 'manual' },
        ),
      ),
    );
    while (!output.length) await once(child.stdout, 'data');
    await write(
      child,
      Buffer.concat([
        encode(effectResultFrame('put-0', true)),
        cancelBytes.subarray(0, 2),
      ]),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    await write(child, cancelBytes.subarray(2));
    const { status, stdout } = await exited;
    assert.equal(status, 0);
    const frames = decode(stdout);
    assert.deepEqual(
      frames.map((frame) => frame.type),
      ['effect-request', 'cancelled'],
    );
  }

  // Trailing bytes after a byte-split cancel still fail closed without emitting another effect-request.
  {
    const cancelBytes = encode(cancelFrame());
    const { child, output, exited } = launch(GUEST, [], ACTIVITY_EFFECTS);
    await write(
      child,
      encode(
        startFrame(
          'effect-put',
          [
            { effectId: 'put-0', key: 'k0', value: 1 },
            { effectId: 'put-1', key: 'k1', value: 2 },
          ],
          { invocationId: 'manual' },
        ),
      ),
    );
    while (!output.length) await once(child.stdout, 'data');
    await write(
      child,
      Buffer.concat([
        encode(effectResultFrame('put-0', true)),
        cancelBytes.subarray(0, 2),
      ]),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    await write(child, Buffer.concat([cancelBytes.subarray(2), Buffer.of(0)]));
    const { status, stdout } = await exited;
    assert.equal(status, 0);
    const frames = decode(stdout);
    assert.deepEqual(
      frames.map((frame) => frame.type),
      ['effect-request', 'protocol-failed'],
    );
  }

  // Deadline expiring while waiting for effect-result reports deadline-exceeded.
  {
    const { child, output, exited } = launch(GUEST, [], ACTIVITY_EFFECTS);
    await write(child, encode(start({ deadlineUnixMs: Date.now() + 150 })));
    while (!output.length) await once(child.stdout, 'data');
    const { status, stdout } = await exited;
    assert.equal(status, 0);
    assert.equal(decode(stdout).at(-1)?.type, 'deadline-exceeded');
  }

  // Malformed or mismatched effect-result frames produce protocol-failed.
  for (const [label, reply] of [
    ['wrong effectId', effectResultFrame('other', true)],
    ['wrong attemptId', effectResultFrame('put-0', true, { attemptId: 'b' })],
    [
      'missing replay property',
      effectResultFrame('put-0', true, {
        substantiatedReplayProperties: ['idempotent'],
      }),
    ],
    [
      'extra result field',
      effectResultFrame('put-0', true, {
        result: { inserted: true, extra: 1 },
      }),
    ],
    [
      'non-object evidence',
      effectResultFrame('put-0', true, { evidence: 'bad' }),
    ],
    ['extra top field', effectResultFrame('put-0', true, { extra: 1 })],
  ]) {
    const { child, output, exited } = launch(GUEST, [], ACTIVITY_EFFECTS);
    await write(child, encode(start()));
    while (!output.length) await once(child.stdout, 'data');
    await write(child, encode(reply));
    const { status, stdout } = await exited;
    assert.equal(status, 0, label);
    assert.equal(decode(stdout).at(-1)?.type, 'protocol-failed', label);
  }
});

test('packaged Node host supervisor keeps non-effect handlers working and fails closed on effects', async (t) => {
  const dir = scratch(t);
  chmodSync(dir, 0o700);
  const executable = path.join(dir, 'program');
  copyFileSync(program(GUEST), executable);
  chmodSync(executable, 0o500);

  const runOnNodeHost = async (/** @type {Record<string, any>} */ start) => {
    const logs = [];
    const wire = new NativeActivityWire(executable, start, (frame) =>
      logs.push(frame),
    );
    const helper = startActivityHelper({}, dir, undefined, undefined, wire);
    const result = await helper.closed;
    assert.equal(result.ok, true, JSON.stringify(result));
    return { logs, outcome: wire.settle(result.ok, false) };
  };

  // Ordinary handlers not using managed effects work unchanged on the Node host.
  const plain = await runOnNodeHost(startFrame('logs'));
  assert.equal(plain.logs.length, 5);
  assert.deepEqual(plain.outcome, { type: 'completed', result: 5 });

  // A 127-deep input (128-deep start frame, the host boundary) crosses cleanly.
  let deep = true;
  for (let i = 0; i < 127; i += 1) deep = [deep];
  const nested = await runOnNodeHost(startFrame('echo', deep));
  assert.deepEqual(nested.outcome, { type: 'completed', result: deep });

  // Opted-in handlers still fail closed with zero effect-request frames on the Node host.
  const sample = { effectId: 'put-0', key: 'k', value: 'v' };
  const caught = await runOnNodeHost(
    startFrame('effect-catch', sample, { invocationId: 'manual' }),
  );
  assert.deepEqual(caught.logs, []);
  assert.deepEqual(caught.outcome, {
    type: 'completed',
    result: {
      available: false,
      ok: false,
      code: 'effect-handler-unavailable',
      name: 'ActivityEffectUnavailableError',
      message: 'Managed effects are not available in this attempt.',
      details: {},
    },
  });

  const uncaught = await runOnNodeHost(
    startFrame('effect-put', [sample], { invocationId: 'manual' }),
  );
  assert.deepEqual(uncaught.logs, []);
  assert.equal(uncaught.outcome?.type, 'failed');
  assert.equal(uncaught.outcome?.error?.code, 'effect-handler-unavailable');
});

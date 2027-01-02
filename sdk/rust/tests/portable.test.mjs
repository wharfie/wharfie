import assert from 'node:assert/strict';
import test from 'node:test';

import { ACTIVITY_PROTOCOL_MAX_ENCODED_FRAME_BYTES as MAX_FRAME_BYTES } from '../../../src/contracts/activity-protocol.js';
import { decode, launch } from './host.mjs';

const MAPPER = { WHARFIE_NATIVE_MODE: 'mapper' };

test('a portable mapper refuses every value that it cannot send', async () => {
  const empty = JSON.stringify({ input: '', processVersion: 1 });
  for (const { kind, largest } of [
    { kind: 'integer', largest: Number.MAX_SAFE_INTEGER },
    { kind: 'levels', largest: 64 },
    { kind: 'bytes', largest: MAX_FRAME_BYTES - empty.length },
  ]) {
    const map = (/** @type {number} */ size) =>
      launch('portable-mapper', [kind, String(size)], MAPPER).exited;
    const sent = await map(largest);
    assert.equal(sent.status, 0, sent.stderr);
    assert.equal(decode(sent.stdout).length, 1);

    // Twice as much can't be sent even without the reply's own fields.
    for (const size of [largest + 1, largest * 2]) {
      const refused = await map(size);
      assert.equal(refused.status, 2, `${kind} ${size}`);
      assert.equal(refused.stdout.length, 0);
    }
  }
});

test('a portable mapper that panics does not look like a refusal', async () => {
  const { status, stdout } = await launch('portable-mapper', [], MAPPER).exited;
  assert.equal(status, 101);
  assert.equal(stdout.length, 0);
});

test("a portable program refuses the modes that only today's hosts use", async () => {
  for (const mode of ['map', 'activity-effects']) {
    const { child, exited } = launch('portable-mapper', [], {
      WHARFIE_NATIVE_MODE: mode,
    });
    child.stdin.end();
    // The mapper would panic without arguments, and an activity would refuse
    // the missing start with its own status.
    const { status, stdout } = await exited;
    assert.equal(status, 1, mode);
    assert.equal(stdout.length, 0);
  }
});

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { Client } from '@modelcontextprotocol/client';
// eslint-disable-next-line import/no-unresolved -- SDK export map subpath.
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

import { program, scratch } from './host.mjs';

test('an immediate activity can opt out before run or submit opens the ledger', async (t) => {
  const command = program('examples/mcp-greetings');
  const cwd = scratch(t);
  const root = join(cwd, 'data');
  const env = { PATH: '', HOME: cwd, WHARFIE_DATA_ROOT: root };
  const input = { name: 'PrivateInput' };
  const client = new Client({ name: 'wharfie-tests', version: '1' });
  try {
    const args = ['wharfie', 'mcp'];
    await client.connect(new StdioClientTransport({ command, args, cwd, env }));
    const reply = await client.callTool({ name: 'hello', arguments: input });
    assert.equal(reply.structuredContent.message, 'Hello, PrivateInput!');
  } finally {
    await client.close();
  }
  assert.equal(existsSync(root), false);

  const options = { cwd, env, encoding: 'utf8', timeout: 15_000 };
  const direct = (action, activity, value) => {
    const name = `private-name-${action}`;
    const args = ['wharfie', action, '--name', name, '--activity', activity];
    const payload = JSON.stringify(value);
    return spawnSync(command, [...args, '--input', payload], options);
  };
  const rejectBoth = () => {
    for (const action of ['run', 'submit']) {
      const result = direct(action, 'greet', input);
      assert.equal(result.status, 1);
      assert.equal(result.stdout, '');
      assert.match(result.stderr, /does not allow durable execution/);
      assert.doesNotMatch(result.stderr, /PrivateInput|private-name/);
    }
  };
  rejectBoth();

  // Even the argument decoder must not print a malformed input back.
  const invalid = spawnSync(
    '/bin/sh',
    [
      '-c',
      String.raw`exec "$0" wharfie submit --name private-name --activity greet --input "$(printf 'PrivateInput\377')"`,
      command,
    ],
    options,
  );
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /UTF-8/);
  assert.equal(invalid.stdout, '');
  assert.doesNotMatch(invalid.stderr, /PrivateInput|private-name/);
  assert.equal(existsSync(root), false);

  // A default declaration can use both rejected names. Between them, even
  // a rejection with an existing name must leave the ledger untouched.
  const run = direct('run', 'greet-durably', { name: 'Ada' });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(JSON.parse(run.stdout).output.message, 'Hello, Ada!');
  const ledger = join(root, 'rust-demo', 'app-mcp-greetings.sqlite3');
  const before = readFileSync(ledger);
  rejectBoth();
  assert.deepEqual(readFileSync(ledger), before);
  const submit = direct('submit', 'greet-durably', { name: 'Grace' });
  assert.equal(submit.status, 0, submit.stderr);
  assert.equal(JSON.parse(submit.stdout).status, 'READY');
});

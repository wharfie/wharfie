import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { Client } from '@modelcontextprotocol/client';
// eslint-disable-next-line import/no-unresolved -- SDK export map subpath.
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

import { program, scratch } from './host.mjs';

const command = program('examples/mcp-greetings');

test('the Node-free resident serves only declared tools and commits work before replying', async (t) => {
  const cwd = scratch(t);
  const env = { PATH: '', HOME: cwd, WHARFIE_DATA_ROOT: join(cwd, 'data') };
  const run = (...args) =>
    execFileSync(command, args, {
      cwd,
      env,
      encoding: 'utf8',
      timeout: 15_000,
    });
  const op = (...args) => JSON.parse(run('wharfie', ...args));
  assert.equal(run('mcp', '--json'), 'Hello, mcp --json!\n');
  assert.match(run('wharfie', '--help'), /wharfie mcp/);
  const transport = new StdioClientTransport({
    command,
    args: ['wharfie', 'mcp'],
    cwd,
    env,
  });
  const client = new Client({ name: 'wharfie-tests', version: '1' });
  const errors = [];
  client.onerror = (error) => errors.push(error);
  const call = (name, args) => client.callTool({ name, arguments: args });
  const receipts = [];
  try {
    await client.connect(transport);
    const info = client.getServerVersion();
    assert.equal(info.name, 'mcp-greetings');
    assert.match(info.version, /^wrv1_/);
    assert.deepEqual(client.getServerCapabilities(), { tools: {} });
    const { tools } = await client.listTools();
    assert.deepEqual(
      tools.map((tool) => tool.name),
      ['hello', 'queue-hello'],
    );
    assert.deepEqual(Object.keys(tools[0]).sort(), [
      'description',
      'inputSchema',
      'name',
    ]);
    assert.deepEqual(tools[0].inputSchema.required, ['name']);
    for (const name of ['greet', 'save-greeting', 'logs', 'constructor']) {
      await assert.rejects(call(name, {}), { code: -32602 });
    }
    for (const [args, reason] of [
      [{}, /required property "name"/],
      [{ name: 1 }, /\/name must be string/],
      [{ name: '' }, /\/name must have at least/],
      [{ name: 'Private', extra: true }, /additional properties/],
      [{ name: 'x'.repeat(960 * 1024 - 20) }, /oversized/],
    ]) {
      const invalid = await call('queue-hello', args);
      assert.equal(invalid.isError, true);
      assert.match(invalid.content[0].text, reason);
      assert.doesNotMatch(invalid.content[0].text, /Private/);
    }
    const failure = await call('hello', { name: ' ' });
    assert.equal(failure.isError, true);
    assert.doesNotMatch(JSON.stringify(failure), /blank|Preparing a greeting/);
    const greeting = await call('hello', { name: 'Ada' });
    assert.deepEqual(greeting.structuredContent, { message: 'Hello, Ada!' });
    assert.deepEqual(
      JSON.parse(greeting.content[0].text),
      greeting.structuredContent,
    );
    assert.equal(existsSync(env.WHARFIE_DATA_ROOT), false);

    const queued = await Promise.all([
      call('queue-hello', { name: 'Grace' }),
      call('queue-hello', { name: 'Grace' }),
    ]);
    for (const reply of queued) {
      const receipt = reply.structuredContent;
      assert.deepEqual(JSON.parse(reply.content[0].text), receipt);
      assert.match(receipt.idempotencyKey, /^mcp-/);
      assert.match(receipt.runId, /^wfr_/);
      assert.deepEqual(receipt, {
        schemaVersion: 1,
        kind: 'wharfie.execution-ledger.workflow-start',
        appId: info.name,
        revisionId: info.version,
        workflowId: 'save-greeting',
        idempotencyKey: receipt.idempotencyKey,
        runId: receipt.runId,
        reused: false,
        runStatus: 'RUNNING',
        cursor: {
          disposition: 'ACTIVITY_RUNNABLE',
          stepId: 'greeting',
          stepIndex: 0,
        },
        nextActivation: { kind: 'activity', status: 'RUNNABLE' },
      });
      assert.doesNotMatch(JSON.stringify(reply), /Grace|Preparing a greeting/);
      receipts.push(receipt);
    }
    assert.notEqual(receipts[0].runId, receipts[1].runId);

    // Keep admission blocked even on a fast machine. The second ping is a
    // barrier: the server must have processed the cancellation before unlock.
    const db = new DatabaseSync(
      join(env.WHARFIE_DATA_ROOT, 'rust-demo', 'app-mcp-greetings.sqlite3'),
    );
    try {
      db.exec('BEGIN IMMEDIATE');
      const controller = new AbortController();
      const blocked = client.callTool(
        { name: 'queue-hello', arguments: { name: 'Cancelled' } },
        { signal: controller.signal },
      );
      await client.ping();
      controller.abort();
      await assert.rejects(blocked);
      await client.ping();
    } finally {
      db.close();
    }
    assert.ok((await call('hello', { name: 'Ada' })).structuredContent);
    assert.equal(op('list').items.length, 2);
    const { version } = op('admission', 'status');
    op('admission', 'pause', '--if-version', String(version));
    const refused = await call('queue-hello', { name: 'Private' });
    assert.equal(refused.isError, true);
    assert.match(refused.content[0].text, /wfr_.*inspect --name mcp-/);
    assert.doesNotMatch(JSON.stringify(refused), /Private|sqlite|paused/);
  } finally {
    await client.close();
  }
  assert.deepEqual(errors, []);
  for (const { runId, idempotencyKey } of receipts) {
    const view = op('inspect', '--name', idempotencyKey);
    assert.equal(view.runId, runId);
    assert.equal(view.status, 'READY');
  }

  // The queue outlives the client. Start the worker only after disconnection.
  const worker = spawn(command, ['wharfie', 'worker'], { cwd, env });
  const closed = once(worker, 'close');
  try {
    const lines = createInterface({ input: worker.stdout });
    const [first] = await once(lines, 'line');
    const { epoch } = JSON.parse(first);
    const end = Date.now() + 20_000;
    for (const { idempotencyKey: name } of receipts) {
      while (op('inspect', '--name', name).status !== 'COMPLETED') {
        assert.ok(worker.exitCode === null && Date.now() < end);
        await delay(50);
      }
      assert.deepEqual(op('output', '--name', name).output, {
        message: 'Hello, Grace!',
      });
      const logs = op('logs', '--name', name, '--confirm-sensitive-output');
      assert.equal(logs.items[0].fields.tool, 'queue-hello');
    }
    op('worker-stop', '--epoch', String(epoch));
    assert.deepEqual(await closed, [0, null]);
  } finally {
    worker.kill();
    await closed;
  }
});

test('stdio framing, cancellation and disconnect without a ledger', async (t) => {
  const cwd = scratch(t);
  const tmp = join(cwd, 'attempts');
  mkdirSync(tmp);
  const child = spawn(command, ['wharfie', 'mcp'], {
    cwd,
    env: { HOME: cwd, PATH: '', TMPDIR: tmp },
  });
  const closed = once(child, 'close');
  t.after(() => child.kill());
  const lines = createInterface({ input: child.stdout })[
    Symbol.asyncIterator
  ]();
  const read = async () => JSON.parse((await lines.next()).value);
  const send = (method, id, params) =>
    child.stdin.write(
      JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n',
    );
  send('tools/list', 0);
  assert.equal((await read()).error.code, -32600);
  send('initialize', 1, {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'test', version: '1' },
  });
  assert.equal((await read()).result.protocolVersion, '2025-06-18');
  send('notifications/initialized');
  child.stdin.write('{"id":4,"id":5,"jsonrpc":"2.0","method":"ping"}\n');
  assert.equal((await read()).error.code, -32700);
  child.stdin.write(
    ' '.repeat(1024 * 1024 + 10) + '{"id":6,"jsonrpc":"2.0","method":"ping"}\n',
  );
  assert.equal((await read()).error.code, -32700);
  send('tools/call', 7, {
    name: 'hello',
    arguments: { name: 'Ada', x: [{ ['__proto__']: true }] },
  });
  assert.equal((await read()).error.code, -32602);
  send('tools/call', 8, { name: 'queue-hello', arguments: { name: 'A' } });
  assert.equal((await read()).result.isError, true);
  send('tools/call', 'large', {
    name: 'hello',
    arguments: { name: 'a'.repeat(960 * 1024) },
  });
  assert.match((await read()).result.content[0].text, /oversized/);

  const slow = { name: 'hello', arguments: { name: 'Ada', delayMs: 30000 } };
  const waitForAttempts = async (count) => {
    const end = Date.now() + 10_000;
    while (readdirSync(tmp).length !== count) {
      assert.ok(child.exitCode === null && Date.now() < end);
      await delay(25);
    }
  };
  send('tools/call', 'slow', slow);
  await waitForAttempts(1);
  send('ping', 9);
  assert.equal((await read()).id, 9);
  send('notifications/cancelled', undefined, { requestId: 'slow' });
  await waitForAttempts(0);
  send('tools/call', 10, slow);
  await waitForAttempts(1);
  child.stdin.end();
  await waitForAttempts(0);
  assert.deepEqual(await closed, [0, null]);
  assert.equal((await lines.next()).done, true);
});

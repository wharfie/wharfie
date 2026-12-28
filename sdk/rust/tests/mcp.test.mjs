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
    for (const [name, text] of [
      [' ', 'Please provide a name with non-space characters.'],
      ['Private\nName', 'Activity failed.'],
    ]) {
      const failure = await call('hello', { name });
      assert.equal(failure.isError, true);
      assert.deepEqual(failure.content, [{ type: 'text', text }]);
      assert.equal(failure.structuredContent, undefined);
      assert.doesNotMatch(
        JSON.stringify(failure),
        /Private|blank|Control character|invalid-|Preparing a greeting/,
      );
    }
    const unlisted = {
      mcpTool: 'forged',
      mcpClient: { 'com.example/locale': 'fr' },
      'ai.opencode/sessionID': 'private-session',
      'com.example/other': 'x'.repeat(5000),
    };
    const french = { ...unlisted, 'com.example/locale': 'fr' };
    const localized = await client.callTool({
      name: 'hello',
      arguments: { name: 'Ada' },
      _meta: french,
    });
    assert.deepEqual(localized.structuredContent, { message: 'Bonjour, Ada!' });
    for (const name of ['hello', 'queue-hello']) {
      await assert.rejects(
        client.callTool({
          name,
          arguments: { name: 'Ada' },
          _meta: { 'com.example/locale': 'x'.repeat(4096) },
        }),
        { code: -32602, message: /Invalid or oversized caller metadata/ },
      );
    }
    const greeting = await call('hello', { name: 'Ada' });
    assert.deepEqual(greeting.structuredContent, { message: 'Hello, Ada!' });
    assert.deepEqual(
      JSON.parse(greeting.content[0].text),
      greeting.structuredContent,
    );
    assert.equal(existsSync(env.WHARFIE_DATA_ROOT), false);

    const queued = await Promise.all(
      [unlisted, french].map((_meta) =>
        client.callTool({
          name: 'queue-hello',
          arguments: { name: 'Grace' },
          _meta,
        }),
      ),
    );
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
      assert.doesNotMatch(
        JSON.stringify(reply),
        /Grace|Preparing a greeting|locale|private-session|forged/,
      );
      receipts.push(receipt);
    }
    assert.notEqual(receipts[0].runId, receipts[1].runId);

    // Keep admission blocked even on a fast machine. The second ping is a
    // barrier: the server must have processed the cancellation before unlock.
    const db = new DatabaseSync(
      join(env.WHARFIE_DATA_ROOT, 'rust-demo', 'app-mcp-greetings.sqlite3'),
    );
    try {
      const selected = db
        .prepare('SELECT name, metadata FROM mcp_client_metadata')
        .all();
      assert.equal(selected.length, 1);
      assert.equal(selected[0].name, receipts[1].idempotencyKey);
      assert.deepEqual(JSON.parse(selected[0].metadata), {
        'com.example/locale': 'fr',
      });
      for (const { request } of db.prepare('SELECT request FROM runs').all()) {
        assert.doesNotMatch(request, /locale|mcpClient|private-session|forged/);
      }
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
    assert.doesNotMatch(JSON.stringify(view), /locale|private-session|forged/);
  }

  // The queue outlives the client. Start the worker only after disconnection.
  const worker = spawn(command, ['wharfie', 'worker'], { cwd, env });
  const closed = once(worker, 'close');
  try {
    const lines = createInterface({ input: worker.stdout });
    const [first] = await once(lines, 'line');
    const { epoch } = JSON.parse(first);
    const end = Date.now() + 20_000;
    for (const [index, { idempotencyKey: name }] of receipts.entries()) {
      while (op('inspect', '--name', name).status !== 'COMPLETED') {
        assert.ok(worker.exitCode === null && Date.now() < end);
        await delay(50);
      }
      assert.deepEqual(op('output', '--name', name).output, {
        message: index === 0 ? 'Hello, Grace!' : 'Bonjour, Grace!',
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

const slow = { name: 'hello', arguments: { name: 'Ada', delayMs: 30000 } };
const largeId = 'p'.repeat(900 * 1024);

/**
 * @param {import('node:test').TestContext} t - Owns the child and its files.
 * @param {boolean} [withLedger] - Give workflow tools a private data root.
 * @returns {object} Controls for a raw MCP connection.
 */
function stdio(t, withLedger = false) {
  const cwd = scratch(t);
  const tmp = join(cwd, 'attempts');
  mkdirSync(tmp);
  const root = withLedger ? join(cwd, 'data') : undefined;
  const child = spawn(command, ['wharfie', 'mcp'], {
    cwd,
    env: { HOME: cwd, PATH: '', TMPDIR: tmp, WHARFIE_DATA_ROOT: root },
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
  const initialize = async (protocolVersion) => {
    send('initialize', 1, {
      protocolVersion,
      capabilities: {},
      clientInfo: { name: 'test', version: '1' },
    });
    const reply = await read();
    send('notifications/initialized');
    return reply.result.protocolVersion;
  };
  const waitForAttempts = async (count) => {
    const end = Date.now() + 10_000;
    while (readdirSync(tmp).length !== count) {
      assert.ok(child.exitCode === null && Date.now() < end);
      await delay(25);
    }
  };
  return {
    child,
    closed,
    lines,
    read,
    send,
    initialize,
    waitForAttempts,
    root,
    tmp,
  };
}

test('a March 2025 client can accept the offered version and drain replies after EOF', async (t) => {
  const { child, closed, read, send, initialize } = stdio(t);
  assert.equal(await initialize('2025-03-26'), '2025-11-25');
  send('ping', largeId);
  send('ping', 2);
  child.stdin.end();
  assert.equal((await read()).id, largeId);
  assert.equal((await read()).id, 2);
  assert.deepEqual(await closed, [0, null]);
});

test('stdio framing, cancellation and disconnect without a ledger', async (t) => {
  const { child, closed, lines, read, send, initialize, waitForAttempts } =
    stdio(t);
  send('tools/list', 0);
  assert.equal((await read()).error.code, -32600);
  assert.equal(await initialize('2025-06-18'), '2025-06-18');
  const ping = '{"id":6,"jsonrpc":"2.0","method":"ping"}';
  for (const line of [
    '{"id":4,"id":5,"jsonrpc":"2.0","method":"ping"}',
    ping.slice(0, -1),
    ping + ' '.repeat(1024 * 1024 + 1 - ping.length),
    ' '.repeat(1024 * 1024 + 10) + ping,
    ping.replace('6', '9007199254740992'),
  ]) {
    child.stdin.write(line + '\n');
    const reply = await read();
    assert.equal(reply.error.code, -32700);
    assert.equal(reply.id, null);
  }
  for (const [id, n] of [
    [2, '1234567890123456789'],
    ['bad', '-0'],
  ]) {
    child.stdin.write(
      `{"jsonrpc":"2.0","id":${JSON.stringify(id)},"method":"tools/call","params":{"name":"hello","arguments":{"name":"Ada","n":${n}}}}\n`,
    );
    const reply = await read();
    assert.equal(reply.id, id);
    assert.equal(reply.error.code, -32602);
  }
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

for (const disconnect of [false, true]) {
  const action = disconnect ? 'EOF' : 'cancellation';
  test(`${action} reaches active calls while MCP stdout is full`, async (t) => {
    const server = stdio(t, true);
    const { child, closed, read, send, waitForAttempts } = server;
    const queue = { name: 'queue-hello', arguments: { name: 'Grace' } };
    await server.initialize('2025-11-25');
    send('tools/call', 2, queue);
    const first = (await read()).result.structuredContent;
    const db = new DatabaseSync(
      join(server.root, 'rust-demo', 'app-mcp-greetings.sqlite3'),
    );
    t.after(() => db.close());
    const names = () =>
      db
        .prepare('SELECT name FROM runs')
        .all()
        .map((r) => r.name);
    assert.deepEqual(names(), [first.idempotencyKey]);
    db.exec('BEGIN IMMEDIATE');
    send('tools/call', 3, queue);
    send('tools/call', 4, slow);
    await waitForAttempts(1);
    send('ping', 5);
    assert.equal((await read()).id, 5);

    // Wait for the first bytes of a reply too large for the stdio pipe.
    // Don't read the rest until the server has acted on cancellation/EOF.
    child.stdout.once('data', () => child.stdout.pause());
    const started = once(child.stdout, 'data');
    send('ping', largeId);
    await started;
    assert.ok(child.stdout.isPaused());
    if (disconnect) {
      const exit = once(child, 'exit', { signal: AbortSignal.timeout(3000) });
      child.stdin.end();
      assert.deepEqual(await exit, [0, null]);
      assert.deepEqual(readdirSync(server.tmp), []);
      db.exec('COMMIT');
      assert.deepEqual(names(), [first.idempotencyKey]);
    } else {
      send('notifications/cancelled', undefined, { requestId: 3 });
      send('notifications/cancelled', undefined, { requestId: 4 });
      // The activity disappearing is a barrier for both cancellations.
      await waitForAttempts(0);
      db.exec('COMMIT');
      send('ping', 6);
      send('tools/call', 7, queue);
      child.stdout.resume();
      assert.equal((await read()).id, largeId);
      assert.equal((await read()).id, 6);
      const reply = await read();
      assert.equal(reply.id, 7);
      const second = reply.result.structuredContent;
      const expected = [first.idempotencyKey, second.idempotencyKey];
      assert.deepEqual(names().sort(), expected.sort());
      child.stdin.end();
    }
    child.stdout.resume();
    assert.deepEqual(await closed, [0, null]);
  });
}

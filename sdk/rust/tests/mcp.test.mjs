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
const instructions =
  'Use hello for a greeting now.\nUse queue-hello for one that must outlive this session.';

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
    assert.equal(client.getInstructions(), instructions);
    const { tools } = await client.listTools();
    assert.deepEqual(
      tools.map((tool) => tool.name),
      ['counted-hello', 'find_greeting', 'hello', 'queue-hello'],
    );
    assert.deepEqual(Object.keys(tools[0]).sort(), [
      'description',
      'inputSchema',
      'name',
    ]);
    assert.deepEqual(tools[0].inputSchema.required, ['name']);
    assert.deepEqual(tools[0].inputSchema, tools[2].inputSchema);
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
    for (const name of ['counted-hello', 'hello', 'queue-hello']) {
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
const version = '2026-07-28';
const versionKey = 'io.modelcontextprotocol/protocolVersion';
const capabilitiesKey = 'io.modelcontextprotocol/clientCapabilities';
const infoKey = 'io.modelcontextprotocol/serverInfo';
const meta = { [versionKey]: version, [capabilitiesKey]: {} };

/**
 * @param {import('node:test').TestContext} t - Owns the server's directory.
 * @param {object} [options] - SDK client options.
 * @returns {Promise<Client>} A connected client.
 */
async function connect(t, options) {
  const cwd = scratch(t);
  const client = new Client({ name: 'wharfie-tests', version: '1' }, options);
  await client.connect(
    new StdioClientTransport({
      command,
      args: ['wharfie', 'mcp'],
      cwd,
      env: { PATH: '', HOME: cwd },
    }),
  );
  return client;
}

const modern = { versionNegotiation: { mode: { pin: version } } };

for (const [era, options] of [
  ['legacy', undefined],
  ['modern', modern],
]) {
  test(`a ${era} SDK client sees the public description, bursts and failures`, async (t) => {
    const client = await connect(t, options);
    try {
      assert.equal(client.getProtocolEra(), era);
      assert.equal(client.getInstructions(), instructions);
      const { tools } = await client.listTools();
      const hello = tools.find((tool) => tool.name === 'hello');
      assert.equal(hello.title, 'Say hello');
      assert.deepEqual(hello.annotations, {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      });
      const find = (language) =>
        client.callTool({ name: 'find_greeting', arguments: { language } });
      assert.deepEqual((await find('fr')).structuredContent, {
        greeting: 'Bonjour',
      });
      const failure = await find('de\n');
      assert.equal(failure.isError, true);
      assert.equal(failure.structuredContent, undefined);
      assert.deepEqual(failure.content, [
        { type: 'text', text: 'No greeting for "de\\n". Try en or fr.' },
      ]);

      // More calls than slots, from both isolated and in-process tools.
      const replies = await Promise.all(
        Array.from({ length: 30 }, (_, i) =>
          client.callTool({
            name: i % 3 ? 'counted-hello' : 'hello',
            arguments: { name: `Caller ${i}`, delayMs: 50 },
          }),
        ),
      );
      for (const [i, reply] of replies.entries()) {
        const { message, otherActive = 0 } = reply.structuredContent;
        assert.equal(message, `Hello, Caller ${i}!`);
        assert.ok(otherActive < 8);
      }
    } finally {
      await client.close();
    }
  });
}

test('a 2026-07-28-only SDK client discovers and calls the Rust tools', async (t) => {
  const client = await connect(t, modern);
  try {
    assert.equal(client.getProtocolEra(), 'modern');
    assert.equal(client.getServerVersion().name, 'mcp-greetings');
    assert.deepEqual(client.getServerCapabilities(), { tools: {} });
    const { tools } = await client.listTools();
    assert.ok(tools.some((tool) => tool.name === 'hello'));
    const greeting = await client.callTool({
      name: 'hello',
      arguments: { name: 'Ada' },
    });
    assert.deepEqual(greeting.structuredContent, { message: 'Hello, Ada!' });
  } finally {
    await client.close();
  }
});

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

test('only the opted-in handler shares state across calls and protocol versions', async (t) => {
  const { child, closed, read, send, initialize, root } = stdio(t, true);
  const name = 'counted-hello';
  const args = { name: 'Ada' };
  send('tools/call', 2, {
    name,
    arguments: args,
    _meta: {
      ...meta,
      mcpTool: 'forged',
      'com.example/locale': 'fr',
      'com.example/ignored': 'x'.repeat(5000),
    },
  });
  const { result } = await read();
  assert.equal(result.resultType, 'complete');
  assert.deepEqual(result.structuredContent, {
    message: 'Bonjour, Ada!',
    number: 1,
    otherActive: 0,
  });
  await initialize('2025-11-25');
  for (const [input, message] of [
    [{ name: 'Private', extra: true }, /additional properties/],
    [{ name: ' ' }, /^Please provide a name with non-space characters\.$/],
    [{ name: 'Private\nName' }, /^Tool failed\.$/],
  ]) {
    send('tools/call', 3, { name, arguments: input });
    const { result } = await read();
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, message);
    assert.doesNotMatch(JSON.stringify(result), /Private|invalid-|blank/);
  }
  send('tools/call', 4, { name: 'hello', arguments: args });
  assert.deepEqual((await read()).result.structuredContent, {
    message: 'Hello, Ada!',
  });
  send('tools/call', 5, { name, arguments: args });
  const legacy = (await read()).result;
  assert.equal(legacy.resultType, undefined);
  assert.deepEqual(legacy.structuredContent, {
    message: 'Hello, Ada!',
    number: 2,
    otherActive: 0,
  });
  assert.equal(existsSync(root), false);
  child.stdin.end();
  assert.deepEqual(await closed, [0, null]);

  const fresh = stdio(t);
  fresh.send('tools/call', 1, { name, arguments: args, _meta: meta });
  assert.equal((await fresh.read()).result.structuredContent.number, 1);
  fresh.child.stdin.end();
  assert.deepEqual(await fresh.closed, [0, null]);
});

test('shared and isolated calls queue for eight slots and observe cancellation and EOF', async (t) => {
  const { child, closed, lines, read, send, initialize, waitForAttempts, tmp } =
    stdio(t);
  const name = 'counted-hello';
  const waiting = { ...slow, name };
  let id = 100;
  // Observe the live handler count rather than guessing when threads start.
  const waitForActive = async (count) => {
    const end = Date.now() + 10_000;
    for (;;) {
      send('tools/call', ++id, { name, arguments: { name: 'Ada' } });
      const reply = await read();
      assert.equal(reply.id, id);
      if (reply.result.structuredContent.otherActive === count) return;
      assert.ok(Date.now() < end);
      await delay(25);
    }
  };
  send('tools/call', '2', { ...waiting, _meta: meta });
  await initialize('2025-11-25');
  await waitForActive(1);
  assert.deepEqual(readdirSync(tmp), []);
  send('tools/call', 2, slow);
  await waitForAttempts(1);
  for (let i = 3; i <= 8; i++) send('tools/call', i, waiting);
  // The ninth call waits, without a process, while the server stays responsive.
  send('tools/call', 9, { name: 'hello', arguments: { name: 'Ada' } });
  send('ping', 10);
  assert.equal((await read()).id, 10);
  assert.equal(readdirSync(tmp).length, 1);
  send('tools/call', 9, { name, arguments: { name: 'Ada' } });
  assert.equal((await read()).error.code, -32600);
  send('notifications/cancelled', undefined, { requestId: '2' });
  const queued = await read();
  assert.equal(queued.id, 9);
  assert.deepEqual(queued.result.structuredContent, { message: 'Hello, Ada!' });
  await waitForActive(6);
  assert.equal(readdirSync(tmp).length, 1);
  // Leave calls in the queue. None of them may delay or outlive the server.
  for (let i = 11; i <= 40; i++) send('tools/call', i, waiting);
  child.stdin.end();
  await once(child, 'exit', { signal: AbortSignal.timeout(5000) });
  assert.deepEqual(await closed, [0, null]);
  assert.equal((await lines.next()).done, true);
  assert.deepEqual(readdirSync(tmp), []);
});

test('each stateless request carries its own version and capabilities', async (t) => {
  const { child, closed, read, send } = stdio(t, true);
  let next = 1;
  const request = async (method, params) => {
    const id = next++;
    send(method, id, params);
    const reply = await read();
    assert.equal(reply.id, id);
    return reply;
  };
  // A client can start with a tool request, without even a discovery probe.
  const queue = { name: 'queue-hello', arguments: { name: 'Ada' } };
  const { result: call } = await request('tools/call', {
    ...queue,
    _meta: {
      ...meta,
      'io.modelcontextprotocol/clientInfo': { name: 'private', version: '1' },
    },
  });
  const info = {
    name: 'mcp-greetings',
    version: call.structuredContent.revisionId,
  };
  assert.match(info.version, /^wrv1_/);
  assert.match(call.structuredContent.runId, /^wfr_/);
  assert.equal(call.ttlMs, undefined);
  assert.equal(call.cacheScope, undefined);
  const modern = { _meta: meta };
  const { result: list } = await request('tools/list', modern);
  const { result: discovery } = await request('server/discover', modern);
  assert.deepEqual(discovery.capabilities, { tools: {} });
  assert.deepEqual(discovery.supportedVersions, [
    version,
    '2025-11-25',
    '2025-06-18',
    '2024-11-05',
    '2024-10-07',
  ]);
  for (const result of [list, discovery]) {
    assert.equal(result.ttlMs, 0);
    assert.equal(result.cacheScope, 'private');
  }
  for (const result of [call, list, discovery]) {
    assert.equal(result.resultType, 'complete');
    assert.deepEqual(result._meta, { [infoKey]: info });
  }
  assert.equal((await request('tools/list')).error.code, -32600);
  assert.equal((await request('server/discover')).error.code, -32602);
  assert.equal((await request('ping', modern)).error.code, -32601);
  const init = await request('initialize', {
    protocolVersion: version,
    capabilities: {},
    clientInfo: { name: 'legacy', version: '1' },
  });
  assert.deepEqual(init.result, {
    protocolVersion: '2025-11-25',
    capabilities: discovery.capabilities,
    serverInfo: info,
    instructions,
  });
  assert.equal(discovery.instructions, instructions);
  send('notifications/initialized', undefined, modern);
  assert.equal((await request('tools/list')).error.code, -32600);
  send('notifications/initialized');

  // Even after legacy initialization, never dispatch partial or unsupported
  // modern requests under the legacy protocol.
  for (const _meta of [
    null,
    { [capabilitiesKey]: {} },
    { [versionKey]: version },
    { 'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' } },
    { 'io.modelcontextprotocol/logLevel': 'info' },
    { ...meta, [versionKey]: 1 },
    { ...meta, [capabilitiesKey]: [] },
    { ...meta, 'io.modelcontextprotocol/clientInfo': { name: 'test' } },
  ]) {
    const reply = await request('tools/call', { ...queue, _meta });
    assert.equal(reply.error.code, -32602);
  }
  for (const method of ['server/discover', 'tools/list', 'tools/call']) {
    const requested = '2099-01-01';
    const reply = await request(method, {
      ...(method === 'tools/call' ? queue : {}),
      _meta: { ...meta, [versionKey]: requested },
    });
    assert.equal(reply.error.code, -32022);
    assert.deepEqual(reply.error.data, {
      requested,
      supported: discovery.supportedVersions,
    });
  }
  const legacy = await request('tools/list', { _meta: { progressToken: 7 } });
  assert.deepEqual(legacy.result, { tools: list.tools });
  const invalid = await request('tools/call', { ...modern, name: 'hello' });
  assert.equal(invalid.result.isError, true);
  assert.equal(invalid.result.resultType, 'complete');
  assert.deepEqual(invalid.result._meta, { [infoKey]: info });
  const malformed = await request('tools/call', {
    ...modern,
    name: 'hello',
    arguments: [],
  });
  assert.equal(malformed.error.code, -32602);
  assert.equal(malformed.result, undefined);
  child.stdin.end();
  assert.deepEqual(await closed, [0, null]);
});

test('stateless cancellation is scoped by ID across a legacy handshake', async (t) => {
  const { child, closed, lines, read, send, initialize, waitForAttempts } =
    stdio(t);
  send('tools/call', '2', { ...slow, _meta: meta });
  await waitForAttempts(1);
  assert.equal(await initialize('2025-11-25'), '2025-11-25');
  send('tools/list', '2');
  assert.equal((await read()).error.code, -32600);
  send('tools/call', 2, { name: 'hello', arguments: { name: 'Grace' } });
  send('notifications/cancelled', undefined, { requestId: '2' });
  const legacy = await read();
  assert.equal(legacy.id, 2);
  assert.deepEqual(legacy.result.structuredContent, {
    message: 'Hello, Grace!',
  });
  assert.equal(legacy.result.resultType, undefined);
  assert.equal(legacy.result._meta, undefined);
  await waitForAttempts(0);
  send('tools/call', 3, { ...slow, _meta: meta });
  await waitForAttempts(1);
  child.stdin.end();
  await waitForAttempts(0);
  assert.deepEqual(await closed, [0, null]);
  assert.equal((await lines.next()).done, true);
});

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

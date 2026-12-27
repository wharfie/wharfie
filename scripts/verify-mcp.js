import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Client } from '@modelcontextprotocol/client';
// eslint-disable-next-line import/no-unresolved -- Node resolves this SDK export map subpath.
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

import { createIsolatedAuthoredAppFixture } from '../test/helpers/isolated-authored-app.js';
import { runCommand } from './package-verification.js';

const root = mkdtempSync(join(tmpdir(), 'wharfie-mcp-'));
try {
  const fixture = createIsolatedAuthoredAppFixture('./examples/mcp-greetings');
  let build;
  try {
    build = JSON.parse(
      runCommand(
        process.execPath,
        [
          './bin/wharfie',
          'app',
          'package',
          fixture.appDir,
          '--output-dir',
          join(root, 'out'),
          '--json',
        ],
        { capture: true, timeoutMs: 240_000, killSignal: 'SIGKILL' },
      ).stdout,
    );
  } finally {
    fixture.cleanup();
  }
  const command = build.artifacts[0].path;
  const env = { HOME: root, PATH: root, WHARFIE_DATA_ROOT: join(root, 'data') };
  /**
   * @param {string[]} args - Packaged app arguments.
   * @returns {string} - Captured stdout.
   */
  const run = (args) =>
    runCommand(command, args, {
      cwd: root,
      env,
      capture: true,
      timeoutMs: 30_000,
      killSignal: 'SIGKILL',
    }).stdout;
  assert.equal(run(['mcp', '--json']), 'Hello, mcp --json!\n');
  assert.match(run(['wharfie', '--help']), /^\s+mcp\b/m);

  const transport = new StdioClientTransport({
    command,
    args: ['wharfie', 'mcp'],
    env,
    cwd: root,
  });
  const client = new Client({ name: 'wharfie-verifier', version: '1.0.0' });
  /** @type {Error[]} */
  const errors = [];
  client.onerror = (error) => errors.push(error);
  /** @type {string[]} */
  const runIds = [];
  try {
    await client.connect(transport);
    assert.deepEqual(client.getServerVersion(), {
      name: build.appId,
      version: build.revisionId,
    });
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
    assert.equal(tools[0].inputSchema.additionalProperties, false);
    /**
     * @param {string} name - Public tool name.
     * @param {Record<string, unknown>} args - Client-supplied arguments.
     * @returns {ReturnType<Client['callTool']>} - MCP tool response.
     */
    const call = (name, args) => client.callTool({ name, arguments: args });
    for (const name of ['archive', 'save-greeting', 'logs', 'constructor']) {
      await assert.rejects(call(name, {}), { code: -32602 });
    }
    for (const args of [
      {},
      { name: 3 },
      { name: '' },
      { name: 'Ada', extra: 1 },
    ]) {
      assert.equal((await call('queue-hello', args)).isError, true);
    }
    // The activity itself would accept these. A success means the server
    // bypassed validation on the immediate path.
    assert.equal(
      (await call('hello', { name: 'Ada', extra: 1 })).isError,
      true,
    );
    const failed = await call('hello', { name: ' ' });
    assert.equal(failed.isError, true);
    assert.doesNotMatch(
      JSON.stringify(failed),
      /recipient is blank|Preparing a greeting/,
    );

    // With no resident worker, two simultaneous starts must still persist
    // distinct runs, even when the arguments are identical.
    const [hello, ...queued] = await Promise.all([
      call('hello', { name: 'Ada' }),
      call('queue-hello', { name: 'Grace' }),
      call('queue-hello', { name: 'Grace' }),
    ]);
    assert.deepEqual(hello.structuredContent, { message: 'Hello, Ada!' });
    assert.equal(hello.content[0].type, 'text');
    assert.deepEqual(
      JSON.parse(hello.content[0].text),
      hello.structuredContent,
    );
    for (const result of queued) {
      assert.ok(!result.isError);
      assert.equal(result.content[0].type, 'text');
      /** @type {Record<string, unknown>} */
      const receipt = JSON.parse(result.content[0].text);
      assert.deepEqual(receipt, result.structuredContent);
      assert.equal(receipt.kind, 'wharfie.execution-ledger.workflow-start');
      assert.equal(receipt.workflowId, 'save-greeting');
      assert.equal(receipt.revisionId, build.revisionId);
      assert.ok(typeof receipt.runId === 'string' && receipt.runId.length > 0);
      runIds.push(receipt.runId);
    }
    assert.equal(new Set(runIds).size, 2);
    assert.doesNotMatch(JSON.stringify(queued), /Grace/);
  } finally {
    await client.close();
  }
  assert.deepEqual(
    errors,
    [],
    'Unexpected non-protocol output or client error',
  );
  /** @type {{items: {runId: string}[]}} */
  const page = JSON.parse(run(['wharfie', 'list', '--json']));
  assert.deepEqual(page.items.map((item) => item.runId).sort(), runIds.sort());
  for (const runId of runIds) {
    const { run: admitted } = JSON.parse(
      run(['wharfie', 'inspect', '--run-id', runId, '--json']),
    );
    assert.equal(admitted.runId, runId);
    assert.equal(admitted.trigger.workflowId, 'save-greeting');
  }
  console.log(
    'Packaged MCP discovery, activity and workflow admission passed.',
  );
} finally {
  rmSync(root, { recursive: true, force: true });
}

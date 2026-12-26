import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Client } from '@modelcontextprotocol/client';
// eslint-disable-next-line import/no-unresolved -- Node resolves this SDK export map subpath.
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const root = mkdtempSync(join(tmpdir(), 'wharfie-mcp-'));
try {
  const build = JSON.parse(
    execFileSync(
      process.execPath,
      [
        './bin/wharfie',
        'app',
        'package',
        './examples/mcp-greetings',
        '--output-dir',
        join(root, 'out'),
        '--json',
      ],
      { encoding: 'utf8', timeout: 240_000 },
    ),
  );
  const command = build.artifacts[0].path;
  const env = { HOME: root, PATH: root, WHARFIE_DATA_ROOT: join(root, 'data') };
  const run = (args) =>
    execFileSync(command, args, {
      cwd: root,
      env,
      encoding: 'utf8',
      timeout: 30_000,
    });
  assert.equal(run(['mcp', '--json']), 'Hello, mcp --json!\n');

  const transport = new StdioClientTransport({
    command,
    args: ['wharfie', 'mcp'],
    env,
    cwd: root,
  });
  const client = new Client({ name: 'wharfie-verifier', version: '1.0.0' });
  const errors = [];
  client.onerror = (error) => errors.push(error);
  let receipt;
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
    const failed = await call('hello', { name: ' ' });
    assert.equal(failed.isError, true);
    assert.doesNotMatch(
      JSON.stringify(failed),
      /recipient is blank|Preparing a greeting/,
    );

    const [hello, queued] = await Promise.all([
      call('hello', { name: 'Ada' }),
      call('queue-hello', { name: 'Grace' }),
    ]);
    assert.deepEqual(hello.structuredContent, { message: 'Hello, Ada!' });
    assert.deepEqual(
      JSON.parse(hello.content[0].text),
      hello.structuredContent,
    );
    receipt = queued.structuredContent;
    assert.equal(receipt.kind, 'wharfie.execution-ledger.workflow-start');
    assert.equal(receipt.workflowId, 'save-greeting');
    assert.equal(receipt.revisionId, build.revisionId);
    assert.doesNotMatch(JSON.stringify(queued), /Grace/);
  } finally {
    await client.close();
  }
  assert.deepEqual(
    errors,
    [],
    'Unexpected non-protocol output or client error',
  );
  const page = JSON.parse(run(['wharfie', 'list', '--json']));
  assert.deepEqual(
    page.items.map((item) => item.runId),
    [receipt.runId],
  );
  const { run: admitted } = JSON.parse(
    run(['wharfie', 'inspect', '--run-id', receipt.runId, '--json']),
  );
  assert.equal(admitted.runId, receipt.runId);
  assert.equal(admitted.trigger.workflowId, 'save-greeting');
  console.log(
    'Packaged MCP discovery, activity and workflow admission passed.',
  );
} finally {
  rmSync(root, { recursive: true, force: true });
}

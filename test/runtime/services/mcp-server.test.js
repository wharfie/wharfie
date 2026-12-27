/* eslint-env jest */
/* eslint-disable jsdoc/require-jsdoc */

import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  jest,
} from '@jest/globals';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import { Client, InMemoryTransport } from '@modelcontextprotocol/client';

import { prepareApplicationRevision } from '../../../src/cli/app/compile-application-revision.js';
import { withLocalAppStorageLayout } from '../../../src/core/lib/config/local-app-storage-context.js';
import { WORKFLOW_START_PAYLOAD_MAX_BYTES } from '../../../src/core/lib/ledger/workflow-execution-contract.js';
import { withExecutionLedger } from '../../../src/core/runtime/operator/execution-ledger-store.js';
import { resolvePackagedAppStorage } from '../../../src/core/runtime/packaged-app-storage.js';
import {
  createMcpServer,
  serveMcp,
} from '../../../src/core/runtime/services/mcp-server.js';

// These SDK round trips include real revision checks and activity execution
// or ledger writes. Allow for a busy CI worker without changing runtime limits.
const TEST_TIMEOUT_MS = 15_000;

const ACTIVITIES = `
const state = (globalThis.__mcpServerTest ??= { calls: [] });
export function main() {}
export function echo(input, runtime) {
  state.calls.push({ input, caller: runtime.caller.metadata });
  if (input.name === 'fail') throw new Error('private activity detail');
  return input.name === 'list' ? [input.name] : { name: input.name };
}
export async function wait(input, runtime) {
  state.started();
  await new Promise((resolve) =>
    runtime.signal.addEventListener('abort', resolve, { once: true }),
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  process.stdout.write('late application output\\n');
  state.stopped = true;
  runtime.signal.throwIfAborted();
}
`;

const inputSchema = {
  type: 'object',
  properties: { name: { type: 'string', minLength: 1 } },
  required: ['name'],
  additionalProperties: false,
};
/** @param {string} exported - Export name. */
const entry = (exported) => ({
  entrypoint: { kind: 'node', path: 'app.js', export: exported },
});
const manifest = {
  schemaVersion: 4,
  app: { id: 'mcp-server-test' },
  cli: entry('main'),
  activities: { echo: entry('echo'), wait: entry('wait') },
  workflows: {
    save: {
      steps: [
        {
          id: 'save',
          kind: 'activity',
          activity: 'echo',
          input: { kind: 'workflow-input' },
        },
      ],
    },
  },
  mcp: {
    tools: {
      'say-name': { description: 'Echo.', inputSchema, activity: 'echo' },
      'save-name': { description: 'Save.', inputSchema, workflow: 'save' },
      wait: {
        description: 'Wait.',
        inputSchema: { type: 'object' },
        activity: 'wait',
      },
    },
  },
};

const initialize = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'test', version: '1' },
  },
};
const initialized = { jsonrpc: '2.0', method: 'notifications/initialized' };

/** @type {string} */
let root;
/** @type {Awaited<ReturnType<typeof prepareApplicationRevision>>} */
let prepared;
/** @type {{kind: 'prepared-source', prepared: typeof prepared}} */
let execution;
/** @type {any} */
let state;
/** @type {Client | undefined} */
let client;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'wharfie-mcp-server-'));
  writeFileSync(join(root, 'package.json'), '{"type":"module"}');
  writeFileSync(join(root, 'app.js'), ACTIVITIES);
  prepared = await prepareApplicationRevision({ appDir: root, manifest });
  execution = { kind: 'prepared-source', prepared };
}, 30_000);

afterEach(async () => {
  await client?.close();
  client = undefined;
  jest.restoreAllMocks();
});

afterAll(async () => {
  await prepared?.cleanup();
  rmSync(root, { recursive: true, force: true });
  Reflect.deleteProperty(globalThis, '__mcpServerTest');
});

function resetState() {
  state = Reflect.get(globalThis, '__mcpServerTest') ?? {};
  Reflect.set(globalThis, '__mcpServerTest', state);
  state.calls = [];
  state.stopped = false;
  const started = new Promise((resolve) => {
    state.started = () => resolve(undefined);
  });
  return started;
}

async function connect(create = () => createMcpServer(execution)) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await create().connect(serverSide);
  client = new Client({ name: 'test', version: '1' });
  await client.connect(clientSide);
  return client;
}

/** @param {Awaited<ReturnType<Client['callTool']>>} result - Tool result. */
function textOf(result) {
  const [block] = result.content;
  return block.type === 'text' ? block.text : '';
}

describe('MCP server', () => {
  it(
    'lists declared tools and rejects invalid calls before dispatch',
    async () => {
      resetState();
      const mcp = await connect();
      const { tools } = await mcp.listTools();
      expect(tools.map(({ name }) => name)).toEqual([
        'save-name',
        'say-name',
        'wait',
      ]);

      for (const name of ['echo', 'save', 'constructor']) {
        await expect(
          mcp.callTool({ name, arguments: { name: 'Ada' } }),
        ).rejects.toMatchObject({ code: -32602 });
      }
      /** @type {[Record<string, unknown>, RegExp][]} */
      const invalid = [
        [{}, /name/],
        [{ name: 3 }, /\/name must be string/],
        [{ name: 'Ada', extra: 1 }, /additional properties/],
        [{ name: 'x'.repeat(1024 * 1024) }, /oversized/],
      ];
      for (const [args, reason] of invalid) {
        const result = await mcp.callTool({
          name: 'say-name',
          arguments: args,
        });
        expect(result).toMatchObject({ isError: true });
        expect(textOf(result)).toMatch(reason);
      }
      expect(state.calls).toEqual([]);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'returns activity results and redacts failures',
    async () => {
      resetState();
      const mcp = await connect();
      await expect(
        mcp.callTool({ name: 'say-name', arguments: { name: 'Ada' } }),
      ).resolves.toMatchObject({ structuredContent: { name: 'Ada' } });
      const list = await mcp.callTool({
        name: 'say-name',
        arguments: { name: 'list' },
      });
      expect(list).toEqual({ content: [{ type: 'text', text: '["list"]' }] });
      const failed = await mcp.callTool({
        name: 'say-name',
        arguments: { name: 'fail' },
      });
      expect(failed).toEqual({
        isError: true,
        content: [{ type: 'text', text: 'Activity failed.' }],
      });
      expect(state.calls[0]).toEqual({
        input: { name: 'Ada' },
        caller: { mcpTool: 'say-name' },
      });
    },
    TEST_TIMEOUT_MS,
  );

  it('cancels an activity when its request is cancelled', async () => {
    const started = resetState();
    jest.spyOn(process.stdout, 'write').mockReturnValue(true);
    /** @type {Set<Promise<unknown>>} */
    const inFlight = new Set();
    const mcp = await connect(() => createMcpServer(execution, inFlight));
    const controller = new AbortController();
    const call = mcp.callTool(
      { name: 'wait', arguments: {} },
      { signal: controller.signal },
    );
    const outcome = call.then(
      () => 'answered',
      () => 'cancelled',
    );
    await started;
    controller.abort();
    await expect(outcome).resolves.toBe('cancelled');
    await Promise.allSettled(inFlight);
    expect(state.stopped).toBe(true);
  });

  it(
    'admits workflows in the bound storage and names an unconfirmed run',
    async () => {
      resetState();
      const layout = await resolvePackagedAppStorage({
        environment: {},
        dataRoot: join(root, 'data'),
        readEmbeddedRevisionRuntimePair: async () => ({
          runtime: { appId: manifest.app.id },
        }),
      });
      const mcp = await withLocalAppStorageLayout(layout, () => connect());
      // The JSON input fits on its own, but not in a workflow start envelope.
      const oversized = await mcp.callTool({
        name: 'save-name',
        arguments: { name: 'x'.repeat(WORKFLOW_START_PAYLOAD_MAX_BYTES - 20) },
      });
      expect(oversized.isError).toBe(true);
      expect(textOf(oversized)).toBe('Invalid or oversized tool arguments.');
      const call = () =>
        mcp.callTool({ name: 'save-name', arguments: { name: 'secret-name' } });
      const admitted = await call();
      const receipt = /** @type {Record<string, any>} */ (
        admitted.structuredContent
      );
      expect(receipt).toMatchObject({
        kind: 'wharfie.execution-ledger.workflow-start',
        workflowId: 'save',
        revisionId: prepared.revision.revisionId,
      });
      expect(textOf(admitted)).not.toContain('secret-name');
      const run = await withLocalAppStorageLayout(layout, () =>
        withExecutionLedger((ledger) => ledger.getRun(receipt.runId)),
      );
      expect(run).toMatchObject({ runId: receipt.runId });
      const repeated = await call();
      expect(repeated.structuredContent).toMatchObject({
        workflowId: 'save',
        runId: expect.not.stringMatching(receipt.runId),
      });
      expect(state.calls).toEqual([]);

      await client?.close();
      // An unusable data root makes the admission outcome unknown to the client.
      writeFileSync(join(root, 'not-a-directory'), '');
      const broken = Object.freeze(
        Object.fromEntries(
          Object.entries(layout).map(([key, value]) => [
            key,
            value.replace(join(root, 'data'), join(root, 'not-a-directory')),
          ]),
        ),
      );
      const failing = await withLocalAppStorageLayout(broken, () => connect());
      const failed = await failing.callTool({
        name: 'save-name',
        arguments: { name: 'secret-name' },
      });
      expect(failed).toMatchObject({ isError: true });
      expect(textOf(failed)).toMatch(
        /^Workflow admission could not be confirmed\. Check run \S+ before retrying\.$/,
      );
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'admits parallel workflow calls and skips one cancelled while waiting',
    async () => {
      resetState();
      const layout = await resolvePackagedAppStorage({
        environment: {},
        dataRoot: join(root, 'parallel-data'),
        readEmbeddedRevisionRuntimePair: async () => ({
          runtime: { appId: manifest.app.id },
        }),
      });
      /** @type {Set<Promise<unknown>>} */
      const inFlight = new Set();
      const mcp = await withLocalAppStorageLayout(layout, () =>
        connect(() => createMcpServer(execution, inFlight)),
      );
      // The SDK can abort before sending. Wait until the server has queued
      // all five calls so cancellation exercises the admission queue.
      const queued = new Promise((resolve) => {
        const add = inFlight.add.bind(inFlight);
        jest.spyOn(inFlight, 'add').mockImplementation((request) => {
          add(request);
          if (inFlight.size === 5) resolve(undefined);
          return inFlight;
        });
      });
      /** @param {AbortSignal} [signal] - Client cancellation. */
      const call = (signal) =>
        mcp.callTool(
          { name: 'save-name', arguments: { name: 'Ada' } },
          signal ? { signal } : {},
        );
      const controller = new AbortController();
      const admitted = Promise.all([call(), call(), call(), call()]);
      const cancelled = call(controller.signal).then(
        () => 'answered',
        () => 'cancelled',
      );
      await queued;
      controller.abort();
      await expect(cancelled).resolves.toBe('cancelled');
      const receipts = (await admitted).map(
        (result) =>
          /** @type {Record<string, any> | undefined} */ (
            result.structuredContent
          )?.runId,
      );
      await Promise.allSettled(inFlight);
      expect(receipts).toEqual(Array(4).fill(expect.any(String)));
      expect(new Set(receipts).size).toBe(4);
      const { items } = await withLocalAppStorageLayout(layout, () =>
        withExecutionLedger((ledger) =>
          ledger.listRuns({ appId: manifest.app.id }),
        ),
      );
      expect(items.map(({ runId }) => runId).sort()).toEqual(receipts.sort());
    },
    TEST_TIMEOUT_MS,
  );

  it('keeps stdout reserved until calls stop after stdin closes', async () => {
    const started = resetState();
    const stdin = new PassThrough();
    const descriptor = Object.getOwnPropertyDescriptor(process, 'stdin');
    Object.defineProperty(process, 'stdin', {
      configurable: true,
      value: stdin,
    });
    let stdout = '';
    jest
      .spyOn(process.stdout, 'write')
      .mockImplementation((chunk, encoding, done) => {
        stdout += chunk;
        const callback = typeof encoding === 'function' ? encoding : done;
        callback?.();
        return true;
      });
    const stderr = jest.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      const served = serveMcp(execution);
      const messages = [
        { jsonrpc: '2.0', id: 0, method: 'tools/list' },
        initialize,
        initialized,
        { jsonrpc: '2.0', id: 2, method: 'tools/list' },
        // Exercise the wire directly: the client SDK strips this key too.
        {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: {
            name: 'say-name',
            arguments: { name: 'Ada', ['__proto__']: 'extra' },
          },
        },
        {
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: {
            name: 'wait',
            arguments: { items: [{ ['__proto__']: 'extra' }] },
          },
        },
        {
          jsonrpc: '2.0',
          id: 5,
          method: 'tools/call',
          params: { name: 'wait', arguments: {} },
        },
      ];
      stdin.write(messages.map((m) => `${JSON.stringify(m)}\n`).join(''));
      await started;
      stdin.end();
      await served;
      expect(state.stopped).toBe(true);
      expect(state.calls).toEqual([]);
      expect(stderr).toHaveBeenCalledWith(
        'late application output\n',
        undefined,
        undefined,
      );
    } finally {
      if (descriptor) Object.defineProperty(process, 'stdin', descriptor);
      else Reflect.deleteProperty(process, 'stdin');
    }
    const replies = stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
      .sort((a, b) => a.id - b.id);
    expect(replies.map(({ id }) => id)).toEqual([0, 1, 2, 3, 4]);
    expect(replies[0].error.code).toBe(-32600);
    expect(replies[2].result.tools).toHaveLength(3);
    expect(replies[3].error.code).toBe(-32602);
    expect(replies[4].error.code).toBe(-32602);
  });
});

import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';

import {
  ProtocolError,
  ProtocolErrorCode,
  Server,
} from '@modelcontextprotocol/server';
// eslint-disable-next-line import/no-unresolved -- Node resolves this SDK export map subpath.
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';

import { WORKFLOW_START_PAYLOAD_MAX_BYTES } from '../../lib/ledger/workflow-execution-contract.js';
import {
  invokeManifestActivity,
  resolveManifestActivityExecutionBinding,
} from '../app-runs.js';
import { compareCanonicalStrings } from '../canonical-order.js';
import { cloneBoundedJsonObject } from '../json-value.js';
import { compileMcpInputSchema } from '../mcp-input-schema.js';
import {
  startWorkflowWithReceipt,
  withOperatorStdoutReserved,
} from '../operator/durable-workflow-start-command.js';

/**
 * @param {string} text - Safe client-facing diagnostic.
 * @returns {import('@modelcontextprotocol/server').CallToolResult} - Tool failure.
 */
function toolError(text) {
  return { isError: true, content: [{ type: 'text', text }] };
}

/**
 * Bind discovery and calls to the same immutable allowlist. The transport
 * never supplies an activity name, workflow identity or admission options.
 * @param {import('../durable-activity-host.js').ManifestActivityExecution} source - Packaged execution.
 * @returns {Server} - One MCP session.
 */
export function createMcpServer(source) {
  const { identity, execution } =
    resolveManifestActivityExecutionBinding(source);
  const declarations = identity.manifest.mcp?.tools;
  if (!declarations) throw new Error('This application declares no MCP tools.');
  const tools = new Map(
    Object.keys(declarations)
      .sort(compareCanonicalStrings)
      .map((name) => {
        const { description, inputSchema, activity, workflow } =
          declarations[name];
        const validate = compileMcpInputSchema(
          inputSchema,
          `mcp.tools.${name}.inputSchema`,
        );
        return [
          name,
          {
            publicTool: { name, description, inputSchema },
            activity,
            workflow,
            validate,
          },
        ];
      }),
  );
  const server = new Server(
    { name: identity.appId, version: identity.revisionId },
    { capabilities: { tools: {} } },
  );
  let ready = false;
  server.oninitialized = () => {
    ready = Boolean(server.getClientVersion());
  };
  /** @returns {void} */
  function requireReady() {
    if (!ready) {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidRequest,
        'Initialize MCP first.',
      );
    }
  }
  server.setRequestHandler('tools/list', () => {
    requireReady();
    return { tools: Array.from(tools.values(), (tool) => tool.publicTool) };
  });

  // Stdin callbacks may originate outside the app's async storage context.
  const dispatch = AsyncLocalStorage.bind(
    /**
     * @param {import('@modelcontextprotocol/server').CallToolRequest} request - Tool request.
     * @returns {Promise<import('@modelcontextprotocol/server').CallToolResult>} - Client-safe result.
     */
    async ({ params }) => {
      requireReady();
      const tool = tools.get(params.name);
      if (!tool) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          'Unknown MCP tool.',
        );
      }
      let input;
      try {
        input = cloneBoundedJsonObject(
          params.arguments ?? {},
          WORKFLOW_START_PAYLOAD_MAX_BYTES,
          'MCP arguments',
        );
        if (!tool.validate(input)) {
          return toolError(
            'Invalid arguments: input does not match the tool schema.',
          );
        }
      } catch {
        return toolError('Invalid or oversized tool arguments.');
      }
      const callerMetadata = { mcpTool: params.name };
      try {
        const result = tool.activity
          ? await invokeManifestActivity({
              execution,
              activityName: tool.activity,
              input,
              callerMetadata,
            })
          : await startWorkflowWithReceipt(identity, {
              execution,
              workflowId: tool.workflow,
              input,
              callerMetadata,
              actor: { kind: 'mcp-tool', id: params.name },
              idempotencyKey: `mcp-${randomUUID()}`,
            });
        return {
          content: [{ type: 'text', text: JSON.stringify(result) }],
          ...(result && typeof result === 'object' && !Array.isArray(result)
            ? { structuredContent: result }
            : {}),
        };
      } catch {
        // Runtime errors can include arguments, activity logs or ledger details.
        return toolError(
          tool.activity
            ? 'Activity failed.'
            : 'Workflow admission could not be confirmed.',
        );
      }
    },
  );
  server.setRequestHandler('tools/call', dispatch);
  return server;
}

/**
 * Reserve stdout once for the entire session, including concurrent requests.
 * @param {import('../durable-activity-host.js').ManifestActivityExecution} execution - Embedded execution.
 * @returns {Promise<void>} - Resolves on transport close.
 */
export async function serveMcp(execution) {
  const write = process.stdout.write.bind(process.stdout);
  const output = new Writable({
    write(chunk, encoding, done) {
      write(chunk, encoding, done);
    },
  });
  await withOperatorStdoutReserved(async () => {
    const server = createMcpServer(execution);
    const transport = new StdioServerTransport(process.stdin, output);
    const closed = new Promise((resolve) => {
      server.onclose = () => resolve(undefined);
    });
    const onError = () => transport.close();
    process.stdout.on('error', onError);
    try {
      await server.connect(transport);
      await closed;
    } finally {
      process.stdout.off('error', onError);
    }
  });
}

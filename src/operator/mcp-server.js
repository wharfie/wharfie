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

import {
  WORKFLOW_EXECUTION_PAYLOAD_SCHEMA_VERSION,
  WORKFLOW_START_PAYLOAD_KIND,
  WORKFLOW_START_PAYLOAD_MAX_BYTES,
  createWorkflowRunId,
  normalizeWorkflowStartPayload,
} from '../ledger/records/workflow-execution-contract.js';
import {
  invokeManifestActivity,
  resolveManifestActivityExecutionBinding,
} from '../execution/app-runs.js';
import { cloneBoundedJsonObject } from '../contracts/json-value.js';
import { compileMcpInputSchema } from '../contracts/mcp-input-schema.js';
import { startWorkflowWithReceipt } from './operations/workflow-start.js';
import { withOperatorStdoutReserved } from './reserved-stdout.js';

/**
 * @param {string} text - Safe client-facing diagnostic.
 * @returns {import('@modelcontextprotocol/server').CallToolResult} - Tool failure.
 */
function toolError(text) {
  return { isError: true, content: [{ type: 'text', text }] };
}

/**
 * Describe why arguments failed using only the published schema and the
 * caller's own property path, so a model can correct its next call.
 * @param {import('ajv').ErrorObject | undefined} error - First schema violation.
 * @returns {string} - Client-facing diagnostic.
 */
function describeInvalidArguments(error) {
  const reason = error?.message ?? 'does not match the tool schema';
  return `Invalid arguments: ${error?.instancePath || 'input'} ${reason}.`;
}

/**
 * Check the wire value before the SDK can discard a reserved key. Use an
 * explicit stack because the request has not yet passed the JSON boundary.
 * @param {unknown} args - Original tool arguments.
 * @returns {boolean} - Whether any object contains a reserved key.
 */
function hasReservedArgument(args) {
  const pending = [args];
  const seen = new WeakSet();
  while (pending.length) {
    const value = pending.pop();
    if (!value || typeof value !== 'object' || seen.has(value)) continue;
    if (Object.hasOwn(value, '__proto__')) return true;
    seen.add(value);
    for (const child of Object.values(value)) {
      if (child && typeof child === 'object') pending.push(child);
    }
  }
  return false;
}

/**
 * Bind discovery and calls to the same immutable allowlist. The transport
 * never supplies an activity name, workflow identity or admission options.
 * @param {import('../execution/app-runs.js').ManifestActivityExecution} source - Packaged execution.
 * @param {Set<Promise<unknown>>} [inFlight] - Receives each call until it settles.
 * @returns {Server} - One MCP session.
 */
export function createMcpServer(source, inFlight = new Set()) {
  const { identity, execution } =
    resolveManifestActivityExecutionBinding(source);
  const declarations = identity.manifest.mcp?.tools;
  if (!declarations) throw new Error('This application declares no MCP tools.');
  const tools = new Map(
    Object.entries(declarations).map(([name, declaration]) => {
      const { description, inputSchema, activity, workflow } = declaration;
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

  server.use('tools/call', (request, context, next) => {
    requireReady();
    if (hasReservedArgument(request.params?.arguments)) {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        'Unsupported MCP argument name: __proto__.',
      );
    }
    return next(request, context);
  });

  /** @type {Promise<unknown>} */
  let lastAdmission = Promise.resolve();
  /**
   * Without a resident worker, each start briefly takes exclusive ownership of
   * the local ledger. Clients issue tool calls in parallel, so admit them in
   * turn. A call cancelled while it waits is never admitted.
   * @param {Parameters<typeof startWorkflowWithReceipt>[1]} request - Trusted admission request.
   * @param {AbortSignal} signal - Aborts on client cancellation or disconnect.
   * @returns {ReturnType<typeof startWorkflowWithReceipt>} - Validated start receipt.
   */
  function admitWorkflow(request, signal) {
    const admission = lastAdmission.then(() => {
      signal.throwIfAborted();
      return startWorkflowWithReceipt(identity, request);
    });
    lastAdmission = admission.catch(() => {});
    return admission;
  }

  // Stdin callbacks may originate outside the app's async storage context.
  const dispatch = AsyncLocalStorage.bind(
    /**
     * @param {import('@modelcontextprotocol/server').CallToolRequest} request - Tool request.
     * @param {AbortSignal} signal - Aborts on client cancellation or disconnect.
     * @returns {Promise<import('@modelcontextprotocol/server').CallToolResult>} - Client-safe result.
     */
    async ({ params }, signal) => {
      requireReady();
      signal.throwIfAborted();
      const tool = tools.get(params.name);
      if (!tool) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          'Unknown MCP tool.',
        );
      }
      const callerMetadata = { mcpTool: params.name };
      let input;
      try {
        const args = params.arguments === undefined ? {} : params.arguments;
        // Workflow limits include the envelope. A request that cannot fit
        // has a known outcome and must not produce an unconfirmed run ID.
        input = tool.workflow
          ? normalizeWorkflowStartPayload({
              schemaVersion: WORKFLOW_EXECUTION_PAYLOAD_SCHEMA_VERSION,
              kind: WORKFLOW_START_PAYLOAD_KIND,
              input: args,
              callerMetadata,
            }).input
          : cloneBoundedJsonObject(
              args,
              WORKFLOW_START_PAYLOAD_MAX_BYTES,
              'MCP arguments',
            );
        if (!tool.validate(input)) {
          return toolError(describeInvalidArguments(tool.validate.errors?.[0]));
        }
      } catch {
        return toolError('Invalid or oversized tool arguments.');
      }
      const idempotencyKey = `mcp-${randomUUID()}`;
      try {
        const result = tool.activity
          ? await invokeManifestActivity({
              execution,
              activityName: tool.activity,
              input,
              callerMetadata,
              signal,
            })
          : await admitWorkflow(
              {
                execution,
                workflowId: tool.workflow,
                input,
                callerMetadata,
                actor: { kind: 'mcp-tool', id: params.name },
                idempotencyKey,
              },
              signal,
            );
        return {
          content: [{ type: 'text', text: JSON.stringify(result) }],
          ...(result && typeof result === 'object' && !Array.isArray(result)
            ? { structuredContent: result }
            : {}),
        };
      } catch {
        // Runtime errors can include arguments, activity logs or ledger details.
        if (tool.activity) return toolError('Activity failed.');
        // The run may exist. Its ID lets the operator check before a retry.
        const runId = createWorkflowRunId({
          appId: identity.appId,
          idempotencyKey,
        });
        return toolError(
          `Workflow admission could not be confirmed. Check run ${runId} before retrying.`,
        );
      }
    },
  );
  server.setRequestHandler('tools/call', async (request, { mcpReq }) => {
    const call = dispatch(request, mcpReq.signal);
    inFlight.add(call);
    try {
      return await call;
    } finally {
      inFlight.delete(call);
    }
  });
  return server;
}

/**
 * Reserve stdout once for the entire session, including concurrent requests.
 * @param {import('../execution/app-runs.js').ManifestActivityExecution} execution - Embedded execution.
 * @returns {Promise<void>} - Resolves after transport close and call settlement.
 */
export async function serveMcp(execution) {
  const write = process.stdout.write.bind(process.stdout);
  const output = new Writable({
    write(chunk, encoding, done) {
      write(chunk, encoding, done);
    },
  });
  await withOperatorStdoutReserved(async () => {
    /** @type {Set<Promise<unknown>>} */
    const inFlight = new Set();
    const server = createMcpServer(execution, inFlight);
    const transport = new StdioServerTransport(process.stdin, output);
    const closed = new Promise((resolve) => {
      server.onclose = () => resolve(undefined);
    });
    const onError = () => transport.close();
    process.stdout.on('error', onError);
    try {
      await server.connect(transport);
      await closed;
      // Closing aborts activities. Finish an admission already being persisted
      // and keep stdout reserved until no application work remains.
      await Promise.allSettled(inFlight);
    } finally {
      process.stdout.off('error', onError);
    }
  });
}

# Serve local MCP tools

[CLI and runtime reference](../cli-reference.md) · Node host

Add `mcp.tools` to let a Model Context Protocol client launch the executable
as a local stdio server. For a Cargo build, see
[Serve local MCP tools in Rust](../rust/mcp.md#serve-local-mcp-tools).
With the Node builder, an app with a
`greet` activity and a `save-greeting` workflow can expose two tools:

```js
import { defineApp } from '@wharfie/wharfie/app';

const inputSchema = /** @type {const} */ ({
  type: 'object',
  properties: { name: { type: 'string', minLength: 1, maxLength: 80 } },
  required: ['name'],
  additionalProperties: false,
});

export default defineApp({
  id: 'mcp-greetings',
  main: './greetings.js',
  activityModule: './greetings.js',
  activities: { greet: {}, archive: {} },
  workflows: {
    'save-greeting': {
      steps: [
        {
          id: 'save',
          kind: 'activity',
          activity: 'archive',
          input: { kind: 'workflow-input' },
        },
      ],
    },
  },
  mcp: {
    tools: {
      hello: {
        description: 'Return a greeting now.',
        inputSchema,
        activity: 'greet',
      },
      'queue-hello': {
        description: 'Start a durable greeting and return its run receipt.',
        inputSchema,
        workflow: 'save-greeting',
      },
    },
  },
});
```

Declare 1–64 tools using Wharfie logical IDs. Each needs a description,
a self-contained JSON Schema 2020-12 with `type: 'object'`, and exactly one
declared activity or workflow. The encoded JSON limits are 64 KiB per schema
and 1 MiB for the entire `mcp` section. Packaging checks schemas in strict
mode. To reuse a schema, put it in `$defs` and refer to it with a local JSON
Pointer such as `"$ref": "#/$defs/address"`. A recursive reference must
descend into a child value. Nested `$id`, dynamic or external references
and asynchronous schemas are unsupported.

Manifest secret checks also apply to tool and property names. For example,
use `cursor` instead of `pageToken` for pagination.

Arguments are validated without coercion and passed directly as JSON input.
Use `additionalProperties: false` to reject unexpected fields. The key
`__proto__` is reserved at every depth. Arguments are limited to 960 KiB of
encoded JSON. For workflows, the start request and its metadata must fit
within that limit.

The [example handlers](../../../examples/mcp-greetings/greetings.js) implement
both activities. Clients can call `hello` and `queue-hello`; `archive` is
only a workflow step. Build the example from the development checkout:

```bash
node ./bin/wharfie app package ./examples/mcp-greetings --json
```

Use a stdio client that supports the MCP `initialize` handshake. Set its
command to the absolute `artifacts[0].path` from the receipt. For clients
using `mcpServers`, the configuration looks like this:

```json
{
  "mcpServers": {
    "greetings": {
      "command": "/absolute/path/to/the/executable",
      "args": ["wharfie", "mcp"]
    }
  }
}
```

Only `<app> wharfie mcp` starts the server. `<app> mcp` still goes to your CLI.
Apps that omit `mcp` have no server command. Discovery returns only the listed
tools. The server reserves stdout for MCP and exposes no operator commands,
raw logs, resources, prompts or network listener.

Call `hello` with `{"name":"Ada"}` to get `{"message":"Hello, Ada!"}`.
Activity results are returned as JSON text, with object results also available
as `structuredContent`. Choose short activities whose results are safe to share
with the client. Cancelling a call or closing the connection requests
cancellation of the running activity.

`queue-hello` returns a redacted start receipt with a `runId`. Each call
requests a new run. Within one session, the server admits workflow calls
one at a time. Cancelling a call while it waits prevents that start.
If admission is unconfirmed, inspect the run ID in the
error before retrying. If the connection dropped before a reply, check
`<app> wharfie list`. An admitted workflow survives cancellation or disconnect.
Run the matching worker if one is not already running, then inspect the run in
another terminal using the same local account and data root. For the
[Rust operator](../rust/mcp.md#follow-a-workflow-started-by-mcp), use
`--name` with the receipt's `idempotencyKey`. For the Node operator:

```bash
<app> wharfie worker
<app> wharfie inspect --run-id <run-id>
<app> wharfie output --run-id <run-id> --confirm-sensitive-output
```

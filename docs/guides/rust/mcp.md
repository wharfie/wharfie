# Serve local MCP tools

[Write an application in Rust](../rust-applications.md) · [Operate the Rust resident](../rust-operations.md)

Add `features = ["mcp"]` to your existing `wharfie-resident` dependency
in `Cargo.toml`. Keep both crates on the same tag or local checkout.
For the [tagged example](../rust-applications.md#write-the-program), the resident line becomes:

```toml
wharfie-resident = { git = "https://github.com/wharfie/wharfie.git", tag = "v0.0.20", features = ["mcp"] }
```

Add an `mcp.tools` object to your embedded manifest. Each tool selects one
`activity`, `workflow` or [in-process handler](#share-state-between-tool-calls).
The client sees only the tool names,
descriptions and input schemas, and any
[public hints](#name-and-describe-tools) you add. The declarations are part
of the app revision.
The [greetings example](../../../sdk/rust/resident/examples/mcp-greetings.rs)
shows all three. Build it from `sdk/rust`:

```sh
cargo build --locked --release -p wharfie-resident --features mcp --example mcp-greetings
```

Point your MCP client at `target/release/examples/mcp-greetings` using
absolute paths. For example:

```json
{
  "mcpServers": {
    "greetings": {
      "command": "/absolute/path/to/mcp-greetings",
      "args": ["wharfie", "mcp"],
      "env": { "WHARFIE_DATA_ROOT": "/absolute/path/to/private/greetings-data" }
    }
  }
}
```

Call these tools with `{"name":"Ada"}`:

- `hello` runs `greet` in a supervised process and returns
  `{"message":"Hello, Ada!"}`. Immediate activities need no data root,
  create no durable run and have no managed effects. Use `ctx.checkpoint()`
  to respond to cancellation or a disconnected client. Use a workflow for
  activities that declare a writer group.
- `counted-hello` runs in the server. It returns the greeting, its `number`
  in this process and how many other calls to this handler are active.
- `find_greeting` takes `{"language":"fr"}` instead. For an unknown language
  it [explains the failure](#choose-public-failures-and-client-context).
- `queue-hello` admits `save-greeting` to the local queue and returns a
  redacted start receipt. Set `WHARFIE_DATA_ROOT` for these tools, unless
  your [app has a default](settings.md#set-defaults-for-your-app), and
  [run a worker with the same executable](#follow-a-workflow-started-by-mcp).

Arguments go directly to the target as JSON. `ctx.caller_metadata()` includes
`mcpTool` for immediate calls and workflow steps. Follow the
[schema and input rules](../cli-reference.md#serve-local-mcp-tools); schemas
are checked offline. Use `~1` for a slash inside a JSON Pointer token.
The manifest and each newline-delimited JSON-RPC request must fit within
1 MiB. Calls beyond the first eight [wait in a queue](#limit-concurrent-calls).
Reserve stdout for the protocol. Ordinary arguments,
including `mcp` without `wharfie`, still go to your CLI.

For [MCP `2026-07-28`](https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning),
send one request per line. Start with `server/discover` or go straight to
`tools/list` or `tools/call`. Include both fields in `params._meta` on
**every** request, for example:

<!-- prettier-ignore -->
```json
{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}}}}
```

Clients can share a process across projects. Use distinct request IDs on the
shared stream: `notifications/cancelled` identifies a call by ID. The executable
and `WHARFIE_DATA_ROOT` still belong to the process. An unsupported version in
`_meta` returns `-32022` with `error.data.requested` and `error.data.supported`.

Older clients use `initialize` and `notifications/initialized`. This handshake
negotiates `2024-10-07`, `2024-11-05`, `2025-06-18` and `2025-11-25`. For other
versions, including `2025-03-26` (which requires batch support), it offers
`2025-11-25`.

## Measure calls locally

**Not in v0.0.20.** To try this, [pin both crates to a newer commit](../rust-applications.md#write-the-program)
or use a local checkout.

Set `WHARFIE_USAGE=1` in the server environment to collect
[local usage aggregates](#inspect-local-mcp-usage).
The resident instruments `wharfie mcp` itself. Immediate calls still don't
need a workflow ledger. Without opt-in, there is no usage store.

For your own HTTP server, stdio loop or CLI inside `Resident`, open one
`wharfie_resident::usage::Recorder` in the ordinary CLI with a constant
list of 1–64 public tool names. Share it across handlers. Call `record`
once per logical call, including rejections and cancellations. In a batch,
measure each operation inside the loop. Drop the recorder on shutdown to
drain its queue. Don't also instrument the built-in stdio dispatch.

The [custom CLI example](../../../sdk/rust/resident/examples/usage-cli.rs)
serves three lookups in one invocation. From `sdk/rust`, with a private
`WHARFIE_DATA_ROOT` set:

```sh
cargo build --locked -p wharfie-resident --features mcp --example usage-cli
app=target/debug/examples/usage-cli
WHARFIE_USAGE=1 "$app" hello unknown hello
"$app" wharfie usage --since 1h --json
```

In a fresh root, `total` is 3. The handler supplies `Signal::Empty` once and
`Signal::Nonempty` twice. `NextPage`, `Helpful` and `Unhelpful` are also
available. Only supply a signal when you know it; a successful response
doesn't establish usefulness. Leave unmeasured fields of `Sample::new`
unset, especially `client` unless you actually measured client latency.

## Name and describe tools

A tool name is 1–128 ASCII letters, digits, underscores, dots or hyphens, such
as `get_item`. It is case-sensitive, and secret-like words such as `token` are
refused. IDs of activities and workflows keep Wharfie's stricter form. This
section and the next are for the Rust resident: the Node builder accepts only
`mcp.tools`, with logical IDs as names. To add optional text and hints for
the client, merge this `mcp` field into a manifest with a `find-page` activity:

```json
{
  "mcp": {
    "instructions": "Call find_page first.\nThen read one page at a time.",
    "tools": {
      "find_page": {
        "title": "Find a page",
        "description": "Search the local snapshot.",
        "annotations": { "readOnlyHint": true, "openWorldHint": false },
        "inputSchema": { "type": "object" },
        "activity": "find-page"
      }
    }
  }
}
```

`instructions` appears in `server/discover` and `initialize`. Use up to 8 KiB
of text; newlines and tabs are allowed. `title` is one line of up to 512
bytes. `annotations` accepts only `readOnlyHint`, `destructiveHint`,
`idempotentHint` and `openWorldHint`, each `true` or `false`. These are claims
for the client. They don't change how Wharfie runs a tool or what it may do.

All of this is public, so leave out private data. The manifest checks refuse
some inline credentials, but can't recognize every secret.

## Limit concurrent calls

By default eight calls run at once and 64 more wait in order. To change this,
add `"concurrency": 4` or `"queue": 100` next to `"tools"` in `mcp`.

`concurrency` is 1–32, shared by all tools and projects on the connection.
`queue` is 0–256; with 0, a call without a free slot is refused at once. Each
waiting call keeps its request, up to 1 MiB, in memory. Beyond both limits a
call fails with `-32000` without running; retry it once others finish.

Cancelling a waiting call removes it, and disconnecting drops the whole queue,
so none of those calls start. The server answers pings and cancellations
throughout. If the client falls behind on reading results, waiting calls also
stay in the queue until it catches up. A request ID must differ from those of
all active and waiting calls.

## Share state between tool calls

Keep `activity` for a fresh, supervised process on every call. For trusted,
read-only code that needs to reuse a connection pool, join an ongoing fetch
or keep a loaded index, register a separate handler by **public tool name**:

```rust
use std::sync::atomic::{AtomicUsize, Ordering};
use wharfie_app::{ActivityError, App};

let counter = AtomicUsize::new(0);
let app = App::new().mcp_tool("count", move |_: serde_json::Value, ctx| {
    ctx.checkpoint()?;
    Ok::<_, ActivityError>(counter.fetch_add(1, Ordering::Relaxed) + 1)
});
```

Declare the matching entry under `mcp.tools`:

```json
{
  "count": {
    "description": "Count calls to this tool since the server started.",
    "inputSchema": { "type": "object", "additionalProperties": false },
    "inProcess": true
  }
}
```

Both opt-ins are required. The resident checks that the names match before
serving. The handler is a synchronous `Fn + Send + Sync + 'static`. Capture
state in the closure; use `Arc` to share it across handlers or with your own
bounded background work. Initialize expensive resources lazily: `main` also
runs for the CLI, worker and activity children. Shared state lasts only for
this server process, across both protocol versions and potentially **across
projects**. Use separate processes for different trust domains.

`McpContext` provides cancellation and the same filtered caller metadata.
Check `ctx.checkpoint()?` between bounded operations. Cancellation and EOF
suppress the reply; a call keeps its slot until it returns. There is no way
to kill just one handler: ignoring cancellation can stall shutdown. Work
you start after handing off to a background thread can outlive a reply;
limit and stop it yourself. It has no durability or guaranteed completion.

**Trust the handler as much as the server.** It shares memory, environment,
working directory and OS permissions. A crash ends the session for everyone.
An uncaught panic on a call thread stops the server and cancels sibling
calls. If they cannot finish within five seconds the process exits. The
server replaces the panic hook to log locations without private payloads;
panics on background threads you start are yours to handle. The server
reserves stdin and stdout; keep private data out of stderr and successful
results. In-process tools are not
activities: no managed effects, writer groups or run history of their own.
Use a workflow for durable work.

## Queue a job or start the same executable

With the resident's `mcp` feature, add `"jobs": true` next to `"inProcess":
true` for a trusted handler that needs `Jobs::for_mcp(ctx)?`. This grants
access to jobs in the server's data root, for this app and revision. No client
metadata grants access. Other handlers still work without a data root.

Use a stable application key with `put`. Cancellation before admission stops
the request. After commit, the job survives even if the connection drops.
Repeat the same key and definition to recover its status; a different
definition conflicts. See the [example handler](../../../sdk/rust/resident/tests/mcp_handlers.rs).

For a self-launch, use `RunningProgram::for_mcp(ctx)?`. Call `check()?`
before spending a key, and use `spawn(args, |_| {})?` to start the CLI.
Linux can reuse the running image; where the path must be reopened, a changed
image requires reconnecting. Propagate the `ActivityError` to give the caller
that instruction. Both `put` and `replace` check again under the store lock.
You can still inspect and remove jobs after the executable changes.
`spawn` delivers arguments over stdin after checking the launch; read them
in `App::cli`, not `std::env::args`. The handler owns the child: close its
stdin, supervise it and wait for it. Do not direct stdout to the MCP stream.

## Choose public failures and client context

Neither option appears in `tools/list`. For example, declare this tool:

```json
{
  "description": "Search a local snapshot.",
  "activity": "lookup",
  "inputSchema": { "type": "object" },
  "publicErrors": {
    "no-snapshot": "Build a local snapshot before searching.",
    "too-broad": "Narrow your query and try again."
  },
  "callerMetadata": ["ai.opencode/sessionID"]
}
```

An immediate activity returning `Err(ActivityError::new("no-snapshot", ...))`
now gives the client `isError: true` and only the declared message. Use
`publicErrors` for 1–32 exact activity error codes. Messages are literal,
trimmed text (1–512 UTF-8 bytes, no control characters). Never put private
data in them. Unmapped errors, crashes and invalid transcripts for supervised
activities still say `Activity failed.` In-process tools may also declare
`publicErrors`; unmapped errors or invalid results say `Tool failed.`
Workflow tools return admission receipts and cannot declare `publicErrors`.

A message that depends on the call needs another opt-in, for in-process tools
only. Register the handler with `mcp_tool_with_public_errors` and return
`McpError::public`:

```rust
use wharfie_app::{App, McpError};

let app = App::new().mcp_tool_with_public_errors("read_page", |page: u32, ctx| {
    ctx.checkpoint()?;
    if page > 12 {
        return Err(McpError::public(format!("Page {page} is after the last page, 12.")));
    }
    Ok(format!("Page {page}"))
});
```

The client reads exactly that text with `isError: true`, so build it only from
values it may see. The same limits apply as for `publicErrors` messages. Text
outside them becomes `Tool failed.`, with a warning on stderr that doesn't
quote it. An `ActivityError`, including one passed on by `?`, stays private and
can still select a `publicErrors` message by its code.

On any tool, `callerMetadata` selects exact, case-sensitive keys
from the call's `params._meta`. If the client sends
`{"ai.opencode/sessionID":"ses_example","com.example/tenant":"a"}`,
the example's `ctx.caller_metadata()` is
`{"mcpTool":"lookup","mcpClient":{"ai.opencode/sessionID":"ses_example"}}`
when exposed as `lookup`. Read the **untrusted** values separately:

```rust
let session = ctx.mcp_client_metadata()
    .and_then(|meta| meta.get("ai.opencode/sessionID"))
    .and_then(serde_json::Value::as_str);
```

Wharfie sets `mcpTool`. Clients choose the values in `mcpClient`; they
are not proof of identity or authority. Without any matches (the default),
`mcpClient` is absent. List at most 16 distinct `namespace/name` keys of
up to 128 ASCII bytes each. Use dot-separated letters, digits and hyphens
for the namespace, and letters, digits, dots, hyphens or underscores for
the name. MCP protocol keys and secret-like names are reserved.

The selected JSON object must fit in 4 KiB and 64 nesting levels, with no
`__proto__` properties. Invalid or oversized selections fail before execution.
**Workflow tools retain the selected values, including nested data**, with
the run for every worker step. They count toward the workflow start limit.
Choose only keys suitable for that storage. Other metadata is discarded.
Immediate calls do not write the ledger. The greetings example accepts
`"com.example/locale": "fr"` for any tool to say `Bonjour` instead.

## Inspect local MCP usage

**Not in v0.0.20.** To try this, [pin both crates to a newer commit](../rust-applications.md#write-the-program).

With the Rust resident's `mcp` feature, set `WHARFIE_USAGE=1` in the
environment of **each server** you want to measure. Recording is off by
default. Use the same account and private `WHARFIE_DATA_ROOT` (or app
default) across servers and revisions. Set `app` to the absolute path of
the executable that serves the tools in both terminals:

```sh
# In the MCP launcher
WHARFIE_USAGE=1 WHARFIE_USAGE_DAYS=14 "$app" wharfie mcp

# Separately, in an operator terminal
"$app" wharfie usage --since 7d --json
```

`usage` reads a snapshot without enabling recording, creating files or
opening a workflow ledger. It prints JSON even without `--json`. The
default is `7d`; request 1–365 days or 1–8760 hours (`--since 6h`). Windows
count UTC hour buckets including the current partial hour. `since_ms` is
the first requested bucket, in Unix milliseconds.

- `total` counts recorded calls. Each row groups a declared tool, revision,
  handler, completion hour (`hour_ms`), outcome and optional application
  signal. Compare the same tool and outcome across revisions. Sum counts
  and histogram buckets across hours; don't average percentiles.
- Each decoded `tools/call` request counts separately, including pipelined
  requests and client retries. Discovery, notifications and malformed frames
  don't count. Unknown names share one empty tool label. `workflow_admission`
  measures only the start request. Execution, retries by the worker and replay
  don't add calls. Cancellation or a lost reply doesn't undo an admission.
- `validation` includes unknown names, invalid parameters and schema
  failures, even when returned as `isError`. `tool_error` counts other
  `isError` results. `overload` means the active slots and queue were full.
  An outstanding call ends at cancellation (`cancelled`), connection loss
  (`disconnected`), server crash handling (`server_error`) or reply enqueue.
  `success` means the server prepared a successful reply, not that the
  client received it or found it useful.
- `queue_ms` runs from the dispatch loop to slot assignment or early
  termination. `service_ms` runs from assignment through validation and
  handling to reply enqueue or interruption. Stdio doesn't measure
  `client_ms` or infer a `signal`. [Custom transports](#measure-calls-locally)
  can provide these explicitly. `p50` and `p95` are nearest-rank bucket
  upper bounds in milliseconds (`">120000"` for overflow, `null` if
  unmeasured). `buckets` correspond to `duration_bounds_ms` plus overflow.
  `input_bytes` and `output_bytes` use `size_bounds_bytes` plus overflow;
  stdio measures JSON frame sizes without line endings. Bounds are inclusive,
  buckets non-cumulative. Absent measurements don't increment any bucket.

Only aggregates go to `usage/app-APP_ID.sqlite3` under the root, in an
owner-only directory and file. There is no network export. No tool arguments,
results, error text, request IDs, paths, credentials, caller metadata or user
identifiers go into this store. Workflow data and any logging by your own
application have their own retention rules.

Set `WHARFIE_USAGE_DAYS` consistently on all writers (1–365, default 30).
Reports exclude expired hours using the last written policy; writes delete
expired aggregates. Stop writers before `"$app" wharfie usage purge` to
clear all usage for this app, including prior builds and loss counters.
SQLite can retain allocated space. Purge doesn't disable future recording.

`coverage_start_ms` is the earliest retained call bucket, or `null`.
`unobserved_ms` lists ranges of requested hours with no recorded calls as
`[start, end)` pairs, including hours outside retention. These can be idle
hours, disabled recording or missing data.
Recording is best effort: a background writer drains a 1,024-entry queue,
with at most 32,768 groups and a 16,384-page database per app plus a temporary
rollback journal. When full, new groups can be dropped. `dropped` and `gaps`
report known losses by the hour they could be persisted. A live report can
lag. A hard stop or a store that never becomes writable can leave unreported
losses; check server stderr. An empty hour doesn't prove inactivity.

## Follow a workflow started by MCP

For [workflow tools](#serve-local-mcp-tools), use the
same executable, account and `WHARFIE_DATA_ROOT` as the MCP client. Start
`"$app" wharfie worker` if no worker is running. The receipt's
`idempotencyKey` is the Rust run name. In another terminal:

```sh
"$app" wharfie inspect --name "$idempotencyKey"
"$app" wharfie output --name "$idempotencyKey"
```

The receipt's `RUNNING` means the workflow is active. `inspect` can show
`READY` until a worker picks it up. Each call requests a new run. If the
client lost the reply, check `"$app" wharfie list` before retrying.
Cancelling an MCP call or disconnecting doesn't cancel an admitted workflow.
Use `wharfie cancel` with the run name to stop it.

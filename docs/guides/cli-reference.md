# CLI and runtime reference

For a first run, start with the [hello-world quickstart](quickstart.md).
This reference follows the **development checkout**. See the
[v0.0.20 preview guide](recipient-preview.md) for matching downloads and limits.

`wharfie app` works on a source project; `wharfie ops`
operates durable work from source. In a packaged executable, ordinary arguments
belong to your application. `<app> wharfie …` selects its operator commands.

- [Create an app](#create-an-app), [package it](#package-the-app) or [package a native program](native-applications.md).
- [Build a Rust executable without Node](rust-applications.md) and use the [Rust resident operator commands](rust-operations.md). The commands below describe the Node host.
- [Serve local MCP tools](#serve-local-mcp-tools) from a packaged app.
- [Start a workflow](#start-a-durable-workflow), [trigger one from a webhook](workflow-webhooks.md), or [run a local resident](#run-a-local-resident).
- [Run a schedule now or join its active run](run-now.md).
- [Inspect work and schedules with `status`](operator-status.md) or [check resident health with `doctor`](operator-status.md#check-an-unattended-worker).
- [Manage a Linux service](#manage-a-linux-service) or [recover its coordinator](../../src/cli/README.md#recover-a-local-coordinator).
- [Back up a stopped packaged app and restore it after machine loss](backup-restore.md).
- [Inspect runs and output](#inspect-runs-and-output) or [reconcile an uncertain effect](#reconcile-an-uncertain-effect).
- [Deploy on AWS or Hetzner](#try-the-experimental-deployment-lifecycle).

## Run from source

```bash
git clone https://github.com/wharfie/wharfie.git
cd wharfie
npm ci
node ./bin/wharfie --help
```

Use the supported Node range in `package.json#engines`; contributors use the
exact `.nvmrc` Node and `package.json#packageManager` npm pins. Tagged previews
are deliberately kept off `latest`; see the
[preview release guide](./preview-release.md). The examples below use `wharfie`
as shorthand for `node ./bin/wharfie` from the repository root.

## Create an app

With the [builder](installation.md) in an existing ESM npm project, run
`wharfie app init [--entry <file>] [--id <id>] [--durable <export>] [--print]`.
It uses the sole npm bin and package name by default. `--print` previews source
even when a manifest exists. A CLI module that imports npm packages needs
[declared package inputs](#prepare-package-inputs). See
[Bring an existing CLI](existing-cli.md) for the supported export and startup
shapes and the path to a one-step workflow.

Create an ordinary module with a named `main` export:

```js
export function main(argv = process.argv) {
  process.stdout.write(`Hello, ${argv[2] || 'world'}!\n`);
}
```

Then point a `wharfie.app.js` manifest at it:

```js
import { defineApp } from '@wharfie/wharfie/app';

export default defineApp({
  id: 'hello-world',
  main: './hello.js',
});
```

That is the complete beginner-facing manifest. `defineApp()` expands the
mechanical boilerplate into the strict v4 contract, while unknown or malformed
fields still fail closed. Wharfie does not require a generated project tree.
See [Application Structure](./application-structure.md) for the minimal layout.
The `@wharfie/wharfie/app` subpath ships TypeScript declarations for this
helper and the activity invocation API.

Activity definitions do not accept `environmentVariables`. Current local
execution has no per-activity environment boundary, and portable artifacts must
not embed per-activity environment values in manifests. Supply runtime
configuration to the process environment until Wharfie has first-class portable
configuration and secret references.

When the application needs named activities, workflows, schedules, or
cross-target packaging, use the expanded v4 shape. Every Node entrypoint then
declares its export explicitly:

```js
import { defineApp } from '@wharfie/wharfie/app';

export default defineApp({
  schemaVersion: 4,
  app: { id: 'my-app' },
  cli: {
    entrypoint: {
      kind: 'node',
      path: './src/cli.ts',
      export: 'launch',
    },
  },
  activities: {
    greet: {
      entrypoint: {
        kind: 'node',
        path: './src/activities/greet.ts',
        export: 'greet',
      },
    },
  },
  workflows: {
    greet: {
      steps: [
        {
          id: 'greet',
          kind: 'activity',
          activity: 'greet',
          input: { kind: 'workflow-input' },
        },
      ],
    },
  },
  schedules: {
    hourly: {
      cron: '0 * * * *',
      workflow: 'greet',
      input: { name: 'scheduled user' },
      missed: 'latest',
      overlap: 'allow',
    },
  },
});
```

The v4 manifest keeps `workflows` and `schedules` optional so an ordinary CLI
can become durable progressively; either map must be nonempty when declared. A
CLI may also declare exact `durable: { workflow, export }` fields beside its
entrypoint. That named CLI-module export receives frozen application arguments
and purely projects them into JSON input for the declared default workflow;
`wharfie ops start --dir <app> -- <application-args>` uses it without requiring
a workflow ID or handwritten JSON. Explicit `--workflow` and `--input` remain
available as an expert bypass and cannot be combined with application
arguments.

A workflow contains one to 64 ordered `activity`, `timer`, or `signal` steps.
Activity input is exactly the workflow input, a JSON literal, or one named
earlier step's output. A schedule names one workflow in the same immutable
revision, carries static JSON input, and uses a canonical five-field cron
expression (UTC unless `timeZone` is set). Use `missed: 'latest'` and either `overlap: 'allow'` or
`overlap: 'coalesce'`. Each cron field is only `*` or a strictly ascending
comma-separated numeric set; ranges, steps, names, macros, seconds, inline zones,
and Sunday alias `7` are rejected. A manifest may declare at most 128 schedules
in 1 MiB, each static input is limited to 256 KiB, and the resident fails closed
instead of partially evaluating a catch-up window longer than 527,040 minutes
(366 days). The source and packaged residents observe schedules while
executing physical work serially; each due occurrence advances its cursor and
admits its ordinary workflow run atomically. Branches and managed-effect
workflow successors remain unsupported. See
[calendar and login behavior](./application-structure.md#choose-a-calendar-and-login-behavior)
for the exact shape, daylight-saving rules and opt-in macOS `runAtLogin`.

The application ID, activity keys, and other logical IDs use lowercase kebab
case: `^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$`, with at most 63 ASCII bytes. Wharfie
rejects whitespace, uppercase letters, underscores, dots, and leading digits;
it never trims or case-folds an ID.

An activity export has the `(input, runtime)` ABI. `input` is the strict JSON
value supplied by its caller; `runtime.caller.metadata` is separate trusted
caller metadata; and `runtime.invocation` identifies the immutable revision,
run, invocation, physical attempt, and fencing token. Activity code should use
`runtime.logger` for structured logs. `runtime.signal` receives host
cancellation and deadline interruption through the framed worker attempt
transport. The currently shipped source/SEA invocation API does not expose an
interactive caller-cancellation control yet. The initial Activity Protocol v1
execution path always supplies `runtime.effects`. Foreground durable `ops run`
hosts fulfill Wharfie's finite managed-effect catalog, currently the
`application-state` / `put-if-absent` request. Ephemeral `invokeActivity` hosts
do not open application state: `runtime.effects.request(...)` rejects with the
catchable error name `ActivityEffectUnavailableError` and code
`effect-handler-unavailable`. Durable `ops run` handles process-signal
cancellation separately, as described below. The app schema rejects
application- and activity-level `resources`; a caller-metadata property with
that name is ordinary inert JSON.

```ts
import type { ActivityHandler } from '@wharfie/wharfie/app';

type Greeting = { name: string };
type GreetingResult = { message: string };
type CallerMetadata = { requestId: string };

export const greet: ActivityHandler<
  Greeting,
  GreetingResult,
  CallerMetadata
> = async (input, runtime) => {
  runtime.logger.info('Greeting requested', {
    requestId: runtime.caller.metadata.requestId,
    invocationId: runtime.invocation.invocationId,
  });
  return { message: `Hello, ${input.name}!` };
};
```

From the developer-owned CLI, invoke the same named activity locally and in the
packaged executable:

```ts
import { invokeActivity } from '@wharfie/wharfie/app';
import { randomUUID } from 'node:crypto';

export async function launch(argv: string[] = process.argv) {
  const result = await invokeActivity<
    { message: string },
    { name: string },
    { requestId: string }
  >('greet', {
    input: { name: argv[2] ?? 'world' },
    callerMetadata: { requestId: randomUUID() },
    deadlineUnixMs: Date.now() + 30_000,
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
}
```

`input` and `callerMetadata` must be JSON values (with metadata specifically a
JSON object). `deadlineUnixMs`, when supplied, is a positive safe Unix epoch
millisecond value. The former `event` and `context` option names are not part
of the current activity API.

## Inspect the app manifest

Pass the directory containing `wharfie.app.js`:

```bash
wharfie app manifest ./path/to/app
```

## Run a local activity

```bash
wharfie app run <activity-id> --dir ./path/to/app --input '{"who":"cli-user"}'
```

With `--input`, `app run` leaves stdin alone. Otherwise it reads one UTF-8
JSON value from a pipe or redirected file until EOF. A terminal or empty
input defaults to `{}`. If you spawn the CLI with a pipe, close the writer
after sending the JSON or pass `--input` to run without waiting for EOF.

```bash
printf '%s\n' '{"who":"Zoë"}' | wharfie app run greet --dir ./path/to/app
```

To create one durable local manual run for an activity, use `wharfie ops` with
an operator-chosen idempotency identity:

```bash
wharfie ops run --activity <activity-id> --dir ./path/to/app \
  --idempotency-key <stable-key> --input '{"who":"cli-user"}'
```

The first run writes an append-only run → invocation → attempt ledger. Reusing
the same `--idempotency-key` with identical app revision, activity, input, and
caller metadata returns its durable terminal without running the activity
again. A changed request with that key fails rather than silently deduplicating.
The result table includes the operator-provided `idempotency_key` and derived
durable `run_id`.

To persist the request without claiming or running it, use `submit`:

```bash
wharfie ops submit --activity <activity-id> --dir ./path/to/app \
  --idempotency-key <stable-key> --input '{"who":"cli-user"}'
```

`submit` does not require a live worker. It either sends the request to the
matching resident through its authenticated same-principal command endpoint or
briefly acquires the local owner and appends the same `RUNNABLE` invocation
while offline. The receipt contains the exact app revision and derived run ID;
reuse the idempotency key only with the identical activity, input, and caller
metadata. It does not imply that physical execution has begun.

For new manual `run` and `submit` requests, the compact UTF-8 JSON object
containing `input` and `callerMetadata` must fit in 960 KiB. The remaining
64 KiB of the 1 MiB start frame is reserved for dispatch information.

Durable activity runs, `submit`, [`start`](#start-a-durable-workflow) and
[`signal`](#deliver-the-current-workflow-signal) refuse JSON options that
repeat a key or contain a number that would be rounded, before anything is
recorded. Quote 64-bit IDs and other long numbers, as in
`--input '{"orderId":"9007199254740993"}'`.

## Serve local MCP tools

Add `mcp.tools` to let a Model Context Protocol client launch the executable
as a local stdio server. For a Cargo build, see
[Serve local MCP tools in Rust](rust-applications.md#serve-local-mcp-tools).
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

The [example handlers](../../examples/mcp-greetings/greetings.js) implement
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
[Rust operator](rust-operations.md#follow-a-workflow-started-by-mcp), use
`--name` with the receipt's `idempotencyKey`. For the Node operator:

```bash
<app> wharfie worker
<app> wharfie inspect --run-id <run-id>
<app> wharfie output --run-id <run-id> --confirm-sensitive-output
```

## Start a durable workflow

Persist a bounded linear workflow from its source manifest with a stable start
identity:

```bash
wharfie ops start --workflow <workflow-id> --dir ./path/to/app \
  --idempotency-key <stable-key> --input '{"who":"cli-user"}'
```

The packaged form is bound to its embedded app and revision and has no `--dir`
override:

```bash
<app> wharfie start --workflow <workflow-id> \
  --idempotency-key <stable-key> --input '{"who":"cli-user"}'
```

`start` uses the same authenticated resident-or-short-lived-owner boundary as
`submit`. It atomically persists the immutable plan, workflow input, initial
cursor, exact activity/timer/signal activation, and any runnable work row. An
exact retry of the same stable key and request returns the retained run with
`reused: true`; changing the workflow, input, caller metadata, or immutable app
revision conflicts. Output contains only safe run, revision, workflow, cursor,
activation kind, and activation lifecycle fields. It does not echo inputs or
internal payload references. Run-level cancellation is available after the
workflow has been created.

### Run a schedule now

`run-now` starts a coalescing schedule's sealed work or joins its active run,
so a manual request and a due minute share one durable run:

```bash
wharfie ops run-now --schedule <schedule-id> --dir ./path/to/app \
  --idempotency-key <stable-key> --json
<app> wharfie run-now --schedule <schedule-id> \
  --idempotency-key <stable-key> --json
```

It needs the running application worker and never starts work without it.
Repeating a key returns its original run. Exit `2` means nothing was recorded;
exit `1` means unconfirmed, so repeat the same key. See
[Run a schedule now](run-now.md) for every outcome and reason.

### Limit one workflow activity

Set `timeoutMs` on an activity step in the v4 manifest to give each physical
attempt a budget. For example:

```js
{
  id: 'page',
  kind: 'activity',
  activity: 'read-page',
  input: { kind: 'workflow-input' },
  timeoutMs: 60_000,
}
```

The budget is an integer from 1 through 2⁵² milliseconds. It starts at the
durable `STARTED` event and includes loading the activity. It excludes time
spent in the queue or starting a packaged worker before the claim. The sealed plan fixes the budget. Handlers can check
`runtime.invocation.deadlineUnixMs` and pass `runtime.signal` to cooperative
operations. Grace, worker termination and cleanup can extend past the deadline.
Omitting `timeoutMs` keeps the existing behavior.

`inspect --json` shows the absolute `deadlineUnixMs` on each timed attempt.
A verified expiry ends the run as `FAILED` with invocation
`terminalType: "deadline-exceeded"`. No successor or retry is scheduled.
`output --confirm-sensitive-output` includes the structured deadline error.
If a worker ignores the signal and no verified transcript closes, the run
stays `BLOCKED`: an attempt diagnostic of `deadline-exceeded` records a
watchdog observation only. A timeout does not undo writes or stop arbitrary
subprocesses.

## Run a packaged workflow in the foreground

When the manifest declares `cli.durable`, the packaged top-level `run` command
is the shortest interactive durable path:

```bash
<app> wharfie run --name greet-ada -- Ada
```

`--name` is required and is the stable identity used to reopen the run. The
arguments after `--` are application arguments; Wharfie maps them through the
manifest's durable adapter, temporarily hosts the exact revision when no
resident is active, and otherwise follows the matching resident. Repeating the
same artifact, name, arguments, and data root either follows a live matching
resident or rehosts the run after graceful release or when no ACTIVE authority
remains. It reports retained steps without rerunning them. `SIGINT` and
`SIGTERM` drain the foreground host without recording durable cancellation,
print the exact resume command, and exit with 130 and 143 respectively. An
abrupt `SIGKILL` can leave an ownerless authority ACTIVE, so a bare repeat fails
closed until an operator retains the exact inspection, independently confirms
replacement, and performs the explicit confirmed takeover-and-release.
Packaged `start` remains admission-only, and packaged `worker` remains the
explicit long-lived resident.

When `run` hosts the workflow itself, it drives **only that name**, including
its timers and recovery. It does not activate schedules, advance missed
minutes, start webhook listeners or pick up other queued work. Another
invocation can follow the same name, signal it or cancel it. Start a separate
workflow or submit a manual activity after the temporary host exits, or use
`wharfie worker` to serve the entire application.

The temporary host still checks all unresolved writers. If another attempt
fences the named workflow, the workflow stays queued and the host reports
the conflict. If the named workflow itself becomes `BLOCKED`, `run` exits
with status 1 so the operator can inspect and recover it. Neither outcome
creates a terminal result.

Direct packaged activity execution is now nested under `activity`:

```bash
<app> wharfie activity run --activity greet \
  --idempotency-key <stable-key> --input '{"name":"Ada"}'
```

The source equivalent remains `wharfie ops run`. The old packaged
`<app> wharfie run --activity ...` form is not supported because top-level
`run` now owns the named default-workflow handoff.

## Deliver the current workflow signal

When inspection shows that the cursor is waiting for a signal step, deliver
one required JSON payload with a caller-stable delivery ID:

```bash
wharfie ops signal --run-id <run-id> --signal <signal-step-id> \
  --delivery-id <stable-delivery-id> --payload '{"approved":true}'

<app> wharfie signal --run-id <run-id> --signal <signal-step-id> \
  --delivery-id <stable-delivery-id> --payload '{"approved":true}'
```

The source command resolves app scope from the existing run; the packaged
command also enforces the app identity embedded in the artifact. Signal
delivery routes to the authenticated resident when it owns the local control
store or acquires a short-lived app owner when no resident is active. Only the
signal named by the current wait can advance the cursor. An early, unexpected,
or late request is durably rejected as `early-signal`, `unexpected-signal`, or
`late-signal`; Wharfie does not keep an early-signal inbox. Retry the exact
run, signal, delivery ID, and payload after response loss to receive the
retained accepted or rejected decision. Reusing the delivery ID with changed
contents conflicts. An unknown run is refused without creating durable state.

Add `--json` to `run`, `submit`, `start`, or `signal` when another program or
agent will retain the decision. Source and packaged forms emit byte-equivalent
schema-v1 receipts for the same immutable result. Their kinds are:

- `wharfie.execution-ledger.activity-run`;
- `wharfie.execution-ledger.activity-submit`;
- `wharfie.execution-ledger.workflow-start`; and
- `wharfie.execution-ledger.signal`.

The activity and start receipts use camelCase and bind `appId`, `revisionId`,
`runId`, and the public idempotency/activity/workflow identity. Run additionally
reports `disposition`, `reused`, lifecycle statuses, and an attempt summary or
`null`; submit reports accepted lifecycle and replay state without inventing an
attempt. Start reports the current cursor and either the next activation
kind/status or `null` after terminalization. Signal returns its retained
accepted/rejected delivery receipt or an explicit unpersisted unknown-run
refusal. None of these documents includes inputs, metadata, signal payloads,
results, errors, actors, private activation IDs, payload references, evidence,
or fences.

The JSON receipt reports durable truth rather than process success. A
failed/blocked/in-progress run, rejected signal, or unknown-run refusal writes
its valid receipt and then exits nonzero. Loading, validation, or service
failure before a durable decision or explicit absence writes no JSON. Human
output is derived separately and its snake_case table columns are not a
machine contract.

## Run a local resident

Run the matching source revision as a foreground resident in another terminal:

```bash
wharfie ops worker --dir ./path/to/app
```

The first worker processes one physical attempt at a time. It accepts and
executes only runs pinned to its exact application and immutable revision. Its
transactional exact-revision ready-work index is only a locator: the worker
rebuilds each named run/version/invocation or recovery attempt, and the ordinary
ledger claim remains the authority to execute. On restart a
stale `CLAIMED` attempt that never crossed the handler-start boundary is
released and rescheduled. A stale `STARTED` attempt becomes blocked
`UNCERTAIN`; Wharfie does not silently redispatch code that may already have
run. If that attempt has unresolved managed effects, the resident first settles
the exact sibling set through the source-free recovery path: `PENDING` requests
are cancelled without destination access and `STARTED` application-state
requests are checked read-only for permanent receipts. The whole set and the
blocked attempt advance in one ledger event; authored activity and normal
adapter code are not rerun.

The packaged artifact exposes the same activity submission, workflow start,
and worker commands without any source-directory override:

```bash
<app> wharfie submit --activity <activity-id> \
  --idempotency-key <stable-key> --input '{"who":"cli-user"}'
<app> wharfie start --workflow <workflow-id> \
  --idempotency-key <stable-workflow-key> --input '{"who":"cli-user"}'
<app> wharfie worker
```

### Pause, drain and switch revisions

Use the **same local LMDB data root** for the worker and every command.
`wharfie ops admission` accepts `--dir` for a prepared source checkout.
The packaged form is `<app> wharfie admission` and uses its embedded revision.

```bash
wharfie ops admission status --dir ./path/to/app --json
<app> wharfie admission status --json
<app> wharfie admission pause --if-version <observed-version> --json
<app> wharfie admission status --json
```

`status` reads an existing store, even when the worker is stopped. It reports
the inspected revision, last recorded service lifecycle, admission state and
version (zero before the first pause), outstanding runs and a bounded sample
of blockers. `revisionId` identifies the inspecting build. `selectedRevisionId`
identifies the revision allowed to admit new work after resume or handoff.
It is null before selection and while paused. A recorded `READY` alone does
not prove liveness. For each schedule, `horizon` is the last consumed UTC
minute, `last` is an occurrence
verified against the retained binding, `due` is the latest unconsumed minute,
`earlierDueCount` counts older pending slots, and `next` is the next calendar
match. Calendar times are Unix milliseconds. A null match is limited to the
366-day search window. `overLimit` flags a recovery window too long to evaluate.
`timeZone` reports the effective calendar and `runAtLogin` the login policy.
`last.loginMode` and `inspect` distinguish a separate login run (`only`) from
a calendar slot fulfilling both triggers (`catch-up`). The OS login token
is private. `due` and `next` describe the calendar, not future logins.
`status --timing` adds the recorded worker startup times.

Changes require the exact ready worker. `pause` rejects fresh starts, activity
submissions, webhook admissions and schedule mutations. Accepted work drains;
signals, cancellation and exact replays remain available. A restart keeps
admission closed. To continue on the same revision, run
`<app> wharfie admission resume --if-version <paused-version> --json`.
After a lost reply, inspect status. A replacement may have adopted the pause
at a higher version without reopening it.

For a local upgrade or rollback:

1. Pause with the old worker running. Wait for `CLOSED` and
   `quiescence.quiescent: true`. A `BLOCKED` attempt is still outstanding.
   Inspect and resolve it before switching. Stop the old worker gracefully.
2. Start the candidate worker on the same store. It checks quiescence and stays
   paused. Inspect status with the candidate. Check `pausedRevisionId`, `version`,
   the transferable horizons and the exact `resetSchedules` list.
3. Authorize the switch from the candidate:

   ```bash
   <candidate> wharfie admission handoff --from-revision <pausedRevisionId> \
     --if-version <version> --json
   ```

   If `resetSchedules` is nonempty, append `--reset-schedule <id> [more-ids...]`
   only after reviewing every addition, removal or change to the cron, zone,
   input, workflow name or policies. Changed and new calendars begin at the switch
   minute, exclusively. Unchanged calendars carry the old horizon and admit
   the latest missed slot once. Inspect the new worker's status and runs.

Use the same procedure in reverse for rollback. Before handoff commits, the
old revision can instead be restarted and resumed. After reopening, fresh
work is pinned to the selected revision. Use binaries that support this
protocol on both sides. Local pause and handoff support at most 94 distinct
schedule names across the two revisions. This flow does not switch systemd
units or migrate a revision-bound supervisor profile.

### Supervise one packaged worker

By default, an abrupt exit with an `ACTIVE` coordinator requires inspected
recovery. For a local macOS or Linux worker with private LMDB storage, the
same supervising process can opt into one-host recovery. Classify
[every activity](application-structure.md#fence-new-writers-after-an-uncertain-attempt)
and launch writing descendants only through
[supervised helpers](application-structure.md#run-a-supervised-local-helper).
Keep application-level write locks. Use a fixed absolute executable path,
`WHARFIE_DATA_ROOT` and a private `0700` directory outside the application
and its stores. Run the supervisor as the storage owner.

From a Wharfie checkout, after confirming a clean initial state:

```sh
umask 077
export WHARFIE_DATA_ROOT=/absolute/path/to/data
mkdir -m 700 /absolute/path/to/private-session
/bin/sh scripts/supervise-local-worker.sh /absolute/path/to/app \
  --enroll-supervisor /absolute/path/to/private-session/worker.json
```

The [reference parent](../../scripts/supervise-local-worker.sh) starts
`<app> wharfie worker --enroll-supervisor <file>` once. This creates a
private `0600` profile and runs the worker. Only that **same parent** can
restart it with `<app> wharfie worker --supervised <file>`. The script
attempts this once after a killed child (shell status 137). Send `TERM` to
the parent to request a drain. Configure the outer manager to leave the
parent stopped on exit (no `KeepAlive` restart loop). This is separate from
the installed Linux `service` commands.

Restart requires the same boot, supervisor, revision and physical stores,
the exact durable authority and readiness records, exclusive ownership and
confirmed teardown of the old process, helper group and both endpoints.
After a killed worker exits, the replacement allows up to five seconds
for its helper group to finish shutting down. It never signals a saved PID.
See [ADR 0046](../architecture/decisions/0046-supervised-local-resident-replacement.md).
An abandoned attempt stays uncertain and conflicting writers stay queued.

**Exit 78 (`recovery-required`): stop automatic relaunch.** Keep the same
executable and root. Determine whether a healthy owner is still serving.
If so, leave it in control. Otherwise confirm all prior runners and writing
descendants have stopped, reacquire application exclusion and check writes.
Keep the exact inspection in a private directory:

```sh
umask 077
<app> wharfie coordinator inspect --json > authority.json
```

Only for an inspected, stranded `ACTIVE` authority, after confirming
replacement, fence it and release the temporary successor:

```sh
<app> wharfie coordinator takeover --inspection-file authority.json \
  --coordinator-id <fresh-temporary-id> --request-id <stable-request-id> \
  --confirm-authority-replacement
<app> wharfie coordinator inspect --json
```

For a lost reply replay the identical command and inspection. Confirm
`RELEASED` before a fresh enrollment. Preserve old profiles for review;
use a new profile name after a parent change, reboot, inspected takeover
or revision swap. Never use enrollment to bypass a failed proof. Inspect
blocked runs separately for [reconciliation or retirement](#retire-an-unknown-workflow-outcome).

### Bind a macOS login worker

The checkout includes a [reference LaunchAgent](../../scripts/macos-login-agent.js)
for a single trusted user. It runs the supervisor above once per Aqua login.
`RunAtLoad` starts the process; only schedules with `runAtLogin: true` request
work on login. The worker records one login per schedule and GUI session. A
restart or upgrade in that session does not trigger it again. See
[calendar and login observation](../architecture/decisions/0048-calendar-and-login-observation.md).

Prepare an empty deployment directory, a Wharfie data directory and an
application data directory (all owned by the user, mode `0700`). Use physical
absolute paths. Keep the scripts and logs private, outside the app source
and both stores. From the checkout, with the reviewed package receipt's
`artifactId` and the signing fingerprint used for that build:

```js
import { prepareMacOSLoginAgent } from './scripts/macos-login-agent.js';

const { launcher, plist, binary, monitorPlist } = prepareMacOSLoginAgent({
  directory: '/absolute/private/deployment',
  label: 'io.example.worker',
  appId: 'example',
  executableName: 'Example Worker',
  home: '/absolute/user/home',
  dataRoot: '/absolute/private/wharfie-data',
  appRoot: '/absolute/private/example-data',
  appRootVariable: 'EXAMPLE_HOME',
  artifactIds: [process.env.ARTIFACT_ID],
  identityHash: process.env.SIGNING_FINGERPRINT,
});
```

This prepares files only. Review the plist with `plutil -lint` and inspect
the launcher before loading it. Stage a private, single-link `0700` copy of
the executable and rename it to the returned `binary` path. macOS can use
the executable's filename in permission prompts. Set `executableName` to a
recognizable name (default `app`): up to 63 ASCII letters, digits, spaces,
underscores or hyphens, beginning with a letter or digit, with no trailing
space. `tmp` is reserved. A new path may require new privacy grants.
The launcher checks the exact bytes and signature on every start, including
a supervised replacement. Omitting `identityHash` still checks the artifact
and signature but allows ad-hoc builds. Those do not establish a stable
[signing identity](#package-the-app).

If the app declares [helpers](package-inputs.md#provide-helpers-on-each-host),
add `helpers` with the absolute path of each one, for example
`helpers: { renderer: '/usr/local/bin/renderer' }`. The launcher passes no
other `WHARFIE_HELPER_` variables to the worker. Bind the canonical path from
`realpath`; macOS upgrade preflight rejects links.

Load the reviewed plist in the user's `gui/<uid>` domain. It requests a
90-second shutdown allowance and leaves the job stopped on exit. Run
`/absolute/private/deployment/launch.sh ops admission status --json` and
`launch.sh ops list --json` against the same worker. The launcher binds
`HOME`, `WHARFIE_DATA_ROOT`, the named app root, private `TMPDIR` and system
`PATH`; it rejects conflicting root settings and replaced directories with
exit 78. Use `ops` for packaged operator commands, not for starting a worker.

Optionally load `monitorPlist` as a separate job for
[periodic health reports](operator-status.md#check-an-unattended-worker).

For a planned switch, [check each step](macos-upgrade.md) with the read-only
preflight. Render the launcher with both exact artifact IDs after the installed
worker has created its stores. On both enrollment and restart the two-release
launcher supplies `volume:<digest>:<absolute-file>` as one supervisor argument.
Both packages must support this binding. Use `launch.sh capture` for the
preflight's store-bound reports.
Unload the monitor first, if loaded.
[Pause and drain](#pause-drain-and-switch-revisions), signal the parent with
`TERM`, confirm `STOPPED` and `RELEASED`, then unload the agent. Replace the
executable by rename at the same path, reload, inspect and hand off. Reload
the monitor once the new worker is ready. Rollback uses the same sequence, but
leave the monitor unloaded if the older build has no `doctor` command. A new
parent gets a new enrollment file. Keep prior
witnesses for recovery. If a pin fails, inspect the deployment before trying
again. Check application permissions from the actual login job on each build;
matching signatures alone do not prove access. The optional
[`accessCheck`](macos-upgrade.md#answer-for-protected-access) adds a job for this.

## Manage a Linux service

The private environment-selected packaged service runtime starts the same
resident activity implementation. On Linux, a packaged artifact can install
that runtime as a systemd user service when the invoking non-root user's
systemd manager is available and an administrator has already enabled
lingering:

```bash
<app> wharfie service install
<app> wharfie service status --json
<desired-app> wharfie service converge
<next-app> wharfie service update [--drain]
<next-app> wharfie service rollback
<next-app> wharfie service recover
<selected-app> wharfie service prune --json
<app> wharfie service stop
<app> wharfie service start
<app> wharfie service restart
<app> wharfie service uninstall
<app> wharfie service purge --confirm-data-loss <app-id>
```

Use `service converge` when automation owns one exact desired artifact and may
have lost an earlier response. It recovers a non-rollback durable transition
first, except that an in-flight first install of a different artifact is
replaced through the coordinator's explicit replacement path. It then makes at
most one install, repair, or ordinary update attempt toward the invoking
artifact. Convergence can repair an exact receipt-backed ACTIVE source before
updating, including restarting an exact projection whose liveness is stopped,
failed, or degraded and clearing systemd failure/start-limit state. Missing,
corrupt, or contradictory source authority still fails closed. A pending,
refused, or failed settlement exits unsuccessfully and can be retried after its
blocker changes. Convergence never expresses or recovers rollback; after an
ambiguous rollback, use `service recover`.

The commands never invoke `sudo` or accept arbitrary unit/environment input.
The unit location is fixed to the account's `~/.config/systemd/user`; custom
`XDG_CONFIG_HOME` topology is rejected, installation verifies the live
manager's search path, and unit-name mutations require an exact, non-stale
effective fragment without drop-ins. Packaged durable state is likewise fixed
to one root rather than ambient `XDG_DATA_HOME` or `HOME`. By default that
is the operating-system account's stable data root. Set
`WHARFIE_DATA_ROOT` to a canonical absolute path to choose an explicit root;
use that same value for every foreground and service-management invocation,
and the generated unit pins it for the resident. Retired per-store overrides
are rejected for every packaged invocation, even when `WHARFIE_DATA_ROOT` is
unset. Wharfie does not automatically migrate a legacy split-store layout.
`service stop` and `service uninstall` clear a lingering systemd failure
only on the exact managed unit with no main process, then check inactivity
again. That cleanup does not replace a retained coordinator.
Uninstall disables the unit and removes the executable selector while preserving
immutable releases, ledger data, payloads, and application state. It retains
both an installation identity tombstone and
the durable `ACTIVE` selection, rollback candidate, and same-revision run
admission. Run `service install` again from that same selected SEA to rehydrate
the service without changing activation record version or selection generation.
When the tombstone proves an intentional uninstall, `service install` or
`service update` from a new target SEA automatically reprojects and proves the
exact retained source before entering the ordinary durable update. If the
receipt disappears without that tombstone, the operation fails closed and the
exact selected SEA must run `service install` to repair it.

This environment variable selects packaged execution and service storage only.
Self-deployable cloud commands keep their local deployment journal under the
separate `--data-root` option, or the deployment command's stable default, and
do not consult `WHARFIE_DATA_ROOT` for that authority.

Use `service prune` separately when accumulated local release copies should be
removed. It is accepted only from the exact selected SEA with settled `ACTIVE`
activation and a coherent installed or intentionally uninstalled projection.
The command verifies the entire namespace before mutation, retains the selected
and rollback releases, and removes only verified unreferenced content-addressed
directories. Both prune and release staging enforce at most 128 namespace
entries and 64 GiB of logical artifact bytes. Rename-first recovery tombstones
make a killed prune safe to retry. Prune also authenticates interrupted private
staging directories and removes them in the crash-safe `release.json`, `app`,
directory order; a receipt without its staged app is refused. JSON kind
`wharfie.service.release-prune` reports the removed releases, logical artifact
byte lengths, `resumedPruneCount`, and `recoveredStagingCount`; it does not
claim filesystem blocks reclaimed or garbage-collect run history, payloads,
remote artifacts, or provider resources.

If activation is in flight, run `service recover` before pruning. If activation
is missing, there is no transition for recovery to resume: retry
`service install` or `service converge` from the exact selected SEA instead.

`service purge` is the irreversible cleanup boundary after uninstall. The
confirmation must exactly repeat the embedded application ID. Purge refuses
live ownership, nonterminal durable runs, activation transitions, residual
systemd wiring, unexpected app-root anchors, and ambiguous retry state. It
renames only the derived application root to an authenticated retry tombstone,
then removes releases and durable state without following symlinks or touching
sibling apps, shared roots, or the invoking SEA. Do not invoke another ordinary
application command concurrently with purge; remove the external SEA handoff
separately if it should not remain.

Status schema V3 reports `wiring.state` as `managed`, `absent`, `orphaned`,
`conflicting`, or `unknown`; `wiring.selection` separately reports the redacted
immutable-selector state. It also requires one `desiredConvergence` V1
decision whose application, unit, artifact, and revision identify the exact
SEA that ran status. The disposition is `authorized`, `conflict`, or `unknown`.
An authorized decision has exactly one basis: `physical-absence`,
`durable-install`, `durable-change`, or `durable-active`. Conflict and unknown
decisions have a null basis. The decision is read-only: it reports whether
retrying `service converge` from that SEA is authorized without itself
repairing or adopting host state.

If wiring is `orphaned`, run `service uninstall`: that existing command is the
explicit cleanup path and returns `outcome: orphan-reconciled`. There is no
separate `service reconcile` command. A missing receipt, selector, or unit is
repairable only when the durable activation record names the exact projection.
Physical wiring with no activation record is degraded and is not adopted by
install, converge, start, update, rollback, or recovery; uninstall's exact
orphan checks are cleanup authority, not activation authority.

First install requires physical absence and records a transition with no
source. Existing queued work is compatible when every nonterminal run has the
target revision; the new resident may start and process it. Foreign-revision
nonterminal work leaves install `pending` in `QUIESCING`, with no selected
service and admission fenced. Wharfie enables the exact fixed unit without
starting it, records `ACTIVATING`, and only then admits the separate systemd
start. During an update or rollback, the selected source alone has a narrow
`QUIESCING` start exception so it can drain or be retained safely.

During an ordinary update or rollback, the selected resident can still
report `READY` while activation reports `QUIESCING`. Its store stays
available to the manager, but the schedule observer waits without starting
runs or advancing cursors. The manager must stop that resident and verify
release of coordinator authority before selecting the target. If the command
is interrupted, use `service recover` to resume the recorded transition.

Run `service update` from the new packaged artifact. One local coordinator
serializes the change, closes both durable-run and service-start admission,
and scans the verified run directory before and after stopping the resident.
Every existing run must be terminal; otherwise the request is refused and the
source release is kept healthy. A successful switch retains exactly one prior
release. Invoke a fresh rollback from the currently selected SEA—`<next-app>`
immediately after the example update. If its response is ambiguous, run
`service recover`; do not send a new rollback that could request the reverse
transition. A rollback invocation from the prior/candidate SEA is rejected
because it cannot be distinguished from a stale retry. If target activation
definitively fails, Wharfie restores the source.

For a busy installed service use [`service update --drain`](graceful-updates.md)
from the target SEA, or `deployment update --drain` for a journal-owned guest.
Both releases must support managed drains. Accepted runs continue on the
source. A timeout or blocked run leaves admission paused for explicit retry.

Activation receipts separate `requestStatus` (`fulfilled`, `refused`,
`failed`, or `pending`) from `outcome` (`target-active`, `source-retained`,
`source-restored`, `in-flight`, or `absent`). Non-fulfilled receipts use a
nonzero exit code even in `--json` mode. The repository's disposable Ubuntu
proof covers crash replacement, abrupt reboot, pre-login automatic-start
refusal followed by post-login operator recovery through exact inspected
takeover-and-release, workflow continuation, and state-preserving uninstall.
Its current three-SEA matrix also kills update and rollback after each durable
phase write, recovers a lost committed response, refuses a stale reverse
request, and restores the source across every phase after a clean target exit
before readiness.

The current worker executes exact workflow
`ACTIVITY` rows, conservatively handles `RECOVERY` rows, and fires due `TIMER`
rows as framework-owned continuations without Activity Protocol or authored
code dispatch. A timer's persisted deadline is not recomputed after restart;
if no matching resident is running, it remains waiting until one resumes.
There is no public timer-fire command. Managed-effect workflow successors,
per-schedule pause, multi-host leases and heartbeats remain
unsupported. The reserved framework-only `CONTINUATION` row remains
fail-closed repair authority, not a signal queue or user-code dispatch
request.

## Inspect runs and output

Inspection is read-only. Recovery is an explicit durable mutation to use only
after every prior runner has stopped; it does not load an app manifest, parse
current input, compile source, or dispatch user code. Cancellation is a
separate request. A manual run requires its already active foreground or
resident owner; a workflow run can instead route through a resident or acquire
short-lived local ownership for an activation that needs no physical delivery:

```bash
wharfie ops list --dir ./path/to/app --limit 50 --json
wharfie ops list [--dir <app-dir>] [--limit <1..100>] [--cursor <opaque>] [--json]
wharfie ops logs --app-id <app-id> --run-id <run-id> --attempt-id <attempt-id> \
  --confirm-sensitive-output [--limit <1..100>] [--cursor <opaque>] [--json]
wharfie ops output --app-id <app-id> --run-id <run-id> \
  --confirm-sensitive-output [--json]
wharfie ops inspect --run-id <run-id>
wharfie ops recover --run-id <run-id> --confirm-runner-stopped
wharfie ops retire-unknown --run-id <run-id> --decision-file <decision.json> \
  --confirm-runner-stopped --confirm-helpers-stopped --confirm-no-transcript [--json]
wharfie ops reconcile --run-id <run-id> --reconciliation-id <stable-id> \
  --evidence-file <host-transcript.json> --confirm-runner-stopped [--reason <text>]
wharfie ops reconcile-effect --run-id <run-id> --effect-id <effect-id> --reconciliation-id <stable-id> --confirm-runner-stopped
wharfie ops cancel --run-id <run-id> --request-id <stable-request-id>
```

The packaged executable exposes the same listing and exact-run operations
directly under its reserved operator namespace:

```bash
<app> wharfie list --limit 50 --json
<app> wharfie list [--limit <1..100>] [--cursor <opaque>] [--json]
<app> wharfie logs --run-id <run-id> --attempt-id <attempt-id> \
  --confirm-sensitive-output [--limit <1..100>] [--cursor <opaque>] [--json]
<app> wharfie output --run-id <run-id> \
  --confirm-sensitive-output [--json]
<app> wharfie inspect --run-id <run-id>
<app> wharfie recover --run-id <run-id> --confirm-runner-stopped
<app> wharfie retire-unknown --run-id <run-id> --decision-file <decision.json> \
  --confirm-runner-stopped --confirm-helpers-stopped --confirm-no-transcript [--json]
<app> wharfie reconcile --run-id <run-id> --reconciliation-id <stable-id> \
  --evidence-file <host-transcript.json> --confirm-runner-stopped [--reason <text>]
<app> wharfie reconcile-effect --run-id <run-id> --effect-id <effect-id> --reconciliation-id <stable-id> --confirm-runner-stopped
<app> wharfie cancel --run-id <run-id> --request-id <stable-request-id>
```

Source `list` resolves app scope from the selected application directory; the
packaged form uses the immutable app identity embedded in the artifact. Both
list runs across that app's revisions in newest-first creation order. The
default page contains at most 50 rows; `--limit` accepts 1 through 100, and an
opaque `--cursor` continues only within the same app scope. Listing is read-only.
It does not create an absent control store, which is reported as an honest empty
page, and it verifies every directory row against the rebuilt run before
returning it.

With `--json`, `list` emits schema v1 with kind
`wharfie.execution-ledger.run-page`. Its authority is `none`: the page is
non-authoritative discovery data and cannot schedule, cancel, or otherwise
mutate a run. The document reports verified integrity and includes its `scope`,
redacted `items`, and a `nextCursor` that is either an opaque string or `null`.
Human and JSON listing omit payloads, evidence, fencing tokens, and filesystem
paths.

`inspect` identifies every historical physical attempt without revealing its
fence. For an abandoned attempt, `inspect --json` can include an optional
`attempts[].diagnostic` in the v8 run view. For example:

```json
{
  "schemaVersion": 1,
  "category": "ready-timeout",
  "stage": "startup",
  "startFrame": "not-sent",
  "terminalFrame": "none",
  "elapsedMs": 60012
}
```

A resident starts the worker for a packaged workflow activity before it
claims the step. If the worker does not start within 60 seconds, the step stays
runnable, stderr gets a `[workflow]` line and the resident tries again. See
[ADR 0049](../architecture/decisions/0049-worker-start-before-claim.md).
`ready-timeout` then covers loading the bundle, which has its own 60 seconds.
Manual activities have five seconds for both.

`startFrame` describes the host send, not handler execution. A bundle can run
initializers before `ready`, and `sent` does not establish receipt. Likewise,
`terminalFrame: "buffered"` or `"accepted"` does not establish a closed,
verified transcript. For example, `post-terminal-close-timeout` means the
wrapper did not finish in time. A normal handler exception with a verified
terminal is `FAILED`, not a transport failure.

`elapsedMs` measures time from sandbox preparation to the host observation.
When available, `exitClass` distinguishes `zero` from `nonzero`, and
`interruption: "resident-drain"` identifies an expired workflow shutdown
allowance. A recovered `STARTED` attempt reports unknown frames; older
transport failures without a specific observation report `transport-unknown`.
These diagnostics never authorize retry or reconciliation. Add `--timing` to
[separate queue, dispatch and execution time](macos-upgrade.md#find-out-where-time-went).
Worker stdout and
stderr are drained privately; use the framed activity logger for retained logs.

If the wrapper closed and the host confirmed worker exit, an error removing
private scratch produces one `[worker:cleanup]` warning on the host's stderr.
The original transcript still goes through normal verification and ledger
fencing. The warning is separate from retained activity logs and `inspect`.
Removal has a five-second wait limit of its own and may finish later.

`worker-termination-failed` and `worker-termination-timeout` mean the host
could not confirm worker exit. If a different failure came first, the diagnostic
keeps its original category and adds `termination: "failed"` or `"timeout"`.
Runner close and worker exit each get 60 seconds after an uninterrupted
terminal, including a normal handler exception. A forced stop gets five
seconds per step, including when the handler cooperates with cancellation,
deadline expiry or drain expiry. A drain that expires after terminal
acceptance does not shorten these local waits. See
[ADR 0050](../architecture/decisions/0050-finishing-attempts-on-a-busy-host.md).
If the exit is still unconfirmed, the local resident stops accepting work and
reports a failure to its supervisor. The local coordinator stays `ACTIVE`
even if the thread later exits. A native call may keep the process alive.
Stop the old process and its helpers, then use the inspected coordinator
takeover procedure before starting a replacement.
Takeover alone does not resolve an uncertain attempt.

For [supervised helpers](application-structure.md#run-a-supervised-local-helper)
the host also requires confirmation that the helper's process group has
disappeared. A lost confirmation fences the local coordinator just like a
lost worker exit. `helper-launch-failed`, `helper-delivery-failed` and
`helper-termination-failed` distinguish transport failures from the exit
status of a program. After host death verify group exit and reacquire the
application's own write lock before an inspected handoff. A killed parent
alone does not exclude a writing descendant.

`native-program-failed` means a
[native activity](native-activity-protocol.md) crashed, exited with a nonzero
status or did not finish after its terminal. `protocol-invalid` covers a
malformed reply. Neither shows whether the program did its work.

Pass the exact app/run/attempt IDs to source `logs`, or the run/attempt
IDs to the packaged command. Source log inspection does not load current app
source; the packaged command uses its embedded app identity. Both require
`--confirm-sensitive-output` before opening storage because messages and fields
are raw application-controlled data that may contain secrets.

Log pages are read-only, ascending, limited to 50 entries by default and 100
maximum, and frozen to the complete verified prefix seen by the first page.
Every continuation re-verifies the run, historical attempt, entire retained
hash chain, and every payload, while ignoring logs appended after that frozen
prefix. Start a fresh no-cursor read to observe later entries. JSON kind
`wharfie.execution-ledger.activity-log-page` declares authority `none`,
verified integrity, and disclosure
`application-sensitive-unredacted`. Human output renders messages and fields
as terminal-inert JSON, and serialized JSON escapes the same terminal controls
without changing its parsed raw values. Outside raw messages and fields—which
may themselves contain any secret or internal-looking value—neither form adds
Wharfie-owned fencing tokens, auxiliary keys, hashes, or payload references.
This is historical diagnostic inspection, not tailing, search, redaction, or
exactly-once display.

Use the separate `output` command to disclose one run's logical values.
Source mode takes the exact app ID without loading current source; packaged
mode binds its embedded app identity and can inspect an older revision of that
app. Both require `--confirm-sensitive-output` before packaged identity
resolution or storage access. The flag is disclosure consent, not
authentication or mutation authority. The read-only default does not create a
missing local store.

Schema-version 1 kind `wharfie.execution-ledger.run-output` declares authority
`none`, verified integrity, and disclosure
`application-sensitive-unredacted`. It contains exact app/revision/run scope,
polling `{runKind,status,version,lastSequence}`, the complete ordered workflow
`{stepId,stepIndex,value}` prefix, and a nullable logical terminal. Running and
blocked runs use `terminal: null`; a completed JSON `null` is instead
`terminal: {type: "completed", result: null}`. A completed workflow's
terminal result equals its final output. Terminal failures and cancellations
contain structured errors, with cancellation reporting the durable request
reason.

The whole document is reverified, bounded to 64 MiB, frozen, and rendered
terminal-safely before output. Missing, cross-application, corrupt, oversized,
or inconsistent state produces one fixed failure and no partial document.
Outside raw application-controlled values—which may themselves contain any
secret or internal-looking value—Wharfie adds no private framework metadata
such as payload references, evidence, fences, actors, physical attempt
identities, or storage paths. Poll by rerunning the command; v1 has no paging,
watch, tail, export, read receipt, atomic-display, or exactly-once display
claim. Ordinary `inspect` remains the redacted lifecycle view.

Packaged inspection, recovery, reconciliation, effect reconciliation,
cancellation, and signal delivery are also scoped to the embedded app identity.
They can operate an older revision of that same app, but reject another app's
run ID before output or mutation. With `--json`, the source and packaged forms
of `inspect` emit the same schema-v8 redacted run view, including
the safe manual/workflow trigger, activation-aware cursor, timer timing and
status, signal-wait status, signal-delivery outcome/rejection, and effect
identity/status/adapter-lifecycle rows. They do not expose requests,
destinations, receipts, evidence, values, signal payloads, paths, payload
references, digests, or fencing tokens. Dedicated signal-delivery lifecycle
rows also omit their actor field; event history retains safe actor metadata.
`recover` emits that view plus recovery action `settled-managed-effect-set` and
one sorted `managedEffects` result for the atomically settled active set;
`reconcile` wraps the view with its stable reconciliation ID and whether it was
newly applied. `cancel` instead emits a redacted schema-v1 cancellation result
containing the request ID, outcome, delivery state, and safe lifecycle statuses.
Without `--json`, these commands use the compact human-oriented table and
message format shown above.

## Retire an unknown workflow outcome

Use `reconcile` when a verified host transcript is available. Otherwise, to
end scheduling for one **blocked workflow activity**:

1. Stop admission and all runners and writing descendants. Check the external
   destination under exclusion. Preserve a private reference to that check.
   Resolve stranded coordinator ownership through inspected takeover first.
2. Use `inspect --run-id <run-id> --json`. Check the run is `BLOCKED`, the
   invocation `UNCERTAIN` and the current attempt `ABANDONED`. Copy the run
   version, attempt ID and the `uncertaintyEventId` from the corresponding
   `workflow-activity-became-uncertain` history item.
3. Write one private regular JSON file (mode `0600`, owned by the operator,
   one link, no symlink, at most 4096 bytes including the decision's bounded
   representation). For example, substituting the inspected values:

   ```json
   {
     "runId": "<run-id>",
     "expectedVersion": 4,
     "attemptId": "<attempt-id>",
     "uncertaintyEventId": "<uncertainty-event-id>",
     "requestId": "handoff-01",
     "effectCheckRef": "verification-01",
     "reason": "Verified destination under lock; original result unavailable"
   }
   ```

4. Run the `retire-unknown` command above with all three confirmations.
   The command requires exclusive local LMDB ownership. For a lost reply,
   use the identical decision, request ID and operator identity. The JSON
   reply contains `applied` and a verified `view`. Replay reports `false`.
   If the head changed before the decision, inspect and review it again.

`RETIRED_UNKNOWN` ends scheduling and removes this run as an upgrade
blocker. It does not supply a terminal, redispatch work, undo a write or
authorize a managed-effect retry. Earlier outputs remain readable; the
attempt and uncertain cursor are retained. Inspection shows the handoff
identities and time; the private reason and check reference remain in the
ledger. Verify both upgrade and rollback readers support this status.

After retirement, `cancel` reports `outcome-uncertain` unless a cancellation
request was already recorded. In that case it replays `cancellation-requested`.
Neither response delivers a signal or establishes how the attempt ended.

## Reconcile an uncertain effect

`reconcile-effect` is distinct from transcript-backed `reconcile`. It requires
the exact `--run-id`, `--effect-id`, a stable `--reconciliation-id`, and
`--confirm-runner-stopped`. Reuse the same reconciliation ID and exact request
after a lost response; exact replay returns the retained status with
`changed: false` instead of repeating destination or ledger work. Both source
and packaged forms require the held app-scoped LMDB local-owner protocol and
refuse to race a live resident session or prior runner. This is a trusted local
operator boundary, not remote coordinator routing.

The finite reconciliation catalog either recovers a late verifier-backed
positive receipt or atomically installs a permanent `NOT_APPLIED` destination
finalization that fences the original destination effect ID. It does not accept
an operator-selected status, load application source, or redispatch the effect.
The enclosing run and invocation remain `BLOCKED` / `UNCERTAIN`, and the
abandoned physical attempt remains unchanged. Human and `--json` output are
redacted to safe lifecycle state plus the reconciliation ID, effect ID,
resulting status, and `changed` flag; requests, values, destinations, store
identity, receipts, finalizations, evidence, private reason text, and fencing
material remain hidden.

After an exact application-state V2 effect has been verified permanently
`NOT_APPLIED`, a trusted local operator can authorize and run its one finite
causally linked successor:

```sh
wharfie ops retry-effect --run-id <run-id> --effect-id <effect-id> --successor-id <stable-id> --confirm-runner-stopped
```

The packaged equivalent is:

```sh
<app> wharfie retry-effect --run-id <run-id> --effect-id <effect-id> --successor-id <stable-id> --confirm-runner-stopped
```

Both forms accept an optional private `--reason <text>` and redacted `--json`
output. Reuse the exact source run, effect, successor ID, actor, and reason
after a lost response. Exact replay returns or advances the one retained target;
it cannot authorize a sibling or enter an already-started adapter again.

The successor receives fresh run, invocation, attempt, effect, destination,
and fence identities through a dedicated effect-only lifecycle. It never
redispatches the abandoned authored activity, and the source remains `BLOCKED`
/ `UNCERTAIN` even when the target completes. This is only the finite
application-state V2 `put-if-absent` retry policy; it is not generic handler
retry or compensation.

Inspection opens existing control state read-only and never creates missing
state. Recovery is deliberately explicit: use it only after confirming every
prior runner is gone. For a manual or workflow run, it can release a current
claim that never started; a begun attempt becomes visibly blocked as
`UNCERTAIN` instead of replaying code. Workflow recovery conditions on the
exact retained cursor, continuation, invocation, generation, attempt, and
fence. The successor lifecycle instead uses the
dedicated behavior above and has no generic claim. V10 retains V9's recovery of
the complete active-effect set, bounded to 16 unresolved effects, for an
ordinary stopped attempt under the held local owner. Every `PENDING` request
becomes `CANCELLED` without a destination probe because its durable start
authorization never committed.

When any sibling is `STARTED`, recovery also opens application state read-only
and probes each exact destination receipt before changing the control ledger.
A verified receipt makes that effect `COMPLETED` or `FAILED`; strict absence
makes it `UNCERTAIN`. One compound event then applies every sibling disposition,
abandons the stopped physical attempt, makes its invocation `UNCERTAIN`, and
blocks the run. A missing or replacement store, unsupported contract, corrupt
receipt or business row, thrown probe, or verifier failure leaves the entire
set unchanged. Recovery never invokes the application or adapter executable.
Packaged recovery requires the LMDB local-ownership protocol and refuses to
race a live resident service. The same local exclusion applies to packaged
reconciliation; source effect-free recovery and reconciliation retain their
configured adapter's documented manual/diagnostic behavior.

Reconciliation is not a retry or an operator-selected status. It can address
only a blocked `UNCERTAIN` run whose retained current attempt is `ABANDONED`.
The command requires a stable `--reconciliation-id` for response-loss retries,
a bounded UTF-8 JSON file containing the complete host Activity Protocol
transcript, and `--confirm-runner-stopped`. Wharfie revalidates that transcript
against the retained revision, input, caller metadata, attempt identity,
fencing token, and exact earlier uncertainty event. It appends one terminal
resolution only when the evidence proves it; the abandoned physical attempt is
never rewritten, and the transcript, result, reason, and fence are never echoed
in the operator response. For a workflow, verified `completed` evidence
normally creates the next activity, timer or signal wait, or completes the
run. If the next request is too large, the run fails but retains the completed
step's output. Verified `failed` or `protocol-failed` evidence ends the run
without a successor.

A rejected signal recorded while the run is blocked does not prevent
reconciliation. Exact replay remains bound to the original uncertainty event
even after the cursor has advanced. A `cancelled` result for either a manual or
workflow attempt requires the matching earlier durable cancellation request
on that exact attempt and the corresponding host cancellation frame and
reason. A cancellation recorded only after a workflow attempt became uncertain
prevents continuation but cannot authorize a historical cancelled transcript.
Only a workflow activity with a persisted deadline can reconcile
`deadline-exceeded`. Its exact deadline must occur no later than abandonment
and no host cancel frame may have been accepted. Time passing after loss of
the reporter cannot establish expiry.

The V10 ledger carries forward cancellation by the active local owner. During
`wharfie ops run`, the first `SIGINT` or `SIGTERM` becomes a durable request
before the owner signals the physical attempt. An LMDB-backed foreground run
or resident worker that owns the exact `STARTED` attempt can also receive
source `wharfie ops cancel` or packaged `<app> wharfie cancel` through its
bounded, authenticated same-principal local command endpoint:

```bash
wharfie ops cancel --run-id <run-id> --request-id <stable-request-id>
<app> wharfie cancel --run-id <run-id> --request-id <stable-request-id>
```

Reuse the same request ID after a lost response. For a manual run, the owner
persists durable intent before delivery and reports `delivery: "started"` only
after that handoff begins. After a timeout, dropped or invalid reply, or
handler failure, the client rereads the exact run once. Only the matching
durable request establishes acceptance. `delivery: "unconfirmed"` means
the client cannot establish physical delivery; the handler may still be
running. Inspect the run before retrying. No transport failure triggers
another signal or a fallback ledger write. A moved owner, inactive or wrong
run, idle resident, or resident executing another manual run refuses delivery.
The local transport is deliberately unsupported on Windows.

That active-attempt-only restriction remains deliberate for manual runs. A
workflow cancellation is instead a cursor-aware run decision. `RUNNABLE` or
`CLAIMED` work becomes `CANCELLED` without authored dispatch. An exact live
`STARTED` attempt records the request before delivery. If its deadline has
already passed when the request is recorded or would be delivered, the
deadline wins. The request can be durable without starting signal delivery.
A blocked `ACTIVITY_UNCERTAIN` cursor retains its physical uncertainty
but gains a durable no-continuation fence. The same request replays without a
second transition or signal. Verified completion or failure evidence remains
authoritative, but a non-final completion observed after cancellation cannot
create a successor; unconfirmed termination remains blocked uncertainty.

If cancellation wins while the workflow is waiting for a timer or signal,
both the wait and the run become `CANCELLED`. The JSON result identifies
the wait in `activationKind` (`timer` or `signal`) and reports
`delivery: "not-required"` because no activity needs to be interrupted.
The resident handles the request when running. With no resident, the operator
can cancel the wait under temporary local ownership. If the reply is lost,
retry with the same request ID. A later signal cannot restart the run.

The public run-history surface exposes the verified bounded V8 directory paired
with the V10 ledger only as read-only, non-authoritative discovery data. The
resident submits, claims, and executes exact-revision manual activities
serially and consumes exact manifest-bound workflow activity and timer
continuations created through public `start`; public `signal` consumes only the
current declared signal wait. Public `inspect`, confirmed `recover`, and
evidence-backed `reconcile` understand those workflow runs. Exact-attempt
historical log retrieval is available through `logs`, and explicitly confirmed
exact-run logical output retrieval is available through `output` while
`inspect` stays redacted. The same resident observes exact-revision schedules
and performs latest-only catch-up after a restart. Managed-effect workflow
successors remain unsupported. Use `admission status` for local schedules. Live log
tail, search, and redaction remain absent. The manual bounded
recovery and reconciliation paths have prior real subprocess and relocated-SEA
crash coverage across request, start, destination commit, payload publication,
ledger settlement, and response-delivery boundaries. The manual resident
dispatch and shutdown surface has a complete source, package, and moved-SEA
validation receipt, including exact-revision dispatch, graceful drain tests,
current-revision managed-effect recovery, and service crash/restart with Node
unavailable on `PATH`. Source-process and relocated-SEA matrices also prove
public workflow start, persisted timer restart, current-wait signal delivery,
recovery, reconciliation, offline cancellation, and active
persist-before-signal response-loss behavior. Wharfie remains a single-process
worker rather than a production workflow service. A disposable Ubuntu systemd
proof now covers abrupt reboot, pre-login automatic-start refusal, and
subsequent post-login explicit inspected recovery; multi-host coordination is
still intentionally absent.

On `SIGINT` or `SIGTERM`, the resident stops admitting submissions and new
claims, writes lifecycle `STOPPING`, and waits for admitted command callbacks.
An active attempt receives 30 seconds to finish naturally. After that, a manual
attempt uses its existing cooperative durable-cancellation path; a workflow
attempt receives only physical drain cancellation and becomes durably uncertain
unless it still produces a supported terminal. Generic shutdown is not an
operator cancellation request and deliberately creates no run-level workflow
authority. The worker keeps local ownership until the attempt settles. Only
then does graceful shutdown write `STOPPED` and release ownership. Lifecycle
remains `STARTING` until the
owner-command socket is bound, so durable `READY` means that authenticated
submission, cancellation, and workflow-signal ingress is actually available.
The resident endpoint
accepts the ledger's bounded referenced-payload size; unrelated local-owner
commands keep their smaller request default.

## Package the app

For the shortest local path, omit `targets`: packaging selects the exact host
target and prints a concise result with an actionable next step. Production SEA
packaging currently supports macOS and glibc Linux; Windows target requests are
rejected. On a matching supported host, that step is a copy-pasteable command:

```bash
wharfie app package ./path/to/app
```

The directory holds either `wharfie.app.js` or, for a compiled program, the
data-only [`wharfie.app.json`](native-applications.md). `app manifest`, `app run`
and `ops --dir` accept both. A native application builds only for its host, so
the multi-target and `--self-deployable` options below don't apply to it.

Declare targets when producing artifacts for other machines. Targets use a
complete Node version and one supported platform/architecture pair:

```js
targets: [
  {
    nodeVersion: '24.13.1',
    platform: 'linux',
    architecture: 'x64',
    libc: 'glibc',
  },
],
```

`--target` filters only a matrix declared in the manifest. Combining it with a
targetless manifest is rejected; remove the filter for this-host packaging or
declare every intended cross-target entry explicitly.

```bash
wharfie app package ./path/to/app --target linux-x64 \
  --json --no-pretty > package-receipt.json
```

Packaging creates target-specific Node SEA executables. Target machines do not
need a preinstalled Node runtime, container runtime, or hosted Wharfie service.
Add `--self-deployable` when the operator SEA should carry an authenticated
Linux x64 glibc SEA for the packaged deployment command.

Keep generated files in a dedicated output directory. Both self-deployable
builds exclude that directory from the source snapshot, including a custom
`--output-dir ./build` inside the app. If application source changes between
the two builds, Wharfie stops before publishing the operator executable.

For consistent macOS identity across releases, pass
`--macos-signing-identity <fingerprint>` to `wharfie app package`. Use the
full 40-hex certificate fingerprint from `security find-identity -v -p codesigning`,
not a name, shortened hash or password. Select at least one Darwin target.
The exact matching identity signs `io.wharfie.app.<app-id>`. A missing or
ambiguous identity, a failed signature check or a mismatched artifact record
stops publication. There is no ad-hoc fallback for a pin. Without this option
the signing identifier remains derived from the unsigned executable bytes.
Each attempt signs a private copy of the verified build. A signing or
verification failure leaves the unsigned executable intact for the next attempt.
Keep credentials out of the manifest. Compare `codesign -d -r-` on the old,
new and rollback binaries and test actual access in the intended login session.

By default, success writes a human summary. With `--json`, it writes exactly
one schema-version 1 `wharfie.application.package` JSON receipt. Its
`artifacts` are sorted by exact target and include each content-addressed
artifact ID, target, SHA-256 digest, byte size, local executable path, and
adjacent artifact-record path. The full application revision and artifact
provenance records remain out of command output.

Use `--json --no-pretty` for compact machine output. Bare `--no-pretty` still
implies JSON for compatibility with reset-era callers, but new scripts should
select `--json` explicitly rather than depend on that bridge.

With `--json`, ordinary manifest/build diagnostics and Wharfie-owned
build-tool output go to stderr, leaving redirected stdout as only the receipt.
App code is trusted and not sandboxed; authored code that deliberately writes
directly to file descriptor 1 or leaves stdout-producing work unawaited
violates this command
contract.

For an immediate handoff on the matching Linux/systemd host where packaging
ran, select the exact path from the receipt and run the packaged operator:

```bash
artifact_path="$(
  node -e "
    const fs = require('node:fs');
    const receipt = JSON.parse(fs.readFileSync('package-receipt.json', 'utf8'));
    if (receipt.artifactCount !== 1) throw new Error('expected one artifact');
    process.stdout.write(receipt.artifacts[0].path);
  "
)"
"$artifact_path" wharfie service converge
```

The receipt and absolute paths are local discovery conveniences. They do not
grant artifact or deployment authority and are not portable between machines.
Wharfie still verifies the executable bytes, canonical `.artifact.json`
sidecar, and embedded revision association at the boundaries that consume
them. Repeating an exact package operation may create or reuse the immutable
destination; the receipt deliberately makes no `created` or `reused` claim.
If the existing executable has lost its owner's execute permission, packaging
stops before it publishes anything. Restore it with `chmod 755`, then package
again.

### Prepare package inputs

```bash
wharfie app prepare-inputs [dir] [--out <name>]
wharfie app prepare-inputs --capabilities
```

Checks `wharfie.inputs.json` in `dir` (default: the current directory) and
prints a JSON receipt of the embedded files and npm packages, and of the
helpers that each host must install. With `--out`, it also creates that new
directory in the project, ready for `wharfie app package`. It never replaces a
directory. No app code, package, install script or helper runs.

`--capabilities` prints the builder version, Node version and features that
`requires` can ask for. It doesn't read a project.

```bash
<app> wharfie inputs [--no-pretty]
```

Prints the embedded inputs of a prepared app and checks this host's helpers
without running them. It exits with status 1 if a required helper is missing or
different, or if the app was packaged without prepared inputs. See
[Package files, npm packages and local helpers](package-inputs.md).

### Reset-era migration summary

- Unflagged `app package` output is for humans. Add `--json` anywhere a script
  parses or redirects the package receipt.
- A targetless manifest means the exact current host. `--target` no longer
  invents a cross-target request; declare a target matrix before filtering it.
- Packaged direct activity execution moved from `wharfie run --activity` to
  `wharfie activity run --activity`. Top-level `run` now requires `--name` and
  a declared default durable workflow.
- Replace every legacy packaged execution/service per-store override with one
  canonical absolute `WHARFIE_DATA_ROOT`, use the same value for foreground and
  service commands, and do not expect a legacy layout to be discovered;
  Wharfie performs no automatic split-store migration. Continue to pass the
  separate `--data-root` when reopening a self-deployable cloud journal.

## Try the experimental deployment lifecycle

Build an application with `wharfie app package --self-deployable` to run
these AWS and Hetzner deployment commands through its executable. This remains
an experimental operator surface. v0.0.20 includes `update --drain` and
`deployment rollback` but had [hosted checks only](recipient-preview.md#release-evidence),
with no live AWS or Hetzner checks. Use a new deployment.

```text
<app> wharfie deployment preview --deployment <logical-id> --provider aws --region <region> --allow-ssh-from <ipv4/32>... [--data-root <absolute>] [--json]
<app> wharfie deployment preview --deployment <logical-id> --provider hetzner --location <name> --allow-ssh-from <ipv4/32>... [--data-root <absolute>] [--json]
<app> wharfie deployment apply --deployment <logical-id> --provider aws --region <region> --allow-ssh-from <ipv4/32>... [--data-root <absolute>] [--json]
<app> wharfie deployment apply --deployment <logical-id> --provider hetzner --location <name> --allow-ssh-from <ipv4/32>... [--data-root <absolute>] [--json]
<app> wharfie deployment status --deployment-instance <id> [--data-root <absolute>] [--json]
<next-app> wharfie deployment update --deployment-instance <id> [--data-root <absolute>] [--json] [--drain]
<app> wharfie deployment rollback --deployment-instance <id> [--data-root <absolute>] [--json]
<app> wharfie deployment recover --deployment-instance <id> [--data-root <absolute>] [--json]
<app> wharfie deployment exec --deployment-instance <id> [--data-root <absolute>] [-- <application argv...>]
<app> wharfie deployment coordinator inspect --deployment-instance <id> [--data-root <absolute>] [--json]
<app> wharfie deployment coordinator takeover --deployment-instance <id> [--data-root <absolute>] --inspection-file <local-path> --coordinator-id <stable-id> --request-id <stable-id> --confirm-authority-replacement [--json]
<app> wharfie deployment destroy --deployment-instance <id> --confirm-data-loss <incarnation-id> [--data-root <absolute>] [--json]
```

The command authenticates its embedded revision and Linux deployment SEA,
creates the fixed small single-node systemd-user intent, and applies or
recovers it through durable local authority. Repeat `--allow-ssh-from` for each
operator IPv4 `/32`. AWS preview/apply requires `--region`; Hetzner
preview/apply requires `--location`. Supplying the other provider's selector is
rejected.

Credentials are never CLI arguments. AWS uses the ordinary credential chain;
Hetzner reads `HCLOUD_TOKEN` from the ambient process. Receipts and human
output omit credentials. Use a dedicated Hetzner project for this preview
because its token is project-wide.

**Deployment lock upgrades.** Controllers built from this checkout take two
kernel locks for the entire operation, keyed by the deployment instance ID
across users and data roots in the same host network namespace:

- v2 uses a Linux abstract socket, or loopback TCP port 16384–32767 on
  macOS and Windows, below their default ephemeral ranges.
- v1 still reserves the original loopback TCP port (49152–65535) so that
  v1-only executables are excluded. Those are any built with Wharfie v0.0.18
  or earlier. v0.0.19 is the first release that takes both locks.

Both are released on process exit. If either address is busy, the command
stops. The error names the lock (`current (v2)` or `legacy (v1)`), its address
and a read-only command that lists the holder:

| Controller | TCP port                            | v2 socket                                      |
| ---------- | ----------------------------------- | ---------------------------------------------- |
| Linux      | `sudo ss -tanp 'sport = :<port>'`   | `sudo ss -xap \| grep -F '@wharfie-lock-<id>'` |
| macOS      | `sudo lsof -nP -iTCP:<port>`        | Not used                                       |
| Windows    | `netstat -ano \| findstr ":<port>"` | Not used                                       |

Run it on the controller's host, inside the same container if there is one,
and omit `sudo` if you are already root. The holder has `<port>` as its
local port; ignore connections to that port on
another host. Without `ss`, `/proc/net/unix` still shows whether the v2 socket
is held, but not by which process.

If the holder is a Wharfie command, let it finish. Otherwise wait for the
port to become free or reconfigure the other program. An empty
result means the address may already be free, so retry.

An unrelated program can still block this transition release on the old
ephemeral port. Wharfie does not try to identify the holder or continue
without v1: even a known unrelated listener could exit and let an older
controller start mid-operation. There is no bypass.

A future v2-only controller can run alongside these dual-lock controllers,
**never alongside v1-only ones**. Before dropping the v1 bind, require a
host-wide cutover: drain older commands and retire or fence every v1-only
controller across all accounts, including retained executables used for
recovery and automation. Upgrading the builder or waiting one release does
not establish that condition. Until it can be guaranteed, keep both locks.

Preview authenticates the same embedded desired state but never prepares the
data root, takes the operation lock, generates deployment secrets, or calls a
provider mutation. It performs only AWS identity/describe or Hetzner list
queries and a side-effect-free read of any existing local journal. The
redacted JSON receipt distinguishes referenced infrastructure from the three
managed resource roles and reports the semantic steps apply would evaluate.
It is a point-in-time diagnostic: apply re-plans provider state and persists
its exact generated identities before mutation. AWS reports its exact
account/partition/region scope; Hetzner validates its project-scoped token but
the API does not expose the project identity.

Status is also read-only, but starts from one exact durable deployment journal
instead of desired input. It derives the provider and scope from that journal,
joins it with an exact provider observation and the pinned guest's packaged
`service status`, and reports one current disposition. Status accepts no
`--provider`, `--region`, or `--location`; use the same `--data-root` used for
apply. It creates no missing local state and mutates neither cloud resources
nor the guest. Its authority is bound to the embedded app identity, not to the
outer SEA's current revision, so a newer SEA for the same application can
inspect an older journal-bound deployment.

For a busy guest, see [graceful updates](graceful-updates.md) for
`deployment update --drain` and the recovery commands.
During a pending drain, `deployment coordinator takeover` requires a
guard-capable installed source, including for legacy journals.
`service status --retained-transition` alone is insufficient. If the source
rejects the guard, preserve the journal and follow the
[pending-drain recovery procedure](remote-recovery.md#recover-a-source-killed-during-a-pending-drain).

Invoke `deployment update` through the new SEA. Its authenticated embedded
Linux payload is the only new release authority; provider, placement, machine,
access, mode, and deployment identity remain journal-bound. Invoke
`deployment recover` after interruption. The target SEA resumes a pending
update, while the committed-current SEA can reconverge current and abandon a
failed target before a later update. A third release cannot replace an
unresolved transition. `deployment exec` runs only the committed current
artifact and fails closed if the guest advanced before local settlement. Its
argv may be ordinary application arguments or the artifact's reserved
`wharfie ...` operator namespace; it is not a remote shell.
It relays confirmed exit statuses 0–254. SSH also uses 255 for transport
failure, so even a genuine application exit 255 is treated as unconfirmed:
the controller exits 1 and withholds partial output. Inspect the run and
any external effects before retrying a command that may have executed.

`deployment rollback` selects the one prior release retained by a settled
deployment. It verifies that release on the pinned guest without a local copy
of the previous executable. After `deployment update --drain`, rollback
automatically hands admission and schedule progress back to the retained
revision. Use `deployment recover` for a pending rollback.
Repeating rollback after success verifies the same release until the next
update settles. See [remote recovery](remote-recovery.md#roll-back-a-settled-deployment).

Destroy authenticates only the embedded app identity and uses the exact
deployment instance plus durable local authority without decoding the large
embedded Linux payload. The journal supplies the provider and the AWS region
or Hetzner location selected by apply. Destroy therefore accepts no provider,
region, or location selector; pass the same `--data-root` used for apply if the
default stable root is not being used.

This experimental slice assumes provider networking already exists. AWS needs
one available default VPC with a usable default subnet that assigns public IPv4
addresses, has address and instance-type capacity, and has working internet
route, gateway, and network-ACL evidence. Hetzner uses its public network in
the selected location; Wharfie does not create a private network.

### Confirm cloud data loss

**Destroy permanently deletes the node's root disk, including application
data, workflow history and control state.** It does not back up data or
retain a separate application volume. If you need the data, keep the node
and the controller journal. The node can continue to incur charges.

Since v0.0.19, destroy treats every root as potentially nonempty, even
after an interrupted apply. It refuses to start without confirmation. Get
`journal.incarnationId` from `deployment status --json` or the local refusal
message if the guest is unavailable. Check the deployment, then pass that
value to `--confirm-data-loss`. The `--deployment-instance` ID identifies a
placement; it cannot confirm deletion of a specific host. Older binaries
such as v0.0.17 lack this guard.

Wharfie records the purge decision before provider mutation. Keep the same
controller data root. Repeat the confirmed command after interruption, or
use `deployment recover` once the decision is recorded. A legacy `destroying`
journal without that decision requires the confirmed command. A completed
destroy needs no further confirmation.

AWS removes the owned EC2 instance, its encrypted root EBS volume (including
an owned root left behind by termination) and security group. Hetzner removes
the server with its disk, Primary IPv4 and firewall. Confirmation never
overrides ownership checks or authorizes cleanup of other disks or external
network resources. Resolve conflicting ownership or unsafe attachments before
retrying. Verify absence independently in the provider account.

Packaged `deployment inspect` and `deployment reconcile` are not exposed yet.
For a crashed cloud resident, use the [remote recovery procedure](remote-recovery.md).
Focused automated tests cover both provider coordinators. On earlier builds, AWS
completed a live packaged apply/activate/adopt/restart/destroy slice with
independently verified cleanup in `us-east-2` on 2026-07-29. Hetzner completed
the equivalent live slice in `fsn1`, including second-process adoption without
replacement and independently verified cleanup.

## Manifest and packaging limits

The v4 manifest exposes the bounded plain-data workflow and calendar schedule
definitions above. Its public start and operator commands handle activity,
persisted timer, and current-wait signal continuations, while the exact-revision
resident admits due scheduled workflow runs. Branches, an early-signal inbox,
managed-effect workflow successors, per-schedule pause, arbitrary
packaging assets, signing credentials, and other build secrets remain
unsupported.
External activity packages must be pinned as exact descriptors such as
`externalPackages: [{ name: 'sharp', version: '0.34.4' }]`; ranges, tags, URLs,
and ambient dependency resolution are not accepted. Multiple entries must use
lowercase npm registry names, be unique, and be sorted by name.

Wharfie resolves those packages from the application's npm v3 lockfile, not
from its ambient `node_modules`. Each external must be a root production or
optional dependency. Wharfie checks the requested roots and their dependencies
without resolving unrelated root declarations, including development tools.
The entire lockfile still contributes to the application revision.

Dependencies must ship usable bytes for the target: packaging does not run
package lifecycle scripts or create `bin` links. Private registries, workspace
lockfile selection, and musl Linux are unsupported. See
[application structure](application-structure.md) for a manifest example.

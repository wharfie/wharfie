# Wharfie Application Structure Guide

Use the [v0.0.20 builder](installation.md). The older v0.0.17 preview
rejects `mcp`, `webhooks`, `workloads`, `uncertainty`, `timeoutMs`, `timeZone`,
`runAtLogin` and `overlap: 'coalesce'` in a manifest, and doesn't provide
`runtime.helpers`.

For Rust, start with the [Rust SDK](rust-applications.md). For other compiled
programs or mixed applications, see [native applications](native-applications.md).

A TypeScript or JavaScript application is an ordinary CLI plus a small
`wharfie.app.js` manifest. Wharfie does not impose a generated project tree.
Inside an ESM npm project where `@wharfie/wharfie` is installed, the smallest
application-specific surface is two files:

```text
my-app/
├── hello.js
└── wharfie.app.js
```

`hello.js` is ordinary application code:

```js
export function main(argv = process.argv) {
  process.stdout.write(`Hello, ${argv[2] || 'world'}!\n`);
}
```

The manifest points at that developer-owned CLI:

```js
import { defineApp } from '@wharfie/wharfie/app';

export default defineApp({
  id: 'hello-world',
  main: './hello.js',
});
```

`defineApp()` expands only the mechanical v4 fields. No second Wharfie-only
entrypoint, target matrix, activity, workflow, or schedule is required.

The compact form follows explicit conventions instead of inventing hidden
behavior:

- `main` is the module path and that module exports `main` for ordinary argv;
- optional `durable: '<workflow-id>'` selects the default workflow and uses the
  conventional `toDurableInput` export from the same CLI module;
- optional `activityModule` supplies a fallback module path for activities that
  omit `path`; every activity may still override `path`, and an omitted
  `export` defaults to the activity ID only when that ID is a valid JavaScript
  export name;
- shorthand activity entries use only `path`, `export`, `uncertainty`, and
  `externalPackages`; `defineApp()` expands them into the full Node entrypoint
  shape; and
- `workflows`, `schedules`, `webhooks`, `mcp`, and `targets` keep the same strict data contracts as
  the expanded manifest. `activityModule` requires a nonempty `activities` map,
  but it remains valid when every declared activity supplies its own `path`.

Omitting `targets` means the package command selects this exact compatible
host. `--target` filters only an explicitly declared target matrix; it does not
turn a targetless manifest into a cross-build request.

## Expanded application

When work needs to be durable, the same manifest can name activities,
workflows, schedules, and package targets:

```js
export default {
  schemaVersion: 4,
  app: { id: 'my-app' },
  cli: {
    entrypoint: {
      kind: 'node',
      path: './src/cli.js',
      export: 'main',
    },
    durable: {
      workflow: 'scheduled-sync',
      export: 'toDurableInput',
    },
  },
  activities: {
    sync: {
      entrypoint: {
        kind: 'node',
        path: './src/activities/sync.js',
        export: 'sync',
      },
    },
  },
  workflows: {
    'scheduled-sync': {
      steps: [
        {
          id: 'sync',
          kind: 'activity',
          activity: 'sync',
          input: { kind: 'workflow-input' },
        },
      ],
    },
  },
  schedules: {
    hourly: {
      cron: '0 * * * *',
      workflow: 'scheduled-sync',
      input: { source: 'hourly' },
      missed: 'latest',
      overlap: 'allow',
    },
  },
  targets: [
    {
      nodeVersion: '24.13.1',
      platform: 'linux',
      architecture: 'x64',
      libc: 'glibc',
    },
  ],
};
```

`schemaVersion`, `app`, and `cli` are required in the expanded v4 object;
the compact `defineApp({ id, main })` form supplies them mechanically.
`activities`, `workflows`, `schedules`, `webhooks`, `mcp`, `workloads`, and
`targets` are optional. Every declared map and the packaging target list must
be nonempty.
All entrypoints currently use
`{ kind: 'node', path, export }`; both `path` and the named `export` are
required.

`cli.durable` is optional. When present, it names one workflow from the same
manifest and one adapter export from the CLI entrypoint module. The adapter
receives a frozen, application-owned argument list—not Node argv—and returns
the JSON value used as workflow input:

```js
import path from 'node:path';

function parseInput(args) {
  if (args.length !== 1 || !args[0]) {
    throw new TypeError('Usage: my-app <source>');
  }
  return { source: path.resolve(args[0]) };
}

export function toDurableInput(args) {
  return parseInput(args);
}

export async function main(argv = process.argv) {
  const input = parseInput(argv.slice(2));
  // Run the ordinary local behavior with input.
}
```

Keep this projection pure: validate and translate arguments, but do not perform
the work or mutate external state. Sharing its parser with the ordinary CLI
keeps local and durable input semantics aligned.

Logical IDs match `^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$` and contain at most 63
ASCII bytes. Wharfie reserves the activity ID `wharfie-effect-successor` for
managed effects. The compiler rejects aliases and unknown fields instead of
normalizing them. The v4 schema has no `ActorSystem`, `functions`,
`capabilities`, application `resources`, or public packaging/signing section.

A workflow is plain revision-bound data: one to 64 uniquely named ordered
`activity`, `timer`, or `signal` steps. An activity names a declared activity
and selects its entire input from `{ kind: 'workflow-input' }`, a JSON
`literal`, or the output of one named earlier step. Step and input `kind`
values must be strings. Timer `delayMs` and optional activity `timeoutMs`
are integer milliseconds from 1 through 2⁵² inclusive. A signal's name is
its step ID. Branches, executable deciders, loops, parallel steps, and
early-signal buffering are not part of this contract.

The complete `workflows` map is limited to 1 MiB of UTF-8 JSON. Each literal
must also fit in a 960 KiB activity request, including the compact JSON
envelope `{"input":<literal>,"callerMetadata":{}}`.
Caller metadata supplied at run time shares that budget.

The source `wharfie ops start --dir ./path/to/app -- <application-args>` and
packaged `<app> wharfie start -- <application-args>` commands use
`cli.durable` to select the workflow and project ordinary arguments into its
input. `--` ends operator option parsing. A new idempotency key is generated
when none is supplied and is included in the start receipt; provide
`--idempotency-key <stable-key>` when the same logical admission must be
retried after a lost response. Experts can bypass the adapter with
`--workflow <workflow-id> --input <json>`; those controls cannot be combined
with application arguments.

Both forms persist the complete finite activity/timer/signal plan and
atomically materialize its first activation. Starting work does not start or
daemonize the resident: run `wharfie ops worker --dir ./path/to/app` or
`<app> wharfie worker` separately. The exact-revision resident executes
activity steps and fires due timers as framework work; there is no public
timer-fire command. Deliver a signal with source
`wharfie ops signal --run-id <run-id> --signal <signal-step-id> --delivery-id <stable-delivery-id> --payload <json>`
or packaged `<app> wharfie signal ...`. A signal is accepted only for the
current declared wait. Exact accepted and rejected deliveries replay under the
same stable delivery ID; early, unexpected, and late deliveries are durably
classified as `early-signal`, `unexpected-signal`, or `late-signal` rather than
buffered in an early-signal inbox. Exact-run schema-v8 inspection, confirmed
recovery, and evidence-backed reconciliation are workflow-aware and redact
signal payloads and internal references. Run-level workflow cancellation
terminalizes unstarted work, persists before exact active-attempt delivery,
and fences uncertain work against continuation.

A schedule is also plain revision-bound data. It names one workflow from the
same manifest, supplies static JSON input, and uses a canonical five-field
cron expression. The missed-run policy selects only the latest due time.
With `overlap: 'allow'`, each observation can queue another run:

```js
{
  cron: '0 * * * *',
  workflow: 'scheduled-sync',
  input: { source: 'hourly' },
  missed: 'latest',
  overlap: 'allow',
}
```

Each cron field is only `*` or a strictly ascending comma-separated numeric
set. Ranges, steps, names, macros, seconds, inline zones and Sunday alias `7` are
not accepted. A manifest may declare at most 128 schedules in 1 MiB, each
static input is limited to 256 KiB, and the resident fails closed instead of
partially evaluating a catch-up window longer than 527,040 minutes (366 days).

For work that can run longer than its period, set `overlap: 'coalesce'`.
Wharfie keeps one outstanding run per schedule. While it is queued, executing,
waiting or blocked, later minutes form a single pending window. Once it settles,
the worker admits the newest due minute and records the count and first and last
times of the skipped slots. A blocked run needs reconciliation or retirement.
Other schedules remain eligible. A long physical attempt still delays them;
size the attempt budget to meet their latency requirements. To start this work
on demand and share its run with the calendar, use [`run-now`](run-now.md).

The exact-revision resident observes schedules concurrently with its serial
physical execution loop. A due occurrence advances its durable cursor and
creates its ordinary workflow run in one owner- and activation-fenced
transaction. Restart resumes the retained cursor and performs latest-only
catch-up. Use [local admission controls](cli-reference.md#pause-drain-and-switch-revisions)
to pause all new work and transfer calendars to another revision. Direct activity
schedules and dynamic inputs are unsupported.

### Choose a calendar and login behavior

Omit `timeZone` for UTC. For a wall-clock schedule, pin a name from the
target runtime's `Intl.supportedValuesOf('timeZone')` or `UTC`. The resident
never infers the zone from `TZ` or the current machine settings. For example,
this schedule runs at 08:30 in New York and requests one refresh at login:

```js
{
  cron: '30 8 * * *',
  timeZone: 'America/New_York',
  workflow: 'scheduled-sync',
  input: { source: 'morning' },
  missed: 'latest',
  overlap: 'coalesce',
  runAtLogin: true,
}
```

The earlier instant wins when a civil minute repeats. Missing minutes run
at the first valid instant after the gap; coincident matches form one slot.
Stored times and calendar occurrence IDs still use UTC. Changing the zone
or login policy requires a reviewed reset at handoff.

`waitForFullWake` is exclusive to the [Rust resident](rust-operations.md).
Node-hosted manifests must omit it.

`runAtLogin: true` requires `overlap: 'coalesce'` and a macOS GUI resident.
Omit it for calendar-only work. On the first eligible observation in that
login, a due slot counts as the login refresh. Otherwise the worker admits
one separate run. A pause or unresolved previous run defers the decision.
The ledger records the login with the workflow, so replacing the worker or
updating the app in the same session does not synthesize another login.
The worker refuses an unverifiable GUI session. A foreground command never
consumes a login. See [ADR 0048](../architecture/decisions/0048-calendar-and-login-observation.md).

A `webhooks` entry exposes `POST /hooks/<id>` to start one declared workflow
with the JSON body as input. The resident serves only explicitly enabled routes.
See [Start a workflow with a webhook](./workflow-webhooks.md) for authentication,
HTTPS, and retry semantics.

`mcp.tools` selects which activities and workflows a local Model Context
Protocol client can call. The tool names, descriptions, input schemas and
targets are part of the application revision. See
[Serve local MCP tools](cli-reference.md#serve-local-mcp-tools) for a runnable example.

A `workloads` entry names a schedule, workflow or activity whose results should
stay fresh. See [Report whether an application's work is current](./workload-health.md).

The schema does not accept application- or activity-level `resources`; those
are unknown fields. A property named `resources` inside caller metadata remains
ordinary cloned JSON and does not request injection. Managed effects are a
separate finite API on `runtime.effects`; the first public request is
`application-state` / `put-if-absent` with the exact replay properties
`['idempotent', 'transactional']`. Durable `ops run` hosts fulfill it, while an
ephemeral `invokeActivity` request rejects catchably with
`effect-handler-unavailable`. After confirmed runner loss, the shared source/SEA
operator can recover one retained built-in `STARTED` request only through its
read-only permanent LMDB receipt; it never invokes the adapter or application
source again.

An `application-state` key and every string and property name in its value must
be well-formed Unicode. A request with an unpaired UTF-16 surrogate rejects
catchably before Wharfie records an effect or writes a value; paired surrogates
such as emoji are valid. Earlier releases accepted that text, but LMDB replaced
it, so the stored record no longer matches its digest. Wharfie leaves such a
record unchanged and reports it as corrupt. It cannot recover the original
value, and later writes to that key keep failing. Use a new key, or restore a
[backup](./backup-restore.md) made before the write.

An activity may pin target-specific dependencies with exact published versions:

```js
externalPackages: [{ name: 'sharp', version: '0.34.4' }],
```

External package entries use lowercase npm registry names and must be unique
and sorted by name. If an activity declares `externalPackages` or the app's
`package.json` lists dependencies (including dev, optional or peer dependencies),
put a version 3 `package-lock.json` in the app directory. A parent workspace's
lock does not describe the app as its root. Dependency-free apps can omit both
files.

Wharfie seals the complete module graph into the application revision. Static
imports and exports plus `import('literal')` and `require('literal')` are
supported. Runtime-computed specifiers, native `require` aliases,
`require.resolve`, `module.require`, `import.meta.resolve`, and `createRequire`
are rejected because they could load host files that are absent from the
portable artifact. This is a portability rule, not a hostile-code sandbox.

Activity exports use `(input, runtime)`, rather than the former `(event,
context)` convention. `runtime.caller.metadata` carries caller-supplied JSON
metadata separately from `input`, while `runtime.invocation` supplies immutable
revision, run, invocation, attempt, and fencing identities. Activity Protocol
v1 deliberately provides no injected resource handles; host-mediated effects
remain available only through the closed `runtime.effects` contract.

### Fence new writers after an uncertain attempt

To enable exclusion, declare `uncertainty` on every activity. In shorthand:

```js
activities: {
  ingest: { uncertainty: { writerGroup: 'pages' } },
  compact: { uncertainty: { writerGroup: 'pages' } },
  inspect: { uncertainty: 'read-only' },
}
```

Put all activities that can write to the same destination in the same
group. Use `read-only` only if module initialization, the activity and its
descendants cannot change external state. These are trusted declarations.
Omit the field everywhere to keep the existing scheduling behavior.

The serial local resident leaves conflicting runs queued without an attempt.
An offline durable activity run refuses the conflicting write. A fresh
read-only run can still acquire the application lock and check the
destination. It does not resolve the original uncertainty. An unknown
revision fences every writer. Check effects under exclusion, then use
[verified reconciliation or retirement](cli-reference.md#retire-an-unknown-workflow-outcome).
Keep application-level locks for direct CLI calls and other writers.

### Run a supervised local helper

Prepared Node activities on macOS and Linux can use `runtime.helpers` to run
one trusted, non-daemonizing program at a time. For example, a packaged app
with a private `read-page` CLI entry point can call itself:

```js
if (!runtime.helpers) throw new Error('A prepared worker is required.');
const text = await runtime.helpers.run({
  executable: process.execPath,
  args: ['read-page', 'next'],
  env: { PATH: '' },
  timeoutMs: 10_000,
});
const page = JSON.parse(text);
```

In a source worker `process.execPath` names Node, not a packaged app. Select
the absolute executable and argument layout in trusted application code. To
have Wharfie check a separately installed program before each run,
[declare it as a helper](package-inputs.md#provide-helpers-on-each-host).
Await each call. Supply an explicit string environment, with single-line
values, and a positive integer timeout of at most 2,147,483,647 ms. The
request allows 256 arguments and 64 KiB of program, argument and environment
data. Use application-specific environment names: the system shell can reject
read-only variables such as `UID` or adjust special variables such as `SHLVL`.

The working directory is private attempt scratch. The child has no
stdin, inherits no application secrets by default, and receives literal
arguments. Only a zero exit returns stdout (up to 512 KiB, decoded as UTF-8).
Other outcomes reject with a bounded reason. Stderr is discarded. Neither
stream is written to the transcript unless the activity explicitly logs or
returns it.

Wharfie supervises only programs launched through this API that keep all
descendants in the same process group. The helper timeout is independent of
the [workflow step budget](cli-reference.md#limit-one-workflow-activity).
An interrupted helper can already have made external writes. Check the
destination under exclusion before deciding what may run next. A helper does
not supply a managed-effect receipt or retry permission.

A program can also be the whole activity, with its own logs, result and
cancellation. See the [native activity protocol](native-activity-protocol.md).

### Build and run

Use `wharfie app manifest ./path/to/app` to inspect the compiled manifest,
`wharfie app run sync --dir ./path/to/app` to invoke an activity locally, and
`wharfie app package ./path/to/app` to create a portable executable. Packaging
prints a human handoff by default; automation requests the stable package
receipt with `--json` and compact JSON with `--json --no-pretty`.

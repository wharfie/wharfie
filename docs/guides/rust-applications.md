# Write an application in Rust

The Rust SDK in [`sdk/rust`](../../sdk/rust) turns one ordinary program into a
Wharfie application. The program is the CLI, it maps CLI arguments to workflow
input, and it runs the workflow's activities. You write no JavaScript.

Cargo fetches the SDK from the `v0.0.20` Git tag, so your project doesn't need
a checkout of Wharfie. The crates aren't on crates.io.
Build on the target platform: macOS on Apple silicon or glibc Linux on x64
or arm64. Use Rust 1.100.1, the version CI tests. The crates use the 2024
edition and don't declare support for an older compiler.

For the Node-free host, see [settings and tools](rust/settings.md),
[schedules and webhooks](rust/triggers.md), [MCP](rust/mcp.md),
[health checks](rust/health.md) and [upgrades](rust/upgrade.md).

## Choose a host

- **[Build and run without Node](#run-it-without-node).** For an all-Rust app,
  link `wharfie-resident`. Cargo builds one executable containing your program,
  the workflow engine, SQLite, time zone data and TLS. You need Rust and a
  C toolchain for the build.
  Neither the build nor the resulting executable uses Node or npm.
- **Package with Node.** This is the default for `wharfie app package`. The
  [native application builder](native-applications.md) bundles it with Node
  in one executable. The recipient needs neither Node nor Cargo installed.
  Choose this path to mix Rust and JS/TS activities. Native
  packaging doesn't support `--self-deployable`.

Both hosts are supported. They use `wharfie-app`, the same workflow steps and
[Activity Protocol v1](native-activity-protocol.md). Choose before you start
durable work: each host has its own store and recovery commands. Use separate
data roots. You can't resume a run on the other host.

A third way is a draft: the [portable handler](../../sdk/rust/examples/portable/README.md)
lets a separate engine run your program. No release can package one yet.

## Write the program

Create a Cargo binary project. In `Cargo.toml`, pin both Wharfie crates to
the same Git tag and add Serde for your own types:

```toml
[dependencies]
serde = { version = "1", features = ["derive"] }
wharfie-app = { git = "https://github.com/wharfie/wharfie.git", tag = "v0.0.20" }
wharfie-resident = { git = "https://github.com/wharfie/wharfie.git", tag = "v0.0.20" }
```

This guide can be ahead of the tag. To try a feature **not in v0.0.20**,
replace `tag = "v0.0.20"` on both lines with `rev = "FULL_COMMIT_SHA"`,
using the same commit containing the feature for both crates.

To change the SDK itself, use a local checkout and replace just the two
Wharfie lines:

```toml
wharfie-app = { path = "/path/to/wharfie/sdk/rust" }
wharfie-resident = { path = "/path/to/wharfie/sdk/rust/resident" }
```

In `src/main.rs`, register a CLI, an argument mapper and an activity:

```rust
use std::process::ExitCode;

use serde::{Deserialize, Serialize};
use wharfie_app::{ActivityError, App, Context, LogLevel};

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Input {
    words: Vec<String>,
}

fn count(input: Input, ctx: &Context) -> Result<usize, ActivityError> {
    ctx.checkpoint()?;
    ctx.log(LogLevel::Info, "Counting", ())?;
    Ok(input.words.len())
}

fn main() -> ExitCode {
    let app = App::new()
        .cli(|args| println!("{}", args.len()))
        .mapper(|args| {
            let words = args.into_iter().map(|word| word.into_string());
            let words = words.collect::<Result<_, _>>();
            words
                .map(|words| Input { words })
                .map_err(|_| ActivityError::new("invalid-arguments", "Expected UTF-8."))
        })
        .activity("count", count);
    wharfie_resident::run(app, include_str!("app.json"))
}
```

Save this manifest beside it as `src/app.json`. The program is its own
entrypoint, so you can omit `target` and `entrypoint`. Register exactly the
declared activities.

```json
{
  "kind": "wharfie.native-app",
  "schemaVersion": 1,
  "app": { "id": "count-words" },
  "cli": { "durable": { "workflow": "words" } },
  "activities": { "count": { "uncertainty": "read-only" } },
  "workflows": {
    "words": {
      "steps": [
        {
          "kind": "activity",
          "id": "total",
          "activity": "count",
          "input": { "kind": "workflow-input" }
        }
      ]
    }
  }
}
```

```sh
cargo run --release -- one two
export WHARFIE_DATA_ROOT="$(mktemp -d)"
cargo run --release -- wharfie run --name example -- one two
cargo run --release -- wharfie run --name example --result-only -- one two
cargo run --release -- wharfie inspect --name example
```

The CLI prints `2`. The durable run prints a JSON summary with `"output":2`.
Repeating it with `--result-only` prints just the recorded `2` without
running the activity again. `inspect` shows one completed activity and omits
its result. Copy the executable from `target/release` to run it elsewhere on
the same target.

For the Node builder, use `app.run()` as the final expression instead, omit
`wharfie-resident`, and supply the target and entrypoints in an external
[package manifest](native-applications.md).

- **`cli`** gets the arguments after the program name, unchanged. Parse them
  with any library, but check whether it expects the program name first, as
  clap's `parse_from` does. It owns stdio, the working directory and the exit
  status.
- **`mapper`** gets the same arguments and returns the workflow's input. Make
  paths absolute here, because activities run in another directory. An error
  prints its message on stderr and starts nothing.
- **`activity`** registers a handler under its ID in the manifest, which must be
  lowercase words joined by hyphens. Its input and result are your own Serde
  types.

Register only what a program needs. A program that only runs activities has no
`cli` or `mapper`. To read the whole API at the version you depend on, run
`cargo doc --open --no-deps -p wharfie-app -p wharfie-resident` in your project.

### Keep a lookup out of the execution ledger

The Node-free resident allows durable execution by default. For a transient
lookup, declare `"lookup": { "durable": false }` under `activities` in the
embedded manifest.

An [immediate MCP tool](rust/mcp.md#serve-local-mcp-tools) can still call `lookup`.
The resident rejects workflow steps that reference it when validating the
manifest. It refuses both `wharfie run --activity lookup` and `wharfie submit
--activity lookup` before opening the ledger or recording a name or input.
Omit `durable` or set it to `true` to allow both paths.

This is a retention policy for new requests to that activity ID. It doesn't
erase earlier history, control the handler's own writes or restrict what an
operator can do. Command-line arguments can still appear in shell history.

## Set defaults for your app

[Choose a default data root and customize operator arguments](rust/settings.md#set-defaults-for-your-app).

## Write application state

The Node-free resident can commit a value once per key in the application's
local store. For example, register this handler with
`.activity_with_effects("reserve", reserve)` and declare `reserve` in the
manifest:

```rust
fn reserve(key: String, ctx: &Context) -> Result<bool, ActivityError> {
    let decision = ctx.effects()
        .application_state_put_if_absent("reserve-key", &key, true)?;
    Ok(decision.inserted)
}
```

Invoke it directly with `wharfie run --name first --activity reserve --input
'"order-42"'`. The first insertion returns `true`. Replaying `first` returns
the same decision. A different run trying the same key gets `false`. This is
a managed write; a later handler failure or cancellation does not undo it.
If cancellation reaches the resident before it starts the write, the SDK
can report cancellation without a write taking place.

Choose a distinct effect ID per call. Each direct attempt allows 16 writes.
Keys and effect IDs are 1–512 UTF-8 bytes; `{key, value}` must fit in 256 KiB
of JSON. Logs, write requests and replies share an 8 MiB budget. The SDK
refuses a write with `effect-limit` if the request would take the total
above 7 MiB, reserving 1 MiB for the reply. After the reply arrives, only
its actual size counts. The terminal frame has its own 1 MiB budget.

Workflow steps, ordinary `.activity` handlers and the Node package
host return `effect-handler-unavailable` on a managed-write request.
`ctx.effects().is_available()` reports support for the current attempt.
For recovery see [settle unknown outcomes](rust-operations.md#protect-writers-and-settle-unknown-outcomes).
Writes through your own database or HTTP client are outside this guarantee.

## Start a workflow on a schedule or webhook

Add these top-level fields to the `count-words` manifest before building:

```json
{
  "schedules": {
    "morning": {
      "cron": "30 8 * * 1,2,3,4,5",
      "timeZone": "Europe/Berlin",
      "workflow": "words",
      "input": { "words": ["daily", "check"] },
      "missed": "latest",
      "overlap": "coalesce"
    }
  },
  "webhooks": { "count": { "workflow": "words" } }
}
```

See [schedules and webhooks](rust/triggers.md) for login and wake policies,
delivery IDs, credentials and recovery.

## Queue a job from Rust

With `wharfie_resident::run`, your ordinary CLI can submit work without
starting another process. For example, register `refresh-page` with
`.activity(...)` and declare `"refresh-page": {"uncertainty": "read-only"}`
in `activities`. Declare an uncertainty policy on every other activity too.

```rust
use wharfie_resident::{Job, Jobs};

fn watch(first_due_ms: u64) -> Result<String, Box<dyn std::error::Error>> {
    let jobs = Jobs::open()?;
    let refresh = Job::new("refresh-page", serde_json::json!({"page": 42}))
        .at(first_due_ms)
        .every(86_400_000)
        .retry(4, 120_000);
    Ok(jobs.put("page:42", refresh)?.id)
}
```

`Jobs::open()` uses `WHARFIE_DATA_ROOT` or your
[app's default](rust/settings.md#set-defaults-for-your-app). In a durable **writer-group**
activity, use `Jobs::for_activity(ctx)?` before changing directory. Each
operation checks the live attempt fence, cancellation and deadline. A
committed job survives a subsequent failure of its producer. Mapping,
supervised immediate MCP activities and read-only activities cannot submit jobs.

- `put` binds an app-wide key (1–512 UTF-8 bytes) to the exact revision,
  activity, normalized JSON input and schedule. Repeat it to read current
  progress; changing the definition fails. `jobs.get("page:42")?` looks up
  the same status. `jobs.remove("page:42")?` stops future work and requests
  cancellation of any active attempt. In the CLI, both return `None` for an
  unknown key or a missing store without creating one. An activity needs an
  existing store to verify its fence. History and key bindings survive removal,
  so `put` fails for a removed key.
- `jobs.replace("page:42", generation, job)?` starts a removed key over, with
  the same definition or another one. Pass the `generation` from the removed
  job's status. The new one gets the next generation, its own `id` and its own
  run names. If you lose the reply, repeat the call: it returns the same
  successor. It fails while an attempt of the removed job is still running or
  `UNCERTAIN`.
- The default is one execution as soon as a worker or service is available.
  `at` takes an absolute Unix time in milliseconds. `every` waits that many
  milliseconds after a completed or definitively failed occurrence, including
  its retries. Missed intervals do not build up.
- `retry` sets the total attempts per occurrence (2–32) and fixed backoff
  after failure or interruption. Both backoff and interval must be positive
  and at most 2⁵² ms. Only explicitly read-only activities and writers
  marked `repeatable` may repeat. Neither may have managed writes.
- `timeout` limits each attempt to that many milliseconds (at most 2⁵²),
  counted from the moment a worker claims it. Time in the queue is free, and
  every retry gets the whole limit again. It works like `timeoutMs` of a
  workflow step: call `ctx.checkpoint()?` or watch the deadline to return a
  verified cooperative `deadline-exceeded` failure (`FAILED`), with any
  started managed writes settled. If the attempt ends with a managed-write
  reply still pending or unconfirmed—or if the handler ignores the deadline for 5 more
  seconds and is killed or ends without a verified terminal—the attempt becomes
  `UNCERTAIN` instead (already-committed managed writes stay `COMPLETED`). A
  timeout never repeats anything by itself. Without `timeout` an attempt has no
  deadline.
- After an [upgrade](rust/upgrade.md#upgrade-or-roll-back), an idle
  recurring read continues if the new revision still allows the same direct,
  read-only activity without managed writes. The new handler gets the old
  input, so keep accepting it. `put` with the same definition returns the
  progress so far. A repeatable writer's permission applies only to its
  revision. Remove the job before upgrading and use `replace` afterwards.

See [operate runtime jobs](rust-operations.md#operate-runtime-jobs) for
interruption, removal and upgrade behavior.

### Restrict standalone execution and repeat interrupted steps

Set `"direct": false` on a durable activity to allow it only as a workflow
step. Direct `run`, `submit`, jobs and immediate MCP activity tools cannot
start it. A workflow tool can still start the containing workflow. Omit
`direct` to keep standalone execution available. Do not combine the option
with `"durable": false`.

Use `"uncertainty": {"writerGroup": "catalog", "repeatable": true}` only
when repeating a partial or completed write is safe, for example replacing a
page with the same content. A group alone only prevents overlapping writers;
it does not make an append safe to repeat.

To retry a workflow step whose outcome is unknown, add
`"retryInterrupted": {"attempts": 3, "backoffMs": 300}` to that step.
This permits up to three attempts **including the first**. The limits are
2–32 attempts and 1–2⁵² ms. A worker or service must be running to retry.
The interrupted writer holds its group through the backoff and until the
previous attempt stops. Each retry has a new attempt ID and fence. A known
step failure is final; a job's `retry` also covers known failures.

An eligible `retryInterrupted` step can repeat on a running worker (including
after a normal takeover) even while admission is paused, unless deferred by an
opted-in schedule's
[`waitForFullWake`](rust/triggers.md#wait-for-full-wake-on-macos) gate;
[`--recovery-only`](rust-operations.md#recover-a-stopped-coordinator) fences a
crashed coordinator without launching retries. Cancellation or exhaustion
leaves an unknown outcome for reconciliation, with the group held. A coalesced
schedule waits for the run to settle. Once an actual workflow retry records a
`Retried` event, executables up to v0.0.19 can't decode that store even after
the run completes; back up before switching and see
[stores from earlier builds](rust/upgrade.md#stores-from-earlier-builds).
See the [write-then-verify example](../../sdk/rust/apps/src/bin/repeatable/wharfie.app.json).

## Declare activity settings

[Pass named environment variables to activities](rust/settings.md#declare-activity-settings).

## Run a pinned external tool

[Declare tool sources and run the pinned binary](rust/settings.md#run-a-pinned-external-tool).

## Handle interruptions

An attempt can be cancelled or reach its deadline while your handler runs.
Handlers are synchronous and nothing stops them from inside, so call
`ctx.checkpoint()?` before work and between bounded pieces of it. It never
waits. Use `ctx.interruption()` to see the reason.

Set `timeoutMs` on an activity step to limit the attempt from the moment it
is claimed. Without it, a Node-free activity has no execution deadline.
Direct activities can be cancelled but have no step timeout.

Once the SDK observes an interruption it reports it instead of the handler's
return value. If it was already interrupted at the start, the handler doesn't
run. Aim to return within 250 ms for either host. The Node-free resident allows
five seconds before forcing the group to stop. Without a verified outcome,
the attempt stays [uncertain](rust-operations.md#cancel-a-run).

`Context` stays on the handler's thread. If you start other threads or an async
runtime, check from that thread and pass the news on yourself.

`ctx.invocation()` has the revision, run, invocation, attempt and deadline.

## Use an idempotency key in another system

The invocation ID stays the same if the host starts another attempt, but it is
unique only within its run. **Every direct invocation is called `manual`.** As
a key on its own, it would make a payment service treat your second run as a
repeat of the first. Combine it with the run ID, using `serde_json = "1"`:

```rust
use wharfie_app::Invocation;

fn external_key(environment: &str, id: &Invocation) -> String {
    let scope = ["count-words", environment];
    serde_json::json!([scope, id.revision_id, id.run_id, id.invocation_id]).to_string()
}
```

| Compared with an earlier call                      | Key       |
| -------------------------------------------------- | --------- |
| Another attempt at the same invocation             | Same      |
| Another direct run, although both are `manual`     | Different |
| Another step of the same workflow run              | Different |
| Another occurrence or retry of a runtime job       | Different |
| Another immediate MCP call                         | Different |
| The same run name and program in another data root | Same      |

- **Scope.** A run ID comes from the application ID and the run name, not from
  the data root. If staging and production run the same program against one
  destination, tell them apart with a [declared setting](rust/settings.md#declare-activity-settings)
  such as `MYAPP_ENVIRONMENT`, and give a replacement worker the same value. On
  the Node host, pass the environment through the input.
- **Revision.** A run keeps its revision, so including it doesn't change the
  key on a retry. It separates builds that use the same run name in different
  data roots.
- **Format.** Keep the JSON array. IDs are opaque, so joining them with a
  separator could make two keys equal. Hash the result if the other system
  limits its length or characters.
- **Attempts.** Leave out the attempt ID and fencing token. They change.

The key names one request to run something. To act once per order however often
it is requested, use the order's own ID. For an unknown writer outcome that
requires reconciliation, look the key up in the other system,
then [settle the run](rust-operations.md#protect-writers-and-settle-unknown-outcomes).

## Know the outcomes

| What happens                                                             | Outcome             |
| ------------------------------------------------------------------------ | ------------------- |
| The handler returns `Ok`                                                 | `completed`         |
| The handler returns `Err`, or the input doesn't match its type           | `failed`            |
| The host cancelled the attempt                                           | `cancelled`         |
| The deadline passed first                                                | `deadline-exceeded` |
| The handler panics, or its result or error can't be sent                 | `protocol-failed`   |
| The program aborts or calls `process::exit`, or the first frame is wrong | No outcome          |

Return `ActivityError` for a failure. The code must be lowercase words joined by
hyphens. The host receives the code, name, message and details, so leave out
secrets.

To return your own error type, convert it in both directions. `?` needs the
second one on `ctx.checkpoint()` and `ctx.log()`:

```rust
enum Error {
    Io(std::io::Error),
    Wharfie(ActivityError),
}

impl From<Error> for ActivityError {
    fn from(error: Error) -> Self {
        match error {
            Error::Io(error) => Self::new("io", error.kind().to_string()),
            Error::Wharfie(error) => error,
        }
    }
}

impl From<ActivityError> for Error {
    fn from(error: ActivityError) -> Self {
        Self::Wharfie(error)
    }
}
```

Add structured data with `error.details.insert("limit".into(), 3.into())`.
Since v0.0.20, `details` is a `Box<Map<String, Value>>` instead of a plain
`Map`. Inserting, reading and the JSON that the host receives are unchanged. If
you assign a whole map, write `error.details = map.into()`. If you take it out,
write `*error.details`. The box keeps the error under 128 bytes. With v0.0.19,
Clippy's `result_large_err` rejects handlers if any dependency enables the
`preserve_order` feature of `serde_json`.

A panic is reported without its message, on stderr too, because the message may
contain application data. Panics need the default `panic = "unwind"`. With
`panic = "abort"` the attempt has no outcome.

**Printing is safe but goes to stderr.** While mapping or running an activity,
the SDK keeps the real stdout for itself. `println!`, C libraries and child
processes write to stderr instead. A host discards an activity's stderr, so use
`ctx.log` for anything you want to keep. Don't print before `run()`: that would
precede the reply, and the host would reject it.

An activity's stdin is also reserved, so your code and child processes read an
empty one. A mapper's stdin isn't, so don't read it there.

## Limits

- Results, errors, logs and mapped input must be JSON that JavaScript can read
  without changing it. NaN, infinities, `-0.0`, duplicate keys and all numbers
  beyond ±(2⁵³ − 1), including floats, are refused. Send them as strings.
- An activity's input has the same limits, but breaking them leaves no outcome.
  Check that an earlier JavaScript step can't return such a number.
- An encoded frame holds at most 1 MiB. Pass larger data as a file path, or
  [check that a result fits](#check-that-a-result-fits).
- The Node-free resident refuses a result, error or log with more than 64 levels
  of nesting. That leaves the attempt uncertain.
- One attempt can log 256 entries and 8 MiB, sharing the byte limit with
  [managed writes](#write-application-state). After that `ctx.log` returns an
  error, and the handler can still finish.
- The Node host doesn't offer `runtime.effects` to native activities.
- Pass per-run data through the input. Activities have a private working
  directory. Only the Node-free resident supports [declared settings](rust/settings.md#declare-activity-settings).
- `main` runs again for each attempt, and a host may also run it without one.
  Before `run()`, do nothing that needs the environment or has side effects.
- A child process inherits `WHARFIE_NATIVE_MODE`. Remove that variable if you
  run your own program's CLI from a handler.

### Check that a result fits

A result that is too large ends the attempt as `protocol-failed` after the work
is done. Since v0.0.20, `ctx.result_fits(&result)` tells you first, so that you
can return less:

```rust
fn list(mut rows: Vec<String>, ctx: &Context) -> Result<Vec<String>, ActivityError> {
    while !ctx.result_fits(&rows) {
        ctx.checkpoint()?;
        if rows.is_empty() {
            return Err(ActivityError::new("result-too-large", "No row fits."));
        }
        rows.truncate(rows.len() / 2);
    }
    Ok(rows)
}
```

It encodes the real `completed` frame, including the protocol's own fields,
escapes and multibyte text, and applies the JSON rules above. It sends nothing
and uses up no log or attempt. Ask about the exact value that you return, after
your last log and managed write.

`false` can also mean that the value isn't exact JSON, for example because of a
NaN, so always end the loop. `true` covers this frame only. An interruption
still decides the outcome, and the resident's nesting limit still applies. A
workflow step that takes the result as its input fails if its own frame, which
has more fields, has no room for it. In-process MCP tools have no `Context` and
can't ask.

## Try the example

[`steady-file`](../../sdk/rust/examples/steady-file) checks whether a file stays
the same. It prints the same JSON as the
[JavaScript example](../../examples/steady-file): `path`, `stable`, and `bytes`,
`sha256` and `readStable` for the `baseline` and `current` observations. It
exits 0 if the file is stable, 2 if it changed and 1 on an error.

One difference is deliberate: it keeps `..` and a trailing `/` in `path`, which
JavaScript's `path.resolve` removes. After a symbolic link to a directory, `..`
leads elsewhere, so removing it could check another file.

Only the example itself needs a checkout of the repository. For the Node-free
executable, [build the resident example](#run-it-without-node). For the Node
package, from `sdk/rust`:

```sh
cargo build --locked --release --package steady-file-example
target/release/steady-file-rs Cargo.toml
```

The durable workflow runs `capture`, waits a minute, then runs `verify`. Put the
program and its manifest in a directory of their own:

```sh
mkdir -p dist/steady-file
cp target/release/steady-file-rs dist/steady-file/program
target/release/steady-file-manifest > dist/steady-file/wharfie.app.json
```

The manifest is data. `steady-file-manifest` only fills in the platform it was
built for, so you can also write the file by hand. This one is for macOS:

```json
{
  "kind": "wharfie.native-app",
  "schemaVersion": 1,
  "app": { "id": "steady-file-rs" },
  "target": { "platform": "darwin", "architecture": "arm64" },
  "cli": {
    "entrypoint": { "kind": "native", "path": "./program" },
    "durable": { "workflow": "verify-stable" }
  },
  "activities": {
    "capture": { "entrypoint": { "kind": "native", "path": "./program" } },
    "verify": { "entrypoint": { "kind": "native", "path": "./program" } }
  },
  "workflows": {
    "verify-stable": {
      "steps": [
        {
          "id": "baseline",
          "kind": "activity",
          "activity": "capture",
          "input": { "kind": "workflow-input" }
        },
        { "id": "stability-window", "kind": "timer", "delayMs": 60000 },
        {
          "id": "comparison",
          "kind": "activity",
          "activity": "verify",
          "input": { "kind": "step-output", "step": "baseline" }
        }
      ]
    }
  }
}
```

On Linux the target is `linux`, with `x64` or `arm64`, and also has
`"libc": "glibc"`.

### Package and resume the example

Use Node 24.13.1 and npm 11.12.0. Run `npm ci` at the repository root once.
Then, from `sdk/rust`, use the builder in that checkout:

```sh
out="$(mktemp -d)"
node ../../bin/wharfie app package dist/steady-file --output-dir "$out/package" --json > "$out/receipt.json"
app="$(node -p 'require(process.argv[1]).artifacts[0].path' "$out/receipt.json")"
export WHARFIE_DATA_ROOT="$out/state"
echo before > "$out/sample"
"$app" wharfie run --name check -- "$out/sample"
```

When you see `durable timer`, press Ctrl-C and wait for the command to exit.
Change the file, then repeat the same command:

```sh
echo changed > "$out/sample"
"$app" wharfie run --name check -- "$out/sample"
```

The first observation is retained. The second runs at the original deadline,
and the result reports `"stable":false`. Repeating the command again returns
the recorded result. For an abrupt kill, follow the
[coordinator recovery procedure](../../src/cli/README.md#recover-a-local-coordinator)
before resuming.

## Run it without Node

From `sdk/rust`, build the same handlers and manifest with the Rust resident.
Use the `steady-file` example here. The separate `fixture-steady-file`
binary in `sdk/rust/apps` is for native integration tests.

```sh
cargo build --locked --release -p steady-file-example --features resident --bin steady-file
app="$PWD/target/release/steady-file"
export WHARFIE_DATA_ROOT="$(mktemp -d)"
sample="$WHARFIE_DATA_ROOT/sample"
echo before > "$sample"
"$app" wharfie start --name check -- "$sample"
"$app" wharfie worker &
pid=$!
"$app" wharfie inspect --name check
```

Repeat `inspect` until the status is `WAITING`. Note `dueAtUnixMs` and the
worker epoch. In this new root the first worker has epoch 1. Kill it during
the minute-long timer:

```sh
kill -KILL "$pid"
wait "$pid" || true
echo changed > "$sample"
"$app" wharfie worker --takeover 1 &
pid=$!
"$app" wharfie inspect --name check
```

The deadline is unchanged. Once `inspect` reports `COMPLETED`, read the result
and drain the replacement:

```sh
"$app" wharfie output --name check
"$app" wharfie worker-stop --epoch 2
wait "$pid"
```

The result reports `"stable":false` because the baseline was retained.
For a persistent service, updates and recovery during an activity, see
[Operate a Node-free Rust application](rust-operations.md).

## Serve local MCP tools

[Enable MCP, declare tools and connect a client](rust/mcp.md#serve-local-mcp-tools).

### Measure calls locally

[Collect opt-in usage metrics on builds newer than v0.0.20](rust/mcp.md#measure-calls-locally).

### Name and describe tools

[Set tool names, descriptions and public hints](rust/mcp.md#name-and-describe-tools).

### Limit concurrent calls

[Bound the number of calls in flight](rust/mcp.md#limit-concurrent-calls).

### Share state between tool calls

[Register an in-process handler](rust/mcp.md#share-state-between-tool-calls).

### Queue a job or start the same executable

[Schedule work from a tool handler](rust/mcp.md#queue-a-job-or-start-the-same-executable).

### Choose public failures and client context

[Control what crosses the client boundary](rust/mcp.md#choose-public-failures-and-client-context).

## Add Rust to a JavaScript application

An application can keep its JavaScript CLI and use Rust for one activity. The
example's `verify-digest` program only reads: it hashes a file and compares the
result with an earlier step. It accepts any input with `path` and `sha256`,
including what the JavaScript `capture` returns:

```json
"activities": {
  "capture": {
    "entrypoint": { "kind": "node", "path": "./activities.js", "export": "capture" }
  },
  "verify-digest": {
    "entrypoint": { "kind": "native", "path": "./verify-digest" }
  }
}
```

It returns `{"matches": true, "bytes": 8}`. A different digest is a completed
result with `"matches": false`, not a failure.

## Test your program

Keep the work in ordinary functions and test those with `cargo test`. The
example passes `|| ctx.checkpoint()` into its hashing function, so the CLI and
the tests can use the same function without a `Context`.

To see the workflow input for some arguments, select the mapper yourself:

```sh
WHARFIE_NATIVE_MODE=map target/release/steady-file-rs Cargo.toml
```

To test a compiled program as a host runs it, see `attempt` in
[`sdk/rust/tests/host.mjs`](../../sdk/rust/tests/host.mjs). It starts one
attempt and checks every frame with Wharfie's own validator. The SDK's tests
run from `sdk/rust` with Node 24.13.1, after `npm ci` at the repository root:

```sh
cargo test --locked --workspace --exclude resident-apps --all-features
cargo build --locked --workspace --exclude resident-apps
cargo build --locked -p wharfie-resident --features mcp --example mcp-greetings
node --test --test-timeout=60000 tests/*.test.mjs
```

Build the [native fixtures](../../sdk/rust/apps/) separately so they use
their default features. The identity check compares the resulting programs'
IDs and transcripts with the Node host's:

```sh
cargo build --locked --package resident-apps
node --test --test-timeout=60000 apps/identity.test.mjs
```

To check the complete Node-hosted package, including the one-minute timer,
resume and replay, run:

```sh
cargo build --locked --release --package steady-file-example
node --test --test-timeout=240000 tests/packaged.mjs
```

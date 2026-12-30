# Write an application in Rust

The Rust SDK in [`sdk/rust`](../../sdk/rust) turns one ordinary program into a
Wharfie application. The program is the CLI, it maps CLI arguments to workflow
input, and it runs the workflow's activities. You write no JavaScript.

Cargo fetches the SDK from the `v0.0.20` Git tag, so your project doesn't need
a checkout of Wharfie. The crates aren't on crates.io.
Build on the target platform: macOS on Apple silicon or glibc Linux on x64
or arm64. CI uses Rust 1.100.1.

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

An [immediate MCP tool](#serve-local-mcp-tools) can still call `lookup`.
The resident rejects workflow steps that reference it when validating the
manifest. It refuses both `wharfie run --activity lookup` and `wharfie submit
--activity lookup` before opening the ledger or recording a name or input.
Omit `durable` or set it to `true` to allow both paths.

This is a retention policy for new requests to that activity ID. It doesn't
erase earlier history, control the handler's own writes or restrict what an
operator can do. Command-line arguments can still appear in shell history.

## Set defaults for your app

`wharfie_resident::run` requires `WHARFIE_DATA_ROOT` and passes operator
arguments on unchanged. Use `Resident` to give your app defaults of its own:

```rust
use std::env;
use wharfie_resident::Resident;

Resident::new(app, include_str!("app.json"))
    .default_data_root(|| {
        let home = env::home_dir().ok_or("no home directory")?;
        Ok::<_, &str>(home.join(".local/share/count-words"))
    })
    .operator_args(|mut args| {
        if matches!(&args[..], [run, name, _, end, ..]
            if run == "run" && name == "--name" && end == "--")
        {
            args.insert(3, "--result-only".into());
        }
        args
    })
    .run()
```

- **`default_data_root`** applies whenever `WHARFIE_DATA_ROOT` is unset or
  empty. A nonempty setting always wins. Return the same absolute path each
  time. The operator, `Jobs::open()`, MCP workflow tools and generated or
  installed services all follow this rule. The mapper gets the chosen root in
  `WHARFIE_DATA_ROOT`. Activities don't: use `Jobs::for_activity(ctx)` there.
  Durable commands create the root with mode `0700`; the `service` commands
  need it to exist. An error from this function is printed with the name of
  the setting.
- **`operator_args`** gets the arguments after `<app> wharfie` and returns the
  ones to use. This example makes `run --name NAME -- ARG...` print only the
  result, as if `--result-only` had been typed. `--workflow` and `--activity`
  runs keep their JSON summary. Wharfie checks what you return like any other
  command line. The function also sees commands such as `service run`, so
  return those unchanged. It isn't called for your CLI, mapper or activities.
  Read a run's summary with `output --name NAME`.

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

The schedule passes its `input` directly to `words`. The webhook passes the
JSON request body. Neither calls the CLI mapper. A worker or service must
be running to observe schedules or receive requests. See
[operate triggers](rust-operations.md#operate-schedules-and-webhooks) for
credentials, delivery IDs and recovery.

On macOS, add `"runAtLogin": true` to the `morning` schedule to also
[run once per GUI login](rust-operations.md#run-at-login-on-macos).
Keep `overlap` set to `coalesce`. Omit `runAtLogin` for a portable calendar.

For a Rust worker on a Mac, add `"waitForFullWake": true` to that same
schedule to [defer during maintenance wakes](rust-operations.md#wait-for-full-wake-on-macos).
It requires `"overlap": "coalesce"` and works with or without `runAtLogin`.
Omit it for the default behavior, including when targeting other platforms.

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
[app's default](#set-defaults-for-your-app). In a durable **writer-group**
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
- After an [upgrade](rust-operations.md#upgrade-or-roll-back), an idle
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
[`waitForFullWake`](rust-operations.md#wait-for-full-wake-on-macos) gate;
[`--recovery-only`](rust-operations.md#recover-a-stopped-coordinator) fences a
crashed coordinator without launching retries. Cancellation or exhaustion
leaves an unknown outcome for reconciliation, with the group held. A coalesced
schedule waits for the run to settle. Once an actual workflow retry records a
`Retried` event, executables up to v0.0.19 can't decode that store even after
the run completes; back up before switching and see
[stores from earlier builds](rust-operations.md#stores-from-earlier-builds).
See the [write-then-verify example](../../experiments/rust-runtime/apps/src/bin/repeatable/wharfie.app.json).

## Declare activity settings

The CLI and argument mapper see the caller's environment. By default the
Node-free resident clears it for activities, including `HOME` and `PATH`.
To use the same database for an interactive run and a scheduled job, add
names, never values, to the embedded manifest:

```json
{
  "environment": {
    "pass": ["MYAPP_HOME"],
    "optional": ["MYAPP_MODE"],
    "secret": ["MYAPP_TOKEN"]
  }
}
```

Set `MYAPP_HOME` to an absolute directory and read it with
`std::env::var("MYAPP_HOME")` in the handler. `pass` and `secret` are required
at execution time: each needs a nonempty UTF-8 value. An `optional` setting is
passed if it is set and absent otherwise, so give it a default in the handler.
If it is set, it needs a nonempty UTF-8 value too: an empty or invalid one
stops execution instead of selecting your default.

`pass` values and the `optional` values that are set are written into
[generated services](rust-operations.md#configure-activity-settings).
Use `secret` for every credential, never `optional`. Every activity in this
app can read all of them, as can processes it starts unless you clear their
environment. Keep values out of inputs, results, errors, logs and printed
output.

Use 1–64 distinct names across the three lists; omit any list that is unused.
Choose an app-specific prefix: names match `[A-Z][A-Z0-9]*_[A-Z0-9_]+`
and are at most 128 characters. Wharfie, loader, runtime and supervisor
prefixes such as `WHARFIE_`, `LD_`, `DYLD_`, `RUST_` and `SYSTEMD_` are
reserved.

`run` and `resume` use their own settings. `start` and `submit` only queue
work: the worker supplies its settings, including for schedules, webhooks
and workflows started by MCP. Immediate MCP activities use the MCP server's
settings. If one is unusable, the client only sees `Activity failed.`;
[check the server's environment](rust-operations.md#configure-activity-settings)
to find its name. Values aren't stored with a run or pinned by its revision, so
configure the same destination on replacement workers.

## Run a pinned external tool

An activity can run another vendor's command-line program without relying on
the machine's `PATH` or on the operator's own login. Declare the exact version
in the embedded manifest of a Node-free app:

```json
{
  "tools": {
    "example": {
      "version": "1.4.2",
      "sources": {
        "darwin-arm64": { "url": "https://…/example-macos", "sha256": "…" },
        "linux-arm64": { "url": "https://…/example-linux-arm64", "sha256": "…" }
      },
      "login": ["auth", "login"],
      "check": ["auth", "status"]
    }
  }
}
```

The operator [installs it and signs in](rust-operations.md#install-external-tools-and-sign-in).
In an activity, find it by name:

```rust
use wharfie_resident::Tool;

fn refresh(_: (), _: &Context) -> Result<bool, ActivityError> {
    let tool = Tool::open("example")
        .map_err(|_| ActivityError::new("tool-unavailable", "Can't find example."))?;
    let status = tool.command().args(["refresh", "--quiet"]).status()
        .map_err(|_| ActivityError::new("tool-failed", "Can't start example."))?;
    Ok(status.success())
}
```

`command()` is an ordinary `std::process::Command`. It starts with only the
tool's private `HOME` and `PATH=/usr/bin:/bin:/usr/sbin:/sbin`, the environment
that `doctor` checks. Add what the tool needs, such as one of your
[settings](#declare-activity-settings), with `.env(…)`. `path()` and `home()`
return the absolute paths. They are also in `WHARFIE_TOOL_PATH_EXAMPLE` and
`WHARFIE_TOOL_HOME_EXAMPLE`: uppercase the name and replace `-` with `_`.
The activity's own `PATH` and `HOME` stay unset. The ordinary CLI, the argument
mapper and in-process MCP tools don't get these variables.

- Declare 1–16 tools. A name is lowercase words joined by hyphens. `version`
  is a label of at most 64 letters, digits, `.`, `_`, `+` and `-`; the checksum
  is what pins the file. Changing any of this changes the revision.
- `sources` accepts `darwin-arm64`, `darwin-x64`, `linux-arm64` and
  `linux-x64`. Each URL must be HTTPS and may redirect to HTTPS. It is part of
  the executable, so never put a credential in it. `sha256` is 64 lowercase
  hexadecimal characters.
- **Each source must be one raw executable** of at most 1 GiB for exactly that
  platform: ELF on Linux, Mach-O or a universal binary on macOS. Archives,
  installers, scripts and programs that need files beside them aren't
  supported. On Apple silicon the file must already be signed.
- `login` and `check` are argument lists, not shell commands. Both are
  optional, but `login` requires `check`. A check must exit 0 only when the
  tool is usable, finish within 15 seconds and never prompt.
- Every activity needs every declared tool. If one is missing or changed, no
  activity starts.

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
  destination, tell them apart with a [declared setting](#declare-activity-settings)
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
  directory. Only the Node-free resident supports [declared settings](#declare-activity-settings).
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
cargo build --release --locked --workspace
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

From `sdk/rust`, build the same handlers and manifest with the Rust resident:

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

Add `features = ["mcp"]` to your existing `wharfie-resident` dependency
in `Cargo.toml`. Keep both crates on the same tag or local checkout.
For the tagged example above, the resident line becomes:

```toml
wharfie-resident = { git = "https://github.com/wharfie/wharfie.git", tag = "v0.0.20", features = ["mcp"] }
```

Add an `mcp.tools` object to your embedded manifest. Each tool selects one
`activity`, `workflow` or [in-process handler](#share-state-between-tool-calls).
The client sees only the tool names,
descriptions and input schemas, and any
[public hints](#name-and-describe-tools) you add. The declarations are part
of the app revision.
The [greetings example](../../sdk/rust/resident/examples/mcp-greetings.rs)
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
  your [app has a default](#set-defaults-for-your-app), and
  [run a worker with the same executable](rust-operations.md#follow-a-workflow-started-by-mcp).

Arguments go directly to the target as JSON. `ctx.caller_metadata()` includes
`mcpTool` for immediate calls and workflow steps. Follow the
[schema and input rules](cli-reference.md#serve-local-mcp-tools); schemas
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

### Measure calls locally

**Not in v0.0.20.** To try this, [pin both crates to a newer commit](#write-the-program)
or use a local checkout.

Set `WHARFIE_USAGE=1` in the server environment to collect
[local usage aggregates](rust-operations.md#inspect-local-mcp-usage).
The resident instruments `wharfie mcp` itself. Immediate calls still don't
need a workflow ledger. Without opt-in, there is no usage store.

For your own HTTP server, stdio loop or CLI inside `Resident`, open one
`wharfie_resident::usage::Recorder` in the ordinary CLI with a constant
list of 1–64 public tool names. Share it across handlers. Call `record`
once per logical call, including rejections and cancellations. In a batch,
measure each operation inside the loop. Drop the recorder on shutdown to
drain its queue. Don't also instrument the built-in stdio dispatch.

The [custom CLI example](../../sdk/rust/resident/examples/usage-cli.rs)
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

### Name and describe tools

A tool name is 1–128 ASCII letters, digits, underscores, dots or hyphens, such
as `get_item`. It is case-sensitive, and secret-like words such as `token` are
refused. IDs of activities and workflows keep Wharfie's stricter form. This
section and the next are for the Rust resident: the Node builder accepts only
`mcp.tools`, with logical IDs as names. Add optional text and hints for the
client:

```json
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
```

`instructions` appears in `server/discover` and `initialize`. Use up to 8 KiB
of text; newlines and tabs are allowed. `title` is one line of up to 512
bytes. `annotations` accepts only `readOnlyHint`, `destructiveHint`,
`idempotentHint` and `openWorldHint`, each `true` or `false`. These are claims
for the client. They don't change how Wharfie runs a tool or what it may do.

All of this is public, so leave out private data. The manifest checks refuse
some inline credentials, but can't recognize every secret.

### Limit concurrent calls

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

### Share state between tool calls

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

### Queue a job or start the same executable

With the resident's `mcp` feature, add `"jobs": true` next to `"inProcess":
true` for a trusted handler that needs `Jobs::for_mcp(ctx)?`. This grants
access to jobs in the server's data root, for this app and revision. No client
metadata grants access. Other handlers still work without a data root.

Use a stable application key with `put`. Cancellation before admission stops
the request. After commit, the job survives even if the connection drops.
Repeat the same key and definition to recover its status; a different
definition conflicts. See the [example handler](../../sdk/rust/resident/tests/mcp_handlers.rs).

For a self-launch, use `RunningProgram::for_mcp(ctx)?`. Call `check()?`
before spending a key, and use `spawn(args, |_| {})?` to start the CLI.
Linux can reuse the running image; where the path must be reopened, a changed
image requires reconnecting. Propagate the `ActivityError` to give the caller
that instruction. Both `put` and `replace` check again under the store lock.
You can still inspect and remove jobs after the executable changes.
`spawn` delivers arguments over stdin after checking the launch; read them
in `App::cli`, not `std::env::args`. The handler owns the child: close its
stdin, supervise it and wait for it. Do not direct stdout to the MCP stream.

### Choose public failures and client context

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
cargo test --locked --workspace --all-features
cargo build --locked --workspace
cargo build --locked -p wharfie-resident --features mcp --example mcp-greetings
node --test tests/*.test.mjs
```

To check the complete Node-hosted package, including the one-minute timer,
resume and replay, run:

```sh
cargo build --locked --release --package steady-file-example
node --test --test-timeout=240000 tests/packaged.mjs
```

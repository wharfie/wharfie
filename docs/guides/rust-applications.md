# Write an application in Rust

The Rust SDK in [`sdk/rust`](../../sdk/rust) turns one ordinary program into a
Wharfie application. The program is the CLI, it maps CLI arguments to workflow
input, and it runs the workflow's activities. You write no JavaScript.

The SDK is in the development checkout. It isn't on crates.io or in the npm
package. Packaging `wharfie.app.json` also needs a Wharfie builder with native
application support. Without one you can still build, run and test the program.

It targets macOS on Apple silicon and glibc Linux on x64 or arm64, and is
tested with Rust 1.100.1. Build on the platform that will run the program.

## Write the program

Depend on the crate in your checkout, and on Serde for your own types:

```toml
[dependencies]
serde = { version = "1", features = ["derive"] }
wharfie-app = { path = "/path/to/wharfie/sdk/rust" }
```

Build an `App` and return `run()` from `main`:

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
    App::new()
        .cli(|args| println!("{}", args.len()))
        .mapper(|args| {
            let words = args.into_iter().map(|word| word.into_string());
            let words = words.collect::<Result<_, _>>();
            words
                .map(|words| Input { words })
                .map_err(|_| ActivityError::new("invalid-arguments", "Expected UTF-8."))
        })
        .activity("count", count)
        .run()
}
```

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
`cli` or `mapper`. `cargo doc --open` in `sdk/rust` shows the whole API.

## Handle interruptions

An attempt can be cancelled or reach its deadline while your handler runs.
Handlers are synchronous and nothing stops them from inside, so call
`ctx.checkpoint()?` before work and between bounded pieces of it. It never
waits. Use `ctx.interruption()` to see the reason.

After an interruption the SDK reports it as the outcome, whatever the handler
returns. If it was already interrupted at the start, the handler doesn't run.
A handler that doesn't return within the host's grace period is killed.

`Context` stays on the handler's thread. If you start other threads or an async
runtime, check from that thread and pass the news on yourself.

`ctx.invocation()` has the revision, run, invocation, attempt and deadline. The
invocation ID stays the same if the host starts another attempt.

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
- An encoded frame holds at most 1 MiB. Pass larger data as a file path.
- One attempt can log 256 entries and 8 MiB. After that `ctx.log` returns an
  error, and the handler can still finish.
- There are no managed effects, such as `runtime.effects` in JavaScript.
- Pass everything through the input. Don't rely on environment variables or on
  the working directory in an activity.
- `main` runs again for each attempt, and a host may also run it without one.
  Before `run()`, do nothing that needs the environment or has side effects.
- A child process inherits `WHARFIE_NATIVE_MODE`. Remove that variable if you
  run your own program's CLI from a handler.

## Try the example

[`steady-file`](../../sdk/rust/examples/steady-file) checks whether a file stays
the same. It prints the same JSON as the
[JavaScript example](../../examples/steady-file): `path`, `stable`, and `bytes`,
`sha256` and `readStable` for the `baseline` and `current` observations. It
exits 0 if the file is stable, 2 if it changed and 1 on an error.

One difference is deliberate: it keeps `..` and a trailing `/` in `path`, which
JavaScript's `path.resolve` removes. After a symbolic link to a directory, `..`
leads elsewhere, so removing it could check another file.

From `sdk/rust`:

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
`"libc": "glibc"`. With a builder that supports native applications, run
`wharfie app package dist/steady-file --output-dir <new-directory> --json`.

## Run it without Node

A packaged application contains Node, which runs its workflows. An experiment
replaces that with a [resident written in Rust](../../experiments/rust-runtime/README.md#run-a-rust-application-without-node).
Return `wharfie_resident::run(app, manifest)` from `main` instead of
`app.run()`, and Cargo builds one executable that contains the CLI, the durable
workflows and their SQLite store. It needs neither the builder nor Node.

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
cargo test --locked --workspace
cargo build --locked --workspace
node --test tests/*.test.mjs
```

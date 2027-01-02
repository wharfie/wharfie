# Write a portable handler in Rust

**Draft. You can't package or run an application this way yet.** To ship a
Rust application today, follow [the Rust guide](../../../../docs/guides/rust-applications.md).

Wharfie is gaining two independent engines that run the same application. Each
starts your program as a separate process, called the handler, and speaks the
[draft portable contract](../../../../conformance/v1/README.md) to it. The
handler contains your code and `wharfie-app`. It contains no engine, so don't
link `wharfie-resident`.

This directory is an application with its own `Cargo.lock`:

| File | Program |
| --- | --- |
| [`src/main.rs`](src/main.rs) | `handler`: the CLI, the mapper and every activity |
| [`src/activities.rs`](src/activities.rs) | The activities, with typed inputs, results and errors |
| [`src/declare.rs`](src/declare.rs) | `declare`: test-only, compiles the workflows without any handler code |

## Write the handler

Register the same roles as in any Wharfie application, then select the
portable contract:

```rust
App::new()
    .cli(cli)
    .mapper(map)
    .activity("capture", capture)
    .portable()
    .run()
```

Without `.portable()` the program serves today's hosts, exactly as before. The
[method's documentation](../../src/lib.rs) lists what changes. While writing
handlers, remember:

- Put `#[serde(deny_unknown_fields)]` on input types. Serde otherwise ignores
  fields that you didn't declare.
- Call `ctx.checkpoint()?` between pieces of work. After a cancellation you can
  still log your cleanup. After the deadline you can't.
- Return your own error type. Convert it into an `ActivityError`, as
  `activities.rs` does, and the host receives its code, name, message and
  details.
- The mapper must only inspect its arguments. Don't open files, read the clock
  or start processes there. Return an error to refuse the arguments.
- Don't do work in a native constructor. It also runs for the CLI and the
  mapper. The example has one only so that the tests can see when a host
  starts an activity process.

## Declare the workflows

Build an `Application` from `wharfie_app::portable` in a separate program and
print its `descriptor()`. That is the part of the descriptor that doesn't
depend on an engine, a target or the built files. Print its `to_string()` and
nothing else, not even a newline: that text has a limit of 1 MiB.

`declare local` adds signals, activity timeouts and more capabilities. These
are test data for the SDK. No profile accepts them yet.

## Build and check

Build on Linux x64 with glibc. `rust-toolchain.toml` selects the compiler. The
second command prints the descriptor. It reads contract fields to replace from
stdin, and `{}` replaces none:

```sh
cargo build --locked --release
echo '{}' | target/release/declare m1
```

`cargo test --locked --release` checks the limits and the repeated names that
the kit doesn't.

The [SDK kit](../../../../conformance/v1/sdk/README.md) tests both programs
without an engine. It needs Python 3.11 or later, and copies of the programs
that Cargo hasn't hard-linked elsewhere. From the root of the repository:

```sh
recorded=$(mktemp -d)
(cd sdk/rust/examples/portable && cargo build --locked --release --target-dir "$recorded")
digest() { sha256sum < "$recorded/release/$1" | cut -d' ' -f1; }
programs=$(mktemp -d)
install -m 0755 sdk/rust/examples/portable/target/release/declare \
  sdk/rust/examples/portable/target/release/handler "$programs"
python3 -ISB conformance/v1/sdk/kit.py check --sdk rust \
  --suite-sha256 "$(cat conformance/v1/sdk/suite.sha256)" \
  --compiler "$programs/declare" --compiler-sha256 "$(digest declare)" \
  --handler "$programs/handler" --handler-sha256 "$(digest handler)"
```

The two digests come from a separate build, not from the files you are
checking. Run both builds in the same directory.
[CI](../../../../.github/workflows/portable-sdk-rust.yml) builds twice for
this. It also checks that neither program contains anything from
`wharfie-resident`.

The kit doesn't start an engine. It says nothing about durable timers,
signals, recovery or packaging.

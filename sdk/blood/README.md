# Write a Wharfie handler in Blood

The [`wharfie`](wharfie) package declares an application and answers the
host's three roles: CLI, mapper and activity. It implements the
[portable v1 draft](../../conformance/v1/README.md) for Linux glibc x64 and
passes the [SDK kit](../../conformance/v1/sdk/README.md) without an engine.
You can't package or run a handler on a Wharfie engine yet; see
[front-end delivery](../../docs/architecture/dual-engine-plan.md#front-end-delivery).

## Write a handler

Copy `sdk/blood/wharfie` from a reviewed commit into your workspace. List it in
`workspace.blood` and pin Blood 0.0.30:

```blood
Workspace {
    members: ["wharfie", "handler"]
    toolchain: "0.0.30"
}
```

In `handler/package.blood`, let the SDK poll, read and write its two pipes:

```blood
Package {
    name: "handler"
    entry: "handler.main"
    deps: [Dep { name: "wharfie", allow_ffi: true }]
    ffi: Ffi {}
}
```

Then write `handler/main.blood`. One program declares the application and
answers all three roles:

```blood
namespace handler

priv fn greeter() -> wharfie.App {
    wharfie.App {
        id: "greeter",
        activities: ["greet"],
        workflows: [wharfie.Workflow {
            id: "hello",
            steps: [
                .Timer { id: "wait", delay_ms: 2000 },
                wharfie.call("greet", "greet", .WorkflowInput),
            ]
        }]
    }
}

pub fn main() -> u8
    needs { std.sys.Env, std.sys.Stdio, std.sys.Clock }
    fails { std.sys.IoError }
{
    match wharfie.role() {
        .Some(.Cli) => {
            std.sys.Stdio.write_out("Pass a name to the hello workflow.\n")?
            0
        }
        .Some(.Mapper) => wharfie.reply(workflow_input(std.os.args_bytes()))?
        .Some(.Activity) => provide { std.os.Libc } { activity() }
        .None => 64
    }
}

priv fn workflow_input(args: Vec<std.bytes.Bytes>) -> Option<std.json.Value> {
    if args.len() != 1 { return .None }
    let name = args[0].to_str() ?? return .None
    .Some(wharfie.object([("name", wharfie.text(name))]))
}

priv fn activity() -> u8 needs { std.os.Libc, std.sys.Env, std.sys.Clock } {
    try {
        wharfie.serve(greeter().activities) { call, mut attempt => try greet(call, mut attempt) }?
        0
    } catch {
        wharfie.Invalid {} => 64
    }
}

priv fn greet(call: wharfie.Call, mut attempt: wharfie.Attempt) -> std.json.Value
    needs { std.os.Libc, std.sys.Clock }
    fails { wharfie.Failure }
{
    let .Str { value: name } = call.input.get("name") ?? .Null else {
        fail wharfie.Failure {
            code: "bad-input",
            name: "InputError",
            message: "Pass a name.",
            details: wharfie.object([]),
        }
    }
    attempt.log(.Info, "greeting", wharfie.object([]))
    // Another system can use this to recognize a request it has already had.
    let key = wharfie.list([
        wharfie.text("greeter"),
        wharfie.text(call.revision_id),
        wharfie.text(call.run_id),
        wharfie.text(call.invocation_id),
    ])
    wharfie.object([("greeting", wharfie.text("Hello, $name")), ("key", move key)])
}
```

- **Declaration:** an `App` is plain data, and building one runs no activity.
  `wharfie.describe(greeter().contract(wharfie.m1()?))?` checks it and returns
  the part of an M1 descriptor that you author. Packaging adds the engine, locks
  and digests. M1 accepts activity and timer steps, and refuses signals and
  timeouts.
- **CLI:** your ordinary command line. The SDK adds nothing to it.
- **Mapper:** turn the arguments into the workflow's input, or `.None` to refuse
  them. Don't read files, settings or the clock here, and don't print. `reply`
  returns 2 for a refusal or a value that it can't send. A trap exits 101 and an
  unhandled failure exits 1, so the host never takes a crash for a refusal.
- **Activity:** return a JSON value or fail with `wharfie.Failure`. `serve`
  calls you at most once, and not at all if the host has already cancelled, the
  deadline has passed or the activity isn't in the list. It refuses a process
  that was given arguments.

Inside an activity:

- Call `attempt.wait(ms)` instead of sleeping, and `attempt.wait(0)` during long
  work. When it returns an interruption, the result no longer matters. Only
  `.Cancelled` leaves time to clean up, so finish within a few seconds. On
  `.Expired` or `.Broken`, return at once. The SDK can't stop your code. The host
  kills it instead, and then can't tell what it did.
- Call `attempt.log` for anything worth keeping. While `serve` runs, stdin is
  empty and anything printed goes to stderr, which the host discards.
- An attempt can send 256 logs and 8 MiB of them. Each log, result or failure
  must fit in a 1 MiB frame. One that is invalid or over a limit ends the attempt
  as `protocol-failed`, even if its work is done. Without a cancel, it ends as
  `deadline-exceeded` instead if the deadline passes before you return.
- Keep child processes in the same process group, and end them before you return.
  A program that they run can't reach the host's pipes.
- If this process is lost, the host can't tell whether an effect happened. Another
  attempt has the same revision, run and invocation IDs and a new attempt ID, so
  build an [idempotency key](../../docs/guides/rust-applications.md#use-an-idempotency-key-in-another-system)
  from those three, as `greet` does.

Values are `std.json.Value`. `wharfie.decode` and `wharfie.canonical` apply the
portable rules: no repeated keys, no negative zero, no number that changes when
read as a double, integers within 2^53 − 1. Inputs, results and log fields can
nest 64 levels.

## Build the example

[`example`](example) has the kit's [declarations](example/app/app.blood),
[compiler probe](example/compiler/main.blood) and
[handler](example/handler/main.blood), and a
[handler that misbehaves](example/misuse/main.blood) for the SDK's own checks. On
Ubuntu 24.04 x64 with Clang and LLD 18.1.3, from a clean checkout:

```sh
bash sdk/blood/example/build.sh "$HOME/blood-example"
```

The script checks the SDK and compiler tools against
[`sources.lock`](example/sources.lock), builds these and the handler above outside
the checkout, and prints the digests of the kit's two programs.

[Portable SDK Blood](../../.github/workflows/portable-sdk-blood.yml) compares two
clean builds and runs every kit case. It also runs [checks](example/checks.py) for
what the kit leaves out, and [controls](example/controls.py) that take out one guard
at a time to show that the checks would notice.

After changing the SDK, stage it and put the result of
`git write-tree --prefix=sdk/blood/wharfie/` in the lock.

The SDK has its own JSON and frame code. It shares none with
`engines/blood/`, so a mistake in one can't hide the same mistake in the other.

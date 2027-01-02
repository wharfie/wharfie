# Write a Wharfie handler in Blood

The [`wharfie`](wharfie) package declares an application and answers the
host's three roles: CLI, mapper and activity. It implements the
[portable v1 draft](../../conformance/v1/README.md) for Linux glibc x64 and
passes the [SDK kit](../../conformance/v1/sdk/README.md) without an engine.
You can't package or run a handler on a Wharfie engine yet; see
[front-end delivery](../../docs/architecture/dual-engine-plan.md#front-end-delivery).

## Add the package

Copy `sdk/blood/wharfie` from a reviewed commit into your workspace, list it
as a member, and pin Blood 0.0.30:

```blood
Workspace {
    members: ["wharfie", "handler"]
    toolchain: "0.0.30"
}
```

The handler package lets the SDK poll, read and write its two pipes:

```blood
Package {
    name: "handler"
    entry: "handler.main"
    deps: [Dep { name: "wharfie", allow_ffi: true }]
    ffi: Ffi {}
}
```

## Declare the application

An `App` is plain data. Building one runs no application code:

```blood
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
```

`wharfie.describe(app.contract(wharfie.m1()?))?` checks it and returns the
part of an M1 descriptor that you author. Packaging adds the engine, locks and
digests. M1 accepts activity and timer steps. It refuses signals and timeouts.

## Answer the host

Use one program for all three roles:

```blood
match wharfie.role() {
    .Some(.Cli) => cli()?
    .Some(.Mapper) => wharfie.reply(workflow_input(std.os.args_bytes()))?
    .Some(.Activity) => provide { std.os.Libc } {
        try {
            wharfie.serve(["greet"]) { call, mut attempt => try greet(call, mut attempt) }?
            0
        } catch { wharfie.Invalid {} => 64 }
    }
    .None => 64
}
```

- **CLI:** your ordinary command line. The SDK adds nothing to it.
- **Mapper:** turn the arguments into the workflow's input, or `.None` to refuse
  them. Don't read files, settings or the clock here.
- **Activity:** return a JSON value or fail with `wharfie.Failure`. `serve`
  calls you at most once, and not at all if the host has already cancelled, the
  deadline has passed or the activity isn't in the list.

Inside an activity:

- Call `attempt.wait(ms)` instead of sleeping, and `attempt.wait(0)` during long
  work. When it returns an interruption, clean up and return. Nothing else can
  stop your code, and a result returned after an interruption is dropped.
- Call `attempt.log` for anything worth keeping. Stderr is discarded, and
  printing to stdout corrupts the protocol.
- Keep child processes in the same process group, and end them before you return.
- Expect a retry after a lost process. Make effects safe to repeat.

Values are `std.json.Value`. `wharfie.decode` and `wharfie.canonical` apply the
portable rules: no repeated keys, no negative zero, no number that changes when
read as a double, integers within 2^53 − 1. Inputs, results and log
fields can nest 64 levels.

## Build the example

[`example`](example) has the kit's [declarations](example/app/app.blood),
[compiler probe](example/compiler/main.blood) and
[handler](example/handler/main.blood). On Ubuntu 24.04 x64 with Clang and
LLD 18.1.3, from a clean checkout:

```sh
bash sdk/blood/example/build.sh "$HOME/blood-example"
```

The script checks the SDK and compiler tools against
[`sources.lock`](example/sources.lock), builds outside the checkout and prints
both SHA-256 digests. [Portable SDK Blood](../../.github/workflows/portable-sdk-blood.yml)
compares two clean builds, then runs every kit case. After changing the SDK,
stage it and put the result of `git write-tree --prefix=sdk/blood/wharfie/` in
the lock.

The SDK has its own JSON and frame code. It shares none with
`engines/blood/`, so a mistake in one can't hide the same mistake in the other.

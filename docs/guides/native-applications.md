# Package a native program

Wharfie can package a program you have already compiled, in Rust, C, Go or any
other language that produces a native executable. You describe it in one JSON
file and write no JavaScript. The result is a single executable. The recipient
needs no Node, compiler, original program or project checkout.

For Rust, the [Rust SDK and example](rust-applications.md) handle the CLI,
input mapper and activity protocol. The package described here embeds Node.
For an all-Rust executable, you can also [build and run without Node](rust-applications.md#run-it-without-node)
using the supported Rust resident.

This works in the development checkout, not the published v0.0.17 preview. You
need Node 24.13.1 to build. Build on the platform you are targeting:

| Host        | Program                                                  |
| ----------- | -------------------------------------------------------- |
| macOS arm64 | Signed Mach-O for arm64 only (compilers sign it for you) |
| Linux x64   | ELF that is static or uses the glibc loader              |
| Linux arm64 | ELF that is static or uses the glibc loader              |

Cross-building, musl loaders, universal macOS binaries, Windows and
`--self-deployable` are not supported.

## Describe the application

Save `wharfie.app.json` next to your project. Paths start with `./`, stay
inside this directory and can't go through symbolic links.

```json
{
  "kind": "wharfie.native-app",
  "schemaVersion": 1,
  "app": { "id": "label-maker" },
  "target": { "platform": "darwin", "architecture": "arm64" },
  "cli": {
    "entrypoint": { "kind": "native", "path": "./build/label-maker" },
    "durable": { "workflow": "print-label" }
  },
  "activities": {
    "render": {
      "entrypoint": { "kind": "native", "path": "./build/label-maker" }
    }
  },
  "workflows": {
    "print-label": {
      "steps": [
        {
          "id": "render",
          "kind": "activity",
          "activity": "render",
          "input": { "kind": "workflow-input" }
        }
      ]
    }
  }
}
```

On Linux, use `"platform": "linux"`, your `"architecture"` (`x64` or `arm64`)
and `"libc": "glibc"`.

For a plain command, keep only `kind`, `schemaVersion`, `app`, `target` and
`cli.entrypoint`. `workflows`, `schedules`, `webhooks` and an activity's
`uncertainty` work as they do in a
[JavaScript manifest](application-structure.md). Declare
[local MCP tools](cli-reference.md#serve-local-mcp-tools) under `mcp.tools`
in this JSON file. For an all-Rust build, enable the
[resident's `mcp` feature](rust-applications.md#serve-local-mcp-tools).
Unknown fields and repeated JSON keys are errors. A directory can
hold one application manifest, so don't add this file next to a `wharfie.app.js`.

## Build it

Compile your program first. Wharfie never runs your compiler or your program
while building.

```sh
cc -O2 -o build/label-maker label-maker.c
wharfie app manifest .
wharfie app package .
```

`app package` accepts the JSON manifest directly. There is no preparation step.
It writes the executable to `dist/`. Use `--output-dir <dir>` to choose another
place and `--json` for a machine-readable receipt. Copy the printed path:

```sh
app='/absolute/path/printed/by/package'
"$app" Ada Lovelace
```

`app manifest` shows the compiled form, in which each native entrypoint has
become a generated adapter named after the program's SHA-256. The exact program
bytes are part of the application's revision, so a rebuilt program makes a new
revision even when the manifest hasn't changed.

## What your program receives

One binary can fill every role. It tells them apart by `WHARFIE_NATIVE_MODE`:

| Mode       | When                           | Arguments              | Standard output                    |
| ---------- | ------------------------------ | ---------------------- | ---------------------------------- |
| _(unset)_  | `<app> …`                      | The caller's arguments | Yours                              |
| `map`      | `<app> wharfie run` or `start` | Arguments after `--`   | One JSON value: workflow input     |
| `activity` | An activity attempt            | None                   | Reserved for the activity protocol |

### Ordinary commands

Your program gets the caller's arguments, environment, working directory and
standard streams. The executable exits with the same status or signal. Each
command takes a few tenths of a second longer: Node starts first, and macOS
checks every new copy of your program before running it.

Some things are not passed on:

- A leading `wharfie` selects operator commands, and the embedded Node removes
  any argument that starts with `--node-options=`.
- Arguments and environment values must be valid UTF-8. Other bytes are
  replaced without a warning.
- Of the open descriptors, only the standard streams and any that an argument
  names, as in `/dev/fd/63`, are sure to arrive. Process substitution such as
  `<(sort names)` works. Socket activation and `make` job servers don't.
- Changes to terminal settings, such as turning off echo, are undone on exit.

Your program runs as a child of the packaged executable:

- `SIGHUP`, `SIGINT`, `SIGQUIT`, `SIGTERM`, `SIGUSR1` and `SIGUSR2` sent to the
  executable are forwarded once.
- In a terminal, Ctrl-C and Ctrl-\ reach your program directly, so they aren't
  forwarded as well. To stop it from another shell, send `SIGTERM`.
- Otherwise, a signal from this list sent to the whole process group arrives
  twice: once directly and once forwarded.
- `nohup` doesn't protect it from `SIGHUP`. Start it with `setsid` or a service
  manager instead.

### Durable arguments

`<app> wharfie run --name first -- Ada` starts your program with mode `map` and
the argument `Ada`, in the caller's directory and environment. Print one JSON
value and exit with 0. Anything else submits no work: another status, a signal,
extra output, a repeated key, more than 1 MiB or more than 10 seconds. Messages
on stderr reach the caller, so print usage errors there.

Only convert arguments here. Do the work in an activity, and turn relative paths
into absolute ones because activities run in a different directory.

### Activities

An activity starts with an empty environment apart from
`WHARFIE_NATIVE_MODE=activity`, in a private directory that is removed
afterwards. It reads its input from stdin and writes its result to stdout as
length-prefixed JSON frames. The first frame names the activity, so one binary
can serve several. The [native activity protocol](native-activity-protocol.md)
specifies the frames, logs, errors, cancellation and deadlines.

An activity that reports a failure ends the run as `FAILED`. One that crashes or
replies incorrectly may already have done its work, so the run becomes `BLOCKED`
and Wharfie doesn't repeat it.

Native activities always run in a supervised worker: in a workflow, through
`wharfie app run <activity>`, `wharfie ops run --activity` and
`<app> wharfie activity run`, or from Node with `invokeActivity()`.

## Mix native programs and Node

Any entrypoint can be a JS or TS module as long as the application has at least
one native program:

```json
{ "kind": "node", "path": "./src/verify.ts", "export": "verify" }
```

A Node CLI also names its mapping function:
`"durable": { "workflow": "print-label", "export": "toDurableInput" }`.

Modules can import other files in the application, Node built-ins and
`@wharfie/wharfie/app`. They can't use npm packages or files under `dist`,
`coverage` or `tmp`. `.js` files are ES modules, and `tsconfig.json` isn't read.

## Sizes

Each program can be up to 16 MiB, so strip debug symbols from release builds.
All inputs together can be up to 64 MiB. A program counts once for the CLI and
once for every activity that uses it, because each carries its own copy. Node
itself adds about 130 MB to the executable.

## Private copies on the recipient

Each use writes the embedded program to a new directory that only the current
user can open, checks the stored bytes against the SHA-256 in the revision and
then starts it. The copy is deleted when that use ends. All copies go under the
system's temporary directory. Set `TMPDIR` to another directory if that one
doesn't allow programs to run, or if its path contains `=`, which activities
can't use.

Wharfie refuses to use a temporary directory if another user could replace the
copy before it starts. That means any directory in its path that belongs to
someone other than you or root, or that others can write to without the sticky
bit (`/tmp` has it). A directory that your group can write to counts too. Set
`TMPDIR` to one inside a directory that only you can write to.

`SIGKILL` gives the packaged executable no chance to clean up:

- **Ordinary commands and argument mapping:** your program is a separate
  process and keeps running until it finishes. A `wharfie-native-*` directory
  with a copy of the program stays in the temporary directory.
- **Activities:** the supervisor stops the program's process group. The
  attempt's directory can remain under `wharfie-nodejs/vms` in the temporary
  directory. On Linux that is inside a subdirectory named after your home
  directory. Follow
  [recovery](../../src/cli/README.md#recover-a-local-coordinator) before
  repeating interrupted work.

Leftover copies are never reused. Delete them once no process is using them.

## Check it from a checkout

After `npm ci`, run `npm run verify:native-app` on macOS arm64 or glibc Linux
with a C compiler. It installs a packed builder, compiles two small programs,
packages them with a TypeScript activity and moves only the executable. With an
empty `PATH` it checks arguments, streams, exit status and mapping. It then stops
a workflow at a timer and resumes it, and checks a reported failure, a crash, a
cancellation and a killed host for leftover programs and processes.

# Settings and external tools for Rust applications

[Write an application in Rust](../rust-applications.md) · [Operate the Rust resident](../rust-operations.md)

For the operator commands, set `app` to your Rust executable and use
the worker's account and data root.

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
[generated services](#configure-activity-settings).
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
[check the server's environment](#configure-activity-settings)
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

The operator [installs it and signs in](#install-external-tools-and-sign-in).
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

## Configure activity settings

If your app [declares settings](#declare-activity-settings),
run `"$app" wharfie doctor` in the environment you intend to use for the
worker. `missing-environment` (exit 2) lists absent, empty or non-UTF-8
settings by name in `checks.missingEnvironment`, even before a store exists.
An `optional` setting is listed only if it is set to such a value.
This checks the calling process, not another process's environment.
Workers and foreground runs check settings before taking ownership.

To check the settings alone, for example from the launcher of an MCP client:

```sh
"$app" wharfie doctor --environment-only --json
```

This needs no `WHARFIE_DATA_ROOT` and ignores one that is set. It opens and
creates no store and starts no worker or activity. It exits 0 or 2 like
`doctor` and reports names, never values, in `checks.missingEnvironment`.

`service unit`, `service launch-agent` and `service install` copy the current
`pass` values, and each `optional` value that is set, into the generated file.
Set them before generating it, use printable text without control characters
and regenerate when they change. If you regenerate or reinstall with an
`optional` setting unset, the service loses it. All three commands list
required `secret` names on stderr. Supply those separately to the
worker, for example with a private systemd `EnvironmentFile` in an override
or a supervisor that retrieves the secrets before starting `service run`.
A login job doesn't inherit exports from your terminal.

## Install external tools and sign in

If your app [declares tools](#run-a-pinned-external-tool),
prepare them as the service user, with the worker's `WHARFIE_DATA_ROOT`:

```sh
"$app" wharfie tools install
"$app" wharfie tools login example
"$app" wharfie doctor
```

**Install** downloads each pinned file with `/usr/bin/curl`, which must exist.
It passes on `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY` (or their lowercase forms),
`CURL_CA_BUNDLE`, `SSL_CERT_FILE` and `SSL_CERT_DIR`, and ignores `.curlrc`.
A file gets its final name only after its SHA-256 and format match, so an
interrupted or failed download leaves nothing to run. Repeat the command after
a failure. An installed version is checked again, not downloaded.

**Login** runs the vendor's own sign-in in your terminal and returns its exit
status. Wharfie doesn't see what you type. The tool gets its private `HOME`, a
`PATH` of system directories and `TERM`, but nothing else from your shell. If it
can't open a browser, open the address that it prints.

**Doctor** checks each file, then runs its `check` command for at most 15
seconds with the same `HOME` and `PATH` that activities use. It discards the
command's output and lists only `name`, `version` and `status` in
`checks.tools`. Any status except `ready` and `installed` adds the issue
`tool-not-ready`:

| Status                 | What to do                                                 |
| ---------------------- | ---------------------------------------------------------- |
| `ready`                | Nothing. The check succeeded                               |
| `installed`            | Nothing. The tool declares no check                        |
| `not-installed`        | Run `tools install`                                        |
| `check-failed`         | Run `tools login NAME`                                     |
| `check-timed-out`      | Check the network, then the tool                           |
| `invalid`              | Run `tools install` to see which file or directory changed |
| `unsupported-platform` | Use a build that declares a source for this machine        |

Workers and foreground runs refuse to start without the pinned files, but don't
run `check`. A worker verifies them again before each activity. If a tool
updates itself, new activities pause and their runs stay `READY`: turn off its
automatic updates. Wharfie never replaces an unexpected file. After inspecting
it, stop the worker, remove that version's directory and install again.

Files are in `$WHARFIE_DATA_ROOT/wharfie/tools/<app-id>/<name>/`
(`rust-demo/tools/` for legacy stores), in
`versions/<version>/<name>` and `home/`. These directories are mode `0700`, and
links in their place are refused. One home serves every version, so an upgrade
keeps the login. Run `tools install` with the next executable **before** a
[handoff](upgrade.md#upgrade-or-roll-back) or `service install`. Old versions stay for
rollback until you remove them.

Wharfie never opens files in `home/`, and [backups](../rust-operations.md#back-up-and-restore-one-application)
exclude them. After a restore, install and sign in again. To forget a login,
sign out with the vendor, stop the worker and remove `home/`, then run
`tools install` to create an empty one. The home is private from other users,
not from the app itself or your other programs. A tool that uses the system
keychain instead of `HOME` isn't isolated, and a service may not reach that
login.

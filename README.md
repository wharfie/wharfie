# Wharfie

<img src="./docs/assets/beanie.svg" align="right" alt="" width="78">

Wharfie packages a TypeScript, JavaScript or Rust CLI and its workflow engine
in one executable. Install it as a service to keep work running after you
disconnect. Ordinary arguments run your CLI; `<app> wharfie …` starts
workflows, inspects progress and retrieves results. The recipient needs
neither Node nor your source tree.

[Documentation](https://docs.wharfie.dev/) · [All guides](docs/README.md) · [v0.0.20 preview](https://github.com/wharfie/wharfie/releases/tag/v0.0.20) · [CI](https://github.com/wharfie/wharfie/actions/workflows/ci.yml)

## Choose how to build

- **JavaScript or TypeScript:** [bring an existing CLI](docs/guides/existing-cli.md)
  or [package the starter](docs/guides/quickstart.md). The npm builder packages Node with your app.
- **Rust:** [build a word counter with Cargo](docs/guides/rust-applications.md).
  Pin `wharfie-app` and `wharfie-resident` to the same tag or commit. Use
  Rust 1.100.1 and a C toolchain on macOS (Apple silicon) or glibc Linux
  (x64 or arm64). The executable includes SQLite. Neither building nor
  running it needs Node.
- **Already compiled a program?** [Package it with the Node builder](docs/guides/native-applications.md)
  using `wharfie.app.json` on the target platform: macOS arm64 or glibc Linux
  x64 or arm64. You can mix native and JS/TS activities.

## Try it

**Published preview (v0.0.20):** follow the [quickstart](docs/guides/quickstart.md)
with Git, Node 24.13.1 and npm on macOS or glibc Linux (x64 or arm64).
It uses the starter from the release tag and the matching npm package.
The `preview` channel is separate from `latest`.

**Testing the 0.0.21 candidate?** [Pack and verify the checkout](docs/guides/developer-preview.md#create-the-wharfie-handoff)
first. Use the starter and builder from the same core tarball. Start in a
directory containing only that tarball:

```sh
tar -xzf wharfie-wharfie-0.0.21.tgz
cp -R package/examples/hello-world ./hello-world
cd hello-world
npm install --ignore-scripts --no-save --package-lock=false ../wharfie-wharfie-0.0.21.tgz
npm run hello -- Ada
npm run package
```

The CLI prints `Hello, Ada!`. Packaging prints a `Next:` command for the
executable it built. Run that command with `Ada` as its argument to get the
same greeting from the binary. Then try `npm run demo -- Ada` in the same
directory. The demo interrupts a separate workflow during a timer, explicitly
replaces its stopped coordinator and resumes without repeating the first step.

## Keep work running

On Linux, use a non-root account with a systemd user manager. Have an administrator
enable lingering before you install the service. Without it, a Node-hosted
app refuses [service installation](docs/guides/cli/service.md); a [Cargo-built app](docs/guides/rust/upgrade.md#install-a-linux-service)
warns that the service will stop after the last logout. A Cargo build can also
[run at login on macOS](docs/guides/rust/upgrade.md#run-at-login-on-macos).

The [Linux handoff](docs/guides/recipient-preview.md) uses the Node-hosted
`steady-file` example. It checks a file twice, one minute apart. Once the
service is running, close the shell between checks, reconnect and inspect
the same run.

Both runtimes support schedules, authenticated webhooks and local MCP tools.
For [MCP in Rust](docs/guides/rust/mcp.md),
enable the `mcp` feature on `wharfie-resident` before building.

The runtimes use different stores and recovery commands. Choose the
[Node operator guide](docs/guides/cli-reference.md) or
[Rust operator guide](docs/guides/rust-operations.md) for the executable
you built. A run can't move between runtimes.

## Preview limits

Use sample data and a fresh data root or new deployment. **v0.0.20 had
[hosted checks only](docs/guides/recipient-preview.md#release-evidence)**:
no live AWS or Hetzner checks, operational soak or in-place upgrade from
v0.0.19. The tagged Rust SDK passed the Cargo replay check. The release
didn't include the [48-hour service test required for a Rust preview](docs/architecture/decisions/0051-rust-application-authoring.md#consequences).

Work stays on one trusted host. A crash can require explicit recovery.
Destroying a cloud host deletes its root-disk data.

## Find your next step

- [Quickstart](docs/guides/quickstart.md) — see how the hello-world CLI and its manifest fit together.
- [Installation](docs/guides/installation.md) — choose a builder and target. For AWS, install the matching companion before packaging. Use the GitHub download for v0.0.20 or [both candidate tarballs](packages/aws/README.md) for 0.0.21.
- [What's in development](docs/README.md#in-the-development-checkout) — additions since the preview and checkout experiments.
- [Contributing](contributing/contributing.md) · [Roadmap](ROADMAP.md) · [Architecture decisions](docs/architecture/decisions/README.md) · [Implementation checkpoints](llm/checkpoints/)
- [Give preview feedback](https://github.com/wharfie/wharfie/issues/new?template=preview-feedback.yml)

## Since v0.0.17

Rebuild older executables to get the
[fix for operator reads during writes](https://github.com/wharfie/wharfie/issues/183),
first published in v0.0.19. [v0.0.18](ROADMAP.md#release-state) was tagged
but never published.

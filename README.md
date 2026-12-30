# Wharfie

<img src="./docs/assets/beanie.svg" align="right" alt="" width="78">

Wharfie turns a TypeScript, JavaScript or Rust CLI into an executable you can share.
Run it with ordinary arguments, or give it a workflow and let a trusted Linux
server keep that work running after you disconnect. The recipient needs
neither Node nor your source tree.

**Writing Rust?** [Build and run with Cargo alone](docs/guides/rust-applications.md)
using the same Git tag or commit for both crates. You can also
[package a compiled program](docs/guides/native-applications.md) with the Node builder.

[Documentation](docs/README.md) · [v0.0.20 preview](https://github.com/wharfie/wharfie/releases/tag/v0.0.20) · [CI](https://github.com/wharfie/wharfie/actions/workflows/ci.yml)

## Try it

For the published preview (v0.0.20), [bring an existing CLI](docs/guides/existing-cli.md)
or follow the [quickstart](docs/guides/quickstart.md). The npm `preview`
channel is separate from `latest`.

**Testing the 0.0.21 candidate?** Use the starter and builder from the same
verified tarball. This needs no new npm release or Git tag. On macOS or glibc
Linux with Node 24.13.1, start in a directory containing only that tarball:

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
same greeting from the binary.

**To keep work running:** [build, share, and run the preview](docs/guides/recipient-preview.md).
That guide runs two file checks a minute apart. Close the submitting shell
between checks, reconnect, and inspect the result of the same run.

## Preview limits

Use sample data and a fresh data root or new deployment. **v0.0.20 had
[hosted checks only](docs/guides/recipient-preview.md#release-evidence)**:
no live AWS or Hetzner checks, operational soak or in-place upgrade from
v0.0.19. Each executable targets one platform and architecture. Persistent
services need a trusted Linux host with a systemd user manager. A crash can
require explicit recovery. Destroying a cloud host deletes its root-disk data.

## Find your next step

- [Quickstart](docs/guides/quickstart.md) — see how the hello-world CLI and its manifest fit together.
- [Installation](docs/guides/installation.md) — choose a builder, target, and release channel. The preview is separate from npm's `latest`.
- [CLI and runtime reference](docs/guides/cli-reference.md) — look up builder and packaged commands.
- [Contributing](contributing/contributing.md) · [Roadmap](ROADMAP.md) · [Architecture decisions](docs/architecture/decisions/README.md) · [Implementation checkpoints](llm/checkpoints/)
- [Give preview feedback](https://github.com/wharfie/wharfie/issues/new?template=preview-feedback.yml)

## Since v0.0.17

v0.0.19 and later include the [fix for operator reads during writes](https://github.com/wharfie/wharfie/issues/183).
Rebuild older executables to pick it up. [v0.0.18](ROADMAP.md#release-state)
was tagged but never published.

- [Bring an existing JS or TS CLI](docs/guides/existing-cli.md) with `wharfie app init` and optionally add a one-step workflow.
- [Package a native program](docs/guides/native-applications.md) with `wharfie.app.json`, including Rust activities alongside JS/TS.
- [Operate a Node-free Rust service](docs/guides/rust-operations.md) with the same executable you use locally.
- [Inspect work and schedules](docs/guides/operator-status.md) with `status` or [check an unattended worker](docs/guides/operator-status.md#check-an-unattended-worker) with `doctor`.
- [Back up and restore a stopped packaged app](docs/guides/backup-restore.md), [drain work before an update](docs/guides/graceful-updates.md), or [roll back a deployment](docs/guides/remote-recovery.md#roll-back-a-settled-deployment).

Checkout experiments: [JS/TS on the Rust resident and Linux runtime comparison](experiments/rust-runtime/README.md)
· [Trusted-node proof on one host](docs/guides/trusted-node-proof.md).

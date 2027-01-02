# Wharfie documentation

Wharfie packages your CLI and its workflow engine in one executable. Run
your CLI with ordinary arguments or use `<app> wharfie …` to start and
inspect durable work. You can try either runtime without a cloud account.

**Published preview: [v0.0.20](https://github.com/wharfie/wharfie/releases/tag/v0.0.20)**
([source `84bd9bc3`](https://github.com/wharfie/wharfie/commit/84bd9bc39e03fbf713055a4a59081c3283abb229)).
Start with sample data and a fresh data root or new deployment. See
[what was tested](#preview-boundaries) and [what changed after the tag](#in-the-development-checkout).

## Find the right guide

| Task | Node-hosted application | Node-free Rust application |
| --- | --- | --- |
| Build your first executable | [JS/TS quickstart](guides/quickstart.md) or [bring an existing CLI](guides/existing-cli.md) | [Count words and replay the result](guides/rust-applications.md) |
| Install a worker | [Linux handoff and cleanup](guides/recipient-preview.md) | [Linux service](guides/rust/upgrade.md#install-a-linux-service) or [macOS login worker](guides/rust/upgrade.md#run-at-login-on-macos) |
| Look up operator commands | [CLI and runtime reference](guides/cli-reference.md) | [Rust operations](guides/rust-operations.md) |
| Check a worker | [Status and doctor](guides/operator-status.md) | [Health and run history](guides/rust/health.md) |
| Inspect a run | [History, logs and output](guides/cli/inspection.md) | [Named runs and results](guides/rust-operations.md#choose-how-to-run-work) |
| Recover after a crash | [Local coordinator](../src/cli/README.md#recover-a-local-coordinator) or [cloud deployment](guides/remote-recovery.md) | [Stopped coordinator](guides/rust-operations.md#recover-a-stopped-coordinator) |
| Back up a stopped application | [Backup and restore](guides/backup-restore.md) | [Backup and restore](guides/rust-operations.md#back-up-and-restore-one-application) |

**Choose the runtime before starting durable work.** The Node host uses
LMDB and the Rust host uses SQLite. Give them separate data roots. A run
can't resume on the other host, even with the same workflow definition.

For a full handoff, [build, share, and run the preview](guides/recipient-preview.md).
Transfer `steady-file` to a Linux account without Node, disconnect between
two file checks and verify the same run on return.
[Share your results](https://github.com/wharfie/wharfie/issues/new?template=preview-feedback.yml).

## Preview boundaries

**v0.0.20 passed [hosted checks only](guides/recipient-preview.md#release-evidence).**
These included public downloads, a disposable Linux service account and a
Cargo project outside the checkout that replayed a recorded result. There
was no live AWS or Hetzner check, operational soak or in-place upgrade from
v0.0.19. The published 48-hour soak result belongs to v0.0.17.

The v0.0.20 tag includes the Rust SDK source. The Cargo replay check
doesn't replace the [48-hour service test required for a Rust preview](architecture/decisions/0051-rust-application-authoring.md#consequences).

Wharfie is experimental. Use one trusted host per installation. Match the
executable to the recipient's platform and architecture (macOS or glibc
Linux, no Windows packaging). Neither runtime needs a separate Node install
on the recipient. Linux user services need a running systemd user manager.
Have an administrator enable lingering for the account first. The Node host
refuses `service install` without it. The Rust host warns, but its service
stops at your last logout.

Closing a submitting shell leaves work with the resident service. A resident
crash or host reboot can require explicit coordinator inspection and recovery;
reconnecting alone does not replace a live coordinator. Preserve the
application's data and, for cloud deployments, the controller's deployment
journal and SSH authority. Destroying a cloud host removes its root-disk data.
This preview does not provide automatic recovery from loss of that disk.

For older executables, check the [release history](../ROADMAP.md#release-state)
and [historical v0.0.17 guides](https://github.com/wharfie/wharfie/tree/26f5664eec01ebbbbd9adce5bb76b7e498b4f473/docs/guides).

## Builder and packaged commands

[Install the Node builder](guides/installation.md) as `@wharfie/wharfie@0.0.20`
from npm (`preview`, not `latest`). `wharfie app` and `wharfie ops` run on the
builder. Rebuild your application to change the embedded operator.

### Build a Node-hosted app

- [Generate a manifest](guides/existing-cli.md) with `wharfie app init` or [define activities and workflows](guides/application-structure.md) yourself.
- [Package SQL, templates and npm dependencies](guides/package-inputs.md) and check which local programs the app needs.
- [Package a compiled program](guides/native-applications.md) with `wharfie.app.json`. SDK authors can use the [native activity protocol](guides/native-activity-protocol.md).
- [Serve local MCP tools](guides/cli/mcp.md) over stdio or [start workflows from authenticated webhooks](guides/workflow-webhooks.md).
- [Run a resumable batch](guides/resumable-batches.md) with a checkpoint per item and a check for uncertain effects.

### Operate a Node-hosted app

- [Start a workflow](guides/cli/workflows.md), [deliver a signal](guides/cli/signals.md) or [recover or cancel a run](guides/cli/recovery.md).
- [Supervise a worker](guides/cli/resident.md#supervise-one-packaged-worker), [check its health](guides/operator-status.md#check-an-unattended-worker) and [detect stale or failed work](guides/workload-health.md) even when the worker is healthy.
- [Run a schedule now](guides/run-now.md) or [hand off schedules between revisions](guides/cli/resident.md#pause-drain-and-switch-revisions).
- [Install and manage a Linux service](guides/cli/service.md) or [deploy a JS/TS app to AWS or Hetzner](guides/recipient-preview.md#optional-provision-an-aws-or-hetzner-host). For AWS, install the [matching companion](guides/installation.md#aws-deployment-companion) from GitHub before you package. Native packages don't support `--self-deployable`.
- [Drain before updating](guides/graceful-updates.md) or [roll back a settled deployment](guides/remote-recovery.md#roll-back-a-settled-deployment).

## Rust applications

[Use the Rust SDK](guides/rust-applications.md) with `wharfie-app` and
`wharfie-resident` pinned to the same `v0.0.20` Git tag. Build on the target
platform (macOS on Apple silicon or glibc Linux on x64 or arm64) with
Rust 1.100.1 and a C toolchain. The crates aren't on crates.io.

- [Start or queue work](guides/rust-operations.md#choose-how-to-run-work) and inspect it by name.
- [Configure activity settings and external tools](guides/rust/settings.md) or [serve local MCP tools](guides/rust/mcp.md) with the `mcp` feature enabled.
- [Set up schedules and webhooks](guides/rust/triggers.md) or [manage runtime jobs](guides/rust-operations.md#operate-runtime-jobs).
- [Upgrade or roll back](guides/rust/upgrade.md#upgrade-or-roll-back) and [resolve uncertain writes](guides/rust-operations.md#protect-writers-and-settle-unknown-outcomes).

## In the development checkout

**[0.0.21 candidate](guides/preview-release.md#check-the-0021-candidate), not in v0.0.20:**
rebuild your Rust app with both crates pinned to the same candidate commit to
[inspect local MCP usage](guides/rust/mcp.md#inspect-local-mcp-usage)
or [find a schedule that keeps failing](guides/rust/health.md#find-a-schedule-that-keeps-failing).
For the Node builder, [test the matching starter and tarball](../README.md#try-it).

For a **Node-hosted** app that runs from the checkout's
[macOS login profile](guides/cli/resident.md#bind-a-macos-login-worker),
use the [contributor toolchain](../contributing/contributing.md) and the
[upgrade preflight](guides/macos-upgrade.md) to check packages, calendars,
separate jobs and app permissions. This doesn't apply to a Rust login worker:
[run `service install` from the new build](guides/rust/upgrade.md#run-at-login-on-macos).

These experiments are outside the preview:

- [Run JS/TS on the Rust resident](../experiments/rust-runtime/README.md#build-and-run-a-javascript-application) and compare the [Linux measurements](../experiments/rust-runtime/README.md#linux-results). Node remains the JS/TS package default.
- [Write a portable handler in Blood](../sdk/blood/README.md). It passes the engine-free SDK kit but doesn't run on an engine yet.
- [Run the trusted-node proof](guides/trusted-node-proof.md). Separate processes on one host exercise worker loss and rejoin. See the [roadmap](../ROADMAP.md) for the remaining work on cross-host recovery.
- [Check Rust edits over SSH](../experiments/builders/candidate.md) for the `count-words` example or a registered Marginal build. Use a named Linux host or the [Marginal worker pilot](../experiments/builders/hetzner/README.md). [CodeBuild](../experiments/builders/serverless/README.md) is limited to offline previews.

## Maintainers and contributors

- [Source layout](../src/README.md) and [task index](../AGENTS.md): find the code, tests and guide for the decision you need to change.
- [Development validation](guides/development-validation.md): clean installs,
  required checks, and retained failure reports.
- [Single-host developer preview](guides/developer-preview.md): package the
  checkout and test it on a separate Linux target.
- [Preview releases](guides/preview-release.md): package identity, provenance,
  publication, and recipient gates.
- [Live deployment acceptance](guides/live-deployment-acceptance.md): disposable
  provider runs and independent cleanup evidence.
- [Deployment journal capacity](guides/deployment-journal-capacity.md): limits,
  refusal behavior, and recovery reserve.
- [Docs site runbook](guides/docs-site.md): how to publish, verify, or roll back
  the live landing page and check its legacy routes.
- [Architecture decisions](architecture/decisions/README.md),
  [product direction](product/magnetic-first-run.md), and
  [implementation checkpoints](../llm/checkpoints/): design and historical
  evidence. Check each checkpoint's date and source before applying its claims
  to a release.

The old Athena/table product and its installers are retired. The landing page
at <https://docs.wharfie.dev/> links to these repository guides. It is
published separately from this repository and can lag behind it; when it does,
share the recipient guide above with testers directly.

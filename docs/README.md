# Wharfie documentation

Wharfie turns a TypeScript, JavaScript or Rust CLI into a portable executable, then
lets that application run as a persistent service on a trusted Linux machine.

**Start with [Build, share, and run a preview](guides/recipient-preview.md).**
It follows one application from a fresh builder to a recipient without Node,
through a durable timer, reconnect, and cleanup. Use an existing Linux server
first, or follow its optional AWS and Hetzner routes.

The published preview is
[v0.0.20](https://github.com/wharfie/wharfie/releases/tag/v0.0.20), built from
[`84bd9bc39e03fbf713055a4a59081c3283abb229`](https://github.com/wharfie/wharfie/commit/84bd9bc39e03fbf713055a4a59081c3283abb229).
Install `@wharfie/wharfie@0.0.20` from npm (`preview`, not `latest`).
The matching AWS companion is a GitHub release download only.
[v0.0.18](../ROADMAP.md#release-state) was tagged but never published.

## Find the right guide

| Task                                               | Guide                                                                                           |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Build a CLI, share it, and keep it running         | [Recipient preview](guides/recipient-preview.md)                                                |
| Install the builder or matching AWS companion      | [Installation](guides/installation.md)                                                          |
| Write a JS or TS application                       | [Quickstart](guides/quickstart.md) and [application structure](guides/application-structure.md) |
| Write a Rust application with Cargo                | [Rust SDK and worked example](guides/rust-applications.md)                                      |
| Inspect and recover a crashed cloud deployment     | [Remote recovery](guides/remote-recovery.md)                                                    |
| Operate an existing Linux service                  | [Single-host developer preview](guides/developer-preview.md)                                    |
| Look up source and packaged commands (development) | [CLI and runtime reference](guides/cli-reference.md)                                            |
| Share what worked or where you got stuck           | [Preview feedback](https://github.com/wharfie/wharfie/issues/new?template=preview-feedback.yml) |

These guides follow the development checkout. For a v0.0.17 executable, use
the [historical v0.0.17 guides](https://github.com/wharfie/wharfie/tree/26f5664eec01ebbbbd9adce5bb76b7e498b4f473/docs/guides).

## Preview boundaries

Wharfie is experimental and breaking changes are expected. Use disposable
hosts and sample data. Persistent service operation currently requires Linux
with a working systemd user manager. Generated applications do not require
Node on the recipient; their platform and architecture must match the package.
Windows packaging is unsupported.

Closing a submitting shell leaves work with the resident service. A resident
crash or host reboot can require explicit coordinator inspection and recovery;
reconnecting alone does not replace a live coordinator. Preserve the
application's data and, for cloud deployments, the controller's deployment
journal and SSH authority. Destroying a cloud host removes its root-disk data.
This preview does not provide automatic recovery from loss of that disk.

**v0.0.20: hosted checks only.** No live AWS or Hetzner checks, operational
soak or in-place upgrade from v0.0.19. Use a fresh data root or a new
deployment. The [48-hour soak](guides/recipient-preview.md#release-evidence)
applies only to v0.0.17.

## Builder and packaged commands

The v0.0.20 Node builder includes the [LMDB concurrency fix](https://github.com/wharfie/wharfie/issues/183)
and the Node features below. Rebuild the application to get new packaged
commands. `wharfie app` and `wharfie ops` run on the builder; `<app> wharfie …`
runs the embedded operator.

- [Bring an existing JS or TS CLI](guides/existing-cli.md) — generate a manifest with builder-only `wharfie app init`, then optionally add one durable operation.
- [Package a native program](guides/native-applications.md) — describe a compiled Rust, C or Go program in `wharfie.app.json` and ship one executable, with optional durable steps and no JavaScript. SDK authors can use the [activity protocol](guides/native-activity-protocol.md).
- [Serve local MCP tools](guides/cli-reference.md#serve-local-mcp-tools) — expose selected activities and workflows from a packaged app over stdio.
- [Start a workflow from a webhook](guides/workflow-webhooks.md) — authenticate a POST and retry the same delivery after a lost reply.
- [Package SQL, templates and npm packages](guides/package-inputs.md) — list what an app embeds with `wharfie app prepare-inputs`, and check the local programs it needs with `<app> wharfie inputs`.
- [Set deadlines, writer groups and calendars](guides/application-structure.md) — limit an activity's run time, hold conflicting writers and schedule work in a time zone.
- [Run a batch that can stop and resume](guides/resumable-batches.md) — work through your own queue within a time limit, with a checkpoint per item and a check for uncertain effects.
- [Supervise a local packaged worker](guides/cli-reference.md#supervise-one-packaged-worker) or [hand off schedules](guides/cli-reference.md#pause-drain-and-switch-revisions) between revisions.
- [Inspect worker status](guides/operator-status.md) — see which revision is serving, what blocks a switch and when schedules are due (`wharfie ops status` or `<app> wharfie status`).
- [Run a schedule now](guides/run-now.md) — start a coalescing schedule on demand or join the run already doing its work (`wharfie ops run-now` or `<app> wharfie run-now`).
- [Check resident health](guides/operator-status.md#check-an-unattended-worker) — use `doctor` for an unattended worker and `--require-supervisor` to check its local parent.
- [Report workload health](guides/workload-health.md) — declare what counts as fresh, and see stale, partial and failed work even when the worker is healthy.
- [Back up and restore](guides/backup-restore.md) — export a stopped packaged app (`<app> wharfie backup` / `restore`) and recover to a new data root after fencing the original.
- [Drain before updating](guides/graceful-updates.md) — let accepted work finish on the installed release before switching a packaged service or deployment. A v0.0.17 release can't drain.
- [Roll back a settled deployment](guides/remote-recovery.md#roll-back-a-settled-deployment) — return to the retained guest release and recover an interrupted rollback.

## Rust applications

[Use the Rust SDK](guides/rust-applications.md#write-the-program) from the
`v0.0.20` Git tag or a local checkout. [Operate the Node-free executable](guides/rust-operations.md)
or package a compiled program with the v0.0.20 Node builder.

## In the development checkout

**Not in v0.0.20:** for the Rust resident, [inspect local MCP usage](guides/rust-operations.md#inspect-local-mcp-usage)
and [find a schedule that keeps failing](guides/rust-operations.md#find-a-schedule-that-keeps-failing).

To [upgrade a macOS login worker](guides/macos-upgrade.md), use the
[contributor toolchain](../contributing/contributing.md) and the checkout's
preflight script to check packages, calendars, separate jobs and app permissions.

**Checkout experiments (not generally available):** try the
[JS/TS bridge to the Rust resident](../experiments/rust-runtime/README.md#build-and-run-a-javascript-application) and its
[Linux comparison](../experiments/rust-runtime/README.md#paired-linux-proof),
or [run the trusted-node proof](guides/trusted-node-proof.md). The latter
uses separate processes on one host. None of them is part of the published
preview; see the [roadmap](../ROADMAP.md) for the evidence still needed before
changing runtimes or enabling public failover.

## Maintainers and contributors

- [Development validation](guides/development-validation.md): clean installs,
  required checks, and retained failure reports.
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

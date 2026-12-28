# Wharfie documentation

Wharfie turns a TypeScript, JavaScript or Rust CLI into a portable executable, then
lets that application run as a persistent service on a trusted Linux machine.

**Start with [Build, share, and run a preview](guides/recipient-preview.md).**
It follows one application from a fresh builder to a recipient without Node,
through a durable timer, reconnect, and cleanup. Use an existing Linux server
first, or follow its optional AWS and Hetzner routes.

The published preview is
[v0.0.17](https://github.com/wharfie/wharfie/releases/tag/v0.0.17), built from
[`ea93520d91d9020d8a192fd1fa0fa5779d6e02ad`](https://github.com/wharfie/wharfie/commit/ea93520d91d9020d8a192fd1fa0fa5779d6e02ad).
The guide pins the matching downloads and checksums. npm's `preview` channel is
separate from `latest`. The [v0.0.18 candidate](../ROADMAP.md#release-state)
was never published. Use the exact version or source commit when reporting results.

## Find the right guide

| Task                                               | Guide                                                                                           |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Build a CLI, share it, and keep it running         | [Recipient preview](guides/recipient-preview.md)                                                |
| Install the builder or matching AWS companion      | [Installation](guides/installation.md)                                                          |
| Write a JS or TS application                       | [Quickstart](guides/quickstart.md) and [application structure](guides/application-structure.md) |
| Write a Rust application (development)             | [Rust SDK and worked example](guides/rust-applications.md)                                      |
| Inspect and recover a crashed cloud deployment     | [Remote recovery](guides/remote-recovery.md)                                                    |
| Operate an existing Linux service                  | [Single-host developer preview](guides/developer-preview.md)                                    |
| Look up source and packaged commands (development) | [CLI and runtime reference](guides/cli-reference.md)                                            |
| Share what worked or where you got stuck           | [Preview feedback](https://github.com/wharfie/wharfie/issues/new?template=preview-feedback.yml) |

These guides follow the development checkout, so some describe commands that
v0.0.17 doesn't have. For the published preview, use the
[guides reviewed for v0.0.17](https://github.com/wharfie/wharfie/tree/26f5664eec01ebbbbd9adce5bb76b7e498b4f473/docs/guides).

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

Published-download and recipient acceptance passed for v0.0.17, and so did a
48-hour operational soak on AWS and Hetzner. Unfamiliar-tester acceptance is
still pending. Operator commands that run while the service writes have a
[known issue](guides/recipient-preview.md#known-issue-operator-commands-while-the-service-writes)
in this preview. The
[handoff's evidence record](guides/recipient-preview.md#release-evidence) keeps
these boundaries next to the version being tested.

## In the development checkout

In addition to the LMDB concurrency fix (`#181`, `#182`, tagged in unpublished
`v0.0.18`) and the `tar` 8 upgrade (`#213`), these features came after v0.0.17.
Use the [contributor toolchain](../contributing/contributing.md) and rebuild
the application to get new packaged commands. `wharfie app` and `wharfie ops`
run on the builder; `<app> wharfie …` runs the embedded operator.

- [Write an application in Rust](guides/rust-applications.md) — build a CLI, durable input mapper and typed activities with Cargo. [Operate the Node-free executable](guides/rust-operations.md) or package it with the checkout's Node builder.
- [Bring an existing JS or TS CLI](guides/existing-cli.md) — generate a manifest with builder-only `wharfie app init`, then optionally add one durable operation.
- [Package a native program](guides/native-applications.md) — describe a compiled Rust, C or Go program in `wharfie.app.json` and ship one executable, with optional durable steps and no JavaScript. SDK authors can use the [activity protocol](guides/native-activity-protocol.md).
- [Serve local MCP tools](guides/cli-reference.md#serve-local-mcp-tools) — expose selected activities and workflows from a packaged app over stdio.
- [Start a workflow from a webhook](guides/workflow-webhooks.md) — authenticate a POST and retry the same delivery after a lost reply.
- [Package SQL, templates and npm packages](guides/package-inputs.md) — list what an app embeds with `wharfie app prepare-inputs`, and check the local programs it needs with `<app> wharfie inputs`.
- [Set deadlines, writer groups and calendars](guides/application-structure.md) — limit an activity's run time, hold conflicting writers and schedule work in a time zone.
- [Run a batch that can stop and resume](guides/resumable-batches.md) — work through your own queue within a time limit, with a checkpoint per item and a check for uncertain effects.
- [Supervise a local packaged worker](guides/cli-reference.md#supervise-one-packaged-worker) or [hand off schedules](guides/cli-reference.md#pause-drain-and-switch-revisions) between revisions.
- [Upgrade a macOS login worker](guides/macos-upgrade.md) — check packages, calendars, separate jobs and app permissions before replacing or rolling back.
- [Inspect worker status](guides/operator-status.md) — see which revision is serving, what blocks a switch and when schedules are due (`wharfie ops status` or `<app> wharfie status`).
- [Run a schedule now](guides/run-now.md) — start a coalescing schedule on demand or join the run already doing its work (`wharfie ops run-now` or `<app> wharfie run-now`).
- [Check resident health](guides/operator-status.md#check-an-unattended-worker) — use `doctor` for an unattended worker and `--require-supervisor` to check its local parent.
- [Report workload health](guides/workload-health.md) — declare what counts as fresh, and see stale, partial and failed work even when the worker is healthy.
- [Back up and restore](guides/backup-restore.md) — export a stopped packaged app (`<app> wharfie backup` / `restore`) and recover to a new data root after fencing the original.
- [Drain before updating](guides/graceful-updates.md) — let accepted work finish on the installed release before switching a packaged service or deployment. A v0.0.17 release can't drain.
- [Roll back a settled deployment](guides/remote-recovery.md#roll-back-a-settled-deployment) — return to the retained guest release and recover an interrupted rollback.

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

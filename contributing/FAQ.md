# FAQ

## What is Wharfie?

Wharfie turns a TypeScript, JavaScript or Rust CLI into an executable you
can share. Use it locally or leave work with a service on a trusted host.
The same executable lets you check which steps finished and what needs
attention when you reconnect.

## What works today?

The [published preview](../ROADMAP.md#release-state) supports single-host
workflows with activities, timers and signals. Both runtimes support
schedules, authenticated webhooks, local MCP tools and Linux user services.
For [Rust MCP tools](../docs/guides/rust/mcp.md),
enable the `mcp` feature on `wharfie-resident` when building.
The Rust operator can also install a
[macOS login worker](../docs/guides/rust/upgrade.md#run-at-login-on-macos).
Ordinary arguments run your application; `<app> wharfie …`
selects its operator. In the [Node CLI](../docs/guides/cli-reference.md),
`wharfie app` builds applications and `wharfie ops` operates them from source.

v0.0.20 passed [hosted checks](../docs/guides/recipient-preview.md#release-evidence)
only. Use sample data and a fresh data root or deployment. The live
AWS and Hetzner soak was for v0.0.17. An in-place upgrade from v0.0.19
hasn't been verified. The tagged Rust SDK passed result replay, but the
release didn't include the [required Rust service soak](../docs/architecture/decisions/0051-rust-application-authoring.md#consequences).

## How do `inspect`, `recover`, and `cancel` differ?

On the Node host:

- [`inspect --run-id <run-id>`](../docs/guides/cli/inspection.md) reads the
  run's history without disclosing its output or changing state.
- [`recover`](../docs/guides/cli/recovery.md#recover-a-stopped-attempt)
  requires `--confirm-runner-stopped` after all prior runners have stopped.
  It can release an unstarted claim or mark an abandoned attempt `UNCERTAIN`.
  It doesn't replay application code.
- [`cancel`](../docs/guides/cli/recovery.md#cancel-a-run) requests a stop.
  A running manual attempt needs its live owner.
  A workflow can also be cancelled while queued or waiting for a timer or
  signal. Reuse the same `--request-id` after a lost reply. Cancellation
  doesn't undo committed writes or settle an uncertain outcome.

On the [Rust host](../docs/guides/rust-operations.md#choose-how-to-run-work),
address runs by `--name`. See [cancellation](../docs/guides/rust-operations.md#cancel-a-run)
and [coordinator recovery](../docs/guides/rust-operations.md#recover-a-stopped-coordinator).

## Is this the old Athena and table framework?

No. Wharfie v1 is abandoned. Its Athena, table, source, model, and ETL APIs are
not part of the current product, and no backward compatibility is promised.

## Is Wharfie a general cloud infrastructure-as-code tool?

No. The packaged AWS lifecycle uses the operator's normal AWS credential chain.
The packaged Hetzner lifecycle reads ambient `HCLOUD_TOKEN`. Credentials are
never accepted as command arguments. These commands preview and create one
Linux node with restricted SSH access and application state on its root disk.
Provider-native application infrastructure remains application code or external
IaC.

Package a JS/TS application with `wharfie app package --self-deployable`
to use `preview`, `apply`, `status`, `update`, `rollback`, `recover`, `exec`
and confirmed `destroy` through its executable. AWS needs the
[matching companion](../docs/guides/installation.md#aws-deployment-companion)
at build time. Keep the controller journal and SSH identity for
[recovery](../docs/guides/remote-recovery.md). Destroying a host deletes
its root-disk data.

## Does Wharfie require a hosted control plane?

No. Local and single-host operation require no external Wharfie service.

## What does “mesh” mean here?

A Wharfie mesh is a small set of explicitly enrolled, mutually trusted nodes.
It is not a trustless, Byzantine, or internet-scale peer-to-peer network. The
[trusted-node tests](../docs/guides/trusted-node-proof.md) run separate
processes on one machine. There is no public cross-host failover.

## Does Wharfie guarantee exactly-once execution?

No. Durable work can use at-least-once dispatch while fencing which attempt
may commit Wharfie-managed state. An external exactly-once claim is possible
only when a managed effect adapter and its destination atomically enforce a
stable effect identity. Ambiguous unmanaged effects must be exposed for
reconciliation instead of silently retried. The Rust host can repeat
[explicitly retryable work](../docs/guides/rust-operations.md#recover-a-stopped-coordinator)
after an interruption.

## Which languages are supported?

Use [TypeScript or JavaScript](../docs/guides/application-structure.md) with
the Node builder or [Rust](../docs/guides/rust-applications.md) with Cargo.
You can also [package a compiled program](../docs/guides/native-applications.md)
with Node, including mixed native and JS/TS activities. The Node and Rust
hosts use different stores and recovery procedures. Don't share data roots
or switch hosts under a run.

## Do target machines need Node installed?

No. Node packages embed Node; Cargo-built Rust applications don't use it
at all. Match the executable to the recipient's platform and architecture.
The [standalone Wharfie CLI download](../docs/guides/preview-release.md)
is a separate, provider-free build for Linux x64 glibc.

## Where is the canonical scope?

Read the [project charter](../PROJECT.md) for the public concepts, boundaries,
and semantics, then the [roadmap](../ROADMAP.md) for the delivery sequence.

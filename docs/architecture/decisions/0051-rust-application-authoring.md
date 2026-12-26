# 0051 — Rust application authoring

**Status:** Accepted · **Date:** 2026-12-26 · **Amends:** [0005](0005-typescript-and-component-boundary.md)

## Context

An application author can now write the CLI, its durable argument mapper and
all activities in Rust. The [SDK](../../guides/rust-applications.md) can run
the same handlers under two hosts. Choosing an authoring language and choosing
the process that owns the ledger are separate decisions.

## Decision

Support Rust alongside TypeScript/JavaScript. Maintain the SDK, a working
example, the author guide and end-to-end tests in this repository. Keep one
workflow model and one packaged operator interface, `<app> wharfie …`.

Support **Node-free Rust** as a first-class runtime. Cargo builds an executable
with the [resident](../../../sdk/rust/resident), SQLite and the application.
Neither building it nor running it requires Node. The executable bytes and
embedded manifest identify the revision. The [operator guide](../../guides/rust-operations.md)
describes how to keep work running and recover it on one trusted host.

The default host for the package builder is Node. Cargo produces a target-specific executable.
The builder validates the executable and [JSON manifest](../../guides/native-applications.md)
without running the program, then translates the entrypoints into the existing
v4 application model. The revision covers the program bytes and adapters.
A package may mix native and JS/TS entrypoints. The recipient runs one file
with the host inside it.

The host owns admission, timers, leases, cancellation, fencing and commits.
Each native activity attempt runs in a fresh process using
[Activity Protocol v1](../../guides/native-activity-protocol.md). A missing
or malformed reply after work may have started cannot establish success or
authorize a retry. Writing to an external system from Rust is unmanaged.
The protocol also admits other compiled programs; it does not commit Wharfie
to maintaining an SDK or compiler for every language.

## Consequences

- **Source support and releases are distinct.** The Rust SDK is a checkout
  dependency. Node-hosted packaging does not support `--self-deployable` or managed
  effects for native activities. Document these limits with the authoring
  instructions. Before advertising Rust in a preview, verify the SDK and
  builder together from a clean consumer project, run the relocated package
  on the advertised targets, and pass the same recovery, update, rollback
  and 48-hour service soak checks as the JS/TS example.
- **Exercise both hosts.** Run the SDK's `steady-file` workflow on both.
  Stop it at its timer, change the file and resume. Require the original
  observation, exactly two attempts and a replay that needs no input file.
  Each host uses its own store and recovery commands.
- **Test the Node-free contract independently.** Block Node and npm on Linux
  x64, Linux arm64 and macOS arm64. Build an external Cargo consumer from the
  guide, relocate its executable and exercise its CLI, mapper, worker and replay.
  Exercise crash recovery, update and rollback under systemd on Linux and
  launchd on macOS.
- **Evaluate schedules in the resident.** Bind calendar decisions and webhook
  deliveries to the run they start in one fenced transaction. Use the same
  cron and daylight-saving rules as the Node host, with time zone data
  compiled into the executable. Report its version for upgrade review.
  Carry unchanged progress through handoff and require an explicit reset
  for every added, changed or removed schedule ([0047](0047-local-admission-and-scheduled-revision-handoff.md)).
  Record a verified macOS GUI login with the run that satisfies it, including
  a catch-up run ([0048](0048-calendar-and-login-observation.md)).
- **Fence the local store.** Upgrade or roll back only at a paused, quiescent
  revision boundary. Keep the original revision on every retained run.
  Direct Rust activities can opt into managed `application-state` writes.
  Bind the destination to its control store and back them up together. A
  verified write receipt alone cannot establish an activity's outcome.
- **Keep storage host-specific.** A shared protocol doesn't make SQLite and
  the Node host's stores interchangeable. Never switch hosts under a live or
  retained run. The [JS/TS bridge and Linux comparison](../../../experiments/rust-runtime/README.md)
  evaluate a separate question: hosting JavaScript on the Rust resident.

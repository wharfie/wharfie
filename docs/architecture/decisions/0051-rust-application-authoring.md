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

The default host is Node. Cargo produces a target-specific executable.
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
  dependency. Native packaging does not support `--self-deployable` or managed
  effects for native activities. Document these limits with the authoring
  instructions. Before advertising Rust in a preview, verify the SDK and
  builder together from a clean consumer project, run the relocated package
  on the advertised targets, and pass the same recovery, update, rollback
  and 48-hour service soak checks as the JS/TS example.
- **Exercise both hosts.** Run the SDK's `steady-file` workflow on both.
  Stop it at its timer, change the file and resume. Require the original
  observation, exactly two attempts and a replay that needs no input file.
  Each host uses its own store and recovery commands.
- **Keep the [Rust resident](../../../experiments/rust-runtime/README.md)
  experimental.** Its SQLite store is bound to one exact revision. Do not
  switch an existing installation between hosts. Changing the default needs
  evidence for storage compatibility, recovery across revisions, service
  upgrades and rollback, operator and workflow parity, and the
  [Linux comparison](../../../ROADMAP.md#in-parallel-measure-the-rust-resident).

# 0052 — Two conforming engines and five authoring front ends

**Status:** Proposed · **Date:** 2027-01-01 · **Would amend:** [0005](0005-typescript-and-component-boundary.md), [0051](0051-rust-application-authoring.md)

## Context

The [charter](../../../PROJECT.md#engine-direction) freezes new features in Node orchestration.
Authoring a JavaScript application must remain possible without maintaining a
third evolving implementation of durable execution. The Rust resident exists.
The proposed Blood engine would need its own implementation and verification.

## Decision proposed

- Implement orchestration independently in Rust and Blood. Select one engine
  per artifact and store. Each owns its ledger, fencing and scheduler. Neither
  calls the other to decide transitions, schedule attempts, recover, reconcile
  or produce operator answers. Do not generate a shared state machine.
  Blood may bind SQLite, libc and narrow OS primitives. A shim must not
  implement Wharfie policy or delegate it to another engine.
- Develop five authoring front ends (Rust, JS/TS, Blood, Go, Python). Each
  targets both engines through the same data contract and activity protocol.
  Language selection does not choose authority or persistence semantics.
- Make a reviewed versioned specification and executable examples normative.
  An engine's output never defines the other engine's expected output. Keep
  [outcome and effect semantics](0004-logical-outcomes-and-effects.md) and
  [Activity Protocol v1](0010-versioned-activity-attempt-protocol.md).
  Specify a process contract separately from frame semantics. Resolve conflicts
  explicitly before claiming conformance. Changes to wire semantics require
  a new protocol version. Existing releases retain their behavior.
- Share fixtures, a test driver, packaging inputs, wire descriptions and
  proven third-party libraries. Keep independent engine implementations,
  schemas, data roots and recovery paths. A matching result is not permission
  to take over a foreign database or resume a run on another engine.
- Preserve Node as the package builder's default host and the supported
  Node-free Cargo path. Switching defaults, converting retained data and
  retiring support are separate decisions.

## Consequences

We pay for two schedulers, storage integrations, crash matrices and release
trains to obtain independently checkable implementations. This is deliberate:
a Blood SDK backed only by Rust would not satisfy this decision. A third
coordinator in an SDK or compatibility shim would defeat it. New behavior
starts with a common contract change and negative cases. A feature may be
experimental on one engine but becomes portable only after both pass.

The [delivery plan](../dual-engine-plan.md) separates the initial local
contract from services, provider deployment and eventual distributed work.
Its [first milestone](../dual-engine-first-proof.md) can proceed as an
experiment. Before sealing the portable contract, record the disposition
of existing [identity](0008-immutable-identity-spine.md),
[cancellation and reconciliation](0013-durable-cancellation-and-evidence-reconciliation.md),
[continuation](0019-persisted-linear-workflow-continuations.md),
[log durability](0022-durable-activity-log-append.md),
[log disclosure](0023-sensitive-activity-log-disclosure.md),
[receipt](0028-versioned-durable-operation-receipts.md),
[packaging](0030-versioned-application-package-receipt.md),
[output disclosure](0031-verified-sensitive-run-output.md) and
[coordinator epoch authority](0033-explicit-coordinator-epoch-authority.md)
rules. This proposal alone does not supersede those decisions.

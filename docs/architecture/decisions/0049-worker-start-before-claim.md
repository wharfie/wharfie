# 0049 — Start a workflow activity worker before claiming its run

**Status:** Proposed; implemented in the candidate · **Date:** 2026-12-26

## Context

A resident recorded an attempt as `STARTED`, then created its worker thread
and gave it five seconds to report `ready`. A busy, swapping host took
longer. The handler had not been called, but the attempt was already
uncertain under
[0013](0013-durable-cancellation-and-evidence-reconciliation.md). With the
writer groups of [0045](0045-retiring-unknown-workflow-attempts.md), every
later writer then waited for an operator.

`startFrame: "not-sent"` is not enough to release that attempt. The runner
evaluates the bundle before `ready`, and module initialization can have
external effects. A retry based on that diagnostic could repeat them.

## Decision

Split startup at the point where application code first becomes reachable.

1. Before claiming a packaged workflow activation, prepare its sandbox,
   create its worker and wait for the trusted runner's greeting. Allow 60
   seconds. The host has not sent the bundle. External package files may be
   extracted; none of their code is loaded.
2. If that fails, claim nothing. Stop the worker, write one line to the
   resident's stderr, wait five seconds and return the unchanged activation.
   The run stays `RUNNABLE` at the same version and generation. This is the
   same treatment as an unavailable node in
   [trusted-node placement](../../guides/trusted-node-proof.md).
3. Otherwise claim, record `STARTED`, and only then send the bundle to that
   worker. The worker serves this attempt alone. If it exited while idle,
   start another in its place, since it had received nothing either.

Bundle loading after `STARTED` keeps its conservative classification. Raise
its limit from five to 60 seconds. It exists to stop a bundle that hangs
while loading, not to measure the host. An activity's `timeoutMs` still
includes it.

An unconfirmed exit of a worker that never received a bundle does not close
the coordinator session. No application code can outlive the owner there.

## Consequences

A host that cannot start threads retries without a limit, about once every
five seconds after each failure. The run is visible as runnable, not
blocked, so `wharfie doctor` alone does not report it. Watch due schedules
or application freshness as well. The resident is serial: other work waits
behind the same shortage. Cancellation applies to the unclaimed run directly.

Other preparation failures, such as an unreadable embedded asset, are not
retried here. They fail after `STARTED` as before, where they are recorded.

Not covered: manual activities, source execution, attempts on a remote
trusted node, and the five-second limits on confirming worker exit and
removing scratch. A slow exit after a completed handler can still leave an
uncertain attempt.

No ledger event, protocol frame or persisted diagnostic changes. Existing
blocked attempts are unaffected and still need reconciliation or retirement.

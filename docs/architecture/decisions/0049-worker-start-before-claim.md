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
   create its worker and wait up to 60 seconds for the trusted runner's
   greeting. The host has not sent the bundle. External package files may be
   extracted; none of their code is loaded.
2. If the worker does not start or greet, claim nothing. Stop the worker, write one line to the
   resident's stderr, wait five seconds and return the unchanged activation.
   The run stays `RUNNING` at the same version, and its current step stays
   `RUNNABLE` at the same generation. This is the same treatment as an
   unavailable node in [trusted-node placement](../../guides/trusted-node-proof.md).
3. Otherwise claim, record `STARTED`, and only then send the bundle to that
   worker. The worker serves this attempt alone. If it exited while idle,
   start another in its place, since it had received nothing either.

Bundle loading after `STARTED` keeps its conservative classification. For
these activations, raise its limit from five to 60 seconds. It exists to
stop a bundle that hangs while loading, not to measure the host. An
activity's `timeoutMs` still includes it.

An unconfirmed exit of a worker that never received a bundle does not close
the coordinator session. No application code can outlive the owner there.
The worker was never told where its scratch is, so remove that at once rather
than keep one extracted archive per retry.

## Consequences

A host that cannot start threads retries without a limit, about once every
five seconds after each failure. The step is visible as runnable, not
blocked, so `wharfie doctor` alone does not report it. Watch runnable work in
`wharfie status` and application freshness. A schedule that allows overlap
keeps admitting runs and does not appear overdue. The resident is serial: other work waits
behind the same shortage. Cancellation applies to the unclaimed run directly.

Other preparation failures, such as an unreadable embedded asset or an
invalid external archive, do not leave the step waiting. The resident claims
it and prepares once more under the ordinary five-second limit. A repeated
failure is recorded after `STARTED`, as before.

Manual activities, prepared source attempts and remote trusted-node attempts
keep the combined five-second startup limit when they use a worker.
In-process source execution has no worker readiness check.
[0050](0050-finishing-attempts-on-a-busy-host.md) covers a slow finish after
the handler returns.

No ledger event, protocol frame or persisted diagnostic changes. Existing
blocked attempts are unaffected and still need reconciliation or retirement.

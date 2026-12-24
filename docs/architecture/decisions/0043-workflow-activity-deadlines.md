# 0043 — Opt-in workflow activity deadlines

**Status:** Proposed; implemented in the candidate · **Date:** 2026-12-23

## Context

[ADR 0010](0010-versioned-activity-attempt-protocol.md) defines physical
deadlines. A durable workflow could neither authorize one nor decide what to
do with its terminal. This extends the workflow portions of
[0013](0013-durable-cancellation-and-evidence-reconciliation.md),
[0019](0019-persisted-linear-workflow-continuations.md) and
[0031](0031-verified-sensitive-run-output.md).

## Decision

An activity step in the v4 manifest may specify a positive safe integer
`timeoutMs`. It participates in the sealed revision and workflow plan.
Only the workflow start transition for that **physical attempt** computes
`deadlineUnixMs = startedAt + timeoutMs`. Reject overflow before appending
`STARTED`. Persist the instant with the attempt, reconstruct it from the plan
and original event time on fold, and bind it to both copies of the start frame
in the transcript. Replaying a start receipt reconstructs the same instant
and never authorizes a second dispatch. A claim alone spends no budget.

The host observes frame arrival. A cancellation accepted before the deadline
owns its grace even if the clock crosses the deadline during cleanup. A later
request cannot displace expiry. A durable request alone does not establish
delivery. During deadline grace, cleanup may emit logs but cannot request
new effects or extend the grace period. A terminal accepted before expiry
can close and commit later: ledger commit time is not the frame arrival time.

Accept `deadline-exceeded` only from an exact, verified transcript with the
persisted deadline and no accepted host cancel. The terminal observation
must be at or after that deadline. For reconciliation this upper bound on
frame arrival is the original abandonment time, never the later operator's
clock. Keep the abandoned attempt intact. Missing, contradictory or incomplete
evidence leaves the outcome uncertain. An expired clock alone never creates a
terminal, releases a writer or permits redispatch.

Use the existing `FAILED` run, invocation and cursor disposition, retaining
the earlier output prefix without adding output or scheduling a successor.
The redacted view shows the attempt deadline and the invocation's verified
deadline terminal type separately from a transport diagnostic. Sensitive
output can disclose the structured error only for a failed workflow.

## Compatibility and limits

Existing untimed plans and attempts serialize identically. Manual runs and
effect successors do not gain durable deadline authority. Readers predating
this extension reject timed plans and attempts; deploy compatible readers
before opting in and account for retained history before rollback.

The budget includes startup. It does not bound time in the queue, cooperative
grace, final worker termination, scratch removal, or a blocked native call.
The worker thread cannot establish the lifetime of an unmanaged child process.
External writes still require independent evidence and exclusion.

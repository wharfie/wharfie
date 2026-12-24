# 0045 — Retiring unknown workflow attempts and fencing later writers

**Status:** Proposed; implemented in the candidate · **Date:** 2026-12-23

## Context

An activity can publish to an external destination before losing its reply.
Cancellation cannot supply the missing physical outcome. Reconciliation under
[0013](0013-durable-cancellation-and-evidence-reconciliation.md) requires a
complete verified transcript. Without one, a blocked run can prevent an
upgrade indefinitely while an unrelated new slot can still write to the
same destination.

## Decision

Keep the physical unknown. Add one operator decision that changes only the
run's scheduling status to `RETIRED_UNKNOWN`. It appends
`workflow-activity-uncertainty-retired` under exact coordinator authority.
Require the blocked workflow's current version, abandoned attempt, original
uncertainty event, operator actor, stable request ID, private effect-check
reference, reason, and attestations that runners and helpers have stopped and
no transcript is available. An intervening cancellation or signal rejection
changes the version. It does not change which uncertainty must be cited.

The event fold verifies the decision against its predecessor, including
attempt generation, coordinator epoch and the entire unchanged cursor and
invocation. The receipt binds the actor and decision, not the current clock
or coordinator session. A lost response can be replayed under new authority.
The operator path requires exclusive local LMDB ownership. Manual activities
and managed effects are outside this decision.

Retirement counts as terminal for quiescence, list, start replay and resident
reconstruction. It has no output terminal. Earlier outputs, cancellation
intent, `ACTIVITY_UNCERTAIN` cursor, `UNCERTAIN` invocation and `ABANDONED`
attempt remain. No new attempt, continuation or reconciliation is permitted.
Later signals may record rejection. A new slot uses a different run identity.

An application can opt into local writer exclusion by classifying **all**
activities in its revision as read-only or naming a writer group. Under the
serial local owner, inventory verified history before dispatch, including
started work that sorts behind the next ready locator. Refresh after each
attempt or recovery. A started or blocked writer holds its entire group.
Unknown revision, unknown activity or unresolved successor holds all groups.
Skip fenced locators while looking for independent work. An offline durable
manual invocation also checks the fence. Preserve inert receipt replay.

## Consequences

Read-only means even module initialization and descendants make no external
writes. Classification is an application promise, not sandbox enforcement.
Application locks and destination checks are still necessary. A later audit
does not settle the old attempt or remove its upgrade blocker. Direct calls
outside the ledger are not protected. Manifests without these declarations
keep their existing behavior. Older readers cannot interpret a retirement;
test rollback compatibility before recording one.

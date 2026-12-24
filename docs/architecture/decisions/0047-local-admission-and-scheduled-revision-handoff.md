# 0047 — Local admission and scheduled revision handoff

**Status:** Proposed · **Date:** 2026-12-23

## Context

[ADR 0026](0026-resident-workflow-schedules.md) resets a changed revision's
cursor and permits independent admissions while a prior run executes.
This can lose a missed minute at an upgrade or build an unbounded queue.
A temporary foreground driver can also take over unrelated work.

## Decision

Only the application worker activates schedules and serves webhooks. A
foreground workflow follows the resident or hosts only that run. It still
checks ownership, revision and all unresolved writers. A blocked foreground
run releases the host without reporting a verified terminal.

On local LMDB, opt into revision selection with `admission pause`. The
holder serializes operator changes with schedule observations. The
[ADR 0039](0039-retained-coordinator-quiescence-barrier.md) generation in each
fresh admission transaction remains the concurrency boundary. Exact retained
replays remain readable. A closed local pause suppresses new admissions while
accepted work drains. Other closed barriers cannot be resumed by this command.
The `local-admission:` request namespace is reserved for these transactions.
Once selected, a generic coordinator transition cannot overwrite the pause or
revision selection. Exact receipt reads remain available across generations.

Closing writes an immutable inventory of exact schedule cursors and policy
digests with the barrier. The request binds the inventory digest. Every
transition compares the coordinator, resident owner and activation. A new
coordinator adopts the closed generation before reopening. Interrupted
adoption preserves the old revision and inventory. A different revision can
stage only after complete application quiescence, including waiting, blocked
and non-dispatchable runs. Recheck under the closed barrier at handoff.

Handoff compares all old cursors and publishes the new bindings with OPEN
in one transaction. Of the 100 portable transaction items, reserve six
for authority, owner, activation, barrier, receipt and watermark. Refuse
larger transfers without a partial batch. The new exclusive boundary is
the old horizon for each unchanged logical schedule. A new, removed or
changed calendar requires explicit review by name. A reset cannot move
behind earlier durable progress. Neither workflow implementation nor
revision ID changes a calendar's identity. The occurrence retains the exact
revision, definition and plan that actually admitted it. Rollback is another
forward transition. Only the selected revision can admit new work. After
resume or handoff every selected cursor must already exist with the exact
binding. A restart cannot recreate a lost cursor at the current minute.

With `overlap: 'coalesce'`, a due admission commits its scheduled minute as
the cursor horizon. Until its exact verified run is terminal for scheduling,
even empty observations leave that horizon in place. The unconsumed window
represents one pending slot. After settlement the latest-only evaluator
accounts for every earlier due minute in that window. This uses the existing
cursor and occurrence schemas. `allow` retains its original semantics.

## Consequences

The executor remains serial. Coalescing bounds the queue, not elapsed time;
an independent schedule's start budget still needs a physical timing test.
The existing 366-day recovery limit applies. A legacy worker unaware of the
local selection protocol must not be used for rollback. Host service
installation and supervisor enrollment are separate changes.

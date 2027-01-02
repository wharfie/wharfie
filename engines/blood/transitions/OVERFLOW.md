# A completed step whose successor cannot start

For [#533](https://github.com/wharfie/wharfie/issues/533), apply
[ADR 0019](../../../docs/architecture/decisions/0019-persisted-linear-workflow-continuations.md#successful-activity-output-and-its-continuation-commit-atomically)
and the [boundary recipe](../../../conformance/v1/decisions.md#boundary-recipes)
to the staged `capture → wait → verify` workflow. The old overflow control
expected `INTEGRITY`, rollback to STARTED and uncertainty on takeover. That
discarded a verified result when only the next due time was unrepresentable.

Given the valid `COMPLETED` observation `S`, compare the verified plan's
delay with `9,007,199,254,740,991 − S` before adding. Equality enters
WAITING. If the delay is larger, the [fold](lib/sequence.blood) keeps the
capture activation and the [same transaction](lib/writes.blood) commits:

- One `COMPLETED` event at `capture/0`, with the result and `timer:null`.
  The attempt and invocation are both `COMPLETED`. Keep the exact start,
  transcript, exit facts, settlement and capture output.
- The original continuation, `ACTIVITY_SUCCESSOR_FAILED` disposition and
  `status / runStatus / invocationStatus` of `FAILED / FAILED / COMPLETED`.
  Remove recovery work. Create no timer, work, verify invocation or extra event.

[Confirmed output](lib/documents.blood) includes the successful prefix and
`terminal.type: "failed"`. The workflow error has code
`workflow-activity-successor-failed`; `details.stepId` comes from the next
plan step (`wait`). The name `WorkflowError` and message
`Cannot materialize successor.` follow the proposed `successor-02` example
in `c4cb812c:conformance/v1/local/bounds.py`. The component terminal stays
`completed`. Inspection and exact start replay expose the current status
without the error or output.

Every [replay](lib/check.blood) verifies the transcript and uses the sealed
event time and original plan. It checks the event body, output and all
stored projections before disclosure or takeover. An invalid observation,
stale fence, inconsistent evidence or storage failure cannot establish
overflow. Unverified work still follows the existing abandonment rules.
The private schema and observation fields are unchanged.

## Scope and controls

The pinned M1 [status table](../../../conformance/v1/interfaces.md#start)
lists only `FAILED / FAILED / FAILED` for failures, and the
[history](../../../conformance/v1/observations.md#history) assumes a
completed capture enters WAITING. Those schedules omit this ADR 0019
outcome. The [first proof](../../../docs/architecture/dual-engine-first-proof.md#decisions-for-pr-01-and-local-v1)
calls for preserving the successful activation. These Blood controls cover
an activity settlement or a timer fire that enters either kind. The broader
`successor-02` decision, including reconciliation, remains open.

## A later timer

The same comparison applies to every timer in a plan. After an earlier
fire, `timers` keeps that consumed row: the impossible timer was never
created. An activity completed before the second timer fails exactly as
above. A timer that fires directly into an impossible one fails at its own
step:

- One `TIMER_FIRED` event and the timer's output at, for example, `wait/1`.
- `TIMER_SUCCESSOR_FAILED`, error code `workflow-timer-successor-failed`
  and `FAILED / FAILED / null`: a timer step has no invocation.

## The next activity's request

The other measurement is the canonical `{input,caller}` of the next
activity. Up to 983,040 bytes it enters READY. One byte more keeps the
completion or fire and fails the run at that cursor, with the same two
dispositions and codes. `details.stepId` names the activity. Create no
invocation or work.

Measure only what that step selects. A larger output that a later step
ignores changes nothing. A selector that cannot be resolved, or a value
that cannot be encoded, is still `INTEGRITY`. The guard applies the same
limit to the start body. Without this decision the run would enter READY
and every later attempt would fail to start. A development store already
holding such a READY run fails verification. M1 uses fresh, disposable roots.

The controls return a string of two-byte characters from `capture`, for
`verify` to select directly and after a timer. At the limit `verify` runs
and reports the exact bytes it received. One byte above, the run fails. The
same larger output completes when `verify` selects the workflow input.
Each decision survives replacement, drain and replay. In an isolated copy,
replay refuses the opposite decision with all of its rows and IDs intact.

## Timer controls

The [private trials](trials.py) exercise due times at the safe limit − 1,
the limit and the limit + 1. The first two survive replacement and fire at
the original due time. The last retains the witness bytes and output after
cleanup, input deletion, replacement at an earlier time, drain and replay.
Separate controls submit stale tickets and inconsistent reports, withhold
group-exit confirmation, and damage isolated copies. One copy moves the
completion a millisecond earlier and recomputes its seal: the sum now fits,
so replay must reject the retained failure even with a matching seal.

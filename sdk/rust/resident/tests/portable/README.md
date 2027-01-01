# M1 capture and timer overflow

The [staged Rust profile](../../../../../docs/agents/rust.md#staged-timer-profile-linux-glibc-x64)
uses [ADR 0019](../../../../../docs/architecture/decisions/0019-persisted-linear-workflow-continuations.md#successful-activity-output-and-its-continuation-commit-atomically)
for the activity-to-timer case of `successor-02`. In `check`, `capture`
completes at event 4 and `wait` requests 2,000 ms. Use the completion
event's `observedAtUnixMs` when checking the sum, including on takeover.

| Completion time (Unix ms) | Result at head 4 |
| --- | --- |
| 9,007,199,254,738,991 | `WAITING` at `wait`, one timer due at 9,007,199,254,740,991 |
| 9,007,199,254,738,992 | `FAILED` at `capture`, no timer or pending work |

In both cases the event, attempt and invocation are `COMPLETED`. On
overflow the event has `timer:null`, the cursor retains the capture
continuation with `ACTIVITY_SUCCESSOR_FAILED`, and confirmed `output`
returns the capture value and a `workflow-activity-successor-failed`
error naming `wait` in `details.stepId`. The event, evidence, projection
and removal of recovery work commit together in `rust-portable-1`
(`user_version` 103).

The [ledger tests](../../src/ledger/portable/root.rs) check the boundary,
rollback on a busy commit (`IO`) and replay after a change to the sealed
time (`INTEGRITY`). The [hosted test](cuts.rs) challenges the reporter's
fence, kills the owner after settlement and checks takeover with intact
and damaged stores. Missing or altered evidence must prevent disclosure
and takeover. An initial timer still has to fit before admission.

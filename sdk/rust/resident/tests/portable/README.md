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

## Guard timing and delivery cuts

Trace [the guard](../../src/native/guard/portable.rs) against the
[launch protocol](../../../../../conformance/v1/driver/LAUNCH.md#worker-to-guard).
The worker and guard use one 60-second monotonic preparation deadline.
It covers both readiness challenges, the STARTED commit, the fresh
SQLite reader, the complete start frame and the single grant. A slow
commit and reader can together take more than five seconds. That reader
excludes writers, so once it is open the guard has at most five seconds
for the start ACK and five more for the launch ACK.

The guard checks the stage, private settings directory and scratch at
each challenge and again before it accepts a grant. The worker checks
the settings once more after each ACK. Settings lost before STARTED
exit 6 with `IO` and leave the work `READY`. Settings lost after STARTED
block the run as `UNCERTAIN` without loading the activity.

The grant starts the exercise. Spawn and both delivery permissions
spend that same minute. Only count a pipe stall while delivery is
permitted. The guard rejects late results at grant sample + 60 seconds,
allows a held handler 60 seconds from grant receipt before signalling,
and must finish cleanup by sample + 65 seconds. Losing the owner with
delivery paused keeps the input writer open through group reap. Drain
and forced cleanup share five seconds from detection, subject to the
original cap.

After a live worker abandons an attempt it removes frames that have no
exit receipt, such as rejected traffic or a killed guard. Nothing could
later verify them. Keep a complete pair whose confirmation came late or
was withheld, and everything left by a superseded worker.

A complete wrong mapper reply, like a malformed activity frame, starts
that shutdown as soon as it is read, even if the sender stays alive with
stdout open. Admission is then refused as `MAPPER` without waiting for
the mapper to exit or time out. For activities the guard's unit tests
let the sender consume the whole start before it replies, then check
the specific rejection.

On the instrumented build each [control exchange](../../src/portable/control.rs)
has one ten-second watchdog, including fragments and reply validation.
The [hosted cuts](cuts.rs) pause through a competing writer and both
delivery permissions, check the queued zero or two bytes after owner
death, and stop a worker with a split `fire-before-commit` reply. A late
reply must leave WAITING at head 4. The release build has no control
reader or mid-header pause.

# Observing the schedule cuts

Run [the focused controls](test_cuts.py) with the same locked witness as
the [Linux driver job](README.md#reproduce-on-github-actions):

```sh
python3 -B conformance/v1/driver/test_cuts.py "$RUNNER_TEMP/handler"
```

These are regression checks for the judge. They add no qualification
cells. Use the complete [engine run](ENGINE.md) for each actual build.

## Preparation and guard death

At a preparation barrier record the single live guard PID. A worker exit
or stream EOF can precede guard exit. Pump the observer until that PID has
exited, disappeared from `/proc` and the tree is empty, using the deadline
set before resume or kill. No app may have launched. On requeue bind the
new prepared guard to the parent of the eventual activity.

For [the two watchdogs](../timer-replay-01.md#guard-01), the observer
brackets [the accepted authorization](LAUNCH.md#worker-to-guard)
by the grant sample (or send entry) and the earlier of the successful
send return and full guard receipt. The **first** termination attempt on
each member must be at least 60 s after the later endpoint. Require
whole-group escalation, both deaths and confirmed reaping by the guard
tree by the earlier endpoint + 65 s.
Exec, signal and death are separate observations. Compare monotonic times
before converting offsets for the report. Keep the entry gate closed
through the blocked inspection.

## Drain and worker exit

Check the acknowledged worker at the current epoch before invoking drain
and again while the drainer is stopped at exec. Process every queued worker
stop without blocking, since an ordinary one can precede the exit event.
A ptrace exit event already disqualifies the worker,
even if the final wait status is still pending. The interrupted drain uses
the same liveness check.

For a successful [drain](../interfaces.md#operator), stop the first nonempty
`write` or `writev` to the actual stdout pipe, including aliases. Before
letting it proceed, require a fresh private read identical to the previous
snapshot except for IDLE at E with a null session digest. Match the bytes
accepted by the kernel to the complete public reply. An early prefix fails
even if the drainer delays LF or exit until after release. Check IDLE again
before waiting for the worker, then require its original receipt, exit 0,
unchanged state and no survivors. Either process may exit first.

## Scratch removal

At each engine-launched mapper and activity exec, pin `/proc/PID/cwd`
with `O_PATH`. Match the empty private directory to its original name by
device and inode. Track removal by that identity across renames. Walk
the name from `/`, the remover's cwd or its directory fd without following
symlinks. The direct wire control owns its own cwd.

Observe `rmdir`, `unlinkat(AT_REMOVEDIR)` and the destination of rename
calls. At a matching entry require the leader and every observed helper
to have final wait statuses, no judge adoption, no `/proc` entries and
no remaining process group. **Then** require the pin still linked before
resuming the call. The tracer can have a final status while the real parent
still has a waitable zombie. This check leaves polling waits untraced and
preserves the separate reporter-exit timestamp used for clock proofs.

Credit only a successful return in the launching command's tree with zero
links on the pin. Independent directories can have calls in flight together;
overlapping removals of one inode or a missing return after SIGKILL leave
the proof incomplete. Require the original name absent, including dangling
symlinks. Check mappers at their caller's exit and all pins at drain and
before trial teardown. Judge cleanup cannot supply a missing observation.
Standalone guard probes that retain scratch on inconclusive supervision
continue to check that outcome separately.

## Private files

`Transcripts` pins private candidate inodes with `O_PATH` in the judge.
At Linux x86-64 syscall entry it records the writer's thread group and
buffers. At return it hashes only the accepted prefix, up to the transcript
limit. Each write must grow the file by that count, including vectored
and positional writes. Require a single writer (the activity's guard),
from the empty file through observation. Track aliases by device and inode.
Overlaps, gaps, concurrent writes, truncation, unobserved transfers and
even an identical worker rewrite invalidate the source. Keep the matched
inode under observation through cleanup.

Match the digest and length to the pinned file and its complete bytes to
the physical start and stdout, including both length prefixes. A guard
that writes a placeholder and exits fails even if the worker subsequently
repairs the file and supplies the correct hook bytes.

* At [capture](../observations.md#verification-only-v1) require the linked,
  private source while paused. Only the hook bytes go to the verifier.
  At `wait-committed` require zero links on that source, plus removal of
  both the pinned scratch directory and its original path. Renaming the
  source fails; a separate settlement with identical bytes is allowed.
* On release the ordinary unlink may follow the first WAITING read. Keep
  observing **before** killing the worker, within both its original watchdog
  and D. A thread idle in a read does not hold this up. The armed
  instrumented cleanup hit gets no such wait.
* At dead-owner `confirm-finish`, require the opposite: the same guard's
  complete evidence must still be linked privately under the root.
  Check actual leader exit 0, stdout EOF, reporter stop and group exit
  independently. Also require retained exit facts: inspect the guard's
  separate JSON receipt by content, or its attached receipt bound to
  the transcript inode, process, lengths and digest. Withholding
  confirmation from settlement preserves that private observation.
  The Blood receipt also bounds grant receipt, terminal read or request
  rejection, group disappearance and EOF. Reject an unaccounted direct
  signal. A rejected request's trailing frame belongs to the recorded
  bytes only and cannot supply a terminal observation.
  A store with a different representation (for example split
  frames or database rows) needs a corresponding read-only source and
  removal adapter before its evidence can be judged. Never infer private
  retention from a successful app exit or publish any of these bytes.
* With a live worker, stop the guard immediately before exit and read
  the whole STARTED snapshot again. ABANDONED must follow supervision.
  Accept `exit_group` from any thread, or `exit` by the last one.
  A stale worker reporting a genuine result must outlive its guard.
  In the interrupted drain trial, audit the refusing process for signal
  attempts, including nonfatal sends that leave no journal change.
* In `live-exit-unconfirmed` check the same evidence after ABANDONED is
  committed. Rust reaps its guard before it would read the seal, so an
  unread seal proves nothing until then. The worker may already have
  unlinked the pair. Use the descriptors pinned at the guard's writes and
  never look for the files by name.
* ABANDONED and a correct physical exit cannot show that confirmation was
  withheld. In both `-unconfirmed` trials require the
  [settlement input](PUBLICATION.md) itself. The peers `ignore-withhold`,
  `socket-seal-read` and `socket-receipt-read` have the right history and
  exit but a worker that could have known.

## Eligibility and fencing

For a real clock, bound capture COMPLETED time S before accepting the wait.
At the guard's exit stop the judge has observed the leader exit and checked
that the guard reaped the group. Convert that monotonic observation to the
latest plausible Unix millisecond using clock samples bracketing capture.
Require S at or after that bound and no later than the first observed byte
of any WAITING private read, public inspect or armed post-commit hit.
`schedule-bracket` records those bounds and the clock uncertainty, including
millisecond precision. An engine can schedule within a millisecond of that
stop, so each correlation keeps the tightest of eight consecutive samples.
Two samples that exclude each other show a clock step and fail `clock-step`.
Neither cleanup nor a later inspect can extend the interval. A fixed
workflow clock still requires the exact supplied S.

For real `before`, bracket each progress inspect by whole private reads
until D or a transition. A reply may cross D. Bind visibility to the
first observed byte of each private read, public reply and instrumented
fire hit. A fire visible before D still fails if its stored timestamp is
D and dispatch waits until D. Check the samples against the independent
hit time. Apply the [O/R/X inequalities](../timer-replay-01.md#real-dispatch-proof)
at the worst ends of the clock interval. Whole-millisecond truncation does
not move D. Check the earlier launch syscall as well as image exec: the
grant fails only when it is provably before D, while an inconclusive exec
still fails. Refuse a real STARTED time later than its launch grant, using
clock samples from the worker's receipt and after the grant.

Space the public reads. Aim to start the last one 100 ms before D, or twice
the previous one's duration if that is longer. It can start a little later
and can cross D. Otherwise nothing observes the store from its end until D.
A fire committed in that gap but dated D fails only if something visible
also comes early: the instrumented hit before D, a grant provably before D
or an exec not provably after it. An engine that commits early and then
waits for D before all three passes this trial in either build. The
controlled trials check the decision itself: no fire at D−1, then the
sampled time and its decision at the hit. Compare all five
physical-to-committed fence bindings across the three paired runs; a
collision only at verify must also fail.

In `takeover-first` compare the complete WAITING snapshot except for
authority across acquisition, then the entire snapshot and journals
across the loser's refusal. Release the winner only at unchanged head 4.
Check fire, claim and start at E+1 and D+1 by verify exec; measure from
takeover invocation, including the pause. The [closed hit](../observations.md#cuts-and-judge-controls)
cannot expose a skipped pass leaving no state. Each instrumented scheduler
must enforce zero passes at the pause and a committed fire on the first
turn after release, with its own missed-turn control.

## Publication and contention

On an independent unarmed first use, record the layout at root lock
release (before admission) and again at READY. Compare recursive type,
mode and multiplicity, allowing different private names. Compare the
paused `root-published` tree **before** kill, reader or restart. Check
that same tree byte-for-byte after death and across the missing read.

For each [first-use race](../interfaces.md#root-01-and-consent-01), hold the
directory lock and observe the subject sleeping on it in `/proc/locks`.
Park the contender's original exclusive call at kernel entry on the same
inode. Unlock, then park the subject at its first lookup under the lock.
Let the contender enter and require a second kernel observation: it is
sleeping on the subject's lock with the root still empty. Only then let
the subject publish. Neither call is interrupted or replayed. No FIFO
assumption or retries. Check actual replies, membership after both exits,
one admission and unchanged foreign refusal. Repeat with the other real
engine as subject at the two-engine gate.

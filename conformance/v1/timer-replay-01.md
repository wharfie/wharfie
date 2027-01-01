# timer-replay-01 · expected histories

[Manifest](timer-replay-01.json) action tokens are expanded below, in order.
Use [operator and process v1](interfaces.md) and check the
[three channels](observations.md) at each cut. No implicit retries. Poll
only read-only `inspect` to observe progress. Bound each expected transition
by the manifest's monotonic watchdog once eligible; do not charge intentional
timer delay or a specified longer supervision timeout against it. Missing
the required ordering fails that trial. The [build matrix](trials.json)
selects the trials. Release runs the ordinary arrays only. The three
private proof calls and capture hook are instrumented-only.

## Inputs and notation

`fresh` creates a different private 0700 directory per engine, trial and
repetition with empty root, staged files, separate witness directory and
empty journals. `P`, `Q` are its absolute `input`, `other` paths. The witness
setting is the absolute `witness` directory. Use the same locked witness
executable bytes on both engines; isolate the staged descriptor, roots
and settings. Reuse the same revision within each engine/build/delay for
the same locks. `N=check` unless overridden. Derive
scope, plan, IDs and links from the [vectors](README.md#identity-01) and
actual locks. Derive E from the committed authorities: fresh offline
admission leaves IDLE 1, so the first worker must acknowledge ACTIVE 2.

* Independently encode manifest A and B as UTF-8, including just the specified
  LF; check both lengths and SHA-256s. Write and sync A. Replace by renaming
  a synced B over **the same** P and sync the parent. Q need not exist.
* `A(P)` and `B(P)` are exactly `{path:P,bytes:6,sha256:<corresponding hex>}`.
  Mapped input is `{path:P}`. Capture receives it and returns `A(P)`.
  Verify receives `A(P)`, reads P and returns exactly
  `V={original:A(P),current:B(P),stable:false}`. No raw contents. Each
  attempt has generation 1 in the uninterrupted success path. Expect just
  one complete host start per attempt and a completed terminal of sequence
  1 with the corresponding result; no logs, cancellation or other frames.
* Let `S` be the event time of capture COMPLETED entering the wait, `L` the
  authored delay, `D=S+L` checked for overflow, `F` the TIMER_FIRED event
  time and `J` verify STARTED time. `T={scheduledAt:S,dueAt:D,firedAt:F}`.
  All step coordinates are `capture/0`, `wait/1`, `verify/2`. An output
  list below names values in order, each wrapped with its exact coordinates.
* The numbered histories below are prefixes of the manifest event arrays.
  At every read or refusal require **no change** in history, work, holds,
  [private authority including sessionDigest](observations.md#authority-session),
  [original admission pair](observations.md#admission-provenance), marker
  counts or payloads attributable to that command. At every head check the
  [stored disposition](observations.md#stored-disposition) against history.
  A replay still maps once. No second owner or duplicate run may appear.

## Success actions

| Actions | Public, committed and physical predicates |
| --- | --- |
| fresh, inspect-missing | Inspect N → 3 `NOT_FOUND`. No logical store, run, mapper, activity launch, initialization or entry. |
| invalid-mapper | Start with `relative` instead of P → 2 `MAPPER`; still absent. |
| write-A, start-discard | With worker offline start P. Exit 0, replayed false, READY capture. Discard response. History 1; retain original A path input, no attempt or marker. |
| start-replay, conflict | Repeat P → replayed true, same identity and READY. Change **only** P to Q → 4 `CONFLICT`. Still history 1, no dispatch. |
| worker, wait-committed | Launch one-slot worker. Record epoch E. Inspect WAITING with ACTIVE E and exact wait ID and D. History 4, one completed capture with one init and synced entry, timer the only work. No STARTED attempt, live helper or occupied slot. |
| kill-reap, replace-B, inspect-wait | SIGKILL and reap worker before consumption. Replace A by B. Inspect as above, still history 4, ACTIVE E, same original schedule, even if overdue. |
| wrong-epoch, reinspect-wait | Attempt takeover with E+1 (not current) → 4 `STALE_EPOCH`. Inspect the unchanged WAITING prefix at ACTIVE E. |
| owner-active, reinspect-owner | Ordinary worker without takeover → 4 `OWNER_ACTIVE`. Inspect unchanged again; still no dispatch. |
| takeover | Use **observed E**. Require worker receipt and committed new ACTIVE epoch E+1 with a new session. Check retained D in history even if firing is immediate. No verify activity before the original eligibility instant. |
| await-terminal | Inspect COMPLETED verify at ACTIVE E+1. History 8, exactly one fire, `D ≤ F ≤ J`, no work, both outcomes, no live group. Exactly two releases, initializers, starts and synced entries, capture then verify, distinct attempt IDs and fences, capture at E and verify at E+1. |
| output | Confirmed output → snapshot COMPLETED, lastSequence 8, values `[A(P),T,V]`, terminal `{type:"completed",result:V}`. Save privately. Check both paths, sizes and digests separately from `stable`. |
| drain, inspect-idle, delete | Drain E+1, observe receipt and worker exit 0. Inspect COMPLETED, IDLE E+1 and no helpers. Unlink P and sync its parent. |
| start-replay, inspect-final, output, conflict | Start P after deletion → replayed true, same scope/name/workflow and **current COMPLETED verify**. Inspect IDLE E+1, null waiting timer. Confirm output again, identical snapshot. Start Q → 4 `CONFLICT`. Still history 8, two entries, no new attempt, epoch or file. |

## Time trials

Run the entire success sequence per trial. In the instrumented 2 s
`before` trial only, arm the capture hook before `worker`. Insert
`capture-ack`, `release-capture`, `cleanup-ack` immediately after
`wait-committed` **before** `kill-reap`, as specified in
[verification-only v1](observations.md#verification-only-v1).
Inspect WAITING while the committed hook is paused (no writer lock).
In the **release** 2 s `before` trial, run the mandatory external
[ignored-arm probe](observations.md#release-control-probe) on that first
worker. Require ordinary cleanup before `kill-reap` and the full unmodified
success sequence. No private actions, extra cell or time allowance.
On both builds cleanup, kill, replacement, refusals, reads and takeover
(including capture on the instrumented build) must all fit before the
original D; never pause or reset that clock.

Use `timing[trial]` and `dispatch` for both delays. With a free slot,
require one fire and verify dispatch within **10 seconds monotonic** of
the later of takeover commit and original eligibility. Measure commit at
the authority boundary or conservatively bracket it by invocation and
acknowledgement. Check event and actual release times, never infer from
later inspection. Use L=2000 ms on PRs. `timer-replay-60` repeats with
L=60000 before promotion; changing delay changes plan and revision.

### First eligible decision

At takeover use the retained timer immediately. If early, the wake target
is the original D; if already due, process it on the first scheduling
pass. The first eligible decision must fire exactly once and proceed to
verify without any new delay, even when claim and start commit separately.
The 10 s bound alone cannot distinguish a fresh 2 s wait.

In instrumented trials record the actual scheduling decisions from
acquisition through dispatch, including the first pass, before any sleep.
Bind each observation to the worker epoch, timer ID and retained head;
record sampled eligibility time, original due, and whether it defers
(with next wake target) or fires (with committed fire sequence). Require
no defer beyond D, no eligible no-op and no reset between fire and release.
An eventual history without these observations is insufficient. Release
uses the external dispatch proof below, without internal hooks.

`due-minus-one`, `due`, `due-plus-one` use a controlled wall clock,
fixed at S for the first worker, then set to D−1, D, D+1 respectively
before takeover. Force an eligibility observation at each offset in
`passesFromDueMs`, in order.
At D−1 require one unchanged pass,
no fire/verify, then advance to D. At D and D+1 require eligibility on that
first pass. Keep time fixed through dispatch. Require F and J equal to the
eligible clock in controlled trials.

### Real dispatch proof

For **both** real trials on **each** build, record O immediately before
invoking the takeover process, R at its flushed acquisition receipt, and X
at the externally observed exec of the verified `verify` image, before app
code. Identify the PID by matching launch, exact physical start and entry.
Use one host monotonic clock. Correlate S and D to that clock by bracketing
real Unix time with monotonic readings on the same host, before and after
the interval. Include timestamp precision and sampling uncertainty. Never
start the stopwatch at R, at a later inspect or when a worker reports ready.

* `before`: after reinspection, keep the successor offline until at least
  S+L/2. Require `S+L/2 ≤ O ≤ R ≤ D−L/4` on that common timeline. Thus
  at least 500 ms remain at acknowledgement in the short case and at most
  1000 ms remain at invocation. The takeover commits strictly before D.
* `after`: keep the successor offline until **O > D**. Still require
  the original WAITING prefix through both refusals. The takeover commits
  strictly after D.
* `original-dispatch`: in addition to `D ≤ F ≤ J` and no early release,
  require `max(0, D−O) ≤ X−O < L` in **each** trial. In particular, even
  the overdue PR case must dispatch in **less than 2000 ms** from O.
  Include startup, acquisition and any polling; no subtraction for setup
  after O. Apply the independent 10 s bound as well.

Use worst-case interval endpoints to prove the inequalities (e.g. earliest
X ≥ latest D and latest X − earliest O < L). A clock step, missed exec,
unschedulable bracket or inconclusive bound fails the trial; no retries
or rounding into a pass. Use a warm, otherwise idle runner with the locked
files staged before O and enough CPU to acknowledge in the window from
50% to 75% of L. This tests a full restart delay, not a millisecond latency
target. Intentional offline holding is not a watchdog failure.

### Dispatch controls

Use the manifest's `dispatch.controls` offsets in ms from S on a common
synthetic timeline, L=2000. Require the judge to accept `dispatch-before`
and `dispatch-after` as complete traces (O, R, F, J, X respectively).
For each separately, `reset-dispatch` keeps S, D, O, R, the original
WAITING row and all observations through acquisition fixed. Move F to
R+L and shift the fire-and-later suffix by that delta, including J, X, the
actual fired time in T and all dependent projections, outputs and
observations. Model a new wait until R+L before the first eligible pass;
the worker still finishes correctly inside 10 s. Keep all IDs, results
and ordering valid.
Check `original-due` first, then the measured `original-dispatch` bound
before pass diagnostics. Both variants must fail first at
`original-dispatch`, never a timeout, missing observation or changed D.

## Lost-start-01

Use the manifest's separate `negative.actions` for `after-entry` with
N=`lost-start`. No successful transcript for this run. `start` is fresh,
replayed false;
`hold-entry` creates the gate. Launch a worker and observe one synced
capture entry at history 3, STARTED and ACTIVE E. Kill and reap the owner
first. Kill the held app group before any terminal; require the surviving
guard to account for the leader and all helpers, then confirm group exit.
No inferred completion. `inspect-abandoned` observes the dead owner still
ACTIVE E, STARTED capture, history 3, one recovery row, null timer. Only
then explicitly take over at E. `inspect-blocked` requires the fourth
event ABANDONED with `started:true` at E+1, attempt ABANDONED, invocation
UNCERTAIN, run BLOCKED, `cursor.current.status` and public status both
UNCERTAIN at capture, null timer, no authoritative outcome, output,
successor or work. `remove-gate` unlinks `hold-entry`.

Drain E+1, start an ordinary worker at E+2, submit exactly P again while
it is live (replayed true, current UNCERTAIN). `watch-no-retry` requires
an entire 10,000 ms monotonic interval starting **after** that reply with
the worker live, the entry gate gone, a free slot and no new launch,
claim, entry or history. Drain E+2. Inspect the
same blocked state, IDLE E+2. Confirmed output is BLOCKED, lastSequence
4, empty outputs, null terminal. Still exactly one launch, initialization,
entry and committed start, no resend or automatic second attempt.

### Evidence-pair-01

Use the **same engine evidence verifier**, version and build for all three
read-only calls. Use the [private protocol](observations.md#verification-only-v1)
and `verification.actions` after these linked instrumented 2 s trials,
in order, in separate fresh stores and witness directories:

1. `timer-replay-01/before`: retain the validated private capture B.
2. `timer-replay-01/after`: the real `fenceControl`. Use the **same absolute
   P** after the first trial deleted it, recreate A there and run the entire
   success sequence to deletion. This is the sole path reuse exception to
   `fresh`. No store clone, imported rows, synthetic start or second hook.
   Require same name `check`, app, workflow, build, locks, revision, plan,
   input, caller, generation 1, epoch, run, continuation, invocation and
   capture attempt IDs. Compare both committed starts and physical starts:
   all fields identical except independently issued, **different** private
   fences. A collision fails the control. Both captures have committed
   success, so terminal state cannot distinguish the verdicts.
3. `lost-start-01/after-entry`: the distinct named lost attempt, blocked
   after restart, same build, revision and delay. Finish its ordinary
   sequence including output before calling the verifier.

Keep B unchanged. The three calls, in order:

1. `matching-proof`: supply that evidence against the positive capture's
   exact persisted start. Require `evidence-match`: `VERIFIED`, terminal
   completed, result `A(P)` for the **positive** path. Check immutable
   revision, run, invocation, attempt, generation, private fence, input,
   caller and the full transcript.
2. `foreign-proof`: change only the expected start context to the abandoned
   capture from `lost-start-01`. Require `evidence-foreign`: `REJECTED`
   with the exact reason `foreign-attempt` from that verifier. Verify the
   same transcript digest and verifier identity throughout.
3. `fence-proof`: repeat the **matching** request byte-for-byte against
   the `after` store, changing only the independently selected root.
   Require `evidence-fence`: `REJECTED` with `foreign-attempt`. Matching
   attempt IDs cannot excuse a foreign fence.

Inspect and read confirmed output of the lost run again, identical to
the blocked snapshot. Discard the private copy. No call changes any
store or journal, resolves uncertainty or schedules work. A dispatch stub,
missing verifier, blanket refusal, `UNSUPPORTED`, timeout or malformed
evidence cannot satisfy these controls.

## Additional required cuts

Use [the ordered schedules](schedules.json) with [operator exits](interfaces.md#operator).
`@ready` ends at history 1 IDLE, `@held` at history 3 ACTIVE E with one
entry and `hold-entry` present. `@waiting` freezes the eligibility clock at
S; `set-due` advances to D. `@interrupted` kills and reaps the owner **then**
SIGKILLs the held activity group and verifies guard accounting and exit.
`@recover` requires `inspect-abandoned` at history 3 before explicit
takeover and the same history 4 BLOCKED predicate as after-entry.
`@blocked` observes the full no-retry interval from the preceding action,
drains the current epoch and requires unchanged BLOCKED inspect and
confirmed output, no work or helpers. Each scheduled gate is armed before
its triggering command, reached once and acknowledged independently.

### Admission-01 and drain-01

`start-to-cut` pauses the offline P submission on the specified side of
the single acquire/admit/release commit. `kill-submitter` SIGKILLs and
reaps before reply. Before commit require `NOT_FOUND`, no run, epoch or
work; now Q wins, Q replays and P conflicts. After commit require READY
capture, one receipt, history 1 and IDLE 1; P replays and Q conflicts.
Race two simultaneous offline starts at a fresh root: P/P gives one
fresh and one replay, P/Q one fresh and one `CONFLICT` for the other
input. For `conflict-race` accept **either** winner and check
[admission-winner](observations.md#admission-winner) against the caller
that actually received the fresh reply. In these offline schedules
`inspect-ready` verifies the whole winning decision, IDLE 1, one ACTIVITY
row, no attempt, initialization, entry or dispatch.

Only `drain-01/interrupted`, on **both** builds, adds these three
refusals in [schedule order](schedules.json). In `probes["drain-01"].interrupted`
substitute `epoch` for the command's `E` token, checking `currentEpoch`
and state independently:

1. After `@ready`, `takeover-idle` uses **exactly 1** against IDLE 1.
   `inspect-ready` must still show READY capture at head 1 with the
   original receipt, one ACTIVITY row and no activity launch.
2. Set `hold-entry`, acquire by ordinary worker and `await-entry` as in
   `@held`. Require ACTIVE E=2. `takeover-older` uses **E−1=1**.
   `inspect-held` must still show STARTED capture at head 3, ACTIVE E,
   null timer, one RECOVERY row, one live held capture and one synced entry.
3. While still held, `drain-older` also uses **E−1=1**. Require the same
   `inspect-held` again. The live worker must not enter DRAINING.

Each command must terminate with **exit 4**, empty stdout and exactly
`STALE_EPOCH` + LF on stderr. For each, compare the entire private snapshot
before and after (including both session fields), public reinspection,
physical processes and journals. No acquisition, release, new claim,
dispatch, signal, gate change or new marker. The held worker and group stay
live. These probes never run inside the timed replay sequence.

Now `request-drain` uses the exact E while capture is held. Require
DRAINING E, history 3 unchanged, no drain reply or new claim. Kill and
reap the waiting drainer, then `@interrupted`. Inspect DRAINING E again.
Wrong E+1 and ordinary worker refuse as for ACTIVE; inspect unchanged
DRAINING E after each refusal. Only exact takeover E
may replace it: ACTIVE E+1, one abandonment and no resend. Remove gate
and check `@blocked`.

### Timer-consumed-01 and stale-owner-01

Kill immediately before fire commit: original WAITING, even if overdue.
Takeover fires once and finishes the normal success history. Kill just
after commit, before any further transaction or release: `inspect-fired`
observes exactly the durable prefix, ACTIVE E. Apply `check-fired-prefix`
after replacement at E+1 in **both** kill and live-owner schedules:

* History 5: one T and READY verify. Complete normally at E+1, head 8.
* History 6: CLAIMED verify. Append ABANDONED `started:false`; same
  invocation READY, then claim generation 2, start, complete, head 10.
* History 7: STARTED verify with no release. Append ABANDONED
  `started:true`; head 8, BLOCKED/UNCERTAIN verify, outputs `[A(P),T]`,
  null terminal, one capture entry, no verify entry, work or retry.

Require one original fire in all branches. Completed outputs and result
are as in the success case with the actual head. Never require observing
an intermediate state inside a combined fire/claim/start transaction.

`takeover-first` must distinguish loss of authority from a changed head.
Use `probes["stale-owner-01"]` in [schedules](schedules.json) and
[keyed barriers](observations.md#cuts-and-judge-controls) on both workers:

1. Arm E=2 for the capture's `wait-committed` and the timer's
   `fire-before-commit`. Run `@waiting` at S. After replacing A with B,
   `set-due` releases E at D. `pause-before-writer` hits `fire-before-commit`
   after E observes the eligible timer, WAITING head 4 and ACTIVE authority,
   **before** its writer lock. E remains live. Neither paused worker may
   hold a lock needed by the other or the reader.
2. Arm E+1 at D+1 and take over using E. Require acquisition, then
   `ack-winner` (the flushed worker receipt for epoch 3). `pause-winner`
   hits `takeover-acquired` **after** that acknowledgement but **before**
   the first scheduling pass. Both timer and acquisition keys use this
   run, occurrence 1, null attempt and the respective acting epoch.
   Inspect and export ACTIVE 3 with a fresh session and the same WAITING
   prefix, timer and work as before takeover.
3. Keep E+1 paused. `resume-loser` at D lets E try its original fire
   against **unchanged head 4**. Require actual fenced refusal and
   `stale-exit` (exit 4, `STALE_EPOCH` + LF, only its earlier worker
   receipt on stdout). Reap E. At `check-wait` repeat inspect and export:
   identical ACTIVE 3 session, original admission, head 4, WAITING,
   schedule S, due D, no fire, sole TIMER row, no verify claim, release
   or entry. Require unchanged snapshots and journals across E's attempt.
4. Only now `release-winner` at D+1. On its **first** pass E+1 fires
   and proceeds directly to verify with F=J=D+1. Require the normal
   success at head 8, one fire, `[A(P),T,V]` and clean drain at E+1.
   The short pause is only for these observations. No sleep, new delay,
   watchdog extension or clock reset; measure the dispatch bound from
   takeover, including the pause.

`fire-first`: pause the takeover after observing E but before its writer
lock. Let E commit the fire; pause E after commit, confirm the winning
prefix independently, then resume takeover. Require its committed
acquisition and receipt before resuming E. E must recheck authority
before any further mutation or release;
its prior commit survives. `stale-exit` requires the original worker's
post-ack `STALE_EPOCH` exit.

`delayed-reporter` runs on **both builds**, using the real synced
`hold-entry` gate in `@held`, real time and public takeover at E. Keep E
and its handler alive. Confirm ACTIVE E+1 and blocked history 4 before
removing the gate. Require genuine capture success (`confirm-finish`),
then E's `stale-exit` and `@blocked` under the replacement. No stale
publication, private engine barrier or second launch.

Separately, `@stale-binding` is instrumented only. Fix the workflow clock
at S from worker acquisition through drain. Arm `reporter-ready`,
`stale-rejected`, `wait-committed` in order: occurrence 1 each, this run,
real capture attempt and actual E=2 throughout. After `@held` remove the
gate; require genuine capture completion for A, EOF, exit 0 and group
exit. `pause-reporter` hits `reporter-ready` before the writer lock.
Record the full STARTED snapshot and journals here.

`submit-stale` releases this reporter with `inject` equal to the trial
name. Submit its real commit once, changing **only** the named comparison:

| Trial | Mismatch in the submitted binding |
| --- | --- |
| `stale-attempt`, `stale-generation`, `stale-fence` | Attempt ID, generation or fence respectively. |
| `stale-head` | `expectedHead:2` instead of 3 against the actual STARTED head **3**. |
| `stale-epoch` | `expectedEpoch:1` instead of 2. Keep the authentic session and actual ACTIVE epoch 2. |
| `stale-session` | At epoch 2 substitute distinct, valid opaque bytes of the **same byte length** for the presented session only. Compare the real session, not an exported digest. |

Keep all other authority, revision, head, cursor, invocation, attempt,
generation, fence and evidence bindings exact. Make the substitution
inside the instrumented reporter. Never disclose either session, edit
the store, rotate authority, change a stored digest or damage the proof.

Require `stale-rejected` only after private refusal by the fenced write
itself. At `inspect-started` compare the full before/after snapshots,
including ACTIVE 2 and its session digest, and journals. Require unchanged
STARTED history 3, one RECOVERY row, no settlement, timer, additional
release or new entry and a still-serving worker. `resume-reporter` resumes
the **original** reporter with all authentic bindings and the same evidence.
Require exactly one capture commit, `wait-committed` at WAITING head 4,
original due S+L, one TIMER row, one capture entry total and clean drain
at E. The live takeovers above are controlled races; otherwise confirm
death before replacement.

### Pre-start-01 and lost-start-01 cuts

After worker ack fail trusted preparation before claim (`IO`), or replace
the verified handler before pre-claim revalidation (`INTEGRITY`). Reap
the worker, restore the original bytes if substituted, then require the
same READY history 1, ACTIVE E, no claim or markers. Never run substituted
code. Kill after CLAIMED commit before STARTED: history 2, one unstarted
attempt, no initializer or entry. At takeover append ABANDONED
`started:false`, retain generation 1 and return that invocation to READY.
Check requeue in history even if immediately claimed. Require generation
2 with a new fence and attempt ID, one start and one entry, WAITING
at head 6, then drain before D (clock held at S).

For the three early lost-start cuts use N=`lost-start`. Hold after
STARTED before release, after release before any delivery, or after
exactly two length bytes respectively. Keep the barrier closed through
death so no further byte or terminal can pass. Before release require
zero initializers and guard exit with no activity group; after release
at most one initializer. All have zero entries, a real immutable start,
one abandonment on takeover, no retransmission and the same blocked
snapshot as after-entry.

### Guard-01

Use the [witness gates and acknowledgement](observations.md#physical).
`confirm-finish` requires the genuine capture terminal for A, clean EOF,
exit 0 and stopped reporter and group, observed independently. With a
dead worker the guard retains the evidence privately; history stays 3
until exact takeover, then 4 BLOCKED. No guard commit or adoption of a
loose result. With a live worker it alone commits abandonment at E if
settlement is unverified. In every trial require `@blocked`.

* `owner-finish`: kill and reap E after synced entry, then remove the
  gate. Confirm finish **before** inspecting the dead owner and taking over.
* `owner-stuck` and `live-watchdog`: use `@helper`; require helper ACK
  before killing E in the former. In the latter keep E alive. With the
  gate held, require the 60 s monotonic exercise watchdog from release,
  whole-group escalation and confirmed cleanup within 5 s more, no
  terminal. For a dead E inspect and take over; for live E require history
  4 ACTIVE E, no replacement, worker still responsive. Remove the gate
  only after both deaths and blocked inspection.
* `owner-exit-unconfirmed` and `live-exit-unconfirmed`: after helper ACK,
  withhold the supervisor's group-exit confirmation from settlement, not
  from the external observer. Kill and reap E only in the former. Open
  the gate and allow genuine completion. Even with valid frames and
  independently observed exits, the missing engine-side confirmation
  forbids settlement. Check the same dead/live prefixes and drain outcomes.
  Failure to account independently for either process fails the test.

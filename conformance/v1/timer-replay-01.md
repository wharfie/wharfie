# timer-replay-01 · expected histories

[Manifest](timer-replay-01.json) action tokens are expanded below, in order.
Use [operator and process v1](interfaces.md) and check the
[three channels](observations.md) at each cut. No implicit retries. Poll
only read-only `inspect` to observe progress. Bound each expected transition
by the manifest's monotonic watchdog once eligible; do not charge intentional
timer delay against it. Missing the required ordering fails that trial.

## Inputs and notation

`fresh` creates a different private 0700 directory per engine, trial and
repetition with empty root, staged files, separate witness directory and
empty journals. `P`, `Q` are its absolute `input`, `other` paths. The witness
setting is the absolute `witness` directory. Use the same locked witness
executable bytes on both engines; the staged descriptor, roots, settings
and revisions are engine/trial specific. `N=check` unless overridden. Derive
scope, plan, IDs and links from the [vectors](README.md#identity-01) and
actual locks. No assumptions about wall-clock origin or a fixed epoch.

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
  authority, marker counts or payloads attributable to that command.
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
| wrong-epoch | Attempt takeover with E+1 (not current) → 4 `STALE_EPOCH`. Require no mutation or dispatch and re-inspect unchanged. Ordinary worker without takeover → 4 `OWNER_ACTIVE`. |
| takeover | Use **observed E**. Require worker receipt and committed new ACTIVE epoch E+1. Check retained D in history even if firing is immediate. No activity before the original eligibility instant. |
| await-terminal | Inspect COMPLETED verify at ACTIVE E+1. History 8, exactly one fire, `D ≤ F ≤ J`, no work, both outcomes, no live group. Exactly two releases, initializers, starts and synced entries, capture then verify, distinct attempt IDs and fences, capture at E and verify at E+1. |
| output | Confirmed output → snapshot COMPLETED, lastSequence 8, values `[A(P),T,V]`, terminal `{type:"completed",result:V}`. Save privately. Check both paths, sizes and digests separately from `stable`. |
| drain, delete | Drain E+1, observe receipt, worker exit 0, IDLE E+1 and no helpers. Unlink P and sync its parent. |
| start-replay, inspect-final, output, conflict | Start P after deletion → replayed true, same scope/name/workflow and **current COMPLETED verify**. Inspect IDLE E+1, null waiting timer. Confirm output again, identical snapshot. Start Q → 4 `CONFLICT`. Still history 8, two entries, no new attempt, epoch or file. |

## Time trials

Run the entire success sequence per trial. `before` and `after` use real
clocks: require the takeover commit strictly before D and strictly after D
respectively. For `after` hold the successor offline past D. Observe the
commit time at the authority boundary or bracket it using the invocation
and receipt; inconclusive brackets don't establish order. `due-minus-one`,
`due`, `due-plus-one` use a controlled wall clock, fixed at S for the first
worker, then set to D−1, D, D+1 respectively before takeover. Force an
eligibility observation at that value. At D−1 require one unchanged pass,
no fire/verify, then advance to D. At D and D+1 require eligibility on that
first pass. Keep time fixed through dispatch. Require F and J equal to the
eligible clock in controlled trials.

With a free slot, require one fire and verify dispatch within **10 seconds
monotonic** after both takeover and eligibility (the later boundary). Check
event and actual release times, never infer from later inspection. No
restart-relative interval. Use L=2000 ms on PRs. `timer-replay-60` repeats
with L=60000 before promotion; changing delay changes plan and revision.

## Lost-start-01

Use the manifest's separate negative sequence and N=`lost-start`. No
successful transcript for this run. `start` is fresh, replayed false;
`hold-entry` creates the gate. Launch a worker and observe one synced
capture entry at history 3, STARTED and ACTIVE E. Kill and reap the owner
first. Kill the held app group before any terminal; require the surviving
guard to account for the leader and all helpers, then confirm group exit.
No inferred completion. Inspect the abandoned owner and explicitly take
over at E. At E+1 require the fourth event ABANDONED with `started:true`,
attempt ABANDONED, invocation UNCERTAIN, run BLOCKED, cursor
ACTIVITY_UNCERTAIN (public status UNCERTAIN at capture), null timer, no
authoritative outcome, output, successor or work. Remove the gate.

Drain E+1, start an ordinary worker at E+2, submit exactly P again while
it is live (replayed true, current UNCERTAIN), observe through a full
watchdog and drain E+2. Run both verifier probes below. Inspect the
same blocked state, IDLE E+2. Confirmed output is BLOCKED, lastSequence
4, empty outputs, null terminal. Still exactly one launch, initialization,
entry and committed start, no resend or automatic second attempt.

### Evidence-pair-01

Use the **same engine evidence verifier**, version and build for both
read-only calls. Use the [private verification protocol](observations.md#verification-only-v1)
and manifest `verification` fields. Arm `capture-before-cleanup` before
launching the successful instrumented `before` worker. Preserve the exact
positive evidence through both probes. Pair it with the **after-entry**
lost start using the same build, revision and delay in a different root.

1. `matching-proof`: supply that evidence against the positive capture's
   exact persisted start. Require `evidence-match`: `VERIFIED`, terminal completed, result
   `A(P)` for the **positive** path. Check immutable revision, run, invocation,
   attempt, generation, private fence, input, caller and the full transcript.
2. `foreign-proof`: change only the expected start context to the abandoned
   capture from `lost-start-01`. Require `evidence-foreign`: `REJECTED` with `START_MISMATCH`
   from that verifier. Verify the same transcript digest and verifier
   identity on both calls. A dispatch stub, missing verifier, blanket
   refusal, `UNSUPPORTED`, timeout or malformed evidence fails the pair.

Neither call mutates either run. Verification alone never reconciles,
unblocks or schedules. Keep the negative blocked even on positive success.

## Additional required cuts

Each row starts fresh. Pause at the named boundary once. Where no app
attempt crossed STARTED, use explicit takeover of the inspected active
epoch or ordinary acquisition if IDLE. Recheck the surviving prefix on
reopen. Never use a real fixture's credentials or production store.

| Case | Cut and required result |
| --- | --- |
| admission-01 | Kill immediately before admission commit (no run; either P or Q can now win), and after commit before reply (history 1; P replays, Q conflicts). Race P/P: one fresh, one replay; race P/Q: exactly one fresh, the other conflicts with that whole decision. No worker or activity. |
| timer-consumed-01 | Kill before fire commit → original WAITING, even overdue. Kill immediately after commit → one T and READY verify if separate. If claim/start shares the transaction, retain that exact prefix and apply pre-start or lost-start rules. No second fire. |
| stale-owner-01 | Pause the old worker before a fenced fire commit, let takeover win, then release. Stale epoch/head cannot publish; one fire by the winner. Reverse the order: preserve the old committed prefix. Also delay a STARTED reporter beyond takeover: reject stale attempt, generation and fence submissions even if the old process finishes; block until verified resolution. |
| pre-start-01 | Fail trusted preparation before claim; separately substitute handler bytes after validation before launch. No substituted code. Refuse pre-claim change with unchanged READY and zero markers. Kill after CLAIMED before STARTED → abandon unstarted generation, same invocation READY, no initializer or entry. A later claim must use the next generation. |
| lost-start-01 | Also cut just after STARTED before release, immediately after release before delivery, and mid-header. Force no terminal. Same blocked result even with zero entries. Before release zero initializers; after release at most one. Partial delivery is never retried. |
| guard-01 | Kill owner after entry, let released capture finish under guard. Require complete retained evidence, no guard commit, blocked pending reconciliation. Repeat with stuck child and same-group helper, including watchdog with owner alive: bound cleanup, prove both exits or block settlement. Unknown exit cannot authorize a retry. |

# Interruption, uncertainty and reconciliation

**Disposition:** propose the timed-workflow and verified recovered-deadline
subset of [0043](../../../docs/architecture/decisions/0043-workflow-activity-deadlines.md)
for local.v1 **only**, including explicit [operator 2 disclosure](operator.md#sensitive-reads).
Do **not** adopt 0043 as an ADR or allow its deadline cleanup logs: without
prior cancellation [0010](../../../docs/architecture/decisions/0010-versioned-activity-attempt-protocol.md)
permits only a deadline terminal from expiry. [0019](../../../docs/architecture/decisions/0019-persisted-linear-workflow-continuations.md)
still excludes deadline reconciliation; [0031](../../../docs/architecture/decisions/0031-verified-sensitive-run-output.md)
still excludes deadline disclosure. The new profile and reader decision
requires review. No reinterpretation of those histories, untimed attempts,
manual runs, managed effects or existing 250 ms and 5 s host behavior.

## What is ordered

1. Prepare trusted guard, settings check, pipes and private scratch **before**
   claim. Adopt the execution barrier of proposed 0049, not its retry policy.
   No app code, import, constructor, expired rehearsal or bundle evaluation.
   Fail preparation: same READY head and generation, no marker. Claim assigns
   an unused positive generation and private epoch-bound fence. Recheck
   immutable launch bytes. Kill before fenced STARTED: abandon the claimed
   generation, restore the **same** invocation to READY; no marker. Next
   claim increments generation. Changed bytes before claim leave it untouched.
2. At durable STARTED only, record original Unix ms `S` and (timed step
   only) `D=S+timeoutMs`, rejecting unsafe addition **before** STARTED,
   release or any initializer. On overflow [release the unstarted claim](operator.md#dispatch-stops);
   never wrap, clamp or substitute an untimed start. Bind the
   same D to retained expected start and actual start. Replay re-derives D
   from S and the pinned step; no fresh time, release or delivery. Release
   exactly once after commit. Startup consumes deadline budget. Probe all
   post-STARTED cuts, including no first frame and zero markers.
3. Persist request `R` at exact head/cursor/fence **before** accepting a
   cancellation for delivery `C`. Retain actor (authenticated local principal),
   request ID, observed time, target, canonical reason
   `{code:"cancelled",name:"Cancelled",message:"Cancelled by operator.",details:{}}`.
   Only the original authorized session or its already entrusted guard
   may deliver. The [replacement's intent](operator.md#replacement-intent)
   never authorizes physical delivery to the fenced attempt.
   Serialize delivery acceptance with observed complete frames. Record C
   before writing, stop sending on ambiguous write, never resend. Require
   the exact host cancel bytes **and** observed complete write W before
   the terminal in the proof; neither R nor C proves delivery.
   If the terminal was already accepted, send nothing.
4. Observation `T` is host/guard acceptance of a **complete** ordered frame,
   not handler timestamp, first byte, log timestamp, exit, ledger commit or
   operator time. Retain immutable per-frame receipt order, Unix ms and
   monotonic elapsed times, bound to the captured bytes and attempt, including
   host writes. Require consistent ordering, no reset on owner death. At D
   expiry wins a tie, even if R came first. Prior C strictly before D wins
   through expiry. If no deadline, the same cancel rule applies. At equal
   pre-deadline times use recorded order; absent order is insufficient.
5. From the winning interruption allow **[0,5000) ms** cooperative grace.
   Use monotonic time, never extend by late observation, re-open, I/O, logs
   or later cancel. Anchor deadline grace to D, not a delayed polling pass;
   debit already elapsed time at first detection. A backward clock cannot
   extend a running bound; contradictory timing fails proof. On expiry of
   grace stop accepting frames and force cleanup. Keep M1's separate
   [process bounds](../interfaces.md#entry-and-supervision) for preparation,
   stall, exit and group cleanup. A valid terminal stops the cooperative
   clock; allow bounded exit and verification to finish later. Invalid
   traffic instead starts [immediate shutdown](limits.md#ordinary-wire-and-logs)
   on detection, even inside grace. Never accept a later terminal as repair.

## Concrete orders

Use `S=90, timeoutMs=10, D=100` with synchronized test clocks, all times
below in ms. Unless stated otherwise: complete start, exact bindings,
clean exit 0, EOF, all helpers confirmed reaped. `R` is committed before
any corresponding `C`; `A` denotes the original abandonment. Record events
by order even for equal clocks. Repeat refusals with otherwise perfect
exit evidence; for begun unsafe work **no proof** means no outcome, no
successor, block as below. The wire and the ledger are separate assertions.

[orders.raw](orders.raw) contains 128 space-delimited fixture trials:
`trial D terminal chronologyCheck proofCheck [U<sequence>] orderedMarks…`. Dash means
untimed (direct `single`) or no possible proof. `ok` passes the interruption
chronology only. A lowercase error names the fixture refusal (see
[assertion mapping](register.md#assertions-and-inventory)); uppercase
denotes the proved **invocation** outcome, not the run outcome. `U` supplies
the proposed reconciliation's anchor independently of the clock journal.

Each mark is `letter<UnixMs>:<monotonicMs>` in independent **evidence
order**, not timestamp order. S is durable start, B complete start write,
R cancellation decision (REQUESTED while STARTED, FENCED if first after A),
G guard entrusted with that committed request, X observed death of the
original owner, V committed takeover fencing a **still-live** owner, H
explicit takeover of that dead ACTIVE owner **after X**, A original started
abandonment, C host cancel acceptance, W complete cancel write, L first
durable log acceptance, T terminal observation and K proposed settlement
or reconciliation. K and A are never substitute arrival times.
This is a projection of the ordered journal and committed facts; no public
run event for B/G/X/V/H/C/W/L/T. Check the
attempt and journal binding of each mark, complete coverage and causality.
No sorting, presumed tie winner or inference from timestamps or frame
presence. Require independent order even when **both** clocks tie. Missing,
repeated, ambiguous, reset or contradictory observations fail closed.

For the old attempt the **first of X, V and A** ends authority. `V X` is
possible: the fenced predecessor dies later. `X V` is contradictory,
even at tied clocks, with or without R. X does not clear ACTIVE or
authorize any mutation. H requires X and its own successful epoch/session
comparison. V and H are mutually exclusive and, when shown, precede A.
Where a trial omits the acquisition cut, A still requires authoritative
recovery. Never infer a pre-A route from A. In particular `X R H` fails:
only a **fresh** command after H may use the [proposed replacement route](operator.md#replacement-intent).
Neither V nor H transfers the physical writer. A wire success before
or after loss cannot justify a subsequent direct commit. Require
the actual A and **separate** anchored RECONCILED under current authority,
even if T preceded X. No A, no resolution, or wrong U: `anchored-proof`.
Use epoch 2 for the original attempt, finish recovery and release by IDLE
3, then reconcile under a fresh quiescent epoch 4 in these examples.

Check [run histories](events.raw) separately. Timed cases without prior R
use `blocked` (U7), or `fenced` if R follows A (U7, head 9); prior R uses
`cancel-recovered` through head 10 (R at 7, rejection at 8, U9, rejection
at 10). For direct `single` distinguish all three prefixes:

| Order | Retained through the head immediately before K | Attempt request |
| --- | --- | --- |
| A without R | `direct-blocked`: U4, head 4 | absent |
| R then A | `direct-requested`: REQUESTED 4, U5, head 5 | exact R retained |
| A then R | `direct-fenced`: U4, FENCED 5, head 5 | absent, including on the abandoned record |

In `direct-fenced` the guard already has T when A and R commit. In
`direct-fenced-before-terminal` both precede T. Use `direct-resolved`:
append **RECONCILED:4 at 6**, verified completion, no delivery, no attempt
backfill. Reject dropping the fence even with a matching shorter head,
changing it to rejection or REQUESTED, using 5 as U or 4 as previous head.
Verify both the original sequence **and** the head immediately before
resolution, plus attempt, original fence, A time, exact stream digests
and both bindings below. Mutate each independently.

For each of these six open prefixes compare **every** sequence, transaction
ordinal and event against the named recipe before accepting a resolution.
The workflow starts with ADMITTED, rejection, fire, acceptance, claim and
start; the direct run starts with ADMITTED, claim and start. Each event
in these prefixes has its own transaction. Require the exact remaining
events above, including rejections on both sides of U9. Mutate each
coordinate separately and recompute the witness and resolution binding.
In `guard-relay` replace just the rejection at 10 with `RECONCILED:9`,
keeping U9 and head 10. This prefix is already resolved: `anchored-proof`
even with matching hashes. Also drop that rejection and adjust the head,
or exchange the rejection at 2 and fire at 3 while preserving the ordinals.

### Capture and later decisions

Use two private SHA-256 comparisons over canonical values. In each,
`marks` is an ordered array of `[letter,UnixMs,monotonicMs]` triples,
including ties. These are fixture comparisons, not new wire fields.

1. **Host/guard capture** `{deadline,terminal,marks,host,output}`. Use
   D or null, the physical terminal type and only S, B, G, C, W, L, T
   as actually observed, in their original order. `host` and `output`
   are lowercase SHA-256 hex of the respective **entire framed streams**,
   including lengths. Verify both against the bytes. The guard needs
   neither the ledger nor knowledge of a future decision.
2. **Independent witness** `{capture,marks,history}`. Use the capture
   digest in lowercase hex, the original interleaving of **all marks
   before K** (including R, X, V, H and A where present), and the retained
   run prefix used for reconciliation as `[sequence,transaction,event]`
   triples from [events.raw](events.raw), empty for direct settlement
   without loss. Record each cut as it happens. Never reconstruct its
   order from timestamps, terminal bytes or a later head. Verify against
   the independent observations and retain both digests at resolution.

K is a proposed comparison time. Compute the capture without R, X, V,
H, A or K, and the witness without K. Delay **only K** by 60,000 ms
on both clocks and reuse the identical proof, including
the original capture and pre-commit head. Accept the same valid outcomes;
late deadline evidence still fails. K must follow the whole prefix on both
clocks. This does not authorize retiming a committed event. Compare
`direct-before-fence` and `direct-fenced`: identical physical capture,
different witness. Changing just the later R sample breaks the witness.

`recovered-equal` and `tie-uncertain` (rows 32 and 52) have identical
guard capture, U7, A time and per-mark readings. Only `T101:11 A101:11` proves
the deadline; `A101:11 T101:11` fails `observation`. Swap just their
resolutions in both directions: `anchored-proof`. Present either order
with the other's intact witness and resolution: `capture-link`. In
`tie-cleanup`, swap W and L at 98:8 under the old capture with a **fresh**
witness: `capture-link`. Also reject changing just one valid wall or
monotonic sample or pairing fresh frame hashes with the old binding.

Check the committed REQUESTED decision at R, the request on the STARTED
attempt, the copy entrusted at G (including unsent handoffs) and the copy
retained at A **separately**. The decision is a private observation of
the existing event. FENCED has no attempt request.
At each applicable location, remove the whole record, then omit or
substitute just one of `requestId` (`stop`), `actor` (`local`),
`observedAtUnixMs` (R), `committingEpoch`, `runId`, `invocationId`,
`attemptId`, `fencingToken` and `reason` with the other copies and
traffic intact. Change each member of the reason separately as well.
Then make the same single substitution across **all** applicable copies.
Compare to the fixed `single` or `print` [IDs](vectors.raw), generation-1
epoch-2 fence, command reason and original R clocks for that trial.
REQUESTED commits at epoch 2, except for the three replacement trials
at epoch 3. For example `guard-relay`, `direct-guard` and
`guard-unsent-recovered` require R96:6; the replacement trials require
R97:7. Change the Unix or monotonic sample alone, rebuilding the copies
and both bindings. A generically valid proof for a different R fails
the named trial at `intent`. A later fence must leave the abandoned
record untouched. L before loss may be verified by readback after loss.
A fresh L after **any** of X, V or A cannot be committed even by an
entrusted guard. Test `X L A` and `V L A` against `L X A` and `L V A`,
including ties. Reclassifying a late L as readback cannot make it valid.

For these paired clocks, use `mono(T)−mono(C)` or
`mono(T)−(mono(S)+timeoutMs)` for grace, never Unix subtraction.
`monotonic-cancel` and `monotonic-deadline` show only 4999 ms on the wall
but 5000 ms elapsed. In real trials pin the original deadline's monotonic
correlation at S, check both clocks through the attempt and apply the
worst-case bound including sampling error. No fresh anchor on restart.

[cancel.raw](cancel.raw) fixes the frame bodies for three alternate endings
of the same `write` attempt in [the receipt example](operator.md#immutable-decision-vs-present-observation).
Split each LF-delimited line at the first ASCII space into type and exact
body. Prefix each body with its four-byte length. Send `start` (S=90,
epoch 2, generation 1, synthetic fence), retain R=97, then `cancel` at 98.
Complete the writes at 91 and 99 respectively. Observe `log` at 101
then **one** terminal at 102. `cancelled` proves
cancellation, `protocol-failed` passes the wire only, `failed` fails the
wire. Repeat with abandonment at 103 and reconciliation at 200. Compare
the captured bytes to their original retained digest and the decoded start
and host cancel to the independently retained bindings by canonical bytes.
Alter only the reason, generation, input or component attempt. Separately
omit, truncate or repeat the cancel; report unknown or short writes despite
having a complete local copy; alter a captured body under its old hash;
reject the log at the sink. None can establish a cancelled outcome.

The **host cancel reason must equal R**. The component's structured
`cancelled.error` need **not** echo it: 0010 defines physical evidence,
0013 and 0019 require the matching host cancellation, and
[0031](../../../docs/architecture/decisions/0031-verified-sensitive-run-output.md#publish-one-strict-schema-version-1-document)
selects the durable reason for disclosure. In a separate authentic capture
change only the component message to `Cancelled by stranger.`, reframe and
bind its fresh digest. Accept both direct and reconciled cancellation with
the unchanged matching host frame. Preserve that component evidence exactly;
confirmed output still says `Cancelled by operator.`. Reject disclosing
the component message. Changing the **host** reason fails even with a new
hash. Neither a stale digest nor a new digest substituted under a prior
resolution is valid.

| Trial | Physical facts, in order | Required result |
| --- | --- | --- |
| normal | completed T=99, commit 110 | COMPLETED, retain result; no expiry rewrite |
| request first | R=97, completed T=99 before C, commit 110 | No host cancel. Preserve invocation success; final completes, nonfinal run CANCELLED with that output and no successor. |
| request later | completed T=98, R=99, commit 101 | Same continuation decision. Reverse **commit** and R on a final step: completion stands, cancellation conflicts. |
| failure | R=97, failed T=98 or protocol-failed T=98, no C | FAILED with exact error and prior prefix even after request |
| cancel owns | R=97, C=98, exact host cancel, cleanup log 101, cancelled T=5097 | Wire and proof valid, CANCELLED; output reason from R |
| too late | Same, T=5098 or 5099 | No proof; grace expired, even if a log arrived at 5097 |
| crossed | C=98 then completed, failed or deadline-exceeded at 99 or 100 | Invalid wire, no synthetic cancelled result |
| **cancel then protocol-failed** | R=97, C=98, exact host cancel, protocol-failed T=101 | **Valid wire, insufficient settlement**, both direct and reconciled. Even a subsequently confirmed exit cannot cure it. |
| expiry | deadline-exceeded T=99 / 100 / 101 | Invalid early / valid / valid. Both valid cases FAILED, no output for this step. |
| equality | R=99, attempted C=100, deadline-exceeded T=100 | No host cancel. Expiry owns; FAILED, not CANCELLED. Also test R=101 and T=102. |
| expiry only | Log, completed, failed, protocol-failed or cancelled T=100 without prior C | Reject even a cleanup log; no later terminal repairs that transcript. |
| untouched | cancelled without host cancel, deadline on untimed start, truncated, malformed or duplicate terminal, trailing byte or nonzero exit | No proof; exit and elapsed time are never terminals. |
| recovered | Deadline terminal observed at 100 or 101, A=101, reconcile 200 | If **T precedes A in evidence order**, accept, logical FAILED, physical ABANDONED unchanged. |
| late proof | A=101, first observed at 102, reconcile 200; separately A=99, T=100 | Refuse both even with authentic terminal bytes. Missing T, contradictory order, missing start deadline or operator time alone also fail. |

Without a prior C the only valid terminal at/after D is `deadline-exceeded`,
including at D+4999 but not D+5000. A valid deadline **requires** original
persisted D, exact start, `T >= D`, and no host cancellation. For recovery
also prove `T <= A` and observation before abandonment in the original
order. An already accepted normal terminal before D can likewise be proved
after D; its acceptance time still governs. The test wall clock never drives
the independent outer watchdog.

## Ledger winner, guard and proof

* Cancellation at READY or CLAIMED consumes the cursor, cancels the
  invocation and any real claim, no fabricated attempt. At either wait
  cancel without dispatch, no new output. Race each of timer fire and
  signal consumption against cancellation on the same head. If cancellation
  wins, no fire or consumption; a declared signal arriving after that is
  late. If consumption wins, retain that one output and acceptance. A new
  cancellation acts on the resulting successor or conflicts on terminal.
  The losing stale cancel returns [4 `CONFLICT`](operator.md#dispatch-stops).
  Never apply a stale mutation to a different cursor. A winning no-continuation
  decision suppresses even attempted materialization of a nonfinal successor.
* At STARTED, R alone leaves the attempt STARTED and invocation/run RUNNING.
  On reporter loss, explicit takeover fences the predecessor; append
  ABANDONED **once** for that exact generation. A delayed stale reporter
  cannot commit. Preserve invocation UNCERTAIN, run BLOCKED, disposition
  ACTIVITY_UNCERTAIN, no result/error, terminal or work. If no decision
  exists, a first later cancellation fences future continuation only.
  [Replay first; a new ID conflicts](operator.md#immutable-decision-vs-present-observation)
  after either REQUESTED or FENCED. A verified
  failure remains failure, a final success completes, a nonfinal success
  retains its value but cannot continue past that fence.
* The guard survives owner death, can finish draining and enforce the original
  D, and may relay a **previously authorized** R once, including after owner
  death. Require R before C and, if abandoned, R on the attempt **before
  A**. `A96 R97 C98` cannot settle, even with a later matching write.
  `R96 G96 X97 A97 C98 W99` can: the live owner already entrusted the
  exact request, fence, attempt and reason to this guard before dying.
  At **every** G, even without C, require exact handoff and `R < G < T`,
  with G before the first loss if any. Reject `B G T`, `G R T`, `R loss G T`,
  missing or unsolicited handoff records. `R G T` can finish without
  sending a cancel. G never grants ledger authority.
* If a guard writes, require **G before C**. C fixes a single writer
  through W. After any of X, V or A only that previously entrusted guard
  may finish a write. Reject `R C loss W`, `R loss C W` and even
  `R C G loss W` at equal C/G readings: an owner's partial or ambiguous
  write cannot be handed off or restarted. Test `R G C loss W` and
  `R G loss C W` with exact handoff, one writer, full write, A and
  anchored resolution. `R C W loss` needs no relay. Include relay
  between X or V and A and both orders at ties.
  Kill after entrustment before send, then separately after possible delivery:
  one complete host cancel in the former, no retransmit in the latter. Missing
  delivery proof blocks cancelled settlement. Fresh cancel through a dead
  ACTIVE owner: `OWNER_ACTIVE`, no unfenced fallback. After takeover and
  uncertainty `FENCED` cannot authorize a past or new cancelled outcome.
  See the [planning and Cargo relay differences](register.md#cancellation-and-reconciliation-differences).
  The guard cannot create a request, commit an outcome or release a hold.
* Before **any** settlement require full verified host-owned start and
  transcript, exact ordered bytes and time evidence through the sole terminal,
  [log acceptance or verified readback](limits.md#ordinary-wire-and-logs),
  clean leader exit and stdout end, stopped reporter, runner and all supervised helpers.
   Confirm helper status independently, including on busy finish or watchdog.
   A helper alive at leader exit invalidates the attempt even if subsequently
   killed and reaped. Require cleanup separately from settlement.
  No new release on lost start, kill, watchdog, missing terminal or live
  helper. For `cancelled` require prior R retained on that very attempt,
   exact matching host reason/frame and a valid `cancelled` terminal.
   A request first attached
  after uncertainty does not count. Under [0013](../../../docs/architecture/decisions/0013-durable-cancellation-and-evidence-reconciliation.md#evidence-backed-reconciliation)
  **no** post-cancel `protocol-failed` transcript settles.
* Require sender and runner quiescence for reconciliation. Compare T's
  attempt identity (operator token `--attempt-id`), exact uncertainty event
  and immutable evidence against retained plan, selected input, caller,
  expected start, epoch, generation, fence, group and cancellation decision.
  Verify hash and every frame again on rebuild. Reject wrong app, sibling
  run/attempt, altered value, missing prefix, loose payload or operator
  assertion; no status override. Append one resolution under the current
  authority, retaining original ABANDONED attempt and uncertainty evidence
  byte-identical. Reapply the same continuation and [overflow](limits.md)
  checks. Drop reply, replay after advancement: one resolution, no second
  successor. Change anchor, actor, request content or proof: no new decision.
* Acquire a declared writer hold `(appId,group)` transactionally with claim;
  retain through uncertainty, restart and cancellation intent. A second
  ready member remains unclaimed. Release only with a proven unstarted
  disposition or authoritative resolution. For `save`, sync an independent
  append immediately after synced entry. Kill just **before** that append,
  then in a separate trial just **after** it before terminal. Exactly zero
  vs one external writes, one entry each, both unresolved and holding
  `pages`. Restart twice; no repeat or same-group entry. A separate safe
  trial with valid proof releases once. Neither log nor external write
  settles the invocation; no claim of physical exactly-once execution.

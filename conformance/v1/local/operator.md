# Portable operator 2

This is a closed machine interface for `local.v1`. It uses new receipt kinds
and schema 2, including a **new disclosure matrix**, rather than enlarging
M1 or the schemas of ADRs 0023, 0028 and 0031. Run each command once, no
shell. The first token after the executable is always `wharfie`; other
leading words select the ordinary CLI ([cli-01](../interfaces.md#process)).
Brackets denote optional **whole groups**, not tokens. One token per word;
no aliases, permutation, abbreviation, option assignments or repeated flags.

## Commands and documents

`A,W,S,N,R` are activity, workflow, signal step, name and stable request
or delivery ID respectively, using the descriptor logical-ID grammar.
`E,U` are positive safe decimal epoch and uncertainty event sequence; `G`
is a nonnegative safe admission generation. No sign or redundant zero.
`T` is an exact attempt ID. `P` is an absolute path to one private regular
non-link JSON file (read once, ≤1 MiB); use a file even for small signals
so no case depends on the OS argv limit. `ARGS…` is zero or more opaque
mapper tokens; `L` is decimal 1..100; `C` is the opaque cursor below.

One compact UTF-8 document plus LF; no other stdout. Every row adds
`schemaVersion:2` and `kind:"wharfie.portable."` plus the indicated suffix.
All fields required, no others. `?` means nullable; list order matters, key
order does not. Use codec-01 number spelling, nonnegative safe integer
timestamps and indices, positive safe sequences and generations except where
zero is specified. Exit 0 and empty stderr except as specified below.

| Exact suffix argv | Kind suffix | Remaining fields |
| --- | --- | --- |
| `run --activity A --name N --json -- ARGS…` | `run` | `scope,name,activityId,replayed,current,attempt?` |
| `run --workflow W --name N --json -- ARGS…` | `run` | `scope,name,workflowId,replayed,current,attempt?` |
| `submit A --name N --json -- ARGS…` | `submit` | `scope,name,activityId,replayed,current` |
| `start W --name N --json -- ARGS…` | `start` | `scope,name,workflowId,replayed,current` |
| `inspect --name N --json` | `inspect` | `scope,current,authority,wait?,attempt?,uncertaintySequence?,terminalType?,cancelRequested` |
| `worker-status --json` | `worker-status` | `authority,admission` |
| `worker --slots 1 [--takeover E] --json` | `worker` | `epoch` |
| `worker --takeover E --recovery-only --json` | `recovery` | `epoch` |
| `stop --epoch E --json` | `stop` | `epoch` |
| `drain --epoch E --json` | `drain` | `epoch` |
| `admission pause --generation G --request-id R --json` | `pause` | `requestId,generation,replayed,admission` |
| `admission resume --generation G --request-id R --json` | `resume-admission` | `requestId,generation,replayed,admission` |
| `resume --name N [--takeover E] --json` | `resume` | `scope,current,attempt?` |
| `resume --name N --takeover E --recovery-only --json` | `recovery` | `epoch` |
| `signal --name N --signal S --delivery-id R --payload-file P --json` | `signal` | `scope?,name,signalId,deliveryId,outcome,reason?,replayed,current?` |
| `cancel --name N --request-id R --json` | `cancel` | `scope,requestId,outcome,replayed,current` |
| `reconcile --name N --attempt-id T --at-sequence U --request-id R --confirm-runner-stopped --json` | `reconcile` | `scope,requestId,replayed,current` |
| `logs --name N --attempt-id T --confirm-sensitive-output [--limit L] [--cursor C] --json` | `logs` | `scope,authority,authoritative,disclosure,integrity,snapshot,items,nextCursor?` |
| `output --name N --confirm-sensitive-output --json` | `output` | `scope,authority,authoritative,disclosure,integrity,snapshot,outputs,terminal?` |

* `scope={appId,revisionId,runId}` except extended log scope below. No
  attempt in `submit` or `start`. `attempt` on `run`/`resume` is the latest
  attempt **of the current activation**, null if none, else
  `{generation,status}`. `inspect` adds `attemptId,deadlineUnixMs?` to this
  summary. Status is CLAIMED, STARTED, COMPLETED, FAILED, CANCELLED or
  ABANDONED. Reconciliation never changes that summary. `uncertaintySequence`
  is non-null only while unresolved. `cancelRequested` means a retained
  cancellation decision, not delivery. `terminalType` is the aggregate
  terminal's type below or null, never a transport diagnostic.
* `authority={state,epoch}` with state IDLE, ACTIVE or DRAINING; epoch 0
  only as the public IDLE projection of a null private authority on an
  initialized store before first acquisition. On missing store
  `worker-status` returns `NOT_FOUND`. `admission={state,generation}` starts
  OPEN/0. `wait` is `{timerId,dueAtUnixMs}` or `{signalWaitId,signalId}` only
  during that WAITING activation; otherwise null.
* `current={stepId,stepIndex,status,runStatus,invocationStatus,disposition}`.
  Direct uses `A,0` as display coordinates, no fabricated plan. Use the
  current step, last reached when terminal. **Only** these tuples:

| status | runStatus | invocationStatus | disposition |
| --- | --- | --- | --- |
| READY | RUNNING | RUNNABLE | ACTIVITY_RUNNABLE |
| CLAIMED or STARTED | RUNNING | RUNNING | ACTIVITY_RUNNING |
| WAITING | RUNNING | null | TIMER_WAITING or SIGNAL_WAITING according to step |
| UNCERTAIN | BLOCKED | UNCERTAIN | ACTIVITY_UNCERTAIN |
| COMPLETED | COMPLETED | COMPLETED for activity, null for wait | COMPLETED |
| FAILED | FAILED | FAILED | PROTOCOL_FAILED for protocol failure, otherwise FAILED |
| FAILED | FAILED | COMPLETED for activity, null for wait | ACTIVITY_SUCCESSOR_FAILED, TIMER_SUCCESSOR_FAILED or SIGNAL_SUCCESSOR_FAILED matching predecessor |
| CANCELLED | CANCELLED | CANCELLED for cancelled activity, COMPLETED for retained nonfinal success, null for wait | CANCELLED |

## Events and public sequences

Local run events are consecutive from 1 in retained order. Each row below
adds **one** to that run's head, even within a shared transaction. Use the
[private event coordinates](../observations.md#history): sequence,
transaction (positive per-run commit ordinal), type, observedAtUnixMs,
committing epoch, step ID and index of the activation **acted on** and
its decision facts. Compare order as exported, never sort. For admission
use the initial activation. No clock or physical frame advances a head.

| Event | Decision committed with that event |
| --- | --- |
| `ADMITTED` | One immutable direct or workflow admission, request, initial cursor and work; no separate creation, schedule or wait event. |
| `CLAIMED` | New attempt, generation, private fence and any hold; one RECOVERY locator. |
| `STARTED` | Exact start of that claim, original time and deadline if timed, before app release. |
| `ABANDONED` | `started:false` retains generation and restores READY; `started:true` establishes uncertainty at this sequence. |
| `COMPLETED`, `FAILED`, `CANCELLED` | One **verified activity settlement**, including failure type, or successful output and the entire continuation decision. A cancelled aggregate after nonfinal success uses `COMPLETED`. |
| `TIMER_FIRED` | Exact scheduled timer, fire value and continuation. |
| `SIGNAL_ACCEPTED`, `SIGNAL_REJECTED` | One retained delivery. Acceptance includes consumption, output and continuation; rejection preserves cursor and refreshes any locator head, even if already terminal or blocked. |
| `CANCEL_DECIDED` | Exactly one durable `CANCELLED`, `REQUESTED` or `FENCED` decision. Immediate cancellation includes any cancelled claim; no separate settlement event. |
| `RECONCILED` | Exact original uncertainty sequence, immutable proof, logical terminal and continuation. No second activity settlement event, no rewrite of the physical attempt. |

Every continuation includes its resulting projection, selected input or
wait, retained output, successor failure, cancellation fence or terminal
as applicable, and all row/hold changes. No extra sequence for any of
these, or for receipt storage. [Combined fire](limits.md#six-continuation-trials)
with claim only has **two** sequences; with claim and start, **three**.
Both use one transaction ordinal. Observers
may see only the pre-commit or post-commit prefix. Every other separate
commit with run events increments its transaction ordinal once.

`output.snapshot.lastSequence` is this exact head. `inspect.uncertaintySequence`
is the unresolved `ABANDONED(started:true)` sequence U, never a later
rejection, fence or latest head. Confirm `--at-sequence U` against that
event **and** compare the current head when resolving. Clear the public U
on resolution; preserve U on the event. No run event for reads, exact
replays, unretained refusals, lost replies, stale losers, hold contention,
logs (separate attempt-local `lastSequence`), host delivery, authority,
pause/resume generation, recovery or drain **itself**. Count any actual
run mutations performed during recovery, resume or drain by the table.
Check [the sequence vectors](events.raw) after each committed prefix.
Each line gives trial, head, U (`-` for null), then one token per commit;
`+` joins events in one transaction and `:` annotates the decision, start
flag or reconciliation anchor. Initial `blocked` is the receipt example;
`fenced` adds a fresh late signal and a cancellation; `resolved` resolves
at U=7, not head 9. That later fence cannot authorize a cancelled terminal.
In the alternate `requested` branch commit REQUESTED at 7 while STARTED,
reject a fresh late signal at 8, and retain that request on abandonment
at 9. `cancel-recovered` rejects another late signal at 10 and resolves
the [verified cancellation](interruption.md#concrete-orders) at 11 using
U=9. Neither rejection changes the attempt. The [replacement trials](#replacement-intent)
use the same event types with **different** committing authority and proof.
`retry-unstarted` has two distinct claims, one start. `fire-claim` stops
before STARTED; `claim-takeover` replaces a history-6 owner before starting
generation 2. These are synthetic prefix controls. At runtime check the
transaction that actually committed, never an intermediate event in it.

For direct `single` at `direct-blocked`, A is **U4**. Route the first
`cancel --name single --request-id stop --json` to the live recovery
owner at 3. `direct-fenced` adds only FENCED at **5**: exit 0,
`replayed:false`, UNCERTAIN/BLOCKED, no work, same `pages` hold, no
delivery. The physical generation 1 at epoch 2 remains ABANDONED with
no request. After drain compare **both U4 and current head 5** under
epoch 4. `direct-resolved` appends RECONCILED:4 at 6 on [verified
completion](interruption.md#concrete-orders); release the hold once.
Contrast `direct-requested`: REQUESTED at 4 before abandonment at 5.

## Immutable decision vs present observation

Fixed [receipt vectors](receipts.raw) use the [synthetic identities](vectors.raw),
one label then a space then example stdout including LF. `start publish
--name print --json -- a` at 80 (`admit`), reject delivery `early` for
`go`, fire at 85, consume `go` with value 1 under another ID, claim,
start at 90 and abandon `write` with no terminal. Those are the seven
events. Repeat the start (`replay`, exit 0), repeat `early` (`delivery`,
exit 1 `SIGNAL_REJECTED`), then confirm `output` (exit 0). No eighth event.

Within the root one `(appId,N)` binds one direct or workflow admission.
`run` and its queued counterpart use the same key. Compare kind, exact
revision and activity or workflow plus plan, canonical input and caller
metadata. Delivery time, transport, paths used to supply bytes, epoch and
worker state are not inputs. Reusing a name across kinds conflicts. Test
`a/a` and `a/b`, `a/meta`, direct/workflow and changed target in both
orders: one creation, then an exact replay or `CONFLICT`. A foreign revision
root fails even earlier with `WRONG_STORE`. Mapper errors create nothing.
As in the [M1 winner proof](profile.md#inherited-m1-probes), bind each
overlapping call to its own mapper and reply. For local `a/b` use the
linear workflow whose first activity selects the workflow input. Compare
the fresh winner's input at admission, receipt and selected invocation;
for `a/meta` compare the caller too. A consistent private decision for
the losing mapper still fails `decision-scope`. For a literal selector
compare the invocation to the selected value, not the raw workflow input.

On any retained decision, `replayed:false` only on creation. Lose the reply,
move the cursor, change owner, then repeat. Preserve identity, target and
original outcome/reason or decided generation; return `replayed:true` with
**fresh**, consistent `current`, `attempt` or `admission`. Neither private
decision nor public receipt authorizes dispatch, a previous owner, a fresh
epoch, new delivery or replay of app code. Revalidate every nested link
before projection. Exact repeats remain readable while paused. An ID `R`
is scoped to app and operation family (`signal`, `cancel`, `reconcile`,
`admission`); bind actor, original target, user-supplied preconditions and
canonical arguments. A changed reuse conflicts before considering the new
target. Keep the original event, head, fence and proof binding privately;
don't compare the **new** head to the **old** head on receipt lookup.

* `submit` and `start` admit only. New foreground `run` takes matching
  exclusive authority and serves **only** its own run, until terminal,
  uncertainty, a wait or a [dispatch stop](#dispatch-stops); release the
  session at that point. An exact `run`
  replay only observes progress. `resume` may take a fresh idle session or
  the explicitly indicated predecessor and continue that named run only,
  including an eligible timer. An ineligible timer or signal wait returns
  in progress. Already terminal/blocked `resume` without takeover is a read.
  No implicit replacement. Use authenticated exact live routing for
  queue/control mutations, else short-lived authority on proven idle; never
  fall back on ambiguous ownership. Acquire, admit and release an offline
  queued submission in one transaction: abort consumes no epoch; commit
  leaves IDLE even after reply loss. `reconcile` requires quiescence.
* `worker` takes one new session from IDLE, or explicitly replaces ACTIVE
  or DRAINING at E, flushes its epoch **before** dispatch, exits 0 after
  drain. A killed worker has no fabricated exit. `stop` compares ACTIVE E,
  commits DRAINING then returns; `drain` enters or joins DRAINING at E and
  returns after IDLE E. No new claim/start, timer fire or replacement during
  graceful drain by that session; release unstarted claims, finish started
  supervision. Verify exit separately. Repeat an old E after release:
  `STALE_EPOCH`. Ambiguous replies require status readback.
  Never print a second acknowledgement. After acknowledgement, an invalid
  attempt blocks that invocation but the worker remains available to drain.
  On authority loss finish supervision, exit 4 `STALE_EPOCH`; on fatal
  pre-claim I/O or changed launch bytes exit 6 `IO` or `INTEGRITY` with
  unchanged work and no implicit release.
* Recovery-only replaces exactly E, fences and accounts for outstanding
  claims/starts, releases to IDLE at E+1, no settings or dispatch. Include
  an unrelated ready run and overdue timer, unchanged. Repeat with original
  E: `STALE_EPOCH`. On an interrupted recovery inspect the actual epoch.
  A named takeover must match that foreground owner, not an unrelated
  worker. Plain takeover may dispatch only after recovery.
* Pause OPEN G → PAUSED G+1; resume PAUSED G → OPEN G+1. Compare exact
  state and generation in the transaction. Freeze admission, not existing
  work, signals, cancellation or reconciliation. Replay the pause after
  resume: retain G+1 with current OPEN G+2, no new pause. Reject a fresh
  stale request or a delayed prepared submission across close/reopen.
* For signals retain accepted **and rejected** deliveries in the run stream
  and refresh any locator head, even if the cursor is unchanged. For an
  **unused** ID on missing
  N, `UNKNOWN_RUN`, null scope/current/reason and false replay; consume no ID.
  On a RUNNING signal wait accept only the exact waiting step (`ACCEPTED`,
  null reason). For every other delivery to a workflow, retain `REJECTED`
  with the **first** applicable reason, following
  [Node](../../../src/ledger/execution/signal-rules.js#L23-L46) and
  [Rust](../../../sdk/rust/resident/src/ledger/signals.rs#L9-L29):
  undeclared signal **or different signal while waiting** → `unexpected-signal`;
  otherwise non-RUNNING (including BLOCKED/UNCERTAIN) **or** declared index
  ≤ cursor index → `late-signal`; otherwise → `early-signal`. No inbox.
  Unused ID on direct target: `UNSUPPORTED`, no ID consumed. For **both**
  accepted and rejected deliveries replay the same canonical value with a
  different file and whitespace. Also replay `order` with `order-equivalent`
  and `[1,100,1.5]` with `[1.0,1e2,1.50]`; each preserves its decision
  without a new delivery. Change just actor, signal, value or name
  (another workflow, absent name, direct `single`): 4 `CONFLICT` in every
  case, no absence receipt, no new decision, no lookup of the new target.
* Trial `print`: `go` before creation → unknown, same ID during `wait` →
  early; after fire, replay early; send `other` → unexpected. Race two
  fresh `go` deliveries of `1` and `2`. Pause before dispatch. One accepted
  with exactly its own output and one READY `write`; loser late. Repeat
  all IDs after `write`, preserving decisions and observing current terminal.
  Replay with only file whitespace changed succeeds. Check no raw payload
  in any receipt. Also accept a signal that ends in successor overflow.
* Order witnesses: use signal `a`, signal `b`, activity `write`, signal `c`.
  Accept `a`. While waiting at `b`, fresh `a` (passed) and `c` (future)
  both reject **unexpected**, then `b` accepts. At RUNNING `write`, fresh
  `a` is late and `c` early. Lose the start: at BLOCKED/UNCERTAIN, fresh
  `c` is **late**, undeclared `other` unexpected. Replay all earlier IDs
  against this head: original answers, current blocked projection, no append.
  Each new rejection added one event, never consumed a wait or changed U.
* For `cancel`, **first** replay an exact retained key; changed reuse
  conflicts. For a new key a terminal run or **any** prior cancellation
  decision wins over current eligibility: 4 `CONFLICT`, empty stdout,
  no receipt, ID consumption, event, epoch or delivery. Only the **first**
  new decision is `CANCELLED` before begun work, `REQUESTED` for an active
  start or `FENCED` on already blocked work. At head 9 on both `fenced`
  and `requested` above, repeat `stop` and separately send `second`.
  The former returns 0 and the original FENCED or REQUESTED with
  `replayed:true`, current BLOCKED/UNCERTAIN; the latter conflicts in
  **both** histories. Never convert the earlier REQUESTED to a new fence.
  At each of these four cuts require U7 (`fenced`) or U9 (`requested`),
  explicit `work:[]` and exactly the original `pages` hold for `print`'s
  `write` attempt. Omit either observation, restore the last RECOVERY
  row at U−1 or at 9, invent a READY locator, or remove or change just
  the run, group or attempt on the hold. A correct reply cannot mask drift.
* Only the explicit `cancel` command creates an operator request in this
  proposal. No implicit request ID or host cancel on foreground `SIGINT`
  or `SIGTERM`. If the owner dies, apply the ordinary loss and recovery
  rules. Mapping OS signals to requests remains an [open 0013 decision](register.md#cancellation-and-reconciliation-differences).
* `reconcile` selects the immutable host capture for attempt ID T at
  uncertainty event U and verifies the [separate ordered witness](interruption.md#capture-and-later-decisions).
  Verify the named run, pinned app and revision, exact U, current head,
  evidence and quiescence under exclusive authority. No `--evidence-file`,
  outcome, fence or caller-chosen transcript. Confirmation is necessary
  but never proves the runner or helpers stopped.

### Replacement intent

**Proposed exception to [0013's delivery requirement](register.md#cancellation-and-reconciliation-differences),
pending owner and ADR review.** Start from `publish` head 6, STARTED
`write`, generation 1, ACTIVE 2. Use a fresh root per order. For each
`cancel --name print --request-id stop --json` check the exact
[private cut](stops.raw) including `authorityMarks` **at the command**:

| Trial | Authority and order | Proposed command result |
| --- | --- | --- |
| `dead-active` | X at 95. Try the command **before** any takeover. ACTIVE 2 is unreachable. | 4 `OWNER_ACTIVE`, empty stdout, no receipt, R, ID consumption, delivery or epoch change. RECOVERY at 6 and hold unchanged. |
| `replacement-intent` | V at 96 while epoch 2 is alive; R97 T99 A101 | REQUESTED via 3; no delivery |
| `replacement-before-terminal` | V at 96 while epoch 2 is alive; R97 A98 T99 | Same command cut as `replacement-intent`, opposite A/T order |
| `replacement-after-death` | X95, **then H96**, R97 T99 A101 | Fresh command to the **new** live session at 3: REQUESTED, no delivery |

V and H are separate trials of `worker --slots 1 --takeover 2 --json`.
Compare the exact predecessor, commit ACTIVE 3 with a fresh session and
verify its acknowledgement. Neither acquisition adds a run event or adopts
the old writer. X alone cannot perform this comparison. `X V` fails even
at a tie; `V X` can record the old owner's subsequent death. For the
`dead-active` control perform H **after** the refusal, without another
command: retain no R, observe T99 and A101 at U7, reconcile at 8 after
drain. Never convert the refused call into the `replacement-after-death`
request or infer an implicit takeover.

For the three successful routes pause after acquisition **before** recovery
abandons the start. Compare the authenticated live session, head, cursor,
generation and original attempt fence in one transaction. If R wins:

1. `CANCEL_DECIDED:REQUESTED` at 7, committing epoch 3, attempt still at
   2. Exit 0 with `replayed:false`, `REQUESTED`, current STARTED,
   RUNNING/RUNNING, ACTIVITY_RUNNING. Refresh RECOVERY to 7. Keep the
   `pages` hold. No new epoch, guard handoff, cancel frame or app release.
   Neither `V R` nor `X H R` can satisfy the [prior authority rule](interruption.md#ledger-winner-guard-and-proof).
2. Use `requested`: late rejection at 8 refreshes RECOVERY again; the
   replacement commits A at 9 with that exact R retained. Now BLOCKED,
   no work, still holding. Replay `stop` or send `second` as above.
   If A instead beat a **bound** request, the stale call conflicts. Only
   a fresh first request after A can return FENCED, never backfill R.
3. The original guard captures genuine completion at 99 before D=100.
   Preserve only the host start. As in `cancel-recovered`,
   reject a late signal at 10, drain to IDLE 3 and reconcile at 11 under
   4 with U=9. The old attempt stays ABANDONED. Here the verified final
   invocation and run **complete** with result 1. No direct late commit
   or cancelled outcome. For a nonfinal success keep the [proposed
   cancelled prefix](register.md#owner-decisions-still-blocking-implementation).

Require the exact named orders. Remove V from **each** live trial and
rebuild an otherwise valid epoch-2 request and proof: reject as a
replacement. Copy either complete order over the other: reject even
with self-consistent times and hashes. Also reject a substituted epoch,
wrong U, `X R H`, H without X, or a guard handoff or delivery from H's R.
On each successful route reframe the completion with JSON `true` in
place of numeric `1`. Refresh both bindings and the resolution. This
passes ordinary frame and proof checks but fails the named replacement
trial at `replacement-intent`: require the exact typed completion.

## Dispatch stops

These are proposed **operator 2** outcomes for healthy storage. Test
`run` and `resume` from IDLE E, matching settings, exclusive foreground
acquisition E+1. The following stops release to IDLE E+1 with private
session cleared **before** replying. Confirm the run, receipts, holder,
epoch, locator and zero new initializers/entries after restart.

* **Unresolved hold.** A different uncertain `save` holds `pages`.
  Admit `run --activity save --name single --json -- a` once or `resume`
  an already admitted READY member. Do not claim, wait indefinitely, release
  the other hold or invent uncertainty. Return the normal `run` (new,
  `replayed:false`) or `resume` document with READY, RUNNING/RUNNABLE,
  ACTIVITY_RUNNABLE and `attempt:null` for a never-claimed member, exit 1
  `IN_PROGRESS`. Retain one ACTIVITY row, generation 0 and only ADMITTED
  for this fresh direct run. If already progressed, retain the actual
  activation, head and last attempt. Background workers skip the held
  member, remain ACTIVE and can serve unrelated work.
* **Unsafe deadline sum.** In a fresh root replace `publish.steps` with
  just its timed `write`, changing the selector to literal 1 (`timeoutMs:10`).
  Use `run --workflow publish --name print --json -- a` at `S=MAX−9`.
  Separately `resume` the READY `write` of the original `publish` at that
  instant (after its timer and `go`). The run is already admitted.
  Append CLAIMED, then on unsafe addition **no STARTED**: commit
  `ABANDONED(started:false)`, release that claim's hold and restore the
  same READY invocation, generation 1 consumed, ACTIVITY locator at the
  new head. No start binding, deadline, terminal, uncertainty or automatic
  re-claim. Following [0028](../../../docs/architecture/decisions/0028-versioned-durable-operation-receipts.md#a-durable-negative-decision-or-explicit-absence-is-still-a-receipt),
  emit the durable `run` (`replayed:false`) or `resume` document before
  exit 1 `IN_PROGRESS`: READY, RUNNING/RUNNABLE, ACTIVITY_RUNNABLE,
  `attempt:{generation:1,status:"ABANDONED"}` at `write` index 0/head 3
  or index 2/head 5 respectively. A worker already acknowledged
  keeps that single document, performs the same unstarted disposition,
  releases to IDLE at its own epoch and exits 2 `LIMIT`. If interrupted
  while still CLAIMED, require ordinary fenced unstarted recovery. A
  combined fire/start must never commit a partial start; on unsafe sum
  stop at READY then claim, or commit fire with CLAIMED only, then apply
  this same unstarted disposition.
* Exact `run` replay after either stop: 1 `IN_PROGRESS` with `replayed:true`,
  no acquisition or dispatch; after overflow show `{generation:1,status:"ABANDONED"}`.
  A later explicit resume or new worker may claim when eligible (generation
  2 after overflow), never recycle the abandoned attempt. Contrast an
  impossible **initial** request/timer (`publish` at MAX−4): 2 `LIMIT`
  before admission, empty stdout, no head or new epoch.
* **Stale cancel.** Pause an unused key after binding the exact head and
  activation. Commit the competing transaction first. Recheck the key
  (an exact concurrent duplicate replays), then require the stale loser
  to reread the winner and return 4 `CONFLICT`, empty stdout, **no**
  receipt, ID consumption, new epoch, host frame or mutation. Never retry
  it on the newer head, even with an identical cursor. A separate fresh
  invocation may bind an eligible new head. If cancellation wins first,
  no fire, claim, start or consumption; a fresh declared signal is late.

| Synthetic race | Bound head | Winner → new head | Complete work at new head | Generation / `pages` holder |
| --- | --- | --- | --- | --- |
| `fire-wins` | 1, timer wait | TIMER_FIRED → 2, waiting for `go` | `[]` | null / none |
| `signal-wins` | 2 after that fire | SIGNAL_ACCEPTED → 3, READY `write`, never a second fire | ACTIVITY → `write` invocation | 0 / none |
| `claim-wins` | 1, direct READY | CLAIMED → 2 | RECOVERY → `single` attempt | 1 / that attempt |
| `start-wins` | 2 after that claim | STARTED → 3 | RECOVERY → same attempt | 1 / same attempt |
| `rejection-wins` | 1, timer wait | SIGNAL_REJECTED → 2, same wait | TIMER → `wait` timer, due 85 | null / none |
| `fire-claim` | 1, timer before activity | TIMER_FIRED + CLAIMED → 3 atomically | RECOVERY → two-step `write` attempt | 1 / that attempt |
| `fire-start` | 1, timer before activity | TIMER_FIRED + CLAIMED + STARTED → 4 atomically | RECOVERY → two-step `write` attempt | 1 / that attempt |

All start with ADMITTED. Use the original `publish` for `fire-wins`,
`signal-wins` and `rejection-wins`, direct `single` for the two direct
cuts. For both combined cuts use a fresh two-step `publish`: keep `wait`,
remove `go`, select literal 1 at `write` index 1. Derive `@pair-revision`,
`@pair-wait` (the `wait` continuation), `@pair-timer`, `@pair-continuation`
(the `write` continuation) and `@pair-attempt` from that plan and generation
1 in the [ID chain](profile.md#locks-and-ids). Independently reconstruct
the two-step plan, both continuations, timer, invocation and first attempt.
The `print` run ID is the same but those links differ. Substitute original
links individually, then substitute the same wrong attempt on both the
locator and hold.

Observe `bound={head,activation}` privately **at the pause**. Check the
head immediately before the winner's entire last transaction. Check the
activation at that head: run, revision, step ID and index, status and
continuation (null for direct), plus timer ID and due, signal wait ID,
or invocation ID, generation, attempt ID and fence as applicable. A
never-claimed direct activation has generation 0, null attempt and fence.
Remove or substitute each coordinate separately. For `fire-claim` and
`fire-start`, move **only** the bound head from 1 to each interior sequence
and the winning head. Then keep the bound head at 1 and change only the
winning head, then only the locator head, to each earlier sequence. In
particular, 2 is never a visible cut there, nor is 3 in `fire-start`.

Match every event and transaction ordinal, including equal-length prefixes.
In all seven cuts stop before app release. Verify the **whole** work set
against the [locator rule](profile.md#storage-scheduling-and-cuts) and
the exact generation (null for no invocation), original epoch-2 fence and
`hold={runId,group,attemptId}` for claimed or started work, both null
otherwise. Mutate each coordinate, generation, fence and holder separately.
Reject even a single stale timer or early ACTIVITY at `fire-wins`; missing
work is not an explicit empty set. Also race final and successor-failing
consumptions. Check the runtime's actual [fire boundary](limits.md#six-continuation-trials).

[stops.raw](stops.raw) fixes private cross-checks, one trial then a space
and JSON. Foreground rows start at IDLE 3. `document` is the exact public
shape or null for empty stdout. Every `hold` is the whole
`{runId,group,attemptId}` or explicit null. `releases` counts app releases.
`resume-held` uses the `held` history. Check these cuts independently:

| Stop | Holder of `pages` | Complete work |
| --- | --- | --- |
| `held`, `resume-held` | `print`'s uncertain `write` attempt | `single` ACTIVITY at 1, direct invocation |
| `dead-active` | `print`'s STARTED `write` attempt | `print` RECOVERY at 6, original attempt |
| `replacement-intent`, `replacement-after-death` | Same original holder through R | `print` RECOVERY at 7, original attempt |
| `direct-fenced` | `single`'s uncertain generation-1 attempt | `[]` at 5 |

Reject a bare attempt ID. Remove or replace just the run, group or attempt
on each holder. Keep it intact and remove or replace each locator coordinate
in turn. Check `dead-active` before H, including the original continuation,
head 6 and null due. At `direct-fenced` omit the empty work observation or
restore RECOVERY at 3 or 5; each fails.

`retry-unstarted` checks the private READY cut at 3 before direct
generation 2. Compare the [full locator](profile.md#storage-scheduling-and-cuts)
on every stop. Only in `overflow`, expand `@timed` in scope and work and
`@write-continuation` and `@write-invocation` in work from the one-step
variant. At `resume-overflow` use the original `publish` links at head 5.
Swap their revisions, continuations or targets one at a time: the same
app/name run ID cannot conceal the error. No token appears on the wire.
Check the losing cancel at each winning head and
the fresh and replayed requests on both blocked histories. The last three
rows give the output fields for a workflow with nonfinal `p` returning 1,
no successor. Require actual REQUESTED at 4 on direct `nonfinal` and
`nonfinal-prior` (rejection at 5, U=6); require FENCED at 5 after U=4 on
`nonfinal-recovered`. Replacing the decision with `SIGNAL_REJECTED` keeps
the count but **cannot** justify this cancelled prefix. Neither a private
observation wrapper nor an event list belongs on stdout.

## Sensitive reads

Verify consent **before** general usage, identity resolution or storage.
In inherited [consent-01](../interfaces.md#root-01-and-consent-01) run
`wharfie output --name N --confirm-sensitive-output --json` with only the
confirmation token replaced. Check the [exact arrays](../schedules.json)
on **both builds**, crossing empty `missing` and completed, drained `present`
roots with all five substitutions:

| Variant | Replacement tokens, in order |
| --- | --- |
| `omit` | none |
| `double` | `--confirm-sensitive-output` `--confirm-sensitive-output` |
| `value` | `--confirm-sensitive-output=true` |
| `abbreviate` | `--confirm-sensitive` |
| `after-separator` | `--` `--confirm-sensitive-output` |

All ten give 2, empty stdout, `CONSENT` + LF and **zero** calls to a
failing resolver. No launch, lookup, disclosure or mutation. With exact
consent require 3 `NOT_FOUND` without creation on absence and the same
verified output on reopen after cleanup. On six fresh instrumented copies
remove or alter one output, protocol record or exit binding. **Keep exact
consent**: require 6 `INTEGRITY` with empty stdout even if the summary and
final value survive. Check redaction on both streams.

For local operator 2 repeat the substitutions in place on `output` and
`logs`, preserving all other tokens. Exercise omitted, doubled, `=true`,
abbreviated and misplaced runner confirmation on `reconcile` separately.
Consent is not access; require local read permission and exact pinned scope. Read
only, no migration, repair, dispatch, app load or epoch. Rebuild and rehash
from a consistent snapshot. Verify every supporting transcript and payload,
including terminal, before rendering one whole document. No partial result
on any validation or size error.

Both documents have `authority:"none"`, `authoritative:false`,
`disclosure:"application-sensitive-unredacted"`, `integrity:{verified:true}`.
Use compact JSON; escape C0 as in codec-01 and all U+007F and above as
lowercase `\uXXXX` UTF-16 units, including keys. Preserve exact parsed values.
Bound **after** escaping, before LF. Confirmed application values only may
contain secrets. Test an ESC, bidi control, astral key and secret sentinel;
check both streams, including failures. No framework fence, digest, settings,
path, transcript, actor, reason text or input in redacted output.

* `output.snapshot={runKind,status,lastSequence}`: manual or workflow, exact
  runStatus and head. Manual outputs `[]`; workflows include **every**
  completed step as `{stepId,stepIndex,value}` in order, including timer,
  signal, successful cancelled prefix and successor failure. Terminal null
  for RUNNING/BLOCKED, `{type:"completed",result}` on completion (repeat
  final value), else `{type,error}`. CANCELLED uses `cancelled` with durable
  request reason even if the [component error differs](interruption.md#concrete-orders).
  FAILED uses `failed` or `protocol-failed`, plus **only timed
  workflow** `deadline-exceeded` with verified evidence. Use the exact
  successor error on overflow. No log, input or attempt metadata.
* `logs.scope` adds `invocationId,activityId,attemptId,generation,epoch` to
  scope, where epoch is the attempt's. `snapshot={count,bytes,lastSequence}`
  is the frozen log prefix; zero sequence when empty.
  `items=[{sequence,acceptedAtUnixMs,level,message,fields},…]` in ascending
  attempt sequence. Verify the **entire** current auxiliary chain (including
  count, tip, cumulative canonical bytes, entries, scope, payloads and fence)
  on every page. Missing attempt is not an empty page. Any retained log on
  an unstarted attempt is corruption. Default 50, maximum 100 items.
* `nextCursor` null at end; else unpadded base64url of canonical
  `{schemaVersion:2,scope,snapshot,nextIndex,previousSequence}` ≤4096 ASCII
  bytes. `nextIndex` counts items already returned from this prefix;
  `previousSequence` must equal the actual sequence at `nextIndex−1`
  (zero-based). Both are positive integers below the frozen count. Match
  the requested attempt's exact scope and recompute count, cumulative bytes
  and last sequence for the specified prefix of the verified chain. Reject
  noncanonical encoding, unknown fields, foreign scope, inconsistent prefix
  or boundary, out-of-range coordinates and corruption **even beyond** page
  end with 6 `INTEGRITY` and empty stdout.
* As in [0023](../../../docs/architecture/decisions/0023-sensitive-activity-log-disclosure.md#pages-freeze-one-verified-prefix),
  the cursor grants no authority. Reads leave no issuance record. Accept
  every canonical in-scope boundary that passes the checks above. No page
  size, digest, partition ID, content or fence in a cursor.
  With three logs, L=2 → `[1,2]` and coordinates `(2,2)`. Change just one
  coordinate to 1: reject `(1,2)` and `(2,1)`. Change **both** to 1 and
  re-encode: the bytes equal the valid cursor from L=1 → `[1]`. After
  appending a fourth log, continue with L=2: `(1,1)` returns `[2,3]`,
  `(2,2)` returns `[3]`. Both keep the three-entry snapshot and end with
  null `nextCursor`. A fresh L=4 returns `[1,2,3,4]`.

## Exit and error matrix

Errors: exactly the uppercase code plus LF on stderr. **Empty stdout**
except the explicit receipts here. Apply this precedence in order:

1. Exact consent (including runner confirmation), then other argv.
2. Staging pin, descriptor, support, pinned identity, existing store binding.
   Use [M1 declaration precedence](../interfaces.md#reads-and-refusals)
   with the local versions and capabilities. Invalid bytes, missing fields,
   bad versions, duplicate or reordered supported capabilities beat unsupported
   features. A well-formed disabled profile or capability alone is `UNSUPPORTED`.
3. Read and validate supplied input including mapper or bounded signal file
   and whole output. Invalid bytes fail before decision comparison. Resolve
   the **app-scoped key before target-specific lookup**, even if N is absent
   or direct. Verify any stored decision and its bindings. Changed reuse →
   `CONFLICT`; exact replay → verified current observation. Neither depends
   on fresh eligibility, admission state or settings. A damaged binding
   fails integrity, never a fabricated replay.
4. For unbound requests only, resolve target and operation eligibility,
   then required execution settings before authority or epoch comparison.
   Check state, generation, head, fence and evidence in the transaction.
   Recheck key and bindings on a competing commit. Verify contents before
   projection. Reads, queued admission, drain and recovery-only need no setting.

No diagnostics
from parsers, paths or handlers. An output-device failure can lose the
reply, never undo a decision.

| Exit | Code and trigger |
| --- | --- |
| 1 | With `run`/`resume` receipt: `FAILED`, `CANCELLED`, `UNCERTAIN` or `IN_PROGRESS` according to current, including READY after unsafe STARTED sum. With rejected signal receipt: `SIGNAL_REJECTED`. |
| 2 | `CONSENT` bad confirmation (including runner confirmation); `USAGE` other malformed argv; `DESCRIPTOR` invalid declaration; `SETTINGS` missing or invalid execution setting; `MAPPER` failed/timed-out mapper or invalid reply; `PAYLOAD` invalid signal; `LIMIT` impossible initial request/timer, oversized signal, exhausted safe counter or already-acknowledged worker stopping on unsafe STARTED sum. |
| 3 | `NOT_FOUND` missing store/run/attempt; only unknown-run signal includes the explicit absence receipt. |
| 4 | `CONFLICT` changed key, stale conditional cancel or disallowed repeated cancellation; `STALE_EPOCH` wrong takeover/drain/stop predecessor; `STALE_GENERATION` wrong admission predecessor; `OWNER_ACTIVE` required idle or unreachable active owner; `PAUSED` fresh admission while paused; `EVIDENCE` wrong anchor, unconfirmed exit or insufficient proof. |
| 5 | `UNSUPPORTED` unknown operation/profile/capability; `WRONG_STORE` foreign, incomplete or incompatible root. |
| 6 | `INTEGRITY` corrupt/missing required content, invalid cursor, inconsistent projection or oversized disclosure; `IO` inaccessible file, storage, sync, watchdog or cleanup failure. Cleanup after a rendered decision may retain its document. |

`submit`, `start`, `cancel`, accepted `signal`, successful `reconcile` and
verified reads return 0 even for later FAILED/BLOCKED work. No result-only
shortcut. A known stale epoch or bad stored link cannot become a receipt.

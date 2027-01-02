# Blood execution · M1 timer and recovery

[#533](https://github.com/wharfie/wharfie/issues/533) extends Blood's
[dispatch-disabled admission](../ledger/README.md) for the locked
[capture → wait → verify case](../../../conformance/v1/timer-replay-01.md).
It supplies durable decisions and projections to
[#496](https://github.com/wharfie/wharfie/issues/496). The consumer owns
operator parsing, consent, clock samples, the worker loop, control transport
and integration with the external judge. The probes here are private
one-operation Linux x64 processes. There is no public command or daemon.

## Build boundary

Use [build.sh](build.sh) as the staging recipe. In a fresh Blood 0.0.30
workspace include `codec/lib`, `stage/lib` and `guard/lib`. Copy
`ledger/lib` into a single package, then overlay this directory's [lib](lib)
onto it, replacing **both** `profile.blood` and `package.blood`. The
package name stays `ledger`. Add the pinned SQLite amalgamation and header.
Allow FFI on each dependency edge to `stage`, `guard` and `ledger`.
The execution build omits the standalone worker's `ready`, `acquire`, `draining`
and `release` operations. There is no runtime choice of layout.

The [#526 ledger](https://github.com/wharfie/wharfie/commit/4a5537e72f22e71ba5e2721b0e861bb930d80668)
includes `entry.blood` and `journal.blood`. The current stage is `66e0001f`.
Both manifests allow the SQLite VFS and process-slot symbols. Use the
execution manifest for all three consumers below. The guard library
is `7dfd6476`. Use a fresh disposable database for this draft.

| Consumer | Additional staged files |
| --- | --- |
| Ordinary worker and operator | None. Use `guard/lib/direct.blood`. |
| Instrumented worker | Replace `guard/lib/direct.blood` with `guard/observe/direct.blood` and add [observe](observe) to `ledger`. |
| External private reader and verifier | Add [reader-stage](reader-stage) to `stage` and [reader](reader) to `ledger`. Use `stage.offline()` to check the pin, descriptor and payloads from a separate process. |

The only production code in this directory is the [Blood library](lib).
SQL, transition selection, reconstruction, evidence and decisions are in
Blood. The C adapters supply SQLite and Linux ABI access. The [pinned
toolchain](../../../experiments/blood-runtime/toolchain/lock.sh) is a build
input. Go fixtures, Python controls, the private executables, judge, fault
wrappers and toolchain are absent from the runtime dependency graph.

## Worker handoff

Follow the [guard contract](../guard/README.md#worker-integration), including
`guard.bootstrap()` first, one thread, one slot and exclusive child ownership.
Provide `stage.Files`, `guard.Os`, `ledger.Os` and `ledger.Sql`. Check
`guard.settings()` before acquisition. Use the same verified `stage.load()`
and one `ledger.open(root, app, true)` connection. Defer `ledger.close`.
`now` is a checked Unix millisecond sample. Guard deadlines use their own
monotonic clock. Treat `Owner`, `Work`, `Ticket`, `View`, `Decision` and
`guard.Report` as private.

The [ledger's process slot](../ledger/README.md#calling-the-library)
covers **all** roots on every thread. Finish `preflight`, and pair
`initialize` with `unlock` before `open`. Keep the store on its opening
thread until `close`, including between transactions. A second open,
preflight or initialization returns `IO`. Use separate processes for
concurrent operator, worker and reader calls. Never open another file
descriptor for the main inode in the worker: closing it can release the
worker's POSIX locks. The guard child drops the database descriptor before exec.

1. Observe the predecessor outside the writer. Pass it to
   `acquire_worker(store, app, prior, replace_epoch, now)`. Ordinary
   acquisition requires IDLE. Only an explicit matching epoch can replace
   ACTIVE or DRAINING. The writer compares state, epoch and session, then
   recovers the latest verified prefix in the acquisition transaction.
   Acknowledge the returned epoch before dispatch. Even on lost-result
   readback, honor a returned DRAINING state.
2. `poll_work(store, app, token, now)` returns `EMPTY`, `DRAINING`, `TIMER` or
   `ACTIVITY` in `work.kind`. A draining owner observes `DRAINING` even
   with an occupied slot. For an active owner, any `RECOVERY` row returns
   `STALE_EPOCH` before selection, including when a live admission has
   queued an activity on another run. Timers due by the sample `now` come
   first, earliest due time first, then runnable activities by run ID.
   Only when nothing is runnable does it return a later timer, the earliest,
   to wait for. If the clock reads earlier than a run's latest fire, its
   next activity is not runnable yet and is passed over.
   The result includes the exact `head`, `target_id` and `due`
   (−1 outside a timer). Wait outside SQLite, and poll again at intervals:
   another run can become runnable first. Polling changes nothing and the
   sample carries no authority.
   On the first eligible sample call `fire(store, app, token, work, now)`.
   The original due time, head, continuation and timer must still match.
   Fire commits the timer value and the selected successor together.
   Poll again immediately for that activity.
3. `spool(store, app, token)` provisions the private directory under a
   short writer, then returns its path. With that writer gone, call
   `guard.prepare(app, spool, settings)` and arrange cleanup on every
   return. After any prepared pause, `claim(store, app, token, work, h, now)`
   rechecks the prepared guard **before** obtaining a writer. The returned
   ticket names the new generation, attempt and random fence.
   `start_attempt(store, app, claim, now)` commits the exact start, including
   input and fence, and returns the STARTED ticket. Neither call releases
   the guard. No activity starts before the fire that led to it. If the wall
   clock steps back behind that fire, both calls return `CLOCK_BEHIND` and
   write nothing. This code is for the worker, never operator output:
   - From `claim`, clean up the guard and poll again.
   - From `start_attempt`, the same ticket still holds the slot, also during
     a drain. Retry with a fresh sample at least every 50 ms. A guard lasts
     60 s from preparation and STARTED cannot be undone. While waiting,
     replace an ageing guard before the next try. Prepare the new one on the
     path already returned by `spool`, which itself refuses during a drain.
     A takeover ends the wait with `STALE_EPOCH`.
4. **Keep that connection open** through `launch(store, app, ticket, mut h)`.
   Supply the unbound handle once. STARTED also installs a
   connection-local in-memory permission keyed by the event seal.
   `launch` spends it before `guard.bind` in a checked transaction with
   `main` in READ and only `temp` in WRITE. Require a confirmed commit of
   that deletion. On any error stop before binding or sending. The deletion
   adds no durable event or main-file write. A copied ticket and a fresh
   guard cannot repeat the launch. A reopened connection has no permission.
   The short `BEGIN IMMEDIATE` rechecks the full owner,
   revision, head, continuation, invocation, generation, attempt, fence,
   seal and start through the nonblocking `guard.release` write, then rolls
   back before supervision. `guard.release` samples `Os.now()` before
   sending. In the last 500 ms of preparation, it samples again after a
   successful write and can publish that upper bound using `lseek` on
   the shared launch descriptor. This leaves the sealed bytes intact.
   For the three delivery cuts only, use
   `launch_armed(..., mut h, boundary)`; it binds and arms before that same
   writer. Call `guard.await_cut` outside the writer.
5. Never retry a failed or ambiguous release. Call `guard.collect(mut h)`
   outside SQLite. Use `settle(store, app, ticket, report, now)` for a collected
   report, or `abandon(store, app, ticket, now)` after a failed bind or
   send while still current. An unverified report produces a started
   abandonment. A verified report must also pass `guard.verify` against
   the durable start. The whole transcript, exit facts, event, output,
   cursor and work change commit together. On `STALE_EPOCH` clean up the
   guard and stop using the old token. Run any authorized `guard.capture`
   after commit, before `guard.cleanup`. Require successful cleanup before
   acknowledging removal.
6. A drainer calls `request_drain(store, app, prior, epoch)` with the
   observed ACTIVE owner and waits for IDLE separately. A drain keeps the
   session and allows the in-flight slot to finish. It blocks new claims
   and timer fires. If a drain races selection, `spool`, `claim` or `fire`
   can refuse with `STALE_EPOCH`. Clean up any preparation and call
   `poll_work` with the original token to distinguish DRAINING from loss
   of authority. On `DRAINING` call `finish_drain(store, app, token)`;
   outstanding recovery work prevents release. The execution verifier
   requires both the drain ID and release ID on every released worker epoch.

Replacement appends one ABANDONED event for the interrupted slot. A claim
without STARTED returns to READY with the same invocation and retained
generation. The next claim increments generation. A STARTED attempt without
committed settlement becomes BLOCKED/UNCERTAIN permanently, even with no
physical delivery or a later successful guard exit. Other committed heads
survive takeover unchanged. The recovery path never reads loose frames.

## Reads and evidence

For creation and replay use [the original admission calls](../ledger/README.md#calling-the-library).
Pass the exact pending decision and request to `commit` on that same
connection. Even an identical replay has a fresh inner savepoint. The
handoff covers the full current view, including the two empty invocation
fields for a WAITING cursor. A rejected commit handoff rolls back its
pending writer. Only after success call `start_json(app, name, decision)`.

Open logical readers with `writable=false`. `inspect_json(store, app, name)`
and, after operator consent, `output_json(store, app, name)` return compact
[operator documents](../../../conformance/v1/interfaces.md#operator)
without the final LF. Output escapes control and format characters and
checks the 64 MiB bound before returning. Only application values appear
in the sensitive fields.

Each new transaction uses [checked entry](../ledger/lib/entry.blood),
including ambiguous readback, private snapshots, STARTED and the permission
spend. On a preopened handle this discards cached pages, obtains SHARED
on SQLite's own main file, then checks current membership, inode, both
identity pages and the base tail before pager recovery. A denied lock
restarts the entry checks. Only a successful entry installs its rollback
cleanup, so a refused nested read leaves a pending admission intact.

Every read and decision checks the catalog, SQLite integrity, authority
history and the entire store. [The fold](lib/sequence.blood) re-derives
activations, IDs and selected inputs from the authenticated plan and
verified earlier results. [Physical checks](lib/check.blood) compare every
row, including the latest timer after consumption and the stored
disposition. Orphans, extra or missing rows and reordered events fail
closed. [Evidence verification](lib/evidence.blood) replays the actual
framed BLOB, checks EOF, reporter, group and leader exit, and rehashes
start, component sequence and terminal. `failed` and `protocol-failed`
retain different dispositions and the original error. A terminal with
incomplete evidence cannot resolve the run.

Each event has its own commit (`txn=seq`). The first seal binds the
admission nonce. Later seals chain the prior seal, a new random operation
ID, authoritative session, event coordinates, body and applicable start
or raw transcript digest. On ambiguous COMMIT use a fresh checked snapshot
and require that exact seal at that sequence, even if a later owner has
advanced the head. A competing identical write after rollback has a
different seal. For admission, pass the decision returned by `commit`
to `start_json`. The verified current view can already be WAITING or
COMPLETED while the creator still receives `replayed:false`. See the
[COMMIT controls](AMBIGUITY.md). Authority changes use the
[#526 readback rules](../ledger/README.md#commit-outcomes).
Never resend. The storage model assumes cooperating processes on a private
local filesystem; hashes cannot authenticate a malicious storage owner.

Private only: `snapshot_json(store, app)` serializes the checked stored
rows in one transaction, with exact current and admission session digests,
under the [Observation 1](../../../conformance/v1/observations.md#committed)
16 MiB limit. Use `absent_json()` only after `preflight` finds an empty
root. A published empty database has its own binding and null authority.
For verification-only, check the target app and revision, resolve
`anchor(store, app, run_id, invocation_id, attempt_id, generation)` and
pass that exact value, submitted bytes and independently observed exit
facts to `guard.verify`. Only the verifier can return `foreign-attempt`.
An absent anchor or malformed input fails the probe.

## Private adapter: `blood.m1.3`

Use fresh owned 0700 roots. `blood.sqlite3` and its optional DELETE
rollback journal are single-link 0600 regular files. A journal can be
empty immediately before mutation or hot after death. Reuse the
[publication and recovery rules](../ledger/README.md#storage-and-transaction-boundaries).
Only alongside an authenticated database may there be an owned 0700
`guard/` directory. Preserve `guard/<random>/frames` and its
`user.wharfie.guard` xattr when copying physical evidence. Spool contents
are transient. Normal cleanup leaves the empty `guard/` directory.

Application ID 1464222257, user version **3**, 29 × 8192-byte initial image,
catalog on page 1 and `binding` on page 2: `blood`, app ID, selected
revision, `blood.m1.3`, `READY`. No migration. All ten [base tables and
the eligible index](../ledger/lib/schema.blood) retain #526's columns,
including `acquisitions.predecessor`, `drain_id`, `release_id` and
`receipts.admission_id`. At the first offline READY/IDLE 1 each base table
has one row. The [four additional tables](lib/profile.blood) are empty.
The temporary permission never enters a database copy or export.

| Head, normal success | Invocations | Attempts | Settlements | Timers | Outputs | Work |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| 1 READY | 1 | 0 | 0 | 0 | 0 | ACTIVITY |
| 2 CLAIMED / 3 STARTED | 1 | 1 | 0 | 0 | 0 | RECOVERY |
| 4 WAITING | 1 | 1 | 1 | 1 | 1 | TIMER |
| 5 READY | 2 | 1 | 1 | 1 | 2 | ACTIVITY |
| 6 CLAIMED / 7 STARTED | 2 | 2 | 1 | 1 | 2 | RECOVERY |
| 8 COMPLETED | 2 | 2 | 2 | 1 | 3 | empty |

Use `rowid` creation order. `attempts.start` and `attempts.settlement`
are nullable canonical JSON TEXT. The terminal transaction records the
settlement projection on the attempt separately from the full evidence.
Replay verifies the evidence, then compares every projection field.
This lets a private probe remove an exit fact while leaving the original
attempt intact. Earlier draft catalogs without this column fail the
physical catalog check. `settlements.transcript` includes the framed start and all framed
component records, including original prefixes and whitespace.
`settlements.exit` is canonical JSON TEXT with `leaderExitCode`,
`stdoutEnded`, `reporterStopped` and `groupExited`. Missing start or exit
probes set the field to SQL NULL. Missing protocol keeps only the framed
start. An orphan attempt is physically representable; duplicate receipt
keys are constrained. The store holds one in-flight slot and no holds.
`timers` has one row per run: the **latest** timer activated. A plan can
have more. A wait after an activity replaces the consumed row. A wait
directly after a fire consumes one timer and writes the next in the same
statement, which must match the exact unfired row. Each earlier timer stays
in its sealed `TIMER_FIRED` event and its output. Observation 1 exports
that one row as `timer`. See the [adapter recipes](https://github.com/wharfie/wharfie/issues/491#issuecomment-8287478972).

## Hosted controls

[Blood transitions](../../../.github/workflows/blood-transitions.yml) checks
out the exact candidate SHA on Ubuntu 24.04 x64, pins the compiler recipe,
codec, stage, guard, instrumented guard and Go fixtures, and records source
trees and binary hashes. The 32-file case digest must be
`fafa8ebb54b82c6684818b66de33d005d9ebd6c37cef503826dda741b0fca6bf`.
The link map must contain the pinned SQLite implementation and guard.
The workflow builds the private [consumer](probe), [armed variant](armed),
[offline reader](offline) and unmodified [admission probe](../ledger/probe),
then runs:

```sh
python3 -I -B -u engines/blood/transitions/trials.py "$RUNNER_TEMP/blood/engine" conformance/v1
```

[The controls](trials.py) pin the intended descriptor before staging,
sync the synthetic input and its replacement, and check real handler bytes
against SQLite after cleanup. They exercise owner death, a delayed reporter,
interposed drains and takeovers, isolated damaged copies and a separate
link with [#526 fault wrappers](../ledger/probe/faults.c).
The [attempt wrapper](fixtures/attempt.c) relinks the same probe objects
and selects the transaction by its write. It checks SQLite's `main` and
`temp` transaction states, then hides a successful COMMIT or an actual
veto rollback. STARTED and settlement require exact event readback. An
unreadable proof returns `IO`. Either lost spend outcome forbids delivery.
The armed probe checks the original frames and receipt at zero and two
bytes before settling the incomplete reports as started abandonments.
Other controls vary each reported digest, terminal, exit and transcript,
move the clock behind a late fire at poll, claim and start, and check
[overflow](OVERFLOW.md) on both sides of the largest representable due time and the largest
request. A verified capture survives an impossible successor. Two longer plans add a second timer,
directly after the first fire and after `verify`. Each rejects a retained
candidate for the first timer once the second is active, survives takeover,
completes and drains. A lost second COMMIT needs its exact event. The
[profile controls](PROFILES.md) also exercise writable opens, journal
damage and read-only spool refusal.

Two runs share one store to check [selection order](lib/ownership.blood).
A due timer fires while another run stays runnable. A future one never
holds up that activity, and is returned to wait for afterwards. Two overdue
timers fire in due order, against their run IDs. A clock that steps back
between poll and fire cannot fire early, and the next poll still proceeds.

With the clock behind a fire, poll offers another run's work, or nothing.
Claim and start leave the database bytes alone. The same ticket then starts
with a later sample, using its first guard or, during a drain, a
replacement. A takeover still fences it. Replay refuses a STARTED event
from before the fire even with a matching seal. It accepts such a CLAIMED
event, which an earlier store can hold.

Altered calls isolate one check each: a single field of a polled timer
candidate, the start on a ticket at release and at settlement, or a caller
that presents the DRAINING owner. Damaged databases add an extra or orphan
row to `attempts` and `settlements`, an orphan to `timers`, move only the
STARTED time, or change an exit fact together with its projection. The
primary key already excludes a second `timers` row for one run.

The two profiles use the same app and revision for the cross-read controls.
Each publishes and admits into its own root, then spills a second admission
and dies before commit. On clean and hot roots, `strace` must show only
read-only identity checks by the other profile, with `WRONG_STORE` and
unchanged files. The matching reader then recovers the original bytes.

An owner-only `strace` follows the actual nonblocking pipe descriptors,
SQLite's reserved byte and journal deletions. Require one successful
eight-byte send after the two commits with the reservation still held,
then a wait without it. `raw=write` excludes buffer contents. Keep traces
and database copies private.

Clock samples exercise eligibility at the original due time for 2 s and
60 s plans. The full driver measures real dispatch latency and watchdog
deadlines. The offline consumer takes raw synthetic witness bytes with
fixed clean exit facts to exercise the anchor and verifier. #496 owns the
framed exchange, observed exit facts and physical capture. Paired-engine
proof, full schedules and release qualification remain separate. The
[standalone admission gate](../../../.github/workflows/blood-ledger.yml)
continues to exercise its own `blood.m1.2` profile.

[Removed guards](https://github.com/wharfie/wharfie/actions/runs/53233574805):
library `cf8a80af` with ledger library `4a5537e7` passed all 113 controls.
Twenty-two other builds each removed or changed one timer, candidate,
ticket, evidence, row, spool or journal guard. Two source edits bypassed
checked entry. The intended control failed for every one. They ran from a
temporary branch.

[A second set](https://github.com/wharfie/wharfie/actions/runs/53310117734)
covers the request limit, selection order and clock checks added since.
Library `cfe0b5b6` with the same ledger passed all 130 controls. Sixteen
other builds each removed or changed one of the new checks, and every
intended control failed. The first set was not repeated on this library.

At `93843322` the [integrated run](https://github.com/wharfie/wharfie/actions/runs/53213328716/job/164786998798)
checked the updated guard and M6 ledger, including recovery after denied
SHARED access and two one-use launch permissions on one connection.
That run predates the overflow, profile and ambiguous admission changes.
The [93 controls on `30529db1`](https://github.com/wharfie/wharfie/actions/runs/53216997598/job/164798610477)
include all three changes with guard `e66a5b11`.

At `281e73a6` both the [push](https://github.com/wharfie/wharfie/actions/runs/53200478543/job/164746233849)
and [PR head](https://github.com/wharfie/wharfie/actions/runs/53200483270/job/164746249866)
passed all 30 execution controls. Closing the original connection prevented
launch with an otherwise valid ticket and waiting guard. A competing drain
blocked preparation from advancing to claim and prevented a due timer
from firing. An already claimed slot finished at the same epoch. Deleting
the drain receipt from that released epoch failed verification on a copy.
The [admission run](https://github.com/wharfie/wharfie/actions/runs/53200483312/job/164746250665)
also passed its original suite and all 73 review controls.

After merging `64024ee3`, the [push](https://github.com/wharfie/wharfie/actions/runs/53202117403/job/164751427942)
and [PR](https://github.com/wharfie/wharfie/actions/runs/53202124674/job/164751451314)
at `8326c561` passed the original 30 execution controls. The unchanged
[admission suite](https://github.com/wharfie/wharfie/actions/runs/53202124839/job/164751451416)
passed all **112** review controls.

At `4f5e61ee` the [push](https://github.com/wharfie/wharfie/actions/runs/53202719689/job/164753317067)
and [PR](https://github.com/wharfie/wharfie/actions/runs/53202725550/job/164753335791)
passed **43** execution controls, including 13 additions. The
[admission run](https://github.com/wharfie/wharfie/actions/runs/53202725594/job/164753335864)
again passed all 112 review controls.

- The first offline admission matched the layout and counts above.
  The timer replay refused a stale savepoint and two altered views.
  Denied overlapping calls left the original handoff usable. One open
  connection performed both launches with separate permissions.
- With another worker already active, a lost reply to drain or release
  was recoverable by its original ID. A hidden rollback followed by an
  identical operation from a peer gave `IO` to the first caller.
- A peer spilled uncommitted pages while a handle waited after claim,
  STARTED, report, timer selection or private observation. After a traced
  SHARED denial the test changed the version byte and killed the writer.
  All five handles returned `WRONG_STORE` and preserved both SQLite files.
  Restoring that byte permitted exact recovery. The clean case recovered
  at STARTED and launched the handler once.

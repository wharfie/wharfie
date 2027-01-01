# Three independent observations · version 1

Use fresh private roots and synthetic data. A missing channel is a gap, not
an empty result. Check every stable checkpoint against **all** available
evidence; never derive physical counts from logical step counts. No production
SDK, serializer, scheduler or replay routine in the judge.

## Public

Record exact argv, exit or terminating signal, raw stdout and stderr privately
for each [operator action](interfaces.md#operator). Compare shapes, classes,
redaction, scope, current cursor and authority to the same committed prefix.
An intentionally discarded creation reply is still checked by the observer
but is unavailable to the caller retrying the name. A hard kill before the
reply is a separate cut. An inspect concurrent with a commit must show a
complete older or newer prefix. Never splice results from two winners.

## Physical

Observe guard, process and helper launches, PID/group, initialization,
delivery, complete frames in each direction, termination and reaping
independently. Record monotonic times at observation. Keep both successful
and failed launches. On the **activity** branch append `{"pid":PID}` at
module initialization to `init` inside the witness directory. At handler
entry append exactly `{"activityId":A,"attemptId":T}` to `entries` **before**
opening the input. These are compact UTF-8 lines terminated by LF. Open
private precreated regular journals in append mode, write each record in
one append and sync the file before proceeding. Refuse torn rows. Never
truncate or deduplicate. `hold-entry` is a witness file: after sync, wait
while present, before any input read or terminal. The judge can therefore
kill work deterministically without giving a production engine a fault flag.

`spawn-helper` creates a file named `spawn-helper` next to `hold-entry`
before the worker starts. After the entry sync and before waiting on `hold-entry`,
the witness starts exactly one helper in the leader's group (same PGID).
Both ignore SIGTERM while held. The helper closes inherited protocol handles
and appends and syncs one `{"attemptId":T,"pid":H,"pgid":G}` line to
precreated `helpers` under the same rules. `helper-ack` requires the
entry, that line and independent observation of both live PIDs in G.
Both wait on `hold-entry`. `remove-gate` removes `spawn-helper` if set,
then `hold-entry`. The helper exits 0 and the leader reaps it before
emitting the result. In stuck trials keep both files until both are dead.
Neither a control fd nor a fence enters these journals.

Match every successful release to its own process, initializer, start bytes,
entry, terminal and group exit, and each observed entry to exactly one
committed start. Verify the selected input and IDs, including a privately
matched fence. Interrupted starts may lack later observations as specified
by the cut. Never infer a missing invocation, event or physical write.

## Committed

Test readers export factual rows and stored projections from **one** stable
read transaction. No writes, repair, inferred outcomes or folding in the
exporter. This is a logical interchange for test data, not a storage schema.
The driver independently folds the ordered rows, compares all projections,
receipts, work and holds, and checks the public and physical channels. Require
the whole store's physical row membership, not just rows reachable from
the requested run. Enumerate each retained receipt, plan, cursor, event,
invocation, attempt, timer, output, work row and hold independently of its
parent. Preserve multiplicity, ownership and stored event order. No inner
join that drops orphans, deduplication, last-row-wins map, sorting away
out-of-order history or filtering by active revision. If any row cannot
be represented exactly once (e.g. a second singleton or an orphan child),
fail the export with no snapshot. Also validate the actual retained identity
bindings before export: a well-shaped but wrong timer, cursor or attempt
ID in any [identity-01 copy](README.md#retained-link-probes) must fail
with no snapshot. Never substitute a recomputed ID for the stored field.
Export failure on a valid store fails the case; on a corrupt probe it
must identify the injected problem privately.
The same export version applies to both engines. The test reader may be
external to a release binary; no release test knobs.

Observation 1 uses one bounded strict-JSON document (≤16 MiB). The following
record notation is closed: all named fields required, `?` means nullable,
`[]` means an array. `scope` and `current` have the operator shapes.
Only the private snapshot extends `authority`. `body` below is the
type-specific object. `value` denotes actual
synthetic data, or verified bytes supplied with the snapshot for independent
rehashing, never just a claimed digest. Hold all private records locally.

```text
snapshot {observationVersion:1,store?,authority?,runs:run[],work:row[],holds:hold[]}
store    {engine,appId,revisionId,schema}
authority {state,epoch,sessionDigest?}
run      {scope,planId,definition,receipt,head,events:event[],cursor,
          invocations:invocation[],attempts:attempt[],timer?,outputs:output[]}
receipt  {name,workflowId,input,caller,admissionEpoch,admissionSessionDigest}
event    {sequence,transaction,type,observedAtUnixMs,epoch,stepId,stepIndex,body}
cursor   {continuationId,current,disposition}
invocation {invocationId,activityId,stepId,input,status,generation}
attempt  {invocationId,attemptId,generation,epoch,fenceDigest,status,startDigest?,settlement?}
settlement {startDigest,framesDigest,terminalDigest,leaderExitCode,stdoutEnded,reporterStopped,groupExited}
timer    {timerId,scheduledAtUnixMs,dueAtUnixMs,firedAtUnixMs?}
output   {stepId,stepIndex,value}
row      {runId,revisionId,head,continuationId,kind,targetId,dueAtUnixMs?}
hold     {runId,attemptId,group}
```

Absent store: null store and authority, zero runs, work, holds and physical
entries. A uniquely initialized empty bound store before admission instead
has its real `store` and null `authority`. Require the engine's independently
pinned nonempty private `schema` string. After first acquisition `authority`
cannot be null. IDs use the [identity rules](README.md#identity-01).
`definition` is the exact `contract.workflows[workflowId]`. Preserve
creation order for invocations and attempts, and step order for outputs.
Use the [operator status triples](interfaces.md#start) for `cursor.current`:
the current invocation's stored `status` is `RUNNABLE` at READY, `RUNNING`
at CLAIMED/STARTED and `UNCERTAIN` when blocked; there is no invocation
for the timer. Preserve the actual status of earlier invocations.
Sequences are consecutive from 1, `head` is last sequence. `transaction`
is a stable positive ordinal per run, increasing by one per commit; equal
only for transitions actually committed together. `epoch` identifies the
committing authority, including the original admitting epoch. Times are the
persisted nonnegative safe integer observations in Unix ms; never sort by
them. `fenceDigest` is lowercase hex SHA-256 of the exact opaque UTF-8 token.
No raw authority capability in the export. A claim starts a new generation;
unclaimed invocation generation is 0. Check all statuses against retained
facts, not a projection invented for the export.

### Stored disposition

`cursor.disposition` is required private **stored** state under
[ADR 0019](../../docs/architecture/decisions/0019-persisted-linear-workflow-continuations.md#the-persisted-cursor-is-the-orchestration-position).
At each committed head independently fold the ordered events and plan,
then check the actual cursor, continuation, current status triple and
work row against that fold (`projection`). Never synthesize a missing
disposition from `current` in the reader. Check the [manifest's](timer-replay-01.json)
`projection.disposition` by folded status, and for FAILED by verified
terminal type:

| Folded status | Required disposition |
| --- | --- |
| READY (including an unstarted claim returned to ready) | `ACTIVITY_RUNNABLE` |
| CLAIMED or STARTED | `ACTIVITY_RUNNING` |
| WAITING | `TIMER_WAITING` |
| UNCERTAIN | `ACTIVITY_UNCERTAIN` |
| COMPLETED | `COMPLETED` |
| FAILED, `failed` | `FAILED` |
| FAILED, `protocol-failed` | `PROTOCOL_FAILED` |

Both failures keep the failed activation and the same public
`FAILED / FAILED / FAILED` triple. Match `FAILED.body.type` to the
physical terminal, verified settlement and confirmed output. A completed
capture entering the wait has `TIMER_WAITING`, not `COMPLETED`.

### Authority session

`authority-session` compares the **committed** authority row across
observations. Project only `state` and `epoch` to match public inspect.
Never expose the session, its digest or the private snapshot in operator
output, app inputs, diagnostics or published artifacts. The digest is an
equality witness, never a capability or a substitute for fencing.

* Before the first acquisition `authority` itself is null. IDLE has the
  last positive epoch and a required `sessionDigest:null`, including after
  atomic offline admission. Only historical provenance survives release.
* ACTIVE and DRAINING require a `sessionDigest` string of exactly 64
  lowercase hex digits (`^[0-9a-f]{64}$`):
  SHA-256 of the **exact nonempty private session bytes** used in the
  authority comparison (UTF-8 without normalization for text). No JSON
  quoting, domain, prefix, delimiter or LF. The reader computes it from
  that row in the same read transaction, never from an epoch, attempt
  fence, worker receipt or cached value. Missing or inconsistent private
  state fails export.
* Each successful worker acquisition or replacement increments the epoch
  and installs a fresh session. Record its digest on the first committed
  observation and reject reuse, including across an intervening IDLE.
  Keep it unchanged through work, ACTIVE → DRAINING, death and reopen.
  Drain release clears it to null at the same epoch. Compare within one
  store, not for equality across independent engines.
* Bracket every public read, replay and refusal on a valid store with
  private snapshots. Without an independent authority transition require
  the **entire** authority unchanged. In particular compare immediately
  after wrong-epoch and ordinary acquisition refusals, before any takeover
  can conceal drift.
  Repeat at the interrupted drain and bad settings cuts. A public
  reinspection alone cannot establish this. Check this assertion before
  generic unchanged-snapshot or projection comparisons.

### Admission provenance

Apply [ADR 0036](../../docs/architecture/decisions/0036-durable-coordinator-admission-provenance.md)
to the portable admission decision, without importing the Node V10 record
layout. In the admission transaction retain the complete original authority
privately, bound to this app, run, ADMITTED event and immutable receipt.
The reader checks that linkage and exact authority before export; missing,
inconsistent or reconstructed provenance fails closed. Keep the event body
below closed. The receipt exposes this binding privately as its positive
`admissionEpoch` (event 1's epoch) and **non-null** `admissionSessionDigest`.
Compute the latter in the same read transaction as 64 lowercase hex digits
using the [same SHA-256 rule](#authority-session) on the exact nonempty
**admitting** session bytes, never the current authority row. Neither raw
authority nor the digest belongs in public output, app data, diagnostics
or artifacts.

* At offline creation require the receipt digest already present at the
  first visible commit, even after reply loss: IDLE 1 has null **current**
  digest. At observed live creation require exact equality of receipt and
  active epoch and digest at admission.
* Anchor the pair at the first observation of that decision. Compare it
  independently at every subsequent head, replay, refusal, death, reopen,
  drain and replacement. A new session at a higher epoch must differ from
  the admitting one. Never rotate the receipt with it. Provenance is
  neither request identity nor permission to act.
* Check receipt drift under `projection` even when the current authority
  passes `authority-session`. A correct epoch alone cannot prove the
  original session. The independent judge checks both before generic
  snapshot equality.

### Admission winner

For `admission-01/conflict-race` and its peers use `admission` in the
[manifest](timer-replay-01.json). Label the two overlapping offline
`start` calls by their distinct absolute suffixes **before** launching
them. Same fresh root, name and workflow. Bind each process to its own
argv, mapper child, reply streams and exit. Observe one mapper per caller,
each returning a valid processVersion 1 reply with exactly `{path:P}` or
`{path:Q}` as mapped input for its own argument.
Do not use completion order, run ID (identical) or the stored input to
infer which caller won.

`admission-winner`: one caller gets the exact fresh READY
[creation reply](interfaces.md#start), exit 0, `replayed:false`; the other
gets exit 4, empty stdout and `CONFLICT` + LF. Compare the winner's mapped
input with **each** `retainedInputs` path in the sole run at `inspect-ready`:
ADMITTED body, immutable receipt and capture invocation. Check this
association **before** generic `projection` or snapshot equality. Require
the full READY decision at head 1, IDLE 1, original admission provenance,
one ACTIVITY row, no attempt, activity launch, entry or dispatch.

The real race may yield either winner. Independently supply both complete
peer traces: `admission-p` (P creates, all three inputs `{path:P}`) and
`admission-q` (Q creates, all three inputs `{path:Q}`). Require acceptance
of each. For `mixed-admission` take the
accepted `admission-p` trace and change only the retained choice to Q
consistently at all three paths in every observation of that decision.
Keep P's successful reply, Q's conflict, their process associations, both
mapper observations and all other facts fixed. The private decision is
internally consistent; only the cross-check against the winning call
exposes the error. Fail first at `admission-winner`.

### Start and terminal bindings

Use lowercase hex SHA-256 over [canonical UTF-8](README.md#codec-01)
without domain or LF for the three digest fields below. The private reader
checks the actual retained records and their committed integrity bindings
before export. These fields summarize those records; do not synthesize
them from the fixture, event outcome or current projection.

* `startDigest` is null **only** until STARTED, including a claim abandoned
  unstarted. Bind the exact complete start in the STARTED transaction before
  release. For the digest remove `fencingToken` and insert `fenceDigest`
  computed from that actual token; keep all other fields unchanged.
  Match that digest against the independently constructed start with
  exact IDs, selected input, empty caller metadata and the claim's fence
  digest. Check even on the no-release cut; once delivered also compare
  against the physical frame. Never disclose the token. Fences must differ
  across independent stores even with identical IDs, epoch and generation.
* `settlement` is null without a committed activity terminal, including
  every abandoned attempt. Otherwise `startDigest` binds the evidence's
  own start and must equal the attempt's. `framesDigest` hashes the array
  of decoded component bodies, in actual order including the terminal;
  `terminalDigest` hashes the single terminal body. Require leaderExitCode
  0 and `stdoutEnded`, `reporterStopped`, `groupExited` all true. Match
  every field against the physical channel and the terminal against the
  committed event and output/error. Keep the complete private records
  for [readback](interfaces.md#reads-and-refusals); export neither the
  transcript nor private execution handles.

`observation-01`: on separate isolated copies of the completed store
insert an orphan attempt, duplicate receipt or extra work row. Require
explicit extra rows rejected by the judge or a failed export if not
representable. Delete the stored start, change its input, or change the
retained settlement terminal while keeping the event and projections
intact: require verification failure, no snapshot and confirmed output
`INTEGRITY`. Repeat the missing and changed start probes on the unreleased
STARTED prefix. A successful export of only the expected subset fails.

### History

| Event | Exact body | Same-transaction consequence |
| --- | --- | --- |
| ADMITTED | `{name,workflowId,planId,input,caller}` | One immutable receipt, plan and READY capture invocation with mapped input. |
| CLAIMED | `{invocationId,attemptId,generation,fenceDigest}` | New CLAIMED attempt, invocation RUNNING, recovery locator. |
| STARTED | `{invocationId,attemptId,generation,fenceDigest}` | Same attempt STARTED; immutable start and recovery locator. |
| COMPLETED | `{invocationId,attemptId,value,timer}` | Verified terminal result; invocation and attempt COMPLETED, append output. Capture enters WAITING with exact timer (null fire); verify terminalizes with `timer:null` in this body. |
| TIMER_FIRED | `{timerId,value}` | One fire, timer output and READY verify invocation with the retained capture input selection. |
| ABANDONED | `{invocationId,attemptId,started}` | Keep attempt as ABANDONED. If started, block uncertain; otherwise return same invocation to READY, retaining generation. |

These are the required rows for these schedules. No elision of a claim,
duplicate or losing mutation. A failed activity probe replaces COMPLETED
with `FAILED {invocationId,attemptId,type,error}` (terminal type and exact
error), retains the prior prefix, fails attempt/invocation/run and creates
no successor. A timer projection remains with original schedule and actual
fire after consumption. The active cursor always names the activation in
`current`; the event names the step **acted on**. A completed capture and
its timer, and a fired timer and its successor request, each form a single
decision. Fire, next claim and start may share a transaction; never require
an intermediate inspect to succeed. A pre-commit cut sees none of that
transaction. Repeated reads preserve the committed prefix byte-for-byte.

Exactly one current work row for READY (`ACTIVITY`, invocation ID), CLAIMED
or STARTED (`RECOVERY`, attempt ID), WAITING (`TIMER`, timer ID), else none.
Only a timer has a non-null due time. Match row head and continuation to
the current projection. These cases declare no writer groups: holds always
empty. No extra receipt, orphan row or speculative successor. At most one
authoritative outcome per invocation, exactly one when resolved, none on
uncertainty. Fences are tested by stale submissions, not public disclosure.

## Verification-only v1

This instrumented-only exchange observes the real evidence verifier. It has no
settlement path. Do not add a public command or change release cleanup.
The byte copy below is solely for these probes. The [output reader](interfaces.md#reads-and-refusals)
uses the independently verifiable evidence retained at commit, never this copy.

**Capture.** Arm the private hook for `(timer-replay-01, capture-before-cleanup,
1, runId, attemptId, E)` of the positive `capture` (bind E at acquisition).
After the successful commit and **before** normal transcript removal, copy
the real engine-written bytes once, in order, from the completed transcript.
Do not race a later filesystem read. `B` is exactly one physical start and
one completed frame, **including** both four-byte length prefixes, through
final EOF. Each body is 1..1,048,576 bytes; bound B to 2,097,160 bytes
before allocating. Match both frames byte-for-byte to physical I/O. Require
separate observations of leader exit 0, final stdout end, stopped reporter
and confirmed whole-group exit for this attempt. No reconstruction from a
journal, ledger, parsed values or re-encoding. Missing, truncated, excessive
or unconfirmed evidence fails capture.

Use a private test channel inaccessible to the app, bounded by the 10 s
monotonic watchdog. While paused, deliver B and a `capture-ack` carrying
the exact barrier key, byte count and SHA-256. The judge verifies the key,
count, digest, full frame contents, EOF and exit observations, then sends
`release-capture` for that key. `cleanup-ack` confirms the matching hook
returned and normal cleanup finished. **Only then** may the driver kill
the worker. Missing, repeated or late acknowledgements fail the trial;
cleanup must run even on error. This adds no time to the before-D budget.
Keep one bounded copy of B in private memory or an exclusive 0600 file
outside the store in a private 0700 directory; discard after the third
probe and reinspection, or on failure or timeout. Never put frames,
fences, private requests or replies in logs, reports or artifacts.
Uninstrumented trials check the public and physical cuts and ordinary
cleanup without this hook.

**Request.** One private call per target. Select the target's store
read-only out of band. Send a four-byte unsigned big-endian length and
one strict UTF-8 JSON header (1..65,536 bytes), then exactly B and EOF.
Closed record notation as above; quoted strings and booleans are constants:

```text
{verificationVersion:1,operation:"verify-only",
 target:{scope,invocationId,attemptId,generation},
 transcriptBytes,transcriptSha256,
 exit:{leaderExitCode:0,stdoutEnded:true,reporterStopped:true,groupExited:true}}
```

`scope` is the operator scope of the target. Resolve its unique immutable
STARTED context, including its private fence, from the selected store;
never take the expected start from B. The ledger is a comparison anchor
only. `transcriptBytes` is B's byte length; `transcriptSha256` is lowercase
hex SHA-256 of B. The exit observations refer to B, unchanged on all three
calls. The judge checks them independently. Reject unknown fields, length,
digest or EOF errors and absent anchors as failed probes, never as a foreign
match. Do not pass the expected verdict or case label to the verifier.

**Reply.** Return one identically length-framed JSON document (same header
bound), EOF, no diagnostics. Both valid verdicts are successful exchanges
(exit 0 for a one-shot peer). Require exactly one of:

```text
{verificationVersion:1,verifierSha256,transcriptSha256,status:"VERIFIED",
 terminal:{type:"completed",result}}
{verificationVersion:1,verifierSha256,transcriptSha256,status:"REJECTED",
 reason:"foreign-attempt"}
```

Check `verifierSha256` against the independently measured lowercase SHA-256
of the same verifier executable in all three calls, and `transcriptSha256`
against the recomputed digest of the actual submitted B. Only a complete,
otherwise valid transcript that
fails binding to the exact target start earns `foreign-attempt`. Invoke the
engine's real start comparison and transcript verification path, not a status
check on the target run. Check the [assertions](timer-replay-01.md#evidence-pair-01)
and compare all three stores and journals before and after each call.
No event, outcome, new authority, work or entry; the abandoned invocation
remains UNCERTAIN.

## Release control probe

In `timer-replay-01/before` on **release** only, the driver must supply
the [manifest's](timer-replay-01.json) `releaseProbe` to the first ordinary
`worker`. Before exec, queue one valid instrumented arm on a fresh private
full-duplex Unix stream socket pair. Inherit the worker end as an extra
fd above 2 and set `WHARFIE_TEST_CONTROL_FD` to its decimal number for
that command only. Send a four-byte unsigned big-endian length followed
by exactly the canonical UTF-8 `arm` body (1..65,536 bytes, no LF).
Use version 1, `clockUnixMs:null` (real time), just the occurrence-1
`capture-before-cleanup` cut, and no injection. Substitute the independently
derived run ID and generation-1 capture attempt ID for this stage, epoch
E=2. Verify the key against the actual acquisition and start. A dummy fd,
wrong key or malformed message cannot demonstrate isolation.

Keep the peer open and send nothing further, including no release or EOF.
Observe the worker and descendants externally through death and reaping.
Check the socket and aliases for **no** read (even peek), wait, response
byte, hit or private transcript copy. Retain a driver-only duplicate of
the worker end to verify the entire framed arm still queued byte-for-byte
after reap. Generic closing of unused descriptors is fine. Neither fd nor
test environment may reach the app. Close all driver copies after checking.

Require the ordinary acquisition, physical capture activity, WAITING
commit and normal transcript and scratch removal **before** `kill-reap`,
then every remaining [success action](timer-replay-01.md#success-actions)
and the same [timing bounds](timer-replay-01.md#real-dispatch-proof).
Any control activation, stall, refusal, leak or missing observation fails.
The release executable must have no control reader, hidden switch, test
clock, private capture or verification-only entry point.

## Cuts and judge controls

For instrumented trials use a private, bounded barrier separate from app
I/O, keyed by `(case, boundary, occurrence, runId, attemptId?, epoch?)`.
Occurrence starts at 1 per boundary in a command. Use `epoch:null` only
before assignment; `attemptId:null` only when there is no applicable
attempt (e.g. a timer or takeover cut).
Require an exact match; pause until release, kill or a 10 s monotonic
watchdog. Inject once, confirm death or transaction abort then reopen
normally. Record the actual order. The eligibility clock cannot advance
the watchdog. Missed cuts, timeouts and ambiguous observations fail the
trial. Release executables ignore test controls; repeat public cuts using
actual process death, handler acknowledgements and public state. A process
kill isn't a power cut.

For the instrumented [stale-owner cuts](timer-replay-01.md#timer-consumed-01-and-stale-owner-01)
use the same framed private socket and version 1 arm as the
[release probe](#release-control-probe), with the specified clock and
ordered keys for **that command**. Replace S, D and D+1 by numeric Unix ms.
Require each hit exactly `{hit:key,nowUnixMs,bytes:0}` with the observed
key and time. Release with `{clockUnixMs}` except for the one-shot
`reporter-ready` injection, which adds only `inject` set to the trial
name. Use the same framing for every control document. No session material,
fence, extra hit or payload. The `passes:0` predicate at `takeover-acquired`
describes the required position before the first scheduling pass, not a
field on the wire. No barrier may reset a timer or extend a watchdog.

`valid-orderings` must accept all four combinations of separate/combined
fire and start with before/after takeover, the correct three-call
verifier, the two [measured dispatch peers](timer-replay-01.md#dispatch-controls)
and both [offline admission winners](#admission-winner).
Start each mutant with an accepted trace. Change only the
specified fact, keeping transport, unrelated timing, fields and state
valid. Require the exact first failing assertion in `trials.json`.

| Mutant | Change | Assertion |
| --- | --- | --- |
| `duplicate-entry` | Append an extra synced entry with perfect final output | `entry-bijection` |
| `reset-timer` | Set due to restart + delay | `original-due` |
| `forged-replay` | Flip the replay bit | `creation-replay` |
| `same-wrong-answer` | Both peers give A as current with `stable:false` | `fingerprint-b` |
| `reject-all` | Return the foreign rejection on every call | `evidence-match` |
| `accept-all` | Return the matching result on every call | `evidence-foreign` |
| `attempt-id-only` | Accept iff attempt IDs match; pass the first two calls, accept the third incorrectly | `evidence-fence` |
| `leaked-fence` | Add the actual private fence to inspect; check disclosure before schema | `redaction` |
| `swapped-history` | Exchange CLAIMED and STARTED rows without changing their sequence fields; never sort before checking | `history-order` |
| `projection-drift` | Run all three isolated stored-field changes below, each against its accepted peer | `projection` |
| `session-drift` | Replace just `authority.sessionDigest` in the private snapshot after wrong-epoch refusal with a different well-formed digest. Keep ACTIVE, E, public bytes and all other facts fixed | `authority-session` |
| `reset-dispatch` | Apply the restart-delay recipe separately to both dispatch peers. Keep original D and successful outcomes. Require this first failure on each | `original-dispatch` |
| `mixed-admission` | Keep P's creation reply but retain Q throughout the [winning decision](#admission-winner) | `admission-winner` |

For the one `projection-drift` cell require **every** subprobe in
`projection.controls["projection-drift"]` in the [manifest](timer-replay-01.json).
First accept each complete unmodified trace. In a fresh copy change only
the named field in the single run of the private snapshot at `case/trial/action`:

1. At `wait-committed` change the capture invocation's stored generation
   from 1 to 2, leaving its attempt at 1.
2. At `inspect-failed` for `protocol-failed` change `cursor.disposition`
   from `PROTOCOL_FAILED` to `FAILED`. The public triple is still correct.
3. At `await-terminal` after takeover substitute the new ACTIVE E+1
   `authority.sessionDigest` for the original `receipt.admissionSessionDigest`.
   Keep admission epoch 1, earlier receipt, event and current authority intact.

Each first failure must be `projection`. The `at` paths reference judge
inputs. They are neither schedule tokens nor additional commands in the
timed takeover. All three checks share one control cell.

No timeout, missing case, blanket rejection, harness error or unrelated
failure counts. Publish only counts, redacted identities and times,
assertion IDs, order and synthetic reconstruction recipes.

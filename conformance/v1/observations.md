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
the whole named store's membership (including extra runs and orphan work).
The same export version applies to both engines. The test reader may be
external to a release binary; no release test knobs.

Observation 1 uses one bounded strict-JSON document (≤16 MiB). The following
record notation is closed: all named fields required, `?` means nullable,
`[]` means an array. `scope`, `current` and `authority` have the operator
shapes. `body` below is the type-specific object. `value` denotes actual
synthetic data, or verified bytes supplied with the snapshot for independent
rehashing, never just a claimed digest. Hold all private records locally.

```text
snapshot {observationVersion:1,store?,authority?,runs:run[],work:row[],holds:hold[]}
store    {engine,appId,revisionId,schema}
run      {scope,planId,definition,receipt,head,events:event[],cursor,
          invocations:invocation[],attempts:attempt[],timer?,outputs:output[]}
receipt  {name,workflowId,input,caller,admissionEpoch}
event    {sequence,transaction,type,observedAtUnixMs,epoch,stepId,stepIndex,body}
cursor   {continuationId,current}
invocation {invocationId,activityId,stepId,input,status,generation}
attempt  {invocationId,attemptId,generation,epoch,fenceDigest,status}
timer    {timerId,scheduledAtUnixMs,dueAtUnixMs,firedAtUnixMs?}
output   {stepId,stepIndex,value}
row      {runId,revisionId,head,continuationId,kind,targetId,dueAtUnixMs?}
hold     {runId,attemptId,group}
```

Absent store: null store and authority and four facts: zero runs, work,
holds and physical entries. Otherwise `schema` is the engine's pinned private
schema identifier, a nonempty string; authority may be absent only before
first acquisition. IDs use the [identity rules](README.md#identity-01).
Sequences are consecutive from 1, `head` is last sequence. `transaction`
is a stable positive ordinal per run, increasing by one per commit; equal
only for transitions actually committed together. `epoch` identifies the
committing authority, including the original admitting epoch. Times are the
persisted nonnegative safe integer observations in Unix ms; never sort by
them. `fenceDigest` is lowercase hex SHA-256 of the exact opaque UTF-8 token.
No raw authority capability in the export. A claim starts a new generation;
unclaimed invocation generation is 0. Check all statuses against retained
facts, not a projection invented for the export.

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

This test-only exchange observes the real evidence verifier. It has no
settlement path. Do not add a public command or change release cleanup.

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
monotonic watchdog. Resume normal cleanup even on capture failure. Keep B
in private memory or an exclusive 0600 file outside the store in a private
0700 directory; discard on success, failure or timeout. Never put frames,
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
hex SHA-256 of B. The exit observations refer to B, unchanged on both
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
 reason:"START_MISMATCH"}
```

Check `verifierSha256` against the independently measured lowercase SHA-256
of the same verifier executable in both calls, and the recomputed digest of
the actual submitted B. Invoke the engine's real start comparison and
transcript verification path, not a status check on the target run. Check
the [paired assertions](timer-replay-01.md#evidence-pair-01) and compare
both stores and journals before and after. No event, outcome, new authority,
work or entry; the abandoned invocation remains UNCERTAIN.

## Cuts and judge controls

For instrumented trials use a private, bounded barrier separate from app
I/O, keyed by `(case, boundary, occurrence, runId, attemptId?, epoch?)`.
Occurrence starts at 1. Null only before assignment. Require an exact
match; pause until release, kill or a 10 s monotonic watchdog. Inject once,
confirm death or transaction abort then reopen normally. Record the actual
order. The eligibility clock cannot advance the watchdog. Missed cuts,
timeouts and ambiguous observations fail the trial. Release executables
reject fault controls; repeat public cuts using actual process death,
handler acknowledgements and public state. A process kill isn't a power cut.

`valid-orderings` accepts separate and co-committed fire/start transactions
and both takeover orders. Mutate one fact at a time: `duplicate-entry` adds
one synced row without changing final output; `reset-timer` shifts the due
time to restart + delay; `forged-replay` flips replayed; `same-wrong-answer`
has both peers return A as the current fingerprint with `stable:false`.
Require the corresponding named assertion (entry bijection, original due,
creation versus replay, B fingerprint) to reject. Blanket rejection, harness
errors or timeouts don't count. A valid verifier passes both probes.
`reject-all` returns the foreign rejection for both and must fail
`evidence-match`; `accept-all` returns the positive result for both and
must fail `evidence-foreign`. Keep everything else valid, including transport,
digests and unchanged state. Publish only counts, redacted identities and
times, assertion IDs, order and synthetic reconstruction recipes.

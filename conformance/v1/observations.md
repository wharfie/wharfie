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
errors or timeouts don't count. Publish only counts, redacted identities and
times, assertion IDs, order and synthetic reconstruction recipes.

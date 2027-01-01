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
  only at initialized IDLE before first acquisition. On missing store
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
  uncertainty or a wait; release the session at that point. An exact `run`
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
  and refresh any locator head, even if the cursor is unchanged. On missing
  N, `UNKNOWN_RUN`, null scope/current/reason and false replay; consume no ID.
  On a signal wait accept only the exact step (`ACCEPTED`, null reason);
  another ID for the same consumed step cannot advance again. Otherwise
  `REJECTED`, first applicable reason: undeclared signal → `unexpected-signal`;
  terminal run or declared step already passed → `late-signal`; at a
  different signal wait → `unexpected-signal`; remaining future declared
  step → `early-signal`. No inbox.
  Direct target: `UNSUPPORTED`. Different payload under the same delivery
  key is `CONFLICT`, including after rejection.
* Trial `print`: `go` before creation → unknown, same ID during `wait` →
  early; after fire, replay early; send `other` → unexpected. Race two
  fresh `go` deliveries of `1` and `2`. Pause before dispatch. One accepted
  with exactly its own output and one READY `write`; loser late. Repeat
  all IDs after `write`, preserving decisions and observing current terminal.
  Replay with only file whitespace changed succeeds. Check no raw payload
  in any receipt. Also accept a signal that ends in successor overflow.
* `cancel` outcome is `CANCELLED` before begun work, `REQUESTED` for an
  active start, `FENCED` on blocked work. A distinct subsequent request
  against a previously cancelled/requested or terminal run is `CONFLICT`;
  exact replay retains its decision. `reconcile` uses only the immutable
  host evidence at T and exact uncertainty event U; no outcome, fence or
  caller-chosen transcript on argv. See [proof requirements](interruption.md).

## Sensitive reads

Verify consent **before** identity resolution or any storage access. Inject
a failing resolver on absence and on a populated root. Omit, repeat, move
after `--`, abbreviate or supply `=true` to either flag: no lookup. Consent
is not access; require local read permission and exact pinned scope. Read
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
  reason. FAILED uses `failed` or `protocol-failed`, plus **only timed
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
  `previousSequence` is the last sequence returned. Both are positive
  and less than the frozen count. Verify exact encoding and boundary, never treat as
  authentication. Three logs, L=2 → `[1,2]`; append fourth, continue → `[3]`
  only; fresh L=4 → `[1,2,3,4]`. Reject foreign scope, altered coordinates,
  bad encoding or corruption **even beyond** page end. Recheck a stable
  prefix; no digest, partition ID, content or fence in a cursor.

## Exit and error matrix

Errors: exactly the uppercase code plus LF on stderr. **Empty stdout**
except the explicit receipts here. First check argv (consent first for
sensitive verbs), then staging pin, descriptor, support, pinned identity,
existing store binding, inputs, scope, existing receipt, authority/state
and verified contents. Classify malformed declarations first, including
missing fields, bad versions and duplicate capabilities. Otherwise a
well-formed unknown profile or unsupported capability is `UNSUPPORTED`.
Before execution authority acquisition or replacement check the required
absolute witness setting. Reads, exact replays, queued admission, drain
and recovery-only need no setting. No diagnostics
from parsers, paths or handlers. An output-device failure can lose the
reply, never undo a decision.

| Exit | Code and trigger |
| --- | --- |
| 1 | With `run`/`resume` receipt: `FAILED`, `CANCELLED`, `UNCERTAIN` or `IN_PROGRESS` according to current. With rejected signal receipt: `SIGNAL_REJECTED`. |
| 2 | `CONSENT` bad confirmation (including runner confirmation); `USAGE` other malformed argv; `DESCRIPTOR` invalid declaration; `SETTINGS` missing or invalid execution setting; `MAPPER` failed mapper/invalid reply; `PAYLOAD` invalid signal; `LIMIT` well-formed but impossible initial request/timer, oversized signal or exhausted safe counter. |
| 3 | `NOT_FOUND` missing store/run/attempt; only unknown-run signal includes the explicit absence receipt. |
| 4 | `CONFLICT` changed key or disallowed repeated cancellation; `STALE_EPOCH` wrong takeover/drain/stop predecessor; `STALE_GENERATION` wrong admission predecessor; `OWNER_ACTIVE` required idle or unreachable active owner; `PAUSED` fresh admission while paused; `EVIDENCE` wrong anchor, unconfirmed exit or insufficient proof. |
| 5 | `UNSUPPORTED` unknown operation/profile/capability; `WRONG_STORE` foreign, incomplete or incompatible root. |
| 6 | `INTEGRITY` corrupt/missing required content, invalid cursor, inconsistent projection or oversized disclosure; `IO` inaccessible file, storage, sync, watchdog or cleanup failure. Cleanup after a rendered decision may retain its document. |

`submit`, `start`, `cancel`, accepted `signal`, successful `reconcile` and
verified reads return 0 even for later FAILED/BLOCKED work. No result-only
shortcut. A known stale epoch or bad stored link cannot become a receipt.

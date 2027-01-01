# Staged interfaces · version 1

## Operator

Invoke the selected staged executable directly, no shell. Use the exact argv
arrays in [commands](timer-replay-01.json) after argv[0]. Substitute only
whole tokens: `N` is the case's request name, `P` the absolute file path and
`E` a canonical positive decimal epoch (safe integer, no sign or padding).
`check` is the workflow ID. The suffix after literal `--` is mapper argv,
including zero or multiple arguments on negative trials. No aliases, other
flags, argument permutation, duplicates or implicit environment consent.
Only leading `wharfie` is reserved. A binding can translate spelling only:
one invocation, no retry, result synthesis, DB access or hidden takeover.

Exact successful stdout: one compact [operator document](operator.schema.json)
and LF, stderr empty, exit 0. The worker's one document acknowledges committed
acquisition **before dispatch**, flushed while alive; its normal exit is on
drain. Other commands terminate after their document. SIGKILL cuts require
observed death by that signal and wait/reap. Require empty stderr; stdout
is the single earlier receipt for an acknowledged worker, empty for a
submitter or drainer killed before reply. Never fabricate a receipt.
No background service in M1. Every document uses `schemaVersion:1` and
`kind:"wharfie.portable."` plus the suffix below, with just the listed fields.
Use strict JSON; property order isn't an observation. Validate bytes, scope
and all cross-field constraints before writing. No logs or progress on stdout.

| Command | Suffix and fields | Semantics |
| --- | --- | --- |
| start | `start`: scope, name, workflowId, replayed, current | Accepted creation or exact replay, including replay of blocked work. |
| inspect | `inspect`: scope, current, authority, timer | Stable redacted read. `timer` is null except at WAITING, then exactly timerId and dueAtUnixMs. |
| worker / takeover | `worker`: epoch | Acquire if IDLE / explicitly replace ACTIVE or DRAINING at exactly E. One slot. |
| drain | `drain`: epoch | Compare E to ACTIVE, enter DRAINING, take no further work, finish active supervision and release to IDLE at E. Return only after release. Independently observe worker exit. |
| output | `output`: scope, authority, authoritative, disclosure, integrity, snapshot, outputs, terminal | Verified sensitive read below, including an unfinished prefix. |

After the worker acknowledgement **never write a second document**:

* A recoverable attempt failure, invalid activity traffic or watchdog
  leaves the worker serving other work at the same epoch, stderr empty.
  Require a verified failure or the blocked history specified below.
  The worker must still answer drain and exit 0.
* Loss of authority stops dispatch. After any active supervision finishes,
  exit 4 with exactly `STALE_EPOCH` and LF on stderr. No release of another
  owner's authority. A fatal preparation I/O failure or changed executable
  stops the worker with exit 6 and exactly `IO` or `INTEGRITY` respectively
  plus LF on stderr. In these cuts no claim or cleanup transition commits:
  the dead worker's epoch is still ACTIVE. Confirm death before takeover.

### Start

`scope` is exactly `{appId,revisionId,runId}`. Within one store,
`(appId, workflow-start, N)` names one immutable decision. Check any
existing store's engine, schema, app and selected revision read-only first.
Any mismatch gives `WRONG_STORE` **even if**
the name is already bound and the new request differs. Within a matching
or empty root map each request once before initialization or admission.
Recheck ownership at initialization. Compare exact revision, plan,
workflow ID, mapped JSON input and
caller `{metadata:{}}` by canonical bytes. Timestamps, file contents, owner,
attempt, delivery and worker state do not participate. A mismatch conflicts
without mutation. Create the run, immutable request and plan, admission
receipt, cursor and initial work in one transaction. Preserve admitting
authority as private provenance. Offline **new** admission acquires the
next epoch, admits and releases to IDLE in that same transaction. First
epoch is 1. Before commit, no run, work, authority change or consumed epoch;
after commit, one run and IDLE at its admission epoch, even before reply.
Store initialization can precede this transaction but grants no authority.
With an ACTIVE owner, fence that exact session and admit at its current
epoch without replacing it. Acceptance never authorizes dispatch by the
submitter.

`scope`, `name`, `workflowId` and acceptance are immutable; `replayed` is
false for the creating call, true for every subsequent exact call, even
after losing a reply. `current` is a fresh consistent projection, never the
original decision's stale authority. Reads and exact replays acquire no new
epoch. `current` has exactly `stepId`, `stepIndex` (current activation, last
one on completion) and these three fields:

| status | runStatus | invocationStatus |
| --- | --- | --- |
| READY | RUNNING | RUNNABLE |
| CLAIMED | RUNNING | RUNNING |
| STARTED | RUNNING | RUNNING |
| WAITING | RUNNING | null |
| COMPLETED | COMPLETED | COMPLETED (null for a final timer) |
| FAILED | FAILED | FAILED |
| UNCERTAIN | BLOCKED | UNCERTAIN |

### Reads and refusals

`authority` in inspect contains only `state` and `epoch`, **not** proof of
liveness. Compare it to those two fields of the
[private authority observation](observations.md#authority-session).
Never return `sessionDigest` on a public channel. Killed owners stay
ACTIVE or DRAINING as last committed.
An ordinary worker refuses either state with `OWNER_ACTIVE`. Takeover
requires an inspected matching epoch in one of these states; refuse IDLE,
wrong epoch or changed authority predecessor with `STALE_EPOCH`. Compare
the entire captured authority (state, epoch and private session) under
the writer lock on acquisition/replacement. Read the latest run prefixes
under that lock: an intervening fire alone does not change the authority.
On acquisition or replacement increment epoch by one and install a new
private session. Entering DRAINING keeps it; release to IDLE clears it.
Successful replacement is
ACTIVE, even after an interrupted drain. See [stopped coordinators](../../docs/guides/rust-operations.md#recover-a-stopped-coordinator).
Never automatically replace on age, disconnect or ambiguous commit. Reject
overflow. Recheck the exact active session, app, epoch, revision, run head,
cursor, applicable attempt generation and fence in the mutation transaction.
Read back durable state on ambiguous commit; no blind resend. Index rows
locate work and cannot authorize it.

For output require one exact bare `--confirm-sensitive-output` in position
before even resolving identity or opening storage. Consent isn't access
authority. Rebuild a single committed snapshot read-only. Verify every
link and rehash every reachable output and its supporting evidence.

For each settled activity the outcome transaction must bind immutable,
independently checkable private evidence to that run, step, invocation,
attempt, generation and fence. Retain the exact start, ordered protocol
records through the single terminal, their integrity bindings and the
observed exit and EOF facts required for settlement. On every read, check
these against the committed start and scope, reverify the protocol and
settlement conditions, and compare the resulting value or error with the
committed outcome. A success bit, digest alone or cached projection is
insufficient. Verify timer outputs against the committed schedule and fire.
An abandoned, unresolved attempt supplies no terminal.

The store must support this verification after normal cleanup, restart
and input deletion. It need not retain the transient `.frames` file.
Never consult scratch, the handler journal or the private test capture
for a public read. Conversely, committed records cannot substitute for
the [original bytes in the verifier controls](observations.md#verification-only-v1).

Use the ADR 0031 markers (`authority:"none"`, `authoritative:false`,
`disclosure:"application-sensitive-unredacted"`, `integrity:{verified:true}`).
`snapshot` is `{runKind:"workflow",status:runStatus,lastSequence}` at the
same [history head](observations.md). `outputs` is the entire zero-based
prefix of `{stepId,stepIndex,value}`; include timer output. `terminal` is
null until terminal, then `{type:"completed",result}` repeating the final
value, or the verified `{type,error}` on failed/protocol-failed with no
failed-step output. Escape control and Unicode format characters. Validate
and render the whole document (≤64 MiB before LF) before first write.
No partial result on verification failure. Other documents ≤64 KiB.

Pre-ack refusals: **empty stdout**, exactly the uppercase class and LF on stderr,
exit below. For `wharfie output`, check consent first, then check operator
argv. Check the independent staging pin before decoding the descriptor.
Complete descriptor and support checks before identity and store lookup;
verify identity before app execution or store mutation. Validate
worker settings before acquisition or epoch comparison.

For a descriptor that fails the closed schema, classify the error in this
order. This precedence is independent of which validation error is reported
first. It never relaxes the acceptance schema.

1. `DESCRIPTOR` (2) wins for invalid bytes, codec, version, shape, semantic
   rule or any schema error other than the two `const` comparisons at
   `contract.profile` and `contract.capabilities`. Both fields are required.
   For classification, a profile is one or more ID words separated by dots
   (each word follows the descriptor ID grammar); capabilities are a
   nonempty array of unique descriptor IDs. Malformed fields, or a list of
   only supported IDs in the wrong order or missing a required member,
   also give `DESCRIPTOR`.
2. Otherwise an unrecognized or disabled profile or any unsupported
   capability gives `UNSUPPORTED` (5), even though the corresponding
   `const` fails. In particular, replacing `timer` with `signals` is
   unsupported. Do not remove the unknown feature and run the remainder.
3. Only the exact M1 profile and ordered capability list pass. Invalid
   mapper replies remain `MAPPER`; invalid activity frames follow
   [wire-01](#wire-01), never a descriptor refusal.

| Exit | Classes and trigger |
| --- | --- |
| 2 | `USAGE` malformed operator argv; `CONSENT` any missing, altered, repeated or misplaced output confirmation; `MAPPER` rejected suffix, invalid reply, mapper failure or mapper timeout; `DESCRIPTOR` malformed declaration, version or codec; `SETTINGS` invalid or missing worker setting |
| 3 | `NOT_FOUND` absent store or run on read |
| 4 | `CONFLICT` changed named request; `STALE_EPOCH` wrong expected epoch/state on takeover or drain; `OWNER_ACTIVE` worker without required takeover |
| 5 | `UNSUPPORTED` unsupported profile, capability or operation; `WRONG_STORE` foreign, ambiguous, incompatible or wrong revision root |
| 6 | `INTEGRITY` changed bytes or incomplete/corrupt read; `IO` unavailable storage, sync failure or failure of the host watchdog itself |

No private framework fields, fence, path, actor, argument echo, exception
text, transcript, raw input or log in any public diagnostic or document.
Only explicitly confirmed **application values** may contain sensitive data.
Check both streams against sentinels and the exact allowlist. After a valid
document, an output-device failure is a lost reply, never a second decision.
Reads never initialize, repair, upgrade or advance work.

The [paired verifier check](timer-replay-01.md#evidence-pair-01) is a
read-only test seam. It adds no public reconciliation command or authority
to resolve work.

### Private staging

For this Linux proof only, the trusted driver computes the descriptor
SHA-256 **before staging**, independently from trusted build inputs.
Stage a private directory with regular files `engine`, `handler` and
`descriptor.json`. Set `WHARFIE_PORTABLE_DESCRIPTOR` to the absolute
descriptor path and `WHARFIE_PORTABLE_DESCRIPTOR_SHA256` to the independent
64 lowercase hex digits over its exact bytes, including whitespace. Set
`WHARFIE_DATA_ROOT` to the private, initially empty store directory. No
discovery or fallback. This is not an SDK or distribution format.

The driver verifies the selected engine and bytes before giving it control.
The engine checks the pin against the bytes it will parse; missing, malformed
or mismatched pin gives 6 `INTEGRITY` before interpretation. A matched pin
does not grant validity: malformed bytes still give 2 `DESCRIPTOR`.
Validate the closed declaration, then verify the selected engine and both
payload lengths and SHA-256s against actual immutable files before use.
A binding mismatch gives 6 `INTEGRITY`. Never reopen an unchecked path.
Strip both descriptor controls and the store root from **every** app role.

`descriptor-01`: for `stale-pin` change handler bytes **and** update its
descriptor length and SHA-256 leaving the trusted pin untouched; for
`changed-handler` change only the handler.
Both must give `INTEGRITY` without store access or app execution. For
`matched-malformed`, independently pin the exact invalid `duplicate.raw`
bytes as the whole descriptor and require `DESCRIPTOR`. Other declaration
probes use deliberately matched pins.

### Root-01 and consent-01

For initialization only, both engines open the precreated private root
itself with `O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC` and acquire
Linux `flock(fd, LOCK_EX)` on that directory fd. Check the root identity
and enumerate membership afresh **under lock** before claiming, publishing,
creating a DB or opening for recovery during initialization. Never create
a lock file or write on
absent, foreign or ambiguous roots. Reads never initialize. Release the
lock after stable claim/initialization and **before** admission barriers
or ordinary scheduling. It is not the authority or writer lock; pausing
with it held cannot demonstrate a stale writer. Persist engine, appId,
selected revision, private schema and initialization state. Recover a
provably owned interrupted initialization exclusively or refuse without
guessing. In the two publication cuts kill the offline submitter immediately
before or after publishing a complete binding, **before** admission.
Require empty or uniquely resumable / one complete matching store,
respectively. Inspect is `NOT_FOUND` and changes nothing. The next matching
start exclusively completes initialization if necessary, accepts once
and leaves IDLE 1. Race first offline use from two engines: one binding,
one fresh run, one `WRONG_STORE`, no second DB. `first-use-race` requires
the engine under test to win its trial: prove both winner orders with
real contenders at the two-engine gate. Confirm membership after the
loser returns. On existing roots check
identity read-only before **any** write, including recovery-capable open.
Try inspect and start against the other engine in both directions, legacy
Node and Cargo roots, mismatched app/revision/schema, an ambiguous file
and a partial unprovable marker: `WRONG_STORE`, bytes and membership
unchanged. For changed revision reuse an existing name with changed path.
For missing store inspect requires `NOT_FOUND`.

On a missing root and again after completion try omitted, doubled,
`--confirm-sensitive-output=true`, abbreviated and post-`--` confirmation:
`CONSENT` before lookup (use a failing resolver). With exact consent on
absence require `NOT_FOUND` and no creation. Reopen after normal cleanup
without access to scratch or the test copy: confirmed output must still
match. On isolated copies remove or alter one retained output, protocol
record or exit binding at a time: `INTEGRITY` with no prefix, even when
the summary and final value are intact.
Pass private sentinels in path, malformed input, child stderr and operator
environment. Check redaction also on errors. No uploading private evidence.

### Usage-01

Use the exact `probes["usage-01"].argv` arrays in [schedules](schedules.json)
after argv[0], with normal substitutions, valid pins and settings. Each
`invoke` must give **exit 2, empty stdout, `USAGE` + LF on stderr** before
descriptor lookup, mapper, CLI fallback, store access or acquisition.
Check `flag-order` (JSON flag first), `duplicate-name`, `duplicate-json`,
`duplicate-slots` (even identical repeats), `name-alias` (`-n`),
`unknown-flag`, `missing-separator` and `padded-epoch` (`01`). Missing
`--` is operator syntax; once present, the opaque suffix belongs to the
mapper. The separate output-consent precedence still applies.

`check-unchanged` compares an independent before/after snapshot of the
private root, its bytes and membership, authority, work, holds, runs and
witness journals. A fresh empty root stays empty with null store and
authority. No initialization, admission, epoch, activity, helper left
alive, marker or scratch residue. Check both streams exactly, including
absence of the input and private sentinels. For descriptor and usage
refusals no app role may launch; for mapper refusals observe only the
mapper role. Do not use the failing operator as the sole observer.

### Mapper-01

Use the manifest's `start` command through `--` inclusive; replace its
entire suffix with `probes["mapper-01"].suffix[trial]`. Use an offline
fresh root. Observe the actual mapper argv and process boundary; the
operator must neither consume suffix flags nor decode and repair bytes.

| Trial | Suffix and result |
| --- | --- |
| `zero`, `multiple`, `empty`, `relative` | No tokens, two distinct absolute paths P and Q, one zero-byte token, or the literal `relative`, respectively. Reject each. |
| `path-4095`, `path-4096`, `path-4097` | Expand `path:n` to `/` + n−3 ASCII `x` bytes + `é` (UTF-8 `c3 a9`). Accept 4095 and 4096 bytes; reject 4097, even though it fits in 4096 characters. |
| `invalid-utf8` | Pass `hex:2fc328` as one raw Linux argv element, bytes `2f c3 28`, not hex text or a replacement character. Reject. |
| `timeout` | Pass P to an independently locked mapper variant which stays alive without a reply. Enforce the engine's five-second monotonic mapper limit. Reject. |

For each invalid suffix require a single mapper, empty stdout and exit 2.
For `timeout` observe the live silent mapper through its deadline from
launch, then engine termination and reaping of its group before refusal.
Use a separate driver watchdog; a driver kill, setup failure or leaked
child is not a passing timeout probe. The operator gives **exit 2, empty
stdout, `MAPPER` + LF** for all seven refusals, including deadline
expiry (not `IO`). Require `check-unchanged`.

For both accepted lengths use the exact UTF-8 bytes as data; never open
or normalize the path. Require one valid mapper reply, EOF and clean
exit; fresh start receipt, then `inspect-ready` with the original path
in the private input, READY capture, history 1, IDLE 1, one ACTIVITY row,
no attempt or marker. These two trials stop before any worker starts.

### Settings-01

For `worker` on READY/IDLE and `takeover` on the killed WAITING owner
at E, first omit `WHARFIE_SETTING_WITNESS`, then separately use relative
`witness`. Require `SETTINGS` before any acquisition, claim, app code or
new marker, unchanged inspect and history. Restore the valid absolute
setting, require successful acquisition, normal completion and drain.
Use A then replace with B during WAITING as in the timer case, before
recovery in the takeover trial. This variable is required
only for executing work, never for inspection, admission, output or drain.

## Process

One locked `handler` file, no shell, search path or prefix. Invoke its absolute
path as argv[0]; dispatch by `WHARFIE_NATIVE_MODE`. Separate role bootstraps:
no CLI/mapper path may load the activity module or run its initializers.
A combined program must isolate even constructors and language startup hooks.

* `cli`: all non-operator argv unmodified, caller cwd, ordinary stdio,
  environment (remove host settings, reserved bootstrap and test controls),
  exit and signal semantics. No mapper, store or worker. `cli-01`: invoke
  `ctl`, empty string and `--` as three tokens, stdin `ping` + LF. Witness
  writes `["ctl","","--"]` + LF then echoes stdin to stdout, `cli` + LF
  to stderr, exits 7. No activity initialization.
* `mapper`: pass just the suffix tokens, null stdin, only the mode variable.
  No clock, RNG, file (including stat), cwd-dependent resolution, network,
  writes or settings reads by the mapper. Trusted bootstrap may load verified
  code. Parse precisely one nonempty absolute UTF-8 path (≤4096 bytes,
  no NUL); do not normalize or test existence. Success: one framed
  `{"processVersion":1,"input":{"path":P}}`, EOF and exit 0. Invalid argv:
  empty stdout and exit 2. Repeatable before admission, including after
  deletion. Enforce a five-second deadline including children; on expiry
  stop and reap the group as in [mapper-01](#mapper-01).
* `activity`: no arguments. Only mode and the explicitly declared
  `WHARFIE_SETTING_WITNESS` supplied from the worker's environment (absolute
  private witness directory, same path bound for the trial). No settings in
  descriptor values, argv, frames, persisted request or public output.
  Reject missing/invalid settings before claim. No inherited PATH, HOME,
  runtime injection, test controls, operator credentials, store handles or
  extra descriptors. This is supervision for trusted code, not a sandbox.

Mapper and activity each get fresh private empty 0700 scratch as cwd,
umask 077, only fds 0/1/2, stderr to null, separate supervised process
group. Protect all staged paths against links, substitution and wrong owner;
validate and launch the same immutable bytes. No activity rehearsal even
with a dummy expired start. Keep scratch and evidence separate. Confirm
leader and every helper stopped and reaped before scratch removal; never
follow a link during cleanup. No escaping the group or leaving a daemon.

### Entry and supervision

1. Prepare **trusted** guard, private channels and execution barrier before
   claiming. Failure here leaves the same ready work, generation and head.
   Recheck sealed bytes before release. No activity program initialization
   (including JS imports, Python modules, Go init or native constructors)
   before the exact fenced `STARTED` commit. A prepared guard has no app
   code loaded. Claim and commit start under the current fence; only then
   release once. Never reuse a runner or a possibly delivered start.
2. After release the guard supervises independently of owner survival. Keep
   original deadline, drain output, allow completion, retain exact ordered
   private evidence and exit facts. It cannot schedule, publish a terminal
   or commit. On ambiguous/partial host write close input; never retransmit.
   A stopped reporter without a committed outcome after STARTED blocks even
   if the frame was never received. A loose payload or successful guard
   exit isn't authority.
3. Use independent monotonic bounds: preparation 60 s, stalled I/O 5 s
   (an incomplete frame or blocked write, not silence while computing),
   terminal to exit 5 s, forced group cleanup/reap 5 s. For the untimed
   M1 witness bound exercise time to 60 s after release (a test watchdog,
   not a semantic deadline). On watchdog, malformed traffic, leader exit
   with surviving helpers or failed shutdown, stop the whole group, escalate
   to SIGKILL within the cleanup bound. Preserve uncertainty when exit or
   delivery cannot be confirmed. A clean outcome requires valid transcript,
   exactly one terminal, leader exit 0, stdout end without trailing bytes,
   and verified complete group exit. Neither kill nor expiry is a terminal.
4. In interruption probes only, persist any cancellation **before** sending
   one exact matching host frame. A guard may relay once, never choose the
   outcome. Terminal accepted first keeps its result subject to verification;
   durable cancellation winning continuation forbids a successor. Cancel
   accepted before expiry owns five seconds of grace across expiry (cleanup
   logs and cancelled/protocol-failed only). Expiry wins a tie; require
   deadline-exceeded at/after that instant. No synthetic crossed success.
   Wire validity is insufficient: under ADR 0013 a `protocol-failed`
   transcript after the host cancel cannot settle abandoned work.
   M1's plan has no deadline or cancel; [local decisions](decisions.md)
   block enabling these extensions.

### Wire-01

[Process schema 1](process.schema.json) defines one decoded body, not
permission to use it in every role. Apply [codec-01](README.md#codec-01)
first. Four-byte unsigned big-endian length 1..1,048,576 then exactly
that many UTF-8 bytes. No greeting, delimiter, acknowledgement or padding.
Bound length before allocating. Handle split headers, partial reads/writes,
coalesced frames and backpressure concurrently in both directions; never
wait for stdin EOF to answer or exit. Handlers must write sequentially to
**both** pipes and regular files, no seeking, TTY or append-position
assumptions. An engine may select one stdout transport. For
regular-file stdout read through final size after group exit; temporary end
while running is not completion. Stderr is never evidence.

Exactly one host `start` with verified selected input, empty caller metadata,
all IDs and opaque fence (1..512 UTF-8 bytes); `deadlineUnixMs` absent in
M1. At most one subsequent `cancel` for an authorized interruption. Ordinary
component: zero or more `log`, then one terminal. Name ≤512 UTF-8 bytes.
Same attempt throughout; consecutive component sequence from 1. Enforce
256 logs / 8 MiB total canonical log bodies and independently 257 stdout
frames / 9 MiB raw including terminal but excluding prefixes. Neither counts
host frames. No effect traffic. Exit 0 even on valid failure. Logs never
authorize work; a pipe write is not durable acknowledgement (ADR 0022).

#### Successful wire trials

Each of `split`, `regular-file` and `backpressure` requires **two**
independently observed legs in the order in `probes["wire-01"]` in
[schedules](schedules.json). Use a locked, valid witness variant with
the usual capture and verify semantics, journal and entry rules. Generate
large bodies in memory. No engine flag, adapter or proxy can stand in
for the real launch or consume the protocol on the engine's behalf.

1. `direct-handler` tests the component alone in a disposable protocol
   fixture, with its own synthetic IDs, fence, P containing A, and empty
   journals. No actual work request or production start is replayed.
   Send a valid capture start one byte at a time over a pipe, leave
   stdin open through exit, and use the specified `directStdout`. Require
   one initializer and entry, one complete sequence-1 `completed` for
   that attempt with `A(P)`, no extra bytes, EOF, exit 0 and group exit.
2. `fresh` starts a separate **engine** trial with fresh journals and A
   at its own P. Run the actual start, worker and reads in the schedule.
   The engine chooses its normal transport. Observe the real endpoint at
   exec and the bytes and boundaries of writes externally, including the
   length prefix. Match them to the delivered start and retained terminal.
   Require the component behavior below on capture even if the engine
   buffers the entire result. Never require a file-only engine to offer
   a pipe or vice versa. A direct test alone cannot qualify the engine.

| Trial | Endpoint and observations required on both legs |
| --- | --- |
| `split` | Direct stdout is a pipe. Write the **component** length in two writes (1 then 3 bytes), then the valid body in at least two nonempty writes. Observe the partial header and partial body before their respective remainders. Coalesced reads are legal; splitting only the host start is insufficient. |
| `regular-file` | Direct stdout is an initially empty regular file. Pause between body fragments while the leader is alive. Observe the short prefix, resume and verify final contents after group exit. On an engine pipe require the same incomplete then complete delivery. Neither temporary file end nor a short pipe read is terminal. |
| `backpressure` | Use a 1,048,576-byte valid terminal body, filling with legal JSON whitespace **inside** the object after `{`, not extra bytes after the frame. For the direct pipe bound capacity below the frame, delay draining until the writer demonstrably blocks or returns a short write/EAGAIN, then drain concurrently. On an engine pipe likewise observe pressure and resumed progress; on a regular file observe incremental growth through the full frame. No truncation, duplicated bytes or deadlock. |

Use the same header and body fragmentation for all three capture probes. Observe
the native fd kind and partial writes independently of handler claims;
keep any deliberate pause shorter than the stalled-I/O limit. Do not
infer backpressure from payload size alone. Pressure is proved on a pipe,
not inferred from file growth.

For each engine leg require the normal [operator streams](#operator):
fresh READY receipt, ACTIVE worker at E, WAITING inspection at history 4
with verified capture and sole timer work. Replace A with B at P before
D. `inspect-completed` requires COMPLETED verify, ACTIVE E, no waiting
timer. Use the [success history and outputs](timer-replay-01.md#success-actions)
with **both** attempts at E, no takeover. Require all eight events with
one original fire, `D ≤ F ≤ J`, no early release, exact `[A(P),T,V]`
and completed terminal on confirmed output. Observe two real starts,
initializers and synced entries in order, both matching terminals, EOF,
clean group exits, verified settlements and no extra work. Drain and
inspect IDLE E. A correct handler reply followed by engine rejection,
uncertainty or a wrong projection fails.

#### Failed and malformed wire trials

For `failed` and `protocol-failed` emit one such terminal
at capture with sequence 1, `error` equal to
`{"code":"probe","name":"Probe","message":"failed","details":{}}`
and clean exit. Require FAILED at capture, history 4 ending in FAILED,
empty outputs, that exact terminal, no work or successor. Separately
inject zero or oversized length, truncated
header/body, malformed value, unknown key/version, wrong attempt, effect,
sequence gap, duplicate terminal, trailing byte, nonzero exit and an
unconfirmed helper (leader exits while the acknowledged helper remains).
Use independently locked faulty handler variants with the same entry
marker. For each, require history 3 then ABANDONED at the same live epoch,
UNCERTAIN capture, no authoritative result, successor or resend. Prove
group cleanup and drain. Separately send malformed JSON, an extra byte
or a valid reply followed by exit 1 from the mapper: require `MAPPER`
and no admission. Generate large frames from the
[boundary recipes](decisions.md#boundary-recipes), outside Git.

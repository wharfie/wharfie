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
acquisition **before dispatch**, flushed while alive; its exit is on drain.
SIGKILL cuts instead require observed death by that signal and wait/reap, not
a fabricated exit receipt. Other commands terminate after their document.
No background service in M1. Every document uses `schemaVersion:1` and
`kind:"wharfie.portable."` plus the suffix below, with just the listed fields.
Use strict JSON; property order isn't an observation. Validate bytes, scope
and all cross-field constraints before writing. No logs or progress on stdout.

| Command | Suffix and fields | Semantics |
| --- | --- | --- |
| start | `start`: scope, name, workflowId, replayed, current | Accepted creation or exact replay, including replay of blocked work. |
| inspect | `inspect`: scope, current, authority, timer | Stable redacted read. `timer` is null except at WAITING, then exactly timerId and dueAtUnixMs. |
| worker / takeover | `worker`: epoch | Acquire if IDLE / explicitly replace ACTIVE at exactly E. One slot. |
| drain | `drain`: epoch | Compare E to ACTIVE, enter DRAINING, take no further work, finish active supervision and release to IDLE at E. Return only after release. Independently observe worker exit. |
| output | `output`: scope, authority, authoritative, disclosure, integrity, snapshot, outputs, terminal | Verified sensitive read below, including an unfinished prefix. |

### Start

`scope` is exactly `{appId,revisionId,runId}`. Map each request once before
admission. Within one store, `(appId, workflow-start, N)` names one immutable
decision. Compare exact revision, plan, workflow ID, mapped JSON input and
caller `{metadata:{}}` by canonical bytes. Timestamps, file contents, owner,
attempt, delivery and worker state do not participate. A mismatch conflicts
without mutation. Create the run, immutable request and plan, admission
receipt, cursor and initial work in one transaction. Preserve admitting
authority as private provenance. Offline admission uses an exclusive
short-lived authority, released before returning; a live owner must be
fenced in the same transaction. Acceptance doesn't authorize a dispatch.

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
liveness. Killed owners stay ACTIVE. Compare the entire captured predecessor
on acquisition/replacement; increment epoch by one for each new authority.
Never automatically replace on age, disconnect or ambiguous commit. Reject
overflow. Recheck the exact active session, app, epoch, revision, run head,
cursor, applicable attempt generation and fence in the mutation transaction.
Read back durable state on ambiguous commit; no blind resend. Index rows
locate work and cannot authorize it.

For output require one exact bare `--confirm-sensitive-output` in position
before even resolving identity or opening storage. Consent isn't access
authority. Rebuild a single committed snapshot read-only, verify every link,
payload digest and the full physical evidence supporting each terminal. Use
the ADR 0031 markers (`authority:"none"`, `authoritative:false`,
`disclosure:"application-sensitive-unredacted"`, `integrity:{verified:true}`).
`snapshot` is `{runKind:"workflow",status:runStatus,lastSequence}` at the
same [history head](observations.md). `outputs` is the entire zero-based
prefix of `{stepId,stepIndex,value}`; include timer output. `terminal` is
null until terminal, then `{type:"completed",result}` repeating the final
value, or the verified `{type,error}` on failed/protocol-failed with no
failed-step output. Escape control and Unicode format characters. Validate
and render the whole document (≤64 MiB before LF) before first write.
No partial result on verification failure. Other documents ≤64 KiB.

Refusals: **empty stdout**, exactly the uppercase class and LF on stderr,
exit below. Apply parsing/consent before capability, identity and read
checks, and identity before app execution or store mutation.

| Exit | Classes and trigger |
| --- | --- |
| 2 | `USAGE` malformed argv; `CONSENT` any missing, altered, repeated or misplaced output confirmation; `MAPPER` rejected argv, invalid reply or mapper exit; `DESCRIPTOR` invalid declaration, version or codec |
| 3 | `NOT_FOUND` absent store or run on read |
| 4 | `CONFLICT` changed named request; `STALE_EPOCH` wrong expected epoch/state on takeover or drain; `OWNER_ACTIVE` worker without required takeover |
| 5 | `UNSUPPORTED` unsupported profile, capability or operation; `WRONG_STORE` foreign, ambiguous, incompatible or wrong revision root |
| 6 | `INTEGRITY` changed bytes or incomplete/corrupt read; `IO` unavailable storage, sync failure or watchdog failure |

No private framework fields, fence, path, actor, argument echo, exception
text, transcript, raw input or log in any public diagnostic or document.
Only explicitly confirmed **application values** may contain sensitive data.
Check both streams against sentinels and the exact allowlist. After a valid
document, an output-device failure is a lost reply, never a second decision.
Reads never initialize, repair, upgrade or advance work.

The [paired verifier check](timer-replay-01.md#evidence-pair-01) is a
read-only test seam. It adds no public reconciliation command or authority
to resolve work.

### Root-01 and consent-01

Stage a private directory with regular files `engine`, `handler` and
`descriptor.json`; set `WHARFIE_PORTABLE_DESCRIPTOR` to that absolute
descriptor path and `WHARFIE_DATA_ROOT` to the private, initially empty
store directory. No automatic discovery or fallback. Check the independent
stage lock before giving control to the engine. Serialize fresh claims
**across engines**, before database creation. Persist engine, appId,
selected revision, private schema and initialization state. Recover a
provably owned interrupted initialization exclusively or refuse without
guessing. Repeat interrupted initialization on either side of publication:
only empty, uniquely resumable or one complete matching store. Race first
use from two engines: one binding, one `WRONG_STORE`, no second DB. On
existing roots check identity read-only before any write. Test Rust→Blood,
Blood→Rust, legacy Node and Cargo roots, mismatched app/revision/schema and
ambiguous files: `WRONG_STORE`, bytes and membership unchanged.

On a missing root and again after completion try omitted, doubled,
`--confirm-sensitive-output=true`, abbreviated and post-`--` confirmation:
`CONSENT` before lookup (use a failing resolver). With exact consent on
absence require `NOT_FOUND` and no creation. With consent on isolated copies
remove or alter one output or evidence payload: `INTEGRITY`, no prefix.
Pass private sentinels in path, malformed input, child stderr and operator
environment. Check redaction also on errors. No uploading private evidence.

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
  deletion. Terminate within five seconds, including children.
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
3. Use independent monotonic bounds: preparation 60 s, stalled I/O 5 s,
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
wait for stdin EOF to answer or exit. Write sequentially to **both** pipes
and regular files, no seeking, TTY or append-position assumptions. For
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

Feed a valid start one byte at a time, keeping stdin open; repeat with
regular-file output and a backpressured pipe. Require the same complete
result and exit. Separately inject zero or oversized length, truncated
header/body, malformed value, unknown key/version, wrong attempt, effect,
sequence gap, duplicate terminal, trailing byte, nonzero exit and an
unconfirmed helper. Each invalid attempt lacks verified settlement: no
authoritative result, successor or resend. For bad mapper replies require
`MAPPER` and no admission. Generate large frames from the
[boundary recipes](decisions.md#boundary-recipes), outside Git.

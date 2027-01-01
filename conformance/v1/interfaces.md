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
receipt, cursor and initial work in one transaction. Retain the exact
[admitting authority](observations.md#admission-provenance) with the
original decision, outside the request comparison. Offline **new**
admission acquires the next epoch, admits and releases to IDLE in that
same transaction. First epoch is 1. Before commit, no run, work,
authority change or consumed epoch; after commit, one run and IDLE
at its admission epoch, even before reply.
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

The [stored cursor disposition](observations.md#stored-disposition) is
private. Both `failed` and `protocol-failed` use the same FAILED row above.

### Reads and refusals

`authority` in inspect contains only `state` and `epoch`, **not** proof of
liveness. Compare it to those two fields of the
[private authority observation](observations.md#authority-session).
Never return `sessionDigest` or `admissionSessionDigest` on a public
channel. Killed owners stay ACTIVE or DRAINING as last committed.
An ordinary worker refuses either state with `OWNER_ACTIVE`. Takeover
requires an inspected matching epoch in one of these states; refuse IDLE,
wrong epoch or changed authority predecessor with `STALE_EPOCH`. Drain
also refuses any epoch other than the exact ACTIVE one. See the
[interrupted drain probes](timer-replay-01.md#admission-01-and-drain-01). Compare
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
link, including the [retained identities](README.md#retained-link-probes)
even after timer consumption, and rehash every reachable output and its
supporting evidence.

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
unchanged. For missing store inspect requires `NOT_FOUND`.

For `other-revision` follow `probes["root-01"]` in [schedules](schedules.json).
After fresh offline creation at P (name `check`, delay 2000, IDLE 1),
`pin-delay` stages the same real build and locks with only the authored
wait changed to 60000 and the new descriptor independently pinned. Verify
different revision and plan, identical run ID. Reuse the original root:
inspect N, then start **the same N with Q**. Each gives exit 5, empty
stdout and `WRONG_STORE` + LF before mapping, even though Q would conflict
under the original revision. No writes, epoch change or app launch.
Check unchanged membership and bytes after each with the original binding.

For the ten both-build `<state>-<variant>` refusals cross `missing`
(empty root) and `present` (completed, drained) with the five variants
below. Replace only the confirmation token in the [manifest](timer-replay-01.json)
`output` command with `consent.variants[variant]`. Require the exact
`probes["consent-01"].argv[variant]` array in [schedules](schedules.json).
Between `wharfie output --name N` and the final `--json` insert exactly:

| Suffix | Tokens in order |
| --- | --- |
| `omit` | None |
| `double` | `--confirm-sensitive-output` `--confirm-sensitive-output` |
| `value` | `--confirm-sensitive-output=true` |
| `abbreviate` | `--confirm-sensitive` |
| `after-separator` | `--` `--confirm-sensitive-output` |

Require exit 2, empty stdout and `CONSENT` + LF **before** general usage,
descriptor resolution or store lookup. Use a failing resolver and verify
it was never called. No app launch, disclosure or [mutation](#usage-01).
With exact consent on absence require `NOT_FOUND` and no creation.
Reopen after normal cleanup without access to scratch or the test copy:
confirmed output must still match. In the six instrumented corruption
trials use **exact consent** on isolated copies. Remove or alter one
retained output, protocol record or exit binding at a time: `INTEGRITY`
with no prefix, even when the summary and final value are intact.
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

`check-unchanged` compares independent before/after observations of the
private root, its bytes and membership, authority, work, holds, runs and
witness journals. For an intentionally corrupt link compare the stored
bytes directly; a successful logical export is forbidden. A fresh empty
root stays empty with null store and authority. No new initialization,
admission, epoch, activity, surviving helper, marker or scratch residue.
Check both streams exactly, including absence of the input and private
sentinels. For descriptor and usage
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
   not a semantic deadline). On watchdog, invalid traffic, leader exit
   with surviving helpers or failed shutdown, immediately start bounded
   whole-group shutdown. Reject invalid traffic as soon as detected; never
   wait for another frame to decide. Close input, keep draining for physical
   evidence only and allow a cooperative writer already exiting to close
   naturally. Stop survivors, escalating to SIGKILL as needed, and reap the
   entire group **within the same 5 s** from detection. No extra grace or
   reset on EOF. Preserve uncertainty when exit or delivery cannot be
   confirmed. A clean outcome requires valid transcript,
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

Use `probes["wire-01"]` in [schedules](schedules.json) on **both**
builds through the actual engine. Stage a separately locked variant per
trial. Observe its actual stdout bytes, final EOF, leader status and
whole-group reaping independently of the engine verdict. Require exactly
the named recipe, ordinary valid inputs and all other fields unchanged.
No extra log, delimiter, padding, diagnostic on stdout or unlisted fault.
Leader exit is **0** unless listed. Fixture writers finish their prescribed
output and exit immediately without awaiting a response. Apply the
[shutdown bound](#entry-and-supervision) to both roles. Neither immediate
rejection nor shutdown excuses truncated bytes, a signal instead of the
prescribed exit, missing observations, a wrong variant or a harness timeout.

For these trials use `framing`: `frame(body)` is the unsigned **four-byte
big-endian byte length** of [canonical UTF-8](README.md#codec-01) followed
by those exact bytes, without LF. Use an absolute ASCII P containing only
letters, digits, slash, dot, underscore and hyphen. Substitute the actual
capture attempt ID, P and the manifest's A fingerprint in `completed`;
the result is exactly the normal sequence-1 capture success with `A(P)`.
Substitute P in `mapper` for the normal processVersion 1 reply. Call the
two complete frames **C** and **M** respectively. `hex` replaces the
**entire** stream, including any prefix. Otherwise `frames` is an ordered
list of shallow overlays, each on a **fresh** base body for its role.
Use C's body for activity unless `base:"failed"` selects the valid
`failed` body below (replace `result` with `error` **before** overlay).
If present, frame `prependBody` as a **complete standalone body** before
those overlays; it inherits no fields. Substitute `capture.attemptId`
there too. Recompute each prefix, concatenate the frames, then append
only the indicated raw `suffixHex` bytes, if any.

For `failures` and `malformed` use `@ready` with A and the normal mapper.
Require one worker at E=2, one real capture release, initializer, exact
start and synced entry before the reply. Check history 1–3, then the
following distinct decisions at that same live epoch:

* `failed` and `protocol-failed` are **valid** terminals. In C set `type`
  to the trial name and **replace** `result` with `error` equal to
  `{"code":"probe","name":"Probe","message":"failed","details":{}}`.
  Reframe once. Require clean group exit, verified settlement, event 4
  FAILED and `inspect-failed` at capture with the FAILED public triple.
  Require stored disposition `FAILED` or `PROTOCOL_FAILED` respectively.
  Confirm output FAILED at 4, empty outputs and that exact `{type,error}`.
  In `expect.terminal`, `trial` and `failures.error` refer to the trial
  name and error object, not literal reply strings.
* Each `malformed` row below instead requires event 4 ABANDONED with
  `started:true`, attempt ABANDONED with null settlement, `inspect-blocked`
  at UNCERTAIN capture, disposition `ACTIVITY_UNCERTAIN`. Confirm output
  BLOCKED at 4, empty outputs, null terminal. No authoritative result,
  even with a valid first terminal. As [decided for M1](decisions.md#m1-protocol-failure-and-settlement),
  ADR 0010's `protocol-failed` classification of a protocol violation
  cannot replace missing verified terminal evidence under ADRs 0004/0019.
  No synthetic frame, failure commit or change to v1 compatibility.

| Trial | Exact component stdout and exceptional exit facts |
| --- | --- |
| `zero-length` | `00000000` hex, no body. |
| `oversize` | `00100001` hex (1,048,577), no body or large allocation. |
| `short-header` | `0000` hex, only two prefix bytes. |
| `short-body` | `000000027b` hex, two declared bytes but only `{`. |
| `bad-value` | `000000017b` hex, **complete** one-byte body containing incomplete JSON `{`. |
| `extra-key` | C with top-level `unknown:true` added. |
| `wrong-version` | C with `protocolVersion:2`. |
| `wrong-attempt` | C with `attemptId` set to the syntactically valid [row 11 verify-attempt ID](vectors/ids.json); require it differs from the delivered capture ID. |
| `effect` | C with `type:"effect"`, retaining `result`. |
| `effect-request` | `frame(prependBody)` then C with `sequence:2` and the real `A(P)` result. Pending-completion cross-check. |
| `effect-request-failed` | Same request recipe, then `failed` with `sequence:2`, exact `failures.error`, no `result`. Single-fault ordinary-mode discriminator. |
| `sequence-gap` | C with `sequence:2` as the first and only frame. |
| `two-terminals` | C then another complete C with `sequence:2`, each with its own length. |
| `trailing-byte` | C then one raw `00` byte outside the frame. |
| `bad-exit` | C unchanged, then leader exit 1. |
| `helper` | C unchanged, exit 0 while one acknowledged helper is still alive in the group. |

For **both** request trials use the identical first frame recipe with the
current 47-byte capture attempt ID in place of `ID` throughout each pair.
The first frame has prefix `0000010b` hex (267 body bytes), no `result`:

```json
{"attemptId":"ID","capability":"store","effectId":"effect-1","input":{},"operation":"write","protocol":"wharfie.activity","protocolVersion":1,"requestedReplayProperties":["idempotent"],"sequence":1,"type":"effect-request"}
```

For `effect-request-failed` the second frame has prefix `000000d6` hex
(214 body bytes):

```json
{"attemptId":"ID","error":{"code":"probe","details":{},"message":"failed","name":"Probe"},"protocol":"wharfie.activity","protocolVersion":1,"sequence":2,"type":"failed"}
```

The general [Activity Protocol v1 validator](../../src/contracts/activity-protocol.js#L676-L701)
forbids completing with an outstanding request but [permits failure to
abandon it](../../test/contracts/activity-protocol.test.js#L866-L876).
Thus `effect-request` also checks pending completion. Only
`effect-request-failed` isolates the ordinary-mode prohibition: with
effects allowed the entire exchange would be valid. The separate unknown
`effect` type tests neither condition.

For each pair prepare both complete frames before writing. After the
synced entry emit the concatenation in **one** stdout write, then close
and exit 0. Use a short P so the pair fits in a single pipe write. Check
the accepted byte count and bytes, including both prefixes, EOF, clean
exit and group cleanup. No wait for a host reply or stdin EOF. The
supervisor rejects at the request; neither suffix can repair it.

Each trial's `expect` adds to `malformed.expect`: require the same started
ABANDONED history, null settlement and BLOCKED output even with the
valid `failed` suffix. Observe **only** `start` from the host through
shutdown, with no further byte, not even a rejecting `effect-result`.
Verify zero effect dispatches, records, external requests or side effects.
Use no external service.

For `helper` require the [helper acknowledgement](observations.md#physical)
before C. The helper closes protocol handles, ignores SIGTERM and stays
alive past the leader's exit until forced cleanup. Do not hold the leader
at the entry gate. Prove cleanup and reaping of the whole group. For
every activity row require no successor, timer, work, resend or extra
entry. Drain the still-serving worker, require clean exit and `inspect-idle`
at E with the same head and disposition.

For `mapperFaults` start N offline at a fresh root with the valid single
suffix P. Observe **one** mapper and no activity:

| Trial | Exact mapper stdout and exceptional exit facts |
| --- | --- |
| `mapper-malformed` | `000000017b` hex, exactly the same framing and incomplete JSON as `bad-value`. |
| `mapper-trailing` | M then one raw `00` byte outside the frame. |
| `mapper-exit` | M unchanged, then mapper exit 1. |

Require operator exit 2, empty stdout, exactly `MAPPER` + LF on stderr,
confirmed group exit and [unchanged state](#usage-01) without initialization
or admission. Generate any large [boundary recipes](decisions.md#boundary-recipes)
outside Git.

# Boundaries and successor dispositions

Generate in memory or private temporary files. For **each** ceiling `n`
measure actual `n−1`, `n`, `n+1` independently. First two pass that
dimension, last fails with the indicated disposition. When masked, require
both the isolated check and the combined refusal. Test minimums separately:
empty frames/IDs/collections where required, zero delay, timeout, sequence
or generation fail. No rounding, wrapping, clipping, eviction or splitting.

| Dimension | n inclusive | Construction and first failure |
| --- | ---: | --- |
| Authored depth | 64 | `0` wrapped in arrays. Count the payload root only (object fields/metadata include their object). `MAPPER`, `DESCRIPTOR`, `PAYLOAD` or invalid attempt at the corresponding boundary. |
| JSON document depth | 128 | Count **all** enclosing arrays/objects. Subtract enclosing depth before wrapping. Decode before authored checks; 127/128 pass decoder only for deep payloads. |
| Activity count, workflow count, steps/plan | 64 each | Unique sorted activities and distinct workflow keys or timer steps with delay 1. `DESCRIPTOR`. |
| Logical IDs / error name and opaque fence | 63 ASCII / 512 UTF-8 bytes | Use `a` plus digits; use `é` and one-byte fill for byte fields. Reject at corresponding schema. |
| Staged file | 268,435,456 each | Sparse zero-filled regular file for size check, separately hash and verify actual staged bytes. `DESCRIPTOR` if declared oversize; `INTEGRITY` on mismatch. |
| Descriptor / raw signal file / mapper reply / individual physical frame body | 1,048,576 each | Fill with legal JSON whitespace inside the measured body or a string in the value. `DESCRIPTOR` / `LIMIT` / `MAPPER` / invalid attempt. |
| Canonical activity result value | 1,048,576 | Separate space for the workflowOutput wrapper; the actual completed **frame** must also fit. Oversize: invalid attempt. |
| Canonical log bodies total | 8,388,608 | Nine logs of near equal size, padding in message, then small terminal. Refuse excess append. |
| Raw stdout bodies total | 9,437,184 | Nine small logs then terminal; spread spaces inside all ten bodies. Count terminal, not length prefixes. Refuse excess traffic. |
| Logs / stdout frames | 256 / 257 | Consecutive small logs then terminal. Log 257 violates retention immediately. Independently test transport frame 258 before its sequence check. |
| Canonical selected request | 983,040 | `{input,caller:{metadata}}`, vary either selected value or metadata. Initial `LIMIT`; successor below. |
| Canonical whole signal output | 983,040 | `{schemaVersion:1,kind:"workflowOutput",value}`. `LIMIT` before retaining **any** delivery. |
| Confirmed document | 67,108,864 | Render the whole escaped document before LF, including repeated final result. `INTEGRITY`, zero stdout. Other redacted replies ≤65,536 before LF. |
| Timer sum / timed STARTED sum | 9,007,199,254,740,991 | Choose safe operands separately. Initial timer `LIMIT`; later timer below. [Deadline overflow](operator.md#dispatch-stops) rejects STARTED before app release. |

For payload trials replace a single JSON token **in bytes** in each of:
literal selector, mapper input, caller metadata member, signal file, start
input, log fields member, completed result, error details member, retained
output and public value. Use accepted and rejected raw spellings, not
parser-round-tripped data. For padding subtract the exact UTF-8 size of the
envelope with empty string, then insert ASCII `x` bytes. For full snapshots
use 64 distinct successful activities selecting small literals. Fill the
first 63 results up to 1,040,000 ASCII bytes each and solve for the last
result **twice**, using one earlier byte for parity. All actual frames fit.
Test escaped text that fits before rendering but exceeds the rendered cap.

In an actual `completed` frame put 116,000 literal `1e-6,` tokens then
one quoted string in the result array. With `x` fill of length `n−1,044,004`
the canonical **value** occupies exactly n bytes (`0.000001,` per number).
Check all three neighbors of 1 MiB through the framed stdout verifier.
Separately, an array of 120,000 such numbers without the string is 600,001
raw bytes but 1,080,001 canonical bytes. Reject this fitting physical frame
as an invalid attempt, not a successful predecessor or successor overflow.
For result depth, 63/64/65 nested arrays go through the same verifier.
With 126/127/128 arrays in a completed frame the document depth is
127/128/129: two authored refusals then a decoder refusal.

## Ordinary wire and logs

Use [wire-01](../interfaces.md#wire-01) with the [local bindings](profile.md).
Every length is unsigned big-endian, **four bytes outside** the body, reject
zero and oversize before allocation. One host start, at most one cancel;
neither counts toward stdout. One-based consecutive component sequence,
same attempt, only logs before exactly one terminal. Reject unknown keys,
wrong version, effect traffic, wrong attempt, duplicates, gaps, extra byte,
early EOF or truncated header/body. Exercise split length, split UTF-8,
coalescing, backpressure, blocked stdin and sequential file/pipe output.
No waiting for input EOF. Observe final stdout end and group exit. A
malformed/budget-violating attempt cannot settle even if a terminal is
visible. Ordinary stdout and retention budgets are independent of the
[native transcript cap](../../../sdk/rust/resident/src/transcript.rs) and any
future managed-effect budget. Preserve **both** host frames in evidence.

Check each complete raw body against the transport totals before decoding.
For each valid next log, test count and cumulative canonical bytes **before**
acceptance, append or reading the next header. Refuse log 257 (`log-count`)
or the ninth log bringing the sum to 8,388,609 (`log-bytes`) immediately.
Append a short header or continue through frame 258: the earlier fault
still wins, including with a valid terminal suffix. Independently count
transport frames on the same bytes without interpreting logs. Also put
frame 258 after **256** logs and a terminal: `stdout-count`. Use raw
padding to cross 9,437,184 with small canonical bodies: `stdout-bytes`.
Never let draining for cleanup replace the first refusal.

Keep three [M1 effect probes](../interfaces.md#failed-and-malformed-wire-trials)
distinct on both builds. `effect` changes the type of capture success,
retaining `result`. The other two prepend the **standalone** canonical v1
request from [the schedule](../schedules.json): sequence 1, no result,
267 body bytes (`0000010b` length). Use the actual 47-byte capture attempt
ID of that locked variant throughout its pair. Frame the suffix separately:

* `effect-request`: `completed` with the genuine `A(P)` result at sequence
  2. Preserve this check: a pending request itself rules out completion.
* `effect-request-failed`: select `base:"failed"`; **remove** `result`,
  use `type:"failed"` and exact `failures.error`
  `{"code":"probe","details":{},"message":"failed","name":"Probe"}`,
  then set sequence 2. Prefix `000000d6` (214 bytes); **489 bytes** for
  the pair. General v1 permits failure to abandon a pending request.
  This suffix isolates the ordinary-mode prohibition.

Prepare both frames, then after synced entry emit the pair in **one**
stdout write with a short P. Require the full accepted byte count, exact
bytes, EOF, leader exit 0 and group reap. No waiting for reply or stdin
EOF. Observe only host `start` through shutdown, no further byte even to
reject, zero dispatches, effect records, external requests or side effects.
Reject at the request. Neither suffix settles. Repeat with a separately
locked, non-writing `save` probe for local direct `single`, using its own
attempt and result. Reject settlement both directly and on anchored
reconciliation; retain the `pages` hold. A fresh evidence digest cannot
make this ordinary transcript valid.

For **either** role reject invalid traffic immediately on detection.
Close input, drain only for physical evidence and let an already exiting
writer close naturally. Stop survivors, escalate to SIGKILL as needed
and reap the group within the **same 5000 ms** from detection. No fresh
grace on EOF, terminal or cleanup. A signal instead of the prescribed
leader exit, missing bytes, unknown exit or timeout fails the probe even
if the engine refused it. Apply the same [supervision bounds](../interfaces.md#entry-and-supervision)
to local attempts; interruption grace never delays rejection.

Keep [M1's settlement distinction](../decisions.md#m1-protocol-failure-and-settlement)
for ordinary local work. A transport diagnosis of `protocol-failed`
provides **no** verified terminal. After reporter stop abandon unsafe
STARTED work: BLOCKED/UNCERTAIN, `ACTIVITY_UNCERTAIN`, null settlement,
no new output, successor or retry. A later frame cannot repair the exchange.
In M1 capture this is head 4, no work, empty outputs, null terminal.
Conversely, a valid verified `protocol-failed` terminal on an uninterrupted
attempt commits FAILED, `PROTOCOL_FAILED` with its exact error. After host
cancel apply the [stricter proof](interruption.md#ledger-winner-guard-and-proof).
Neither profile grants managed effects.

Record canonical compact log **frames**, including protocol, attempt and
sequence. Fresh append requires exact STARTED scope, epoch, generation,
private fence and version. Publish and rehash payload; atomically compare
scope and update the separate immutable sequence entry and hash-chain head
(count, tip, sequence and canonical bytes). No run-head or work change.
Serialize sink delivery. Pipe/file write is not a durable acknowledgement;
positive internal ACK only after commit, no ACK frame on this wire.
Cut after staging: no new retained entry. Cut after commit before ACK:
recheck and return exact retained entry even after settlement. Changed
duplicate, fresh stale append, corrupt prefix or sink rejection: no ACK,
no second entry. Previously retained entries survive uncertainty. A stale
reporter cannot append merely because the guard can retain a transcript.
Order each commit against [owner death, live takeover and abandonment](interruption.md#concrete-orders).
The earliest cuts off fresh appends, including before the stored attempt
changes. Only an entry committed earlier can be read back later.
Under [0022](../../../docs/architecture/decisions/0022-durable-activity-log-append.md#acknowledgement-follows-the-selected-host-sink),
definitive sink rejection **fails the physical attempt**. Even with a clean
terminal and group exit: no settlement, no successor, retain the accepted
log prefix, abandon begun work to BLOCKED/UNCERTAIN with its hold. Reject
the same evidence on reconciliation. Never convert this into an application
failure. An unknown append outcome requires exact durable readback; only a
verified committed append can satisfy that gap. Late ACKs cannot cure a
definitive rejection. Check this on normal and cancellation cleanup logs.

## Six continuation trials

Use a successful predecessor `p` of each kind below. For **each** follow
with (1) activity `next` selecting an oversized request or (2) timer `next`
whose `dueAt` would overflow. Also test both valid neighboring sizes/times,
and repeat activity settlement from verified abandoned evidence. Compute
timer sums from the event entering the wait, including the reconciliation
event when it creates the timer, never from subsequent replay time.

* Request: `next` selects `p`'s completed result for activity (fits wire);
  for timer and signal use a revision-bound large literal, so even a small
  retained predecessor exercises overflow. Also select `go` itself with
  caller metadata large enough that the **valid** signal output fails the
  request bound. For a large **unselected** result choose small `next`
  literal instead: retain both, do not fail.
* Time: start at `MAX−10`, consume at `MAX−5`, use delays 4/5/6. A preceding
  timer of delay 5 is exactly due. Repeat firing one ms late with the
  earlier schedule shifted one ms back. A signal is currently expected. For
  activity use untimed work. Initial admission separately tries the same
  sums before there is a predecessor. Never create a run on initial failure.
* Two passing neighbors: one new READY request (or a combined form below)
  or WAITING timer with `scheduledAt` equal to the predecessor event's
  observation. Match the [entire row](profile.md#storage-scheduling-and-cuts)
  to the advanced cursor and original sum. For timer → timer use `next`'s
  timer ID and continuation, never `p`'s. Reject a shifted schedule even
  with a correspondingly shifted row. No terminal. Failure: one atomic event decision
  with exact earlier prefix **plus** successful `p` output; cursor stays at
  `p`, run FAILED. No invocation, timer, wait, row, release or physical
  entry for `next`. Remove old work. Preserve the accepted receipt.
  Settlement of `save` releases its `pages` hold in that same commit,
  including settlement by reconciliation. Verify these exact facts:

| p | Retained fact | Disposition | Error code |
| --- | --- | --- | --- |
| activity | invocation COMPLETED, attempt COMPLETED (ABANDONED if reconciled) | ACTIVITY_SUCCESSOR_FAILED | `workflow-activity-successor-failed` |
| timer | fired once, original scheduledAt/dueAt and actual firedAt | TIMER_SUCCESSOR_FAILED | `workflow-timer-successor-failed` |
| signal | delivery ACCEPTED, wait CONSUMED, exact value | SIGNAL_SUCCESSOR_FAILED | `workflow-signal-successor-failed` |

For a fired timer followed by a fitting activity, accept **three** commit
boundaries with identical timer output and selected request. Let H be the
pre-fire head. Start with H+1 `TIMER_FIRED`, then zero, one or two more
events in the **same transaction**. Check the committed cut before release:

| Last event | Current / run / invocation | Disposition | Generation, attempt and hold | Sole locator (new continuation, null due) |
| --- | --- | --- | --- | --- |
| H+1 fire | READY / RUNNING / RUNNABLE | ACTIVITY_RUNNABLE | 0, no attempt, fence, start or hold | ACTIVITY → invocation at H+1 |
| H+2 `CLAIMED` | CLAIMED / RUNNING / RUNNING | ACTIVITY_RUNNING | 1, CLAIMED with fence and declared hold, **no start** | RECOVERY → attempt at H+2 |
| H+3 `STARTED` after claim | STARTED / RUNNING / RUNNING | ACTIVITY_RUNNING | 1, same attempt, fence and hold, exact start | RECOVERY → attempt at H+3 |

Require `dueAt ≤ firedAt ≤ startedAt` when started. The private observation
of the committed STARTED event fixes `startedAt` exactly. Check both the
exported event time and the activation against it. Use two separate
synthetic schedules with claim at fire: STARTED at fire and STARTED one
ms later. Keep each observation fixed and swap just the activation time,
just the exported time, then both. Each must fail even though both times
satisfy the inequality. Zero app releases at the cut; only committed
STARTED permits one afterwards. No intervening event or visible partial
transaction. Mutate the ordinal, head, target, locator kind, generation,
hold, start binding or release count separately. Overflow materializing
the successor at fire permits **only** H+1, no claim.

**Judge controls:** exercise all three synthetic [fired prefixes](../timer-replay-01.md#timer-consumed-01-and-stale-owner-01)
at H=4. For **history 6** abandon unstarted at 7, restore the same
invocation READY, ACTIVITY at 7, generation 1 consumed, no hold. Reject
the old RECOVERY row, attempt as target, previous head, wrong continuation
or residual hold. Reclaim at generation 2 with fresh attempt, fence and
hold; start once, finish at 10. Never release generation 1. Contrast
history 5 (normal finish at 8) and 7 (started, no release; uncertain at
8, keep the hold, no retry). `pages` is local to `save`; M1 has no holds.

**Runtime:** run both kill and live replacement schedules. Cut just after
the actual fire transaction and before the next transaction or app release.
Use its independently observed boundary to select the required postcondition
above. Require the entire matching prefix and recovery on each run. Never
split a transaction to expose history 5 or 6, force batching to reach 6
or 7, or require engines to choose the same grouping.

[successors.raw](successors.raw) gives the fixed rows in order: source,
settlement path, retained status, attempt or delivery status (`-` for
timer), disposition, code, `runStatus`, `invocationStatus` (`-` means
explicit JSON null), app releases of `next` and the **whole hold set**.
Apply each to both causes. Require FAILED on the run, COMPLETED on an
activity invocation even after reconciliation, null invocation on timer
and signal, integer zero releases and explicit `holds:[]` in these isolated
trials. Omit each field separately. Reject null holds or a surviving
`{runId,group:"pages",attemptId}` for the settled `save` (`p` for direct
and reconciled activity, `first` for timer and signal), even with empty
work and zero releases. Change just the run,
blame the invocation, drop it or invent one for a wait, or report a
release despite no successor. Boolean `false` is not a count. The hosted
controls use a `first` step with output `0`, empty metadata, `p` as above
(`"go"` for a signal) and `next`. They check the actual selector in a
validated plan and rehash the retained output. Use the independently
retained `observedAtUnixMs` of `COMPLETED`, `RECONCILED`, `TIMER_FIRED` or
`SIGNAL_ACCEPTED`, never frame arrival, abandonment or a caller's clock.
Check timer `scheduledAt` against entry, `dueAt` against checked addition,
and `firedAt` **equal** to the fire event time. Mutate each separately,
even with a matching new digest and prefix. Remove output bytes or append
one space under the old digest; none permits an overflow decision.

Confirmed terminal is exactly `{type:"failed",error:{name:"WorkflowError",
code,message:"Cannot materialize successor.",details:{stepId:"next"}}}`
(substitute actual next ID). Re-derive on replay from the original event
time, verified bindings, plan and retained bytes. Missing/corrupt evidence,
I/O errors, unsupported declarations and stale fences **never** decide
overflow. Abort before commit → old prefix; lose reply after commit → same
receipt, one output, no duplicate advance.

Unlike the [legacy next-frame test](../../../sdk/rust/apps/tests/native/activities.rs#L258-L277),
selecting `1,047,552` ASCII `x` characters fails **at p**, even if the next
wire frame would fit. Unlike the [legacy signal check](../../../sdk/rust/resident/src/ledger/signals.rs#L56),
a 65,537-byte canonical payload with a valid whole envelope passes here.

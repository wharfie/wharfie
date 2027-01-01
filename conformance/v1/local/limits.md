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
| Logs / stdout frames | 256 / 257 | Consecutive small logs then terminal. 257 logs violate retention, 258 total violate wire even before sequence check. |
| Canonical selected request | 983,040 | `{input,caller:{metadata}}`, vary either selected value or metadata. Initial `LIMIT`; successor below. |
| Canonical whole signal output | 983,040 | `{schemaVersion:1,kind:"workflowOutput",value}`. `LIMIT` before retaining **any** delivery. |
| Confirmed document | 67,108,864 | Render the whole escaped document before LF, including repeated final result. `INTEGRITY`, zero stdout. Other redacted replies ≤65,536 before LF. |
| Timer sum / timed STARTED sum | 9,007,199,254,740,991 | Choose safe operands separately. Initial timer `LIMIT`; later timer below. Deadline overflow rejects STARTED with no release. |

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
  timer of delay 5 is exactly due. A signal is currently expected. For
  activity use untimed work. Initial admission separately tries the same
  sums before there is a predecessor. Never create a run on initial failure.
* Two passing neighbors: one new READY request or WAITING timer, its exact
  row and advanced cursor, no terminal. Failure: one atomic event decision
  with exact earlier prefix **plus** successful `p` output; cursor stays at
  `p`, run FAILED. No invocation, timer, wait, row, release or physical
  entry for `next`. Remove old work; preserve accepted receipt, holds as
  dictated by settlement, and these exact facts:

| p | Retained fact | Disposition | Error code |
| --- | --- | --- | --- |
| activity | invocation COMPLETED, attempt COMPLETED (ABANDONED if reconciled) | ACTIVITY_SUCCESSOR_FAILED | `workflow-activity-successor-failed` |
| timer | fired once, original scheduledAt/dueAt and actual firedAt | TIMER_SUCCESSOR_FAILED | `workflow-timer-successor-failed` |
| signal | delivery ACCEPTED, wait CONSUMED, exact value | SIGNAL_SUCCESSOR_FAILED | `workflow-signal-successor-failed` |

[successors.raw](successors.raw) gives the fixed rows in order: source,
settlement path, retained status, attempt or delivery status (`-` for
timer), disposition and code. Apply each to both causes. The hosted
controls use a `first` step with output `0`, empty metadata, `p` as above
(`"go"` for a signal) and `next`. They check the actual selector in a
validated plan and rehash the retained output. Remove those bytes or append
one space under the old digest; neither permits an overflow decision.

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

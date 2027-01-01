# Blocking register

These are **open** case families, not optional passes. Each ID in
[profiles.json](profiles.json) reserves both `<id>/accept` and `<id>/reject`.
The columns specify the paired probes. Before implementing an affected rule,
record the decision, existing divergence, ADR disposition and compatibility
effect, then pin the expanded cases and named mutant failures. Contract and
both engine owners review independently. [#483](https://github.com/wharfie/wharfie/issues/483)
owns local resolutions. Keep existing callers, inputs, stores and defaults.
Numbers refer to the [decision log](../../docs/architecture/decisions/README.md);
0043–0050 and 0052 are **proposals**, not amendments in force. Changing
Activity Protocol semantics requires a new protocol version and runtime lock.

## M1 protocol failure and settlement

For [wire-01](interfaces.md#failed-and-malformed-wire-trials) distinguish
the adapter's classification of an invalid exchange from a verified
component terminal. [ADR 0010](../../docs/architecture/decisions/0010-versioned-activity-attempt-protocol.md#logs-and-errors)
classifies malformed behavior as `protocol-failed`, never an application
`failed`. That physical diagnosis alone supplies **no** terminal frame.
Ordinary M1 activity mode grants no effects: even a well-formed v1
`effect-request` violates this mode and invalidates the exchange.
In general v1 a pending request precludes `completed` but a `failed`
terminal may abandon it. Require both suffixes: `effect-request-failed`
isolates the mode violation, while `effect-request` also crosses the
pending-completion rule. Neither permits an effect, reply or settlement.

Under [ADR 0004](../../docs/architecture/decisions/0004-logical-outcomes-and-effects.md)
and [ADR 0019](../../docs/architecture/decisions/0019-persisted-linear-workflow-continuations.md#recovery-distinguishes-an-unstarted-claim-from-begun-work),
unsafe STARTED work without verifiable settlement becomes ABANDONED when
the reporter stops: invocation UNCERTAIN, run BLOCKED, cursor
`ACTIVITY_UNCERTAIN`. Never manufacture a terminal or retry. Conversely,
a valid, fully verified `protocol-failed` terminal **does** commit FAILED
with `PROTOCOL_FAILED`, retaining its error. This applies existing v1
semantics to the staged profile; no wire, runtime-lock or existing store
change, new effect capability or resolution of `wire-02` or `effects-01`.

## Local v1

| Blocking ID · basis or discrepancy | Positive probe / proposed decision | Rejection probe |
| --- | --- | --- |
| `identity-lock-02` · 0008/0051, target-free vs self-executable | Seal portable source, dependency, asset, runtime, loader, engine and protocol locks; signing-only change keeps revision | Unlocked code, foreign plan, reinterpreted legacy `wrv1_`, unchanged ID after engine change |
| `codec-02` · native vs caller number decoding | Confirm shortest decimals, decoded key order, ID domains, selectors and all depth vectors in every envelope | Rounded spellings, invalid UTF-8, duplicate or hidden fields, forward/self selection |
| `root-02` · 0033/0051 | Exclusive init, resume interrupted publication, preserve Cargo upgrades independently, cold reopen | Cross-engine adoption either way, legacy/partial root reuse, read-time migration |
| `admission-02` · 0011/0036 | Race direct submit and workflow start with response loss; immutable decisions and original provenance survive takeover | Changed metadata, revision or payload; new authority from replay; mapper mutation |
| `operator-02` · 0028 vs native names | Seal argv, classes, exits and projections for run, submit, start, worker, signal, cancel, inspect, stop/drain, pause/resume admission, takeover, resume and reconcile | Stale epoch, invented attempt, replaced receipt or loss of BLOCKED/UNCERTAIN distinction |
| `disclosure-02` · 0023/0031 vs native output | Pin exact consent before lookup for logs and output; verified bounded prefix, terminal, attempt pagination and inert rendering | Partial, unconfirmed, wrong-scope or corrupt disclosure; raw value in inspect, logs without consent |
| `schedule-work-02` · 0019 | Foreground and queued direct and linear workflows, literal/input/prior selectors, success and structured failure | Dispatch during a wait, continuation after failure, unrepresentable initial work |
| `signals-02` · 0019 | One winner of concurrent deliveries; durable early/unexpected/late rejection replays after cursor moves | Unknown run consumes ID, changed delivery accepted, second advancement or invented inbox |
| `logs-02` · 0022 | Ordered attempt-local append, fence and retain before positive acknowledgement; exact replay | Acknowledge mere pipe write, stale append, changed duplicate or treating log as result |
| `wire-02` · 0010 vs transcript counting | Ordinary stdout budgets exclude host start; file and pipe equivalence | Count start instead of terminal, wrong attempt, partial frame, extra byte, gap, effect traffic |
| `cancel-02` · 0013/0019 | Durable request before delivery; cancel ready/waiting work; race timer and signal; already accepted terminal can commit later | Request treated as delivery; successor after cancellation wins continuation |
| `deadline-02` · 0010 vs proposed 0043 | Timed workflow only, compute absolute start + timeout once; expiry wins tie, require observed deadline terminal | Overflow, replay reset, early terminal, later cancel overriding expiry or outcome from kill |
| `crossed-02` · 0010 vs 250 ms/5 s hosts | Propose 5 s cooperative grace. Pre-expiry accepted cancel owns grace across expiry; allow cleanup and cancelled/protocol-failed | Crossed success, late or duplicate terminal, new effect or grace extension; decide expiry cleanup logs explicitly |
| `cancel-proof-02` · 0010 wire vs [0013 settlement](../../docs/architecture/decisions/0013-durable-cancellation-and-evidence-reconciliation.md#evidence-backed-reconciliation) | Verify exact durable request, host cancel frame and matching cancelled terminal for the abandoned attempt | Wire-permitted `protocol-failed` after host cancel is **insufficient** for durable settlement. Keep blocked absent explicit superseding decision |
| `relay-02` · 0013/0019 vs native relay | Owner death: guard enforces original deadline, relays once; cancelled proof needs request retained on abandoned attempt and exact reason/frame | Later cancellation retroactively authorizing evidence, guard publishing, resend after partial delivery |
| `recovered-deadline-02` · 0019/0031 exclude, proposed 0043 extends | Decide extension and disclosure with observation between deadline and original abandonment; preserve abandoned attempt | Later reconciliation clock alone, absent or contradictory time evidence; no extension until decided |
| `group-02` · proposed 0044/0050 | Supervise helpers through busy finish, interruption and owner death, confirm reaping before settlement | Live helper, missing terminal, bad exit, watchdog without confirmed cleanup |
| `init-02` · 0010 vs proposed 0049 | Prove trusted pre-claim setup and fenced launch across SDK initializers and settings | App import, constructor, mapper side effect or expired rehearsal before STARTED |
| `limits-02` · 0019/0022/0031 | Run every boundary recipe below against actual encoded envelopes | Wrong layer, unit, inclusive limit, silent truncation, or bound applied to an unselected value |
| `successor-02` · 0019 vs Rust next request and 64 KiB signal | At overflow keep successful output and fail cursor atomically, direct and reconciled; see below | Lost output, successor, or misuse of corruption/storage failure as overflow |
| `unsafe-02` · 0004/0013 | Kill before and after witnessed write: zero and one writes respectively, both uncertain, writer hold persists through restart | Automatic repeat or allowing another writer through unresolved hold |
| `reconcile-02` · 0013/0019 | Exact stopped group, original start, fence, ordered frames, terminal and uncertainty anchor; append once, replay no second successor | Live, partial, foreign, altered or loose evidence; rewrite abandoned attempt |
| `quiesce-02` · 0033, proposed 0047 | Exact-epoch drain finishes active work only; admission pause allows existing work; recovery-only fences begun work and leaves authority idle | New claim during drain, submit while paused or any dispatch during recovery-only, even unrelated work |
| `atomic-02` · 0011/0019 | Cut on both sides of each event, output, work, receipt and cursor transaction including signal, cancellation and reconciliation; retain exact old or complete new prefix | Half-step or staged payload/terminal before commit treated as a committed outcome |
| `recovery-02` · 0033/0036 | Interrupt recovery itself, reopen at actual epoch, preserve previous winner, resolve ambiguous commit by readback | Heartbeat takeover, stale commit, stale generation, duplicate abandonment or second delivery |
| `storage-02` · 0011/0019 | Inject contention, disk full, sync failure, hot journal, missing/corrupt payload, work row or hold; verify intact prefix or fail closed | Queue-only authorization, bypassed hold, inferred success or blind write retry |
| `observe-02` · 0028/0031 | Independently fold every transition, compare factual projections and markers, repeat observable cuts without instrumentation | Unsupported/missing cell, mixed race history, disclosed fence, test controls in release |

### Boundary recipes

Generate only in temporary storage. For **each** limit `n` use `n−1`, `n`,
`n+1` independently; ≤n passes that dimension, >n fails. Hold all other
dimensions valid where possible. When a tighter bound masks a limit, test
the outer decoder directly and also require combined refusal. Use one-byte
ASCII `x` padding in a JSON string, subtracting measured UTF-8 envelope bytes
with empty padding. For raw-only padding use legal JSON spaces. Never count a
four-byte frame prefix. For depth wrap `0` in n arrays, subtracting enclosing
containers for a whole document; for counts repeat the smallest legal unit
with consecutive sequence numbers and recompute overhead.

| Exact dimension | n |
| --- | --- |
| Authored value depth / framed document depth | 64 / 128 |
| Descriptor bytes / physical frame body bytes | 1,048,576 each |
| Canonical log body total / raw stdout body total including terminal | 8,388,608 / 9,437,184 |
| Log count / stdout frames including terminal | 256 / 257 |
| Canonical `{input,caller}` selected request / whole signal output | 983,040 each |
| Entire rendered confirmed snapshot before LF | 67,108,864 |
| Safe timer sum `scheduledAt + delayMs` | 9,007,199,254,740,991 |

For totals fill consecutive legal frames, reserving terminal space on
stdout; use whitespace to vary raw bytes without increasing canonical log
bytes. For a snapshot repeat distinct steps, counting the repeated final
result. The M1 native file limit is 256 MiB **per staged file**, separate
from one-file distribution. Effects need separate budgets.

Impossible initial request or timer: reject before admission. For a next
request or timer overflow, atomically retain the completed activity, fired
timer or consumed signal, preserve prefix, fail run at that successful cursor
and remove work. For `X` = `ACTIVITY`, `TIMER`, `SIGNAL` use
`X_SUCCESSOR_FAILED` and `workflow-<lowercase X>-successor-failed`;
`terminal.error.details.stepId` names the impossible next step. Signal
delivery remains accepted. Repeat after reconciliation. Missing evidence,
I/O failure, stale fence and large **unselected** values cannot decide this.

## Separately gated profiles

| Blocking ID | Positive probe | Rejection probe |
| --- | --- | --- |
| `effects-01` | Direct-only managed intent, atomic business write + receipt, verified settlement or destination-fenced negative across all three commit cuts | Receipt settles whole activity, missing evidence clears uncertainty, unbudgeted effect traffic |
| `retry-01` | Explicit policy, stopped predecessor, budget/backoff, same invocation, new generation and fence | Implicit retry, overlap or budget reset |
| `retire-01` | Explicit retirement retains unknown outcome | Invent result or authorize repeat |
| `schedule-01` | Revision-bound slots, restart, overlap, timezone and handoff | Duplicate slot, implicit calendar reset |
| `webhook-01` | Authenticated revision-bound replay across restart | Changed duplicate or disclosure |
| `jobs-01` | Stable key, revision binding and replay | Cross-revision or overlapping execution |
| `mcp-01` | Explicit tool scope, disclosure and concurrency bounds | Undeclared access or private error leakage |
| `sdk-01` | Rust, JS/TS, Blood, Go and isolated Python; compare plans and test hostile wire then both hosts | SDK coordinator, ambient runtime, dropped fields or missing pair |
| `js-01` | Transport-only adapter, supported declarations and same-group watchdog cleanup | Unsupported workloads silently accepted (#447), helper survives watchdog (#450) |
| `mixed-01` | Explicitly locked mixed handlers | Implicit language/engine selection |
| `artifact-01` | 0008/0030 portable target receipt, signed final bytes, independent compressed/expanded budgets | Invented Node field, self-reported trust or changed payload |
| `install-01` | Offline relocation and concurrent interrupted extraction at platform floor | Wrong owner, link, corruption, full disk, cleanup in use or silent fallback |
| `backup-01` | Verified stopped cold backup, restore absent root with source fenced | Incomplete, foreign or live restore |
| `handoff-01` | Quiescent A→B→A with retained work, explicit reset and both readers checked | Empty queue masks incompatible retained retries (#417), stale resume (#420) |
| `cutover-01` | Fence old producers, partition destination keys, pin final slots and fresh isolated root | Unresolved work, duplicate trigger, shared history or automatic migration/default change |
| `service-01` | Independent systemd and launchd recovery, update, rollback and 48-hour proof per 0051 | Treat staged proof as service qualification |
| `guest-01` | Versioned inspect, takeover, drain, update and rollback on both guests | Assume Node guest verbs |
| `provider-01` | Explicitly authorized candidate-bound live acceptance and soak per advertised provider | Substitute synthetic checks or external controller for self-deployment |
| `mesh-01` | Separate distributed authority, placement and replacement proof (#136) | Infer failover from local clocks or extend Node coordination |

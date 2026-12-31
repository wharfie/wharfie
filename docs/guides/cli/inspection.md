# Inspect runs and output

[CLI and runtime reference](../cli-reference.md) · Node host

Inspection is read-only. Recovery is an explicit durable mutation to use only
after every prior runner has stopped; it does not load an app manifest, parse
current input, compile source, or dispatch user code. Cancellation is a
separate request. A manual run requires its already active foreground or
resident owner; a workflow run can instead route through a resident or acquire
short-lived local ownership for an activation that needs no physical delivery.
See [recovery and cancellation](recovery.md) or [effect reconciliation](effects.md)
before making a change.

From source:

```bash
wharfie ops list --dir ./path/to/app --limit 50 --json
wharfie ops list [--dir <app-dir>] [--limit <1..100>] [--cursor <opaque>] [--json]
wharfie ops logs --app-id <app-id> --run-id <run-id> --attempt-id <attempt-id> \
  --confirm-sensitive-output [--limit <1..100>] [--cursor <opaque>] [--json]
wharfie ops output --app-id <app-id> --run-id <run-id> \
  --confirm-sensitive-output [--json]
wharfie ops inspect --run-id <run-id>
```

The packaged executable exposes the same listing and inspection commands
directly under its reserved operator namespace:

```bash
<app> wharfie list --limit 50 --json
<app> wharfie list [--limit <1..100>] [--cursor <opaque>] [--json]
<app> wharfie logs --run-id <run-id> --attempt-id <attempt-id> \
  --confirm-sensitive-output [--limit <1..100>] [--cursor <opaque>] [--json]
<app> wharfie output --run-id <run-id> \
  --confirm-sensitive-output [--json]
<app> wharfie inspect --run-id <run-id>
```

Source `list` resolves app scope from the selected application directory; the
packaged form uses the immutable app identity embedded in the artifact. Both
list runs across that app's revisions in newest-first creation order. The
default page contains at most 50 rows; `--limit` accepts 1 through 100, and an
opaque `--cursor` continues only within the same app scope. Listing is read-only.
It does not create an absent control store, which is reported as an honest empty
page, and it verifies every directory row against the rebuilt run before
returning it.

With `--json`, `list` emits schema v1 with kind
`wharfie.execution-ledger.run-page`. Its authority is `none`: the page is
non-authoritative discovery data and cannot schedule, cancel, or otherwise
mutate a run. The document reports verified integrity and includes its `scope`,
redacted `items`, and a `nextCursor` that is either an opaque string or `null`.
Human and JSON listing omit payloads, evidence, fencing tokens, and filesystem
paths.

## Diagnose a physical attempt

`inspect` identifies every historical physical attempt without revealing its
fence. For an abandoned attempt, `inspect --json` can include an optional
`attempts[].diagnostic` in the v8 run view. For example:

```json
{
  "schemaVersion": 1,
  "category": "ready-timeout",
  "stage": "startup",
  "startFrame": "not-sent",
  "terminalFrame": "none",
  "elapsedMs": 60012
}
```

A resident starts the worker for a packaged workflow activity before it
claims the step. If the worker does not start within 60 seconds, the step stays
runnable, stderr gets a `[workflow]` line and the resident tries again. See
[ADR 0049](../../architecture/decisions/0049-worker-start-before-claim.md).
`ready-timeout` then covers loading the bundle, which has its own 60 seconds.
Manual activities have five seconds for both.

`startFrame` describes the host send, not handler execution. A bundle can run
initializers before `ready`, and `sent` does not establish receipt. Likewise,
`terminalFrame: "buffered"` or `"accepted"` does not establish a closed,
verified transcript. For example, `post-terminal-close-timeout` means the
wrapper did not finish in time. A normal handler exception with a verified
terminal is `FAILED`, not a transport failure.

`elapsedMs` measures time from sandbox preparation to the host observation.
When available, `exitClass` distinguishes `zero` from `nonzero`, and
`interruption: "resident-drain"` identifies an expired workflow shutdown
allowance. A recovered `STARTED` attempt reports unknown frames; older
transport failures without a specific observation report `transport-unknown`.
These diagnostics never authorize retry or reconciliation. Add `--timing` to
[separate queue, dispatch and execution time](../macos-upgrade.md#find-out-where-time-went).
Worker stdout and
stderr are drained privately; use the framed activity logger for retained logs.

If the wrapper closed and the host confirmed worker exit, an error removing
private scratch produces one `[worker:cleanup]` warning on the host's stderr.
The original transcript still goes through normal verification and ledger
fencing. The warning is separate from retained activity logs and `inspect`.
Removal has a five-second wait limit of its own and may finish later.

`worker-termination-failed` and `worker-termination-timeout` mean the host
could not confirm worker exit. If a different failure came first, the diagnostic
keeps its original category and adds `termination: "failed"` or `"timeout"`.
Runner close and worker exit each get 60 seconds after an uninterrupted
terminal, including a normal handler exception. A forced stop gets five
seconds per step, including when the handler cooperates with cancellation,
deadline expiry or drain expiry. A drain that expires after terminal
acceptance does not shorten these local waits. See
[ADR 0050](../../architecture/decisions/0050-finishing-attempts-on-a-busy-host.md).
If the exit is still unconfirmed, the local resident stops accepting work and
reports a failure to its supervisor. The local coordinator stays `ACTIVE`
even if the thread later exits. A native call may keep the process alive.
Stop the old process and its helpers, then use the inspected coordinator
takeover procedure before starting a replacement.
Takeover alone does not resolve an uncertain attempt.

For [supervised helpers](../application-structure.md#run-a-supervised-local-helper)
the host also requires confirmation that the helper's process group has
disappeared. A lost confirmation fences the local coordinator just like a
lost worker exit. `helper-launch-failed`, `helper-delivery-failed` and
`helper-termination-failed` distinguish transport failures from the exit
status of a program. After host death verify group exit and reacquire the
application's own write lock before an inspected handoff. A killed parent
alone does not exclude a writing descendant.

`native-program-failed` means a
[native activity](../native-activity-protocol.md) crashed, exited with a nonzero
status or did not finish after its terminal. `protocol-invalid` covers a
malformed reply. Neither shows whether the program did its work.

## Read sensitive logs and output

Pass the exact app/run/attempt IDs to source `logs`, or the run/attempt
IDs to the packaged command. Source log inspection does not load current app
source; the packaged command uses its embedded app identity. Both require
`--confirm-sensitive-output` before opening storage because messages and fields
are raw application-controlled data that may contain secrets.

Log pages are read-only, ascending, limited to 50 entries by default and 100
maximum, and frozen to the complete verified prefix seen by the first page.
Every continuation re-verifies the run, historical attempt, entire retained
hash chain, and every payload, while ignoring logs appended after that frozen
prefix. Start a fresh no-cursor read to observe later entries. JSON kind
`wharfie.execution-ledger.activity-log-page` declares authority `none`,
verified integrity, and disclosure
`application-sensitive-unredacted`. Human output renders messages and fields
as terminal-inert JSON, and serialized JSON escapes the same terminal controls
without changing its parsed raw values. Outside raw messages and fields—which
may themselves contain any secret or internal-looking value—neither form adds
Wharfie-owned fencing tokens, auxiliary keys, hashes, or payload references.
This is historical diagnostic inspection, not tailing, search, redaction, or
exactly-once display.

Use the separate `output` command to disclose one run's logical values.
Source mode takes the exact app ID without loading current source; packaged
mode binds its embedded app identity and can inspect an older revision of that
app. Both require `--confirm-sensitive-output` before packaged identity
resolution or storage access. The flag is disclosure consent, not
authentication or mutation authority. The read-only default does not create a
missing local store.

Schema-version 1 kind `wharfie.execution-ledger.run-output` declares authority
`none`, verified integrity, and disclosure
`application-sensitive-unredacted`. It contains exact app/revision/run scope,
polling `{runKind,status,version,lastSequence}`, the complete ordered workflow
`{stepId,stepIndex,value}` prefix, and a nullable logical terminal. Running and
blocked runs use `terminal: null`; a completed JSON `null` is instead
`terminal: {type: "completed", result: null}`. A completed workflow's
terminal result equals its final output. Terminal failures and cancellations
contain structured errors, with cancellation reporting the durable request
reason.

The whole document is reverified, bounded to 64 MiB, frozen, and rendered
terminal-safely before output. Missing, cross-application, corrupt, oversized,
or inconsistent state produces one fixed failure and no partial document.
Outside raw application-controlled values—which may themselves contain any
secret or internal-looking value—Wharfie adds no private framework metadata
such as payload references, evidence, fences, actors, physical attempt
identities, or storage paths. Poll by rerunning the command; v1 has no paging,
watch, tail, export, read receipt, atomic-display, or exactly-once display
claim. Ordinary `inspect` remains the redacted lifecycle view.

Packaged inspection, recovery, reconciliation, effect reconciliation,
cancellation, and signal delivery are also scoped to the embedded app identity.
They can operate an older revision of that same app, but reject another app's
run ID before output or mutation. With `--json`, the source and packaged forms
of `inspect` emit the same schema-v8 redacted run view, including
the safe manual/workflow trigger, activation-aware cursor, timer timing and
status, signal-wait status, signal-delivery outcome/rejection, and effect
identity/status/adapter-lifecycle rows. They do not expose requests,
destinations, receipts, evidence, values, signal payloads, paths, payload
references, digests, or fencing tokens. Dedicated signal-delivery lifecycle
rows also omit their actor field; event history retains safe actor metadata.
`recover` emits that view plus recovery action `settled-managed-effect-set` and
one sorted `managedEffects` result for the atomically settled active set;
`reconcile` wraps the view with its stable reconciliation ID and whether it was
newly applied. `cancel` instead emits a redacted schema-v1 cancellation result
containing the request ID, outcome, delivery state, and safe lifecycle statuses.
Without `--json`, these commands use compact human-readable tables and messages.

## What the history proves

The public run-history surface exposes the verified bounded V8 directory paired
with the V10 ledger only as read-only, non-authoritative discovery data. The
resident submits, claims, and executes exact-revision manual activities
serially and consumes exact manifest-bound workflow activity and timer
continuations created through public `start`; public `signal` consumes only the
current declared signal wait. Public `inspect`, confirmed `recover`, and
evidence-backed `reconcile` understand those workflow runs. Exact-attempt
historical log retrieval is available through `logs`, and explicitly confirmed
exact-run logical output retrieval is available through `output` while
`inspect` stays redacted. The same resident observes exact-revision schedules
and performs latest-only catch-up after a restart. Managed-effect workflow
successors remain unsupported. Use `admission status` for local schedules. Live log
tail, search, and redaction remain absent. The manual bounded
recovery and reconciliation paths have prior real subprocess and relocated-SEA
crash coverage across request, start, destination commit, payload publication,
ledger settlement, and response-delivery boundaries. The manual resident
dispatch and shutdown surface has a complete source, package, and moved-SEA
validation receipt, including exact-revision dispatch, graceful drain tests,
current-revision managed-effect recovery, and service crash/restart with Node
unavailable on `PATH`. Source-process and relocated-SEA matrices also prove
public workflow start, persisted timer restart, current-wait signal delivery,
recovery, reconciliation, offline cancellation, and active
persist-before-signal response-loss behavior. Wharfie remains a single-process
worker rather than a production workflow service. A disposable Ubuntu systemd
proof now covers abrupt reboot, pre-login automatic-start refusal, and
subsequent post-login explicit inspected recovery; multi-host coordination is
still intentionally absent.

# Rust resident: integration fixtures, JS/TS bridge and Linux comparison

The supported [Node-free Rust host](../../sdk/rust/resident) lives with the
[Rust SDK](../../docs/guides/rust-applications.md). See its
[operator guide](../../docs/guides/rust-operations.md) for services, writer
groups and recovery. The experiment here runs **JavaScript or TypeScript**
on that resident and compares the three runtime combinations.

Build one executable per application. Run a workflow or a single activity in
the foreground, or use a persistent worker to process a local SQLite queue.
Rust owns scheduling, timers, signals and recovery for two kinds of
application:

| Application              | Runs its CLI, mapper and activities in | Executable | Extracts           |
| ------------------------ | -------------------------------------- | ---------: | ------------------ |
| Rust                     | The same executable                    |     7.1 MB | Nothing            |
| JavaScript or TypeScript | Embedded Node                          |      43 MB | 119 MB Node binary |

The sizes are approximate for `steady-file` on arm64 macOS. Earlier benchmark
samples below predate the embedded calendar and TLS support. An activity is one short-lived
process. In a Rust application a small guard process runs beside it. A waiting
run needs no activity slot, child process, dedicated thread or open transaction.

## Run a Rust application without Node

Write the application with the
[Rust SDK](../../docs/guides/rust-applications.md), and depend on the resident
in this checkout too:

```toml
[dependencies]
wharfie-resident = { path = "/path/to/wharfie/sdk/rust/resident" }
```

Then end `main` with `wharfie_resident::run` instead of `App::run`:

```rust
fn main() -> ExitCode {
    wharfie_resident::run(app(), include_str!("wharfie.app.json"))
}
```

The `App` stays the same. The manifest is the `wharfie.app.json` described in
that guide, except that you may leave out `target` and every `entrypoint`,
because this program is both. It must declare exactly the activities that the
program registers. [`sdk/rust/apps/src/bin`](../../sdk/rust/apps/src/bin) has integration fixtures.
See [operate schedules and webhooks](../../docs/guides/rust-operations.md#operate-schedules-and-webhooks)
for trigger configuration and recovery.

Build on the platform that will run the program, with Rust and a C compiler for
SQLite. Node and npm aren't needed. From `experiments/rust-runtime`:

```sh
cargo build --locked --release --manifest-path ../../sdk/rust/Cargo.toml \
  --package resident-apps --bin fixture-steady-file --target-dir target/native
app="$PWD/target/native/release/fixture-steady-file"
"$app" README.md
```

That runs the ordinary CLI, which checks for 250 ms whether a file stays the
same. Now start the durable 60-second check, kill it and finish it in another
process:

```sh
export WHARFIE_DATA_ROOT="$(mktemp -d)"
file="$WHARFIE_DATA_ROOT/sample"
echo before > "$file"
"$app" wharfie run --name demo -- "$file" &
pid=$!
sleep 2
"$app" wharfie inspect --name demo

kill -KILL "$pid"
wait "$pid" || true
echo changed > "$file"
"$app" wharfie resume --name demo --takeover 1
```

`inspect` reports `WAITING` and the deadline as `dueAtUnixMs`. `resume` waits
for that same deadline and prints `"stable":false`: the baseline describes
`before`, although the second process never saw it.

See the [operator guide](../../docs/guides/rust-operations.md) for service
installation, health checks, upgrades, backups and writer recovery, and
the [SDK guide](../../docs/guides/rust-applications.md#write-application-state)
for managed writes from direct Rust activities.

The commands for [queues and signals](#queue-runs-and-deliver-a-signal),
[workers](#stop-or-replace-a-worker) and direct activities are the same for
both kinds of application. These things are particular to Rust applications:

- **An attempt runs the program again**, from the start of `main`: once for the
  activity and once for its guard. Only the activity gets
  [declared settings](../../docs/guides/rust-applications.md#declare-activity-settings).
  Apart from their roles, both environments are otherwise empty. The activity
  has a private directory that is removed afterwards. Whatever it prints goes to
  the resident's stderr. Everything in its process group ends with it, and the
  outcome counts only once all of that is gone.
- **An activity may take as long as it needs**, unless its step has a
  [`timeoutMs`](#limit-or-cancel-an-activity).
- **Work is claimed only once its processes are running.** `run`, `resume` and
  `worker` first rehearse an activity without calling any handler, and check
  that a guard ends one. They start nothing if `main` needs an environment variable or prints before `run`. A
  worker rehearses again if its file changes. After that, a launch that fails
  leaves its run `READY`, and so does a disk with less than 10 MiB free. A worker prints `activities paused` and tries again every
  five seconds. If the input can't be sent, for example because an earlier
  result makes it larger than 1 MiB, the run fails with `activity-not-started`.
- **The program is the revision.** The revision ID is a hash of the executable
  and its manifest. A copy under any name is the same revision. Any other bytes
  are a new one, even after stripping or signing. Keep the executable for recovery.
- **You can replace the file of a running worker.** On Linux the worker keeps
  using its own file. On macOS it pauses activities until the original program
  is back at that path. Put it there with `mv`, not `cp`, because macOS won't
  run a file that was overwritten in place.

### Limit or cancel an activity

Give a workflow step a `timeoutMs`, for example `60000`, to limit each attempt.
The time starts when the step is claimed, not while it waits for a slot.
`inspect` shows the end of it as `deadlineUnixMs`, and the handler can read it
from `ctx.invocation()`.

Cancel a whole run at any time, with or without a worker:

```sh
"$app" wharfie cancel --name NAME --request-id stop-1
```

- A run that is `READY` or waits for a timer or signal is `CANCELLED` at once.
- A running activity is told within about 100 ms. This works under `worker` and
  `run`, during a drain, after a takeover, and even after the resident was
  killed.
- A step that finishes first keeps its result, but no further step starts. If
  it was the last one, the run is `COMPLETED`.
- Repeat the command with the same ID after a lost response. Only the first
  request for a run counts. `changed` tells whether this call recorded it.

After a cancellation or its deadline a handler has 5 seconds to return.
`ctx.checkpoint()?` does that for you, so call it between bounded pieces of
work. The Node host allows only 250 ms, so don't rely on more. The SDK then
reports what happened. The run becomes `CANCELLED`, or `FAILED` with
`"terminalType":"deadline-exceeded"`.

A handler that ignores this is killed with everything in its process group. Its
run is `UNCERTAIN` and not `CANCELLED`, because nobody knows what it had already
done. The same happens if one of its processes can't be shown to have ended
within 60 seconds. A process that starts its own session escapes all of this.

A direct activity can be cancelled but has no `timeoutMs`. In JavaScript,
an already running handler receives cancellation only when the resident
refuses its next eligible managed write before starting it. The request throws.
The run becomes `CANCELLED` only with a matching terminal immediately after
that refusal. Earlier writes keep their verified results. A later log, expiry
of the adapter's 250 ms cooperative grace timer or loss of the report leaves
the attempt `UNCERTAIN` until reconciled. An activity that requests no further
write finishes or meets its 30-second limit, and then the run stops.

### Settle an activity that outlived its resident

Killing or interrupting the resident doesn't stop an activity that is running.
It writes to its own file in the data root, so that you can still find out how
it ended. From then on its guard enforces the `timeoutMs`, passes on a
cancellation, and ends whatever the activity leaves behind. Without a
`timeoutMs` the activity carries on until it is done, because stopping it would
destroy the only evidence of what it did. Use `cancel` if you don't want that.

After a takeover the run is `UNCERTAIN`, and `inspect` shows its `attemptId`.
Once the activity has ended, drain the worker and pass the transcript as
evidence. While any of its processes is left, this only reports
`the activity is still running`, unless the filesystem has no `flock`:

```sh
attempt_id=ID_FROM_INSPECT
"$app" wharfie reconcile --name NAME --reconciliation-id report-1 \
  --evidence-file "$WHARFIE_DATA_ROOT"/wharfie/attempts/"$attempt_id"-*.frames \
  --confirm-runner-stopped
```

The run then continues with its next step or ends, as if the resident had seen
the outcome. If it was cancelled, even after the takeover, it doesn't continue.
A transcript that is cut short, has been altered in a way that
breaks the protocol or belongs to another attempt is refused. It isn't synced
to disk, so a power failure can cut it short.

Without usable evidence a run stays `UNCERTAIN` and retains its writer group.
See [how to settle unknown outcomes](../../docs/guides/rust-operations.md#protect-writers-and-settle-unknown-outcomes).

Transcripts contain inputs, logs and results. The resident deletes each one
when its outcome is committed, and leaves the others for you to delete. If it is
killed, it can also leave `scratch-*` and `unclaimed-*` entries beside them, and
a `.wharfie-rehearsal-*` directory in the data root.
`WHARFIE_EVIDENCE_DIR` is only for JavaScript applications.

## Build and run a JavaScript application

The rest of this page describes applications whose code runs in Node, except
where it says otherwise.

Build on the target Unix host with the repository's pinned Node and npm, the
root `npm ci` dependencies, Rust 1.89+ and a C compiler for SQLite. Run these
commands from `experiments/rust-runtime`. The default app is
[steady-file](../../examples/steady-file). Set `WHARFIE_APP_DIR` at build time
to seal a different app. Cargo's target name stays `steady-file-rs`, so use a
separate target directory when keeping multiple builds. Use a fresh data root
for this version of the experiment.

This experimental JS/TS builder rejects `schedules`, `webhooks` and `mcp`.
The separate [Node-free Rust host supports MCP](../../docs/guides/rust-applications.md#serve-local-mcp-tools)
with the `mcp` Cargo feature.

The builder rejects any activity declaring `externalPackages`, even if no
workflow references it. It also rejects workflow steps with `timeoutMs`
and activities with `uncertainty` policies.
The resident's 30-second child watchdog cannot
enforce a durable workflow deadline, and coordinator fencing does not
exclude other writers in the same writer group.

```sh
cargo build --locked --release --features bundled-node
hello="$PWD/../../examples/hello-world/showcase/resumable-hello/app"
WHARFIE_APP_DIR="$hello" cargo build --locked --release --features bundled-node --target-dir target/hello
cp target/hello/release/steady-file-rs target/release/resumable-hello

export WHARFIE_DATA_ROOT="$(mktemp -d)"
target/release/resumable-hello Ada
target/release/resumable-hello wharfie run --name greet -- Ada
target/release/resumable-hello wharfie run --name greet --workflow hello-after-delay --input '{"name":"Ada"}'
```

The first command prints `Hello, Ada!`. Ordinary commands accept a function
or a Commander-style `parseAsync` export. The app sees its own arguments and
inherits the calling environment except for `NODE_OPTIONS` and `NODE_PATH`.
The second command runs the existing
[resumable-hello](../../examples/hello-world/showcase/resumable-hello)
workflow with its 15-second timer. The third replays that same result.
`--` passes all following arguments to the declared durable CLI mapper as a
frozen array. Mapper diagnostics go to stderr. Durable children run with a
cleared environment.
`--workflow ID --input JSON` selects a declared workflow directly, including
on apps without a durable CLI. A run name is scoped to the app. Changing the
workflow, revision or input under an existing name is a conflict.

Inputs, workflow literals, signal payloads, managed values, log fields,
results and errors are limited to 64 levels of nesting. This leaves space for
the surrounding protocol and ledger records. If a handler exceeds this limit,
the run can remain `UNCERTAIN` even if earlier writes completed. An over-limit
transcript cannot resolve it. For `--input` and `--payload`, negative zero and
integers outside the JavaScript safe range (±9,007,199,254,740,991) are
rejected before admission.
Use JSON strings for larger identifiers. `1` and `1.0` are the same input.

## Queue runs and deliver a signal

The existing [workflow-crash fixture](../../test/fixtures/apps/workflow-crash)
records each physical activity entry in a file. Its `timer-signal-chain` runs
one activity, waits 1.5 seconds, waits for `continue`, then passes that signal's
payload to the last activity.

```sh
fixture="$PWD/../../test/fixtures/apps/workflow-crash"
WHARFIE_APP_DIR="$fixture" cargo build --locked --release --features bundled-node --target-dir target/fixture
cp target/fixture/release/steady-file-rs target/release/workflow-crash
app="$PWD/target/release/workflow-crash"
export WHARFIE_DATA_ROOT="$(mktemp -d)"
marker="$WHARFIE_DATA_ROOT/entries"

"$app" wharfie start --name gate --workflow timer-signal-chain --input "{\"markerPath\":\"$marker\"}"
"$app" wharfie worker --concurrency 1 &
pid=$!
"$app" wharfie inspect --name gate
```

`start` returns the stored run summary immediately after workflow admission.
It accepts `--` or `--workflow`. A worker can start before or after admission.
Once `inspect` reports `SIGNAL_WAITING`, queue a second workflow:

```sh
"$app" wharfie start --name other --workflow crash-chain --input "{\"markerPath\":\"$marker-other\"}"
"$app" wharfie worker-status
"$app" wharfie output --name other
```

The second run can finish with the single slot while `gate` waits. `output`
returns a nonzero exit code until the run completes successfully. Now release
`gate`:

```sh
"$app" wharfie signal --name gate --signal continue --delivery-id decision-1 \
  --payload "{\"markerPath\":\"$marker\",\"stepIndex\":7}"
"$app" wharfie output --name gate
```

Once complete, `output.stepIndex` is `8`. The marker contains `enter:0` and
`enter:7` once each. Repeating the signal command returns the original decision
with `reused: true`. A delivery ID is unique across the app; changing the run,
signal or payload under that ID is a conflict. Early, unexpected and late
signals return a retained rejection and exit nonzero. An early delivery is
never buffered: use a new ID once the run is waiting. Signal payloads are
limited to 64 KiB of encoded JSON.

### Stop or replace a worker

`worker-status` reports the persisted authority mode, epoch and counts of
ready runs, started attempts, timers and signal waits. It is not a heartbeat.
For a clean stop, use the reported epoch (`1` for the worker above):

```sh
"$app" wharfie worker-stop --epoch 1
wait "$pid"
```

Ctrl-C or `SIGTERM` also asks `wharfie worker` to drain. A second signal
forces it to exit.

`DRAINING` stops new dispatches, waits for active attempts to settle, then
releases the store as `IDLE`. Start `wharfie worker` normally to pick up the
remaining queue. After a crash the mode remains `RUNNING` or `DRAINING`.
Inspect `worker-status`, then use `wharfie worker --takeover EPOCH` with the
observed epoch. This fences the old coordinator even if it is still alive.
Any uncommitted `STARTED` attempts become `UNCERTAIN` in the same transaction
as takeover. A live worker that loses authority still supervises its children
until they exit or are stopped, then exits without committing their results. Other ready runs, deadlines and signal waits survive. A signal can
be delivered with the worker offline.

Each queued Node attempt runs in its own process group. If the worker dies
while the attempt is running, for example on a second Ctrl-C or `SIGHUP`,
the attempt's watchdog kills the attempt and any helpers still in that group.
Helpers that start a separate session or leave the group are outside its
reach. After takeover, the run can remain `UNCERTAIN` without a complete
transcript for reconciliation.

### Kill and resume a file check

`run` owns an otherwise idle app store until it finishes. Use `resume` for
this foreground mode and `worker --takeover` for the queue.

```sh
bin="$PWD/target/release/steady-file-rs"
export WHARFIE_DATA_ROOT="$(mktemp -d)"
file="$WHARFIE_DATA_ROOT/sample"
echo before > "$file"

"$bin" "$file"                              # ordinary 250 ms CLI
"$bin" wharfie run --name demo -- "$file" & # durable 60 s workflow
pid=$!
"$bin" wharfie inspect --name demo
```

Run `inspect` again until it reports `WAITING`. Note `epoch` and `dueAtUnixMs`.
Then, before the deadline:

```sh
kill -KILL "$pid"
wait "$pid" || true
echo changed > "$file"
"$bin" wharfie resume --name demo --takeover 1
```

Use the inspected epoch (`1` in a fresh store). Resume waits out the **original**
deadline and returns `COMPLETED` with `output.stable: false`. The baseline
describes `before`, even though the new process has only seen `changed`.
`run` and `resume` print results or handler errors. `inspect` shows identities,
status, the active step and counts. It omits inputs, results, log contents and
error details.

## Direct activities and managed writes

Use `run --activity` for a foreground activity or `submit --activity` to queue
one. Both use the existing JS/TS handler and `runtime.effects.request` API.
Only **direct activities** have a managed effect host. A workflow step calling
the same handler still gets `effect-handler-unavailable`, as in Wharfie's
[linear workflow contract](../../docs/architecture/decisions/0019-persisted-linear-workflow-continuations.md).

The [TypeScript fixture](tests/typed-app/handlers.ts) requests a put for each
entry and appends one line to `visits` per physical invocation. Run it in a
fresh directory:

```sh
WHARFIE_APP_DIR="$PWD/tests/typed-app" cargo build --locked --release --features bundled-node --target-dir target/typed
app="$PWD/target/typed/release/steady-file-rs"
export WHARFIE_DATA_ROOT="$(mktemp -d)"
export WHARFIE_EVIDENCE_DIR="$WHARFIE_DATA_ROOT/evidence"
mkdir -m 700 "$WHARFIE_EVIDENCE_DIR"
(
  cd "$WHARFIE_DATA_ROOT"
  input='[{"key":"order-7","value":"first"},{"key":"order-7","value":"second"}]'
  "$app" wharfie run --name save-one --activity save --input "$input"
  "$app" wharfie run --name save-one --activity save --input "$input"
  "$app" wharfie submit --name save-two --activity save --input "$input"
)
(cd "$WHARFIE_DATA_ROOT" && exec "$app" wharfie worker --concurrency 2) &
pid=$!
"$app" wharfie output --name save-two
```

Both foreground calls print `output: [true, false]`. The second replays the
first result. Repeat `output` until `save-two` reports `[false, false]`.
Only the first put inserted a value. Stop the worker with `worker-stop` using
the epoch from `worker-status` (`2` in this example), then `wait "$pid"`.

The catalog contains only `application-state` / `put-if-absent`, with exact
`{key, value}` input (256 KiB maximum, key 1–512 UTF-8 bytes) and requested
properties `["idempotent","transactional"]`. Each direct attempt can issue
up to 16 distinct effect IDs. Await each request before issuing the next.
The bridge serializes exchanges; at most one write per attempt can be
unresolved. There is no queued effect delivery or automatic redelivery.

A catalog rejection or 17th request immediately followed by its matching
protocol failure ends the activity as `FAILED`. Earlier committed writes
stand. This exception cannot substitute for a missing reply to an eligible
write. An ambiguous transcript, including overlapping requests around a
rejection, can leave the activity `UNCERTAIN`.

1. Rust checks the active attempt, fence, preceding logs, request and Wharfie
   destination ID. It commits `STARTED` for the effect with the exact request
   and the identity of a separate `wharfie/state-<id>.sqlite3` database.
2. Rust rechecks authority and event sequence under the control writer lock.
   The destination commits the immutable value, if absent, and a permanent
   receipt in its **own** transaction. An existing key is a successful
   `inserted: false` decision with its own receipt.
3. The control ledger commits the verified decision before the handler gets
   its `effect-result`. Neither the control database nor the destination uses
   production application state or LMDB.

## Recover an uncertain attempt

After a crash, use `resume --takeover` for the foreground or `worker --takeover`
for the queue as above. Recovery checks an outstanding effect **read-only**.
A verified receipt makes that effect `COMPLETED` in the same control transaction
that marks the interrupted activity `UNCERTAIN`. Missing or unverifiable proof
leaves the effect `UNCERTAIN` too. `inspect` shows the effect IDs and statuses.
Neither finding establishes what arbitrary handler code did after the call.

For a new reconciliation, confirm the old runner has stopped and drain the
replacement worker to `IDLE`. Choose the command based on the evidence:

```sh
# Only for an UNCERTAIN effect; does not complete the activity.
"$app" wharfie reconcile-effect --name save-one --effect-id put-0 \
  --reconciliation-id check-put-0 --confirm-runner-stopped

# Only for an UNCERTAIN activity, direct or in a workflow.
"$app" wharfie reconcile --name save-one --reconciliation-id report-1 \
  --evidence-file "$WHARFIE_EVIDENCE_DIR/$attempt_id.json" --confirm-runner-stopped
```

- `reconcile-effect` verifies a late receipt or permanently closes the
  destination ID as `NOT_APPLIED` without writing a business value. It refuses
  a missing or substituted store, damaged receipt or contradictory value.
  `NOT_APPLIED` is distinct from a successful `inserted: false`.
- `reconcile` requires a complete, trusted Activity Protocol transcript.
  To capture one, set `WHARFIE_EVIDENCE_DIR` to an existing private directory.
  `run`, `resume` and `worker` resolve and probe it before taking ownership.
  Configure the worker itself for queued runs.
- Before reporting its terminal, the Node adapter checks the directory's
  device and inode, writes and syncs a private staging file, then hard-links
  it to `<attemptId>.json` (mode `0600`). This publishes only complete files
  and never replaces earlier evidence. Use a local filesystem with hard-link
  support. A crash can leave a `.tmp` file; do not use it as evidence.
- If archiving fails after dispatch, the adapter still reports the outcome
  and tries to warn on stderr. There may be no usable transcript. Use the
  `attemptId` from `inspect`. Files contain inputs, logs, results and fences;
  the local operator is responsible for their provenance.
- The transcript must match the original start, including its per-attempt
  nonce and epoch, ordered frames, every managed request and verified reply,
  terminal and validator snapshot. A `completed` report advances the output
  and publishes the next activity, timer or signal wait atomically. Restart
  the worker to process queued successors. `failed` and `protocol-failed`
  end the run without a successor. A JavaScript `cancelled` report requires
  the refused request, the resident's `cancel` reply and the matching terminal.
  The original interruption stays in history.
  Without sufficient evidence the activity stays blocked.

Reuse the same reconciliation ID and inputs after a lost response. The
receipt returns `changed: false` and the current redacted run summary.
Repurposing the ID within that run is a conflict.

## Execution and storage

- `build.rs` invokes `prepare.mjs` to seal the app with Wharfie's revision
  compiler. The revision includes a digest of the compiled worker and its
  bundled dependencies before revision and plan IDs are injected. The
  bundle resolves CLI and activity module paths and export names
  from the manifest. It supports linear plans of up to 64 activity, timer or
  signal steps with workflow input, literal and prior step bindings. A fired
  timer's output is `{scheduledAt, dueAt, firedAt}` in Unix milliseconds.
  An accepted signal's output is the delivered JSON value.
- `worker.mjs` uses Wharfie's identity, input and Activity Protocol v1
  validators. Rust sends a `start`, checks component sequences and effect
  exchanges, and accepts one terminal. Results can be any bounded JSON value.
  Direct attempts use a length-prefixed Unix socket pair for in-flight requests
  and replies. The protocol reserves stdout, but handlers may inspect it, for
  example to look for a terminal. The start and subsequent transcript
  are each limited to 1 MiB, with at most 512 frames including the start,
  a 5 MiB evidence file limit and a 30-second child deadline.
- [The scheduler](../../sdk/rust/resident/src/scheduler.rs) runs one coordinator with 1–32 activity slots (default 2).
  Each turn can fire one due timer and claim one ready activity. Timers
  still fire at capacity, and ready successors go to the back of the queue.
  It polls SQLite at most 200 ms apart while idle. Only physical attempts
  use worker threads.
- [The ledger](../../sdk/rust/resident/src/ledger.rs) stores bound requests, events, authority, an indexed pending
  queue and delivery receipts in `$WHARFIE_DATA_ROOT/wharfie/app-<id>.sqlite3`.
  A `BEGIN IMMEDIATE` transaction guards each claim or mutation. `STARTED`
  commits before an activity gets its input. Completion checks both the epoch and the run's event
  sequence. An old activity may finish after takeover but its coordinator
  cannot commit the outcome.
- The `cancellations` table holds the first request for each run. Every change
  that leaves a run idle checks it in the same transaction, and ends the run
  instead of publishing its next step. An activity's supervisor reads it
  without any authority over the store, so fencing can't hide a request.
- `resident/src/native/watch.rs` decides when to interrupt and to kill an
  activity, for the resident and for its guard alike. The guard,
  `resident/src/native/guard.rs`, belongs to the activity's process group and
  kills it from inside, so no process signals a group ID that may be stale.
- A result, successor wait and updated queue entry commit together. Signal
  acceptance also commits its receipt in that transaction. Replay folds the
  events with the live transition checks and verifies the pending entry.
  The worker never automatically retries an uncertain attempt.
- `worker-status`, `inspect` and `output` allow SQLite to roll back an
  interrupted transaction before querying an existing store. Live writes
  likewise allow rollback in the bound destination. Neither path recreates
  a missing bound database.

`resident` is a library, and both kinds of application use the same ledger,
scheduler and operator commands. A `Host` supplies the rest: `src/worker.rs`
starts Node, and [the Rust host](../../sdk/rust/resident/src/native.rs) starts the program itself. The latter
derives the same run, plan, step and attempt IDs as Wharfie's JavaScript.

Keep the original binary for recovery. Schema v4 binds each app database to
one revision and refuses older app stores and the original
`rust-demo/control.sqlite3` layout.

### Node image reuse

`bundled-node` embeds a gzip-compressed copy of the pinned Node executable.
By default `src/node_image.rs` installs it once per image digest in the private
`$WHARFIE_DATA_ROOT/rust-demo` directory, which must permit execution.
Concurrent cold installs serialize under a file lock. The installer verifies
the staged bytes before an atomic rename. Each launch checks ownership,
permissions, size and SHA-256; a corrupt regular image is replaced and links
are rejected. Starts that find an intact image take no lock.

To keep one extracted image across **independent data roots**, give trusted
apps running as the same Unix user a dedicated cache. For example, with the
two binaries from [Build and run](#build-and-run-a-javascript-application):

```sh
host="$(mktemp -d)"
mkdir -m 700 "$host/cache" "$host/a" "$host/b"
export WHARFIE_RUST_NODE_CACHE="$(cd "$host/cache" && pwd -P)"
WHARFIE_DATA_ROOT="$host/a" target/release/resumable-hello Ada
echo before > "$host/sample"
WHARFIE_DATA_ROOT="$host/b" target/release/steady-file-rs "$host/sample"
du -k "$WHARFIE_RUST_NODE_CACHE"/rust-demo/node-*
unset WHARFIE_RUST_NODE_CACHE
```

Set that same variable on workers and submitters. Use an existing, user-owned
`0700` directory on a local executable filesystem. Its absolute path must
have no symlinks or `..`; ancestors must be owned by root or this user and
not writable by other users except for sticky directories such as `/tmp`.
Use ordinary Unix permissions without additional ACL grants. Invalid
configuration fails closed, including before worker acquisition. The cache
is trusted against concurrent changes by the same user. Avoid locations that
a cleaner such as `systemd-tmpfiles` may empty.

Before every claim the resident checks that the image is present, private and
executable, and reinstalls a missing one. If it cannot, `worker` prints
`activities paused` once, leaves activities `READY` and checks again every
five seconds; timers, signals and draining continue. `run` and `resume` exit
with the activity still `READY`, to be continued with `resume --takeover`. A
launch that fails **after** the claim still becomes `UNCERTAIN`.

The cache contains only `rust-demo/node-<sha256>`, a lock and possibly
interrupted staging bytes; data roots still hold all ledgers and
destinations. A different image digest costs another file. Stop all consumers
before manually removing an unused cache. No automatic eviction or migration.

For N roots on one digest this saves N−1 extracted images (113.6 MiB each
on the measured Mac). Each app still ships its own compressed image and
hashes the full executable on launch. Without either setting the ordinary
CLI uses a temporary image. Without the Cargo feature a development build
uses the builder's absolute Node path.

## Verify

The [Linux CI job](../../.github/workflows/ci.yml) uses Rust 1.100.1 and runs
everything below. Run the Rust fixtures from `sdk/rust` with their default
features, separately from SDK-wide `--workspace --exclude resident-apps`
checks. Only the last command needs Node:

```sh
cargo test --locked --release --package wharfie-resident
cargo test --locked --release --package resident-apps -- --include-ignored
cargo build --locked --package resident-apps
node --test --test-timeout=60000 apps/identity.test.mjs
```

They kill residents during activities, timers and signal waits, take over from
a live one, replace a running program, and offer foreign and damaged
transcripts as evidence. They let deadlines pass and cancel runs in every state,
with handlers that answer and handlers that don't, and check that no process is
left, also once the resident is gone. The last command checks every derived ID and a real
transcript against the code that Wharfie itself uses.

For JavaScript applications, return to `experiments/rust-runtime`. Use a
separate Cargo target directory: both this bridge and the SDK example build
`steady-file-rs`. The selected app determines which integration tests Cargo compiles:

```sh
node --test bridge.test.mjs
cargo test --locked
WHARFIE_APP_DIR="$PWD/tests/typed-app" cargo test --locked --release --features bundled-node --test named --test daemon -- --test-threads 2
WHARFIE_APP_DIR="$PWD/../../test/fixtures/apps/workflow-crash" cargo test --locked --release --features bundled-node --test daemon -- --test-threads 2
cargo test --locked --release --features bundled-node -- --include-ignored --nocapture
hello="$PWD/../../examples/hello-world/showcase/resumable-hello/app"
WHARFIE_APP_DIR="$hello" cargo test --locked --release --features bundled-node --target-dir target/hello --test crash -- --ignored --nocapture
```

The bridge tests exercise a noisy durable mapper and verify the build refusals
above. The bundled cache test races two independent roots using the same run
name and different inputs. It checks inode reuse, no per-app copy and no
worker claim on an unsafe cache. Another breaks the cache under a live worker
and checks that queued work waits for the repair. The TypeScript tests cover
CLI arguments, unsafe inputs, nested handler values, archive failures, full
slots, draining, live takeover, SQLite rollback journals, concurrent puts,
writes requested after a cancellation, handlers that open standard streams,
error messages cut to their limit, rejected effects, duplicate effect IDs and
lost terminal reports.
SQLite locks hold the worker on either side of a real destination commit
for `SIGKILL`. Tests also remove or damage destination proof, interrupt
finalization and substitute another store's transcript. The `workflow-crash`
tests kill workers during timer and signal
waits, race deliveries and reconciliations, interrupt successor publication
and check physical entry counts.

The opt-in foreground crash test runs each packaged example with no Node
on `PATH`, kills it during the actual timer, takes over and replays. It checks
that the timer and deadline survive, the installed Node image is unchanged
and there are no children while waiting. `steady-file` compares the retained
baseline to changed bytes, then replays after deletion. `resumable-hello`
retains both log entries and the final greeting.

<a id="paired-linux-proof"></a>

### Compare the runtimes on Linux

`compare.py` runs the same workflows on three runtimes:

| Name     | Coordinator | Activities |
| -------- | ----------- | ---------- |
| `sea`    | Node        | Node       |
| `rust`   | Rust        | Node       |
| `native` | Rust        | Rust       |

Run from this directory after the root `npm ci`. Use Linux x64 glibc, the
repo's exact Node/npm pins, Rust 1.100.1, Python 3.10+, and a local filesystem
that permits execution. The short run is also useful on arm64 macOS:

```sh
mkdir -p target
python3 -B compare.py > target/runtimes.jsonl
```

For peak memory use a unified cgroup v2 host with `memory.peak`, readable
`/proc/<pid>/smaps_rollup` and a systemd 254+ user manager with memory
delegation. Use a quiet host for the full run of five trials. For the shorter
CI-sized sample omit `--full`:

```sh
systemd-run --user --quiet --pipe --wait --collect \
  --working-directory="$PWD" --setenv="PATH=$PATH" \
  --setenv=RUSTUP_TOOLCHAIN=1.100.1 \
  -p Delegate=yes -p DelegateSubgroup=wharfie-controller \
  python3 -B compare.py --cgroup --full > target/runtimes.jsonl
```

The `rust-runtime` Linux CI job delegates a transient unit to the runner
user and retains **one** short trial as `rust-runtime-comparison`. A complete
file ends with `rustOverSeaMinMedianMax`, `nativeOverSeaMinMedianMax` and
`nativeOverRustMinMedianMax`. The short sample uses three serial and three
queued workflows; it checks the harness, not a performance threshold.

`paired.py` copies each JavaScript source once under the checkout's package
scope and builds it with `wharfie app package` for the host and `cargo build
--locked --release --features bundled-node` in an isolated target directory.
It builds the `native` counterparts from [the SDK fixtures](../../sdk/rust/apps/src/bin)
in a separate target directory with the same release profile, and that build
fails if anything runs Node. Runs use
fresh private roots, an empty command path, synthetic inputs and absolute
markers. The harness uses each binary's public CLI, including explicit SEA
output confirmation. It kills only the resident it started and reaps it before
using the inspected authority (SEA takeover-and-release; Rust epoch takeover).

- `resumable-hello` (not `native`) and `steady-file`: kill in the real timer
  wait, verify the retained deadline and first completion, then check the
  greeting and the hashes of both the old and changed bytes.
- `workflow-crash`: kill in `continue`, verify the same wait, discard the
  accepted response, replay, refuse a changed payload and replay early,
  unexpected and late rejections. Check the final result and both physical
  entry markers. The SEA conflict diagnostic is generic.
- `typed-app` (not `native`): run direct `save` with two puts for the same key.
  Replay the response and submit fresh work; check `[true,false]`,
  `[true,false]`, `[false,false]` and exactly two handler entries. The **crash** boundaries
  around destination commit are separate proofs, not a paired typed SEA test:
  run the bundled `typed-app` daemon suite above and, from the checkout root,
  `npm test -- --runInBand test/recovery/managed-effect-crash-subprocess.test.js`.
  The Node suite uses its own fixture. See also `npm run verify:package:sea`.

`compare.py --cgroup --full` rotates which runtime goes first across five
trials. It reports revisions, binary sizes, raw samples and the min, median and
max ratios of each pair of runtimes within a trial. Each resident executes one
activity at a time. All use the same `fixed` workflow, which returns a literal,
and `{}` input.

| Phase    | Measurement                                                                                                                                                                       |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| cold     | First `start` in an empty root/cache through observed completion, including resident startup. No host page-cache flush.                                                           |
| warm     | Admit 32 `approval` waits, start a resident, complete one priming activity and sample idle PSS and anonymous PSS. Submit 100 serially; retain every latency and nearest-rank p95. |
| batch    | Admit 100 with the resident stopped; separately time startup through last completion and queue check. Verify all terminals outside the timing window.                             |
| recovery | Separate workflow-crash app; time from kill through inspected replacement, signal delivery, replay and observed completion.                                                       |

Latency includes CLI startup and inspection (100 ms between incomplete
polls). It is operator-observed latency, not handler time. A fresh cgroup per
phase charges packaged clients, worker, short-lived children and shutdown;
CPU and peak cover the whole phase,
including setup and checks inside it, not just the timed interval. The Python
controller and builds stay outside. Without `--cgroup`, CPU is from waited
children and peak is omitted. macOS reports sampled RSS instead of PSS.

**`peakBytes` is not a total footprint.** Linux charges a cached page to the
cgroup that touched it first. Executables already cached by the build or by
an earlier phase cost a trial nothing. The `cold` phase of `rust` is charged for
the Node image it extracts; its later phases, which map and hash that image, are
not. The other two extract nothing, and their executables are normally cached
before `cold`. So `cold` overstates `rust` relative to both, and the later peaks
mostly compare anonymous memory, kernel memory and new files. `chargedFileBytesAtEnd` reports the file cache
still charged to each phase. Idle `pssKiB` does include mapped executables,
but only for the resident, with no activity running.

`oneApp` counts the typed executable, store and temporary/cache files after
the batch; `twoApps` adds the signal app and its state. Totals are logical
bytes; stores and cache also report allocated blocks in bytes. The `rust` run
checks that the second binary reuses the original inode without rewriting
or extracting a private copy. The `native` run checks that nothing executable
was written at all. These figures exclude build products, fixture
markers, directory metadata and filesystem deduplication. Compare both
installed cost and idle usage before drawing conclusions. This experiment
does not select a new default runtime.

### Linux results

Five full trials ran on 2026-12-26 on one GitHub-hosted `ubuntu-26.04` x64
runner with 4 vCPUs, at commit `43f0b944`. These are the medians. Every trial
was within 10% of them:

|                                       |    `sea` |   `rust` | `native` |
| ------------------------------------- | -------: | -------: | -------: |
| Idle PSS with 32 waiting runs         |  188 MiB |  3.7 MiB |  3.7 MiB |
| Anonymous part of that                |  103 MiB |  0.4 MiB |  0.4 MiB |
| First run in an empty data root       | 1,519 ms |   825 ms |   138 ms |
| One run at a time, p95                |   711 ms |   558 ms |   340 ms |
| Admit 100 runs                        |   38.4 s |   12.4 s |    0.5 s |
| Drain those 100 runs                  |   14.9 s |   15.4 s |    5.2 s |
| Kill a resident, recover and complete | 3,337 ms |   454 ms |   359 ms |
| CPU time of the warm phase            |  104.9 s |   24.5 s |    2.1 s |
| Peak memory of the warm phase         |  289 MiB | 13.1 MiB |  2.2 MiB |
| Installed size with one app           | 154.6 MB | 171.2 MB |   4.0 MB |
| Installed size with two apps          | 297.4 MB | 219.8 MB |   7.8 MB |

Against `sea`, both Rust residents meet the memory and latency limits that the
[roadmap](../../ROADMAP.md#in-parallel-measure-the-rust-resident) proposes. It
also names what has to be proven before the default could change.

**The `native` latencies mostly measure waiting.** The resident looks for
finished activities every 50 ms and for new runs every 200 ms, and the harness
inspects every 100 ms. Draining takes 52 ms for each run, although a run costs
only about 9 ms of CPU time from admission to inspection. `rust` still starts
Node for every activity and drains no faster than `sea`.

The runner is a shared virtual machine. Repeat this on your own hardware before
you rely on small differences.

### Local results

In a two-root arm64 macOS probe with the bundled `typed-app` and `steady-file`
release executables, starting `approval` and the file workflow left two
separate app SQLite files (98,304 bytes combined) and one 119,127,632-byte
Node image. The inode and modification time matched across starts. Including
both executables the logical total was 205,160,464 bytes. This is a disk
check at admission, not a Linux memory measurement.

Running the short workload on each runtime on the same arm64 Mac gave these
samples. The first `rust` installation was **larger** than `sea`; its second app
reused the Node image. The host was also busy with other builds, so these are
smoke checks only. No Linux peak or latency conclusion follows from them.

| Runtime  | One app (bytes) | Two apps (bytes) | 32 waits (RSS KiB) |
| -------- | --------------: | ---------------: | -----------------: |
| `sea`    |     134,979,762 |      268,952,719 |             98,752 |
| `rust`   |     162,340,896 |      205,533,680 |              4,048 |
| `native` |       3,403,472 |        6,736,496 |              4,208 |

Earlier foreground and worker measurements of `rust`:

Bundled arm64 macOS release builds, Rust 1.100.1 and Node 24.13.1.
Each v4 example executable measured 40.98 MiB. RSS is a `ps` sample while idle,
not peak memory while executing an activity.

| Scenario                                 |   Waiting | After takeover |
| ---------------------------------------- | --------: | -------------: |
| Foreground `steady-file`, cold cache     | 41.73 MiB |       3.42 MiB |
| Foreground `resumable-hello`, cold cache | 41.78 MiB |       3.44 MiB |
| Worker, 32 signal waits, warm cache      |  3.88 MiB |       3.30 MiB |

In the worker measurement, 32 `approval` runs waited while a separate
`elapsed` workflow completed. No child processes were present at either
sample. After `SIGKILL` and takeover, all 32 deliveries matched the original
wait IDs and returned their respective outputs.

## Scope

The JS/TS bridge experiment uses one coordinator per app per data root.
The resident's SQLite databases and receipts are separate from Node-hosted
ledgers, application state and LMDB snapshots. The bridge does not model the
full Node builder, external activity packages or distributed failover.

# Wharfie Rust resident experiment

Build one executable per authored app. Run a workflow or a single activity in
the foreground or use a persistent Rust worker to process a local SQLite queue.
Rust owns scheduling, timers, signals, managed writes and recovery. Node runs the
application's CLI, input mapper and individual JS/TS activities. A waiting run
needs no activity slot, Node child, dedicated thread or open transaction.

## Build and run

Build on the target Unix host with the repository's pinned Node and npm, the
root `npm ci` dependencies, Rust 1.89+ and a C compiler for SQLite. Run these
commands from `experiments/rust-runtime`. The default app is
[steady-file](../../examples/steady-file). Set `WHARFIE_APP_DIR` at build time
to seal a different app. Cargo's target name stays `steady-file-rs`, so use a
separate target directory when keeping multiple builds. Use a fresh data root
for this version of the experiment.

The builder rejects workflow steps with `timeoutMs` and activities with
`uncertainty` policies. The resident's 30-second child watchdog cannot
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

`DRAINING` stops new dispatches, waits for active attempts to settle, then
releases the store as `IDLE`. Start `wharfie worker` normally to pick up the
remaining queue. After a crash the mode remains `RUNNING` or `DRAINING`.
Inspect `worker-status`, then use `wharfie worker --takeover EPOCH` with the
observed epoch. This fences the old coordinator even if it is still alive.
Any uncommitted `STARTED` attempts become `UNCERTAIN` in the same transaction
as takeover. A live worker that loses authority still supervises its children
until they exit or reach their deadline, then exits without committing their
results. Other ready runs, deadlines and signal waits survive. A signal can
be delivered with the worker offline.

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
   and the identity of a separate `rust-demo/state-<id>.sqlite3` database.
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
  end the run without a successor. The original interruption stays in history.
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
  and replies. The protocol reserves stdout. The start and subsequent transcript
  are each limited to 1 MiB, with at most 512 frames including the start,
  a 5 MiB evidence file limit and a 30-second child deadline.
- `src/scheduler.rs` runs one coordinator with 1–32 activity slots (default 2).
  Each turn can fire one due timer and claim one ready activity. Timers
  still fire at capacity, and ready successors go to the back of the queue.
  It polls SQLite at most 200 ms apart while idle. Only physical attempts
  use worker threads.
- `src/ledger.rs` stores bound requests, events, authority, an indexed pending
  queue and delivery receipts in `$WHARFIE_DATA_ROOT/rust-demo/app-<id>.sqlite3`.
  A `BEGIN IMMEDIATE` transaction guards each claim or mutation. `STARTED`
  commits before launch. Completion checks both the epoch and the run's event
  sequence. An old activity may finish after takeover but its coordinator
  cannot commit the outcome.
- A result, successor wait and updated queue entry commit together. Signal
  acceptance also commits its receipt in that transaction. Replay folds the
  events with the live transition checks and verifies the pending entry.
  The worker never automatically retries an uncertain attempt.
- `worker-status`, `inspect` and `output` allow SQLite to roll back an
  interrupted transaction before querying an existing store. Live writes
  likewise allow rollback in the bound destination. Neither path recreates
  a missing bound database.

Keep the original binary for recovery. Schema v4 binds each app database to
one revision and refuses older app stores and the original
`rust-demo/control.sqlite3` layout.

### Node image reuse

`bundled-node` embeds a gzip-compressed copy of the pinned Node executable.
`src/node_image.rs` installs it once per image digest in the private
`$WHARFIE_DATA_ROOT/rust-demo` directory, which must permit execution.
Concurrent cold starts serialize under a file lock. The installer verifies
the staged bytes before an atomic rename. Each launch checks ownership,
permissions, size and SHA-256; a corrupt regular image is replaced and links
are rejected. Apps built with the same Node image share it across launches
and restarts. The cache occupies 113.6 MiB on the measured host.

The ordinary CLI uses a temporary image if no data root is set. Without the
Cargo feature the development build uses the builder's absolute Node path.

## Verify

The [Linux CI job](../../.github/workflows/ci.yml) uses Rust 1.100.1, checks
formatting, Clippy and the JS/TS bridge, and tests all four apps below.
The selected app determines which integration tests Cargo compiles.

```sh
node --test bridge.test.mjs
cargo test --locked
WHARFIE_APP_DIR="$PWD/tests/typed-app" cargo test --locked --test named --test daemon
WHARFIE_APP_DIR="$PWD/../../test/fixtures/apps/workflow-crash" cargo test --locked --test daemon
cargo test --locked --release --features bundled-node -- --include-ignored --nocapture
hello="$PWD/../../examples/hello-world/showcase/resumable-hello/app"
WHARFIE_APP_DIR="$hello" cargo test --locked --release --features bundled-node --target-dir target/hello --test crash -- --ignored --nocapture
```

The bridge tests exercise a noisy durable mapper and verify that builds reject
unsupported deadlines and writer policies. The TypeScript tests cover
CLI arguments, unsafe inputs, nested handler values, archive failures, full
slots, draining, live takeover, SQLite rollback journals, concurrent puts,
rejected effects, duplicate effect IDs and lost terminal reports.
SQLite locks hold the worker on either side of a real destination commit
for `SIGKILL`. Tests also remove or damage destination proof, interrupt
finalization and substitute another store's transcript. The `workflow-crash`
tests kill workers during timer and signal
waits, race deliveries and reconciliations, interrupt successor publication
and check physical entry counts. Add `--release --features bundled-node` to
either daemon test to exercise the embedded runtime.

The opt-in foreground crash test runs each packaged example with no Node
on `PATH`, kills it during the actual timer, takes over and replays. It checks
that the timer and deadline survive, the installed Node image is unchanged
and there are no children while waiting. `steady-file` compares the retained
baseline to changed bytes, then replays after deletion. `resumable-hello`
retains both log entries and the final greeting.

### Local results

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

This is a trusted local experiment with one coordinator per app per data
root. Its private control store is separate from Wharfie's production ledgers,
application state and LMDB snapshots. The experimental SQLite destination
has its own receipt format. Takeover is explicit. Workflow-managed effects,
other effect adapters, external activity packages, supervised helpers,
automatic retries, cancellation, recurring schedules, webhooks, service
management and distributed failover are outside this subset.

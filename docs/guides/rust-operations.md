# Operate a Node-free Rust application

Use the executable you [built with Cargo](rust-applications.md). Ordinary
arguments run your CLI. `wharfie` selects the embedded operator. Run commands
as the service user, with the same private, persistent `WHARFIE_DATA_ROOT` on
local storage. The examples use the `steady-file` application.

```sh
app="$PWD/target/release/steady-file"
export WHARFIE_DATA_ROOT="$HOME/.local/share/steady-file"
mkdir -p -m 700 "$WHARFIE_DATA_ROOT"
echo before > "$WHARFIE_DATA_ROOT/sample"
"$app" wharfie start --name check -- "$WHARFIE_DATA_ROOT/sample"
"$app" wharfie inspect --name check
```

If the app has a [default data root](rust/settings.md#set-defaults-for-your-app),
you can leave the variable unset. A nonempty value always wins.

The root holds SQLite databases, locks and private attempt transcripts under
`wharfie/`. A store that an earlier build created under `rust-demo/`
[stays there](rust/upgrade.md#stores-from-earlier-builds). Each app ID has its own queue.
Keep the exact executable, including signing
and stripping, with its data. A different filename is fine; different bytes
mean a different revision. The Node host uses a different store.

For specific tasks, see [settings and tools](rust/settings.md),
[schedules and webhooks](rust/triggers.md), [MCP](rust/mcp.md),
[health checks](rust/health.md) and [service upgrades](rust/upgrade.md).

### Stores from earlier builds

[Check store layout and rollback compatibility before switching](rust/upgrade.md#stores-from-earlier-builds).

## Choose how to run work

- `run --name NAME -- ARG...` owns the store in the foreground until the run
  stops. It needs an idle store with an empty queue. Use `--workflow ID --input
JSON` instead of `-- ARG...` to bypass the mapper, or `--activity ID --input
JSON` to invoke one activity.
  By default, `run` prints a JSON summary with the completed result under
  `output`. For scripts, put `--result-only` after `--name NAME` and before
  `--`, `--workflow` or `--activity`. On completion, stdout contains just
  one newline-terminated JSON value, including strings, numbers, booleans or
  `null`. Repeating the same named request returns the recorded value
  [until you prune it](#prune-old-runs). You
  can switch formats on replay. Failed, cancelled or uncertain runs exit
  nonzero with empty stdout and diagnostics on stderr.
- `start --name NAME -- ARG...` queues a workflow. It also accepts `--workflow
ID --input JSON`. Use `submit --name NAME --activity ID --input JSON` for a
  direct activity. Repeat the same name, input and plan after a lost response.
  Changing the request under that name is a conflict.
- `inspect --name NAME` shows progress without returning the result.
  `output --name NAME` also returns the output or failure and exits successfully
  only for a completed run. Treat output, logs, backups and transcripts as private.
- For a `SIGNAL_WAITING` run, use `signal --name NAME --signal ID --delivery-id
DELIVERY --payload JSON` even while the worker is offline. Use a stable
  delivery ID per message. An early signal is rejected, not buffered; sending
  the same delivery again returns its original decision.

Run a manual worker with `"$app" wharfie worker --concurrency 2` or install a
service. One worker owns the queue. Concurrency is 1–32, default 2. Waiting
for timers or signals doesn't occupy an activity slot.

Press Ctrl-C (`SIGINT`), send `SIGTERM` or run `worker-stop --epoch EPOCH`
to drain a manual worker. It stops taking new work and lets active attempts
finish. Wait for `IDLE`, then restart with `"$app" wharfie worker`. A second
Ctrl-C or `SIGTERM` forces the worker to exit. If a forced exit or `SIGKILL`
leaves the queue `RUNNING` or `DRAINING`, confirm the worker is gone and run
`worker --takeover EPOCH` with the epoch from `worker-status`.

## Inspect local MCP usage

[Read and purge opt-in usage on builds newer than v0.0.20](rust/mcp.md#inspect-local-mcp-usage).

## Follow a workflow started by MCP

[Use the receipt to find a queued workflow](rust/mcp.md#follow-a-workflow-started-by-mcp).

## Cancel a run

```sh
"$app" wharfie cancel --name check --request-id stop-1
"$app" wharfie inspect --name check
```

The first request is durable. Repeat it after a lost response; `changed`
reports whether this call recorded it. A ready run or one waiting for a
timer or signal becomes `CANCELLED` immediately. A running attempt gets a
request to stop. Its verified result still counts if it finishes first, but
the resident won't start another step. A completed final step stays completed.

`inspect` shows `cancellationRequest` and, for a timed step, `deadlineUnixMs`.
A cooperative stop yields `CANCELLED` or `FAILED` with
`terminalType: "deadline-exceeded"`. After five seconds the resident can kill
the process group. A forced stop without a verified reply leaves `UNCERTAIN`
and retains any writer hold. Cancellation does not undo committed writes.

For `deadline-exceeded`, `wharfie inspect --name NAME` also shows
`deadlineSleep.status`. `overlap` includes the last known `sleepUnixMs`,
`wakeUnixMs`, the `overlapMs` inside this attempt's wall-clock budget and
`coveredDeadline` (whether the Mac was still asleep at the deadline).
`none` means the last known sleep ended by the start of the attempt.
`unknown` means there isn't enough evidence, including old records,
unavailable data, inconsistent times or a newer sleep after the deadline.
The resident samples macOS `kern.sleeptime` and `kern.waketime` when
committing the reported timeout. It saves that observation with the run;
inspection doesn't substitute a newer interval. Only the last pair is
available, clock changes can mislead, and overlap doesn't prove the cause
of a timeout or whether a write happened. A missing reply remains `UNCERTAIN`.

If the coordinator dies, a guard can still pass on a cancellation and enforce
the deadline. An untimed activity can continue until it finishes or you cancel
it. A service manager may kill the entire group first. After takeover,
[settle the attempt](#protect-writers-and-settle-unknown-outcomes) using its
transcript. Confirm any helpers that left the process group have stopped.

## Operate schedules and webhooks

[Observe the calendar and deliver requests](rust/triggers.md#operate-schedules-and-webhooks).

### Wait for full wake on macOS

[Defer a schedule during maintenance wakes](rust/triggers.md#wait-for-full-wake-on-macos).

### Webhook delivery

[Configure the listener and retry a delivery](rust/triggers.md#webhook-delivery).

## Check health and find a run

[Inspect a run, logs and worker health](rust/health.md#check-health-and-find-a-run).

### Find a schedule that keeps failing

[Check outcomes and thresholds on builds newer than v0.0.20](rust/health.md#find-a-schedule-that-keeps-failing).

## Configure activity settings

[Verify the worker environment](rust/settings.md#configure-activity-settings).

## Install external tools and sign in

[Manage pinned tools and their logins](rust/settings.md#install-external-tools-and-sign-in).

## Install a Linux service

[Install and operate a systemd user service](rust/upgrade.md#install-a-linux-service).

### Generate and manage the unit yourself

[Create a unit for manual management](rust/upgrade.md#generate-and-manage-the-unit-yourself).

## Run at login on macOS

[Install a LaunchAgent and switch releases](rust/upgrade.md#run-at-login-on-macos).

### Generate and manage the job yourself

[Create and load a plist yourself](rust/upgrade.md#generate-and-manage-the-job-yourself).

## Operate runtime jobs

For [jobs submitted by the app](rust-applications.md#queue-a-job-from-rust):

```sh
"$app" wharfie jobs
"$app" wharfie jobs --after ID
"$app" wharfie remove-job --id ID
```

`jobs` shows 50 entries per page. Pass `nextAfter` to `--after` when
present. The ID is derived from the app and key. Neither the key nor input
is printed. `dueAtUnixMs` is the next scheduled admission. Before the first
one `lastRun` is null; afterwards use `lastRun.name` with `inspect`, `logs`
or `output`. Each attempt has its own retained run, named
`ID-OCCURRENCE-ATTEMPT` (the `wj1_` prefix is reserved). Only the worker
or service admits due attempts. `remove-job` is idempotent and requests
ordinary cancellation; a crossing result can still win. `cancel` on an
open run also stops repetition. During backoff use `remove-job`.

An interrupted read with explicit retry budget stays `UNCERTAIN` until
backoff expires and the worker no longer sees the old runner. In one
transaction the worker records `RETIRED_UNKNOWN` with request ID
`automatic-read-only-job-retry` and enqueues the next attempt. The old
result is never inferred. A cancelled attempt, an interruption with no
budget left or a run with managed effects gets no automatic recovery.
For a repeatable writer, the request ID is `automatic-repeatable-writer-job-retry`.
The worker confirms the previous attempt has stopped and transfers the
writer group to the next attempt in the same transaction. Resolve remaining
uncertainty as below.

With a `timeout`, `lastRun.deadlineUnixMs` shows when the claimed attempt has
to end. Only a verified cooperative stop—a valid `deadline-exceeded` terminal
with clean exit and every started managed write settled—commits as `FAILED`
with `terminalType` `deadline-exceeded` (already-committed managed writes stay
`COMPLETED`). If the attempt ends with a managed-write reply still pending
or unconfirmed, has to be killed or otherwise ends
without a verified terminal, the run becomes `UNCERTAIN`, keeping any writer
hold and any unsettled managed write for
[settlement](#protect-writers-and-settle-unknown-outcomes).

Every `generation` of a key is listed. Those after the first have an ID that
ends in `.2`, `.3` and so on, and `remove-job` affects only the one you name.

### Runtime jobs across revisions

A handoff, including `service install`, carries on each recurring read that
is between two attempts, including one waiting for a retry. It keeps its due
time, occurrence count and runs. Anything that fell due during the switch runs
once when the next worker starts. Its earlier runs keep the revision that ran
them. `carriedJobs` in the receipt counts these jobs.

`admission status` of the **candidate** checks each scheduled job against its
own activities, as do its `status` and `doctor`. `quiescence.scheduledJobs`
counts them all, and `blockedJobs` those that stop the handoff. `jobBlockers`
gives the ID and the reason for up to 20:

| Blocker                                               | What to do                                             |
| ----------------------------------------------------- | ------------------------------------------------------ |
| A one-shot job is pending or waits for a retry        | Let it finish **before** you pause, or `remove-job`    |
| A recurring writer is scheduled                       | Remove it and explicitly replace it after handoff      |
| The candidate has no such durable, read-only activity | `remove-job`, or build a candidate that still has it   |
| The outcome of the last attempt is unknown            | `admission resume` to let a worker retry, or settle it |

Use the executable of the selected revision for `remove-job`. See how to
[settle unknown outcomes](#protect-writers-and-settle-unknown-outcomes). A job
that is running isn't listed: its open run blocks the handoff until it ends.

Executables up to 0.0.19 can't carry jobs. Before you roll back to one, remove
every scheduled job with the current executable. They also can't read a store
in which any job, even a removed one, ever had a `timeout` or recurring
writer policy. Check [stores from earlier builds](rust/upgrade.md#stores-from-earlier-builds)
for the full v0.0.19 compatibility boundary (including fresh `wharfie/` roots
and `Retried` workflow events) before switching.

## Prune old runs

History stays until you explicitly prune it. With the selected executable,
preview the change, then stop the worker or foreground run and check for
`IDLE` before applying it. Back up first if you may need the results.

```sh
"$app" wharfie prune --older-than 30d --dry-run
"$app" wharfie worker-status
"$app" wharfie prune --older-than 30d
```

Use a positive whole number of 24-hour days. Each invocation computes its
own cutoff (`beforeUnixMs`). It selects `COMPLETED`, `FAILED` and `CANCELLED`
runs across revisions whose final event is **strictly before** that time.
The JSON receipt gives `scanned`, `eligible`, `removed` (zero in a dry run),
counts by status, event, log and loose transcript counts for the selection,
and up to 20 names. A preview needs an existing store and doesn't create or
migrate one. Both commands verify retained history; allow time for a full
scan and space for the SQLite transaction.

Pruning keeps open runs, `UNCERTAIN` runs, retirement decisions, each
schedule's latest calendar occurrence, every login run and the last attempt
of each runtime job (even a removed one). It also keeps webhook runs and
runs with signal receipts, including rejections, so deliveries still replay
or conflict on older binaries. Schedule cursors and application data stay
in place.

For each removed run the store keeps the **name permanently reserved**,
including through backup, restore and revision rollback. You can no longer
inspect, cancel or replay that run. Its request, results, logs, caller data
and recorded transcripts are deleted. SQLite reuses space; the file need
not shrink. This isn't secure erasure.

Normal commits already remove loose transcripts. Prune checks only matching
native `.frames` files in the private `attempts` directory of the store. Keep
that directory stable. It never cleans arbitrary evidence paths or scratch
files. A busy or unverifiable copy stops the operation. If interrupted,
retry: duplicate files may already be gone, but the ledger keeps the run
until cleanup succeeds and the transaction commits.

## Upgrade or roll back

[Pause, check blockers and hand off to another executable](rust/upgrade.md#upgrade-or-roll-back).

## Back up and restore one application

By default the unencrypted archive contains only the control store and its
bound application-state store, if any. To include your app's own SQLite
databases, add a top-level field to the **embedded Rust manifest**:

```json
{ "backup": { "sqlite": ["app/library.sqlite", "app/search.db"] } }
```

This changes the revision. Declare the files before deployment or use the
[handoff procedure](rust/upgrade.md#upgrade-or-roll-back). The app must create and use those
databases under `WHARFIE_DATA_ROOT`; the declaration neither creates them nor
changes the activity environment. All declared files are required on export.
Other files, the executable, service units, loose transcripts and
[external tools](rust/settings.md#install-external-tools-and-sign-in) with their logins are excluded.

Use 1–16 distinct relative paths, each at most 240 ASCII characters and 16
slash-separated components. Start each component with a letter or digit and
use only letters, digits, `.`, `_` and `-`. `wharfie/`, `rust-demo/`, SQLite
sidecar suffixes (`-wal`, `-shm`, `-journal`), case aliases and file/directory
collisions are reserved. If an app already declares a path under `wharfie/`,
move that database before rebuilding with a newer resident.
Use single-link regular files on the root's local filesystem, with no symlinks, including directories and SQLite sidecars.
Keep the root, backup directory and their ancestors private and stable.

Stop all producers, the worker **and other database writers**. The authority
must be `IDLE`. Queued work, timers and signal waits can be backed up. Started
attempts, uncertain runs and unresolved writes must be settled first. Backup
takes SQLite writer locks on all stores before copying any. It captures
committed WAL changes through SQLite's backup API. A missing, busy or invalid
database fails the whole export. Use databases that pass SQLite integrity
and foreign key checks with the resident's bundled SQLite.

```sh
"$app" wharfie backup --file /private/backups/check-1.wharfie \
  --confirm-stopped --confirm-sensitive-output
```

Choose a new file outside the data root. Save `manifestSha256` from the
receipt separately with the exact executable. Check `scope` on both receipts:
`wharfie-stores-only` (archive v1) or `wharfie-stores-and-declared-sqlite`
(v2). `controlBytes` and `destinationBytes` report Wharfie's sizes; `sqlite`
lists each declared `path`, `size` in bytes and `sha256` in declaration order.
Allow space for both the SQLite snapshots and the archive, about twice the
combined database size. The manifest limit is 4 MiB. V2 allows at most
32 GiB of combined database snapshots.

Before restoring, fence the source so it cannot restart. Check for effects
performed since the backup: an old snapshot cannot know about later work.
Use a **nonexistent** data root under an existing private directory and
the original binary:

```sh
export WHARFIE_DATA_ROOT="$HOME/.local/share/steady-file-restored"
"$app" wharfie restore --file /private/backups/check-1.wharfie \
  --manifest-sha256 SAVED_DIGEST --confirm-source-fenced
"$app" wharfie status
"$app" wharfie admission status
```

Restore requires exactly the declared databases. It checks the manifest,
all section hashes, SQLite integrity, foreign keys and retained history in
private staging before publishing the entire root in one rename. A v1 archive
cannot satisfy a declaration. If interrupted without a receipt, keep the
source and any restored copy fenced, protect leftover `.wharfie-backup-*` or
`.wharfie-restore-*` directories as sensitive data and retry to a fresh name.
Never merge partial stores. A paused snapshot stays paused. Point the
regenerated unit at the new root, start the service and resume admission when
ready. Never let two copies of a store run against the same destinations.

## Recover a stopped coordinator

`worker-status` reports durable authority, not a heartbeat. Verify which
process is running before acting. Use the epoch you just inspected.

| Situation                                                  | Command after `"$app" wharfie`                  |
| ---------------------------------------------------------- | ----------------------------------------------- |
| Stop a manual worker cleanly                               | `worker-stop --epoch EPOCH` and wait for `IDLE` |
| Restart a drained queue                                    | `worker`                                        |
| Replace a crashed manual worker in `RUNNING` or `DRAINING` | `worker --takeover EPOCH`                       |
| Resume a crashed foreground run                            | `resume --name NAME --takeover EPOCH`           |

Takeover fences the old coordinator. Original timer deadlines and signal
waits survive. An attempt that started without a committed outcome becomes
`UNCERTAIN`. Foreground `resume --takeover` stops there without retrying. On a
normal worker takeover (or when another worker or service starts), an
`UNCERTAIN` attempt is not retried unless it is an
[explicitly retryable runtime job](#operate-runtime-jobs) or an eligible
workflow step with
[`retryInterrupted`](rust-applications.md#restrict-standalone-execution-and-repeat-interrupted-steps).
An eligible `retryInterrupted` workflow step can repeat once its backoff
expires and the prior attempt has stopped, **even while admission is paused**
(pause holds back runtime job retries, not steps of an already-started
workflow), unless cancelled, exhausted or deferred by an opted-in schedule's
[`waitForFullWake`](rust/triggers.md#wait-for-full-wake-on-macos) gate.

These commands can execute work, so they need every
[activity setting](rust/settings.md#configure-activity-settings) before they take over. To
fence a crashed coordinator and mark its started attempts `UNCERTAIN` without
settings, secrets or any execution, append `--recovery-only`:

```sh
"$app" wharfie resume --name NAME --takeover EPOCH --recovery-only
"$app" wharfie worker --takeover EPOCH --recovery-only
```

Use the first for a foreground run and the second for a worker or service.
Each needs the same executable revision and the current epoch, and at least
one `STARTED` attempt. It fences the old coordinator, marks its started
attempts `UNCERTAIN` and leaves the store `IDLE`. It launches nothing—no queued
work and no automatic retries (including eligible `retryInterrupted` workflow
steps and retryable jobs)—and leaves queued work, timers and signal waits as
they were. It exits 0 once that is recorded. If a check fails, nothing changes.
It also refuses a worker that is still running. A foreground run has no such
check, so confirm that its process is gone. Then
[settle the attempt](#protect-writers-and-settle-unknown-outcomes). Continuing
the queue still takes a worker with valid settings.

## Protect writers and settle unknown outcomes

To serialize writes, declare `uncertainty` on **every** activity in the
manifest. Use `"read-only"` for readers and `{"writerGroup":"catalog"}` for
all activities writing to the same resource. A started or uncertain writer
holds that group, including across takeover. Queued conflicts stay `READY`
while readers and other groups can run. `inspect` shows `writerGroup` and
`holdsWriterGroup`. Without declarations there is no group exclusion.

Stop the worker and confirm that the original attempt and helpers have stopped.
Check the external system before making a decision. If a complete transcript
exists, match the attempt ID from `inspect` to its private `.frames` file
in `$WHARFIE_DATA_ROOT/wharfie/attempts/` (or `rust-demo/attempts/` for a
[store from an earlier build](rust/upgrade.md#stores-from-earlier-builds)):

```sh
"$app" wharfie reconcile --name NAME --reconciliation-id review-1 \
  --evidence-file /absolute/path/to/attempt.frames --confirm-runner-stopped
```

The resident checks the original fence, attempt, ordered frames and terminal
outcome. A valid success can queue the next step without rerunning the
activity. A partial or foreign transcript cannot settle the attempt.
Keep the same reconciliation ID and evidence when retrying a lost response.

For [managed writes](rust-applications.md#write-application-state), inspect
`effects` first. Recovery can verify a destination receipt even if the
activity's terminal is missing. For an `UNCERTAIN` effect, with the worker
and original activity stopped:

```sh
"$app" wharfie reconcile-effect --name NAME --effect-id EFFECT_ID \
  --reconciliation-id effect-review-1 --confirm-runner-stopped
```

This verifies a late receipt or permanently closes the write as `NOT_APPLIED`
in the original destination. It never performs the requested write. A
missing or damaged destination must be investigated, not replaced with an
empty database. Settling the effect does not settle the activity.

If no usable transcript exists, the run stays `UNCERTAIN`. To **permanently
retire** it, first resolve outstanding managed effects, then inspect again.
Use a private, operator-owned regular file with mode `0600` (at most 4096
bytes, no links). Copy `runId`, `attemptId`, `uncertaintyEventId` and the
numeric `eventCount` as `expectedVersion` from that inspection. Supply a
stable request ID, a reference to your effect check and the reason:

```json
{
  "runId": "FROM_INSPECT",
  "expectedVersion": 2,
  "attemptId": "FROM_INSPECT",
  "uncertaintyEventId": "FROM_INSPECT",
  "requestId": "review-2",
  "effectCheckRef": "incident-42/check-1",
  "reason": "Destination checked; no trustworthy terminal survived"
}
```

```sh
"$app" wharfie retire-unknown --name NAME --decision-file decision.json \
  --confirm-runner-stopped --confirm-helpers-stopped --confirm-no-transcript
```

This records `RETIRED_UNKNOWN` and releases the group. It does not create
a result, run successors or retry the activity. Resubmitting the identical
decision returns `applied:false`; a conflicting decision is rejected.

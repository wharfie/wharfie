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

If the app has a [default data root](rust-applications.md#set-defaults-for-your-app),
you can leave the variable unset. A nonempty value always wins.

The root holds SQLite databases, locks and private attempt transcripts under
`wharfie/`. A store that an earlier build created under `rust-demo/`
[stays there](#stores-from-earlier-builds). Each app ID has its own queue.
Keep the exact executable, including signing
and stripping, with its data. A different filename is fine; different bytes
mean a different revision. The Node host uses a different store.

### Stores from earlier builds

Builds up to 0.0.19 kept stores in `rust-demo/`. Newer builds, including
v0.0.20, look there first and keep using an existing store in place, including
its locks and transcripts. A restored copy keeps the directory name that its
source had. Don't rename the directory: executables up to 0.0.19 look nowhere
else.

The v0.0.20 release checks didn't include an in-place upgrade from v0.0.19.
Use a fresh data root if you can.

Check the v0.0.19 compatibility boundary **before** switching to a newer build
and [back up](#back-up-and-restore-one-application) with the v0.0.19 executable
first, keeping both `manifestSha256` and that exact executable:

- **Fresh roots.** A store first created by a newer build lives in `wharfie/`.
  Executables up to 0.0.19 can't see `wharfie/`; started on the same root, they
  create a separate empty store in `rust-demo/`.
- **Old reader limitations.** Even in an existing `rust-demo/` store, v0.0.19
  executables can't decode a `Retried` event once an actual
  [`retryInterrupted`](rust-applications.md#restrict-standalone-execution-and-repeat-interrupted-steps)
  workflow step retry has occurred, even after that run completes or otherwise
  settles. They also can't read a store in which any runtime job (even a
  removed one) ever had a `timeout` or recurring writer policy, and can't carry
  scheduled jobs across handoff. For example, a retained retry can make
  v0.0.19 `admission status` fail with `unknown variant 'retried'`. A stopped
  worker and a completed queue do not establish rollback compatibility.
- **Compatible recovery and rollback.** Once a store uses `wharfie/` or holds
  newer records such as a `Retried` event, use a compatible newer build to
  inspect, back up, restore, recover or roll back (for example, by handing off
  to a compatible newer revision). Returning to v0.0.19 after that point
  requires fencing the current store and restoring your pre-upgrade v0.0.19
  backup into a nonexistent root with the saved v0.0.19 executable; that
  snapshot drops work recorded after the backup and does not undo external
  effects performed since then.

If both `rust-demo/` and `wharfie/` hold a database for one app ID, every
command that opens the store fails with an error that names them, and a running
worker starts no more activities. To settle it:

1. Stop every worker, service and producer that uses the root.
2. Copy the root and give each copy only one of the two directories. Compare
   `wharfie status` and `wharfie list` on the copies.
3. Move the other directory's `app-<app-id>.*` and `state-<app-id>.*` files out
   of the original root. Keep them until you are sure. Never merge two stores.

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

**Not in v0.0.20.** To try this, [pin both crates to a newer commit](rust-applications.md#write-the-program).

With the Rust resident's `mcp` feature, set `WHARFIE_USAGE=1` in the
environment of **each server** you want to measure. Recording is off by
default. Use the same account and private `WHARFIE_DATA_ROOT` (or app
default) across servers and revisions. For example:

```sh
# In the MCP launcher
WHARFIE_USAGE=1 WHARFIE_USAGE_DAYS=14 "$app" wharfie mcp

# Separately, in an operator terminal
"$app" wharfie usage --since 7d --json
```

`usage` reads a snapshot without enabling recording, creating files or
opening a workflow ledger. It prints JSON even without `--json`. The
default is `7d`; request 1–365 days or 1–8760 hours (`--since 6h`). Windows
count UTC hour buckets including the current partial hour. `since_ms` is
the first requested bucket, in Unix milliseconds.

- `total` counts recorded calls. Each row groups a declared tool, revision,
  handler, completion hour (`hour_ms`), outcome and optional application
  signal. Compare the same tool and outcome across revisions. Sum counts
  and histogram buckets across hours; don't average percentiles.
- Each decoded `tools/call` request counts separately, including pipelined
  requests and client retries. Discovery, notifications and malformed frames
  don't count. Unknown names share one empty tool label. `workflow_admission`
  measures only the start request. Execution, retries by the worker and replay
  don't add calls. Cancellation or a lost reply doesn't undo an admission.
- `validation` includes unknown names, invalid parameters and schema
  failures, even when returned as `isError`. `tool_error` counts other
  `isError` results. `overload` means the active slots and queue were full.
  An outstanding call ends at cancellation (`cancelled`), connection loss
  (`disconnected`), server crash handling (`server_error`) or reply enqueue.
  `success` means the server prepared a successful reply, not that the
  client received it or found it useful.
- `queue_ms` runs from the dispatch loop to slot assignment or early
  termination. `service_ms` runs from assignment through validation and
  handling to reply enqueue or interruption. Stdio doesn't measure
  `client_ms` or infer a `signal`. [Custom transports](rust-applications.md#measure-calls-locally)
  can provide these explicitly. `p50` and `p95` are nearest-rank bucket
  upper bounds in milliseconds (`">120000"` for overflow, `null` if
  unmeasured). `buckets` correspond to `duration_bounds_ms` plus overflow.
  `input_bytes` and `output_bytes` use `size_bounds_bytes` plus overflow;
  stdio measures JSON frame sizes without line endings. Bounds are inclusive,
  buckets non-cumulative. Absent measurements don't increment any bucket.

Only aggregates go to `usage/app-APP_ID.sqlite3` under the root, in an
owner-only directory and file. There is no network export. No tool arguments,
results, error text, request IDs, paths, credentials, caller metadata or user
identifiers go into this store. Workflow data and any logging by your own
application have their own retention rules.

Set `WHARFIE_USAGE_DAYS` consistently on all writers (1–365, default 30).
Reports exclude expired hours using the last written policy; writes delete
expired aggregates. Stop writers before `"$app" wharfie usage purge` to
clear all usage for this app, including prior builds and loss counters.
SQLite can retain allocated space. Purge doesn't disable future recording.

`coverage_start_ms` is the earliest retained call bucket, or `null`.
`unobserved_ms` lists ranges of requested hours with no recorded calls as
`[start, end)` pairs, including hours outside retention. These can be idle
hours, disabled recording or missing data.
Recording is best effort: a background writer drains a 1,024-entry queue,
with at most 32,768 groups and a 16,384-page database per app plus a temporary
rollback journal. When full, new groups can be dropped. `dropped` and `gaps`
report known losses by the hour they could be persisted. A live report can
lag. A hard stop or a store that never becomes writable can leave unreported
losses; check server stderr. An empty hour doesn't prove inactivity.

## Follow a workflow started by MCP

For [workflow tools](rust-applications.md#serve-local-mcp-tools), use the
same executable, account and `WHARFIE_DATA_ROOT` as the MCP client. Start
`"$app" wharfie worker` if no worker is running. The receipt's
`idempotencyKey` is the Rust run name. In another terminal:

```sh
"$app" wharfie inspect --name "$idempotencyKey"
"$app" wharfie output --name "$idempotencyKey"
```

The receipt's `RUNNING` means the workflow is active. `inspect` can show
`READY` until a worker picks it up. Each call requests a new run. If the
client lost the reply, check `"$app" wharfie list` before retrying.
Cancelling an MCP call or disconnecting doesn't cancel an admitted workflow.
Use `wharfie cancel` with the run name to stop it.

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

Declare [triggers in the manifest](rust-applications.md#start-a-workflow-on-a-schedule-or-webhook).
Use `wharfie trigger-status` to see each schedule's last decided minute
(`horizon`), skipped occurrences and the latest run names. Use those names
with `inspect`, `cancel` or `output`. The prefixes `wso_` and `whd1_` are
reserved for these runs. To see whether a schedule's runs succeed, see
[find a schedule that keeps failing](#find-a-schedule-that-keeps-failing).

**Schedules.** The first revision starts its schedules when a worker first
sees open admission. A worker started during a pause can drain queued runs
without starting the calendar. Later revisions receive their progress at
handoff. Cron has five
fields separated by single spaces. Use `*` or ascending comma-separated
numbers; Sunday is `0`. The default is UTC. In a named zone a repeated minute
runs at its first instant. Missing minutes count at the first real minute
after the gap, together with any match there.

`trigger-status` shows `inspectingRevisionId` and `inspectingTimeZoneData` for
the executable you ran. Compare them before upgrading: named zones use the
rules built into that executable, independent of the machine. The Rust
lockfile selects IANA 2026f; Node 24.13.1 uses 2025c. A change in local law
can therefore give different UTC times. Use UTC for a fixed instant.

`missed: "latest"` starts only the newest missed occurrence. `overlap: "allow"`
permits concurrent runs. With `"coalesce"`, an unfinished or uncertain run
holds the schedule until it settles.

Pause stops new admissions without consuming missed minutes. On handoff an
unchanged schedule keeps its progress. To change, add or remove a schedule,
review the [reset list at handoff](#upgrade-or-roll-back).
If more than 366 days are outstanding, the worker refuses to guess. Inspect
`trigger-status`, stop the worker and resolve any coalesced run. To deliberately
skip all outstanding minutes, run `wharfie reset-schedule --schedule ID` and
restart the worker.

### Wait for full wake on macOS

For an activity that needs time to collect a receipt after a write, put
`"waitForFullWake": true` on its Rust schedule alongside `"missed": "latest"`
and `"overlap": "coalesce"`. Omission lets work start during maintenance.
Changing this policy requires the normal schedule reset at revision handoff.

The worker binds the calendar even during a maintenance wake. It leaves the
minutes and any login undecided until a full wake, then admits at most the
usual latest catch-up. A due minute can still satisfy a login. An already
queued run keeps its place across restart: each activity, including a
successor or an explicitly permitted retry, must pass the wake check before
claim. No attempt deadline starts while deferred. Other schedules, manual
work and webhooks can still run. A running attempt keeps its hard deadline
and normal recovery rules. The worker neither holds the Mac awake nor
repeats a write because it observed sleep.

For opted-in schedules `wharfie trigger-status` shows `waitForFullWake`
and `wakeGate`. Its `state` is a **live sample on the inspecting host**.
`blockedReason` is
`maintenance-wake`, `wake-state-unavailable`, or `null` for `full`.
`lastClosed` retains the most recent transition the worker observed to a
closed gate for this definition (`reason`, `epoch`, `atUnixMs`), or `null`.
It can explain a delay after you open the lid. It doesn't imply a slot was due.
Use `horizon` and `latest` to see progress. The worker checks again on its
regular turns; it doesn't request a wake.

The signal is a best-effort snapshot of the IOKit root power domain's
`System Capabilities`: CPU with system graphics indicates full wake;
CPU without graphics indicates maintenance. This doesn't measure screen
power, user activity or login. Public registry APIs expose the property,
but its availability and meaning can vary by hardware and OS release.
A transition can race dispatch and a full wake guarantees no minimum
awake time. Missing or unusable data (including on non-Mac Rust workers)
means `unknown`: the schedule waits, potentially indefinitely. The Node
resident refuses this policy. Omit it for portable work.

### Webhook delivery

For the `count-words` example, set `app` to the built executable
and supply a private random bearer token in `WHARFIE_WEBHOOK_TOKEN_COUNT`.
Start the worker with `WHARFIE_WEBHOOK_PORT=8080 "$app" wharfie worker`.
Without a port there is no listener. Provide the variables to the actual
worker process, for example via a private systemd `EnvironmentFile` in a
service override. The generated unit and plist do not copy credentials.

From another terminal with the same token:

```sh
curl --fail-with-body http://127.0.0.1:8080/hooks/count \
  -H "Authorization: Bearer $WHARFIE_WEBHOOK_TOKEN_COUNT" \
  -H 'Content-Type: application/json' -H 'Idempotency-Key: delivery-1' \
  --data '{"words":["one","two"]}'
```

- Use `WHARFIE_WEBHOOK_TOKEN_<ID>` for each route, uppercasing the ID and
  replacing `-` with `_`. Use 32–256 random URL-safe characters. The default
  host is `127.0.0.1`. Set `WHARFIE_WEBHOOK_HOST` to an IP address. Except on
  `127.0.0.1` or `::1`, HTTPS is required: set `WHARFIE_WEBHOOK_TLS_CERT_FILE`
  and `WHARFIE_WEBHOOK_TLS_KEY_FILE` to the PEM chain and matching key.
- POST up to 64 KiB of JSON. Use a stable delivery ID of 1–256 visible ASCII
  characters without spaces. To take it from a top-level string in the body
  instead of the header, set `deliveryIdField` on that webhook.
- `202` returns `name` and `runId` after admission. Retry an uncertain response
  or `503` with the same ID and input. The same delivery returns the original
  run, including during a pause. A changed request or revision gets `409`.
  New deliveries during a pause get `503`.

## Check health and find a run

```sh
"$app" wharfie status
"$app" wharfie doctor --require-worker
"$app" wharfie list --status UNCERTAIN --limit 20
```

`status` checks retained history against the queue and writer fences. Look at
`recorded` for the selected revision and epoch, `work` for counts and a
sample of blockers, and `nextSteps` for commands. `list` sorts by name. Pass
the returned `nextCursor` as `--cursor TOKEN` with the same filters to keep
going. `--revision REV` selects the original revision of the run. Names, IDs
and writer groups are visible; keep secrets out of them.

Read committed activity logs with `logs --name NAME --confirm-sensitive-output`.
Use `--attempt-id ID` to select one attempt and `--limit` and `--cursor` to
page through entries. Each entry includes its step and attempt ID. An
unfinished or uncertain attempt has no committed terminal logs. A successful
reconciliation makes its verified logs available once.

`doctor` checks SQLite integrity, schedule progress and login receipts, the
bound application-state store, disk space and the running executable. For
`schedule-progress-error`, read `scheduleError` in `wharfie admission status`.
An incomplete schedule binding from an earlier development build cannot
establish which schedules were present. Use the original executable and
store rather than guessing from the remaining cursors.

Exit 0 means healthy, 2 means inspect
`issues`, and 1 means the check itself failed. `--require-worker` also
requires a live `RUNNING` worker. `recorded.workerAlive` checks for a local
process holding this epoch's lock; it cannot tell whether work is making
progress. These commands neither start workers nor create a missing ledger.

### Find a schedule that keeps failing

**Not in v0.0.20.** To try this, [pin both crates to a newer commit](rust-applications.md#write-the-program).

A healthy worker can keep starting a schedule whose runs all fail. `doctor`
doesn't report that. Look at the outcomes of each schedule, or set thresholds
for a monitor:

```sh
"$app" wharfie trigger-status --human
"$app" wharfie trigger-status --max-consecutive-failures 3 --max-success-age 24h
"$app" wharfie trigger-status --schedule nightly --max-success-age 2d
```

Output is JSON unless you add `--human`. An age is a whole number of minutes,
hours or days (`90m`, `24h`, `7d`). With a threshold, the command exits 2 if
any selected schedule has an issue, 0 if none has and 1 if the check itself
failed. A healthy schedule never hides another one. Use `--schedule` to give
schedules that run at different intervals their own thresholds. `check.issues`
lists a `scheduleId` and a `code`:

| Code                           | Meaning                                                                           |
| ------------------------------ | --------------------------------------------------------------------------------- |
| `consecutive-failures`         | At least that many slots failed in a row                                          |
| `no-recent-success`            | The last success, or the first run if none succeeded, is older than the threshold |
| `consecutive-failures-unknown` | Fewer failures are retained, but pruned runs may have failed too                  |
| `last-success-unknown`         | No retained run succeeded, but a pruned one may have                              |

A schedule that never started a run has no issue. A pause doesn't suspend the
thresholds. The check starts and retries nothing: `inspect` the run, fix the
cause and let the next slot succeed. Settle an uncertain write
[yourself](#protect-writers-and-settle-unknown-outcomes).

Each entry of `schedules` has a `health` object, also without a threshold:

- `state` is the outcome of the newest slot: `no-history`, `running`,
  `succeeded`, `failed`, `cancelled`, `uncertain` or `retired-unknown`. A run
  that waits for a timer or signal is `running`. `paused` says whether
  admission is paused.
- `lastDue` is the newest due minute that started a run. `lastTerminal` is
  the newest slot with a settled run. Its `errorCategory` is one of Wharfie's
  own, such as `deadline-exceeded` or `invalid-input`, or `activity-failed`
  for any error code of your app. Codes, messages, results and logs of the app
  are never shown.
- `lastSuccess` is the latest completion time of a successful run, even if
  an earlier slot finished late. `consecutiveFailures` counts failed runs
  since the newest successful slot, not activity attempts.
  Cancelled, open and unknown outcomes neither add to it nor reset it.
- `running` counts all open runs. `recent` counts the outcomes of up to 20 of
  the newest runs, and in `skippedSlots` the missed or coalesced minutes that
  they stand for.
- `coverage.status` is `truncated` if older runs may be
  [pruned](#prune-old-runs) (`pruned`, for any schedule of this store) or if
  the schedule's progress moved (`reset-or-handoff`). Retained outcomes from
  before a reset or handoff still count. If `lastSuccessKnown` is false, a null
  `lastSuccess` means unknown, not never, and there may have been more
  consecutive failures.

## Configure activity settings

If your app [declares settings](rust-applications.md#declare-activity-settings),
run `"$app" wharfie doctor` in the environment you intend to use for the
worker. `missing-environment` (exit 2) lists absent, empty or non-UTF-8
settings by name in `checks.missingEnvironment`, even before a store exists.
An `optional` setting is listed only if it is set to such a value.
This checks the calling process, not another process's environment.
Workers and foreground runs check settings before taking ownership.

To check the settings alone, for example from the launcher of an MCP client:

```sh
"$app" wharfie doctor --environment-only --json
```

This needs no `WHARFIE_DATA_ROOT` and ignores one that is set. It opens and
creates no store and starts no worker or activity. It exits 0 or 2 like
`doctor` and reports names, never values, in `checks.missingEnvironment`.

`service unit`, `service launch-agent` and `service install` copy the current
`pass` values, and each `optional` value that is set, into the generated file.
Set them before generating it, use printable text without control characters
and regenerate when they change. If you regenerate or reinstall with an
`optional` setting unset, the service loses it. All three commands list
required `secret` names on stderr. Supply those separately to the
worker, for example with a private systemd `EnvironmentFile` in an override
or a supervisor that retrieves the secrets before starting `service run`.
A login job doesn't inherit exports from your terminal.

## Install external tools and sign in

If your app [declares tools](rust-applications.md#run-a-pinned-external-tool),
prepare them as the service user, with the worker's `WHARFIE_DATA_ROOT`:

```sh
"$app" wharfie tools install
"$app" wharfie tools login example
"$app" wharfie doctor
```

**Install** downloads each pinned file with `/usr/bin/curl`, which must exist.
It passes on `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY` (or their lowercase forms),
`CURL_CA_BUNDLE`, `SSL_CERT_FILE` and `SSL_CERT_DIR`, and ignores `.curlrc`.
A file gets its final name only after its SHA-256 and format match, so an
interrupted or failed download leaves nothing to run. Repeat the command after
a failure. An installed version is checked again, not downloaded.

**Login** runs the vendor's own sign-in in your terminal and returns its exit
status. Wharfie doesn't see what you type. The tool gets its private `HOME`, a
`PATH` of system directories and `TERM`, but nothing else from your shell. If it
can't open a browser, open the address that it prints.

**Doctor** checks each file, then runs its `check` command for at most 15
seconds with the same `HOME` and `PATH` that activities use. It discards the
command's output and lists only `name`, `version` and `status` in
`checks.tools`. Any status except `ready` and `installed` adds the issue
`tool-not-ready`:

| Status                 | What to do                                                 |
| ---------------------- | ---------------------------------------------------------- |
| `ready`                | Nothing. The check succeeded                               |
| `installed`            | Nothing. The tool declares no check                        |
| `not-installed`        | Run `tools install`                                        |
| `check-failed`         | Run `tools login NAME`                                     |
| `check-timed-out`      | Check the network, then the tool                           |
| `invalid`              | Run `tools install` to see which file or directory changed |
| `unsupported-platform` | Use a build that declares a source for this machine        |

Workers and foreground runs refuse to start without the pinned files, but don't
run `check`. A worker verifies them again before each activity. If a tool
updates itself, new activities pause and their runs stay `READY`: turn off its
automatic updates. Wharfie never replaces an unexpected file. After inspecting
it, stop the worker, remove that version's directory and install again.

Files are in `$WHARFIE_DATA_ROOT/wharfie/tools/<app-id>/<name>/`
(`rust-demo/tools/` for legacy stores), in
`versions/<version>/<name>` and `home/`. These directories are mode `0700`, and
links in their place are refused. One home serves every version, so an upgrade
keeps the login. Run `tools install` with the next executable **before** a
[handoff](#upgrade-or-roll-back) or `service install`. Old versions stay for
rollback until you remove them.

Wharfie never opens files in `home/`, and [backups](#back-up-and-restore-one-application)
exclude them. After a restore, install and sign in again. To forget a login,
sign out with the vendor, stop the worker and remove `home/`, then run
`tools install` to create an empty one. The home is private from other users,
not from the app itself or your other programs. A tool that uses the system
keychain instead of `HOME` isn't isolated, and a service may not reach that
login.

## Install a Linux service

As the user who will own the service, not root, set `WHARFIE_DATA_ROOT` to an
existing private directory (mode `0700`) and run the executable:

```sh
"$app" wharfie service install
```

This needs systemd with a user manager and changes nothing system-wide. It
writes, enables and starts `~/.config/systemd/user/io.wharfie.<app-id>.service`
and keeps private, revision-named executables under
`~/.local/share/wharfie/io.wharfie.<app-id>/`. `XDG_CONFIG_HOME` and
`XDG_DATA_HOME` don't move either. These directories must be yours and not
writable by your group or others (`chmod go-w`).

Upgrade, roll back, approve schedule resets, change settings, recover from an
interruption and uninstall [as on macOS](#run-at-login-on-macos), with this
unit in place of the LaunchAgent. v0.0.19 and older builds can't install
themselves on Linux. To go back to one, uninstall the service and then use the
[manual rollback procedure](#upgrade-or-roll-back).

- **No user manager:** log in directly, for example with SSH, and not with
  `su` or `sudo`. Without systemd, run `service run` under your own supervisor.
- **Lingering:** the installer warns if it's off. The service then stops after
  your last logout and doesn't start at boot. Run `loginctl enable-linger`,
  which can need an administrator. The installer never does that for you.
- **Login schedules:** a revision with `runAtLogin` is refused before anything
  changes. Its worker can only run on macOS.
- **Errors:** use `systemctl --user status io.wharfie.<app-id>.service` and
  `journalctl --user -u io.wharfie.<app-id>.service`.

Supply secrets in an override, which applies to every revision and stays after
an uninstall. For the app ID `steady-file-rs` and a private (`0600`) file with
`NAME=value` lines:

```sh
unit=io.wharfie.steady-file-rs.service
mkdir -p "$HOME/.config/systemd/user/$unit.d"
printf '[Service]\nEnvironmentFile=%s\n' "$HOME/.config/steady-file.env" \
  > "$HOME/.config/systemd/user/$unit.d/secrets.conf"
```

On an installed service, apply a change with `systemctl --user daemon-reload`
and `systemctl --user restart "$unit"`. The installer refuses an override that
replaces `ExecStart`.

**Existing manual unit.** An unedited generated unit with the name above can be
adopted with `--adopt "$app"`, as on macOS. For any other name, run
`systemctl --user disable --now NAME` and delete its file. Then run
`service install` from the selected executable before you upgrade.

### Generate and manage the unit yourself

With a systemd user manager, place the executable at its permanent absolute
path before generating the unit. The unit pins the executable revision and
data root. Use a unique unit name for each installation. The installer can
only adopt `io.wharfie.<app-id>.service` later.

```sh
mkdir -p "$HOME/.config/systemd/user"
"$app" wharfie service unit > "$HOME/.config/systemd/user/steady-file.service"
systemctl --user daemon-reload
systemctl --user enable --now steady-file.service
"$app" wharfie worker-status
"$app" wharfie inspect --name check
```

For unattended operation, arrange for the user manager to run after logout
and at boot. Check `loginctl show-user "$USER" -p Linger`. Use
`journalctl --user -u steady-file.service` for service errors. After the
timer fires, `"$app" wharfie output --name check` returns the two observations.

`systemctl --user stop steady-file.service` asks the worker to drain. The
generated unit sends `SIGTERM` to the coordinator and allows 120 seconds
before killing the group. Allow enough time for your longest active attempt.
`service run` also works directly under a supervisor. Only a service with
the exclusive local lock and the prior service epoch can automatically
recover its worker. It cannot take over a manual worker or a foreground run.
If the service is killed mid-drain, the next service start recovers and runs
the queue. An explicit `worker-stop --epoch EPOCH` survives a crash: the
restarted service finishes that drain and exits. Start it again to resume.

## Run at login on macOS

As the logged-in GUI user, set `WHARFIE_DATA_ROOT` to an existing private
directory (mode `0700`). Run the final signed executable:

```sh
"$app" wharfie service install
```

This installs and starts `~/Library/LaunchAgents/io.wharfie.<app-id>.plist`.
Use one job and one root per app ID. The receipt names `executable` and,
after an upgrade, `previousExecutable`. The installer keeps private,
revision-named copies under `~/Library/Application Support/Wharfie/io.wharfie.<app-id>/`.
You can now rebuild the original. Keep the installed files and the root
stable. Set [activity settings](#configure-activity-settings) for each install:
`pass` values and the `optional` values that are set are written to the plist
and private installer receipt. Set secrets separately for the login worker and
for your terminal's health check.
The installer never copies secrets into either file.

**Upgrade or roll back.** Run `service install` from the new build, or from
`previousExecutable` to go back. If it lists schedules, review them before
repeating with exactly those IDs, for example:

```sh
"$next" wharfie service install --reset-schedule morning nightly
```

Added or changed schedules start at handoff, removed schedules stop and
unchanged ones keep their progress. Check time zone rules and make a
[backup](#back-up-and-restore-one-application) before upgrading. Each rollback
is another handoff, with its own reset decision. It keeps intervening work.
Running the same build again updates changed plain settings, starts a stopped
job or checks the existing worker. After a lost reply you can repeat the
same install with the same settings and options. Omit `--adopt` and
`--reset-schedule` when changing settings on an installed revision.

For a revision change, the installer pauses admission, lets the current
worker finish queued work, unloads the job and waits for `readyForHandoff`.
It refuses a manual owner, an operator's pause, uncertain work or a
[runtime job that can't go on](#runtime-jobs-across-revisions) in the new
build. The other recurring jobs keep their due times and history.
Check `wharfie admission status` for blockers, including
`quiescence.jobBlockers` for runtime jobs. If work doesn't drain in
30 seconds, the installer resumes its own pause without stopping the worker.
Don't run other service or admission commands during the change.

**After interruption**, check `wharfie admission status` and rerun the command
with the same root. Before handoff the installer can restore the old job and
resume its pause. After handoff the new revision is already selected, even
if bootstrap or `doctor --require-worker` failed. Repair the settings or job
and retry `service install` with that revision. The installer checks that the
healthy worker's PID and epoch belong to the loaded job. It never reverses a
handoff on a failed health check. If a stop times out, the worker can still
exit later. The installer keeps its recovery receipt. Check `worker-status`
and rerun `service uninstall` to finish removal, or `service install` with
the selected executable to bring it back. Install can finish an interrupted
drain and start the worker again even when the drain exits successfully.

**Uninstall** with `"$app" wharfie service uninstall`. It drains active
attempts, removes the login job and reopens admission. Like a settings-only
update, it keeps the selected revision. Queued work, timers, signal waits,
uncertain outcomes, schedules, run history and saved executables remain.

**Existing manual job.** To switch from the unedited generated plist below,
run `"$next" wharfie service install --adopt "$app"` with the absolute path
to the trusted, still-installed executable. This runs its `service launch-agent`
and requires an exact match, including settings. Put `--reset-schedule` last
if needed. `service uninstall --adopt "$app"` can remove such a job directly.
For a live job the service lock must be held. Older workers may leave the
lock empty; a recorded PID and epoch must match the job and store.
For an older executable without `service install`, use the
[manual rollback procedure](#upgrade-or-roll-back) after uninstalling the
managed job.

### Generate and manage the job yourself

For manual management, put the final signed executable at its permanent
path. As the logged-in user, create a LaunchAgent for the app ID (here
`steady-file-rs`).

```sh
mkdir -p "$HOME/Library/LaunchAgents"
job="$HOME/Library/LaunchAgents/io.wharfie.steady-file-rs.plist"
"$app" wharfie service launch-agent > "$job"
plutil -lint "$job"
launchctl bootstrap "gui/$(id -u)" "$job"
"$app" wharfie doctor --require-worker
```

The job pins the data root and executable revision. It starts at login and
restarts after a failed exit. To stop it for an update, run
`launchctl bootout "gui/$(id -u)" "$job"` and check for `IDLE`. After
handoff, regenerate the plist with the selected binary and bootstrap it
again. Check file permissions from the actual login job.

Starting the job starts the worker. To also run a workflow once per GUI
login, add `"runAtLogin": true` to a schedule with `"overlap": "coalesce"`.
The worker checks that it belongs to the logged-in user's macOS Aqua session
before taking ownership. A Linux worker, a root process or a session that
cannot be verified will refuse to start with that schedule.

An admission pause or an unfinished run delays the login work. If a calendar
occurrence is due, the latest one satisfies the login too. Otherwise the
worker starts a login-only run. `trigger-status` shows `latest.loginMode`
as `catch-up` or `only` when applicable. Restarting the worker, resetting a
schedule or changing revisions does not repeat a consumed login. Sessions
that no worker observed are not replayed.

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
writer policy. Check [stores from earlier builds](#stores-from-earlier-builds)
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

Keep both binaries at distinct permanent paths. New runs use the selected
revision. Completed runs keep their original plan, revision and result.
Upgrading and rolling back use the same operation, with the roles reversed.
Before switching from a v0.0.19 or older build, check the
[v0.0.19 compatibility boundary](#stores-from-earlier-builds) and back up with
the old executable first. A v0.0.19 executable cannot find a new `wharfie/`
store or read a retained `Retried` workflow event, even after completion.
Do not switch back to it in either case.

1. With the **current** binary, run `wharfie admission status`. Record
   `recorded.revisionId` and `version`. Pause with that version:

   ```sh
   "$app" wharfie admission pause --if-version VERSION
   ```

2. Pause also freezes due job admissions. Compatible recurring reads go on in
   the next revision. Check other jobs with
   [`quiescence.jobBlockers`](#runtime-jobs-across-revisions). A stopped
   backup retains job definitions, inputs, due times and progress.

   Leave the worker running until `admission status` shows
   `quiescence.runsQuiescent: true`. Pause blocks new submissions, not
   existing work. Deliver pending signals, let timers fire and resolve
   uncertainty before switching. If you abandon the update, use the current
   binary's `admission resume --if-version PAUSED_VERSION`.

3. Stop the service. Check `admission status` again. Require `PAUSED`,
   `quiescence.readyForHandoff: true` and the expected `pausedRevisionId`.
   Use the **new** `version` from the pause, not the one you started with.
   Make a backup before switching.
4. With the **candidate** binary for the same app ID, run
   `"$next" wharfie admission status`. Check `scheduleError` and review
   `resetSchedules` and `quiescence.jobBlockers`. Only the candidate knows
   which jobs it can run. Missing progress blocks handoff and resume; check the
   selected revision and recover the original store before proceeding.
   Compare the two binaries' `trigger-status` time zone data as well.

   If `resetSchedules` is empty:

   ```sh
   "$next" wharfie admission handoff --from-revision PAUSED_REVISION --if-version PAUSED_VERSION
   ```

   Otherwise, append `--reset-schedule` followed by **exactly** the listed
   IDs, for example `--reset-schedule morning nightly`. This acknowledges
   that added or changed schedules start at the handoff boundary and removed
   schedules stop. They won't catch up on earlier missed minutes. Review
   this list again on rollback. Unchanged schedules carry their last decided
   minute even if no worker starts between two handoffs.

   A successful handoff advances the epoch, fences the old binary and reopens
   admission. If the response is lost, inspect `admission status` before
   proceeding. Never reuse an old run name for a different revision.

5. Regenerate the unit with `"$next" wharfie service unit`, replace the
   previous unit, run `systemctl --user daemon-reload` and start the service.
   Check `"$next" wharfie doctor --require-worker`. For rollback, pause the
   new revision and hand off to a compatible saved executable. If the store
   has crossed the [v0.0.19 compatibility boundary](#stores-from-earlier-builds),
   hand off to a compatible newer build instead, or fence the source and
   restore your pre-upgrade v0.0.19 backup into a nonexistent root—restoring a
   pre-upgrade snapshot drops work recorded since the backup and does not undo
   later external effects.

## Back up and restore one application

By default the unencrypted archive contains only the control store and its
bound application-state store, if any. To include your app's own SQLite
databases, add a top-level field to the **embedded Rust manifest**:

```json
{ "backup": { "sqlite": ["app/library.sqlite", "app/search.db"] } }
```

This changes the revision. Declare the files before deployment or use the
[handoff procedure](#upgrade-or-roll-back). The app must create and use those
databases under `WHARFIE_DATA_ROOT`; the declaration neither creates them nor
changes the activity environment. All declared files are required on export.
Other files, the executable, service units, loose transcripts and
[external tools](#install-external-tools-and-sign-in) with their logins are excluded.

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
[`waitForFullWake`](#wait-for-full-wake-on-macos) gate.

These commands can execute work, so they need every
[activity setting](#configure-activity-settings) before they take over. To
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
[store from an earlier build](#stores-from-earlier-builds)):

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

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

The root holds SQLite databases and private attempt transcripts under
`rust-demo/`. This on-disk directory name is retained for compatibility.
Each app ID has its own queue. Keep the exact executable, including signing
and stripping, with its data. A different filename is fine; different bytes
mean a different revision. The Node host uses a different store.

## Choose how to run work

- `run --name NAME -- ARG...` owns the store in the foreground until the run
  stops. It needs an idle store with an empty queue. Use `--workflow ID --input
JSON` instead of `-- ARG...` to bypass the mapper, or `--activity ID --input
JSON` to invoke one activity.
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

## Install a Linux service

With a systemd user manager, place the executable at its permanent absolute
path before generating the unit. The unit pins the executable revision and
data root. Use a unique unit name for each installation.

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
`UNCERTAIN`. Starting another worker does not retry it.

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
in `$WHARFIE_DATA_ROOT/rust-demo/attempts/`:

```sh
"$app" wharfie reconcile --name NAME --reconciliation-id review-1 \
  --evidence-file /absolute/path/to/attempt.frames --confirm-runner-stopped
```

The resident checks the original fence, attempt, ordered frames and terminal
outcome. A valid success can queue the next step without rerunning the
activity. A partial or foreign transcript cannot settle the attempt.
Keep the same reconciliation ID and evidence when retrying a lost response.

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

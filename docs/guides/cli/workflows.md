# Start a durable workflow

[CLI and runtime reference](../cli-reference.md) · Node host

Persist a bounded linear workflow from its source manifest with a stable start
identity:

```bash
wharfie ops start --workflow <workflow-id> --dir ./path/to/app \
  --idempotency-key <stable-key> --input '{"who":"cli-user"}'
```

The packaged form is bound to its embedded app and revision and has no `--dir`
override:

```bash
<app> wharfie start --workflow <workflow-id> \
  --idempotency-key <stable-key> --input '{"who":"cli-user"}'
```

`start` uses the same authenticated resident-or-short-lived-owner boundary as
[`submit`](activities.md). It atomically persists the immutable plan, workflow input, initial
cursor, exact activity/timer/signal activation, and any runnable work row. An
exact retry of the same stable key and request returns the retained run with
`reused: true`; changing the workflow, input, caller metadata, or immutable app
revision conflicts. Output contains only safe run, revision, workflow, cursor,
activation kind, and activation lifecycle fields. It does not echo inputs or
internal payload references. After creation, you can [cancel the run](recovery.md#cancel-a-run).
To continue a signal wait,
[deliver the current signal](signals.md).

## Run a schedule now

`run-now` starts a coalescing schedule's sealed work or joins its active run,
so a manual request and a due minute share one durable run:

```bash
wharfie ops run-now --schedule <schedule-id> --dir ./path/to/app \
  --idempotency-key <stable-key> --json
<app> wharfie run-now --schedule <schedule-id> \
  --idempotency-key <stable-key> --json
```

It needs the running application worker and never starts work without it.
Repeating a key returns its original run. Exit `2` means nothing was recorded;
exit `1` means unconfirmed, so repeat the same key. See
[Run a schedule now](../run-now.md) for every outcome and reason.

## Limit one workflow activity

Set `timeoutMs` on an activity step in the v4 manifest to give each physical
attempt a budget. For example:

```js
{
  id: 'page',
  kind: 'activity',
  activity: 'read-page',
  input: { kind: 'workflow-input' },
  timeoutMs: 60_000,
}
```

The budget is an integer from 1 through 2⁵² milliseconds. It starts at the
durable `STARTED` event and includes loading the activity. It excludes time
spent in the queue or starting a packaged worker before the claim. The sealed plan fixes the budget. Handlers can check
`runtime.invocation.deadlineUnixMs` and pass `runtime.signal` to cooperative
operations. Grace, worker termination and cleanup can extend past the deadline.
Omitting `timeoutMs` keeps the existing behavior.

`inspect --json` shows the absolute `deadlineUnixMs` on each timed attempt.
A verified expiry ends the run as `FAILED` with invocation
`terminalType: "deadline-exceeded"`. No successor or retry is scheduled.
`output --confirm-sensitive-output` includes the structured deadline error.
If a worker ignores the signal and no verified transcript closes, the run
stays `BLOCKED`: an attempt diagnostic of `deadline-exceeded` records a
watchdog observation only. A timeout does not undo writes or stop arbitrary
subprocesses.

## Run a packaged workflow in the foreground

When the manifest declares `cli.durable`, the packaged top-level `run` command
is the shortest interactive durable path:

```bash
<app> wharfie run --name greet-ada -- Ada
```

`--name` is required and is the stable identity used to reopen the run. The
arguments after `--` are application arguments; Wharfie maps them through the
manifest's durable adapter, temporarily hosts the exact revision when no
resident is active, and otherwise follows the matching resident. Repeating the
same artifact, name, arguments, and data root either follows a live matching
resident or rehosts the run after graceful release or when no ACTIVE authority
remains. It reports retained steps without rerunning them. `SIGINT` and
`SIGTERM` drain the foreground host without recording durable cancellation,
print the exact resume command, and exit with 130 and 143 respectively. An
abrupt `SIGKILL` can leave an ownerless authority ACTIVE, so a bare repeat fails
closed until an operator retains the exact inspection, independently confirms
replacement, and performs the explicit confirmed takeover-and-release.
Packaged `start` remains admission-only, and packaged `worker` remains the
explicit long-lived resident.

When `run` hosts the workflow itself, it drives **only that name**, including
its timers and recovery. It does not activate schedules, advance missed
minutes, start webhook listeners or pick up other queued work. Another
invocation can follow the same name, signal it or cancel it. Start a separate
workflow or submit a manual activity after the temporary host exits, or use
`wharfie worker` to serve the entire application.

The temporary host still checks all unresolved writers. If another attempt
fences the named workflow, the workflow stays queued and the host reports
the conflict. If the named workflow itself becomes `BLOCKED`, `run` exits
with status 1 so the operator can inspect and recover it. Neither outcome
creates a terminal result.

Direct packaged activity execution is now nested under `activity`:

```bash
<app> wharfie activity run --activity greet \
  --idempotency-key <stable-key> --input '{"name":"Ada"}'
```

The source equivalent remains `wharfie ops run`. The old packaged
`<app> wharfie run --activity ...` form is not supported because top-level
`run` now owns the named default-workflow handoff.

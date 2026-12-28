# Run a schedule now

`run-now` starts the work of one declared schedule without waiting for its
next minute. If that work is already active, the request joins it. A button in
a dashboard and a due calendar minute therefore share one durable run, whichever
arrives first.

```bash
wharfie ops run-now --schedule refresh --idempotency-key click-42 \
  --dir ./path/to/app --json
<app> wharfie run-now --schedule refresh --idempotency-key click-42 --json
```

The schedule must use `overlap: 'coalesce'`, and the application worker for
the same revision must be running on this computer. Workflow and input come from
the sealed schedule. There is no option to change them; use
[`start`](cli-reference.md#start-a-durable-workflow) for other input.

## Choose a key

Use one new key per action, such as one per click, and repeat it for every
retry of that action.

- **The same key** always returns the run it first named, including after that
  run completed or failed, after a restart and while admission is paused. It
  never starts anything twice, so repeat it after a timeout.
- **A new key** joins the active run. If nothing is active, it starts new work.
- **A key used for another schedule or revision** is refused with
  `key-conflict` and reports the run it already names.
- Any other refusal records nothing. Repeat the key once the reason is gone.

## What a request does

| When the request arrives                                 | Result                                                             |
| -------------------------------------------------------- | ------------------------------------------------------------------ |
| Nothing active, no minute due                            | Starts a run. The calendar keeps its place.                        |
| Nothing active, a minute is due but not yet seen         | Starts that minute's run and records its skipped minutes as usual. |
| Active run, including one waiting on a timer             | Joins it.                                                          |
| Active run is `BLOCKED`                                  | Refused, `active-run-blocked`. Reconcile or retire the run first.  |
| Active run is being cancelled                            | Refused, `active-run-cancelling`. Repeat once it settles.          |
| Last run completed, failed, was cancelled or was retired | Starts a run.                                                      |
| Admission is paused or a release is changing             | Refused, `admission-closed`. Known keys still answer.              |

When a minute comes due while a requested run is still active, the calendar
records that minute against the same run. This happens once per run. Later
minutes stay pending and start a new run after it settles, as they do behind
any [coalescing run](application-structure.md).
If the requested run blocks, starts cancelling or settles first, the minute
stays due. No minute is lost and none is recorded twice.

Some work is deliberately separate:

- Other schedules neither wait for this run nor join it, even when they use the
  same workflow. Runs created by `start`, `run` or a webhook are never joined.
- A run of an older revision is never joined. Switching revisions through
  [admission handoff](cli-reference.md#pause-drain-and-switch-revisions)
  requires that work to settle first.
- A login refresh (`runAtLogin`) waits for an active requested run and then
  makes its own run. A request can join a login run.
- `overlap: 'allow'` admits independent runs, so there is no single active run
  to join. Those schedules are refused and otherwise unchanged.

Joining shares the outcome too. If the shared run fails, both the request and
the calendar minute report that failure. Neither retries on its own.

## Read the result

`--json` writes one `wharfie.run-now` report with `schemaVersion: 1` and always
the same fields. Times are Unix milliseconds.

| Field                                             | Meaning                                                                                                    |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `outcome`                                         | `created`, `joined` or `replayed` when a run is named; otherwise `refused`, `unavailable` or `unconfirmed` |
| `reason`                                          | Null when a run is named, otherwise a code below                                                           |
| `runId`, `status`                                 | The named run and its current status. A refusal can name the run that caused it. Otherwise null.           |
| `origin`                                          | What created the run: `manual`, `calendar` or `login`                                                      |
| `scheduledAt`                                     | The calendar or login minute that created it; null for `manual`                                            |
| `requestId`                                       | A digest of the application and key. The key itself is not printed or stored.                              |
| `appId`, `revisionId`, `scheduleId`, `workflowId` | The exact work requested. `workflowId` is null for an unknown schedule.                                    |

| Exit | Meaning                                                                            |
| ---- | ---------------------------------------------------------------------------------- |
| `0`  | `created`, `joined` or `replayed`. Check `status`; a replayed run may have failed. |
| `2`  | `refused` or `unavailable`. This request recorded nothing.                         |
| `1`  | `unconfirmed`, or an error on stderr. Repeat the same key to learn the decision.   |

Without `--json`, the command prints one line: on stdout when a run is named,
otherwise on stderr.

`refused` reasons are `unknown-schedule`, `requires-coalesce`, `key-conflict`,
`active-run-blocked`, `active-run-cancelling`, `admission-closed`,
`schedule-not-ready` (the worker has not bound its calendars yet),
`foreground-worker` (only one foreground run is hosted) and `busy` (the active
run changed on every attempt).

`unavailable` reasons are `no-worker`, `worker-not-ready`,
`worker-unreachable`, `worker-revision-mismatch` and `worker-not-accepting`.
The command never starts work itself when no worker accepts it: only the
calendar's owner can order a request against a due minute. Use
[`doctor`](operator-status.md#check-an-unattended-worker) to check the worker.

`unconfirmed` reasons are `no-reply` and `worker-error`.

Follow the run from either side with `inspect --run-id <runId> --json`. The
calendar's `last.runId` in `admission status --json` names the same run once a
minute has joined it.

## Stored records and other builds

A decision is one transaction in the control store. It compares the worker's
ownership, the coordinator, the admission version, the schedule cursor and the
exact state of the active run. A crash leaves either the whole decision or
nothing.

Each decision has a second record that reserves the key. Each manual hold is
also indexed by the exact calendar version it holds. If a record is missing
or disagrees with its index, stop and check the store rather than trying a
new key. Backup and restore check the originating request even if the schedule
has never reached a calendar minute. These checks cannot detect loss of the
entire store or a rollback to an older, internally consistent copy.

Another Wharfie build is another application revision, including one built
before this feature. To upgrade or roll back, use
[admission handoff](cli-reference.md#pause-drain-and-switch-revisions). It
requires requested runs to settle first and carries the calendar over. An older
build can inspect the paused store and take it over, but its `last` leaves out
a minute that joined a requested run.

If you switch builds without a handoff while a requested run is active, the
other build starts its own calendar. It does not join that run, so the next
minute can start a second one.

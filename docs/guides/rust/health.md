# Check health and find a run

[Write an application in Rust](../rust-applications.md) · [Operate the Rust resident](../rust-operations.md)

Set `app` to your Rust executable. Use the same account and private
`WHARFIE_DATA_ROOT` as the worker.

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

## Find a schedule that keeps failing

**Not in v0.0.20.** To try this, [pin both crates to a newer commit](../rust-applications.md#write-the-program).

A healthy worker can keep starting a schedule whose runs all fail. `doctor`
doesn't report that. List the schedules the worker has observed, then set
thresholds for all of them or just one. Replace `nightly` with an ID from
the `--human` output:

```sh
"$app" wharfie trigger-status --human
"$app" wharfie trigger-status --max-consecutive-failures 3 --max-success-age 24h
"$app" wharfie trigger-status --schedule nightly --max-success-age 2d
```

If `--human` says `No worker has observed a schedule.`, check the worker
and its [schedule configuration](triggers.md#operate-schedules-and-webhooks).
An unfiltered check can pass with an empty list. Selecting an unobserved
schedule with `--schedule` exits 1, even if the manifest declares it.

Output is JSON unless you add `--human`. An age is a positive whole number
of minutes, hours or days (`90m`, `24h`, `7d`). With a threshold, the command exits 2 if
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
[yourself](../rust-operations.md#protect-writers-and-settle-unknown-outcomes).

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
  [pruned](../rust-operations.md#prune-old-runs) (`pruned`, for any schedule of this store) or if
  the schedule's progress moved (`reset-or-handoff`). Retained outcomes from
  before a reset or handoff still count. If `lastSuccessKnown` is false, a null
  `lastSuccess` means unknown, not never, and there may have been more
  consecutive failures.

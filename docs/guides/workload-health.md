# Report whether an application's work is current

Workload health is available in the development checkout with the Node
runtime. The published v0.0.17 preview rejects `workloads` in a manifest.

[`doctor`](operator-status.md#check-an-unattended-worker) tells you whether the
worker process is healthy. A healthy worker can still have old or incomplete
results. Declare a workload and have its activity report progress, and
`status` shows that too.

## Declare a workload

Add `workloads` to `wharfie.app.js`. Each entry names one source of runs and
the oldest full result you accept:

```js
import { defineApp } from '@wharfie/wharfie/app';

export default defineApp({
  id: 'catalog',
  main: './cli.js',
  activityModule: './activities.js',
  activities: { refresh: {} },
  workflows: {
    sync: {
      steps: [
        {
          id: 'refresh',
          kind: 'activity',
          activity: 'refresh',
          input: { kind: 'workflow-input' },
        },
      ],
    },
  },
  schedules: {
    hourly: {
      cron: '0 * * * *',
      workflow: 'sync',
      input: {},
      missed: 'latest',
      overlap: 'coalesce',
    },
  },
  workloads: {
    catalog: { schedule: 'hourly', maxAgeMs: 2 * 60 * 60 * 1000 },
  },
});
```

| Source     | Runs it covers                                         | Which result reports     |
| ---------- | ------------------------------------------------------ | ------------------------ |
| `schedule` | Runs that schedule started                             | The workflow's last step |
| `workflow` | Starts outside a schedule, such as the CLI or webhooks | The workflow's last step |
| `activity` | Direct durable runs, such as `ops submit`              | The activity itself      |

On workers that support `run-now`, running a schedule manually counts toward
that schedule, even when no calendar minute is due. It never counts as a direct
start of the workflow, even if you haven't declared a workload for the schedule.

A [local MCP tool](cli-reference.md#serve-local-mcp-tools) that starts a
workflow counts toward that workflow's workload. An MCP tool that calls an
activity directly doesn't create a durable run, so it doesn't update a workload.

The last step must be an activity. If an earlier step does the work, pass its
output to the last step and report from there. Declare 1 to 32 workloads, with
each source used once.

`workloads` is part of the manifest, so adding or changing it creates a new
revision. Apps without it keep the same manifest and `status` output.

## Report progress

Return `workloadProgress()` from the reporting activity, or spread it into the
result you already return:

```js
import { workloadProgress } from '@wharfie/wharfie/app';

export async function refresh() {
  const startedAt = Date.now();
  const batch = await refreshSomeRecords(); // your code
  return {
    ...workloadProgress({
      checkedThrough: startedAt,
      counts: {
        completed: batch.completed,
        failed: batch.failed,
        deferred: batch.deferred,
        remaining: batch.remaining,
      },
      reasonCodes: batch.remaining ? ['batch-limit'] : [],
    }),
  };
}
```

- **`checkedThrough`** is the time, in whole Unix milliseconds, through which
  you verified the source. Take it before you read, not after. Use `null` only
  for incomplete work that verified nothing.
- **`counts`** are nonnegative integers for this run. `completed` is required
  and the others default to zero. `failed` was tried and didn't work,
  `deferred` was left for a later run, and `remaining` is known work this run
  never reached.
- **`reasonCodes`** holds up to four of `access-denied`, `batch-limit`,
  `incomplete`, `invalid-data`, `rate-limited`, `retry-pending`, `time-budget`
  and `unavailable`.

A report is **full** when `failed`, `deferred` and `remaining` are all zero and
there are no reason codes. Otherwise it is **partial**. A run that found
nothing to do is full.

If you use [`runResumableBatch`](resumable-batches.md#read-the-result), map
its result to these fields. A pass can end with `reason: 'exhausted'` and
still have `changed`, `blocked`, `uncertain` or `deferred` items. Report
those as incomplete. If the pass stopped at a limit and you don't know how
many items remain, use `batch-limit` or `time-budget` in `reasonCodes`.

`workloadProgress()` throws a `TypeError` for an invalid report, which fails
the activity like any other exception. Omit a count you don't have. Passing
`undefined` is an error rather than zero, even where TypeScript allows it, so a
misspelled property can't report full success. The helper doesn't compare
`checkedThrough` with the clock, so clock skew can't fail finished work.

The helper only builds this JSON member, so you can also write it yourself.
Every field is required and no others are allowed:

```json
{
  "wharfieWorkloadProgress": {
    "schemaVersion": 1,
    "checkedThrough": 1795608000000,
    "counts": { "completed": 40, "failed": 0, "deferred": 2, "remaining": 0 },
    "reasonCodes": ["rate-limited"]
  }
}
```

## Read the result

```sh
./my-app wharfie status
./my-app wharfie status --json
wharfie ops status --dir ./path/to/app --json
```

```text
Workloads (inspecting revision): 1
  catalog (schedule hourly): partial · rate-limited
    last finished run: 2026-11-25T12:00:04.000Z · checked through 2026-11-25T12:00:00.000Z · 40 completed, 0 failed, 2 deferred, 0 remaining
    last full success: 2026-11-25T11:00:05.000Z · checked through 2026-11-25T11:00:00.000Z
```

The state comes from the newest finished run of the inspecting revision. The
first match wins:

1. **`unknown`**: no run has finished (`no-finished-run`), or the newest one is
   dated after now or before its own start (`clock-moved-back`).
2. **`failed`**: that run failed (`run-failed`).
3. **`unknown`**: that run was cancelled (`run-cancelled`) or retired without a
   known outcome (`run-retired`), or it completed with no report
   (`report-missing`), a malformed one (`report-invalid`) or a
   `checkedThrough` later than its own finish (`report-in-future`).
4. **`partial`**: its report is partial.
5. **`stale`**: its report is full, but `checkedThrough` is more than
   `maxAgeMs` ago.
6. **`current`**: its report is full and recent enough.

"Newest" means started last: by scheduled minute for a calendar occurrence
(including a catch-up at login), and by acceptance time for login-only runs,
`run-now` when no minute is due, and other starts. An older run that finishes
late doesn't replace a newer result. If two
runs started together, the worse outcome counts.

With `--json`, each `workloads[]` row has these fields. Times are Unix
milliseconds, and every field is always present:

| Field                                                              | Meaning                                                                          |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------- |
| `workloadId`, `scheduleId`, `workflowId`, `activityId`, `maxAgeMs` | The declaration. `scheduleId` and `workflowId` can be `null`                     |
| `state`, `reasonCodes`                                             | The state above, with the reported codes or the reason for `failed` or `unknown` |
| `stale`                                                            | Whether the last **full** success is too old, in any state. `null` without one   |
| `lastRunId`, `lastFinishedAt`, `checkedThrough`, `counts`          | The newest finished run. The last two are `null` without a usable report         |
| `lastFullSuccessAt`, `lastFullCheckedThrough`                      | The newest full success, which a later partial or failed run doesn't erase       |

## Decide what to do

If a workload is failed, partial or unknown after a run, `nextSteps` includes
an `inspect-workload` command for one such run, a failed one first. `inspect`
shows which step ended and how, but leaves out errors and results. To see why,
read the run's output privately, since it can contain secrets:

```sh
./my-app wharfie output --run-id "$run_id" --confirm-sensitive-output --json
wharfie ops output --app-id catalog --run-id "$run_id" --confirm-sensitive-output --json
```

| Result                                                 | What to do                                                                                                  |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| `failed`                                               | Read the error in the output, fix the cause, then start another run or wait for the next one                |
| `partial`                                              | Read the counts and reason codes. Act if later runs stay partial or `stale` isn't `false`                   |
| `stale`                                                | Runs aren't finishing, or they verify old data. Run `doctor`, then check **Durable work** and **Calendars** |
| `no-finished-run`                                      | Expected after an upgrade until the next run finishes. After that, treat it like `stale`                    |
| `run-cancelled`, `run-retired`                         | An operator ended the run. Check what it changed, then start another run or wait for the next one           |
| `report-missing`, `report-invalid`, `report-in-future` | The run completed, but its report is unusable. Compare the output with [the format](#report-progress)       |
| `clock-moved-back`                                     | Check the host's clock                                                                                      |

`doctor` prints the same rows, but they never change `healthy`, `issues` or its
exit code. `status` also exits zero whatever the workload states are.

To alert, check for any `workloads[].state` other than `current`, and for a rise
in `work.blocked`, because a blocked run changes no workload. Don't alert on
`stale` alone: it stays `null` until the revision has a full success.
After an upgrade, allow time for one run to finish before you alert on
`no-finished-run`.

## What changes the state

- **A failure after a success** shows `failed`. The last full success stays
  visible, and `stale` still tells you whether that data is too old.
- **A later full run** clears `failed`, `partial` and `unknown`.
- **A run in progress, waiting or blocked** hasn't finished, so it changes
  nothing here and appears under **Durable work**. A `current` workload still
  becomes `stale` with age, but `failed`, `partial` and `unknown` stay as they
  are. A blocked run needs an operator to
  [reconcile or retire it](cli-reference.md#retire-an-unknown-workflow-outcome).
  With `overlap: 'coalesce'`, it also holds back that schedule's later runs.
- **An upgrade** starts at `unknown` until the new revision finishes a run,
  which can take a full schedule interval. Any change to the app, its
  dependencies or Wharfie makes a new revision, and results never carry over
  between revisions. Run `status` with the old build to see its history.
- **Missing history**, such as a new data root, shows `unknown`. Wharfie
  doesn't prune run history. If records are removed, the state comes from what
  is left and is never filled in.
- **A clock that moves backwards** shows `unknown` until the clock passes the
  recorded finish. A run recorded as finishing before it started, or as
  created before its scheduled minute, stays `unknown` until a newer run
  finishes. Runs have no shared order besides their recorded start, so if the
  clock was set back between two runs, the earlier one can still count as
  newer. Schedules are safer here because they compare scheduled minutes.

## Privacy and cost

`status` uses only the report member of verified, committed results. Source
status loads your manifest, but it doesn't invoke activities to check progress.
Workload rows print only the declared IDs, state, times, counts, listed reason
codes and run IDs. The rest of the result, logs, errors and inputs stay out.
Don't put private names in workload, schedule, workflow or activity IDs:
those are printed.

Progress is collected during the history scan `status` already makes, one page
at a time, with no extra payload reads. That works while a worker holds the
store. The scan still slows as history grows, so
[poll sparingly](operator-status.md#automate-a-read).

# Report whether an application's work is current

Workload health is in the development checkout, not the published v0.0.17
preview, which rejects `workloads` in a manifest.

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

The last step must be an activity. If an earlier step does the work, pass its
output to the last step and report from there. Declare 1 to 32 workloads, with
each source used once.

`workloads` is part of the manifest, so adding or changing it creates a new
revision. Apps without it keep their revision ID and `status` output.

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

- **`checkedThrough`** is the time, in Unix milliseconds, through which you
  verified the source. Take it before you read, not after. Use `null` only for
  incomplete work that verified nothing.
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

`workloadProgress()` throws a `TypeError` for an invalid report, which fails
the activity like any other exception. It doesn't compare `checkedThrough` with
the clock, so clock skew can't fail finished work.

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

"Newest" means started last: by scheduled minute for a schedule, and by
acceptance time otherwise. An older run that finishes late doesn't replace a
newer result.

With `--json`, each `workloads[]` row has these fields. Times are Unix
milliseconds, and every field is always present:

| Field                                                              | Meaning                                                                          |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------- |
| `workloadId`, `scheduleId`, `workflowId`, `activityId`, `maxAgeMs` | The declaration. `scheduleId` and `workflowId` can be `null`                     |
| `state`, `reasonCodes`                                             | The state above, with the reported codes or the reason for `failed` or `unknown` |
| `stale`                                                            | Whether the last **full** success is too old, in any state. `null` without one   |
| `lastRunId`, `lastFinishedAt`, `checkedThrough`, `counts`          | The newest finished run. The last two are `null` without a usable report         |
| `lastFullSuccessAt`, `lastFullCheckedThrough`                      | The newest full success, which a later partial or failed run doesn't erase       |

If a workload is failed, partial or unknown after a run, `nextSteps` includes
an `inspect-workload` command for that run.

`doctor` prints the same rows, but they never change `healthy`, `issues` or its
exit code. `status` also exits zero whatever the workload states are. To alert
on them, check `workloads[].state` and `workloads[].stale`.

## What changes the state

- **A failure after a success** shows `failed`. The last full success stays
  visible, and `stale` still tells you whether that data is too old.
- **A later full run** clears `failed`, `partial` and `unknown`.
- **A run in progress, waiting or blocked** hasn't finished, so the state
  doesn't change. It appears under **Durable work**. If it stays there, the
  workload becomes stale.
- **An upgrade** starts at `unknown` until the new revision finishes a run.
  Results never carry over between revisions. Run `status` with the old build
  to see its history.
- **Missing history**, such as a new data root, shows `unknown`. Wharfie
  doesn't prune run history. If records are removed, the state comes from what
  is left and is never filled in.
- **A clock that moves backwards** shows `unknown` until the clock passes the
  recorded finish. A run recorded as finishing before it started stays
  `unknown` until a newer run finishes. Runs have no shared order besides
  their recorded start, so if the clock was set back between two runs, the
  earlier one can still count as newer. Schedules are safer here because they
  compare scheduled minutes.

## Privacy and cost

`status` reads only the report member of verified, committed results. It never
runs your code, and it prints only the declared IDs, times, counts, listed
reason codes and run IDs. The rest of the result, logs, errors and inputs stay
out. Don't put private names in workload, schedule, workflow or activity IDs:
those are printed.

Progress is collected during the history scan `status` already makes, one page
at a time, with no extra payload reads. That works while a worker holds the
store. The scan still slows as history grows, so
[poll sparingly](operator-status.md#automate-a-read).

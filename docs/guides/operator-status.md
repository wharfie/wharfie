# Check an application's status

v0.0.19 and later include `status` and `doctor`. With v0.0.17, use
`service status` and `inspect`.

Run `status` as the storage owner, using the same local LMDB configuration
as the worker. The packaged command reads the embedded application and uses
its `WHARFIE_DATA_ROOT` (or the account default). From source, use the same
checkout and control-store settings as `ops worker`.

```sh
./my-app wharfie status
./my-app wharfie status --json
wharfie ops status --dir ./path/to/app --json
```

For an active deployment, set `deployment_id` to the deployment instance
ID from `apply` and pass the **inner** operator namespace after `--`:

```sh
./my-app wharfie deployment exec --deployment-instance "$deployment_id" -- wharfie status --json
```

Use the same deployment journal `--data-root` as `apply` if configured
(before `--`). This checks the committed guest artifact, which must include
`status`. `deployment exec` requires an exact healthy service. If that check
fails, use `deployment status --deployment-instance "$deployment_id" --json`
and the [remote recovery guide](remote-recovery.md).

## Read the result

- **Readiness** is a current observation. `READY` means the application
  worker answered an authenticated probe for its owning session, matching
  the recorded ready revision and active coordinator. `FOREGROUND_ONLY`
  means a temporary host is serving just its named workflow. It does not
  drive schedules. `UNKNOWN` means readiness wasn't confirmed, including
  when a worker is starting, draining, unreachable or lacks this probe.
  Neither a recorded `READY` nor an old heartbeat establishes liveness or
  death. Never replace a coordinator based on this report.
- **Revisions** can differ. Compare the inspecting build with the live
  serving revision, recorded systemd selection, and local admission
  selection. The latter is unset before the first selection and during a
  pause. A worker can be ready while admission is closed. Review
  [pause and handoff](cli-reference.md#pause-drain-and-switch-revisions)
  before changing revisions. `service status --json` checks systemd and
  installation integrity on the guest.
- **Active dispatch** is the responding worker's current run, if any.
  **Durable work** covers all revisions of this app. An in-progress record
  may outlive the process. A waiting workflow needs its timer or signal. An
  elapsed timer counts as runnable: it needs a worker, not more time.
  Runnable work can still be held. Only a worker serving the same revision
  dispatches it, and an uncertain or started writer holds later work in its
  [writer group](application-structure.md#fence-new-writers-after-an-uncertain-attempt).
  A blocked run needs inspection and may have uncertain external effects.
  Use `inspect --run-id <id> --json` to check the current step and attempt
  before intervention. The first 20 switch blockers are shown, prioritizing
  blocked runs and signal waits. Use `list --json` and its cursor for more.
- **Calendars** belong to the inspecting build. Repeat with the serving
  build if revisions differ. `due` is the latest unconsumed matching minute;
  `earlierDueCount` counts earlier pending matches. `next` is a forecast,
  not an admission promise. Inactive or different bindings show a forecast
  only. A transferable binding uses the paused predecessor's horizon.
  `coalescing` means the current schedule uses `overlap: 'coalesce'` and
  the exact run at its cursor is still `RUNNING`. That includes a run
  started at login or waiting for a timer or signal. `overLimit` means
  catch-up exceeded 366 days; a null `next` means no match within the search
  window. Calendar times exclude login triggers.
- **Workloads** appear only if the app declares them. They show whether its
  results are current, partial, stale, failed or unknown. See
  [workload health](workload-health.md).

## When the next workflow step cannot start

If the next activity's input and caller metadata together exceed 983,040
encoded JSON bytes, or a timer's due time exceeds the safe integer range,
only that run fails. The previous activity completed, the timer fired or
the signal was accepted. Its output is retained. Retrying the same delivery
or start returns the recorded decision.

```sh
./my-app wharfie inspect --run-id "$RUN_ID" --json
./my-app wharfie output --run-id "$RUN_ID" --confirm-sensitive-output --json
```

In `inspect`, `run.status` is `FAILED` and the cursor names the successful
step. Its disposition is `ACTIVITY_SUCCESSOR_FAILED`, `TIMER_SUCCESSOR_FAILED`
or `SIGNAL_SUCCESSOR_FAILED`. In `output`,
`terminal.error.details.stepId` names the step that could not start and
`terminal.error.message` explains why. Keep this output private: it includes
unredacted step results.

**Rollback:** Older binaries may not read larger activity outputs or these
cursor dispositions. Use a compatible build for both the worker and operator
commands when rolling back against this store.

## Automate a read

`--json` emits one `wharfie.operator-status` document, `schemaVersion: 1`,
`authority: "none"`. Times are Unix milliseconds. The stable fields are:

| Field                                               | Meaning                                                                                                                              |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `appId`, `revisionId`, `observedAt`, `controlStore` | Inspecting build, calendar observation time, `present` or `absent`                                                                   |
| `readiness`, `serving`                              | Scope above; `null` if unknown, otherwise `revisionId`, `supervision`, nullable `foregroundRunId` and `activeWork` (`kind`, `runId`) |
| `ownerProbe`                                        | `responding`, `endpoints-absent`, `unknown` or `none` (no recorded owner). Never proof that a worker exited                          |
| `recorded`                                          | Nullable `lifecycle` (`status`, `revisionId`, `updatedAt`), `coordinatorStatus` and `activation` (`phase`, `selectedRevisionId`)     |
| `admission`                                         | `state`, `version`, `selectedRevisionId`, `pausedRevisionId`; `null` without a store                                                 |
| `work`                                              | `scanned`, `nonterminal`, `blocked`, `waiting.signal`, `waiting.timer`, `runnable`, `inProgress`, `blockers` and `blockersTruncated` |
| `schedules[]`                                       | `scheduleId`, `binding`, `cursorRevisionId`, `timeZone`, `runAtLogin`, `coalescing`, `due`, `earlierDueCount`, `overLimit`, `next`   |
| `workloads[]`                                       | Only for apps that [declare workloads](workload-health.md#read-the-result): whether the inspecting build's results are current       |
| `nextSteps[]`                                       | `code`, human `message` and `argv` (read-only arguments after `wharfie ops` or `<app> wharfie`, or `null` for a manual check)        |

Run source follow-ups from the app directory. Treat `argv` as separate
arguments, and keep any coordinator inspection private. The report omits
payloads, logs, caller metadata, paths, session IDs and fences.

Each read verifies the app's whole retained run history, like `admission
status`, so it slows as that history grows. Poll sparingly.

Exit zero means the observation succeeded, even for `UNKNOWN`, blocked
work or an absent store. A verification or storage failure returns nonzero
without a partial document, and stderr names the failed check. A paused or
stuck process can hold the store without serving reads: after about 10
seconds the command reports that holder instead of `UNKNOWN`. Check that
process first. Do not start a second worker or replace its coordinator on
this evidence alone. The command reads verified pages through the
live store host when present. If that host exits, parallel reads on one client
share a replacement connection or read-only open, each with its own deadline.
This rerouting never retries a write. The command creates no missing ledger,
claims no work and consumes no schedules. This is a scan, not an atomic
snapshot: runs can change between reads. Use the dedicated admission, service and
deployment checks for their respective operations.

Only a missing control volume counts as empty history. If the volume is
unreachable, has a broken path, or lacks a usable data file or ledger table,
`status`, `list`, `inspect`, `logs`, `output` and `coordinator inspect` fail.
Check the configured store and its permissions before resubmitting work.

On first start, Wharfie prepares an empty ledger privately and publishes the
volume only when its table is ready. Other starters wait for initialization.
If the first process exits before publication, retry with the same idempotency
key. An existing volume without its data file or table may instead be damaged,
including after an interrupted start on an older version. Stop writers, preserve
that volume, and verify the configured path and table. Restore a verified backup
if needed. Only move an incomplete volume aside and start fresh if you can
independently establish that it never held work.

## Check an unattended worker

```sh
./my-app wharfie doctor
./my-app wharfie doctor --require-supervisor --json
wharfie ops doctor --dir ./path/to/app --json
```

Use `doctor` when you expect a resident to be serving. Exit **0** means
healthy, **2** means attention needed (including deliberate pause or stop),
and **1** means the check failed. JSON uses `wharfie.resident-health` v1:
the same observation as `status`, plus `healthy` and stable `issues` codes.
Both commands expose `ownerProbe` and, for a responding session, local
`serving.supervision`. `attached` confirms the enrolled worker still sees
its original supervising parent. `lost` needs inspection. `unmanaged` and
`unknown` (older worker) are acceptable unless `--require-supervisor` is set.
This check does not attest to systemd or any other external service manager.

- `stranded-owner`: the matching local resident still has recorded `READY`
  and `ACTIVE`, but both exact session listeners are absent and no live process
  is serving the store. `unconfirmed-owner` includes timeouts, other principals,
  older or draining workers and a replacement still checking its predecessor.
  `recorded-stopped` requires a released coordinator and no owner.
  None authorizes replacement. Check the supervisor and follow the
  [inspected recovery procedure](cli-reference.md#supervise-one-packaged-worker)
  after excluding writers and checking helpers and effects.
- `missing-store`, `foreground-only`, `supervisor-lost`,
  `supervisor-unconfirmed`, `revision-mismatch`, `activation-incomplete`,
  `admission-closed` and `blocked-work` are independent findings. Timer and
  signal waits are ordinary durable work.
- `blocked-work` counts every retained `BLOCKED` run, including older ones. A
  source run stays blocked after `retry-effect`, even when its successor
  completes, so this finding can remain on a serving worker. Inspect the runs
  and compare all `issues`, rather than alerting on `healthy` alone.
- `calendar-unbound` or `calendar-behind` means an open, matching resident
  lacks a current binding or has an unconsumed prior minute or scan overflow.
  A tick in the current minute is allowed, and an actively `coalescing`
  schedule waiting on its running occurrence is not behind unless it hits
  `overLimit`. This checks admission, not whether a provider returned fresh
  data.

On macOS, use the [upgrade preflight](macos-upgrade.md) before replacing a login
worker. `prepareMacOSLoginAgent` also returns `monitorPlist` and `health`.
Optionally bootstrap that **second** plist in the same Aqua domain. It runs
the pinned `doctor --require-supervisor --json` every five minutes
independently of the worker and terminal. Loading it does not run a check, so
the first one does not start beside a worker at login. Once the worker is
ready, request that report instead of waiting for the interval:

```sh
launchctl kickstart "gui/$(id -u)/<label>.doctor"
```

The job atomically replaces `health.json` (0600) for exit 0 or 2, never
restarts a worker, and keeps the previous observation on probe error. Check
the `<label>.doctor` job's exit status and `observedAt`: treat missing, future
or older-than-two-interval reports as unknown.

With no live worker, a check reads the store directly and keeps a starting
worker waiting. It looks for one between pages of up to 100 runs and again
before reporting. If it finds one, it stops with exit 1 and no report, so a
later check has to observe the new worker. This makes a conflict unlikely, not
impossible: a worker still exits 78 if it cannot open the store within 10
seconds. Boot out the monitor before a planned stop, switch or recovery, and
both labels when ending a trial.

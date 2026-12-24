# Check an application's status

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
  `overLimit` means catch-up exceeded 366 days; a null `next` means no match
  within the search window. Calendar times exclude login triggers.

## Automate a read

`--json` emits one `wharfie.operator-status` document, `schemaVersion: 1`,
`authority: "none"`. Times are Unix milliseconds. The stable fields are:

| Field                                               | Meaning                                                                                                                              |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `appId`, `revisionId`, `observedAt`, `controlStore` | Inspecting build, calendar observation time, `present` or `absent`                                                                   |
| `readiness`, `serving`                              | Scope above; `null` if unknown, otherwise `revisionId`, nullable `foregroundRunId` and nullable `activeWork` (`kind`, `runId`)       |
| `recorded`                                          | Nullable `lifecycle` (`status`, `revisionId`, `updatedAt`), `coordinatorStatus` and `activation` (`phase`, `selectedRevisionId`)     |
| `admission`                                         | `state`, `version`, `selectedRevisionId`, `pausedRevisionId`; `null` without a store                                                 |
| `work`                                              | `scanned`, `nonterminal`, `blocked`, `waiting.signal`, `waiting.timer`, `runnable`, `inProgress`, `blockers` and `blockersTruncated` |
| `schedules[]`                                       | `scheduleId`, `binding`, `cursorRevisionId`, `timeZone`, `runAtLogin`, `due`, `earlierDueCount`, `overLimit`, `next`                 |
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
live store host when present. It creates no missing ledger, claims no work
and consumes no schedules. This is a scan, not an atomic snapshot: runs
can change between reads. Use the dedicated admission, service and
deployment checks for their respective operations.

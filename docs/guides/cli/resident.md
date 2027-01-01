# Run a local resident

[CLI and runtime reference](../cli-reference.md) · Node host

Run the matching source revision as a foreground resident in another terminal:

```bash
wharfie ops worker --dir ./path/to/app
```

The first worker processes one physical attempt at a time. It accepts and
executes only runs pinned to its exact application and immutable revision. Its
transactional exact-revision ready-work index is only a locator: the worker
rebuilds each named run/version/invocation or recovery attempt, and the ordinary
ledger claim remains the authority to execute. On restart a
stale `CLAIMED` attempt that never crossed the handler-start boundary is
released and rescheduled. A stale `STARTED` attempt becomes blocked
`UNCERTAIN`; Wharfie does not silently redispatch code that may already have
run. If that attempt has unresolved managed effects, the resident first settles
the exact sibling set through the source-free recovery path: `PENDING` requests
are cancelled without destination access and `STARTED` application-state
requests are checked read-only for permanent receipts. The whole set and the
blocked attempt advance in one ledger event; authored activity and normal
adapter code are not rerun.

The packaged artifact exposes the same activity submission, workflow start,
and worker commands without any source-directory override:

```bash
<app> wharfie submit --activity <activity-id> \
  --idempotency-key <stable-key> --input '{"who":"cli-user"}'
<app> wharfie start --workflow <workflow-id> \
  --idempotency-key <stable-workflow-key> --input '{"who":"cli-user"}'
<app> wharfie worker
```

On `SIGINT` or `SIGTERM`, the resident stops admitting submissions and new
claims, writes lifecycle `STOPPING`, and waits for admitted command callbacks.
An active attempt receives 30 seconds to finish naturally. After that, a manual
attempt uses its existing cooperative durable-cancellation path; a workflow
attempt receives only physical drain cancellation and becomes durably uncertain
unless it still produces a supported terminal. Generic shutdown is not an
operator cancellation request and deliberately creates no run-level workflow
authority. The worker keeps local ownership until the attempt settles. Only
then does graceful shutdown write `STOPPED` and release ownership. Lifecycle
remains `STARTING` until the
owner-command socket is bound, so durable `READY` means that authenticated
submission, cancellation, and workflow-signal ingress is actually available.
The resident endpoint
accepts the ledger's bounded referenced-payload size; unrelated local-owner
commands keep their smaller request default.

## Pause, drain and switch revisions

Use the **same local LMDB data root** for the worker and every command.
`wharfie ops admission` accepts `--dir` for a prepared source checkout.
The packaged form is `<app> wharfie admission` and uses its embedded revision.

```bash
wharfie ops admission status --dir ./path/to/app --json
<app> wharfie admission status --json
<app> wharfie admission pause --if-version <observed-version> --json
<app> wharfie admission status --json
```

`status` reads an existing store, even when the worker is stopped. It reports
the inspected revision, last recorded service lifecycle, admission state and
version (zero before the first pause), outstanding runs and a bounded sample
of blockers. `revisionId` identifies the inspecting build. `selectedRevisionId`
identifies the revision allowed to admit new work after resume or handoff.
It is null before selection and while paused. A recorded `READY` alone does
not prove liveness. For each schedule, `horizon` is the last consumed UTC
minute, `last` is an occurrence
verified against the retained binding, `due` is the latest unconsumed minute,
`earlierDueCount` counts older pending slots, and `next` is the next calendar
match. Calendar times are Unix milliseconds. A null match is limited to the
366-day search window. `overLimit` flags a recovery window too long to evaluate.
`timeZone` reports the effective calendar and `runAtLogin` the login policy.
`last.loginMode` and `inspect` distinguish a separate login run (`only`) from
a calendar slot fulfilling both triggers (`catch-up`). The OS login token
is private. `due` and `next` describe the calendar, not future logins.
`status --timing` adds the recorded worker startup times.

Changes require the exact ready worker. `pause` rejects fresh starts, activity
submissions, webhook admissions and schedule mutations. Accepted work drains;
signals, cancellation and exact replays remain available. A restart keeps
admission closed. To continue on the same revision, run
`<app> wharfie admission resume --if-version <paused-version> --json`.
After a lost reply, inspect status. A replacement may have adopted the pause
at a higher version without reopening it.

For a local upgrade or rollback:

1. Pause with the old worker running. Wait for `CLOSED` and
   `quiescence.quiescent: true`. A `BLOCKED` attempt is still outstanding.
   Inspect and resolve it before switching. Stop the old worker gracefully.
2. Start the candidate worker on the same store. It checks quiescence and stays
   paused. Inspect status with the candidate. Check `pausedRevisionId`, `version`,
   the transferable horizons and the exact `resetSchedules` list.
3. Authorize the switch from the candidate:

   ```bash
   <candidate> wharfie admission handoff --from-revision <pausedRevisionId> \
     --if-version <version> --json
   ```

   If `resetSchedules` is nonempty, append `--reset-schedule <id> [more-ids...]`
   only after reviewing every addition, removal or change to the cron, zone,
   input, workflow name or policies. Changed and new calendars begin at the switch
   minute, exclusively. Unchanged calendars carry the old horizon and admit
   the latest missed slot once. Inspect the new worker's status and runs.

Use the same procedure in reverse for rollback. Before handoff commits, the
old revision can instead be restarted and resumed. After reopening, fresh
work is pinned to the selected revision. Use binaries that support this
protocol on both sides. Local pause and handoff support at most 94 distinct
schedule names across the two revisions. This flow does not switch systemd
units or migrate a revision-bound supervisor profile.

## Supervise one packaged worker

By default, an abrupt exit with an `ACTIVE` coordinator requires inspected
recovery. For a local macOS or Linux worker with private LMDB storage, the
same supervising process can opt into one-host recovery. Classify
[every activity](../application-structure.md#fence-new-writers-after-an-uncertain-attempt)
and launch writing descendants only through
[supervised helpers](../application-structure.md#run-a-supervised-local-helper).
Keep application-level write locks. Use a fixed absolute executable path,
`WHARFIE_DATA_ROOT` and a private `0700` directory outside the application
and its stores. Run the supervisor as the storage owner.

From a Wharfie checkout, after confirming a clean initial state:

```sh
umask 077
export WHARFIE_DATA_ROOT=/absolute/path/to/data
mkdir -m 700 /absolute/path/to/private-session
/bin/sh scripts/supervise-local-worker.sh /absolute/path/to/app \
  --enroll-supervisor /absolute/path/to/private-session/worker.json
```

The [reference parent](../../../scripts/supervise-local-worker.sh) starts
`<app> wharfie worker --enroll-supervisor <file>` once. This creates a
private `0600` profile and runs the worker. Only that **same parent** can
restart it with `<app> wharfie worker --supervised <file>`. The script
attempts this once after a killed child (shell status 137). Send `TERM` to
the parent to request a drain. Configure the outer manager to leave the
parent stopped on exit (no `KeepAlive` restart loop). This is separate from
the installed Linux `service` commands.

Restart requires the same boot, supervisor, revision and physical stores,
the exact durable authority and readiness records, exclusive ownership and
confirmed teardown of the old process, helper group and both endpoints.
After a killed worker exits, the replacement allows up to five seconds
for its helper group to finish shutting down. It never signals a saved PID.
See [ADR 0046](../../architecture/decisions/0046-supervised-local-resident-replacement.md).
An abandoned attempt stays uncertain and conflicting writers stay queued.

**Exit 78 (`recovery-required`): stop automatic relaunch.** Keep the same
executable and root. Determine whether a healthy owner is still serving.
If so, leave it in control. Otherwise confirm all prior runners and writing
descendants have stopped, reacquire application exclusion and check writes.
Keep the exact inspection in a private directory:

```sh
umask 077
<app> wharfie coordinator inspect --json > authority.json
```

Only for an inspected, stranded `ACTIVE` authority, after confirming
replacement, fence it and release the temporary successor:

```sh
<app> wharfie coordinator takeover --inspection-file authority.json \
  --coordinator-id <fresh-temporary-id> --request-id <stable-request-id> \
  --confirm-authority-replacement
<app> wharfie coordinator inspect --json
```

For a lost reply replay the identical command and inspection. Confirm
`RELEASED` before a fresh enrollment. Preserve old profiles for review;
use a new profile name after a parent change, reboot, inspected takeover
or revision swap. Never use enrollment to bypass a failed proof. Inspect
blocked runs separately for [reconciliation or retirement](recovery.md#retire-an-unknown-workflow-outcome).

## Bind a macOS login worker

The checkout includes a [reference LaunchAgent](../../../scripts/macos-login-agent.js)
for a single trusted user. It runs the supervisor above once per Aqua login.
`RunAtLoad` starts the process; only schedules with `runAtLogin: true` request
work on login. The worker records one login per schedule and GUI session. A
restart or upgrade in that session does not trigger it again. See
[calendar and login observation](../../architecture/decisions/0048-calendar-and-login-observation.md).

Prepare an empty deployment directory, a Wharfie data directory and an
application data directory (all owned by the user, mode `0700`). Use physical
absolute paths. Keep the scripts and logs private, outside the app source
and both stores. From the checkout, with the reviewed package receipt's
`artifactId` and the signing fingerprint used for that build:

```js
import { prepareMacOSLoginAgent } from './scripts/macos-login-agent.js';

const { launcher, plist, binary, monitorPlist } = prepareMacOSLoginAgent({
  directory: '/absolute/private/deployment',
  label: 'io.example.worker',
  appId: 'example',
  executableName: 'Example Worker',
  home: '/absolute/user/home',
  dataRoot: '/absolute/private/wharfie-data',
  appRoot: '/absolute/private/example-data',
  appRootVariable: 'EXAMPLE_HOME',
  artifactIds: [process.env.ARTIFACT_ID],
  identityHash: process.env.SIGNING_FINGERPRINT,
});
```

This prepares files only. Review the plist with `plutil -lint` and inspect
the launcher before loading it. Stage a private, single-link `0700` copy of
the executable and rename it to the returned `binary` path. macOS can use
the executable's filename in permission prompts. Set `executableName` to a
recognizable name (default `app`): up to 63 ASCII letters, digits, spaces,
underscores or hyphens, beginning with a letter or digit, with no trailing
space. `tmp` is reserved. A new path may require new privacy grants.
The launcher checks the exact bytes and signature on every start, including
a supervised replacement. Omitting `identityHash` still checks the artifact
and signature but allows ad-hoc builds. Those do not establish a stable
[signing identity](package.md#package-the-app).

If the app declares [helpers](../package-inputs.md#provide-helpers-on-each-host),
add `helpers` with the absolute path of each one, for example
`helpers: { renderer: '/usr/local/bin/renderer' }`. The launcher passes no
other `WHARFIE_HELPER_` variables to the worker. Bind the canonical path from
`realpath`; macOS upgrade preflight rejects links.

Load the reviewed plist in the user's `gui/<uid>` domain. It requests a
90-second shutdown allowance and leaves the job stopped on exit. Run
`/absolute/private/deployment/launch.sh ops admission status --json` and
`launch.sh ops list --json` against the same worker. The launcher binds
`HOME`, `WHARFIE_DATA_ROOT`, the named app root, private `TMPDIR` and system
`PATH`; it rejects conflicting root settings and replaced directories with
exit 78. Use `ops` for packaged operator commands, not for starting a worker.

Optionally load `monitorPlist` as a separate job for
[periodic health reports](../operator-status.md#check-an-unattended-worker).

For a planned switch, [check each step](../macos-upgrade.md) with the read-only
preflight. Render the launcher with both exact artifact IDs after the installed
worker has created its stores. On both enrollment and restart the two-release
launcher supplies `volume:<digest>:<absolute-file>` as one supervisor argument.
Both packages must support this binding. Use `launch.sh capture` for the
preflight's store-bound reports.
Unload the monitor first, if loaded.
[Pause and drain](#pause-drain-and-switch-revisions), signal the parent with
`TERM`, confirm `STOPPED` and `RELEASED`, then unload the agent. Replace the
executable by rename at the same path, reload, inspect and hand off. Reload
the monitor once the new worker is ready. Rollback uses the same sequence, but
leave the monitor unloaded if the older build has no `doctor` command. A new
parent gets a new enrollment file. Keep prior
witnesses for recovery. If a pin fails, inspect the deployment before trying
again. Check application permissions from the actual login job on each build;
matching signatures alone do not prove access. The optional
[`accessCheck`](../macos-upgrade.md#answer-for-protected-access) adds a job for this.

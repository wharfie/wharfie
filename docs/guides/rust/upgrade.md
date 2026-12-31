# Install and upgrade a Rust resident

[Write an application in Rust](../rust-applications.md) · [Operate the Rust resident](../rust-operations.md)

Set `app` to the current executable and `next` to the candidate. Use
absolute paths and keep the same private `WHARFIE_DATA_ROOT`. The examples
use the [steady-file application and its `check` run](../rust-operations.md).

## Stores from earlier builds

Builds up to 0.0.19 kept stores in `rust-demo/`. Newer builds, including
v0.0.20, look there first and keep using an existing store in place, including
its locks and transcripts. A restored copy keeps the directory name that its
source had. Don't rename the directory: executables up to 0.0.19 look nowhere
else.

The v0.0.20 release checks didn't include an in-place upgrade from v0.0.19.
Use a fresh data root if you can.

Check the v0.0.19 compatibility boundary **before** switching to a newer build
and [back up](../rust-operations.md#back-up-and-restore-one-application) with the v0.0.19 executable
first, keeping both `manifestSha256` and that exact executable:

- **Fresh roots.** A store first created by a newer build lives in `wharfie/`.
  Executables up to 0.0.19 can't see `wharfie/`; started on the same root, they
  create a separate empty store in `rust-demo/`.
- **Old reader limitations.** Even in an existing `rust-demo/` store, v0.0.19
  executables can't decode a `Retried` event once an actual
  [`retryInterrupted`](../rust-applications.md#restrict-standalone-execution-and-repeat-interrupted-steps)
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
stable. Set [activity settings](settings.md#configure-activity-settings) for each install:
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
[backup](../rust-operations.md#back-up-and-restore-one-application) before upgrading. Each rollback
is another handoff, with its own reset decision. It keeps intervening work.
Running the same build again updates changed plain settings, starts a stopped
job or checks the existing worker. After a lost reply you can repeat the
same install with the same settings and options. Omit `--adopt` and
`--reset-schedule` when changing settings on an installed revision.

For a revision change, the installer pauses admission, lets the current
worker finish queued work, unloads the job and waits for `readyForHandoff`.
It refuses a manual owner, an operator's pause, uncertain work or a
[runtime job that can't go on](../rust-operations.md#runtime-jobs-across-revisions) in the new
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
   [`quiescence.jobBlockers`](../rust-operations.md#runtime-jobs-across-revisions). A stopped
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

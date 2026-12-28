# Upgrade a macOS login worker

This applies to a worker you run through the
[macOS login profile](cli-reference.md#bind-a-macos-login-worker). It needs the
development checkout and both packaged releases.

`scripts/macos-upgrade-preflight.js` checks each step of the existing
[pause and handoff procedure](cli-reference.md#pause-drain-and-switch-revisions).
You still run every step yourself. The preflight:

- reads the files you name and the private deployment directory, and checks
  filesystem metadata under the profile's data root without opening either store
- never starts either release, changes the profile or calls `launchctl`
- never reads macOS privacy settings or lists your other jobs

It clears a step only when every fact is verified. A missing or old fact
blocks the step and names what to do next.

## Prepare

Keep a private copy of **both** executables and their `.artifact.json` records,
outside the deployment directory. Rollback needs the old pair. Both releases
must support volume-bound local supervision for upgrade and rollback. Each
needs at least one activity, and every activity must declare `uncertainty`.
`review` and `replace` check the worker protocol in each sealed main bundle.
An older package without that declaration blocks the upgrade, even if only
the rollback package is affected. Keep the installed worker running until
you have a compatible pair.

### Let the profile run both releases

After the installed worker has created its stores, render the launcher again
with both artifact IDs, using the options you used to create the profile:

```js
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { renderMacOSLoginAgent } from './scripts/macos-login-agent.js';

const { files, script, jobs, storeBindingId } = renderMacOSLoginAgent({
  ...profile,
  artifactIds: [installedArtifactId, candidateArtifactId],
  accessCheck: ['check-access'],
});
if (!storeBindingId) throw new Error('Check the installed worker’s stores.');
const next = (path, bytes, mode) =>
  writeFileSync(`${path}.next`, bytes, { flag: 'wx', mode });
next(files.launcher, script, 0o700);
next(
  files.accessPlist,
  execFileSync('/usr/bin/plutil', ['-convert', 'xml1', '-o', '-', '-'], {
    input: JSON.stringify(jobs.get(files.accessPlist)),
  }),
  0o600,
);
```

Compare each `.next` file with the current one. Leave out `accessCheck` and
the second file if neither release needs protected access. Keep `launch.sh`
at mode `0700`.

Keep a private copy of the original launcher. Rename the staged files into
place just before the review and planned stop. A worker enrolled by the
single-release launcher keeps running, but the new launcher cannot restart it
from that enrollment after a crash. If the review blocks the upgrade, restore
the original launcher before leaving the worker unattended. If the worker
already stopped unexpectedly, inspect its coordinator and keep the prior
witness for recovery.

The two-release launcher pins the existing control and application-state
directories, LMDB data files and holder locks. It passes their identity to
the worker on each start, including supervised replacement. The worker checks
both stores under their holder locks before it can admit work. `capture` runs
a read-only operator command, checks the pins again and wraps the JSON output
with a timestamp and an opaque binding to this profile and its stores. Use
these captures for preflight; ordinary `ops` output lacks the binding.

A profile from an older checkout can differ in other files, or lack the
`.doctor` plist, which is checked even if you don't load it. If `review` reports
`profile-changed`, compare the file it names with the same render, then write
it. If an existing directory or store pin differs, restore the original
instead of pinning the new one.

### Answer for protected access

A matching name, path or signature doesn't prove that macOS still allows
access. Only the login job can find out, because a terminal has its own
permissions. Add one read-only command to your app that tries each protected
resource and prints one JSON object:

```json
{ "calendar": "granted", "photos": "denied" }
```

Use your own lowercase names, each with `granted`, `denied` or `unknown`, and
exit 0 even when access is denied. `accessCheck` holds that command's
arguments. The profile gains a `<label>.access` job that runs it on request:

```sh
launchctl bootstrap "gui/$(id -u)" /absolute/private/deployment/<label>.access.plist
launchctl kickstart "gui/$(id -u)/<label>.access"
```

The job goes through the same pinned launcher as the worker. It saves the
answer as `access.<sha256>.json` in the deployment directory, with the exact
executable digest, macOS build, start time and opaque identifiers for the
reviewed profile, stores and command arguments. It replaces the previous
answer for that executable, including after a failure. The command runs while
the worker is paused, so it must not write application data. Respond to any
macOS prompt.

### Write the plan

Save this outside the deployment directory with mode `0600`. Use canonical
absolute paths (`/private/tmp`, not `/tmp`).

```json
{
  "schemaVersion": 1,
  "kind": "wharfie.macos-upgrade-plan",
  "profile": { "directory": "/absolute/private/deployment", "...": "..." },
  "installed": {
    "executable": "/absolute/private/releases/old/app",
    "record": "/absolute/private/releases/old/app.artifact.json",
    "permissions": ["calendar"]
  },
  "candidate": {
    "executable": "/absolute/private/releases/new/app",
    "record": "/absolute/private/releases/new/app.artifact.json",
    "permissions": ["calendar"]
  },
  "helpers": [],
  "otherJobs": [],
  "acceptedResets": []
}
```

- `profile` holds the exact options now used by the deployed profile. Include
  `profile.helpers` if you [bound local helpers](package-inputs.md#provide-helpers-on-each-host),
  for example `{ "draw-pdf": "/absolute/private/renderer" }`. The launcher,
  worker, monitor and optional access job must use those same bindings.
- `permissions` names what each release needs from the access check.
- The top-level `helpers` list compares the programs outside the package that
  the app runs, each with `name`, `installed` and `candidate` paths. Include
  every bound program with its exact profile name and the same bound path
  for both releases, since they share a launcher. Use canonical paths (the
  output of `realpath`) in both the profile and plan. A link or a linked
  parent directory fails verification. Changes to packaged assets are found
  automatically.
- `otherJobs` lists every other launchd job that could do the same work, each
  with its `plist` path and whether it is `loaded`. Check this yourself: the
  preflight can't tell you about a job you leave out. An empty list means you
  found none.
- `acceptedResets` lists the changed calendars you reviewed. Start with an
  empty list; `review` prints the names.

## Upgrade

Run the commands below from the checkout with `umask 077`. Set `launch` to the
profile's `launch.sh` and `out` to the private directory that holds your plan.

1. **Review** while the old worker is still serving. Start its access job
   first, so a later denial shows up as a loss.

   ```sh
   node scripts/macos-upgrade-preflight.js review --plan "$out/plan.json"
   ```

2. **Stop the old worker.** Unload the `.doctor` job. Pause, wait for the drain,
   send `TERM` to the worker parent and unload the worker, as described in the
   [login profile steps](cli-reference.md#bind-a-macos-login-worker). Then:

   ```sh
   "$launch" capture doctor > "$out/doctor.json"    # exit 2 is expected while stopped
   "$launch" capture admission --timing > "$out/admission.json"
   node scripts/macos-upgrade-preflight.js replace --plan "$out/plan.json" \
     --doctor "$out/doctor.json" --admission "$out/admission.json" \
     --json > "$out/replace.json"
   ```

3. **Replace the executable** once `replace` is cleared. Copy the candidate
   beside the old file with mode `0700`, then rename it over that path, so no
   job can start a partial copy. Load the worker, which stays paused, and wait
   for `READY`. Start the access job at least one second after `replace`
   cleared. It records whole seconds **before** invoking the command. A check
   already underway when `replace` cleared cannot qualify.
4. **Hand off.** Capture both outputs again from the new release, starting
   at least one second after `replace` cleared:

   ```sh
   "$launch" capture doctor > "$out/doctor.json"    # exit 2 is expected while paused
   "$launch" capture admission --timing > "$out/admission.json"
   node scripts/macos-upgrade-preflight.js handoff --plan "$out/plan.json" \
     --doctor "$out/doctor.json" --admission "$out/admission.json" \
     --after "$out/replace.json"
   ```

   When cleared, it prints the exact `admission handoff` command, including
   the reviewed resets. Run it, then load the `.doctor` job again.

Omit `--timing` if a release doesn't support it. A release without `doctor`
can't use this preflight.

### Roll back

Swap `installed` and `candidate` in the plan and repeat every step. The old
release needs a new access answer too: earlier access doesn't prove that it
still has it.

Before the handoff commits you can instead stop the new worker, restore the
old executable, start it and use `admission resume`.

## Read the result

| Exit | Meaning                                             |
| ---- | --------------------------------------------------- |
| 0    | This step is cleared                                |
| 2    | Blocked. Each issue has a `code` and a `nextStep`   |
| 1    | The check couldn't run, for example an invalid plan |

`--json` prints one `wharfie.macos-upgrade-preflight` report. It includes
revision, artifact and schedule IDs, but no paths, job labels, plist contents,
calendar inputs or certificate names.

- **Changes** names the sealed inputs, toolchain, signing requirement,
  entitlements, helpers and calendars that differ. A calendar whose workflow
  changed keeps its horizon. One whose schedule changed needs a reset.
- **Permissions** shows the last answer for each release, what changed and
  whether to recheck. `missing`, `stale` and `unverified` mean unknown. Ad-hoc
  signatures change with every build, so expect macOS to ask again.
- **Jobs** blocks a listed job that is loaded and can start work, or that will
  load again at login from a `LaunchAgents` or `LaunchDaemons` folder.

A cleared result covers only what was checked:

- `replace` and `handoff` need output captured within the last 10 minutes.
  `validUntil` shows when a cleared result expires.
- `handoff` needs an unexpired `replace.json` and cannot extend its deadline.
  If it expires, stop the candidate, restore the installed executable and
  repeat `replace`. Changing either store's identity, a package, profile file,
  listed job, helper, plan entry or macOS build invalidates the clearance.
- The handoff command carries the reviewed admission version, and the worker
  refuses it if admission has changed.

## Find out where time went

A loaded Mac can delay work in several places. These options separate them:

```sh
"$launch" ops admission status --timing --json
"$launch" ops inspect --run-id <run-id> --timing --json
```

| Field                          | Time spent                                                            |
| ------------------------------ | --------------------------------------------------------------------- |
| `startupMs` (admission status) | Worker holds the store until it is `READY`                            |
| `admissionDelayMs`             | Calendar minute until the run is created, including sleep             |
| `queueMs`                      | Step can run until the worker claims it                               |
| `dispatchMs`                   | Claim until the durable start                                         |
| `attemptMs`                    | Durable start until the recorded end, including runner startup        |
| `runnerMs`                     | Runner setup until a failure was observed. Null for finished attempts |

`startupMs` excludes the launcher's checks, loading the executable and waiting
for the store. Stopping replaces the `READY` time, so check it while the worker
runs. Other times use the wall clock and include sleep. An unknown time is
`null`.

`lastPhase` shows how far an abandoned attempt got. `shutdown-before-dispatch`
leaves it at `started`: the durable start was recorded before the worker shut
down, but the host had not dispatched the attempt. After a `ready-timeout` it
is `runner-startup` with `startFrame: "not-sent"`: the runner didn't load in
time, so look at system load or slow module initialization. `handler` with
`startFrame: "sent"` points to the handler or what it waits for.

**Neither one makes a retry safe.** Code can run while its module loads, before
the start frame is sent. Both have `outcome: "uncertain"`. Check external
effects, then use
[verified reconciliation or retirement](cli-reference.md#retire-an-unknown-workflow-outcome).

## Prove login, wake and handoff

The preflight can't show that macOS starts your worker. Check that once on
each Mac, and again after changing the profile:

- **Login:** sign out and in. `admission status` should show the worker
  `READY` and one new occurrence for each `runAtLogin` schedule, with
  `last.loginMode`. Restarting the worker in that session must not add another.
- **Wake:** let the Mac sleep through at least two due minutes. After waking,
  `last.scheduledAt` should be the latest missed minute and `last.skipped` the
  rest. `inspect --timing` shows the delay as `admissionDelayMs`.
- **Handoff:** after the command returns `OPEN`, `selectedRevisionId` should be
  the new release and every calendar `current`. The next due minute should
  produce one run, pinned to that revision.

To exercise the whole procedure with disposable packages, without launchd or
real permissions, run `npm run verify:checkpoint-worker -- --macos-upgrade`.

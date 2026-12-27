# Recover a crashed deployment

A killed resident can leave its durable coordinator authority ACTIVE. Restarting
the service does not replace that authority automatically. Use the packaged
application's remote coordinator commands to inspect it and explicitly authorize
replacement, then reconverge the deployment.

The published v0.0.17 preview includes the takeover commands. The wait
described next, [recovery during a pending drain](#recover-a-source-killed-during-a-pending-drain)
and [deployment rollback](#roll-back-a-settled-deployment) are in the
development checkout only.

If `deployment recover` finds the selected service `starting` after takeover,
it waits up to 60 seconds for the resident to prove readiness. A process that
is running but has not yet recorded its startup can appear `degraded`; Wharfie
may stop and restart it during repair. If recovery times out, inspect the
service and coordinator again before retrying.

This procedure applies to an existing deployment with a settled release. Finish
or restore an interrupted deployment update or rollback before using it. The
one exception is a source that was
[killed during a pending drain](#recover-a-source-killed-during-a-pending-drain). Keep
the original controller's data and SSH identity; use the same `--data-root` passed
to apply. The commands derive the host and installed executable from that local
deployment record.

First use deployment status to diagnose the service and establish whether the
previous resident was killed or must be replaced. Heartbeat age alone does not
establish process death. Ordinary `deployment exec` requires a healthy resident;
the dedicated coordinator commands remain usable while the resident is unhealthy.

```sh
app=/absolute/path/to/your-packaged-app
deployment_id=<deployment-instance-id>
data_root=/absolute/path/to/controller-data

"$app" wharfie deployment status \
  --deployment-instance "$deployment_id" --data-root "$data_root" --json
```

Inspect once and retain the complete document. Generate the following IDs once
for this recovery attempt, and save them alongside the inspection. If a command's
response is lost, reuse these exact values and this file.

```sh
umask 077
"$app" wharfie deployment coordinator inspect \
  --deployment-instance "$deployment_id" --data-root "$data_root" --json \
  > coordinator-inspection.json

request_id="$(uuidgen)"
coordinator_id="recovery-$request_id"
printf 'request_id=%s\ncoordinator_id=%s\n' "$request_id" "$coordinator_id" \
  > coordinator-recovery-ids.txt
```

After inspecting the predecessor and deciding to replace it, run:

```sh
"$app" wharfie deployment coordinator takeover \
  --deployment-instance "$deployment_id" --data-root "$data_root" \
  --inspection-file coordinator-inspection.json \
  --coordinator-id "$coordinator_id" --request-id "$request_id" \
  --confirm-authority-replacement --json

"$app" wharfie deployment recover \
  --deployment-instance "$deployment_id" --data-root "$data_root" --json
```

The inspection file stays on the controller. Wharfie sends its validated contents
over the pinned SSH connection. Takeover fences the exact inspected predecessor
and releases its temporary successor; `recover` then restores the selected service
to readiness. Keep both command results: a failure to restart does not mean that
the preceding takeover failed.

Retry an uncertain takeover with the original inspection and IDs. Exact replay
does not stop or replace a newer healthy resident. A definite predecessor or
request conflict requires investigation; do not silently refresh the inspection
inside a retry loop. A newly chosen replacement requires a new inspection and
explicit decision.

If the local store connection fails, keep the original file even if a new
inspection shows the temporary coordinator. The replacement may have committed
before its release. Repeat the same confirmed request to finish it or read its
receipt. An error alone doesn't tell you which writes committed.

Confirm readiness with `deployment status`, then inspect the original run through
`deployment exec`. Durable timers and committed workflow steps remain part of
that run. This operation does not resolve an uncertain external effect: use its
specific inspection and reconciliation procedure before authorizing repetition.

An interrupted update controller is a separate recovery case. Losing that local
process does not establish that the guest resident died or authorize coordinator
takeover. With a pending update, the target executable's `deployment recover`
continues that update; the currently committed executable's `deployment recover`
restores the committed release and clears the pending target.

## Recover a source killed during a pending drain

This is in the development checkout, not the published v0.0.17 preview.

While `deployment update --drain` from A to B is pending, A may die before
it accepts the pause, while finishing accepted work, or while returning to A.
This includes a crash after retaining A, during or after reactivation of A
when B failed, and after reopening A but before controller settlement.
Restarting the unit cannot replace a coordinator that is still `ACTIVE`.
Even if all work finished, the switch cannot record quiescence with that
writer held. New local writers are fenced through selection.

1. Establish that A's resident died. A `drain-timeout`, a lost controller or a
   `degraded` status doesn't show that. Neither does `OPEN` admission.
2. Run the `deployment coordinator inspect` and `deployment coordinator takeover`
   commands above with the same deployment instance and data root. Use a
   controller with this recovery support. **The installed A must also support
   guarded coordinator takeover**, even for a legacy pending drain.
   `service status --retained-transition` can allow read-only inspection but
   does not establish that A can enforce `--drain-guard`.
   If inspection shows no active authority, skip takeover.
3. Choose how to finish. Takeover replaces the dead writer and nothing else: the
   controller intent, admission state and unfinished work are preserved.
   - **To keep A**, run A's `deployment recover`. It verifies healthy A,
     reopens the managed pause if necessary and clears B. Before the first
     pause it retires that exact request so a delayed pause cannot take effect.
   - **To continue to B**, run B's `deployment recover`. It uses the saved
     `--drain` request, restarts A and waits for the same unfinished work.
     If the drain times out again, let A finish and retry from B.
     If A was already being retained or restored, the first call can finish
     reopening A and report refusal or failure. Check status, then run B's
     `deployment recover` again to journal a fresh drain.

If A is still selected but the guest already recorded `QUIESCENT` on the
way to B, only the second direction applies. After inspected recovery,
finish the switch from B. A cannot restart behind the stop barrier.

An older writer may have died there holding both manual ownership and
`ACTIVE` authority. For a drain with a saved generation, Wharfie requires
the stopped A lifecycle, an inactive unit and proof that **both** the manual
session and its command listener are absent in the original local scope
and OS account. It checks the original acquisition receipt and, under
exclusive store access, verifies the same claim and coordinator session
again. Choose a fresh temporary coordinator ID. If an older guest reused
the manual writer's ID and stopped before release, retry the original
inspection and IDs. A new inspection of that successor cannot authorize
another replacement using the stale ownership record. A
live listener, a timeout, a different owner or an unverifiable scope blocks
replacement. Takeover leaves the ownership record intact; B reclaims it
at startup. Do not delete the record or sockets to force progress.

Before a new remote drain, a read-only check on the pinned guest identifies
the next A → B transition and admission version. Both are saved before the
first remote change. A fresh takeover requires the same installed A, PID zero in a
stopped, failed or automatic-restart gap, and an absent resident session.
For `OPEN`, the original selection and admission generations must still match,
or the guest must prove retirement or a completed return to A for that exact
request. A reopen needs the stored receipt tracing it back to the managed
pause. A manual pause/resume cannot substitute. To continue after a return to
A, B journals a fresh request before pausing again.

Older pending journals without a saved generation require a matching
`CLOSED` drain in `QUIESCING`. The controller pins the observed managed close
and current admission version. A rechecks them, the selection and source
liveness under its service lock. If A lacks the generation evidence or
rejects `--drain-guard`, stop. Preserve the journal, inspection and request
IDs. Check the selected release, service and ownership on the original
host. If A has recovered, use normal `deployment recover`; if a dead writer
still holds authority, escalate for host-level recovery with the evidence
intact. Do not substitute another executable, edit the journal or retry an
unguarded takeover. For future drains, upgrade a settled, idle deployment
to a guard-capable release first, without `--drain`.

If someone paused admission independently after preflight or after A reopened,
run A's `deployment recover`. Wharfie can clear the superseded request only
after verifying healthy A and its exact generation. If the manual pause is
still closed, the command reports a refusal and says the pending update was
cleared. The pause remains in force. Resume it separately before starting
a fresh drain. This case never authorizes a takeover.

- **"running or starting"**: Wharfie could not prove the writer is absent.
  Check for a manual owner as well as A. systemd retries a crashed A about
  every five seconds, and a command that lands during an attempt is refused.
  Repeat the same command, with the same inspection file and IDs for a takeover.
  If A stays up, it doesn't need a takeover; use `deployment recover`.
- **"still the source of this pending drain"**: the controller couldn't verify
  the drain. If a status check was inconclusive, retry the same command. For
  takeover, reuse the original inspection file and IDs. If the refusal persists,
  check `deployment status` against the guest before choosing a recovery path.

systemd can restart A as soon as takeover releases the authority, sometimes
before the receipt arrives. Repeating that takeover with the original inspection
and IDs is still safe. It returns the original receipt and leaves the new
resident alone.
If only the temporary takeover committed, a live or starting A cannot
complete its release. Keep the original inspection and IDs; retry only
after confirming the writer has stopped. A live replay is read-only and
requires both completed receipts.

The pending-drain exception only covers the exact selected A. If B is already
open, use B's `deployment recover` to settle it. If B dies holding authority
before settlement, the remote coordinator commands cannot replace it using
A's proof. Pending rollbacks and updates without `--drain` also refuse these
commands. Preserve the journal and investigate on the host if a dead writer
prevents recovery.
If the initial read-only preflight failed, check `deployment status` before
retrying. With no intent recorded, use the settled recovery procedure above.

## Roll back a settled deployment

This command is in the development checkout, not the published v0.0.17 preview.

If an update from A to B completed but B is faulty, run this with B's packaged
controller (or another rollback-capable controller for the same app):

```sh
"$app" wharfie deployment rollback \
  --deployment-instance "$deployment_id" --data-root "$data_root" --json
```

On AWS and Hetzner, this uses the existing SSH identity and pinned host. It
needs no local copy of A. The journal selects exactly one prior release. Wharfie
checks A's executable on the host, the installed release records and bytes, and
the active/retained pair before recording intent. The guest checks the pair
again under its activation lock. It uses the normal quiescence and readiness
checks; this changes the release, not the application data or run history.
The retained guest executable must support rollback. An older executable
without the transition and admission checks is rejected before a request is recorded.

After `deployment update --drain`, use the same rollback command. When
admission is pinned to B, rollback automatically [drains accepted work](graceful-updates.md)
and hands unchanged schedule cursors back to A. It never authorizes a schedule
reset or releases a manual pause. If the 60-second drain times out or work
is blocked, resolve the unfinished work and run `deployment recover` below.
An ordinary unpinned rollback still refuses a busy switch.

An initial install has no rollback slot. Finish a pending update first. If the
pin, ownership, or release evidence conflicts, investigate the discrepancy;
do not replace the pin or manually swap guest files. If the guest refuses the
change because work is unfinished and confirms B is still healthy, let that
work finish before retrying.

With open, unpinned admission, B can already be running but stuck before
recording `STARTING`. It may also exit or cycle between `degraded` and
`starting` as systemd retries. The retained A must support checking this
startup window. Wharfie waits for B or tries to restart it. A brief
`STOPPING` during a restart loop does not end the wait. After a readiness
timeout, Wharfie needs a conclusive observation of B, verifies the installed
pair and probes B again. A timeout alone does not authorize the switch.

If `SIGKILL` left B's coordinator `ACTIVE`, recover it as above **before**
requesting rollback. Even after release, a `STARTING`, `READY` or `STOPPING`
record and resident claim can remain. Wharfie checks that both belong to B
and the same session, and that neither its liveness nor command endpoint is
listening under the original account and session root. A live listener or
inconclusive probe blocks this path. The next resident checks both endpoints
before and after binding its own session, immediately before replacing the
old claim. This also applies to automatic restarts and stale manual claims.

Graceful shutdown can leave a `STOPPED` record after B releases ownership.
Automatic startup and local manual writers use the session ID in that record
to check both listeners before and after binding a new session. If either
probe is inconclusive or a listener survives, investigate on the host. Retry
after verifying that both listeners are gone. Leave the record and sockets
in place.

Wharfie checks again after stopping B and immediately before selecting A,
including when `deployment recover` resumes at `QUIESCING` or `QUIESCENT`.
B must still be stopped with PID zero, no unfinished work and no held
authority.

If the host reboots at `QUIESCING`, `QUIESCENT` or `SELECTED`, systemd may
start the enabled unit before a new resident can register. Run
`deployment recover` with the same data root. Under the service lock, Wharfie
verifies the selected and retained releases, unit wiring, PID, ownership,
admission, work and coordinator authority before stopping that unit. It checks
again after the stop. A changed PID, conflicting unit or uncertain owner
blocks the stop. Investigate on the host and retry the same pending request.

If rollback began because B could not start, new versions of B refuse to
start again at `QUIESCING`. An older B may already have returned to `READY`.
In that phase only, recovery can gracefully stop B after matching its live
session, command listener, PID and coordinator acquisition to the installed
release. Before selecting A, recovery checks that B released ownership and
coordinator authority, both listeners are gone and no work remains. If the
stop reply is lost, retry `deployment recover` with the same data root.

If an older B reboots during this `QUIESCING` phase and stays in `STARTING`
with a live session, recovery refuses to stop it. Investigate on the host
and verify a graceful shutdown of B before retrying. Do not use coordinator
takeover or override a live owner.

At `QUIESCENT`, the `current` link may already point to A while the durable
selection still names B. The installation receipt can still list B with A
retained, or already list A with B retained. Recovery verifies both releases
and the exact order of these writes before and after stopping the unit.
Leave the link and receipt in place; recovery finishes the same request.

After selection (`SELECTED` or `ACTIVATING`), a surviving B listener still
blocks starting A. Wharfie probes again after the final work scan and store
handoff, immediately before startup. If A already started and only the reply
was lost, Wharfie verifies A's release, resident ownership, PID and health
and finishes the same request without starting it again.

A pinned revision switch still needs B to run so that it can close admission
and capture the schedule cursors.
If rollback began because B could not start and A also fails, fix A and run
`deployment recover` again. The same request keeps trying A. A rollback
from a healthy B still permits restoration of B.
An inconclusive manager query does not mark B as unstartable. A retry also
cannot replace authority left `ACTIVE` by a `SIGKILL` during the switch.
If the request is already in flight, remote takeover is unavailable until
settlement; investigate the retained writer on the host.

If the guest rejects the request before starting it, Wharfie clears the request
and reports that rollback did not start. The deployment stays settled on B, so
updates and the coordinator commands above remain available. A lost response is
different: the request stays pending until recovery establishes its result.

If the controller dies or loses its response, inspect `deployment status` using
the same arguments. For `resume-rollback`, start a fresh controller with the
same data root and run:

```sh
"$app" wharfie deployment recover \
  --deployment-instance "$deployment_id" --data-root "$data_root" --json
```

Recovery follows the recorded request even when invoked through B. If the
guest reached `ACTIVE` before the handoff finished, recovery reopens only
that request's pause. Settlement requires a healthy A, open admission and
verified retained B. If the guest refused the switch or restored B after A
failed, recovery checks that exact outcome, B's open admission and the retained
pair. If B has since stopped or crashed, the controller clears the finished
request and reports the unhealthy source. Inspect `deployment status` and run
`deployment recover` again to repair B.

Save the `requestId` from the receipt. After success, repeating `rollback`
only verifies A and returns the same ID with `replayed: true`. It cannot
restart a stopped A or select B again. Use `deployment recover` to repair A.
This also repairs a disabled managed unit after checking its identity and
verifies it is enabled and healthy before reporting success.
Only a subsequent successful update to another release enables a new rollback.
Use `deployment update --drain` with B to intentionally redeploy B when
admission is pinned.

## Reproduce the recovery proof

From the pinned development checkout on macOS with Lima installed:

```sh
# Crash with a settled deployment
npm run verify:remote-recovery:systemd:lima -- --snapshot

# Crash while B's update is pending: keep A, then try switching to B in a fresh VM
WHARFIE_REMOTE_RECOVERY_ACTION=restore npm run verify:remote-recovery:systemd:lima -- --snapshot
WHARFIE_REMOTE_RECOVERY_ACTION=update npm run verify:remote-recovery:systemd:lima -- --snapshot
```

The proof creates and deletes a disposable Linux VM, packages an installed
candidate, and uses real SSH and systemd to kill and recover a resident during a
durable timer. It checks the original run, timer deadline and committed output,
and one execution of each activity. The drain cases first prove a timeout
cannot evict live A. They then kill A, repeat the takeover with the same IDs
while admission is closed, and repeat recovery from the selected release.
The update case also kills A after preflight but before the pause. The restore
case kills A again after the guest reopens admission but before controller
settlement. Each extra takeover is replayed while the journal remains pending.
The update case also kills A after the timer completes and checks that B
cannot switch until A's authority is replaced.
On Apple Silicon the proof uses Rosetta to run the x64 deployment payload.
Native x64 GitHub CI runs all three cases without emulation.

The provider inventory and initial deployment journal are synthetic. This proves
the shared packaged recovery path; live AWS and Hetzner provisioning and lifecycle
acceptance remain separate checks. Lima retains checksummed proof receipts and
cleanup evidence; CI retains the bounded, explicitly selected JSON receipts.

The [live deployment acceptance runner](live-deployment-acceptance.md) covers
fresh packaging and real AWS or Hetzner provisioning. Release A's steady-file
workflow captures a guest-local file fingerprint, waits on a fifteen-minute durable
timer, and verifies the retained fingerprint. The submitting controller exits
while that timer is waiting. An attempted B update must exit with status 1 and
leave a new `source-retained` activation outcome, a healthy ACTIVE A, and the
same unfinished work. A's packaged recovery must return `restore` and clear the
pending B release. The runner then kills the resident with `SIGKILL`, uses the
packaged inspection/takeover/recovery procedure above, and checks exact takeover
replay against the healthy replacement.

The same run also crosses a provider-requested host reboot. A changed Linux boot
ID establishes that the host rebooted; the receipt records whether ordinary
service startup recovered automatically or explicit packaged recovery was
needed. This requests a normal provider reboot and does not deliberately test
abrupt power loss or permanent disk loss.

Fresh controller processes must observe the original run completing with its
original timer and first committed activity intact. The proof checks one
completed attempt and one synchronized physical marker per activity, including
boot identities on opposite sides of the reboot. An interruption that occurs
after A's timer already finished fails the proof.

After A completes, `deployment update --drain` selects B while preserving A's completed
history. B must produce its distinct `acceptanceRevision: "B"` CLI result and
complete a new durable run with a one-second timer. The runner then starts
`deployment rollback` from B and pauses the owned controller at the exact guest
status SSH call that follows successful convergence. It verifies guest A is
active while the local journal still records B with pending A, then kills and
reaps the controller group. A fresh B controller must settle the rollback
through packaged recovery. Repeating rollback must reuse the request ID,
retain both run histories, and keep A selected. Recovery replay returns `repair`.

The runner retains bounded private workflow, host, release, and recovery
receipts. The original A executable destroys the deployment, and an independent
provider audit verifies resource absence using the original provider authority
and the authorized A/B release pair. The runner's implementation alone is not
evidence that a live candidate passed.

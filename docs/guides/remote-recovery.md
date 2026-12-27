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

While `deployment update --drain` from A to B is pending, A has to keep running
to finish its accepted work. If A's resident is killed then, for example by the
OOM killer, A can't restart until its old coordinator authority is replaced.
`deployment recover` needs A to start whether you run it from A or from B, so
replace that authority first:

1. Establish that A's resident died. A `drain-timeout`, a lost controller or a
   `degraded` status doesn't show that. Status is always `degraded` during a
   drain.
2. Run the `deployment coordinator inspect` and `deployment coordinator takeover`
   commands above with the same deployment instance and data root. Use a
   controller with this recovery support. The installed A must support
   `service status --retained-transition` to prove which drain is pending.
3. Choose how to finish. Takeover replaces the dead writer and nothing else: the
   drain stays pending, admission stays closed and A's unfinished work is kept.
   - **To keep A**, run A's `deployment recover`. It restarts A, reopens
     admission and clears B.
   - **To continue to B**, run B's `deployment recover`. It uses the saved
     `--drain` request, restarts A and waits for the same unfinished work.
     If the drain times out again, let A finish and retry from B.

Both coordinator commands first check that the journal's pending update used
`--drain`, and that the guest is still draining the committed A for that exact
B. They also require that no resident is running on A. If any of this can't be
proven, they refuse and change nothing.

- **"running or starting"**: A has a resident. systemd retries a crashed A about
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

Every other pending change still refuses these commands, including an update
without `--drain`, a rollback or a drain that has recorded A's quiescence.
Check `deployment status` before starting a drain. If A was already dead, or
if A dies after reopening admission but before the controller records the
abandonment, the controller can be [stuck with B pending](https://github.com/wharfie/wharfie/issues/258).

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

When no managed handoff is needed, B does not need to be healthy. Wharfie
first tries to restart it. If that fails, rollback can proceed only after
proving B is stopped, with no unfinished work or held coordinator authority.
Recover the coordinator as above if necessary. A pinned revision switch still
needs B to run so that it can close admission and capture the schedule cursors.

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

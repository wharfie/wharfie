# Candidate-bound unattended acceptance controller

This directory runs Wharfie's two-provider [operational soak](../../docs/guides/operational-soak.md) unattended from one disposable EC2 controller, so the proof does not depend on a laptop staying awake. Run every command below from this directory. Each campaign uses a new private state directory outside the repository; never reuse a failed campaign's state. All local AWS operations explicitly use profile `wharfie`, account `411430101559`, and region `us-east-2`. The controller uses its scoped, rotating instance role; laptop SSO credentials are never copied.

The candidate version and full commit are parameters. The same commit, `sourceCommit`, supplies both the acceptance harness and the candidate's package bytes: bootstrap fetches the harness at `sourceCommit` and runs `npm ci` there, so a candidate is judged by its own commit's harness. Every bootstrap attempt clones a fresh checkout; nothing from an earlier attempt is reused. Before handing the tree to the install user, bootstrap does two things as root:

- It runs git once on that fresh clone and records every tracked path in `/opt/wharfie-soak/harness-manifest.json`, which is outside the checkout. Each entry has its kind (file, executable or symlink) and SHA-256.
- It deletes the checkout's `.git`.

After `npm ci`, it takes ownership back and strips write permissions. It then reads the tree directly, without git, and fails unless every recorded path is unchanged, nothing is missing, and nothing was added outside `node_modules/`. Each file is hashed through one no-follow, non-blocking descriptor, and a tracked file must have a link count of exactly 1, so a hard link shared with a path the installer controls is refused. This is still a check of the installer's own inodes at one point in time; a writer the installer left open is not revoked (follow-up #207). No privileged git command ever reads anything the installer could write. The operations bundle (`ops.py`, `supervisor.py`, `gate.mjs`, `bootstrap.sh` and the other hashed operations files) may be newer. `campaign.json` identifies it by the operations-file hashes and by `controllerCommit`, the `HEAD` of the checkout `prepare` ran from. `prepare` refuses with `controller-checkout-has-uncommitted-changes` if that checkout has tracked changes, and with `controller-checkout-commit-unavailable` if git is missing, the directory is not a repository, or an operations file is untracked. It then reads each operations file once and refuses with `controller-operations-differ-from-commit` unless the bytes equal that file's blob at `controllerCommit`. Those same bytes supply the recorded hashes and the bundle. A save during `prepare`, or an index flag that hides a change from `git status`, therefore cannot record one commit with different bytes. Untracked files outside the operations set are ignored. For example, the existing v0.0.18 candidate can be soaked again with a later controller from `master`. Prepare all six artifacts from the attested tag build, hold npm publication approval, and use the exact archived bytes for both rehearsals and both full soaks. Preparation rejects a manifest with a different commit, version, artifact set, size, or checksum.

The controller retains the tested sizing: Ubuntu 24.04 x64, `t3.large` (8 GiB), encrypted 40 GiB gp3, standard CPU credits, IMDSv2, no inbound security-group rules, SSM access, and one fixed Elastic IP. The service has `MemoryMax=7000M`; the earlier 4 GiB controller failed during native SEA packaging. Builds remain sequential/offset. AWS guest previews must select exactly `t3.small` with the pinned encrypted gp3 root disk, enforced by the operator gate and the guest IAM policy. Hetzner guests are requested in `fsn1` (`--location fsn1`). Their server type is whatever the packaged Hetzner planner selects; nothing in this controller pins or checks it (on 2026-11-19 it selected `cx23`), so read it from the exported `preview.json`. Both runners restrict SSH to the controller EIP `/32`; see [Security limits](#security-limits) for what enforces that.

No September dollar estimate is current price evidence. Before provisioning, query current Ohio EC2, gp3, and public IPv4 rates plus current Hetzner server/IP rates. The full soak length is a preparation parameter, `--soak-hours 48` or `--soak-hours 72`, recorded in `campaign.json`. Every deadline derives from it: the hard controller window is the soak length plus six hours from preparation (54 or 78 hours), the supervisor's own deadline is the earlier of two hours before the controller stop and its start plus the soak length plus four hours, and `apply` and `start` must run by the start deadline described under [Launch window](#launch-window). Budget controller compute, 40 GiB disk, its public IPv4, one AWS guest and one Hetzner guest for about the soak length plus one hour each, and bounded private S3 inputs/evidence. Standard credits prevent unlimited-credit surcharges. Disk, EIP, retained proofs, and any unrecovered guest continue billing after an emergency stop until audited teardown.

## Preparation and launch

On failure, `ops.py` prints the fixed operator refusal codes described below. For other errors it prints only the exception type; SDK responses, command output and token input are private.

Run the local-only checks. Hosted CI runs the unit tests on every pull request:

```sh
python3 -m unittest discover -s tests -v
bash -n bootstrap.sh
node --check gate.mjs
```

Use a fresh private state directory. `--preview` supplies the providerSpec selectors, which must match a fresh `wharfie` account/network/image preflight taken immediately before preparation; the packaged AWS apply gate independently validates its actual fresh preview before authorizing any guest mutation.

```sh
python3 ops.py prepare --state /absolute/private/new-campaign \
  --preview /absolute/verified-aws-preview.json \
  --assets /absolute/exact-six-candidate-assets \
  --commit FULL_TAGGED_SOURCE_COMMIT --version X.Y.Z --soak-hours 48 \
  --campaign wharfie-soak-YYYYMMDD-vXYZ
```

Inspect the frozen `campaign.json`, `cloudformation.json`, operations hashes, soak length, controller deadline, and source identity. `campaign.json` records a SHA-256 for every operations file. Every command except `prepare` and `status` refuses if any of them changed, so run every command from one clean checkout, either a worktree at the candidate's tagged commit or a later controller commit, and keep it unchanged until teardown. What later commands require is operations files byte-identical to the recorded hashes, not the same checkout. A later `purge-proofs` can run from any checkout of `controllerCommit`. `apply` checks the account and AMI, records the create attempt before calling CloudFormation, and creates one exact CloudFormation stack. Lost responses reconcile that exact stack; they never recreate a campaign. If the create genuinely failed, `apply` exits with `campaign-stack-create-failed-rerun-apply`; fix the cause and rerun `apply` with the same state. A rerun first looks up the campaign stack by name and reconciles it if it exists. It creates again, with the same request token, only when CloudFormation reports that no stack has that name. Any other lookup failure or a foreign stack refuses. A rerun also refuses with `campaign-bucket-exists-without-stack-prepare-new-campaign` when no stack has the name but the campaign's fixed-name proof bucket exists. That means an earlier create got that far and its stack was deleted outside this tool; another create would fail on the bucket after launching a billed controller. If a create may still be in flight, wait a minute and rerun `apply`, which then adopts the stack, even inside the last 20 minutes before `startByUtc` (see [Launch window](#launch-window)). Otherwise take a read-only inventory, review and remove the retained bucket by hand, and prepare a new campaign. Only a `head-bucket` 404 counts as absence. Any other failure, such as a 403 or a network error, refuses with `campaign-bucket-absence-unverified-rerun-apply`; the bucket's absence could not be verified, so rerun `apply`. If that error persists, inventory the bucket name before doing anything else.

```sh
python3 ops.py apply --state /absolute/private/new-campaign
```

`ops.py` writes no transcript files. A shell redirection creates them with the shell's umask, so during the November campaign `apply.log` and `start.log` were world-readable (0644) until fixed by hand. To keep a transcript, run the command under a private umask instead of a plain redirection:

```sh
(umask 077; python3 ops.py apply --state /absolute/private/new-campaign > /absolute/private/new-campaign/apply.log 2>&1)
```

The six exact candidate inputs are uploaded with SSE-S3 and SHA-256 readback checks into the campaign's private bucket. The operations bundle is uploaded last. A short, digest-pinned userdata script waits for that bundle, verifies its bytes, and installs root-owned runtime code. This avoids the previous nearly exhausted 16 KiB userdata limit. A failed input upload can be resumed with `stage-inputs` using the same state. Bootstrap downloads no mutable GitHub release assets; only the immutable harness commit is fetched from GitHub. Node 24.13.1's Linux tarball digest and npm 11.12.0 remain pinned.

Deliver the existing `HETZNER_TOKEN` through private stdin to `ops.py token`; never put it in arguments, userdata, logs, or an environment file. `token` passes it to the AWS CLI through a pipe (`--value file:///dev/stdin`), so neither `ops.py` nor the request file writes it to disk, and it never appears in argv. The AWS CLI itself writes request and response bodies, including the secret, to `~/.aws/cli/history/history.db` when the `wharfie` profile sets `cli_history = enabled`, and no option turns that off for one command. `token` therefore refuses, before reading stdin, unless `aws configure get cli_history --profile wharfie` reports the setting unset or `disabled`. The parameter is then read back. It is stored in one exact SSM SecureString under the AWS-managed `alias/aws/ssm` key and never overwritten. If the put fails, `token` exits with `campaign-token-not-stored-rerun-token`; rerun it with the same token. A rerun accepts an existing parameter only when it holds the same SecureString value under `alias/aws/ssm`. The supervisor reads it into memory and maps it to `HCLOUD_TOKEN` only for Hetzner child processes.

Bootstrap first deletes any readiness receipt, including the old one in the service user's home. Only after every check passes does it publish a fresh receipt: `/etc/wharfie-soak/bootstrap-ready.json`, written atomically by root in a root-owned directory no other user can write, and bound to the campaign's `specSha256`. A failed or interrupted retry therefore leaves no receipt. After SSM confirms successful cloud-init and that receipt, run `start`. Over SSM it requires the receipt to be a regular, root-owned file of this exact spec; the unit's `ConditionPathExists` names the same path. It verifies the fixed EIP and external stop schedule before enabling the service. Keep `authorize` running during initial setup: it approves the two exact AWS deployment IDs only after checking the immutable preview, candidate/harness commit, account, placement, image, root disk, and SSH `/32`. The controller role has no IAM privileges, cannot approve its own gate, and starts with read-only EC2 permissions. A failed or timed-out watch read is logged to stderr as `watch-read-failed` and retried on the next five-second cycle. It never counts as absence or approval. `authorize` stops after ten consecutive cycles with a failed read, after 15 minutes without a fully successful cycle, or at its two-hour limit, which it checks before every read; rerun it with the same state. An approval failure is never retried.

```sh
python3 ops.py start --state /absolute/private/new-campaign
python3 ops.py authorize --state /absolute/private/new-campaign
```

The two 15-minute rehearsals run sequentially and must both pass with verified cleanup before either full proof is accepted. Full builds are offset, then the AWS and Hetzner soaks overlap. Confirm both full runs' initial exports and fixed deadlines before leaving setup. Initial creation is limited to two hours, resumed observations to thirty minutes including runner cleanup, and explicit cleanup to twenty minutes, followed by a bounded TERM-to-KILL grace period. The acceptance runner retains its stricter five-minute observation limit. Every child except explicit cleanup is also capped at the supervisor deadline. A full soak must therefore end at least 45 minutes before that deadline: the 30-minute resumed-observation budget, five minutes of scheduling slack, and ten minutes for export retries before the final observation. Its final observation and runner teardown are then never terminated. The supervisor checks this before launching a full soak and again once the runner fixes the soak's end. If the time is insufficient, it fails the run early with a recorded `failureReason` and cleans up. A failed observation export is retried up to three times, after 15, 30, and 60 seconds, and no retry starts more than ten minutes after the first attempt. If it still fails, the run fails.

## Launch window

`start` launches the supervisor, and the setup after it has a fixed budget of two hours: both rehearsals, their gate approvals, and both full builds until the later full soak has started. This is the same two-hour window `authorize` watches. Measured setup was 57 minutes on 2026-11-19 (`start` returned 22:11:14Z, the Hetzner soak began 23:07:43Z, including a 37-minute gap partly caused by an `authorize` crash). On 2026-11-05 one rehearsal took 22 minutes from supervisor start to export. The budget leaves about one hour of headroom over the slowest measured setup.

After setup, the supervisor deadline must still hold the full soak and its 45-minute final-observation margin. With the deadline two hours before the external stop, `apply` and `start` therefore refuse with `campaign-start-window-passed-prepare-new-campaign` once less than the soak length plus 4 hours 45 minutes remains before the stop. That is 75 minutes after `prepare`, which prints the deadline as `startByUtc`. `prepare` applies the same rule and refuses with `campaign-window-cannot-hold-setup-and-full-soak` unless at least one hour remains for `apply`, bootstrap, `token`, and `start`. Measured: 9 minutes on 2026-11-05 and 46 minutes on 2026-11-19. Run `apply` well before `startByUtc`, because bootstrap must finish before `start`. `apply` therefore refuses to create a stack with `campaign-start-too-close-for-apply-prepare-new-campaign` once less than 20 minutes remains before `startByUtc`, because such a stack would be billed but `start` could no longer use it (`apply` to `start` measured 10 m 55 s on 2026-11-19). `prepare` prints that cutoff as `applyByUtc`. A first `apply` refuses before any AWS call. A rerun after an attempted create still reconciles first: it records a campaign stack it finds by name and continues, and it refuses only when CloudFormation reports no such stack, before any bucket check, state write, or create. The refusal prints the seconds left on stderr, and a successful `apply` prints them as `secondsBeforeStartBy`. An `apply` rerun for an already recorded stack is not subject to this margin. If a create was attempted but no stack was recorded and the start window has closed, `apply` can no longer reconcile. Run `abort-setup` with the same state instead. It finds the campaign stack by name, records it, and deletes it when no guest writes were authorized. Then take a read-only inventory before preparing a new campaign. The constants live in `supervisor.py` and `ops.py` imports them, so the operator and supervisor rules cannot drift.

## Security limits

Guest SSH ingress is limited to the controller EIP `/32` by the runner (`--allow-ssh-from`) and by the operator's gate check of the AWS preview (`allowedIpv4`). The guest IAM policy cannot enforce it. The EC2 service authorization reference lists no condition key for the CIDR, port, or protocol of `ec2:AuthorizeSecurityGroupIngress`; it offers only `ec2:Region`, resource tags, `ec2:SecurityGroupID`, and `ec2:Vpc`. The policy therefore limits ingress changes to the campaign's tagged guest security groups only. Code running with the controller role after guest authorization could add wider ingress to those groups. For Hetzner guests only the runner enforces the `/32`: there is no operator gate, and AWS IAM does not govern the Hetzner token.

## OS maintenance on the controller

Bootstrap closes the one automatic path known to have restarted the supervisor: Ubuntu's daily APT run, followed by needrestart's automatic restart of services. It does two things, for the controller's whole life:

- It masks `apt-daily.timer`, `apt-daily-upgrade.timer` and their two services, and disables `unattended-upgrades.service`, so the stock daily APT update and upgrade no longer run.
- It installs `/etc/needrestart/conf.d/wharfie-soak.conf`, which contains exactly `$nrconf{override_rc}->{qr(^wharfie-soak\.service$)} = 0;`. needrestart matches each `override_rc` regex against the unit name, so its automatic mode, as run by the apt hook, does not restart this unit. That holds even after a package installed by hand over SSM; an interactive needrestart user can still select the unit.

This is not a freeze of all OS maintenance. Known paths it does not block:

- snap refreshes, including the snap-packaged SSM agent on images that use it;
- Ubuntu Pro and ESM activity;
- fwupd metadata refresh;
- any configured Landscape jobs;
- a package maintainer script that restarts a service directly;
- a host reboot.

None of these is known to restart this locally installed unit. On 2026-11-27 the stock `apt-daily-upgrade` run upgraded `libexpat1`, which `python3` maps. needrestart then restarted `wharfie-soak.service`, and the stop failed both full soaks 2 h 18 m in, while Wharfie stayed healthy.

Leaving the daily APT run off is acceptable here. The controller is disposable: it lives at most the soak length plus six hours (54 or 78 h), boots the newest pinned Ubuntu image selected by the fresh preflight at `prepare`, and its security group has no inbound rules. A security update that lands during a campaign waits for the next campaign's image. Before writing `bootstrap-ready.json`, bootstrap verifies all of this and fails if any check does not hold:

- `systemctl show` answers for every unit. A lookup failure refuses; it is never read as "off".
- Each of the four units is exactly `LoadState=masked`, `UnitFileState=masked` and `ActiveState` `inactive` (or `failed`, which is not running).
- `unattended-upgrades.service` is absent (`not-found`), or loaded with `disabled` or `masked` and `inactive`. Any other state refuses, including `enabled-runtime`, `static`, `activating` and `deactivating`.
- The drop-in matches the expected bytes exactly.
- The needrestart configuration is constrained to what can be checked exactly. `/etc/needrestart/needrestart.conf` must have the MD5 recorded for it in the package's conffiles (`dpkg-query -W -f='${Conffiles}' needrestart`). `conf.d/` must hold exactly the packaged conffiles plus the drop-in, each unmodified. A packaged snippet that is missing fails, as does an extra one. Any local edit, extra snippet, missing file or failed package query fails bootstrap. To change needrestart on the controller, change this rule first.
- As a positive control, Perl loads that exact configuration as the apt hook does: `$opt_m = 'u'`, `NEEDRESTART_MODE=a`, `$opt_r` unset and `$nrconf{has_pam_systemd}` set, as observed on Noble with needrestart 3.6-7ubuntu4.6. Every `override_rc` regex that matches `wharfie-soak.service` must deny the restart, because Perl hash order is not precedence.

A daily run may already have started when the controller boots. Before its first `apt-get`, userdata stops the two timers so they start nothing new. It then waits for both daily services to report `inactive` or `failed`, for at most 25 minutes of wall time, and fails if they do not. Every `systemctl` call during the wait is a read-only probe, or stops a timer. Each is limited to the time that remains with `timeout -k 5`, which sends TERM at the limit and KILL 5 s later, so an unresponsive manager overruns the bound by at most that grace. Plain `timeout` only sends TERM and is not a hard bound. The `apt-get` calls are deliberately TERM-only, because `install` does dpkg work that must not be killed outright. `apt-daily-upgrade.service` is a oneshot unit, so it reports `activating` while it upgrades. Bootstrap repeats the same bounded wait before masking the units. Neither stage stops or kills a running upgrade: with `KillMode=process`, stopping the service would not end its dpkg work, and killing dpkg could leave packages half-configured. `apt-get install` passes `-o DPkg::Lock::Timeout=600`, so it waits up to 10 minutes for the dpkg frontend lock. That option does not make `apt-get update` wait for `/var/lib/apt/lists/lock`: on Noble's apt 2.8 a held lists lock fails it at once with exit 100. Both stages therefore retry `update` only while its error says `Could not get lock`, for at most 15 minutes, and fail at once on any other error. Each backoff sleep is capped at the time remaining. These failures can only fail provisioning before `start`; they cannot stop a running soak.

Neither the userdata nor cloud-init asks for a blanket upgrade. Both only `apt-get install` named packages before the service is started, but installing by name can still upgrade those packages and their dependencies.

The guests are unaffected and left unchanged. Their Wharfie resident is a systemd user service under a lingering `user@UID.service`, which needrestart reports as a user session and never restarts.

## Scheduling, diagnostics, and recovery

The supervisor now sleeps until the next anchored observation instead of repeatedly invoking `--resume --step` and reuploading unchanged reports. The wait is monotonic-bounded and rejects backwards wall time. Each actual observation still starts a fresh controller process; no existing run directory is recreated.

Every run attempts to retain fsynced lifecycle metadata: child start/exit, termination request, escalation, fixed deadline values, first signal/stop reason, and wall/monotonic timestamps. Raw exception strings and credential values are excluded. A SIGTERM, SIGINT or SIGHUP is recorded as the fixed cause `signal-SIGTERM`, `signal-SIGINT` or `signal-SIGHUP`. The handler only notes the first signal and wakes a watcher thread, which requests the stop; it takes no lock. At process start, before signal handling, locking, network or credential work, the supervisor binds its stop record, `/var/lib/wharfie-soak/stop-<specSha256>.json`. Because the name is spec-specific, another campaign's record can never block it. A signal stops new launches the moment the handler runs, before any I/O completes. The watcher then sets the stop and writes the record (fsynced file, rename, fsynced directory). A failed write is printed as `stop-record-write-failed` and reported in diagnostics as `stopRecordFailed`; it is never ignored. The stop is also saved to `supervisor.json` as `stopReason` before any cleanup or export. The Hetzner token is fetched only when a Hetzner child needs it, so a failing parameter lookup affects only Hetzner work. A run ended early records one fixed `stopReason`, whether the run failed with an exception or its child was terminated:

- a signal cause, or `full-build-start-deadline`, for a campaign stop;
- `campaign-deadline` when the supervisor deadline passed;
- `child-operation-timeout` when one child operation exceeded its own budget.

A cleanup child terminated by its budget records `cleanupStopReason`.

**Only the first supervisor process ever started for a campaign may create runs.** At the end of a successful bootstrap, root publishes a one-shot creator token, `/var/lib/wharfie-soak/creator-token-<specSha256>`. Bootstrap deletes any stale token at entry, together with the readiness receipt. It issues a token at most once per spec: first it writes a durable, root-only record `/etc/wharfie-soak/creator-token-issued-<specSha256>`, atomically and fsynced, and while that record exists a re-run republishes only the readiness receipt.

After reading `campaign.json` for the spec, and before signal handling, network calls or anything else, the supervisor makes three claims in order. The first that fails makes the process cleanup-only and stops the claim:

- **In-boot latch:** `/run/wharfie-soak/started`, created exclusively on tmpfs, which is always writable. The unit's `RuntimeDirectory=wharfie-soak` with `RuntimeDirectoryPreserve=yes` keeps it across service restarts until a reboot. Because it comes first, a same-boot retry after any later failure, a full or unwritable state disk, say, is cleanup-only.
- **Token:** the supervisor unlinks the token. An unlink needs only write permission on the state directory and no free space, and only one process can do it.
- **Durable marker:** `/var/lib/wharfie-soak/first-start.json`, created exclusively (`O_CREAT|O_EXCL`), bound to `specSha256`, with the file and its directory fsynced.

A reboot clears only the first; the marker still applies. A process is the creator only if it consumed the token, freshly created both latches and, before creating the marker, the state directory held no supervisor artifact. Supervisor artifacts are:

- its summary and diagnostics (`supervisor*` other than the lock);
- the marker;
- stop records;
- per-run logs and archives (names starting with a run label);
- any entry under `runs/`.

Anything else is ignored, including bootstrap's `homes/`, the `.npm/` cache that `npm ci` leaves in this `HOME`, and the lock. A read error counts as activity. If either latch already exists, or any step of creating one fails, or there was prior activity, the process is cleanup-only for its whole life. A process whose marker create failed still writes its own cleanup-only summary, so the next start is not a creator either. A first process that wrote nothing at all leaves the campaign unclaimed, and the next start creates normally.

Inside the creator, the in-memory stop is the only thing that inhibits new work. It is set the moment the signal handler runs, before any I/O, and once it is set the creator never dispatches again. The spawn gate in `invoke` is checked after any blocking credential lookup and immediately before the child starts. The durable stop record and `supervisor.json` are evidence only: nothing reads them to decide whether a run may start.

**A supervisor crash or restart therefore ends the campaign, and a failed campaign stays failed.** A cleanup-only process never creates or resumes a run. It records the first recorded cause as `stopReason`, or `supervisor-restarted` if there is none, sets `restarted`, and finishes the campaign as `failed`. If `supervisor.json` is unreadable, it is kept as `supervisor.json.unreadable`, and cleanup proceeds from the run directories on disk (`summaryUnreadable`). To soak again, prepare a new campaign. `--repair-cleanup` never claims the marker.

Both kinds of process end the same way:

- **Inventory:** every run directory on disk without a settled, exported outcome is collected, including one whose outcome was never saved because the process died (`failureReason: outcome-not-saved`).
- **Round-robin cleanup:** each round gives every such run one cleanup attempt before any retry, and before any proof upload. A slow or failing run therefore cannot take another run's first cleanup.
- **Separate limits:** cleanup is capped at three attempts per run across all activations, and an attempt counts only once a cleanup child has started. A credential lookup failure or a spawn failure happens before any child exists. Either is retried with capped backoff (5 to 40 s) within the reserve, and if it persists it spends no attempt, so a later activation retries. The reserve is rechecked after every wait and again after the credential lookup, immediately before each cleanup spawn. Proof exports are not capped by the cleanup limit and are retried on every activation.
- **Exit status:** the exit stays non-zero while any existing run is not cleaned up and exported, so systemd restarts the supervisor and retries. A run with no run directory has nothing to clean up.
- **Terminal summary:** it keeps its first `finishedAt`, `status`, settled outcomes and `stopReason`, even a null one, and counts each later activation in `replays`. A signal to such a process appears only in its process diagnostics.

Within 40 minutes of the external stop, both cleanup and export are deferred, preserving recovery authority. On 2026-11-27 the process restarted by needrestart instead finished again and overwrote `stopReason` with `null`. `supervisor-diagnostics.json` reports the campaign's `status` and persisted `stopReason`; this process's own state is in `processStopRequested` and `processStopReason`. Small stdout chunks are drained immediately, even when log writes fail. Each successful observation and final settlement attempts to export a bounded diagnostic archive containing the current and previous 4 MiB log rotations plus lifecycle events, with SHA-256 readback verification. Diagnostic history is bounded, so rotation can discard older phase output; the last cancellation events are retained when storage is available. Numeric controller disk/cgroup OOM counters and deadline/stop metadata have an export attempted once per minute while a child is active. These health exports use one background daemon worker, with SDK timeouts, retries, and readback limits; a slow attempt suppresses additional attempts and never delays child deadline checks or shutdown. The controller journal is persistent with a seven-day/256 MiB cap.

Diagnostics are optional evidence. Logging/export failures cannot prevent child termination/reaping, required report/recovery exports, terminal summary export, collection, or audited teardown. Run manifests and collection receipts identify unavailable optional diagnostics. Present diagnostics are size/hash checked before inclusion; required proof or recovery failures still fail closed.

`status` reads only exported evidence. A missing export, partial proof, failed proof, or timed-out child is never a pass. Failed proofs remain failed after cleanup. Exact-run cleanup/export receives at most three automatic settlement attempts across restarts. If cleanup is uncertain, the exact executable, journal, SSH authority, and receipts are archived (bounded to 1 GiB uncompressed/512 MiB compressed), and the local recovery disk remains intact.

The independent EventBridge action stops only the exact controller at the fixed controller deadline. It cannot guarantee deletion of a guest if the entire controller fails. It preserves the encrypted disk and fixed EIP for exact-run recovery. Normal guest cleanup is automatic; full controller teardown remains an explicit audited operation. Do not add a timeout around the systemd supervisor or start it as a child of a short-lived SSM session.

For recovery, restart the same controller with its original EIP; stop the ordinary service, then use the existing `supervisor.py --repair-cleanup LABEL` command through SSM. This invokes only packaged cleanup for one of the four known labels and preserves the failed proof. Never rerun initial creation or widen guest ingress.

`manualInventoryRequired: true` in a run outcome means the runner reported `manual-inventory-required` after an attempted apply with no journal. The run stays failed and cleanup stays outstanding: automatic retries remain capped, recovery files are exported, and `teardown` refuses. Keep the controller disk and EIP. Follow the [manual inventory steps](../../docs/guides/live-deployment-acceptance.md#receipts-and-interrupted-cleanup) and retry `--repair-cleanup` if the journal becomes available. Neither a missing journal nor a manual listing counts as a cleanup receipt.

To confirm absence the supervisor and `teardown` require the run identity, a matching `retirement.json`, and the final runner report with a complete zero-count inventory for the provider and a removed workspace. A bare `absent` status does not suffice.

## Terminal collection and full owned cleanup

The attempt cap limits starting cleanup children. A restart still checks receipts left by the third child and, if valid, exports them with the failed run. Only a completed `abort-setup` before guest authorization exempts a purge from checking the local proof copy. A refused abort grants no exemption.

After all terminal exports, collect and verify their hashes. Independently recheck both providers' exact guest IDs and ownership inventories using the collected run identities before deleting controller authority. The packaged cleanup receipts already include an independent provider inventory; a fresh operator-side check provides the final external confirmation.

```sh
python3 ops.py collect --state /absolute/private/new-campaign
python3 ops.py teardown --state /absolute/private/new-campaign
```

A failure in `package`, `verify-executable`, `local-cli`, or `preview` can settle as `neverCreated: true` when the receipts show `applyAttempted: false`, no deployment instance ID, cleanup status `not-created`, and a removed workspace. The supervisor leaves `cleanupVerifiedAbsent` false because no provider inventory established absence. The run stays failed, and a failed rehearsal still prevents both soaks from starting.

By `preview-next` the runner has recorded a deployment instance ID. Even if apply never started, the runner's `not-created` receipt and removal of the local workspace do not settle that run. The supervisor leaves both flags false and `teardown` refuses. Preserve the collected evidence and take a fresh read-only inventory of both providers before a reviewed manual teardown.

`teardown` checks the exported proof for each run. For a never-created run, it verifies the provider, run ID, failure phase and cleanup evidence in the collected, hash-listed `run.json`, `report.json`, `retirement.json`, and final cleanup report. Before `teardown`, still take a fresh read-only inventory of both providers' owned resources, as the packaged cleanup receipts recommend. It removes only the exact tagged stack, verifies the controller instance, original root volume IDs, Elastic IP, security group, IAM roles/profile, Scheduler schedule/group, and campaign token are absent, and restores/verifies the retained bucket's TLS-only policy. It retains the private candidate/proof archive by default. `purge-proofs` is a separate operation: it verifies local proof hashes, bucket ownership, and the finite allowed key set before deleting the archive. Do not purge the fresh candidate's acceptance evidence as part of routine controller cleanup.

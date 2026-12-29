# Run an operational soak

This opt-in checkout proof keeps one disposable host running periodic durable
work for 48 or 72 hours. Run it once for AWS and once for Hetzner. It records
completion, committed history, physical activity executions, and resource growth,
then destroys the deployment and independently verifies provider cleanup.
It creates billable resources. A passing short rehearsal is not a passing soak.

Use the controller prerequisites and narrow SSH access described in
[live deployment acceptance](./live-deployment-acceptance.md). AWS uses the
`wharfie` profile in the examples below. A Hetzner token must be available as
`HCLOUD_TOKEN`. Credentials stay on the controller.

## Campaign results

| Campaign                          | Candidate                                   | Result                                                        |
| --------------------------------- | ------------------------------------------- | ------------------------------------------------------------- |
| `wharfie-soak-20261119-v017b`     | v0.0.17, source `ea93520`, 48 hours         | Passed on AWS and Hetzner. Published as the v0.0.17 preview.  |
| `wharfie-soak-20261105-v016`      | v0.0.16, source `6739bb9`, 72 hours planned | Failed at the Hetzner rehearsal. v0.0.16 was never published. |
| `wharfie-soak-20260915-stable-v6` | v0.0.15, source `aae74e0`, 72 hours         | Aborted after about fifteen hours on both providers.          |

### November 2026 campaign result: v0.0.17

Campaign `wharfie-soak-20261119-v017b` tested the exact v0.0.17 release files
from source `ea93520`, with 48-hour soaks: AWS `t3.small` in `us-east-2` and
Hetzner `cx23` in `fsn1`. One disposable EC2 controller ran it. The launch
needed an operator retry of the gate-approval step, which
[PR #180](https://github.com/wharfie/wharfie/pull/180) later fixed; the 48-hour
soaks themselves ran unattended.

Both fifteen-minute rehearsals passed on 2026-11-19 with three workflows each
and cleanup verified absent. The AWS soak started at 2026-11-19T23:00:49Z and
the Hetzner soak at 23:07:43Z, with fixed ends 48 hours later at
2026-11-21T23:00:49Z and 23:07:43Z. Each completed 192 of 192 workflows. The
same resident process and host boot remained throughout both soaks, and no
resource guard tripped. The supervisor recorded the campaign as passed at
2026-11-21T23:09:52Z.

| Measurement                                      | AWS                          | Hetzner                      |
| ------------------------------------------------ | ---------------------------- | ---------------------------- |
| Resident RSS, start to end (peak); limit 512 MiB | 193 → 235 MiB (peak 235 MiB) | 196 → 235 MiB (peak 241 MiB) |
| Mean workflow latency                            | 23 s (range 21–43 s)         | 51 s (range 48–55 s)         |

A person reviewed the measured growth before publication. Both guests'
cleanup was verified absent by the runner and by an independent inventory.
The controller was removed and verified absent at 2026-11-23T15:36:16Z;
the private S3 proof archive is retained.

This is the first completed soak. It is 48 hours, not 72. It does not test
crash, reboot, update, or disk loss; the live acceptance run covers the first
three. The resident ran without a restart, but that does not rule out the
[known issue](recipient-preview.md#known-issue-operator-commands-while-the-service-writes)
with operator commands that run while the service writes.

### November 2026 campaign result: v0.0.16

Campaign `wharfie-soak-20261105-v016` started on November 5, 2026 to test
v0.0.16 from source `6739bb9` for 72 hours. The AWS rehearsal passed and
cleaned up. The Hetzner rehearsal failed at `preview` before creating
anything: Hetzner had removed the image `deprecated` response field on
November 2, and v0.0.16 required it. The campaign stopped there and stays
recorded as failed. No full soak ran.

Its controller was torn down on November 18 and verified absent; the private
proof archive is retained. The held v0.0.16 publication was rejected on
November 19, so v0.0.16 was never published.
[PR #175](https://github.com/wharfie/wharfie/pull/175) fixed the decoder in
v0.0.17, and [PR #177](https://github.com/wharfie/wharfie/pull/177) brought the
controller into the repository and fixed how it settles a run that never
created anything.

### September 2026 campaign result

The terminal reports for `wharfie-soak-20260915-stable-v6` were recovered and
verified on November 4, 2026. Both fifteen-minute rehearsals passed. The full
AWS run completed 62 of 288 workflows and the Hetzner run completed 61 of 288
before both aborted after approximately fifteen hours. Neither is a passing
72-hour soak.

The retained failures report cancellation during AWS history inspection
(`SIGKILL`) and Hetzner workflow observation (`SIGTERM`). Both supervisor
observer exits were 124. These records do not establish a workload defect or
identify what triggered cancellation. The scheduled controller stop happened
on September 18, after the campaign had already settled on September 16.

All four runs exported successful guest cleanup and workspace-removal receipts.
Fresh November 4 checks independently found both providers' guest resources
absent. The abandoned controller stack, root disk, allocated IP, security group,
IAM and scheduler resources, and campaign token copy were then removed and
independently verified absent. The private S3 proof archive and verified local
copies remain. The controller no longer retained the September journal, so its
inspection did not establish the cancellation trigger.

Controller teardown is a separate operation: stopping a controller alone can
leave its disk, allocated IP, credentials, and proof archive behind.

The campaign tested published v0.0.15 from source `aae74e0`, before the journal
performance change in PR #168. A cleaned failed run cannot be resumed into a
passing result, so acceptance stayed open until the complete candidate-bound
v0.0.17 campaign above. [PR #165](https://github.com/wharfie/wharfie/pull/165)
added this gate.

## Rehearse, then run

Start with `--soak-hours 0.25` for a fifteen-minute rehearsal. After it passes,
use `48` or `72`. Each invocation provisions a new host; do not reuse a run
directory for another proof.

```sh
AWS_PROFILE=wharfie npm run verify:deployment:live -- \
  --provider aws --region us-east-2 --allow-ssh-from <publicIPv4/32> \
  --soak-hours 72 --output-dir /absolute/new/aws-soak --step

npm run verify:deployment:live -- \
  --provider hetzner --location fsn1 --allow-ssh-from <publicIPv4/32> \
  --soak-hours 72 --output-dir /absolute/new/hetzner-soak --step
```

`--step` completes one observation and exits with a `running` report, retaining
the host and its private controller workspace. Reconnect from a fresh process:

```sh
AWS_PROFILE=wharfie npm run verify:deployment:live -- \
  --resume /absolute/new/aws-soak

npm run verify:deployment:live -- --resume /absolute/new/hetzner-soak
```

Without `--step`, the observer continues through the fixed deadline and cleanup.
Every packaged operation also uses a fresh controller process. Resume uses the
saved deployment identity, executable digest, journal, SSH identity, and workload
checkpoint. It does not build or provision another host or extend the deadline.
To perform just one observation from a scheduler, add `--step` to `--resume`.

Keep the observing computer awake, online, and at the permitted public address,
or arrange periodic resume invocations from that same controller environment.
For a release campaign, the
[unattended soak controller](../../scripts/soak-controller/README.md) runs both
rehearsals and both full soaks against an exact candidate from one disposable
EC2 controller, then settles cleanup and exports the proofs.
An idle gap exceeding two observation intervals, measured from the previous
resource sample to the next observation's start, fails the proof and triggers
cleanup. Active observation work has its separate five-minute deadline.
The application runs under the guest's resident service between observations;
the observing process is responsible for scheduling the next workflow.

To use an exact verified candidate instead of packing the checkout, add both
`--artifact-dir /absolute/private/candidate` and
`--expected-commit <40-character-source-commit>` to the initial invocation.
The directory must contain all six preview assets, including the exact core and
AWS companion tarballs, manifest, checksums, executable, and artifact record.
The builder validates them before installing and records their source identity.
Candidate assets alone do not establish that a version has been published.

## What the proof measures

The fixture captures a host-local file fingerprint, waits on a one-second durable
timer, and verifies the fingerprint. Full soaks schedule a run every fifteen
minutes; rehearsals use four-minute intervals. Each observation has a five-minute
budget for fresh controllers, cross-region SSH, history, workflow, and resource
checks. The schedule reserves a complete observation window before the deadline,
then takes a final resource and marker sample. A 72-hour run has 288 workflows;
the fifteen-minute rehearsal has three, with two minutes of admission slack for
the last workflow. Each submission has a persisted
idempotency key and retains the returned run ID, so an interrupted observer can
retry the same submission without starting another run.

Each observation verifies one committed attempt and one physical execution per
activity, expected workflow output, and the original and most recent retained
histories. The final observation audits every physical activity marker file. Samples track
resident identity, RSS, cumulative CPU ticks, application/state/payload disk use,
available disk space, and approximate user journal size. RSS is recorded as the
total and as its anonymous, file-backed, and shared-memory parts
(`RssAnon`, `RssFile`, `RssShmem`), and the progress summary reports each. The
file-backed part includes the resident's mapped LMDB pages, which grow with the
store and are reclaimable; the 512 MiB guard still applies to the total.
Samples retain their
observation start and resource collection times. `maximumSampleGapMs` reports
the actual gap between resource samples; `maximumObserverIdleGapMs` reports
the inactive portion checked against the two-interval limit. Older checkpoints
without observation start times retain the stricter sample-to-sample check.
Reports are bounded and
contain no raw application payloads or environment dumps. Resource guards fail
the proof when fixed memory or disk limits are crossed; measured growth still needs
review even when the guards pass.

Failure reports distinguish observation deadlines, late admission, and named
resource guards. They retain only allowlisted numeric measurements and limits;
raw command output and exceptions are excluded. Older failed attempts retain
their original results and can be cleaned up, but cannot resume under the
revised observation budget.

Before the soak starts, a failed packaged apply also identifies the two fixed
activation errors for artifact upload and service convergence when the complete
error message matches exactly. These categories identify the failed step; they
do not imply that its internal SSH timeout fired. Unknown or truncated errors
remain generic, and no raw command output is retained.

The same resident and host boot must remain present throughout this soak.
Crash, reboot, and update recovery are separate scenarios in the existing live
acceptance run. A soak failure remains a failure after successful cleanup.

## Review a finished pair

Use both private run directories from the same frozen candidate. Keep the
terminal `soak-progress.json` with the checkpoint, run, report and retirement
receipts. For controller exports, keep both `export.json` files and the
parent `supervisor.json` in the collected layout so the reviewer can check
the campaign result. Use the controller's collection and teardown checks
for file integrity and independent cleanup verification.
The review requires version 2 resource samples. Older samples such as v0.0.17
lack the RSS breakdown; use their reported totals for historical comparison
only. This command reads receipts only:

```sh
node scripts/review-soak-pair.js --aws /path/to/aws-run --hetzner /path/to/hetzner-run
```

The default is 48 hours (192 workflows per provider). Pass `--hours 72` only
for a separate 288-workflow experiment. Record the candidate commit and
core digest, workflow counts, boot and resident continuity, guard results,
and cleanup for both providers. A failure or a missing shared candidate
is not a pass. Even with `checks-passed`, record your judgment of:

1. First-half and second-half growth in anonymous and file-backed RSS,
   available disk, application state and journal size. Compare the same
   metrics from the shorter campaign before claiming growth has levelled off.
2. Guest package activity around any spike. In `guest-maintenance.json`,
   compare the timestamps and `utcOffset` with the samples. The final
   observation reads bounded tails of `/var/log/apt/history.log` and
   `/var/log/dpkg.log` plus the two `/run/reboot-required` and
   `/run/reboot-required.pkgs` indicators over the existing SSH transport.
   Only recognized lines are retained. Check file status, `truncated`,
   `omittedLines` and `coversWindow`. Missing or rotated logs may leave
   gaps. Record an unknown cause when evidence is incomplete. The controller
   diagnostics archive is not the guest journal.

### OS updates and journal growth

On the stock Ubuntu 24.04 images, unattended upgrades remain enabled.
The daily timer has a randomized delay. Disabling package upgrades during
cloud-init does not disable that timer. Wharfie does not enable automatic
reboot. A pending kernel update can require an operator reboot. The stock
`needrestart` policy excludes the
per-user service manager, so a running resident can keep old libraries
until a restart, update or reboot. With lingering enabled, the user service
starts again after reboot; a reboot still breaks the soak continuity test.

Repeated SSH logins also grow the journal even when the app logs nothing.
On the default persistent journal, systemd uses up to 10% of the filesystem
(capped at 4 GiB) and aims to leave 15% free. Initial free space and
partition growth can lower the effective cap. Check `journalctl --disk-usage`
on the host. To set a smaller host-wide budget, put `[Journal]` followed by
`SystemMaxUse=200M` on its own line in `/etc/systemd/journald.conf.d/size.conf`.
Apply the setting before the campaign with `sudo systemctl restart systemd-journald`.

In the v0.0.17 soak the user journal grew from 8 to 28–29 MiB in 48 hours.
The [login measurements](https://github.com/wharfie/wharfie/issues/200)
found about 2.4 KB per SSH login on the test VM. This is one reason to
compare login counts as well as workflow counts between campaigns.

## Cleanup, cost, and state retention

The observer always attempts packaged destruction after completion, failure, or
handled cancellation, then independently inventories the owned resources. A
process killed without a handler, offline controller, or expired credentials
can interrupt that cleanup. Resume destruction explicitly:

```sh
AWS_PROFILE=wharfie npm run verify:deployment:live -- \
  --cleanup /absolute/new/aws-soak

npm run verify:deployment:live -- --cleanup /absolute/new/hetzner-soak
```

Refresh AWS SSO before cleanup if necessary. Keep the run directory private and
retain its workspace until cleanup is confirmed. It contains the deployment
journal and SSH identity needed to operate and destroy that exact deployment.
Successful cleanup removes the temporary workspace while preserving bounded
proof and cleanup receipts.

Cloud application/control data lives on the disposable host's root disk.
Destroying the host deletes that data. The deployment journal on the controller
is operator authority, not a backup of the host's application data. This proof
does not establish recovery from permanent machine or disk loss.

One small host per provider should cost only a few dollars for a single soak.
Check the actual selected machine and disk in the preview receipt. Reserve a
budget for setup and reruns; the fixed proof deadline is not a provider-enforced
spending cap. Resources continue billing until destruction is confirmed. No
additional paid monitoring service or continuously running third host is needed.

## Journal capacity

`node scripts/verify-deployment-journal-capacity.js --help` describes the separate
local capacity proof. It exercises the production filesystem journal and update,
recovery, and destruction coordinators with injected remote/provider operations.
It does not provision cloud resources or claim packaged cloud capacity evidence.

The current journal has a finite record limit and reserves records for recovery
and destruction. The proof checks that new updates refuse before remote mutation
when the update budget is exhausted, while interrupted recovery and destruction
can still finish. It records journal bytes and operation durations near the
limit. Retain those measurements when deciding whether rollover is necessary;
do not interpret a theoretical update count as a practical latency guarantee.

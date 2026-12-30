# Wharfie roadmap

**Release state updated 2026-12-30 · Proposed delivery order**

Package a JavaScript or TypeScript CLI, leave work running on a trusted Linux
host, then reconnect with the same executable to see what happened and change
what runs next. That's the [product goal](PROJECT.md).

**Next, prove single-host operation beyond hosted checks.** Verify that
operators can inspect a busy service, recover after a crash and roll back an
update on AWS and Hetzner.

## Release state

- **Published preview: [v0.0.20](https://github.com/wharfie/wharfie/releases/tag/v0.0.20)**
  (`84bd9bc39e03fbf713055a4a59081c3283abb229`), December 30, 2026. Use
  `@wharfie/wharfie@0.0.20` on npm (`preview`, not `latest`); the AWS companion
  is a GitHub download only.
  [Hosted checks only](docs/guides/recipient-preview.md#release-evidence):
  no live AWS or Hetzner checks, operational soak or in-place upgrade from
  v0.0.19. Start with a fresh data root or new deployment.
- **On `master`, not in v0.0.20:** [local MCP usage](docs/guides/rust-operations.md#inspect-local-mcp-usage)
  (#412) and [schedule failure checks](docs/guides/rust-operations.md#find-a-schedule-that-keeps-failing)
  (#421) for the Rust resident.
- **Previous preview: [v0.0.19](https://github.com/wharfie/wharfie/releases/tag/v0.0.19)**
  (`f1c396428850b2c00190f431dba2e8acb0d7d942`). [Hosted checks only](docs/guides/recipient-preview.md#release-evidence).
  It was the first published preview to include the [#183 fix](https://github.com/wharfie/wharfie/issues/183)
  for operator reads during writes and to [require confirmation](docs/guides/cli-reference.md#confirm-cloud-data-loss)
  for the exact host incarnation before destroy ([#128](https://github.com/wharfie/wharfie/issues/128)).
- **Tagged, unpublished: v0.0.18** (`8402c4cc`). On December 5, 2026,
  publication stopped at the
  [fresh consumer audit](docs/guides/development-validation.md#production-dependency-audit)
  because of tar 7 advisories. Preserve the tag and its artifacts.
- **Earlier preview: v0.0.17** (`ea93520d`). Its [48-hour soak](docs/guides/operational-soak.md#november-2026-campaign-result-v0017)
  passed 192/192 workflows on each provider. Its [operator workarounds](docs/guides/recipient-preview.md#known-issue-operator-commands-while-the-service-writes)
  still apply to old executables.

<a id="current-truth"></a>

## Merged in source

Use the [v0.0.20 builder](docs/guides/installation.md) and package fresh
executables to try these changes. Installing a newer builder doesn't change
commands embedded in an existing app.

- **Bring your CLI.** [`wharfie app init`](docs/guides/existing-cli.md) creates
  a manifest for an existing ESM project. Opt one exported operation into a
  workflow with `--durable` (#217). A worker can also start named workflows
  from [authenticated webhooks](docs/guides/workflow-webhooks.md) (#211).
- **Supervise local work.** #215 adds optional workflow activity deadlines,
  supervised helpers, writer groups,
  [packaged same-parent worker replacement](docs/guides/cli-reference.md#supervise-one-packaged-worker)
  and [scheduled revision handoff](docs/guides/cli-reference.md#pause-drain-and-switch-revisions).
  Schedules can [use a time zone, coalesce overlapping runs and start at macOS
  login](docs/guides/application-structure.md#choose-a-calendar-and-login-behavior).
  [`retire-unknown`](docs/guides/cli-reference.md#retire-an-unknown-workflow-outcome)
  ends scheduling for a blocked run without claiming how it finished.
  Inspected takeover remains the default after a crash with active authority.
  [ADRs 0043–0049](docs/architecture/decisions/README.md) are still proposed.
- **Diagnose a resident.** [`status`](docs/guides/operator-status.md) shows
  the serving revision, blocked work and schedule progress (#218).
  [`doctor`](docs/guides/operator-status.md#check-an-unattended-worker)
  flags a stranded owner and can require an attached local supervisor (#224).
  Both work from `wharfie ops` and `<app> wharfie`; neither report proves
  process death or authorizes takeover.
- **Recover a stopped app.** Packaged `backup` and `restore` export and
  recover a stopped application: keep a
  [cold backup](docs/guides/backup-restore.md), a separate trusted manifest
  digest, the exact exporting executable and any rollback executable the
  receipt names (#220). Fence the source before restoring to an absent data
  root. Changes since export are lost; external actions aren't undone.
- **Change releases.** [Service and deployment updates with `--drain`](docs/guides/graceful-updates.md)
  close new admissions while the old revision finishes accepted work (#221).
  [Remote recovery](docs/guides/remote-recovery.md) waits up to 60 seconds
  for a `starting` systemd resident (#216). After a settled update, the
  current controller can
  [roll back to the verified prior release](docs/guides/remote-recovery.md#roll-back-a-settled-deployment)
  on the guest without a local copy of it (#223). This switches code, not data.
  Draining needs support in the installed release, and rollback needs it in
  the retained one. v0.0.17 has neither.

Two opt-in checkout experiments also merged (neither is generally available or
part of any preview release): the [Rust resident](#in-parallel-measure-the-rust-resident)
(#214) with shared Node images and a Linux comparison (#219), and a
[trusted-node proof](#later-recover-on-a-second-trusted-machine) on one host
(#222).

<a id="outcome-1-a-local-cli-becomes-a-durable-portable-service"></a>
<a id="work-next"></a>

## Now: verify the next preview

These are goals for the **next candidate**, not results for v0.0.20.

1. **Check the consumer audit before handoff.** Reuse the
   [publisher's check](scripts/publish-preview-release.js) in
   [CI](.github/workflows/ci.yml) and the
   [tag build](.github/workflows/release-preview.yml) before attestation.
   Install the exact core tarball alone with isolated npm settings and no
   inherited lockfile or overrides. Verify its integrity and run
   `npm audit --workspaces=false --omit=dev --audit-level=moderate`.
   Prove a failing consumer stops the build even when the checkout audit
   passes. Repeat at publication because resolution and advisories can change.
2. **Freeze one candidate.** Align core, the AWS companion, peer versions,
   lockfile and `hello-world` dependency. Pass the full CI suite
   ([development checks](docs/guides/development-validation.md), Linux
   single-executable application (SEA), `remote-recovery`, `magnetic-first-run`
   with `verify-app-init`, `replacement-recovery` and recipient/consumer proofs)
   and the [Hetzner contract check](docs/guides/live-deployment-acceptance.md#prepare-the-controller).
   Archive the full tag commit and six attested files together. Allow time for
   the live checks below before publishing: the publish job needs the tag
   build's artifact, which expires after 14 days.
3. **Exercise the packaged app.** On the candidate's packaged executable,
   run `start`, `list`, `inspect` and confirmed
   `output` during writes. Require current committed reads, a single store
   holder and no resident exit. `status` should exit 0 for a successful read
   even when the worker is stopped. Check `doctor` for healthy (0), attention
   needed (2) and failed check (1). Cancel a waiting timer and a signal wait,
   replay each request and check that neither run resumes. Replay a webhook
   after restarting the same revision: expect `202` with the original run ID,
   `409` on changed input and `401` on bad credentials.
4. **Run the packaged checks CI doesn't.** `npm run verify:checkpoint-worker`
   covers supervision, deadlines and revision handoff; run it on Linux and
   macOS. Back up a stopped app and restore it to an absent data root with the
   packaged executable. Confirm the cancelled runs stay cancelled. On an
   installed Linux service, check that [webhook settings](docs/guides/workflow-webhooks.md#configure-an-installed-linux-service)
   survive a restart and an update.

<a id="outcome-3-wharfie-can-fulfill-the-narrow-cloud-substrate-it-needs"></a>
<a id="work-next-2"></a>

### Prove recovery and rollback on AWS and Hetzner

Run [live acceptance](docs/guides/live-deployment-acceptance.md#run-one-provider)
once per provider with `--artifact-dir` and `--expected-commit` for the frozen
files. The runner defines the test; a pass requires receipts for this candidate.

1. While revision A's `steady-file` timer is waiting, verify an ordinary busy
   `deployment update` (without `--drain`) refuses to switch. Clear the pending
   update with A's `deployment recover`. Keep the same timer and first
   committed result through resident `SIGKILL`, inspected takeover, recovery
   and a provider-requested reboot. Verify the original deadline and one
   physical entry per activity.
2. After A's run finishes, use B's `deployment update --drain` and complete
   distinct work on B. Interrupt B's `deployment rollback` after the guest
   selects A but before the controller journal commits the switch.
3. From a fresh B process with the retained journal and SSH identity, use
   `deployment recover` to settle A. Replaying B's `deployment rollback` must
   return the same request ID and keep A selected; replaying A's
   `deployment recover` must return `repair`. Verify both histories and outputs,
   destroy only owned resources with A's
   [confirmed `deployment destroy`](docs/guides/cli-reference.md#confirm-cloud-data-loss)
   and independently confirm their absence.

**Run endurance separately.** Use the [same candidate](docs/guides/operational-soak.md#rehearse-then-run)
for a 15-minute rehearsal (3/3 workflows) and a **48-hour soak** (192/192)
on each provider. Require one resident and boot throughout each soak, matching
history and physical entries, and no resource limit breaches. Review disk
growth and anonymous versus file-backed memory. Verify guest and controller
cleanup independently. A **72-hour run** (288 workflows per provider) is a
separate experiment.

**Decide the upgrade path.** Prove any proposed in-place upgrade separately.
Until then, use a new data root or deployment.

**Publish the tested bytes.** Follow the [release procedure](docs/guides/preview-release.md#maintainer-release-boundary):
publish core to `preview-candidate`, verify registry provenance, the published
magnetic demo and the draft recipient, promote `preview`, finalize the
prerelease and check anonymous downloads. Update the public entry points
(including the separately published [docs landing page](docs/guides/docs-site.md)).

## Next: test the handoff under load

- **Two uncoached trials.** Have two new developers follow the
  [recipient guide and worksheet](docs/guides/recipient-preview.md#completion-worksheet)
  on a clean Linux target without Node: disconnect at `TIMER_WAITING`, verify
  the same run and output on return, uninstall and purge. Also run a
  [service update](docs/guides/graceful-updates.md) checking new work and
  retained old output, and have one developer package their own CLI with
  [`wharfie app init`](docs/guides/existing-cli.md). Record time and sticking
  points. Aim for under two minutes on a warm builder for the
  [resumable demo](docs/product/magnetic-first-run.md#target-journey). Keep the
  canonical `hello-world` starter small (with probes and experiments in its
  playground), keep the [split-VM `steady-file` proof](docs/guides/developer-preview.md#run-the-acceptance-proof)
  as a separate-machine regression gate.
- **Start the drain while busy.** The drain tests simulate systemd, and live
  acceptance drains an idle A. Interrupt a managed switch with unfinished
  work. Verify a blocked attempt keeps admission closed, changed schedules
  require explicit review, and unchanged schedules retain their progress
  across A → B → A. Separately restore an offline backup on a clean target,
  verify timers and results, and reconcile external effects before resuming.
- **Finish the [two-provider acceptance criteria](docs/architecture/decisions/0035-two-provider-single-node-self-deployment.md#acceptance-evidence).**
  Use the same durable hello-world artifact on both providers. Verify a
  read-only preview, clean guest and exact Linux payload. Lose replies after
  create, upload, activation and deletion. Reject conflicting ownership or
  credential scope. Missing controller state alone cannot prove cleanup, and
  the proof must clean its own generated keys, temporary SEAs and caches.
  Measure interrupted updates and rollbacks against the [4,096-record journal
  limit](docs/guides/deployment-journal-capacity.md) before designing rollover;
  retain the 32-record recovery reserve. Until rollover exists, a deployment
  can accept only a finite number of updates. Delete or quarantine legacy AWS
  abstractions that don't serve this lifecycle before adding another provider
  or topology.
- **Report a rejected AWS launch.** [Provisioning](src/core/runtime/providers/aws/single-node-provisioning.js)
  treats every EC2 launch error as a possible lost reply. A definite refusal,
  such as a quota or permission error, therefore ends as a timeout, and
  `destroy` can request the launch again. Surface the refusal without
  weakening recovery from a real lost reply.
- **Let data outlive a cloud host.** A destroyed or lost host takes its root
  disk with it, and `deployment exec` can't run the [cold backup](docs/guides/backup-restore.md)
  because it requires a running service. Design and prove a retained-data
  capability before claiming durability beyond the root disk's lifetime.
  Abrupt power and disk loss are untested.
- **Trim the first install.** The [August 6 measurement](docs/product/magnetic-first-run.md#acceptance-check)
  was 205 npm packages and a 148.5 MiB macOS executable. Measure the next
  candidate, then reduce both.

## In parallel: measure the Rust resident

This checkout [experiment](experiments/rust-runtime/README.md) is not generally
available or part of any preview release. It runs JS/TS in Node children and
keeps one revision per SQLite app database. Trusted apps under
one Unix user can [share a verified Node image](experiments/rust-runtime/README.md#node-image-reuse)
across data roots. The builder now rejects unsupported schedules, webhooks,
external activity packages, step deadlines and uncertainty policies.

**Five full Linux x64 pairs remain outstanding.** CI runs one short pair.
Run the [full comparison](experiments/rust-runtime/README.md#paired-linux-proof)
on a quiet cgroup v2 host, alternating order. Check timer and signal recovery
and managed writes; the crash tests around destination commit are separate.
Compare cold start, idle memory with 32 waits, 100 serial and 100 queued
workflows, recovery time, CPU and installed size for one and two apps.

**Proposed decision rule:** require correct behavior first. Across five
pairs, use median Rust/SEA ratios: halve both total and anonymous idle
proportional set size, with at most 20% higher p95 serial latency and 5%
higher warm cgroup peak. Report ranges and file-cache charges; that peak
isn't total footprint. Even a pass leaves multi-revision recovery, service
updates and rollback, storage compatibility and operator parity to prove
before reconsidering the [Node default](docs/architecture/decisions/0005-typescript-and-component-boundary.md).

<a id="outcome-2-a-failed-coordinator-can-be-safely-replaced"></a>
<a id="work-next-1"></a>

## Later: recover on a second trusted machine

The [trusted-node proof](docs/guides/trusted-node-proof.md) exercises enrollment,
revocation, exact revision and capability checks, mutual TLS, single-use
leases and recovery under a newer coordinator epoch. It uses independent
processes on **one host**, a provider-shaped test client and local payload
and snapshot fixtures. The [live DynamoDB supervisor proof](llm/checkpoints/2026-08-28-resident-dynamodb-authority-supervisor.md)
is separate. The activation-readiness decision remains **NO-GO**: the public
DynamoDB resident gate stays closed, and there is no packaged mesh command or
public automatic failover.

Provision restricted lease redemption, cross-host service ownership and real
cross-host payload and snapshot storage. On two machines, pin one
single-Region, non-global DynamoDB table, close admission and seal a settled
checkpoint (this does not claim arbitrary crash-time recovery without a sealed
copy). Lose the coordinator host, reconstruct on the second machine, adopt
application state and only then reopen admission. Test worker loss, partition
and rejoin, and make loss visible and operable from the packaged CLI. Reject
stale writes, resume eligible work and keep uncertain attempts blocked for
reconciliation. Revisit
[public activation](https://github.com/wharfie/wharfie/issues/136) only after
that proof. A committed outcome doesn't imply exactly-once execution.

<a id="explicitly-not-now"></a>
<a id="roadmap-discipline"></a>

## Not now

The [project boundaries](PROJECT.md#deliberate-boundaries) still apply.
Defer multi-active coordinators and a web UI. Add single-host features only
when a real application needs them. More providers, topologies or resource
types need both a passing two-provider proof and an explicit capability decision.

End each item with a proof someone can run. Keep historical results in
checkpoints, ADRs and tests. Run privileged, native, Docker, systemd, block-device
and cloud proofs explicitly and clean up the exact resources they create.
If a proof fails, fix or shrink the design before growing this list.

<a id="immediate-milestone-single-host-developer-preview"></a>

## Since September 2

The [earlier roadmap](https://github.com/wharfie/wharfie/blob/fd4d9cef1167ddb4221c648281117f1d82f59d83/ROADMAP.md#since-september-2)
records the first remote recovery, provider and recipient proofs. The
[campaign history](docs/guides/operational-soak.md#campaign-results) distinguishes
the aborted v0.0.15 run, the failed Hetzner rehearsal for unpublished v0.0.16
and the first completed soak for [v0.0.17](llm/checkpoints/2026-11-24-0.0.17-released.md).
After the v0.0.18 tag, #206 [guarded the soak controller against OS maintenance
restarts](scripts/soak-controller/README.md#os-maintenance-on-the-controller).
The [release state](#release-state) above supersedes the November checkpoint's
prediction about v0.0.18.
